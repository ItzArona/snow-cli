import type {Message} from '../../../ui/components/chat/MessageList.js';
import type {CompressionStatus} from '../../../ui/components/compression/CompressionStatus.js';
import {getSnowConfig} from '../../../utils/config/apiConfig.js';
import {
	performAutoCompression,
	isCompressionAborted,
} from '../../../utils/core/autoCompress.js';
import {sessionManager} from '../../../utils/session/sessionManager.js';
import {compressionCoordinator} from '../../../utils/core/compressionCoordinator.js';
import {cleanToolCallPairs} from '../../../utils/core/toolCallPairs.js';
import {getAutoCompressionDecision} from '../../../utils/core/autoCompressionPolicy.js';

export type AutoCompressOptions = {
	getCurrentContextPercentage?: () => number;
	setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
	clearSavedMessages?: () => void;
	setRemountKey?: React.Dispatch<React.SetStateAction<number>>;
	setContextUsage: React.Dispatch<React.SetStateAction<any>>;
	setSnapshotFileCount?: React.Dispatch<
		React.SetStateAction<Map<number, number>>
	>;
	setIsStreaming?: React.Dispatch<React.SetStateAction<boolean>>;
	freeEncoder: () => void;
	compressingLabel?: string;
	onCompressionStatus?: (status: CompressionStatus | null) => void;
	setIsAutoCompressing?: (value: boolean) => void;
	systemMessages?: import('../../../api/types.js').ChatMessage[];
};

export type AutoCompressResult = {
	compressed: boolean;
	hookFailed: boolean;
	hookErrorDetails?: any;
	updatedConversationMessages?: any[];
	accumulatedUsage?: any;
};

/**
 * Check if auto-compression is needed and perform it.
 * This logic is reused in two places: after tool execution and before pending messages.
 */
export async function handleAutoCompression(
	options: AutoCompressOptions,
): Promise<AutoCompressResult> {
	const config = getSnowConfig();

	const sessionBeforeCompression = sessionManager.getCurrentSession();
	const decision = getAutoCompressionDecision(
		config,
		options.getCurrentContextPercentage?.() ?? 0,
		sessionBeforeCompression,
	);
	if (!decision.shouldCompress) return {compressed: false, hookFailed: false};

	options.setIsAutoCompressing?.(true);

	// Acquire the compression lock so teammates / sub-agents pause at
	// their next loop boundary and don't mutate shared state concurrently.
	await compressionCoordinator.acquireLock('main');

	try {
		const compressingMessage: Message = {
			role: 'assistant',
			content: options.compressingLabel || '✵ Auto-compressing context...',
			streaming: false,
		};
		options.setMessages(prev => [...prev, compressingMessage]);

		const session = sessionManager.getCurrentSession();

		// Set up status callback for UI display
		const onStatusUpdate = (status: CompressionStatus | null) => {
			options.onCompressionStatus?.(status);
		};

		let compressionResult = await performAutoCompression(
			session?.id,
			onStatusUpdate,
			{
				mode: decision.turnLimit ? 'force' : 'normal',
				requireTurnReduction: decision.turnLimit,
			},
		);
		// 用户按 ESC 中止了压缩：直接返回未压缩结果，不更新消息/上下文，也不回退到 emergency。
		if (isCompressionAborted(compressionResult)) {
			options.onCompressionStatus?.(null);
			options.setIsAutoCompressing?.(false);
			return {compressed: false, hookFailed: false};
		}

		if (!compressionResult && decision.mode === 'balanced') {
			compressionResult = await performAutoCompression(
				session?.id,
				onStatusUpdate,
				{mode: 'emergency', requireTurnReduction: decision.turnLimit},
			);
		}

		if (isCompressionAborted(compressionResult)) {
			options.onCompressionStatus?.(null);
			options.setIsAutoCompressing?.(false);
			return {compressed: false, hookFailed: false};
		}

		// Only clear status on success/hookFailed;
		// failed status will auto-dismiss after 5s (handled by performAutoCompression)
		if (compressionResult) {
			options.onCompressionStatus?.(null);
		}

		// Check if beforeCompress hook failed
		if (compressionResult && (compressionResult as any).hookFailed) {
			options.setIsAutoCompressing?.(false);
			return {
				compressed: false,
				hookFailed: true,
				hookErrorDetails: (compressionResult as any).hookErrorDetails,
			};
		}

		if (compressionResult && !isCompressionAborted(compressionResult)) {
			options.clearSavedMessages?.();
			options.setMessages(compressionResult.uiMessages);
			if (options.setRemountKey) {
				options.setRemountKey(prev => prev + 1);
			}

			let accumulatedUsage: any;
			if (compressionResult.usage) {
				options.setContextUsage(compressionResult.usage);
				accumulatedUsage = compressionResult.usage;
			}

			if (options.setSnapshotFileCount) {
				options.setSnapshotFileCount(new Map());
			}

			// Rebuild conversation messages from new session
			const updatedSession = sessionManager.getCurrentSession();
			const updatedConversationMessages: any[] = [
				...(options.systemMessages ?? []),
			];
			if (updatedSession && updatedSession.messages.length > 0) {
				updatedConversationMessages.push(
					...updatedSession.messages.filter(
						message => !message.subAgentInternal,
					),
				);
				cleanToolCallPairs(updatedConversationMessages);
			}

			options.setIsAutoCompressing?.(false);
			return {
				compressed: true,
				hookFailed: false,
				updatedConversationMessages,
				accumulatedUsage,
			};
		}
	} catch (error) {
		options.onCompressionStatus?.({
			step: 'failed',
			message: error instanceof Error ? error.message : 'Unknown error',
		});
		setTimeout(() => {
			options.onCompressionStatus?.(null);
		}, 5000);
	} finally {
		compressionCoordinator.releaseLock('main');
	}

	options.setIsAutoCompressing?.(false);
	return {compressed: false, hookFailed: false};
}
