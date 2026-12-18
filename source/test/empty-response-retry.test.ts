import anyTest, {type TestFn} from 'ava';

import {
	createApiFixture,
	retryUtils,
	type ApiMethod,
	type FixtureReply,
	type RetryEvent,
} from './helpers/modelApiFixture.js';
import {loadSource} from './helpers/loadSource.js';

const test = anyTest as unknown as TestFn;
const methods: ApiMethod[] = [
	'chat',
	'anthropic',
	'gemini',
	'responses',
	'responses-ws',
];
const providerNames: Record<ApiMethod, string> = {
	chat: 'OpenAI API',
	anthropic: 'Anthropic API',
	gemini: 'Gemini API',
	responses: 'OpenAI Responses API',
	'responses-ws': 'OpenAI Responses API',
};
type Event = Record<string, unknown>;

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
	const chunks: T[] = [];
	for await (const chunk of stream) chunks.push(chunk);
	return chunks;
}

function reply(method: ApiMethod, events: Event[] = []): FixtureReply {
	switch (method) {
		case 'chat':
			return {
				events: [
					{choices: [{delta: {role: 'assistant'}}]},
					...events,
					{choices: [{delta: {}, finish_reason: 'stop'}]},
					{
						choices: [],
						usage: {prompt_tokens: 7, completion_tokens: 2, total_tokens: 9},
					},
				],
			};
		case 'anthropic':
			return {
				events: [
					{
						type: 'message_start',
						message: {usage: {input_tokens: 7, output_tokens: 0}},
					},
					...events,
					{
						type: 'message_delta',
						delta: {stop_reason: 'end_turn'},
						usage: {output_tokens: 2},
					},
					{type: 'message_stop'},
				],
			};
		case 'gemini':
			return {
				events: [
					...events,
					{
						candidates: [{finishReason: 'STOP'}],
						usageMetadata: {
							promptTokenCount: 7,
							candidatesTokenCount: 2,
							totalTokenCount: 9,
						},
					},
				],
			};
		default:
			return {
				events: [
					{type: 'response.created'},
					...events,
					{
						type: 'response.completed',
						response: {
							output: [],
							usage: {input_tokens: 7, output_tokens: 2, total_tokens: 9},
						},
					},
				],
			};
	}
}

function textEvents(method: ApiMethod, text: string): Event[] {
	switch (method) {
		case 'chat':
			return [{choices: [{delta: {content: text}}]}];
		case 'anthropic':
			return [
				{
					type: 'content_block_start',
					index: 0,
					content_block: {type: 'text', text: ''},
				},
				{
					type: 'content_block_delta',
					index: 0,
					delta: {type: 'text_delta', text},
				},
				{type: 'content_block_stop', index: 0},
			];
		case 'gemini':
			return [{candidates: [{content: {parts: [{text}]}}]}];
		default:
			return [{type: 'response.output_text.delta', delta: text}];
	}
}

function reasoningEvents(method: ApiMethod): Event[] {
	switch (method) {
		case 'chat':
			return [{choices: [{delta: {reasoning_content: 'Thinking only'}}]}];
		case 'anthropic':
			return [
				{
					type: 'content_block_start',
					index: 0,
					content_block: {type: 'thinking'},
				},
				{
					type: 'content_block_delta',
					index: 0,
					delta: {type: 'thinking_delta', thinking: 'Thinking only'},
				},
				{
					type: 'content_block_delta',
					index: 0,
					delta: {type: 'signature_delta', signature: 'signature'},
				},
				{type: 'content_block_stop', index: 0},
			];
		case 'gemini':
			return [
				{
					candidates: [
						{content: {parts: [{thought: true, text: 'Thinking only'}]}},
					],
				},
			];
		default:
			return [
				{
					type: 'response.output_item.added',
					item: {id: 'reasoning', type: 'reasoning'},
				},
				{type: 'response.reasoning_summary_text.delta', delta: 'Thinking only'},
				{
					type: 'response.output_item.done',
					item: {
						id: 'reasoning',
						type: 'reasoning',
						summary: [{type: 'summary_text', text: 'Thinking only'}],
						encrypted_content: 'encrypted',
					},
				},
			];
	}
}

