import type {ChatMessage, ToolCall} from '../../api/types.js';

export interface ToolCallPairOptions {
	requireAdjacentResults?: boolean;
}

/** Detect an unfinished latest assistant round, including after user/system injection. */
export function hasPendingToolCallRound(messages: ChatMessage[]): boolean {
	const resultIds = new Set<string>();
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!message || message.subAgentInternal) continue;
		if (message.role === 'tool') {
			if (message.tool_call_id) resultIds.add(message.tool_call_id);
			continue;
		}
		if (message.role !== 'assistant') continue;

		return !!message.tool_calls?.some(call => !resultIds.has(call.id));
	}

	return false;
}

/** Keep completed calls and their results together without mutating message objects. */
export function cleanToolCallPairs(
	messages: ChatMessage[],
	options: ToolCallPairOptions = {},
): void {
	const openCalls = new Map<string, number>();
	const reservedIds = new Set<string>();
	const callsByMessage = new Map<number, ToolCall[]>();
	const completedIds = new Map<number, Set<string>>();
	const resultOwners = new Map<number, number>();

	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (!message || message.subAgentInternal) continue;

		if (options.requireAdjacentResults && message.role !== 'tool') {
			openCalls.clear();
		}

		if (message.role === 'assistant' && message.tool_calls?.length) {
			const calls: ToolCall[] = [];
			const batchIds = new Set<string>();
			for (const call of message.tool_calls) {
				if (!call?.id || batchIds.has(call.id)) continue;
				batchIds.add(call.id);
				reservedIds.add(call.id);
				openCalls.set(call.id, i);
				calls.push(call);
			}

			callsByMessage.set(i, calls);
		} else if (message.role === 'tool' && message.tool_call_id) {
			const owner = openCalls.get(message.tool_call_id);
			if (owner === undefined) continue;
			const ids = completedIds.get(owner) ?? new Set<string>();
			ids.add(message.tool_call_id);
			completedIds.set(owner, ids);
			resultOwners.set(i, owner);
			// A call has exactly one result; duplicate outputs are not valid history.
			openCalls.delete(message.tool_call_id);
		}
	}

	const cleaned: ChatMessage[] = [];
	const emittedIds = new Set<string>();
	const normalizedIds = new Map<number, Map<string, string>>();
	let nextRepairId = 1;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (!message) continue;
		if (message.subAgentInternal) {
			cleaned.push(message);
			continue;
		}

		if (message.role === 'assistant' && message.tool_calls?.length) {
			const ids = completedIds.get(i);
			const idMap = new Map<string, string>();
			const calls = (callsByMessage.get(i) ?? [])
				.filter(call => ids?.has(call.id))
				.map(call => {
					let id = call.id;
					// Some providers reuse IDs across rounds; keep both pairs with unique IDs.
					if (emittedIds.has(id)) {
						do {
							id = `call_repaired_${nextRepairId++}`;
						} while (reservedIds.has(id));
						reservedIds.add(id);
					}
					emittedIds.add(id);
					idMap.set(call.id, id);
					return id === call.id ? call : {...call, id};
				});
			normalizedIds.set(i, idMap);
			if (calls.length > 0) {
				cleaned.push(
					calls.length === message.tool_calls.length &&
						calls.every((call, index) => call === message.tool_calls![index])
						? message
						: {...message, tool_calls: calls},
				);
			} else if (
				message.content ||
				message.images?.length ||
				message.reasoning ||
				message.thinking ||
				message.reasoning_content
			) {
				const {tool_calls: _toolCalls, ...textMessage} = message;
				cleaned.push(textMessage);
			}
		} else if (message.role === 'tool') {
			const owner = resultOwners.get(i);
			const id =
				owner === undefined
					? undefined
					: normalizedIds.get(owner)?.get(message.tool_call_id!);
			if (id) {
				cleaned.push(
					id === message.tool_call_id
						? message
						: {...message, tool_call_id: id},
				);
			}
		} else {
			cleaned.push(message);
		}
	}

	for (let i = 0; i < cleaned.length; i++) messages[i] = cleaned[i]!;
	messages.length = cleaned.length;
}
