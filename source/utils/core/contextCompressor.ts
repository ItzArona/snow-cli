import {getSnowConfig, getCustomSystemPrompt} from '../config/apiConfig.js';
import {getSystemPromptForMode} from '../../prompt/systemPrompt.js';
import type {ChatMessage} from '../../api/types.js';
import {createStreamingChatCompletion} from '../../api/chat.js';
import {createStreamingResponse} from '../../api/responses.js';
import {createStreamingGeminiCompletion} from '../../api/gemini.js';
import {createStreamingAnthropicCompletion} from '../../api/anthropic.js';
import {cleanToolCallPairs, hasPendingToolCallRound} from './toolCallPairs.js';
import {
	COMPRESSION_INTENT_GUIDANCE,
	formatUserTurn,
} from './compressionGuidance.js';
import {cleanThinkingContent} from '../../hooks/conversation/utils/thinkingExtractor.js';

export interface CompressionResult {
	summary: string;
	usage: {
		prompt_tokens: number;
		completion_tokens: number;
		total_tokens: number;
	};
	preservedMessages?: ChatMessage[];
	preservedMessageStartIndex?: number; // Start index of preserved messages in original array
	hookFailed?: boolean; // Indicates if beforeCompress hook failed
	hookErrorDetails?: {
		type: 'warning' | 'error';
		exitCode: number;
		command: string;
		output?: string;
		error?: string;
	}; // Hook error details for UI rendering
}
export interface CompressionOptions {
	onStreamStart?: (content: string) => void;
	/** 用户中止信号：透传到各 provider 的流式请求，ESC 时立即中断压缩。 */
	abortSignal?: AbortSignal;
	goalHint?: string;
	force?: boolean;
	beforeHookHandled?: boolean;
}

export const COMPRESSION_PROMPT = `**TASK: Create an accurate, concise context checkpoint so the active assistant can immediately continue the user's unfinished task.**

This is an internal context-compaction operation, NOT a user-facing handoff or final answer. You are compressing the conversation for the same task-owning assistant to resume immediately after compaction. Never phrase the summary as an answer to the user.

Preserve only useful, verified context:
- The latest explicit user request, exact scope and applicable constraints; distinguish it from earlier or superseded requests.
- Verified completed work and its evidence; do not repeat it.
- Work in progress, current findings, blockers, and the next concrete action required to continue the current request.
- Relevant exact file paths, endpoint and configuration values, errors and test outcomes needed to act accurately.

Do not generate a handoff document, generic report, extensive project overview, or markdown headings that do not help continue the task. Do not invent information or next steps.

${COMPRESSION_INTENT_GUIDANCE}

Output ONLY the concise context checkpoint. Do not claim or imply that the user's task is complete, paused, awaiting permission, or forbidden to continue unless an explicit, applicable instruction says so.`;

/**
 * 找到需要保留的消息（最近的工具调用链）
 *
 * 保留策略：
 * - 如果最后有未完成的工具调用（assistant with tool_calls 或 tool），保留这个链
 * - 如果最后是普通 assistant 或 user，不需要保留（压缩全部）
 *
 * 用户原文由 compactHistory 独立保存，不依靠模型摘要复述。
 *
 * @returns 保留消息的起始索引，如果全部压缩则返回 messages.length
 */
function findPreserveStartIndex(messages: ChatMessage[]): number {
	if (messages.length === 0) {
		return 0;
	}

	const lastMsg = messages[messages.length - 1];

	// Case 1: 最后是 tool 消息 → 保留 assistant(tool_calls) → tool
	if (lastMsg?.role === 'tool') {
		// 向前找对应的 assistant with tool_calls
		for (let i = messages.length - 2; i >= 0; i--) {
			const msg = messages[i];
			if (
				msg?.role === 'assistant' &&
				msg.tool_calls &&
				msg.tool_calls.length > 0
			) {
				// 找到了，从这个 assistant 开始保留
				return i;
			}
		}
		// 如果找不到对应的 assistant，保留最后的 tool（虽然不太可能）
		return messages.length - 1;
	}

	// Case 2: 最后是 assistant with tool_calls → 保留 assistant(tool_calls)
	if (
		lastMsg?.role === 'assistant' &&
		lastMsg.tool_calls &&
		lastMsg.tool_calls.length > 0
	) {
		// 保留这个待处理的 tool_calls
		return messages.length - 1;
	}

	// Case 3: 最后是普通 assistant 或 user → 全部压缩
	// 因为没有未完成的工具调用链
	return messages.length;
}

/** Clean completed tool rounds while respecting providers that require adjacent results. */
export function cleanOrphanedToolCalls(messages: ChatMessage[]): void {
	cleanToolCallPairs(messages, {requireAdjacentResults: true});
}