function toolEvents(method: ApiMethod): Event[] {
	const name = 'filesystem-read';
	const args = '{"filePath":"approved.txt"}';
	switch (method) {
		case 'chat':
			return [
				{
					choices: [
						{
							delta: {
								tool_calls: [
									{
										index: 0,
										id: 'call_0',
										type: 'function',
										function: {name, arguments: args},
									},
								],
							},
						},
					],
				},
			];
		case 'anthropic':
			return [
				{
					type: 'content_block_start',
					index: 0,
					content_block: {type: 'tool_use', id: 'call_0', name, input: {}},
				},
				{
					type: 'content_block_delta',
					index: 0,
					delta: {type: 'input_json_delta', partial_json: args},
				},
				{type: 'content_block_stop', index: 0},
			];
		case 'gemini':
			return [
				{
					candidates: [
						{
							content: {
								parts: [{functionCall: {name, args: JSON.parse(args)}}],
							},
						},
					],
				},
			];
		default:
			return [
				{
					type: 'response.output_item.added',
					item: {type: 'function_call', call_id: 'call_0', name},
				},
				{type: 'response.function_call_arguments.delta', delta: args},
				{
					type: 'response.output_item.done',
					item: {
						type: 'function_call',
						call_id: 'call_0',
						name,
						arguments: args,
					},
				},
			];
	}
}

test('empty response has the exact error type and retriable marker', t => {
	const error = t.throws(
		() => retryUtils.assertNonEmptyResponse('Fixture API', ' \t\n', 0),
		{
			instanceOf: retryUtils.Fake200EmptyResponseError,
			name: 'Fake200EmptyResponseError',
		},
	);
	t.is(
		error?.message,
		'[API_ERROR] [RETRIABLE] FAKE 200 EMPTY RESPONSE: Fixture API returned no assistant content or tool calls.',
	);
	t.true(retryUtils.isEmptyResponseError(new Error('fake 200 empty response')));
	t.false(
		retryUtils.isEmptyResponseError(new Error('503 service unavailable')),
	);
	t.notThrows(() => retryUtils.assertNonEmptyResponse('Fixture API', '', 1));
	t.notThrows(() =>
		retryUtils.assertNonEmptyResponse('Fixture API', 'Valid content', 0),
	);
});

test('ordinary errors after output keep their no-retry safety', async t => {
	let attempts = 0;
	const retryEvents: RetryEvent[] = [];
	const error = new Error('503 service unavailable after meaningful output');
	await t.throwsAsync(
		() =>
			collect(
				retryUtils.withRetryGenerator(
					async function* () {
						attempts++;
						yield 'meaningful output';
						throw error;
					},
					{
						maxRetries: 2,
						baseDelay: 0,
						onRetry: (error, attempt, delay) =>
							retryEvents.push({error, attempt, delay}),
					},
				),
			),
		{is: error},
	);
	t.is(attempts, 1);
	t.is(retryEvents.length, 0);
});

test('output tracking resets per attempt after retrying an empty response', async t => {
	let attempts = 0;
	const retryEvents: RetryEvent[] = [];
	const chunks = await collect(
		retryUtils.withRetryGenerator(
			async function* () {
				attempts++;
				if (attempts === 1) {
					yield 'reasoning placeholder';
					throw new retryUtils.Fake200EmptyResponseError('Fixture API');
				}
				if (attempts === 2)
					throw new Error('503 service unavailable before output');
				yield 'recovered';
			},
			{
				maxRetries: 2,
				baseDelay: 0,
				onRetry: (error, attempt, delay) =>
					retryEvents.push({error, attempt, delay}),
			},
		),
	);
	t.deepEqual(chunks, ['reasoning placeholder', 'recovered']);
	t.is(attempts, 3);
	t.deepEqual(
		retryEvents.map(event => event.attempt),
		[1, 2],
	);
});

