import anyTest, {type TestFn} from 'ava';
import type {ChatMessage} from '../api/types.js';
import * as recovery from '../utils/core/compactRecovery.js';
import * as history from '../utils/core/compactHistory.js';
import * as policy from '../utils/core/autoCompressionPolicy.js';
import {
	cleanToolCallPairs,
	hasPendingToolCallRound,
} from '../utils/core/toolCallPairs.js';
import * as guidance from '../utils/core/compressionGuidance.js';
import {loadSource} from './helpers/loadSource.js';

const test = anyTest as unknown as TestFn;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const call = (id: string): ChatMessage => ({
	role: 'assistant',
	content: '',
	tool_calls: [
		{
			id,
			type: 'function',
			function: {name: 'write_file', arguments: '{"path":"test.ts"}'},
		},
	],
});
const output = (id: string): ChatMessage => ({
	role: 'tool',
	content: 'verified output',
	tool_call_id: id,
});
function rounds(count: number): ChatMessage[] {
	return [
		{
			role: 'user',
			content: 'Original task',
			...history.userInputMetadata(['Original task']),
		},
		...Array.from({length: count}, (_, i) => [
			call(String(i)),
			output(String(i)),
		]).flat(),
	];
}
function interrupted(): ChatMessage[] {
	return [
		...rounds(100),
		call('missing'),
		{...call('nested'), subAgentInternal: true},
		{...output('nested'), subAgentInternal: true},
		{
			role: 'user',
			content: 'Do not repeat work',
			...history.userInputMetadata(['Do not repeat work']),
		},
	];
}

test('repair preserves latest user instructions, ignores nested results and leaves original untouched', t => {
	const original = interrupted();
	const before = clone(original);
	const fixed = recovery.repairInterruptedToolHistory(original);
	t.deepEqual(clone(original), before);
	t.false(hasPendingToolCallRound(fixed));
	t.true(fixed.some(m => m.content.includes('UNKNOWN TOOL EXECUTION STATE')));
	t.is(fixed.at(-1)?.content, 'Do not repeat work');
	t.deepEqual(recovery.repairInterruptedToolHistory(fixed), fixed);
	t.is(recovery.countModelTurns(fixed), 101);
});

test('balanced counts model responses, not input items, parallel calls, or internal replay', t => {
	const messages = rounds(84);
	messages.push({...call('internal'), subAgentInternal: true});
	t.false(
		policy.getAutoCompressionDecision({autoCompressMode: 'balanced'}, 1, {
			messages,
		}).shouldCompress,
	);
	messages.push(call('85'));
	t.true(
		policy.getAutoCompressionDecision({autoCompressMode: 'balanced'}, 1, {
			messages,
		}).turnLimit,
	);
	t.false(policy.getAutoCompressionDecision({}, 1, {messages}).shouldCompress);
	t.false(
		policy.getAutoCompressionDecision(
			{autoCompressMode: 'balanced', enableAutoCompress: false},
			99,
			{messages},
		).shouldCompress,
	);
	t.true(
		policy.getAutoCompressionDecision({autoCompressMode: 'balanced'}, 80, {
			messages: [],
		}).shouldCompress,
	);
	t.is(
		policy.getConversationModelTurns({messages: [], modelTurnCount: 92}),
		92,
	);
	t.is(
		policy.getAutoCompressionPolicy({
			maxConversationTurns: 20,
			autoCompressTurnThreshold: 99,
		}).turnThreshold,
		17,
	);
});

test('turn-limit recognition is explicit and does not match ordinary context overflow', t => {
	t.true(
		recovery.isSessionTurnLimitError(
			new Error('400: {"error":{"code":"session_turn_limit_exceeded"}}'),
		),
	);
	t.true(
		recovery.isSessionTurnLimitError({code: 'session_turn_limit_exceeded'}),
	);
	t.false(
		recovery.isSessionTurnLimitError(new Error('context_length_exceeded')),
	);
});

