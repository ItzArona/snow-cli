import type {Message} from '../../ui/components/chat/MessageList.js';
import type {CompressionStatus} from '../../ui/components/compression/CompressionStatus.js';
import {
	sessionManager,
	type ChatMessage as SessionMessage,
} from '../session/sessionManager.js';
import {buildCompactMessages} from './compactHistory.js';
import {compressContext, type CompressionResult} from './contextCompressor.js';
import {performHybridCompression} from './subAgentContextCompressor.js';
import {performImageCompression} from './imageContextCompressor.js';
import {convertSessionMessagesToUI} from '../session/sessionConverter.js';
import {getSnowConfig} from '../config/apiConfig.js';
import {
	getHybridCompressEnabled,
	getImageCompressEnabled,
} from '../config/projectSettings.js';
import {getTodoService} from '../execution/mcpToolsManager.js';
import {goalManager, type GoalRecord} from '../task/goalManager.js';
import type {UsageInfo} from '../../api/chat.js';
import {
	buildEmergencyCheckpoint,
	countModelTurns,
	excerpt,
	repairInterruptedToolHistory,
	type CompactMode,
} from './compactRecovery.js';
import {hasPendingToolCallRound} from './toolCallPairs.js';
import {unifiedHooksExecutor} from '../execution/unifiedHooksExecutor.js';
import {interpretHookResult} from '../execution/hookResultInterpreter.js';
import {teamTracker} from '../execution/teamTracker.js';
import {getTeam} from '../team/teamConfig.js';
import {listTasks} from '../team/teamTaskList.js';

export interface ContextCompressionOptions {
	mode?: CompactMode;
	requireTurnReduction?: boolean;
	/** 用户中止信号：透传到各压缩路径，ESC 时立即中断压缩。 */
	abortSignal?: AbortSignal;
}

export interface ContextCompressionResult {
	uiMessages: Message[];
	usage: UsageInfo;
	hookFailed?: boolean;
	hookErrorDetails?: CompressionResult['hookErrorDetails'];
}

let compressionInProgress = false;

export async function executeContextCompression(
	sessionId?: string,
	onStatusUpdate?: (status: CompressionStatus) => void,
	optionsOrSignal: ContextCompressionOptions | AbortSignal = {},
) {
	const options: ContextCompressionOptions =
		optionsOrSignal &&
		typeof (optionsOrSignal as AbortSignal).aborted === 'boolean'
			? {abortSignal: optionsOrSignal as AbortSignal}
			: (optionsOrSignal as ContextCompressionOptions);
	if (compressionInProgress) {
		onStatusUpdate?.({
			step: 'skipped',
			message: 'Another compaction is already running',
			sessionId,
		});
		return null;
	}
	compressionInProgress = true;
	try {
		return await runContextCompression(sessionId, onStatusUpdate, options);
	} finally {
		compressionInProgress = false;
	}
}

async function getTaskCheckpoint(sessionId: string): Promise<string> {
	const todo = await getTodoService().getTodoList(sessionId);
	const teamName = teamTracker.getActiveTeamName();
	const team = teamName ? getTeam(teamName) : null;
	return [
		todo
			? '[TODO SNAPSHOT - structured state is copied separately]\n' +
			  excerpt(JSON.stringify(todo), 7000)
			: '',
		team
			? '[TEAM SNAPSHOT - do not recreate existing members]\n' +
			  excerpt(JSON.stringify({team, tasks: listTasks(team.name)}), 7000)
			: '',
	]
		.filter(Boolean)
		.join('\n\n');
}

/**
 * 构造 /goal 需求原文注入区块。
 *
 * 使用场景：executeContextCompression 创建压缩会话时，会把该区块拼到第一条 user
 * 消息的最前面（或 hybrid 分支的首条 user 消息内部），避免 AI 生成的 handover
 * 摘要改写 / 漯移用户原话。只拼原文，不加任何 paraphrase。
 */
function buildGoalObjectiveBlock(goal: GoalRecord): string {
	return [
		'[GOAL OBJECTIVE - VERBATIM, MUST NOT BE PARAPHRASED]',
		`Active goal (id=${goal.id}, status=${goal.status}):`,
		`"${goal.objective}"`,
		`Stored progress: runs=${goal.runCount}, tokensUsed=${
			goal.tokensUsed
		}, tokenBudget=${goal.tokenBudget ?? 'default'}, pendingContinuation=${
			goal.pendingContinuation
		}`,
		goal.lastExplanation
			? `Last recorded explanation: ${goal.lastExplanation}`
			: '',
		'',
		'This records the goal wording when compaction started. Later explicit user instructions or goal updates may change it.',
		'Follow the latest applicable user instruction and report goal revisions clearly.',
	].join('\n');
}