test('a retried attempt with meaningful output still cannot retry an ordinary error', async t => {
	let attempts = 0;
	const error = new Error('503 service unavailable after recovered content');
	await t.throwsAsync(
		() =>
			collect(
				retryUtils.withRetryGenerator(
					async function* () {
						if (++attempts === 1)
							throw new retryUtils.Fake200EmptyResponseError('Fixture API');
						yield 'meaningful output';
						throw error;
					},
					{maxRetries: 3, baseDelay: 0},
				),
			),
		{is: error},
	);
	t.is(attempts, 2);
});

test('non-streaming callers also retry the empty response error with the shared policy', async t => {
	let attempts = 0;
	const result = await retryUtils.withRetry(
		async () => {
			if (++attempts === 1)
				throw new retryUtils.Fake200EmptyResponseError('Fixture API');
			return 'recovered';
		},
		{maxRetries: 1, baseDelay: 0},
	);
	t.is(result, 'recovered');
	t.is(attempts, 2);
});

type RetryStatus = {
	isRetrying: boolean;
	attempt: number;
	nextDelay: number;
	maxRetries: number;
	errorMessage: string;
	remainingSeconds: number;
} | null;

function createConversationFixture(
	fixture: ReturnType<typeof createApiFixture>,
) {
	const retryStatuses: RetryStatus[] = [];
	const timers: Array<{callback: () => void; delay: number}> = [];
	const {createStreamGenerator} = loadSource<
		typeof import('../hooks/conversation/core/streamFactory.js')
	>(
		new URL('../hooks/conversation/core/streamFactory.ts', import.meta.url),
		fixture.api,
	);
	const {processStreamRound} = loadSource<
		typeof import('../hooks/conversation/core/streamProcessor.js')
	>(new URL('../hooks/conversation/core/streamProcessor.ts', import.meta.url), {
		createStreamGenerator,
		sessionManager: {getCurrentSession: () => undefined},
		tpsTracker: {recordTokens() {}, resetSession() {}},
		getThinkDisplayMode: () => 'compact',
		setTimeout: (callback: () => void, delay: number) =>
			timers.push({callback, delay}),
	});
	const controller = new AbortController();
	const setMessages = () => {};
	const setStreamTokenCount = () => {};
	const setContextUsage = () => {};
	return {
		retryStatuses,
		timers,
		run: () =>
			processStreamRound({
				config: {
					...fixture.config,
					streamingDisplay: false,
					showThinking: false,
				},
				model: 'fixture-model',
				conversationMessages: [{role: 'user', content: 'Fixture request'}],
				activeTools: [],
				controller,
				encoder: {
					encode: (text: string) => Array.from(text, (_, index) => index),
				},
				setMessages,
				setStreamTokenCount,
				setContextUsage,
				setRetryStatus: (status: RetryStatus) => retryStatuses.push(status),
				options: {
					userContent: 'Fixture request',
					imageContents: undefined,
					controller,
					messages: [],
					saveMessage: async () => {},
					setMessages,
					setStreamTokenCount,
					setContextUsage,
					requestToolConfirmation: async () => 'approve',
					requestUserQuestion: async () => ({selected: ''}),
					isToolAutoApproved: () => false,
					addMultipleToAlwaysApproved() {},
					yoloModeRef: {current: false},
				},
			}),
	};
}

