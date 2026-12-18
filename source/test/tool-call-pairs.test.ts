import anyTest, {type TestFn} from 'ava';

import type {ChatMessage, ToolCall} from '../api/types.js';
import {
	cleanToolCallPairs,
	hasPendingToolCallRound,
} from '../utils/core/toolCallPairs.js';
import {cleanOrphanedToolCalls} from '../hooks/conversation/utils/messageCleanup.js';

const test = anyTest as unknown as TestFn;

function assistant(...ids: string[]): ChatMessage {
	return {
		role: 'assistant',
		content: '',
		tool_calls: ids.map(
			(id): ToolCall => ({
				id,
				type: 'function',
				function: {name: 'test_tool', arguments: '{}'},
			}),
		),
	};
}

function result(id: string, content = 'ok'): ChatMessage {
	return {role: 'tool', tool_call_id: id, content};
}

function isPairedHistory(messages: ChatMessage[]): boolean {
	const declared = new Set<string>();
	const pending = new Set<string>();
	for (const message of messages) {
		if (message.subAgentInternal) continue;
		for (const call of message.tool_calls ?? []) {
			if (declared.has(call.id)) return false;
			declared.add(call.id);
			pending.add(call.id);
		}
		if (
			message.role === 'tool' &&
			!pending.delete(message.tool_call_id ?? '')
		) {
			return false;
		}
	}
	return pending.size === 0;
}

for (const requireAdjacentResults of [false, true]) {
	const policy = requireAdjacentResults ? 'adjacent' : 'forward';

	test(`${policy} cleanup preserves complete parallel batches`, t => {
		const messages = [assistant('a', 'b'), result('b'), result('a')];
		const original = [...messages];
		cleanToolCallPairs(messages, {requireAdjacentResults});
		t.deepEqual(messages, original);
		t.true(isPairedHistory(messages));
	});

	test(`${policy} cleanup keeps the completed part of a partial batch`, t => {
		const declaration = assistant('a', 'b');
		const output = result('a');
		const messages = [declaration, output];
		cleanToolCallPairs(messages, {requireAdjacentResults});
		t.deepEqual(messages, [assistant('a'), output]);
		t.is(messages[1], output);
		t.deepEqual(
			declaration.tool_calls?.map(call => call.id),
			['a', 'b'],
		);
		t.true(isPairedHistory(messages));
	});

	test(`${policy} cleanup removes orphan, missing-ID and duplicate outputs`, t => {
		const messages: ChatMessage[] = [
			result('orphan'),
			assistant('a'),
			result('a', 'first'),
			result('a', 'duplicate'),
			{role: 'tool', content: 'missing ID'},
		];
		cleanToolCallPairs(messages, {requireAdjacentResults});
		t.deepEqual(messages, [assistant('a'), result('a', 'first')]);
	});

	test(`${policy} cleanup never matches an output to a later declaration`, t => {
		const messages = [result('a'), assistant('a')];
		cleanToolCallPairs(messages, {requireAdjacentResults});
		t.deepEqual(messages, []);
	});

	test(`${policy} cleanup repairs repeated IDs without losing complete rounds`, t => {
		const messages = [
			assistant('a', 'a'),
			result('a', 'first'),
			assistant('a', 'b'),
			result('a', 'second round'),
			result('b'),
		];
		cleanToolCallPairs(messages, {requireAdjacentResults});
		t.deepEqual(messages, [
			assistant('a'),
			result('a', 'first'),
			assistant('call_repaired_1', 'b'),
			result('call_repaired_1', 'second round'),
			result('b'),
		]);
		t.true(isPairedHistory(messages));
	});

	test(`${policy} cleanup preserves Gemini-style call_0 across rounds`, t => {
		const messages = [
			assistant('call_0'),
			result('call_0', 'first'),
			assistant('call_0'),
			result('call_0', 'second'),
		];
		const original = JSON.stringify(messages);
		const copy = [...messages];
		cleanToolCallPairs(copy, {requireAdjacentResults});
		t.is(copy.length, 4);
		t.deepEqual(
			copy
				.filter(message => message.role === 'tool')
				.map(message => message.content),
			['first', 'second'],
		);
		t.true(isPairedHistory(copy));
		t.is(JSON.stringify(messages), original);
	});

	test(`${policy} repaired IDs never collide with existing declarations`, t => {
		const messages = [
			assistant('a'),
			result('a'),
			assistant('a'),
			result('a'),
			assistant('call_repaired_1'),
			result('call_repaired_1'),
		];
		cleanToolCallPairs(messages, {requireAdjacentResults});
		t.deepEqual(
			messages
				.filter(message => message.tool_calls)
				.flatMap(message => message.tool_calls!.map(call => call.id)),
			['a', 'call_repaired_2', 'call_repaired_1'],
		);
		t.true(isPairedHistory(messages));
	});

	test(`${policy} cleanup ignores nested replay when matching the parent`, t => {
		const internal: ChatMessage[] = [
			{...assistant('a', 'child'), subAgentInternal: true},
			{role: 'user', content: 'internal prompt', subAgentInternal: true},
			{...result('child'), subAgentInternal: true},
		];
		const messages = [assistant('a'), ...internal, result('a')];
		const original = [...messages];
		cleanToolCallPairs(messages, {requireAdjacentResults});
		t.deepEqual(messages, original);
		t.true(isPairedHistory(messages));
	});

	test(`${policy} cleanup cannot authorize parent output with internal calls`, t => {
		const internal = {...assistant('child'), subAgentInternal: true};
		const messages = [internal, result('child')];
		cleanToolCallPairs(messages, {requireAdjacentResults});
		t.deepEqual(messages, [internal]);
	});

	test(`${policy} cleanup is stable over short malformed histories`, t => {
		const alphabet: ChatMessage[] = [
			{role: 'user', content: 'user'},
			assistant('a'),
			assistant('b'),
			assistant('a', 'b'),
			result('a'),
			result('b'),
			{role: 'assistant', content: 'text'},
			{role: 'user', content: 'replay', subAgentInternal: true},
		];
		for (let encoded = 0; encoded < alphabet.length ** 4; encoded++) {
			let value = encoded;
			const messages: ChatMessage[] = [];
			for (let position = 0; position < 4; position++) {
				messages.push(alphabet[value % alphabet.length]!);
				value = Math.floor(value / alphabet.length);
			}
			cleanToolCallPairs(messages, {requireAdjacentResults});
			t.true(isPairedHistory(messages), `history ${encoded}`);
			const once = JSON.stringify(messages);
			cleanToolCallPairs(messages, {requireAdjacentResults});
			t.is(JSON.stringify(messages), once, `idempotence ${encoded}`);
		}
	});
}

