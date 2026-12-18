import {
	registerCommand,
	type CommandResult,
} from '../execution/commandExecutor.js';
import {getSnowConfig, updateSnowConfig} from '../config/apiConfig.js';
import {sessionManager} from '../session/sessionManager.js';
import {getAutoCompressionDecision} from '../core/autoCompressionPolicy.js';
import type {CompactMode} from '../core/compactRecovery.js';

export const COMPACT_USAGE =
	'Usage: /compact [force|emergency|status] | /compact auto <balanced|token|off> [maxTurns=100] [triggerTurns=85]';

export async function handleCompactCommand(args = ''): Promise<CommandResult> {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const action = tokens[0] ?? 'normal';
	if (action === 'status' && tokens.length === 1) {
		const state = getAutoCompressionDecision(
			getSnowConfig(),
			0,
			sessionManager.getCurrentSession(),
		);
		return {
			success: true,
			action: 'info',
			message: `Auto compression: ${
				state.enabled ? state.mode : 'off'
			}; token threshold ${state.tokenThreshold}%; estimated model turns ${
				state.turns
			}/${state.maxTurns}; turn trigger ${
				state.turnThreshold
			}. Counts are local estimates, not the provider counter.`,
		};
	}
	if (action === 'auto') {
		const mode = tokens[1];
		if (mode === 'off' && tokens.length === 2) {
			await updateSnowConfig({enableAutoCompress: false});
			return {
				success: true,
				action: 'info',
				message: 'Automatic compression disabled for the active Profile.',
			};
		}
		if (
			(mode !== 'balanced' && mode !== 'token') ||
			tokens.length > (mode === 'balanced' ? 4 : 2)
		)
			return {success: false, message: COMPACT_USAGE};
		const max = tokens[2] === undefined ? 100 : Number(tokens[2]);
		const threshold =
			tokens[3] === undefined ? Math.floor(max * 0.85) : Number(tokens[3]);
		if (
			!Number.isInteger(max) ||
			max < 2 ||
			!Number.isInteger(threshold) ||
			threshold < 1 ||
			threshold >= max
		)
			return {success: false, message: COMPACT_USAGE};
		await updateSnowConfig({
			enableAutoCompress: true,
			autoCompressMode: mode,
			...(mode === 'balanced'
				? {maxConversationTurns: max, autoCompressTurnThreshold: threshold}
				: {}),
		});
		return {
			success: true,
			action: 'info',
			message:
				mode === 'balanced'
					? `Balanced auto compression enabled for the active Profile: token threshold OR ${threshold}/${max} estimated model turns; failed/skipped compaction falls back to a local checkpoint.`
					: 'Token-only auto compression enabled for the active Profile.',
		};
	}
	if (tokens.length > 1 || !['normal', 'force', 'emergency'].includes(action))
		return {success: false, message: COMPACT_USAGE};
	return {
		success: true,
		action: 'compact',
		compactMode: action as CompactMode,
		message: 'Compressing conversation history...',
	};
}

registerCommand('compact', {execute: handleCompactCommand});
export default {};
