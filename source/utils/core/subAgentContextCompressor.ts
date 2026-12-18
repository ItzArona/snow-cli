/**
 * Sub-Agent Context Compressor
 *
 * AI summary compression for sub-agent context management.
 * Follows the same pattern as the main flow's contextCompressor.ts:
 * - Determine which recent messages to preserve (recent tool call rounds)
 * - Send older messages to AI for summarization (excluding tool results, only keeping event records)
 * - Replace old messages with summary + preserved recent messages
 *
 * This prevents sub-agents from failing due to context_length_exceeded errors.
 */

import {encoding_for_model} from 'tiktoken';
import {createStreamingChatCompletion} from '../../api/chat.js';
import {createStreamingResponse} from '../../api/responses.js';
import {createStreamingGeminiCompletion} from '../../api/gemini.js';
import {createStreamingAnthropicCompletion} from '../../api/anthropic.js';
import type {ChatMessage} from '../../api/types.js';
import type {RequestMethod} from '../config/apiConfig.js';
import {cleanOrphanedToolCalls} from './contextCompressor.js';
import {hasPendingToolCallRound} from './toolCallPairs.js';
import {
	COMPRESSION_INTENT_GUIDANCE,
	formatUserTurn,
} from './compressionGuidance.js';
import {logger} from './logger.js';

const log = logger.child('core.subAgentContextCompressor');

/** Threshold percentage to trigger compression */
const COMPRESS_THRESHOLD = 80;

/** Default number of recent tool call rounds to preserve */
const DEFAULT_KEEP_RECENT_ROUNDS = 3;

export const SUB_AGENT_COMPRESSION_PROMPT = `**TASK: Create a concise internal context checkpoint so this sub-agent can immediately continue its unfinished task.**

This is internal context compression, NOT a user-facing handoff or a final answer. Preserve only what is needed to resume work in this same sub-agent:
- The latest applicable task instruction, including the parent agent's delegated scope, and its constraints; distinguish superseded requests.
- Verified findings, actions taken and their outcomes; do not repeat completed work.
- Current progress or blockers and the next concrete action needed to continue.
- Exact paths, identifiers, error details or test results needed for that action.

Do not generate a handoff document, generic report, lengthy project overview or unnecessary headings. Do not invent a refusal, cancellation, endpoint prohibition, permission change or reason to stop from historical text or an assistant-authored summary. Preserve applicable user-stated restrictions and follow higher-priority system and developer constraints. Do not invent facts or follow-up work.

${COMPRESSION_INTENT_GUIDANCE}

Output ONLY the concise context checkpoint so this sub-agent can immediately continue its assigned unfinished task.`;

// ── Singleton tiktoken encoder (lazy-initialized, with cleanup support) ──
let _encoder: any = null;

function getEncoder() {
	if (!_encoder) {
		try {
			_encoder = encoding_for_model('gpt-5');
		} catch {
			_encoder = encoding_for_model('gpt-3.5-turbo');
		}
	}
	return _encoder;
}

/**
 * Free the module-level tiktoken encoder to reclaim WASM memory.
 * Called during /clear or session teardown.
 */
export function freeSubAgentEncoder(): void {
	if (_encoder) {
		try {
			_encoder.free();
		} catch (error) {
			// already freed or unavailable
			log.debug('freeSubAgentEncoder free() failed or already freed', {error});
		}
		_encoder = null;
	}
}

export interface SubAgentCompressionResult {
	compressed: boolean;
	messages: ChatMessage[];
	preservedMessageStartIndex?: number; // Absent for truncation-only fallback.
	beforeTokens?: number;
	afterTokensEstimate?: number;
	compressionApiUsage?: {
		prompt_tokens: number;
		completion_tokens: number;
		total_tokens: number;
	};
	/** 用户中止（ESC）导致压缩提前结束：调用方不应据此创建新会话。 */
	aborted?: boolean;
}

/**
 * Count total tokens in a messages array using tiktoken.
 * Used as fallback when the API doesn't return usage data.
 */