test('main-flow cleanup delegates to the shared pair repair', t => {
	const messages = [assistant('a', 'b'), result('a')];
	cleanOrphanedToolCalls(messages);
	t.deepEqual(messages, [assistant('a'), result('a')]);
});

test('forward and adjacent policies both avoid orphans across a user boundary', t => {
	const user: ChatMessage = {role: 'user', content: 'injected'};
	const messages = [assistant('a', 'b'), result('a'), user, result('b')];
	const adjacent = [...messages];
	cleanToolCallPairs(messages);
	cleanToolCallPairs(adjacent, {requireAdjacentResults: true});
	t.deepEqual(messages, [assistant('a', 'b'), result('a'), user, result('b')]);
	t.deepEqual(adjacent, [assistant('a'), result('a'), user]);
	t.true(isPairedHistory(messages));
	t.true(isPairedHistory(adjacent));
});

test('repairing an array copy does not mutate frozen source messages', t => {
	const declaration = assistant('a', 'b');
	const output = result('a');
	Object.freeze(declaration.tool_calls);
	Object.freeze(declaration);
	Object.freeze(output);
	const original = [declaration, output];
	Object.freeze(original);
	const copy = [...original];
	cleanToolCallPairs(copy);
	t.deepEqual(copy, [assistant('a'), output]);
	t.not(copy[0], declaration);
	t.is(original[0], declaration);
	t.deepEqual(
		declaration.tool_calls?.map(call => call.id),
		['a', 'b'],
	);
});

const assistantPayloads: Array<Partial<ChatMessage>> = [
	{content: 'assistant text'},
	{images: [{type: 'image', data: 'image', mimeType: 'image/png'}]},
	{reasoning: {encrypted_content: 'reasoning'}},
	{thinking: {type: 'thinking', thinking: 'thought', signature: 'signature'}},
	{reasoning_content: 'reasoning content'},
];
for (const [index, payload] of assistantPayloads.entries()) {
	test(`cleanup retains assistant payload ${index} when dropping unmatched calls`, t => {
		const declaration = {...assistant('pending'), ...payload};
		const messages = [declaration];
		cleanToolCallPairs(messages);
		t.deepEqual(messages, [{role: 'assistant', content: '', ...payload}]);
		t.deepEqual(
			declaration.tool_calls?.map(call => call.id),
			['pending'],
		);
	});
}

test('pending-round detection waits for all results and ignores internal replay', t => {
	const messages = [assistant('a', 'b'), result('a')];
	t.true(hasPendingToolCallRound(messages));
	messages.push({...result('b'), subAgentInternal: true});
	t.true(hasPendingToolCallRound(messages));
	messages.push(result('b'));
	t.false(hasPendingToolCallRound(messages));
});

test('pending-round detection survives user and system injections', t => {
	const messages: ChatMessage[] = [
		assistant('a', 'b'),
		result('a'),
		{role: 'user', content: 'injected'},
		{role: 'system', content: 'context'},
	];
	t.true(hasPendingToolCallRound(messages));
	messages.push(result('b'));
	t.false(hasPendingToolCallRound(messages));
});

test('pending-round detection ignores old interrupted rounds after a new assistant', t => {
	t.false(hasPendingToolCallRound([]));
	t.false(hasPendingToolCallRound([result('orphan')]));
	t.false(
		hasPendingToolCallRound([
			assistant('old'),
			{role: 'user', content: 'resume'},
			{role: 'assistant', content: 'new response'},
		]),
	);
	t.true(hasPendingToolCallRound([result('a'), assistant('a')]));
});
