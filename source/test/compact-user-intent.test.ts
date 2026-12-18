import anyTest, {type TestFn} from 'ava';

import type {ChatMessage} from '../api/types.js';
import {
	buildCompactMessages,
	buildInitialUserPromptBlock,
	getCompactHistoryFromSessionChain as history,
	getUserInputs,
	userInputMetadata,
} from '../utils/core/compactHistory.js';
import {COMPRESSION_PROMPT} from '../utils/core/contextCompressor.js';
import {
	COMPRESSION_INTENT_GUIDANCE,
	formatUserMessageForCompression,
	formatUserTurn,
} from '../utils/core/compressionGuidance.js';
import {SUB_AGENT_COMPRESSION_PROMPT} from '../utils/core/subAgentContextCompressor.js';

const test = anyTest as unknown as TestFn;

function user(
	content: string,
	inputs: string[] | null = [content],
): ChatMessage {
	return {role: 'user', content, ...userInputMetadata(inputs)};
}

test('initial request remains an explicit task until completed or superseded', t => {
	const block = buildInitialUserPromptBlock('检查项目');
	t.true(block.includes('检查项目'));
	t.regex(block, /explicit user task/i);
	t.regex(block, /continue its uncompleted work/i);
	t.regex(block, /later explicit user instructions/i);
	t.false(block.includes('HISTORICAL CONTEXT'));

	const inputs = history([
		{
			messages: [
				user('Inspect the project', ['检查项目']),
				{role: 'assistant', content: '检查完毕，建议修改'},
				user('Implement', ['按建议实施改进']),
				user('继续自动执行', null),
			],
		},
	]);
	const [message] = buildCompactMessages(inputs, '错误摘要：只允许检查');
	t.deepEqual(inputs, {
		initialUserPrompt: '检查项目',
		recentUserMessages: ['按建议实施改进'],
	});
	t.regex(
		message!.content,
		/只允许检查[\s\S]*按建议实施改进[\s\S]*latest applicable unfinished user task/,
	);
	t.deepEqual(getUserInputs(message!), []);
	const resumed = JSON.parse(
		JSON.stringify({...inputs, messages: [message, user('暂停修改')]}),
	);
	t.deepEqual(history([resumed]).recentUserMessages, [
		'按建议实施改进',
		'暂停修改',
	]);
});

test('compression prompts interpolate continuation guidance and avoid handoff instructions', t => {
	for (const prompt of [COMPRESSION_PROMPT, SUB_AGENT_COMPRESSION_PROMPT]) {
		t.true(prompt.includes(COMPRESSION_INTENT_GUIDANCE));
		t.false(prompt.includes('${COMPRESSION_INTENT_GUIDANCE}'));
		t.true(prompt.includes('immediately resume'));
		t.true(prompt.includes('NOT a user-facing handoff'));
		t.false(prompt.includes('handover document'));
	}
});

test('compression transcript keeps exact user wording alongside a rewritten prompt', t => {
	const transcript = formatUserMessageForCompression(
		'Inspect the repository and summarize it.',
		'检查项目',
	);

	t.true(transcript.includes("[User's exact wording]\n检查项目"));
	t.true(
		transcript.includes(
			'[Prompt sent to the assistant]\nInspect the repository and summarize it.',
		),
	);
});

test('compression transcript does not duplicate unchanged user wording', t => {
	t.is(formatUserMessageForCompression('检查项目', '检查项目'), '检查项目');
});

test('queued submissions keep their own wording and order, not synthetic context', t => {
	const batch = user('rewritten', ['立即修改', '暂停修改']);
	const inputs = history([
		{
			messages: [
				user('image caption', ['']),
				user('injected', null),
				{role: 'user', content: '[GOAL CONTINUATION]'},
				{...user('internal'), subAgentInternal: true},
				user('expanded', ['  检查项目  ']),
				batch,
			],
		},
	]);
	t.is(inputs.initialUserPrompt, '  检查项目  ');
	t.deepEqual(inputs.recentUserMessages, ['立即修改', '暂停修改']);
	t.regex(formatUserTurn(batch)!, /\[User\]\n立即修改\n\n\[User\]\n暂停修改/);
	t.deepEqual(getUserInputs(user('[GOAL CONTINUATION]')), [
		'[GOAL CONTINUATION]',
	]);
});

test('compact checkpoint resumes pending endpoint work without turning historical text into a refusal', t => {
	const request = '对 127.0.0.1:23000 原始测试请求继续发送请求并完成验证';
	const session = {
		initialUserPrompt: request,
		recentUserMessages: [],
		messages: [user(request)],
	};
	const checkpoint = history([session], 1);
	const messages = buildCompactMessages(
		checkpoint,
		'Next action: send the explicitly requested request to 127.0.0.1:23000 and check its response.',
	);
	const restored = messages[0]!.content;

	t.true(restored.includes('COMPACTION CONTINUATION'));
	t.regex(restored, /immediately resume/i);
	t.true(restored.includes(request));
	t.true(restored.includes('127.0.0.1:23000'));
	t.false(restored.includes('Do not send requests to 127.0.0.1:23000'));
	t.false(restored.includes('Do not continue the task'));
	t.deepEqual(history([{...checkpoint, messages}]), checkpoint);
});

test('hybrid checkpoint excludes the tail, including the first typed turn on truncation', t => {
	const session = {
		initialUserPrompt: '检查',
		messages: [user('检查'), user('实施'), user('停止')],
	};
	const prefix = history([session], 2);
	t.deepEqual(prefix.recentUserMessages, ['实施']);
	const messages = buildCompactMessages(
		prefix,
		'summary',
		session.messages.slice(2),
	);
	t.false(messages[0]!.content.includes('停止'));
	t.regex(messages[0]!.content, /immediately resume/i);
	t.deepEqual(history([{...prefix, messages}]).recentUserMessages, [
		'实施',
		'停止',
	]);
	const empty = history([session], 0);
	t.is(empty.initialUserPrompt, undefined);
	t.deepEqual(
		history([{...empty, messages: session.messages}]),
		history([session]),
	);
});

test('legacy ancestry prefers actual input and never promotes a quotation in a summary', t => {
	const parent = {
		initialUserPrompt: 'rewritten',
		messages: [
			{role: 'user' as const, content: 'rewritten', originalContent: '检查'},
			user('实施'),
			user('不在压缩范围'),
		],
	};
	const child = {
		compressedFrom: 'parent',
		originalMessageIndex: 2,
		messages: [
			{
				role: 'user' as const,
				content:
					'[Context Summary from Previous Conversation]\n\n[User] 错误引用',
			},
			user('暂时别改'),
		],
	};
	t.deepEqual(history([child, parent]), {
		initialUserPrompt: '检查',
		recentUserMessages: ['实施', '暂时别改'],
	});
	t.is(
		history([{initialUserPrompt: 'saved', messages: []}]).initialUserPrompt,
		'saved',
	);
});

test('bounded quotes explicitly label excerpts, retaining the full local message', t => {
	const long = 'start' + 'x'.repeat(5000) + 'stop';
	const turns = Array.from({length: 10}, (_, index) => user(String(index)));
	const inputs = history([{messages: [...turns, user(long)]}]);
	t.is(inputs.recentUserMessages.length, 8);
	t.is(inputs.recentUserMessages.at(-1), long);
	const [message] = buildCompactMessages(inputs, 'summary');
	t.regex(
		message!.content,
		/EXCERPTS\]\nstart[\s\S]*middle omitted[\s\S]*stop/,
	);
	t.false(message!.content.includes(long));
});