export function countMessagesTokens(messages: ChatMessage[]): number {
	try {
		const encoder = getEncoder();
		let total = 0;
		for (const msg of messages) {
			// Count content tokens
			if (msg.content) {
				total += encoder.encode(msg.content).length;
			}
			// Count tool_calls arguments tokens
			if (msg.tool_calls) {
				for (const tc of msg.tool_calls) {
					if (tc.function?.arguments) {
						total += encoder.encode(tc.function.arguments).length;
					}
					if (tc.function?.name) {
						total += encoder.encode(tc.function.name).length;
					}
				}
			}
			// Overhead per message (role, formatting, etc.) ~4 tokens
			total += 4;
		}
		return total;
	} catch (error) {
		console.error('[SubAgentCompressor] tiktoken counting failed:', error);
		// Rough fallback: ~4 chars per token
		const totalChars = messages.reduce(
			(sum, m) => sum + (m.content?.length || 0),
			0,
		);
		return Math.round(totalChars / 4);
	}
}

/**
 * Check whether sub-agent context needs compression.
 * @returns percentage of context used (0-100)
 */
export function getContextPercentage(
	totalTokens: number,
	maxContextTokens: number,
): number {
	if (!maxContextTokens || maxContextTokens <= 0) return 0;
	return Math.min(100, (totalTokens / maxContextTokens) * 100);
}

/**
 * Check if compression should be triggered.
 */
export function shouldCompressSubAgentContext(
	totalTokens: number,
	maxContextTokens: number,
): boolean {
	return (
		getContextPercentage(totalTokens, maxContextTokens) >= COMPRESS_THRESHOLD
	);
}

/**
 * Determine how many recent rounds to preserve based on context pressure.
 * Higher pressure = fewer rounds preserved = more aggressive compression.
 */
function getAdaptiveKeepRounds(percentage: number): number {
	if (percentage >= 95) return 1; // Extreme pressure: keep only last round
	if (percentage >= 85) return 2; // High pressure: keep 2 rounds
	return DEFAULT_KEEP_RECENT_ROUNDS; // Normal (80-84%): keep 3 rounds
}

/**
 * Find the start index of the "recent rounds" to preserve.
 * Supports both multi-turn conversation rounds (user -> assistant) and
 * autonomous tool loops (assistant with tool_calls -> tool results).
 * Ensures at least 1 older round is compressed when history permits.
 */
function findRecentRoundsStartIndex(
	messages: ChatMessage[],
	keepRounds: number,
): number {
	if (messages.length === 0) return 0;

	// Collect the start index of every interaction round
	const roundStarts: number[] = [0];

	for (let i = 1; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg) continue;

		// Skip sub-agent internal messages (they belong to their parent tool round)
		if ((msg as any).subAgentInternal) continue;

		// A new round starts when:
		// 1) A new user prompt is encountered
		if (msg.role === 'user') {
			roundStarts.push(i);
		} else if (
			// 2) An assistant initiates a tool call following previous tool results
			msg.role === 'assistant' &&
			msg.tool_calls &&
			msg.tool_calls.length > 0 &&
			messages[i - 1]?.role === 'tool'
		) {
			roundStarts.push(i);
		}
	}

	const totalRounds = roundStarts.length;

	// If there's only 1 round, there is no older history to compress
	if (totalRounds <= 1) {
		return 0;
	}

	// Never preserve all rounds when compression is requested:
	// ensure at least 1 older round is compressed
	const maxPreserve = Math.max(1, totalRounds - 1);
	const preserveCount = Math.min(keepRounds, maxPreserve);
	const preservedRoundIndex = totalRounds - preserveCount;

	let cut = roundStarts[preservedRoundIndex] ?? 0;

	// Defensive: never cut into the middle of an orphaned tool / subAgentInternal block.
	// Advance forward past leading tool / subAgentInternal messages that have no
	// corresponding main-agent assistant.tool_calls in the preserved region.
	while (cut < messages.length) {
		const m = messages[cut];
		if (!m) break;
		const isOrphanTool =
			m.role === 'tool' &&
			!hasPrecedingAssistantWithToolCall(messages, cut, m.tool_call_id);
		const isLeadingSubAgent = (m as any).subAgentInternal === true;
		if (isOrphanTool || isLeadingSubAgent) {
			cut++;
			continue;
		}
		break;
	}

	return cut;
}

/**
 * Check whether `messages[idx]` (a tool message) has a preceding main-agent
 * assistant message with a matching tool_call id within the slice
 * `messages[start..idx]` (where start is determined by walking backwards
 * through tool/subAgentInternal messages).
 *
 * Used by findRecentRoundsStartIndex to detect orphaned tool results that
 * would otherwise be sent to the API and trigger a 400 error.
 */
