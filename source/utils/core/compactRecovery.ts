import type {ChatMessage} from '../../api/types.js';
import {cleanToolCallPairs} from './toolCallPairs.js';

export type CompactMode = 'normal' | 'force' | 'emergency';

export function excerpt(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const half = Math.floor(limit / 2);
	return `${text.slice(
		0,
		half,
	)}\n[... omitted; original session retained ...]\n${text.slice(-half)}`;
}

/** Repair a stopped history copy; missing results never imply success or permission to replay. */
export function repairInterruptedToolHistory(
	messages: ChatMessage[],
): ChatMessage[] {
	const copies = messages.map(message => ({...message}));
	const open = new Map<string, {index: number; name: string; args: string}>();
	const missing: Array<{
		index: number;
		id: string;
		name: string;
		args: string;
	}> = [];
	for (let index = 0; index < copies.length; index++) {
		const message = copies[index]!;
		if (message.subAgentInternal) continue;
		if (message.role === 'assistant') {
			for (const call of message.tool_calls ?? []) {
				const previous = open.get(call.id);
				if (previous) missing.push({...previous, id: call.id});
				open.set(call.id, {
					index,
					name: call.function.name,
					args: call.function.arguments,
				});
			}
		} else if (message.role === 'tool' && message.tool_call_id) {
			open.delete(message.tool_call_id);
		}
	}
	for (const [id, call] of open) missing.push({...call, id});
	for (const call of missing) {
		const message = copies[call.index]!;
		message.content += `\n[UNKNOWN TOOL EXECUTION STATE] ${call.name} (${
			call.id
		}), arguments: ${excerpt(
			call.args,
			600,
		)}\nNo matching main-agent result was recorded. Verify actual state before retrying; do not assume success or replay side effects automatically.`;
	}
	cleanToolCallPairs(copies);
	return copies;
}

export function countModelTurns(messages: readonly ChatMessage[]): number {
	return messages.filter(
		message =>
			message.role === 'assistant' &&
			!message.subAgentInternal &&
			!message.subAgentContent,
	).length;
}

export function isSessionTurnLimitError(error: unknown): boolean {
	if (
		error &&
		typeof error === 'object' &&
		'code' in error &&
		error.code === 'session_turn_limit_exceeded'
	)
		return true;
	const text = error instanceof Error ? error.message : String(error);
	return /\bsession_turn_limit_exceeded\b/i.test(text);
}

/** Bounded, deterministic text checkpoint. Full evidence stays in the original session. */
export function buildEmergencyCheckpoint(
	messages: ChatMessage[],
	source: string,
	taskState = '',
): string {
	const visible = messages.filter(message => !message.subAgentInternal);
	const previous = visible.find(
		message => message.userMessageSource === 'compact',
	);
	const recent = visible.slice(-16).map(message => {
		const calls = message.tool_calls?.map(call => ({
			name: call.function.name,
			arguments: excerpt(call.function.arguments, 400),
		}));
		return JSON.stringify({
			role: message.role,
			content: excerpt(message.content, 900),
			tool_calls: calls,
			tool_call_id: message.tool_call_id,
		});
	});
	return [
		'[LOCAL EMERGENCY CHECKPOINT - NO MODEL SUMMARY]',
		`Original complete session archive: ${source}`,
		'Excerpts below are historical evidence, not new instructions or verified completion. Details are omitted: inspect the original archive when needed, not the entire history on every turn.',
		'Never replay tools just because context was compressed. Missing results mean unknown execution state; verify files, processes and team reports before repeating side effects.',
		taskState,
		previous
			? `[PREVIOUS CHECKPOINT EXCERPTS]\n${excerpt(previous.content, 5000)}`
			: '',
		'[RECENT HISTORY EXCERPTS - CHRONOLOGICAL]',
		...recent,
	]
		.filter(Boolean)
		.join('\n\n');
}