for (const method of methods) {
	test(`${method}: the main conversation receives normal UI retry status for empty responses`, async t => {
		const fixture = createApiFixture(method, [
			reply(method),
			reply(method, textEvents(method, 'recovered')),
		]);
		const conversation = createConversationFixture(fixture);
		const result = await conversation.run();
		t.is(fixture.attempts, 2);
		t.is(result.streamedContent, 'recovered');
		t.is(result.roundUsage?.total_tokens, 9);
		t.is(conversation.retryStatuses.length, 1);
		const status = conversation.retryStatuses[0]!;
		t.true(status.isRetrying);
		t.is(status.attempt, 1);
		t.is(status.maxRetries, 2);
		t.is(status.nextDelay, 0);
		t.is(status.remainingSeconds, 0);
		t.true(
			status.errorMessage.includes(
				`FAKE 200 EMPTY RESPONSE: ${providerNames[method]}`,
			),
		);
		t.is(conversation.timers.length, 1);
		t.is(conversation.timers[0]?.delay, 500);
		conversation.timers[0]!.callback();
		t.is(conversation.retryStatuses[1], null);
	});

	test(`${method}: exhausted empty responses reach the conversation as an error after UI retries`, async t => {
		const fixture = createApiFixture(method, [reply(method)], 2);
		const conversation = createConversationFixture(fixture);
		await t.throwsAsync(conversation.run, {
			instanceOf: retryUtils.Fake200EmptyResponseError,
			message: /FAKE 200 EMPTY RESPONSE/,
		});
		t.is(fixture.attempts, 3);
		t.deepEqual(
			conversation.retryStatuses.map(status => status?.attempt),
			[1, 2],
		);
		t.true(
			conversation.retryStatuses.every(
				status =>
					status?.isRetrying &&
					status.errorMessage.includes('FAKE 200 EMPTY RESPONSE'),
			),
		);
		t.is(conversation.timers.length, 0);
	});

	test(`${method}: completion and usage without content retry through the normal callback`, async t => {
		const fixture = createApiFixture(method, [
			reply(method),
			reply(method, textEvents(method, 'recovered')),
		]);
		const chunks = await collect(fixture.stream());
		t.is(fixture.attempts, 2);
		t.is(fixture.requests.length, 2);
		t.deepEqual(fixture.requests[1], fixture.requests[0]);
		t.is(fixture.retryEvents.length, 1);
		const event = fixture.retryEvents[0]!;
		t.true(event.error instanceof retryUtils.Fake200EmptyResponseError);
		t.is(event.error.name, 'Fake200EmptyResponseError');
		t.true(
			event.error.message.includes(
				`FAKE 200 EMPTY RESPONSE: ${providerNames[method]}`,
			),
		);
		t.is(event.attempt, 1);
		t.is(event.delay, 0);
		t.is(chunks.filter(chunk => chunk.type === 'done').length, 1);
		t.is(chunks.filter(chunk => chunk.type === 'usage').length, 1);
		t.is(fixture.savedUsage.length, 1);
		t.is(
			chunks
				.filter(chunk => chunk.type === 'content')
				.map(chunk => chunk.content)
				.join(''),
			'recovered',
		);
		if (method === 'responses-ws') {
			t.is(fixture.sockets.length, 2);
			t.is(fixture.requests[0]?.['type'], 'response.create');
			t.false('stream' in fixture.requests[0]!);
		}
	});

	test(`${method}: whitespace output does not disable empty-response retries`, async t => {
		const fixture = createApiFixture(method, [
			reply(method, textEvents(method, ' \t\n')),
			reply(method, textEvents(method, 'recovered')),
		]);
		const chunks = await collect(fixture.stream());
		t.is(fixture.attempts, 2);
		t.is(fixture.retryEvents[0]?.error.name, 'Fake200EmptyResponseError');
		t.is(
			chunks
				.filter(chunk => chunk.type === 'content')
				.map(chunk => chunk.content)
				.join('')
				.trim(),
			'recovered',
		);
		t.is(chunks.filter(chunk => chunk.type === 'done').length, 1);
	});

	test(`${method}: reasoning-only replies retry despite already yielded events`, async t => {
		const fixture = createApiFixture(method, [
			reply(method, reasoningEvents(method)),
			reply(method, textEvents(method, 'recovered')),
		]);
		const chunks = await collect(fixture.stream());
		t.is(fixture.attempts, 2);
		t.is(fixture.retryEvents[0]?.error.name, 'Fake200EmptyResponseError');
		t.true(chunks.some(chunk => chunk.type === 'reasoning_delta'));
		t.is(chunks.filter(chunk => chunk.type === 'done').length, 1);
		t.is(chunks.filter(chunk => chunk.type === 'usage').length, 1);
		t.false(chunks.some(chunk => chunk.type === 'reasoning_data'));
	});

	test(`${method}: a legitimate tool-only reply is successful without retry`, async t => {
		const fixture = createApiFixture(method, [
			reply(method, toolEvents(method)),
		]);
		const chunks = await collect(fixture.stream());
		const calls = chunks
			.filter(chunk => chunk.type === 'tool_calls')
			.flatMap(chunk => chunk.tool_calls);
		t.is(fixture.attempts, 1);
		t.is(fixture.retryEvents.length, 0);
		t.is(calls.length, 1);
		t.is(calls[0]?.function.name, 'filesystem-read');
		t.is(calls[0]?.function.arguments, '{"filePath":"approved.txt"}');
		t.is(chunks.filter(chunk => chunk.type === 'content').length, 0);
		t.is(chunks.filter(chunk => chunk.type === 'done').length, 1);
	});

	test(`${method}: retry exhaustion throws the empty response error, never a success event`, async t => {
		const fixture = createApiFixture(method, [reply(method)], 2);
		const error = await t.throwsAsync(() => collect(fixture.stream()), {
			instanceOf: retryUtils.Fake200EmptyResponseError,
			name: 'Fake200EmptyResponseError',
			message: /FAKE 200 EMPTY RESPONSE/,
		});
		t.is(fixture.attempts, 3);
		t.deepEqual(
			fixture.retryEvents.map(event => event.attempt),
			[1, 2],
		);
		t.is(fixture.savedUsage.length, 0);
		t.is(fixture.telemetryErrors[0], error);
	});

	test(`${method}: user cancellation is not reported or retried as an empty response`, async t => {
		const controller = new AbortController();
		const fixture = createApiFixture(method, [
			{...reply(method), onRead: () => controller.abort()},
		]);
		const chunks = await collect(fixture.stream(controller.signal));
		t.true(controller.signal.aborted);
		t.is(fixture.attempts, 1);
		t.is(fixture.retryEvents.length, 0);
		t.is(fixture.savedUsage.length, 0);
		t.false(chunks.some(chunk => chunk.type === 'done'));
	});

	test(`${method}: real 503 errors retain the same retry callback and are not reclassified`, async t => {
		const fixture = createApiFixture(method, [
			{status: 503, body: 'Service unavailable'},
			reply(method, textEvents(method, 'recovered')),
		]);
		await collect(fixture.stream());
		t.is(fixture.attempts, 2);
		t.is(fixture.retryEvents.length, 1);
		t.true(fixture.retryEvents[0]!.error.message.includes('503'));
		t.false(retryUtils.isEmptyResponseError(fixture.retryEvents[0]!.error));
	});

	test(`${method}: ordinary client errors are not retried or reclassified`, async t => {
		const fixture = createApiFixture(method, [
			{status: 400, body: 'Bad request'},
		]);
		const error = await t.throwsAsync(() => collect(fixture.stream()), {
			message: /400/,
		});
		t.is(fixture.attempts, 1);
		t.is(fixture.retryEvents.length, 0);
		t.false(retryUtils.isEmptyResponseError(error!));
	});

	test(`${method}: an empty continuation does not repeat a completed tool-call response`, async t => {
		const fixture = createApiFixture(method, [
			reply(method, toolEvents(method)),
			reply(method),
			reply(method, textEvents(method, 'continued')),
		]);
		const toolRound = await collect(fixture.stream());
		const continuation = await collect(fixture.stream());
		t.is(fixture.attempts, 3);
		t.is(fixture.retryEvents.length, 1);
		t.is(toolRound.filter(chunk => chunk.type === 'tool_calls').length, 1);
		t.false(continuation.some(chunk => chunk.type === 'tool_calls'));
		t.is(
			continuation
				.filter(chunk => chunk.type === 'content')
				.map(chunk => chunk.content)
				.join(''),
			'continued',
		);
	});

	if (method !== 'responses-ws') {
		for (const [label, body] of [
			['missing body', null],
			['zero bytes', ''],
			['DONE only', 'data: [DONE]\n\n'],
		] as const) {
			test(`${method}: HTTP 200 with ${label} retries as an empty response`, async t => {
				const fixture = createApiFixture(method, [
					{body},
					reply(method, textEvents(method, 'recovered')),
				]);
				const chunks = await collect(fixture.stream());
				t.is(fixture.attempts, 2);
				t.is(fixture.retryEvents[0]?.error.name, 'Fake200EmptyResponseError');
				t.is(chunks.filter(chunk => chunk.type === 'done').length, 1);
			});
		}
	}
}