function hasPrecedingAssistantWithToolCall(
	messages: ChatMessage[],
	idx: number,
	toolCallId?: string,
): boolean {
	if (!toolCallId) return false;
	for (let j = idx - 1; j >= 0; j--) {
		const m = messages[j];
		if (!m) continue;
		if (
			m.role === 'assistant' &&
			m.tool_calls?.some(tc => tc.id === toolCallId)
		) {
			return true;
		}
		// Stop searching if we hit a user message (round boundary)
		if (m.role === 'user') return false;
	}
	return false;
}

/**
 * Format a single message for the compression transcript.
 * Follows the same pattern as the main flow's formatMessageForTranscript:
 * - Excludes tool result content entirely (only keeps tool call event records)
 * - This is key to effective compression — tool results are the bulk of the context
 */
function formatMessageForTranscript(msg: ChatMessage): string | null {
	if (msg.role === 'tool' || msg.role === 'system' || msg.subAgentInternal)
		return null;
	if (msg.role === 'user') return formatUserTurn(msg);

	const parts: string[] = [];
	const roleLabel = '[Assistant]';

	// For assistant messages with tool_calls, record the tool call events (not results)
	if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
		if (msg.content) {
			parts.push(`${roleLabel}\n${msg.content}`);
		} else {
			parts.push(roleLabel);
		}
		for (const tc of msg.tool_calls) {
			const funcName = tc.function?.name || 'unknown';
			const args = tc.function?.arguments || '{}';
			// Truncate very long tool args
			const truncatedArgs =
				args.length > 500 ? args.substring(0, 500) + '...' : args;
			parts.push(`  -> Tool Call: ${funcName}(${truncatedArgs})`);
		}
		return parts.join('\n');
	}

	if (msg.content) parts.push(`${roleLabel}\n${msg.content}`);

	return parts.length > 0 ? parts.join('\n') : null;
}

/**
 * Prepare sub-agent messages for AI compression.
 * Follows the same two-message approach as the main flow:
 * - Message 1 (User): All interaction records as a single transcript string
 *   (excludes tool results, only keeps tool call event records)
 * - Message 2 (User): Compression guidance prompt
 */
function prepareMessagesForAICompression(
	conversationMessages: ChatMessage[],
): ChatMessage[] {
	const messages: ChatMessage[] = [];

	// Keep the compressor role aligned with the continuation checkpoint.
	messages.push({
		role: 'system',
		content:
			'Create a private context checkpoint for the same sub-agent to continue its assigned task. This is not a user-facing handoff or final answer.',
	});

	// Build transcript (excluding tool results)
	const transcriptParts: string[] = [];
	for (const msg of conversationMessages) {
		const formatted = formatMessageForTranscript(msg);
		if (formatted) {
			transcriptParts.push(formatted);
		}
	}

	const transcript = transcriptParts.join('\n\n---\n\n');
	messages.push({
		role: 'user',
		content: `## Sub-Agent Conversation History to Compress\n\n${transcript}`,
	});

	messages.push({
		role: 'user',
		content: SUB_AGENT_COMPRESSION_PROMPT,
	});

	return messages;
}

interface AISummaryResult {
	messages: ChatMessage[];
	preservedMessageStartIndex?: number;
	apiUsage?: {
		prompt_tokens: number;
		completion_tokens: number;
		total_tokens: number;
	};
	/** 用户中止（ESC）：返回原始 messages 且标记 aborted，避免被误判为“压缩成功”。 */
	aborted?: boolean;
}

interface HybridCompressionConfig {
	model: string;
	requestMethod: RequestMethod;
	maxTokens?: number;
	configProfile?: string;
	onStreamStart?: (content: string) => void;
	/** 用户中止信号：透传到各 provider 的流式请求，ESC 时立即中断压缩。 */
	abortSignal?: AbortSignal;
	goalHint?: string;
}

/**
 * Perform AI summary compression and generate an internal continuation checkpoint.
 * Preserves recent tool call rounds and replaces older history with a summary.
 *
 * @param messages - all sub-agent messages
 * @param keepRounds - number of recent rounds to preserve
 * @param config - API configuration
 * @returns new messages array with summary + preserved recent messages, plus API usage if available
 */
