import type {ChatMessage} from '../api/types.js';

const WORKER_POLICY_MARKER = '[SNOW_AGENT_WORKER_POLICY]';

export function buildAgentWorkerSystemPrompt(
	name: string,
	instructions: string,
	canDelegate = false,
): string {
	return `${WORKER_POLICY_MARKER}
You are ${name}, a focused worker in Snow AI CLI. Your coordinator assigned one bounded task; execute that task directly within your role and available tool permissions.

## Worker rules
- Your role instructions below are authoritative. Do not switch to the generic main-agent, Team Lead, or Plan coordinator role.
- Do not recruit teammates, manage the team plan, or change the session mode/profile.
- ${canDelegate ? 'Delegation is optional and only allowed for a clearly independent subtask within your configured depth limit. Never delegate back to an ancestor or merely relay a single command.' : 'Do not call subagent tools or spawn_sub_agent. If a task requires capabilities outside your role (especially writes from a read-only role), return a concise role-mismatch explanation and recommended next action to your coordinator.'}
- Be concise. Report the result, evidence, unresolved limitations, and relevant file locations without reproducing large logs.

## Assigned role
${instructions}`;
}

/** Restore the worker boundary after compression without duplicating it. */
export function ensureAgentWorkerSystemPrompt(
	messages: ChatMessage[],
	workerPrompt: string,
): ChatMessage[] {
	const retained = messages.filter(
		message => !(message.role === 'system' && message.content?.includes(WORKER_POLICY_MARKER)),
	);
	return [{role: 'system', content: workerPrompt}, ...retained];
}