/**
 * 追加到待压缩消息末尾，让摘要模型在生成精炼的恢复检查点时保留
 * goal 相关的验证证据（文件路径、测试命令、进度状态）。
 * 这是对 buildGoalObjectiveBlock（事后注入 verbatim 原文）的补充——
 * 前者保证目标原文不丢，本函数保证支撑验证的上下文不丢。
 */
function buildGoalCompressionHint(goal: GoalRecord): string {
	return [
		'[COMPRESSION PRIORITY — ACTIVE GOAL]',
		`This conversation is actively pursuing a goal (id=${goal.id}):`,
		`"${goal.objective}"`,
		'',
		'When compressing the above conversation, preserve the goal history and current state:',
		'1. The EXACT stored goal objective text (verbatim), noting it may have been superseded by later explicit user instructions.',
		'2. All verification criteria and audit evidence: file paths inspected, test commands run, expected vs actual outputs.',
		'3. Progress tracking: which deliverables are verified-complete vs still pending.',
		'4. Blockers, unresolved decisions, or contradictions related to goal completion.',
		'5. Any todolist state or structured task breakdown referenced in the conversation.',
		'',
		'These details are critical for the goal continuation loop to function correctly after compression.',
		'Generic summaries that lose this specificity will break the automated verification process.',
	].join('\n');
}

/**
 * 执行上下文压缩
 * @param sessionId - 可选的会话ID，如果提供则使用该ID加载会话进行压缩
 * @param onStatusUpdate - 可选的状态更新回调，用于在UI中显示压缩进度
 * @returns 返回压缩后的UI消息列表和token使用信息，如果失败返回null
 */