/**
 * Format a single message for the conversation transcript
 * Excludes tool results entirely, keeps tool call events for context
 */
function formatMessageForTranscript(msg: ChatMessage): string | null {
	if (msg.role === 'tool' || msg.role === 'system' || msg.subAgentInternal)
		return null;
	if (msg.role === 'user') return formatUserTurn(msg);

	const parts: string[] = [];
	const roleLabel = '[Assistant]';

	// For assistant messages with tool_calls, record the tool call events
	if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
		if (msg.content) {
			parts.push(`${roleLabel}\n${msg.content}`);
		} else {
			parts.push(roleLabel);
		}

		for (const tc of msg.tool_calls) {
			const funcName = tc.function?.name || 'unknown';
			const args = tc.function?.arguments || '{}';
			parts.push(`  -> Tool Call: ${funcName}(${args})`);
		}
		return parts.join('\n');
	}

	if (msg.content) parts.push(`${roleLabel}\n${msg.content}`);

	// Include thinking/reasoning if present (important context)
	if (msg.thinking) {
		const thinkingContent =
			typeof msg.thinking === 'string' ? msg.thinking : msg.thinking.thinking;
		if (thinkingContent) {
			parts.push(`[Thinking]\n${cleanThinkingContent(thinkingContent)}`);
		}
	}
	if (msg.reasoning) {
		parts.push(`[Reasoning]\n${msg.reasoning}`);
	}
	if (msg.reasoning_content) {
		parts.push(`[Reasoning]\n${cleanThinkingContent(msg.reasoning_content)}`);
	}

	return parts.length > 0 ? parts.join('\n') : null;
}

/**
 * Prepare messages for compression - simplified two-message approach
 *
 * New approach (high fault tolerance):
 * - Message 1 (User): All interaction records merged into a single string
 *   (excludes sub-agent results and tool call results, only keeps tool call event records)
 * - Message 2 (User): Compression guidance prompt
 *
 * This avoids all tool_calls alignment issues since we only send plain text user messages.
 */
function prepareMessagesForCompression(
	conversationMessages: ChatMessage[],
	customSystemPrompts: string[] | null,
): ChatMessage[] {
	const messages: ChatMessage[] = [];

	// Add system prompt (handled by API modules)
	if (customSystemPrompts && customSystemPrompts.length > 0) {
		messages.push({role: 'system', content: customSystemPrompts.join('\n\n')});
	} else {
		messages.push({
			role: 'system',
			content: getSystemPromptForMode(false, false),
		});
	}

	// Build conversation transcript as a single string
	// Excludes: tool result content (only keeps event records)
	// Includes: user messages, assistant messages (with tool call events), thinking/reasoning
	const transcriptParts: string[] = [];

	for (const msg of conversationMessages) {
		if (msg.role === 'system') {
			continue; // Skip system messages (already added above)
		}

		const formatted = formatMessageForTranscript(msg);
		if (formatted) {
			transcriptParts.push(formatted);
		}
	}

	// Message 1: All interaction records as a single user message
	const conversationTranscript = transcriptParts.join('\n\n---\n\n');
	messages.push({
		role: 'user',
		content: `## Conversation History to Compress\n\n${conversationTranscript}`,
	});

	// Message 2: Compression guidance prompt
	messages.push({
		role: 'user',
		content: COMPRESSION_PROMPT,
	});

	return messages;
}

/**
 * Compress context using OpenAI Chat Completions API (reuses chat.ts)
 */
async function compressWithChatCompletions(
	modelName: string,
	conversationMessages: ChatMessage[],
	customSystemPrompts: string[] | null,
	options?: CompressionOptions,
): Promise<CompressionResult> {
	const messages = prepareMessagesForCompression(
		conversationMessages,
		customSystemPrompts,
	);

	let summary = '';
	let usage = {
		prompt_tokens: 0,
		completion_tokens: 0,
		total_tokens: 0,
	};

	// Use the existing streaming API from chat.ts (includes proxy support)
	for await (const chunk of createStreamingChatCompletion(
		{
			model: modelName,
			messages,
			stream: true,
			max_tokens: 4096,
		},
		options?.abortSignal,
	)) {
		// Collect content
		if (chunk.type === 'reasoning_delta' && chunk.delta) {
			options?.onStreamStart?.(chunk.delta);
		}

		if (chunk.type === 'content' && chunk.content) {
			options?.onStreamStart?.(chunk.content);
			summary += chunk.content;
		}

		// Collect usage info
		if (chunk.type === 'usage' && chunk.usage) {
			usage = {
				prompt_tokens: chunk.usage.prompt_tokens || 0,
				completion_tokens: chunk.usage.completion_tokens || 0,
				total_tokens: chunk.usage.total_tokens || 0,
			};
		}
	}

	if (!summary) {
		throw new Error('Failed to generate summary');
	}

	return {summary, usage};
}