function serviceFixture(
	options: {
		mode?: string;
		summary?: 'throw' | 'empty';
		hook?: boolean;
		failCopy?: boolean;
		blockLoad?: boolean;
		throwLoad?: boolean;
		change?: boolean;
	} = {},
) {
	const original: any = {
		id: 'original',
		title: 'Task',
		summary: '',
		createdAt: 1,
		updatedAt: 1,
		messageCount: 0,
		messages: interrupted(),
		hasGoal: true,
	};
	original.messageCount = original.messages.length;
	let current = original;
	const store = new Map<string, any>();
	let requests = 0;
	let hooks = 0;
	const cuts: number[] = [];
	const moves: string[] = [];
	const goal: any = {
		id: 'goal',
		sessionId: 'original',
		objective: 'Goal verbatim',
		status: 'pursuing',
		tokensUsed: 123,
		tokenBudget: 456,
		runCount: 8,
		pendingContinuation: true,
	};
	let migrated: any;
	const globals = {
		...recovery,
		...history,
		hasPendingToolCallRound,
		getSnowConfig: () => ({
			advancedModel: 'fixture',
			requestMethod: 'responses',
		}),
		getHybridCompressEnabled: () => options.mode === 'hybrid',
		getImageCompressEnabled: () => options.mode === 'image',
		getTodoService: () => ({
			getTodoList: async () => ({
				todos: [{id: 'todo', status: 'inProgress', content: 'Pending work'}],
			}),
			copyTodoList: async (from: string, to: string) => {
				if (options.failCopy) throw new Error('copy failed');
				moves.push(`todo:${from}:${to}`);
			},
		}),
		teamTracker: {getActiveTeamName: () => 'fixture-team'},
		getTeam: () => ({
			name: 'fixture-team',
			members: [{name: 'worker', status: 'active'}],
		}),
		listTasks: () => [{title: 'Team work', status: 'in_progress'}],
		unifiedHooksExecutor: {
			executeHooks: async () => {
				hooks++;
				return {};
			},
		},
		interpretHookResult: () =>
			options.hook ? {action: 'block', hookFailed: true} : {action: 'continue'},
		goalManager: {
			loadGoalForSession: async () => goal,
			migrateGoalToSession: async (from: string, to: string) => {
				migrated = {...goal, sessionId: to};
				moves.push(`goal:${from}:${to}`);
				return migrated;
			},
		},
		sessionManager: {
			getCurrentSession: () => current,
			saveSession: async (s: any) => {
				store.set(s.id, clone(s));
			},
			getSessionSnapshot: async (id: string) => clone(store.get(id)),
			getSessionArchivePath: () => 'D:/isolated/original.json',
			createSessionId: () => 'new',
			getCompactHistory: async (s: any, cut: number) => {
				cuts.push(cut);
				return history.getCompactHistoryFromSessionChain([s], cut);
			},
			loadSession: async (id: string) => {
				if (options.throwLoad) throw new Error('activation failed');
				if (options.blockLoad) return null;
				current = clone(store.get(id));
				return current;
			},
		},
		compressContext: async (_messages: ChatMessage[], config: any) => {
			requests++;
			if (options.change)
				original.messages.push({role: 'user', content: 'Late change'});
			if (options.summary === 'throw')
				throw new Error('session_turn_limit_exceeded');
			if (options.summary === 'empty') return null;
			if (!config.force || !config.beforeHookHandled)
				throw new Error('Missing force/hook option');
			return {
				summary: 'Verified summary',
				usage: {prompt_tokens: 20, completion_tokens: 10, total_tokens: 30},
			};
		},
		performHybridCompression: async () => {
			throw new Error('force must not use hybrid');
		},
		performImageCompression: async () => {
			throw new Error('force must not use image');
		},
		convertSessionMessagesToUI: (messages: unknown) => messages,
		mockImport: async () => ({clearMCPToolsCache() {}}),
	};
	const service = loadSource<{
		executeContextCompression: (...args: any[]) => Promise<any>;
	}>(
		new URL('../utils/core/contextCompressionService.ts', import.meta.url),
		globals,
	);
	return {
		service,
		original,
		store,
		moves,
		getCurrent: () => current,
		getRequests: () => requests,
		getHooks: () => hooks,
		getGoal: () => migrated,
		getCuts: () => cuts,
	};
}

for (const mode of ['force', 'emergency']) {
	test(`${mode} keeps full original archive, latest input, Goal budget and TODO/Team state`, async t => {
		const f = serviceFixture({mode: 'hybrid'});
		const before = clone(f.original.messages);
		const result = await f.service.executeContextCompression(
			'original',
			undefined,
			{mode},
		);
		t.truthy(result);
		t.is(f.getRequests(), mode === 'force' ? 1 : 0);
		t.is(f.getHooks(), 1);
		t.deepEqual(f.store.get('original').messages, before);
		t.is(f.getCurrent().messages.length, 1);
		const text = f.getCurrent().messages[0].content;
		for (const required of [
			'Original task',
			'Do not repeat work',
			'Goal verbatim',
			'Pending work',
			'fixture-team',
			'UNKNOWN TOOL EXECUTION STATE',
		])
			t.true(text.includes(required), required);
		t.deepEqual(f.getCuts(), [before.length]);
		t.is(f.getCurrent().originalMessageIndex, before.length);
		t.is(f.getCurrent().modelTurnCount, 0);
		t.is(f.getGoal().tokensUsed, 123);
		t.is(f.getGoal().tokenBudget, 456);
		t.is(f.getGoal().runCount, 8);
		t.deepEqual(f.moves, ['todo:original:new', 'goal:original:new']);
	});
}