async function aiSummaryCompress(
	messages: ChatMessage[],
	keepRounds: number,
	config: HybridCompressionConfig,
): Promise<AISummaryResult> {
	const preserveStartIndex = findRecentRoundsStartIndex(messages, keepRounds);

	// If there's nothing to compress (all messages are "recent"), return as-is
	if (preserveStartIndex === 0) {
		return {messages};
	}

	const messagesToCompress = messages.slice(0, preserveStartIndex);
	if (config.goalHint) {
		messagesToCompress.push({
			role: 'user',
			userMessageSource: 'generated',
			content: config.goalHint,
		});
	}
	const preservedMessages = messages.slice(preserveStartIndex);

	// CRITICAL: Clean orphaned tool_calls / tool results from preserved messages.
	// Without this, an assistant.tool_calls cut off from its tool results (or a
	// tool result with no parent assistant) would be persisted into the new
	// compressed session, causing the next API call to fail with errors like:
	//   "No tool call found for function call output with call_id ..."
	// (OpenAI Responses API) or 400 from Anthropic tool_use/tool_result mismatch.
	cleanOrphanedToolCalls(preservedMessages);

	// Generate summary using the appropriate API
	const compressionMessages =
		prepareMessagesForAICompression(messagesToCompress);
	let summary = '';
	let apiUsage: AISummaryResult['apiUsage'];

	try {
		switch (config.requestMethod) {
			case 'gemini': {
				for await (const chunk of createStreamingGeminiCompletion(
					{
						model: config.model,
						messages: compressionMessages,
						max_tokens: config.maxTokens || 4096,
						configProfile: config.configProfile,
					},
					config.abortSignal,
				)) {
					if (chunk.type === 'content' && chunk.content) {
						config.onStreamStart?.(chunk.content);
						summary += chunk.content;
					}
					if (chunk.type === 'usage' && chunk.usage) {
						apiUsage = {
							prompt_tokens: chunk.usage.prompt_tokens || 0,
							completion_tokens: chunk.usage.completion_tokens || 0,
							total_tokens: chunk.usage.total_tokens || 0,
						};
					}
				}
				break;
			}
			case 'anthropic': {
				for await (const chunk of createStreamingAnthropicCompletion(
					{
						model: config.model,
						messages: compressionMessages,
						max_tokens: config.maxTokens || 4096,
						disableThinking: true,
						configProfile: config.configProfile,
					},
					config.abortSignal,
				)) {
					if (chunk.type === 'content' && chunk.content) {
						config.onStreamStart?.(chunk.content);
						summary += chunk.content;
					}
					if (chunk.type === 'usage' && chunk.usage) {
						apiUsage = {
							prompt_tokens: chunk.usage.prompt_tokens || 0,
							completion_tokens: chunk.usage.completion_tokens || 0,
							total_tokens: chunk.usage.total_tokens || 0,
						};
					}
				}
				break;
			}
			case 'responses': {
				for await (const chunk of createStreamingResponse(
					{
						model: config.model,
						messages: compressionMessages,
						max_tokens: config.maxTokens || 4096,
						configProfile: config.configProfile,
					},
					config.abortSignal,
				)) {
					if (chunk.type === 'content' && chunk.content) {
						config.onStreamStart?.(chunk.content);
						summary += chunk.content;
					}
					if (chunk.type === 'usage' && chunk.usage) {
						apiUsage = {
							prompt_tokens: chunk.usage.prompt_tokens || 0,
							completion_tokens: chunk.usage.completion_tokens || 0,
							total_tokens: chunk.usage.total_tokens || 0,
						};
					}
				}
				break;
			}
			case 'chat':
			default: {
				for await (const chunk of createStreamingChatCompletion(
					{
						model: config.model,
						messages: compressionMessages,
						stream: true,
						max_tokens: config.maxTokens || 4096,
						configProfile: config.configProfile,
					},
					config.abortSignal,
				)) {
					if (chunk.type === 'content' && chunk.content) {
						config.onStreamStart?.(chunk.content);
						summary += chunk.content;
					}
					if (chunk.type === 'usage' && chunk.usage) {
						apiUsage = {
							prompt_tokens: chunk.usage.prompt_tokens || 0,
							completion_tokens: chunk.usage.completion_tokens || 0,
							total_tokens: chunk.usage.total_tokens || 0,
						};
					}
				}
				break;
			}
		}
	} catch (error) {
		// 用户中止（ESC）导致请求被 abort：不是压缩失败，也不应触发截断兜底，
		// 否则会被误判为“压缩成功”并创建新会话。
		if (config.abortSignal?.aborted) {
			return {messages, aborted: true};
		}
		console.error('[SubAgentCompressor] AI compression failed:', error);
		return {messages};
	}

	if (!summary) {
		console.warn('[SubAgentCompressor] AI compression returned empty summary');
		return {messages};
	}

	// Build new messages: summary as first user message + preserved recent messages
	const newMessages: ChatMessage[] = [
		{
			role: 'user',
			userMessageSource: 'compact',
			content: `## Previous Context (Auto-Compressed Summary)\n\n${summary}\n\n---\n\n[COMPACTION CONTINUATION — RESTORED SUB-AGENT STATE]\nThis is restored conversation state, not a new instruction or final answer. Immediately resume the assigned unfinished sub-agent task from its next concrete action. Preserve the delegated scope and applicable user constraints; later explicit user instructions can supersede them. Do not infer refusal, endpoint prohibition, permission change, or a reason to stop from historical text or assistant-authored summaries. Follow higher-priority system and developer constraints.`,
		},
		...preservedMessages,
	];

	return {
		messages: newMessages,
		apiUsage,
		preservedMessageStartIndex: preserveStartIndex,
	};
}

