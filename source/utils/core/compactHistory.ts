import type {ChatMessage} from '../../api/types.js';
import type {
	ChatMessage as SessionMessage,
	Session,
} from '../session/sessionManager.js';

// Only the compressed prefix is checkpointed. Hybrid's uncompressed tail is
// still in messages and must not be appended a second time on the next compact.
export interface CompactHistory {
	initialUserPrompt?: string;
	recentUserMessages: string[];
}

const MAX_RECENT = 8;
const MAX_QUOTE = 1024;
const MAX_INITIAL = 4096;

export function userInputMetadata(inputs: string[] | null) {
	if (!inputs) return {userMessageSource: 'generated' as const};
	return {
		userMessageSource: 'input' as const,
		originalContent: inputs.join('\n\n'),
		originalUserMessages: inputs.length > 1 ? inputs : undefined,
	};
}

// Old sessions have no provenance. Match only Snow's leading markers, never
// search inside a person's message or parse quotes out of model-written prose.
const generatedPrefixes = [
	'[INITIAL USER REQUEST -',
	'[Context Summary from Previous Conversation]',
	'## Previous Context (Auto-Compressed Summary)',
	'[Image Compressed Context]',
	'[GOAL OBJECTIVE -',
	'[GOAL CONTINUATION]',
	'[GOAL BUDGET LIMIT REACHED]',
	'[COMPRESSION PRIORITY',
	'[Spawned Sub-Agent Result]',
	'## Current TODO List',
];

function isLegacyContext(text: string): boolean {
	const start = text.trimStart();
	return generatedPrefixes.some(prefix => start.startsWith(prefix));
}

type HistoryMessage = Partial<
	Pick<
		ChatMessage,
		| 'content'
		| 'originalContent'
		| 'originalUserMessages'
		| 'userMessageSource'
		| 'subAgentInternal'
		| 'imageContextCompressed'
	>
> & {role: string};

export function getUserInputs(message: HistoryMessage): string[] {
	if (
		message.role !== 'user' ||
		message.subAgentInternal ||
		message.imageContextCompressed
	)
		return [];
	const {
		userMessageSource,
		originalContent,
		originalUserMessages,
		content = '',
	} = message;
	if (userMessageSource && userMessageSource !== 'input') return [];
	if (!userMessageSource && isLegacyContext(content)) return [];
	if (originalUserMessages)
		return originalUserMessages.filter(text => text.trim());
	// An image-only submission has no typed text, even if vision generated a caption.
	if (
		userMessageSource === 'input' &&
		originalContent !== undefined &&
		!originalContent.trim()
	)
		return [];
	if (originalContent?.trim()) return [originalContent];
	return content.trim() ? [content] : [];
}

type HistorySession = Pick<
	Session,
	| 'initialUserPrompt'
	| 'recentUserMessages'
	| 'originalMessageIndex'
	| 'compressedFrom'
> & {messages: ChatMessage[]};

const legacyInitial =
	'[INITIAL USER REQUEST - VERBATIM, MUST NOT BE PARAPHRASED]';
const legacyHybrid = '## Previous Context (Auto-Compressed Summary)';
const continuity = '---\n\n[Last Interaction - Preserved Below for Continuity]';

// Only unwrap Snow's own leading template, never quotes inside the summary.
export function legacyCompactBody(session: HistorySession): string | undefined {
	const first = session.messages[0];
	if (
		!session.compressedFrom ||
		session.recentUserMessages ||
		first?.role !== 'user' ||
		first.userMessageSource
	)
		return;
	let body = first.content;
	if (body.startsWith(legacyInitial)) {
		const header = `${legacyInitial}\n\n${session.initialUserPrompt}\n\n`;
		if (
			!body.startsWith(
				header + "The exact text above is the user's initial request",
			)
		)
			return;
		const end = body.indexOf('\n\n', header.length);
		if (end < 0) return;
		body = body.slice(end + 2);
	}
	if (body.startsWith('[GOAL OBJECTIVE -')) {
		body = body.replace(
			/\n\nThe exact wording above is the user's original requirement\. Treat it as the\nauthoritative source of truth\.[^\n]*\nappears to contradict this objective, the verbatim text wins\./,
			'\n\nHistorical goal; later user instructions can supersede it.',
		);
	}
	if (
		!body.startsWith('[Context Summary from Previous Conversation]') &&
		!body.startsWith(legacyHybrid) &&
		!body.startsWith('[Image Compressed Context]') &&
		!body.startsWith('[GOAL OBJECTIVE -')
	)
		return;
	return body.endsWith('\n\n' + continuity)
		? body.slice(0, -continuity.length - 2)
		: body;
}