/**
 * Compress context using OpenAI Responses API (reuses responses.ts)
 */
async function compressWithResponses(
	modelName: string,
	conversationMessages: ChatMessage[],
	customSystemPrompts: string[] | null,
	options?: CompressionOptions,
): Promise<CompressionResult> {
	const messages = prepareMessagesForCompression(
		conversationMessages,
		customSystemPrompts,
	);

	let summary = '';
	let usage = {
		prompt_tokens: 0,
		completion_tokens: 0,
		total_tokens: 0,
	};

	// Use the existing streaming API from responses.ts (includes proxy support)
	for await (const chunk of createStreamingResponse(
		{
			model: modelName,
			messages,
			stream: true,
			max_tokens: 4096,
		},
		options?.abortSignal,
	)) {
		// Collect content
		if (chunk.type === 'reasoning_delta' && chunk.delta) {
			options?.onStreamStart?.(chunk.delta);
		}

		if (chunk.type === 'content' && chunk.content) {
			options?.onStreamStart?.(chunk.content);
			summary += chunk.content;
		}

		// Collect usage info
		if (chunk.type === 'usage' && chunk.usage) {
			usage = {
				prompt_tokens: chunk.usage.prompt_tokens || 0,
				completion_tokens: chunk.usage.completion_tokens || 0,
				total_tokens: chunk.usage.total_tokens || 0,
			};
		}
	}

	if (!summary) {
		throw new Error('Failed to generate summary (Responses API)');
	}

	return {summary, usage};
}

/**
 * Compress context using Gemini API (reuses gemini.ts)
 */
async function compressWithGemini(
	modelName: string,
	conversationMessages: ChatMessage[],
	customSystemPrompts: string[] | null,
	options?: CompressionOptions,
): Promise<CompressionResult> {
	const messages = prepareMessagesForCompression(
		conversationMessages,
		customSystemPrompts,
	);

	let summary = '';
	let usage = {
		prompt_tokens: 0,
		completion_tokens: 0,
		total_tokens: 0,
	};

	// Use the existing streaming API from gemini.ts (includes proxy support)
	for await (const chunk of createStreamingGeminiCompletion(
		{
			model: modelName,
			messages,
			max_tokens: 4096,
		},
		options?.abortSignal,
	)) {
		// Collect content
		if (chunk.type === 'reasoning_delta' && chunk.delta) {
			options?.onStreamStart?.(chunk.delta);
		}

		if (chunk.type === 'content' && chunk.content) {
			options?.onStreamStart?.(chunk.content);
			summary += chunk.content;
		}

		// Collect usage info
		if (chunk.type === 'usage' && chunk.usage) {
			usage = {
				prompt_tokens: chunk.usage.prompt_tokens || 0,
				completion_tokens: chunk.usage.completion_tokens || 0,
				total_tokens: chunk.usage.total_tokens || 0,
			};
		}
	}

	if (!summary) {
		throw new Error('Failed to generate summary (Gemini)');
	}

	return {summary, usage};
}

/**
 * Compress context using Anthropic API (reuses anthropic.ts)
 */
async function compressWithAnthropic(
	modelName: string,
	conversationMessages: ChatMessage[],
	customSystemPrompts: string[] | null,
	options?: CompressionOptions,
): Promise<CompressionResult> {
	const messages = prepareMessagesForCompression(
		conversationMessages,
		customSystemPrompts,
	);

	let summary = '';
	let usage = {
		prompt_tokens: 0,
		completion_tokens: 0,
		total_tokens: 0,
	};

	// Use the existing streaming API from anthropic.ts (includes proxy support)
	for await (const chunk of createStreamingAnthropicCompletion(
		{
			model: modelName,
			messages,
			max_tokens: 4096,
			disableThinking: true, // Context compression 不使用 Extended Thinking
		},
		options?.abortSignal,
	)) {
		// Collect content
		if (chunk.type === 'reasoning_delta' && chunk.delta) {
			options?.onStreamStart?.(chunk.delta);
		}

		if (chunk.type === 'content' && chunk.content) {
			options?.onStreamStart?.(chunk.content);
			summary += chunk.content;
		}

		// Collect usage info
		if (chunk.type === 'usage' && chunk.usage) {
			usage = {
				prompt_tokens: chunk.usage.prompt_tokens || 0,
				completion_tokens: chunk.usage.completion_tokens || 0,
				total_tokens: chunk.usage.total_tokens || 0,
			};
		}
	}

	if (!summary) {
		throw new Error('Failed to generate summary (Anthropic)');
	}

	return {summary, usage};
}

