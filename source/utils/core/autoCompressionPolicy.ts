import type {ApiConfig} from '../config/apiConfig.js';
import type {ChatMessage} from '../../api/types.js';
import {countModelTurns} from './compactRecovery.js';

export function getAutoCompressionPolicy(config: Partial<ApiConfig>) {
	const mode = config.autoCompressMode === 'balanced' ? 'balanced' : 'token';
	const maxTurns =
		Number.isInteger(config.maxConversationTurns) &&
		config.maxConversationTurns! >= 2
			? config.maxConversationTurns!
			: 100;
	const turnThreshold =
		Number.isInteger(config.autoCompressTurnThreshold) &&
		config.autoCompressTurnThreshold! > 0 &&
		config.autoCompressTurnThreshold! < maxTurns
			? config.autoCompressTurnThreshold!
			: Math.max(1, Math.floor(maxTurns * 0.85));
	return {
		enabled: config.enableAutoCompress !== false,
		mode,
		maxTurns,
		turnThreshold,
		tokenThreshold:
			typeof config.autoCompressThreshold === 'number' &&
			Number.isFinite(config.autoCompressThreshold) &&
			config.autoCompressThreshold > 0 &&
			config.autoCompressThreshold <= 100
				? config.autoCompressThreshold
				: 80,
	};
}

export function getConversationModelTurns(
	session: {messages: readonly ChatMessage[]; modelTurnCount?: number} | null,
): number {
	if (!session) return 0;
	return Math.max(
		countModelTurns(session.messages),
		Number.isFinite(session.modelTurnCount) ? session.modelTurnCount! : 0,
	);
}

export function getAutoCompressionDecision(
	config: Partial<ApiConfig>,
	percentage: number,
	session: {messages: readonly ChatMessage[]; modelTurnCount?: number} | null,
) {
	const policy = getAutoCompressionPolicy(config);
	const turns = getConversationModelTurns(session);
	const turnLimit = policy.mode === 'balanced' && turns >= policy.turnThreshold;
	return {
		...policy,
		turns,
		turnLimit,
		shouldCompress:
			policy.enabled && (percentage >= policy.tokenThreshold || turnLimit),
	};
}