async function runContextCompression(
	sessionId?: string,
	onStatusUpdate?: (status: CompressionStatus) => void,
	compressionOptions: ContextCompressionOptions = {},
): Promise<ContextCompressionResult | null> {
	try {
		// 必须提供 sessionId 才能执行压缩，避免压缩错误的会话
		if (!sessionId) {
			onStatusUpdate?.({
				step: 'skipped',
				message: 'No active session ID available',
			});
			return null;
		}

		// 用户已中止（ESC）：直接跳过压缩
		if (compressionOptions.abortSignal?.aborted) {
			return null;
		}

		// CRITICAL: Save current session to disk BEFORE loading for compression
		// This ensures all recently added messages (including tool_calls) are persisted
		// Otherwise loadSession might read stale data, causing compressed session to miss tool_calls
		onStatusUpdate?.({step: 'saving', sessionId});
		const currentSessionBeforeSave = sessionManager.getCurrentSession();
		if (currentSessionBeforeSave && currentSessionBeforeSave.id === sessionId) {
			await sessionManager.saveSession(currentSessionBeforeSave);
		}

		// 使用提供的 sessionId 加载会话（从文件读取，确保数据完整）
		onStatusUpdate?.({step: 'loading', sessionId});
		const currentSession = await sessionManager.getSessionSnapshot(sessionId);

		if (!currentSession) {
			onStatusUpdate?.({
				step: 'failed',
				message: `Failed to load session ${sessionId}`,
				sessionId,
			});
			return null;
		}

		if (currentSession.messages.length === 0) {
			onStatusUpdate?.({
				step: 'skipped',
				message: 'No messages to compress',
				sessionId,
			});
			return null;
		}

		const sourceMessages = JSON.stringify(currentSession.messages);
		const mode = compressionOptions.mode ?? 'normal';
		if (mode === 'normal' && hasPendingToolCallRound(currentSession.messages)) {
			onStatusUpdate?.({
				step: 'skipped',
				sessionId,
				message:
					'Unfinished tool round. Stop running tools, then use /compact force or /compact emergency. Missing results are not proof of success.',
			});
			return null;
		}
		const hookResult = await unifiedHooksExecutor.executeHooks(
			'beforeCompress',
			{
				messages: currentSession.messages,
				conversationJson: sourceMessages,
			},
		);
		const interpreted = interpretHookResult('beforeCompress', hookResult);
		if (interpreted.action === 'block') {
			onStatusUpdate?.({
				step: 'failed',
				sessionId,
				message: 'Blocked by beforeCompress hook',
			});
			return {
				uiMessages: [],
				usage: {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0},
				hookFailed: true,
				hookErrorDetails: interpreted.errorDetails,
			};
		}
		if (interpreted.action === 'warn' && interpreted.warningMessage)
			console.warn(interpreted.warningMessage);
		const chatMessages =
			mode === 'normal'
				? currentSession.messages.map(message => ({...message}))
				: repairInterruptedToolHistory(currentSession.messages);
		const taskState = await getTaskCheckpoint(currentSession.id);
		const activeGoalForCompression = await goalManager.loadGoalForSession(
			currentSession.id,
		);
		const goal = activeGoalForCompression
			? buildGoalObjectiveBlock(activeGoalForCompression)
			: undefined;
		const goalHint =
			activeGoalForCompression?.status === 'pursuing'
				? buildGoalCompressionHint(activeGoalForCompression)
				: undefined;

		// Check if Hybrid Compress mode is enabled
		const useHybridCompress = mode === 'normal' && getHybridCompressEnabled();
		const apiConfig = getSnowConfig();
		// Image compression produces PNG context and therefore requires the active model to support vision.
		const imageCompressionEnabled = getImageCompressEnabled();
		const useImageCompress =
			mode === 'normal' &&
			imageCompressionEnabled &&
			apiConfig.supportsVision !== false;

		let compressionStreamStarted = false;
		let compressionStreamScore = 0;
		let compressionProgress = 0;
		let compressionStreamLineBuffer = '';
		const compressionStreamLines: string[] = [];
		const MAX_COMPRESSION_STREAM_LINES = 80;
		const MAX_COMPRESSION_STREAM_LINE_LENGTH = 120;

		const appendCompressionStreamLine = (line: string) => {
			compressionStreamLines.push(line);
			if (compressionStreamLines.length > MAX_COMPRESSION_STREAM_LINES) {
				compressionStreamLines.splice(
					0,
					compressionStreamLines.length - MAX_COMPRESSION_STREAM_LINES,
				);
			}
		};

		const emitCompressionStreamUpdate = () => {
			onStatusUpdate?.({
				step: 'compressing',
				sessionId,
				progress: compressionProgress,
				streamStarted: compressionStreamStarted,
				streamContent: compressionStreamLines.join('\n'),
			});
		};

		const flushCompressionStreamBuffer = (force: boolean = false) => {
			if (!compressionStreamStarted) {
				return;
			}

			if (force && compressionStreamLineBuffer) {
				appendCompressionStreamLine(compressionStreamLineBuffer);
				compressionStreamLineBuffer = '';
			}

			if (compressionStreamLines.length === 0) {
				return;
			}

			emitCompressionStreamUpdate();
		};

		const notifyCompressionStreamStarted = (content?: string) => {
			if (!content) {
				return;
			}

			compressionStreamStarted = true;
			compressionStreamLineBuffer += content.replace(/\r\n?/g, '\n');

			let shouldEmit = false;
			const lineParts = compressionStreamLineBuffer.split('\n');
			compressionStreamLineBuffer = lineParts.pop() ?? '';

			for (const line of lineParts) {
				appendCompressionStreamLine(line);
				shouldEmit = true;
			}

			while (
				compressionStreamLineBuffer.length >= MAX_COMPRESSION_STREAM_LINE_LENGTH
			) {
				appendCompressionStreamLine(
					compressionStreamLineBuffer.slice(
						0,
						MAX_COMPRESSION_STREAM_LINE_LENGTH,
					),
				);
				compressionStreamLineBuffer = compressionStreamLineBuffer.slice(
					MAX_COMPRESSION_STREAM_LINE_LENGTH,
				);
				shouldEmit = true;
			}

			compressionStreamScore += Math.max(1, Math.ceil(content.length / 1500));

			const nextProgress = Math.min(
				90,
				10 + Math.floor((1 - Math.exp(-compressionStreamScore / 800)) * 80),
			);

			if (nextProgress > compressionProgress) {
				compressionProgress = nextProgress;
			}

			if (shouldEmit) {
				emitCompressionStreamUpdate();
			}
		};

		onStatusUpdate?.({
			step: 'compressing',
			sessionId,
			progress: 0,
			streamStarted: false,
			streamContent: '',
		});

		// All modes checkpoint exactly the prefix they replaced. Keep the original
		// messages (including tool pairing and diff metadata) in the remaining tail.
		let newSessionMessages: SessionMessage[];
		let cut = chatMessages.length;
		let usage: UsageInfo = {
			prompt_tokens: 0,
			completion_tokens: 0,
			total_tokens: 0,
		};
		let archive: string | undefined;
		let summary: string | undefined;
		let preserved: import('../../api/types.js').ChatMessage[] = [];
		const options = {
			onStreamStart: notifyCompressionStreamStarted,
			abortSignal: compressionOptions.abortSignal,
			goalHint,
			force: mode === 'force',
			beforeHookHandled: true,
		};
		let emergency = mode === 'emergency';
		const applyEmergency = () => {
			emergency = true;
			cut = currentSession.messages.length;
			preserved = [];
			archive = undefined;
			summary = buildEmergencyCheckpoint(
				repairInterruptedToolHistory(currentSession.messages),
				sessionManager.getSessionArchivePath(currentSession),
				taskState,
			);
		};
		const skip = () => {
			onStatusUpdate?.({
				step: 'skipped',
				message:
					'No reducible history or summary unavailable. Use /compact force, or /compact emergency for a local checkpoint.',
				sessionId,
			});
			return null;
		};

		const abortedSkip = () => {
			onStatusUpdate?.({
				step: 'skipped',
				message: 'Compression aborted',
				sessionId,
			});
			return null;
		};

		try {
			if (emergency) {
				if (compressionOptions.abortSignal?.aborted) return abortedSkip();
				applyEmergency();
			} else if (useHybridCompress) {
				const result = await performHybridCompression(chatMessages, {
					...options,
					model: apiConfig.advancedModel || 'gpt-5',
					requestMethod: apiConfig.requestMethod,
					maxTokens: apiConfig.maxTokens,
				});
				flushCompressionStreamBuffer(true);
				if (result.aborted || compressionOptions.abortSignal?.aborted) {
					return abortedSkip();
				}
				if (!result.compressed) return skip();
				if (result.preservedMessageStartIndex === undefined) {
					// Only tool results were shortened. Do not wrap or overwrite a real user turn.
					cut = 0;
					preserved = result.messages;
					archive = currentSession.imageContextArchive;
				} else {
					cut = result.preservedMessageStartIndex;
					summary = result.messages[0]!.content;
					preserved = result.messages.slice(1);
				}
				const estimate = result.afterTokensEstimate ?? 0;
				usage = {
					prompt_tokens: estimate,
					completion_tokens: result.compressionApiUsage?.completion_tokens ?? 0,
					total_tokens: estimate,
				};
			} else if (useImageCompress) {
				const result = await performImageCompression(
					chatMessages,
					currentSession.id,
					sessionManager.getProjectId(),
					currentSession.createdAt,
					currentSession.imageContextArchive,
					compressionOptions.abortSignal,
				);
				if (compressionOptions.abortSignal?.aborted) return abortedSkip();
				if (!result.compressed || !result.messages[0]) return skip();
				summary = result.messages[0].content;
				archive = result.archiveText;
				const estimate = result.afterTokensEstimate;
				usage = {
					prompt_tokens: estimate,
					completion_tokens: 0,
					total_tokens: estimate,
				};
			} else {
				const result = await compressContext(chatMessages, options);
				flushCompressionStreamBuffer(true);
				if (compressionOptions.abortSignal?.aborted) return abortedSkip();
				if (!result) {
					if (mode !== 'force') return skip();
					applyEmergency();
				} else {
					if (result.hookFailed) {
						onStatusUpdate?.({
							step: 'failed',
							message: 'Blocked by beforeCompress hook',
							sessionId,
						});
						return {
							uiMessages: [],
							usage: {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0},
							hookFailed: true,
							hookErrorDetails: result.hookErrorDetails,
						};
					}
					cut = result.preservedMessageStartIndex ?? chatMessages.length;
					summary =
						'[Context Summary from Previous Conversation]\n\n' + result.summary;
					preserved = result.preservedMessages ?? [];
					usage = result.usage;
				}
			}
		} catch (error) {
			if (compressionOptions.abortSignal?.aborted) return abortedSkip();
			if (mode !== 'force') throw error;
			applyEmergency();
		}
		if (
			compressionOptions.requireTurnReduction &&
			countModelTurns(preserved) >= countModelTurns(currentSession.messages)
		)
			applyEmergency();
		if (summary !== undefined && taskState && !emergency)
			summary += '\n\n' + taskState;
		if (summary !== undefined && mode !== 'normal') {
			const unknown = chatMessages
				.filter(message =>
					message.content.includes('[UNKNOWN TOOL EXECUTION STATE]'),
				)
				.map(message => excerpt(message.content, 1500));
			if (unknown.length) summary += '\n\n' + excerpt(unknown.join('\n'), 6000);
		}

		// Repaired arrays can be shorter; checkpoint indices always refer to the original archive.
		if (mode !== 'normal' || emergency) cut = currentSession.messages.length;
		const history = await sessionManager.getCompactHistory(currentSession, cut);
		if (summary === undefined) {
			newSessionMessages = preserved.map(message => ({
				timestamp: Date.now(),
				...message,
			}));
		} else {
			newSessionMessages = buildCompactMessages(
				history,
				summary,
				preserved,
				goal,
				!emergency && !useHybridCompress && useImageCompress,
			);
			if (emergency || useHybridCompress || useImageCompress) {
				const extra = Math.ceil(
					(newSessionMessages[0]!.content.length - summary.length) / 3,
				);
				usage.prompt_tokens += extra;
				usage.total_tokens += extra;
			}
		}

		if (emergency) {
			const estimate = Math.ceil(JSON.stringify(newSessionMessages).length / 3);
			usage = {
				prompt_tokens: estimate,
				completion_tokens: 0,
				total_tokens: estimate,
			};
		}
		const live = sessionManager.getCurrentSession();
		if (
			live?.id !== currentSessionBeforeSave?.id ||
			(live?.id === sessionId &&
				JSON.stringify(live.messages) !== sourceMessages)
		) {
			throw new Error(
				'Session changed during compaction. Original history retained; stop running work and retry.',
			);
		}
		const compressedSession = {
			...currentSession,
			...history,
			id: sessionManager.createSessionId(),
			createdAt: Date.now(),
			updatedAt: Date.now(),
			isTemporary: false,
			messages: newSessionMessages,
			messageCount: newSessionMessages.length,
			compressedFrom: currentSession.id,
			compressedAt: Date.now(),
			originalMessageIndex:
				mode === 'normal' && !emergency ? cut : currentSession.messages.length,
			imageContextArchive: archive,
			contextUsage: usage,
			modelTurnCount: countModelTurns(newSessionMessages),
		};
		await sessionManager.saveSession(compressedSession);
		await getTodoService().copyTodoList(
			currentSession.id,
			compressedSession.id,
		);
		let goalMigrated = false;
		let reloaded: Awaited<ReturnType<typeof sessionManager.loadSession>>;
		try {
			if (activeGoalForCompression) {
				await goalManager.migrateGoalToSession(
					currentSession.id,
					compressedSession.id,
				);
				goalMigrated = true;
				const {clearMCPToolsCache} = await import(
					'../execution/mcpToolsManager.js'
				);
				clearMCPToolsCache();
			}
			onStatusUpdate?.({step: 'loading', sessionId: compressedSession.id});
			reloaded = await sessionManager.loadSession(compressedSession.id);
			if (!reloaded) {
				throw new Error(
					'Compressed session activation blocked by onSessionStart; original session remains active.',
				);
			}
		} catch (error) {
			// Activation can fail by returning null or by throwing before the switch.
			if (
				goalMigrated &&
				sessionManager.getCurrentSession()?.id !== compressedSession.id
			) {
				await goalManager.migrateGoalToSession(
					compressedSession.id,
					currentSession.id,
				);
				const {clearMCPToolsCache} = await import(
					'../execution/mcpToolsManager.js'
				);
				clearMCPToolsCache();
			}
			throw error;
		}
		onStatusUpdate?.({step: 'completed', sessionId: compressedSession.id});
		return {
			uiMessages: convertSessionMessagesToUI(
				reloaded?.messages ?? newSessionMessages,
			),
			usage,
		};
	} catch (error) {
		if (compressionOptions.abortSignal?.aborted) {
			onStatusUpdate?.({
				step: 'skipped',
				message: 'Compression aborted',
				sessionId,
			});
			return null;
		}
		onStatusUpdate?.({
			step: 'failed',
			message:
				error instanceof Error ? error.message : 'Context compression failed',
		});
		return null;
	}
}
