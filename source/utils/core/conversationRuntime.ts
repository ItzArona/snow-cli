let activeLeadLoops = 0;

export function isLeadConversationRunning(): boolean {
	return activeLeadLoops > 0;
}

export async function withLeadConversation<T>(
	run: () => Promise<T>,
): Promise<T> {
	activeLeadLoops++;
	try {
		return await run();
	} finally {
		activeLeadLoops--;
	}
}