for (const summary of ['throw', 'empty'] as const)
	test(`force falls back locally on ${summary} summary`, async t => {
		const f = serviceFixture({summary});
		t.truthy(
			await f.service.executeContextCompression('original', undefined, {
				mode: 'force',
			}),
		);
		t.is(f.getRequests(), 1);
		t.true(
			f.getCurrent().messages[0].content.includes('LOCAL EMERGENCY CHECKPOINT'),
		);
	});

for (const mode of ['force', 'emergency'])
	test(`${mode} respects beforeCompress block without a model request or switch`, async t => {
		const f = serviceFixture({hook: true});
		const result = await f.service.executeContextCompression(
			'original',
			undefined,
			{mode},
		);
		t.true(result.hookFailed);
		t.is(f.getRequests(), 0);
		t.is(f.getCurrent().id, 'original');
		t.is(f.store.size, 1);
	});

for (const failure of ['failCopy', 'blockLoad', 'change'] as const)
	test(`${failure} leaves original session active`, async t => {
		const f = serviceFixture({[failure]: true});
		t.is(
			await f.service.executeContextCompression('original', undefined, {
				mode: 'force',
			}),
			null,
		);
		t.is(f.getCurrent().id, 'original');
	});

for (const failure of ['blockLoad', 'throwLoad'] as const)
	test(`${failure} rolls an active Goal binding back to the original session`, async t => {
		const f = serviceFixture({[failure]: true});
		const result = await f.service.executeContextCompression(
			'original',
			undefined,
			{mode: 'force'},
		);
		t.is(result, null);
		t.deepEqual(f.moves, [
			'todo:original:new',
			'goal:original:new',
			'goal:new:original',
		]);
		t.is(f.getCurrent().id, 'original');
		t.is(f.getGoal().sessionId, 'original');
	});

test('normal skip reports unfinished tool round instead of not enough history', async t => {
	const f = serviceFixture();
	const statuses: any[] = [];
	t.is(
		await f.service.executeContextCompression('original', (s: any) =>
			statuses.push(s),
		),
		null,
	);
	t.regex(statuses.at(-1).message, /Unfinished tool round/);
	t.is(f.getRequests(), 0);
});

test('compact command validates arguments and writes only requested Profile settings', async t => {
	const patches: any[] = [];
	const command = loadSource<{
		handleCompactCommand: (s?: string) => Promise<any>;
	}>(new URL('../utils/commands/compact.ts', import.meta.url), {
		registerCommand() {},
		getSnowConfig: () => ({autoCompressMode: 'balanced'}),
		updateSnowConfig: async (patch: any) => patches.push(patch),
		sessionManager: {getCurrentSession: () => ({messages: rounds(90)})},
		...policy,
	});
	for (const args of [
		'auto balanced 100 100',
		'auto balanced 1',
		'auto balanced NaN',
		'auto nope',
		'force garbage',
	])
		t.false((await command.handleCompactCommand(args)).success);
	t.is(patches.length, 0);
	t.true((await command.handleCompactCommand('auto balanced 100 85')).success);
	t.deepEqual(patches[0], {
		enableAutoCompress: true,
		autoCompressMode: 'balanced',
		maxConversationTurns: 100,
		autoCompressTurnThreshold: 85,
	});
	t.is((await command.handleCompactCommand('force')).compactMode, 'force');
	t.regex((await command.handleCompactCommand('status')).message, /90\/100/);
});