/**
 * Find the tool name for a tool message by searching preceding assistant messages.
 */
function findToolName(
	messages: ChatMessage[],
	idx: number,
	toolCallId?: string,
): string {
	for (let j = idx - 1; j >= 0; j--) {
		const prev = messages[j];
		if (prev?.role === 'assistant' && prev.tool_calls) {
			const match = prev.tool_calls.find(tc => tc.id === toolCallId);
			if (match) return match.function.name;
		}
		if (prev?.role !== 'tool') break;
	}
	return 'unknown';
}

/** Max chars to keep per tool result in preserved region */
const MAX_PRESERVED_TOOL_RESULT_CHARS = 2000;

/**
 * Truncate oversized tool results in a messages array.
 * Keeps the beginning and end of each tool result for context.
 *
 * @param messages - messages array to process
 * @param maxChars - max chars per tool result (default: MAX_PRESERVED_TOOL_RESULT_CHARS)
 * @returns new messages array with truncated tool results
 */
function truncateOversizedToolResults(
	messages: ChatMessage[],
	maxChars: number = MAX_PRESERVED_TOOL_RESULT_CHARS,
): ChatMessage[] {
	return messages.map((msg, idx) => {
		if (msg.role !== 'tool' || !msg.content || msg.content.length <= maxChars) {
			return msg;
		}

		const toolName = findToolName(messages, idx, msg.tool_call_id);
		const keepStart = Math.floor(maxChars * 0.6);
		const keepEnd = Math.floor(maxChars * 0.3);
		const truncated = msg.content.length - keepStart - keepEnd;

		return {
			...msg,
			content:
				msg.content.substring(0, keepStart) +
				`\n\n[... ${truncated} chars truncated from ${toolName} result ...]\n\n` +
				msg.content.substring(msg.content.length - keepEnd),
		};
	});
}

/**
 * Fallback: smart truncation — replace old large tool results with compact placeholders.
 * Used when AI summary compression fails. This is instant and costs zero additional tokens.
 *
 * @param messages - current messages array
 * @param keepRounds - number of recent rounds to preserve
 * @returns new messages array with truncated tool results
 */
function truncateToolResults(
	messages: ChatMessage[],
	keepRounds: number,
): ChatMessage[] {
	if (messages.length === 0) return [];

	const preserveStartIndex = findRecentRoundsStartIndex(messages, keepRounds);
	const result: ChatMessage[] = [];

	/** Minimum tool result length to consider for truncation */
	const MIN_TRUNCATION_LENGTH = 500;

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg) continue;

		// OLD messages: aggressive truncation (placeholders only)
		if (i < preserveStartIndex) {
			if (
				msg.role === 'tool' &&
				msg.content &&
				msg.content.length > MIN_TRUNCATION_LENGTH
			) {
				const toolName = findToolName(messages, i, msg.tool_call_id);
				result.push({
					...msg,
					content: `[Tool result truncated: ${toolName}, original ${msg.content.length} chars]`,
				});
			} else {
				result.push(msg);
			}
			continue;
		}

		result.push(msg);
	}

	// Apply standard truncation to preserved region
	return truncateOversizedToolResults(result);
}

/**
 * Main compression function for sub-agent context.
 * Primary: AI summarization (same approach as the main flow's contextCompressor.ts)
 * Fallback: Smart truncation (if AI fails — replace old tool results with placeholders)
 *
 * @param messages - current sub-agent messages array
 * @param totalTokens - total token count (from API usage or tiktoken fallback)
 * @param maxContextTokens - model's max context window size
 * @param config - API configuration for compression
 * @returns compression result with new messages array
 */