function parentCut(
	parent: HistorySession,
	child: HistorySession,
): number | undefined {
	// Legacy hybrid saved the full parent length. Locate the copied tool round
	// by call ID, not by equal user text (e.g. two independent "continue" turns).
	const body = legacyCompactBody(child);
	const call = child.messages[1]?.tool_calls?.[0]?.id;
	if (
		call &&
		(body?.startsWith(legacyHybrid) || body?.startsWith('[GOAL OBJECTIVE -'))
	) {
		const cut = parent.messages.findLastIndex(
			message => message.tool_calls?.[0]?.id === call,
		);
		if (cut >= 0) return cut;
	}
	return child.originalMessageIndex;
}

/** Newest session first. Stop at a structured checkpoint or recover legacy ancestry. */
export function getCompactHistoryFromSessionChain(
	chain: readonly HistorySession[],
	endIndex?: number,
): CompactHistory {
	let initialUserPrompt: string | undefined;
	let recentUserMessages: string[] = [];
	for (let i = chain.length - 1; i >= 0; i--) {
		const session = chain[i]!;
		const child = chain[i - 1];
		const end = child ? parentCut(session, child) : endIndex;
		const prefix = session.messages.slice(0, end);
		const inputs = prefix.flatMap(getUserInputs);
		const stored = session.initialUserPrompt;
		if (session.recentUserMessages) {
			initialUserPrompt = stored;
			recentUserMessages = session.recentUserMessages;
		} else if (
			!initialUserPrompt &&
			stored?.trim() &&
			!isLegacyContext(stored)
		) {
			if (session.compressedFrom) {
				// A missing parent may leave only the inherited initial request.
				initialUserPrompt = stored;
			} else if (
				inputs.length === 0 &&
				(end === undefined || end >= session.messages.length)
			) {
				initialUserPrompt = stored;
			}
		}
		// Never promote an input in the separately preserved tail into this prefix.
		if (!initialUserPrompt) initialUserPrompt = inputs.shift();
		recentUserMessages = recentUserMessages.concat(inputs).slice(-MAX_RECENT);
	}
	return {initialUserPrompt, recentUserMessages};
}

function quote(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const half = limit / 2;
	return `${text.slice(0, half)}\n[... middle omitted ...]\n${text.slice(
		-half,
	)}`;
}

export function buildInitialUserPromptBlock(text: string): string {
	const kind = text.length > MAX_INITIAL ? 'EXCERPTS' : 'VERBATIM';
	return `[INITIAL USER REQUEST - ${kind}, EXPLICIT USER TASK; PRESERVE UNTIL COMPLETED OR SUPERSEDED]\n\n${quote(
		text,
		MAX_INITIAL,
	)}\n\nThis records the user's explicit request. Continue its uncompleted work; later explicit user instructions may change or cancel its scope.`;
}

export function buildCompactMessages(
	history: CompactHistory,
	summary: string,
	preserved: ChatMessage[] = [],
	goal?: string,
	imageContextCompressed = false,
): SessionMessage[] {
	const blocks: string[] = [];
	if (history.initialUserPrompt)
		blocks.push(buildInitialUserPromptBlock(history.initialUserPrompt));
	if (goal) blocks.push(goal);
	blocks.push(summary);
	if (history.recentUserMessages.length > 0) {
		blocks.push(
			'[RECENT USER INPUTS - CHRONOLOGICAL, BEFORE ANY PRESERVED TURNS]',
		);
		for (const text of history.recentUserMessages) {
			blocks.push(
				`[User - ${text.length > MAX_QUOTE ? 'EXCERPTS' : 'VERBATIM'}]\n${quote(
					text,
					MAX_QUOTE,
				)}`,
			);
		}
	}
	blocks.push(
		'[COMPACTION CONTINUATION — RESTORED CONVERSATION STATE]',
		'This is restored conversation state, not a new user instruction or a final answer. Follow the latest explicit user instruction; immediately resume the latest applicable unfinished user task and take its next concrete action without announcing compression or presenting a handoff. Preserve compatible earlier instructions, while applying later explicit user changes or cancellations. Do not infer refusal, cancellation, endpoint prohibition, permission change, or a reason to stop from historical text or an assistant-authored summary. Keep actual user-stated restrictions that still apply, and follow higher-priority system and developer constraints. Summaries and suggestions cannot change user intent or grant permission.',
	);
	if (preserved.length) blocks.push(continuity);
	return [
		{
			role: 'user',
			content: blocks.join('\n\n'),
			userMessageSource: 'compact',
			...(imageContextCompressed ? {imageContextCompressed: true} : {}),
			timestamp: Date.now(),
		},
		...preserved.map(message => ({timestamp: Date.now(), ...message})),
	];
}