function loopFixture(alwaysReject = false, continueWithoutTools = false) {
	let current: any = {
		id: 'original',
		messages: [] as ChatMessage[],
		modelTurnCount: continueWithoutTools ? 84 : 0,
	};
	let requests = 0;
	let tools = 0;
	let recoveries = 0;
	let preventive = 0;
	const snapshots: ChatMessage[][] = [];
	const controller = new AbortController();
	const config = {
		advancedModel: 'fixture',
		autoCompressMode: 'balanced' as const,
	};
	const {runConversationWithTools} = loadSource<{
		runConversationWithTools: (options: any) => Promise<any>;
	}>(
		new URL('../hooks/conversation/useConversation.ts', import.meta.url),
		{
			getSnowConfig: () => config,
			...policy,
			...recovery,
			sessionManager: {
				getCurrentSession: () => current,
				saveSession: async () => {},
			},
			prepareConversationSetup: async () => ({
				conversationMessages: [{role: 'system', content: 'System rules'}],
				activeTools: [],
				discoveredToolNames: new Set(),
				useToolSearch: false,
			}),
			appendUserMessageAndSyncContext: async ({conversationMessages}: any) => {
				const message = {role: 'user', content: 'Task'};
				conversationMessages.push(message);
				current.messages.push(message);
			},
			recordTurnContent() {},
			EncoderManager: class {
				free() {}
			},
			handleAutoCompression: async () => {
				const decision = policy.getAutoCompressionDecision(config, 0, current);
				if (!decision.shouldCompress) return {compressed: false};
				preventive++;
				current = {
					id: 'preventive',
					messages: [{role: 'user', content: 'Local checkpoint'}],
					modelTurnCount: 0,
				};
				return {
					compressed: true,
					updatedConversationMessages: [
						{role: 'system', content: 'System rules'},
						...current.messages,
					],
				};
			},
			processStreamRound: async ({conversationMessages}: any) => {
				requests++;
				snapshots.push(clone(conversationMessages));
				if (continueWithoutTools) {
					return {
						streamedContent: 'step',
						roundUsage: null,
						hasStreamedLines: true,
					};
				}
				if (requests === 1)
					return {
						receivedToolCalls: call('effect').tool_calls,
						roundUsage: null,
					};
				if (alwaysReject || requests === 2)
					throw new Error('session_turn_limit_exceeded');
				return {
					streamedContent: 'done',
					roundUsage: null,
					hasStreamedLines: true,
				};
			},
			handleToolCallRound: async ({conversationMessages}: any) => {
				tools++;
				const batch = [call('effect'), output('effect')];
				conversationMessages.push(...batch);
				current.messages.push(...batch);
				return {type: 'continue'};
			},
			executeContextCompression: async () => {
				recoveries++;
				current = {
					id: 'recovered',
					messages: [
						{
							role: 'user',
							content: 'Checkpoint: effect already executed',
						},
					],
					modelTurnCount: 0,
				};
				return {uiMessages: [], usage: {total_tokens: 10}};
			},
			compressionCoordinator: {
				acquireLock: async () => {},
				releaseLock() {},
			},
			mergeUsage: (_a: unknown, b: unknown) => b,
			extractThinkingContent() {},
			handleOnStopHooks: async () => ({
				shouldContinue: continueWithoutTools && requests === 1,
			}),
			triggerBuddyContextReaction() {},
			connectionManager: {notifyMessageProcessingCompleted: async () => {}},
			mockImport: async () => ({clearConversationContext() {}}),
		},
		['runConversationWithTools'],
	);
	const options = {
		userContent: 'Task',
		controller,
		saveMessage: async (message: ChatMessage) => {
			current.messages.push(message);
		},
		setMessages() {},
		setStreamTokenCount() {},
		setContextUsage() {},
		addMultipleToAlwaysApproved() {},
		clearSavedMessages() {},
		yoloModeRef: {current: false},
	};
	return {
		run: () => runConversationWithTools(options),
		snapshots,
		stats: () => ({requests, tools, recoveries, preventive}),
		getCurrent: () => current,
	};
}

test('turn-limit recovery retries the rejected model request without replaying executed tools', async t => {
	const f = loopFixture();
	await f.run();
	t.deepEqual(f.stats(), {requests: 3, tools: 1, recoveries: 1, preventive: 0});
	t.is(f.snapshots[2]?.[0]?.content, 'System rules');
	t.true(f.snapshots[2]?.[1]?.content.includes('already executed'));
	t.is(f.getCurrent().modelTurnCount, 1);
});

test('repeated provider turn rejection is bounded to one recovery', async t => {
	const f = loopFixture(true);
	await t.throwsAsync(f.run(), {message: 'session_turn_limit_exceeded'});
	t.deepEqual(f.stats(), {requests: 3, tools: 1, recoveries: 1, preventive: 0});
});

test('onStop continuation without tool calls checks the model-turn budget before the next request', async t => {
	const f = loopFixture(false, true);
	await f.run();
	t.deepEqual(f.stats(), {requests: 2, tools: 0, recoveries: 0, preventive: 1});
	t.is(f.snapshots[1]?.[0]?.content, 'System rules');
	t.is(f.getCurrent().modelTurnCount, 1);
});