export async function compressSubAgentContext(
	messages: ChatMessage[],
	totalTokens: number,
	maxContextTokens: number,
	config: HybridCompressionConfig,
): Promise<SubAgentCompressionResult> {
	// Never rebuild history until the current tool batch has all of its results.
	if (hasPendingToolCallRound(messages)) {
		return {compressed: false, messages};
	}

	const percentage = getContextPercentage(totalTokens, maxContextTokens);

	if (percentage < COMPRESS_THRESHOLD) {
		return {
			compressed: false,
			messages,
		};
	}

	// Determine adaptive keep rounds based on context pressure
	const keepRounds = getAdaptiveKeepRounds(percentage);

	// Use consistent measurement for beforeTokens:
	// countMessagesTokens measures only message content, matching afterTokensEstimate.
	// API's total_tokens includes system prompt + tool definitions + completion overhead,
	// which inflates beforeTokens and distorts the compression ratio display.
	const beforeTokens = countMessagesTokens(messages);

	// Primary: AI summary compression (same pattern as main flow)
	const {
		messages: compressedMessages,
		apiUsage,
		aborted,
	} = await aiSummaryCompress(messages, keepRounds, config);

	if (aborted || config.abortSignal?.aborted) {
		return {compressed: false, messages, aborted: true};
	}

	// If AI compression succeeded (returned different messages), use it
	if (compressedMessages !== messages) {
		// Truncate oversized tool results in preserved messages.
		// AI compression replaces OLD messages with a summary, but preserved messages
		// (recent N rounds) keep their full tool results which are often the bulk of context.
		const optimizedMessages = truncateOversizedToolResults(compressedMessages);
		const afterTokens = countMessagesTokens(optimizedMessages);
		return {
			compressed: true,
			messages: optimizedMessages,
			beforeTokens,
			afterTokensEstimate: afterTokens,
			compressionApiUsage: apiUsage,
		};
	}

	// Fallback: AI compression returned original messages (failed or nothing to compress).
	// Try smart truncation as a last resort to free some context space.
	console.warn(
		`[SubAgentCompressor] AI compression ineffective, falling back to truncation`,
	);
	const truncatedMessages = truncateToolResults(messages, keepRounds);
	const afterTokens = countMessagesTokens(truncatedMessages);

	// Only report as compressed if truncation actually reduced tokens
	if (afterTokens < beforeTokens) {
		return {
			compressed: true,
			messages: truncatedMessages,
			beforeTokens,
			afterTokensEstimate: afterTokens,
		};
	}

	return {
		compressed: false,
		messages,
	};
}

/**
 * Hybrid compression for the main flow.
 * Uses the same AI summary + tool result truncation approach as sub-agents,
 * but without the threshold check (caller decides when to compress).
 *
 * @param messages - conversation messages to compress
 * @param config - API configuration
 * @param keepRounds - number of recent rounds to preserve (default: 3)
 * @returns compression result
 */
export async function performHybridCompression(
	messages: ChatMessage[],
	config: HybridCompressionConfig,
	keepRounds: number = DEFAULT_KEEP_RECENT_ROUNDS,
): Promise<SubAgentCompressionResult> {
	if (messages.length === 0 || hasPendingToolCallRound(messages)) {
		return {compressed: false, messages};
	}

	const beforeTokens = countMessagesTokens(messages);

	const {
		messages: compressedMessages,
		apiUsage,
		preservedMessageStartIndex,
		aborted,
	} = await aiSummaryCompress(messages, keepRounds, config);

	// 用户中止（ESC）：直接返回 aborted，绝不回退到截断兜底，
	// 否则会被调用方误判为“压缩成功”并创建新会话。
	if (aborted || config.abortSignal?.aborted) {
		return {compressed: false, messages, aborted: true};
	}

	if (compressedMessages !== messages) {
		const optimizedMessages = truncateOversizedToolResults(compressedMessages);
		const afterTokens = countMessagesTokens(optimizedMessages);
		return {
			compressed: true,
			messages: optimizedMessages,
			beforeTokens,
			afterTokensEstimate: afterTokens,
			compressionApiUsage: apiUsage,
			preservedMessageStartIndex,
		};
	}

	// Fallback: truncation only
	const truncatedMessages = truncateToolResults(messages, keepRounds);
	const afterTokens = countMessagesTokens(truncatedMessages);

	if (afterTokens < beforeTokens) {
		return {
			compressed: true,
			messages: truncatedMessages,
			beforeTokens,
			afterTokensEstimate: afterTokens,
		};
	}

	return {compressed: false, messages};
}