/**
 * Compress conversation history using the advanced model
 * @param messages - Array of messages to compress
 * @param options - Optional compression lifecycle callbacks
 * @returns Compressed summary and token usage information, or null if compression should be skipped
 */
export async function compressContext(
	messages: ChatMessage[],
	options?: CompressionOptions,
): Promise<CompressionResult | null> {
	if (hasPendingToolCallRound(messages)) return null;

	// Shared session compaction runs this once for every compression mode.
	if (!options?.beforeHookHandled) {
		try {
			const {unifiedHooksExecutor} = await import(
				'../execution/unifiedHooksExecutor.js'
			);
			const {interpretHookResult} = await import(
				'../execution/hookResultInterpreter.js'
			);
			const {sessionManager} = await import('../session/sessionManager.js');

			const currentSession = sessionManager.getCurrentSession();
			const conversationMessages = currentSession?.messages || messages;
			const conversationJson = JSON.stringify(conversationMessages, null, 2);

			const hookResult = await unifiedHooksExecutor.executeHooks(
				'beforeCompress',
				{messages: conversationMessages, conversationJson},
			);
			const interpreted = interpretHookResult('beforeCompress', hookResult);

			if (interpreted.action === 'block') {
				return {
					summary: '',
					usage: {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0},
					hookFailed: interpreted.hookFailed,
					hookErrorDetails: interpreted.errorDetails,
				};
			}
			if (interpreted.action === 'warn' && interpreted.warningMessage) {
				console.warn(interpreted.warningMessage);
			}
		} catch (error) {
			console.warn('Failed to execute beforeCompress hook:', error);
		}
	}

	const config = getSnowConfig();

	if (hasPendingToolCallRound(messages)) return null;

	if (messages.length === 0) {
		console.warn('No messages to compress');
		return null;
	}

	// Use advancedModel for compression
	if (!config.advancedModel) {
		throw new Error(
			'Advanced model not configured. Please configure it in API & Model Settings.',
		);
	}

	const modelName = config.advancedModel;
	const requestMethod = config.requestMethod;

	// Get custom system prompt if configured
	const customSystemPrompt = getCustomSystemPrompt();

	// 找到需要保留的消息起始位置
	const preserveStartIndex = options?.force
		? messages.length
		: findPreserveStartIndex(messages);

	// 如果 preserveStartIndex 为 0，说明所有消息都需要保留（没有历史可压缩）
	// 例如：整个对话只有一条 user→assistant(tool_calls)，无法压缩
	if (preserveStartIndex === 0) {
		console.warn(
			'Cannot compress: all messages need to be preserved (no history)',
		);
		return null;
	}

	// 分离待压缩和待保留的消息
	const messagesToCompress = messages.slice(0, preserveStartIndex);
	// A compression hint must never change the cut or appear in a retained tool round.
	if (options?.goalHint) {
		messagesToCompress.push({
			role: 'user',
			userMessageSource: 'generated',
			content: options.goalHint,
		});
	}
	const preservedMessages = messages.slice(preserveStartIndex);

	// Keep completed call/result pairs together when trimming existing history.
	cleanOrphanedToolCalls(preservedMessages);

	try {
		// 用户已中止（ESC）：直接跳过压缩，不发起请求
		if (options?.abortSignal?.aborted) {
			return null;
		}
		// Choose compression method based on request method
		// All methods now reuse existing API modules which include proxy support
		let result: CompressionResult;

		switch (requestMethod) {
			case 'gemini':
				result = await compressWithGemini(
					modelName,
					messagesToCompress,
					customSystemPrompt || null,
					options,
				);
				break;

			case 'anthropic':
				result = await compressWithAnthropic(
					modelName,
					messagesToCompress,
					customSystemPrompt || null,
					options,
				);
				break;

			case 'responses':
				// OpenAI Responses API
				result = await compressWithResponses(
					modelName,
					messagesToCompress,
					customSystemPrompt || null,
					options,
				);
				break;

			case 'chat':
			default:
				// OpenAI Chat Completions API
				result = await compressWithChatCompletions(
					modelName,
					messagesToCompress,
					customSystemPrompt || null,
					options,
				);
				break;
		}

		// 添加保留的消息到结果中
		if (preservedMessages.length > 0) {
			result.preservedMessages = preservedMessages;
			result.preservedMessageStartIndex = preserveStartIndex;
		}

		return result;
	} catch (error) {
		// 用户中止导致的失败不作为压缩错误上报
		if (options?.abortSignal?.aborted) {
			return null;
		}
		if (error instanceof Error) {
			throw new Error(`Context compression failed: ${error.message}`);
		}
		throw new Error('Unknown error occurred during context compression');
	}
}