test('turn-limit error does not enter generic HTTP retry even if error text contains retryable words', async t => {
	const retry = loadSource<{
		withRetry: (fn: () => Promise<void>, options: any) => Promise<void>;
	}>(new URL('../utils/core/retryUtils.ts', import.meta.url), {
		logger: {error() {}},
		IDLE_TIMEOUT_CATEGORY_ID: 'idle_timeout',
		matchesRetryKeywords: () => false,
		resolveRetryRules: () => ({
			always: false,
			enabledCategories: new Set(),
			keywords: [],
		}),
	});
	let calls = 0;
	await t.throwsAsync(
		retry.withRetry(
			async () => {
				calls++;
				throw new Error(
					'session_turn_limit_exceeded: rate limit, 503 unavailable',
				);
			},
			{maxRetries: 5, baseDelay: 0},
		),
	);
	t.is(calls, 1);
});

for (const mode of ['normal', 'force'] as const)
	test(`real ${mode} compressor accepts one user input followed by 100 tool rounds`, async t => {
		const requests: ChatMessage[][] = [];
		const createStream = async function* (request: {messages: ChatMessage[]}) {
			requests.push(clone(request.messages));
			yield {type: 'content', content: 'Verified checkpoint'};
		};
		const compressor = loadSource<{
			compressContext: (...args: any[]) => Promise<any>;
		}>(new URL('../utils/core/contextCompressor.ts', import.meta.url), {
			...guidance,
			cleanToolCallPairs,
			hasPendingToolCallRound,
			getSnowConfig: () => ({
				advancedModel: 'fixture',
				requestMethod: 'responses',
			}),
			getCustomSystemPrompt: () => null,
			getSystemPromptForMode: () => 'System rules',
			createStreamingResponse: createStream,
		});
		const messages = rounds(100);
		const before = clone(messages);
		const result = await compressor.compressContext(messages, {
			force: mode === 'force',
			beforeHookHandled: true,
		});
		t.is(result.summary, 'Verified checkpoint');
		t.is(requests.length, 1);
		t.deepEqual(
			requests[0]?.map(message => message.role),
			['system', 'user', 'user'],
		);
		t.false(requests[0]?.some(message => message.tool_calls));
		t.is(
			recovery.countModelTurns(result.preservedMessages ?? []),
			mode === 'force' ? 0 : 1,
		);
		t.deepEqual(clone(messages), before);
	});

for (const scenario of ['turn', 'skip', 'hook', 'disabled', 'token'] as const)
	test(`auto compression handler respects ${scenario} policy and fallback`, async t => {
		const config = {
			autoCompressMode:
				scenario === 'token' ? ('token' as const) : ('balanced' as const),
			enableAutoCompress: scenario !== 'disabled',
		};
		let current = {id: 'old', messages: rounds(85), modelTurnCount: 85};
		const modes: string[] = [];
		let acquired = 0;
		let released = 0;
		const handler = loadSource<{
			handleAutoCompression: (options: any) => Promise<any>;
		}>(
			new URL(
				'../hooks/conversation/core/autoCompressHandler.ts',
				import.meta.url,
			),
			{
				...policy,
				cleanToolCallPairs,
				isCompressionAborted: (result: unknown) =>
					Boolean(result && (result as {aborted?: boolean}).aborted === true),
				getSnowConfig: () => config,
				sessionManager: {getCurrentSession: () => current},
				compressionCoordinator: {
					acquireLock: async () => {
						acquired++;
					},
					releaseLock() {
						released++;
					},
				},
				performAutoCompression: async (
					_id: string,
					_status: unknown,
					options: any,
				) => {
					modes.push(options.mode);
					if (scenario === 'hook') return {hookFailed: true};
					if (scenario === 'skip' && modes.length === 1) return null;
					current = {
						id: 'new',
						messages: [{role: 'user', content: 'Checkpoint'}],
						modelTurnCount: 0,
					};
					return {uiMessages: [], usage: {total_tokens: 10}};
				},
			},
		);
		let compressing = false;
		const result = await handler.handleAutoCompression({
			getCurrentContextPercentage: () => (scenario === 'skip' ? 90 : 1),
			systemMessages: [{role: 'system', content: 'System rules'}],
			setMessages() {},
			setContextUsage() {},
			freeEncoder() {},
			setIsAutoCompressing(value: boolean) {
				compressing = value;
			},
		});
		const disabled = scenario === 'disabled' || scenario === 'token';
		t.deepEqual(
			modes,
			disabled ? [] : scenario === 'skip' ? ['force', 'emergency'] : ['force'],
		);
		t.is(result.hookFailed, scenario === 'hook');
		t.is(result.compressed, !disabled && scenario !== 'hook');
		t.is(acquired, disabled ? 0 : 1);
		t.is(released, acquired);
		t.false(compressing);
		if (result.compressed)
			t.is(result.updatedConversationMessages[0].content, 'System rules');
	});
