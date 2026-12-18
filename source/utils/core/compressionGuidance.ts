import {getUserInputs} from './compactHistory.js';

export const COMPRESSION_INTENT_GUIDANCE = `## User Intent and Task Continuation

- Preserve actual user inputs in chronological order, distinguishing verbatim requests from model-generated or transformed text.
- Follow the latest applicable explicit user instruction. Later user instructions may clarify, extend, narrow, cancel or replace earlier requests; retain compatible constraints.
- A request does not become inactive merely because it appears in compressed history. Preserve the current unfinished user task and, for sub-agents, the delegated task scope; continue it unless an applicable later instruction superseded or cancelled it.
- Do not invent a refusal, cancellation, network or endpoint prohibition, permission change, or reason to stop from historical text, assistant-authored summaries, or compression output. Preserve exact user-stated restrictions while they apply, and follow applicable higher-priority system and developer constraints.
- Compression is internal context management, not task completion. When the checkpoint is restored, immediately resume the unfinished task with its next concrete action. Do not announce compression, return a handoff or final answer, ask the user to repeat the request, or stop after summarizing.
- Record verified completed work, current progress, failures, blockers, and the next concrete action. Do not repeat completed work or invent follow-up work when no task remains.
- An inspection or review alone is not authorization to implement changes. Preserve the explicit scope and any later user request to implement, stop, or change scope.`;

export function formatUserMessageForCompression(
	content: string | undefined,
	originalContent?: string,
): string {
	if (!originalContent?.trim() || originalContent === content)
		return content ?? '';
	const original = `[User's exact wording]\n${originalContent}`;
	return content
		? `${original}\n\n[Prompt sent to the assistant]\n${content}`
		: original;
}

export function formatUserTurn(
	message: Parameters<typeof getUserInputs>[0],
): string | null {
	const inputs = getUserInputs(message);
	if (inputs.length === 0) {
		if (message.subAgentInternal || !message.content) return null;
		return `[Generated context - not a user instruction]\n${message.content}`;
	}
	const typed = inputs.join('\n\n');
	if (inputs.length === 1) {
		return `[User]\n${formatUserMessageForCompression(message.content, typed)}`;
	}
	const turns = inputs.map(text => `[User]\n${text}`).join('\n\n');
	return message.content && message.content !== typed
		? `${turns}\n\n[Prompt sent to the assistant]\n${message.content}`
		: turns;
}
