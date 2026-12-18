import anyTest, {type TestFn} from 'ava';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';

import type {ChatMessage, ToolCall} from '../api/types.js';
import {
	cleanToolCallPairs,
	hasPendingToolCallRound,
} from '../utils/core/toolCallPairs.js';
import * as compressionGuidance from '../utils/core/compressionGuidance.js';
import {
	buildAgentWorkerSystemPrompt,
	ensureAgentWorkerSystemPrompt,
} from '../prompt/agentWorkerSystemPrompt.js';

const test = anyTest as unknown as TestFn;

// Run real source functions with isolated dependencies, never API/config/session side effects.
function loadSource<T>(
	relativePath: string,
	globals: Record<string, unknown> = {},
	functionNames?: string[],
): T {
	const sourceText = readFileSync(
		new URL(relativePath, import.meta.url),
		'utf8',
	);
	const source = ts.createSourceFile(
		relativePath,
		sourceText,
		ts.ScriptTarget.ES2023,
		true,
	);
	const statements = source.statements.filter(statement => {
		if (functionNames) {
			return (
				ts.isFunctionDeclaration(statement) &&
				statement.name &&
				functionNames.includes(statement.name.text)
			);
		}
		return (
			!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)
		);
	});
	if (functionNames && statements.length !== functionNames.length) {
		throw new Error(`Missing source function in ${relativePath}`);
	}
	const code = statements
		.map(statement => statement.getText(source))
		.join('\n');
	const exportedCode = functionNames
		? `${code}\nmodule.exports = {${functionNames.join(',')}};`
		: code;
	const compiled = ts.transpileModule(exportedCode, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2023,
		},
		transformers: {
			before: [
				context => {
					const visit: ts.Visitor = node => {
						if (
							ts.isCallExpression(node) &&
							node.expression.kind === ts.SyntaxKind.ImportKeyword
						) {
							return context.factory.updateCallExpression(
								node,
								context.factory.createIdentifier('mockImport'),
								node.typeArguments,
								node.arguments,
							);
						}
						return ts.visitEachChild(node, visit, context);
					};
					return root => ts.visitNode(root, visit) as ts.SourceFile;
				},
			],
		},
	});
	const module = {exports: {}};
	const defaultLogger: Record<string, unknown> = {
		log() {},
		info() {},
		warn() {},
		error() {},
		debug() {},
	};
	defaultLogger['child'] = () => defaultLogger;
	runInNewContext(compiled.outputText, {
		module,
		exports: module.exports,
		console: {log() {}, warn() {}, error() {}},
		logger: defaultLogger,
		setTimeout,
		mockImport: async (specifier: string) => {
			throw new Error(`Unexpected import: ${specifier}`);
		},
		...globals,
	});
	return module.exports as T;
}

function call(id: string, name = 'test_tool'): ToolCall {
	return {id, type: 'function', function: {name, arguments: '{}'}};
}

function assistant(...ids: string[]): ChatMessage {
	return {role: 'assistant', content: '', tool_calls: ids.map(id => call(id))};
}

function output(id: string, content = 'ok'): ChatMessage {
	return {role: 'tool', tool_call_id: id, content};
}

function copy<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function isPaired(messages: ChatMessage[]): boolean {
	const repaired = [...messages];
	cleanToolCallPairs(repaired);
	return JSON.stringify(repaired) === JSON.stringify(messages);
}

function responseConverter() {
	return loadSource<{
		convertToResponseInput: (
			messages: ChatMessage[],
			includeBuiltinSystemPrompt: boolean,
		) => {input: Array<{type: string; call_id?: string; output?: unknown}>};
	}>('../api/responses.ts', {cleanToolCallPairs}, [
		'convertToResponseInput',
		'toResponseImageUrl',
	]).convertToResponseInput;
}

test('Responses request repairs partial/orphan/duplicate outputs on a copy', t => {
	const messages = [
		output('orphan'),
		assistant('a', 'b'),
		{...assistant('internal'), subAgentInternal: true},
		{...output('internal'), subAgentInternal: true},
		output('a'),
		output('a', 'duplicate'),
	];
	const original = copy(messages);
	const {input} = responseConverter()(messages, false);
	t.deepEqual(copy(input), [
		{type: 'function_call', name: 'test_tool', arguments: '{}', call_id: 'a'},
		{type: 'function_call_output', call_id: 'a', output: 'ok'},
	]);
	t.deepEqual(messages, original);
});

test('Responses preserves multimodal results and repairs reused IDs together', t => {
	const image = {
		type: 'image' as const,
		data: 'aGVsbG8=',
		mimeType: 'image/png',
	};
	const messages = [
		assistant('call_0'),
		output('call_0', 'first'),
		assistant('call_0'),
		{...output('call_0', 'second'), images: [image]},
	];
	const {input} = responseConverter()(messages, false);
	t.deepEqual(
		Array.from(input, item => [item.type, item.call_id]),
		[
			['function_call', 'call_0'],
			['function_call_output', 'call_0'],
			['function_call', 'call_repaired_1'],
			['function_call_output', 'call_repaired_1'],
		],
	);
	t.deepEqual(copy(input[3]?.output), [
		{type: 'input_text', text: 'second'},
		{type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8='},
	]);
	t.is(messages[2]?.tool_calls?.[0]?.id, 'call_0');
});

function compressorFixture(summary = 'Mock summary') {
	let requests = 0;
	const createStream = async function* () {
		requests++;
		if (summary) yield {type: 'content', content: summary};
	};
	const compressor = loadSource<{
		compressSubAgentContext: (...args: any[]) => Promise<any>;
		performHybridCompression: (...args: any[]) => Promise<any>;
	}>('../utils/core/subAgentContextCompressor.ts', {
		...compressionGuidance,
		hasPendingToolCallRound,
		cleanOrphanedToolCalls: (messages: ChatMessage[]) =>
			cleanToolCallPairs(messages, {requireAdjacentResults: true}),
		encoding_for_model: () => ({encode: (value: string) => value, free() {}}),
		createStreamingResponse: createStream,
		createStreamingChatCompletion: createStream,
		createStreamingAnthropicCompletion: createStream,
		createStreamingGeminiCompletion: createStream,
	});
	return {compressor, getRequests: () => requests};
}

test('sub-agent and Hybrid compression defer pending batches without an API call', async t => {
	const {compressor, getRequests} = compressorFixture();
	const messages = [
		{role: 'user' as const, content: 'initial'},
		assistant('old'),
		output('old'),
		assistant('new', 'other'),
		output('new'),
	];
	const original = copy(messages);
	const config = {model: 'fixture', requestMethod: 'responses'};
	const subAgent = await compressor.compressSubAgentContext(
		messages,
		96,
		100,
		config,
	);
	const hybrid = await compressor.performHybridCompression(messages, config, 1);
	t.false(subAgent.compressed);
	t.false(hybrid.compressed);
	t.is(subAgent.messages, messages);
	t.is(hybrid.messages, messages);
	t.deepEqual(messages, original);
	t.is(getRequests(), 0);
});

test('completed-round compression retains declarations and outputs in Responses', async t => {
	const {compressor, getRequests} = compressorFixture();
	const messages = [
		{role: 'user' as const, content: 'initial'},
		assistant('old'),
		output('old'),
		assistant('new'),
		output('new'),
	];
	const result = await compressor.compressSubAgentContext(messages, 96, 100, {
		model: 'fixture',
		requestMethod: 'responses',
	});
	t.true(result.compressed);
	t.is(getRequests(), 1);
	t.true(isPaired(result.messages));
	const {input} = responseConverter()(result.messages, false);
	t.deepEqual(
		Array.from(input)
			.filter(item => item.call_id)
			.map(item => [item.type, item.call_id]),
		[
			['function_call', 'new'],
			['function_call_output', 'new'],
		],
	);
});

test('empty-summary truncation fallback preserves complete pairs', async t => {
	const {compressor} = compressorFixture('');
	const messages = [
		{role: 'user' as const, content: 'initial'},
		assistant('old'),
		output('old', 'x'.repeat(5000)),
		assistant('new'),
		output('new', 'y'.repeat(5000)),
	];
	const result = await compressor.compressSubAgentContext(messages, 96, 100, {
		model: 'fixture',
		requestMethod: 'responses',
	});
	t.true(result.compressed);
	t.true(isPaired(result.messages));
	t.is(messages[2]?.content.length, 5000);
});

test('main compression defers before running hooks on an incomplete batch', async t => {
	const {compressContext, cleanOrphanedToolCalls} = loadSource<{
		compressContext: (messages: ChatMessage[]) => Promise<unknown>;
		cleanOrphanedToolCalls: (messages: ChatMessage[]) => void;
	}>(
		'../utils/core/contextCompressor.ts',
		{hasPendingToolCallRound, cleanToolCallPairs},
		['compressContext', 'cleanOrphanedToolCalls'],
	);
	t.is(await compressContext([assistant('pending')]), null);
	const partial = [assistant('a', 'b'), output('a')];
	cleanOrphanedToolCalls(partial);
	t.deepEqual(copy(partial), [assistant('a'), output('a')]);
});

for (const scenario of [
	'disabled',
	'aborted',
	'pending',
	'aborted after lock',
]) {
	test(`sub-agent compression handler guards ${scenario}`, async t => {
		let requests = 0;
		let released = 0;
		const controller = new AbortController();
		if (scenario === 'aborted') controller.abort();
		const ctx = {
			agent: {id: 'fixture', name: 'fixture'},
			messages:
				scenario === 'pending'
					? [assistant('a')]
					: [assistant('a'), output('a')],
			latestTotalTokens: 96,
			abortSignal: controller.signal,
		};
		const {handleContextCompression} = loadSource<{
			handleContextCompression: (...args: any[]) => Promise<boolean>;
		}>(
			'../utils/execution/subAgentStreamProcessor.ts',
			{
				hasPendingToolCallRound,
				shouldCompressSubAgentContext: () => true,
				getContextPercentage: () => 96,
				emitSubAgentMessage() {},
				compressionCoordinator: {
					async acquireLock() {
						if (scenario === 'aborted after lock') controller.abort();
					},
					releaseLock() {
						released++;
					},
				},
				compressSubAgentContext: async () => {
					requests++;
					return {compressed: false};
				},
			},
			['handleContextCompression'],
		);
		t.false(
			await handleContextCompression(
				ctx,
				{
					maxContextTokens: 100,
					enableAutoCompress: scenario !== 'disabled',
				},
				'fixture',
			),
		);
		t.is(requests, 0);
		t.is(released, scenario === 'aborted after lock' ? 1 : 0);
	});
}

for (const branch of ['MCP', 'builtin', 'rejected']) {
	test(`sub-agent ${branch} branch compresses after all results and before next request`, async t => {
		const config = {maxContextTokens: 100};
		let requests = 0;
		let compressions = 0;
		const snapshots: ChatMessage[][] = [];
		const finishTools = (ctx: any, calls: ToolCall[]) => {
			ctx.messages.push(...calls.map(toolCall => output(toolCall.id)));
		};
		const pass = async (_ctx: any, calls: ToolCall[]) => ({
			remainingToolCalls: calls,
		});
		const {executeSubAgent} = loadSource<{
			executeSubAgent: (...args: any[]) => Promise<any>;
		}>(
			'../utils/execution/subAgentExecutor.ts',
			{
				resolveAgent: async () => ({agent: {id: 'fixture', name: 'fixture'}}),
				getChildAgentBoundary: (
					_agentId: string,
					depth = 0,
					ancestors: string[] = [],
				) => ({
					spawnDepth: depth,
					ancestorAgentIds: ancestors,
				}),
				canAgentDelegate: () => false,
				getAgentToolPermissionError: () => undefined,
				runWithAgentExecutionPolicy: (_policy: any, run: () => any) => run(),
				sessionManager: {getCurrentSession: () => undefined},
				getConversationContext: () => undefined,
				withAgentSpan: async (_options: any, fn: () => Promise<any>) => fn(),
				collectAllMCPTools: async () => [call('available')],
				filterAllowedTools: (_agent: any, tools: any[]) => tools,
				injectBuiltinTools() {},
				unifiedHooksExecutor: {executeHooks: async () => ({})},
				interpretHookResult: () => ({}),
				buildInitialMessages: async () => [{role: 'user', content: 'initial'}],
				resolveConfig: async () => ({config, model: 'fixture'}),
				compressionCoordinator: {waitUntilFree: async () => {}},
				injectPendingMessages() {},
				createApiStream: (
					_config: any,
					_model: any,
					messages: ChatMessage[],
				) => {
					requests++;
					snapshots.push(copy(messages));
					return {};
				},
				processStreamEvents: async (ctx: any) => {
					if (requests === 1) {
						ctx.messages.push(assistant('a', 'b'));
						ctx.latestTotalTokens = 96;
						return {toolCalls: [call('a'), call('b')], hasError: false};
					}
					ctx.messages.push({role: 'assistant', content: 'done'});
					ctx.latestTotalTokens = 0;
					return {toolCalls: [], hasError: false};
				},
				handleContextCompression: async (ctx: any) => {
					if (ctx.latestTotalTokens === 0) return false;
					t.false(hasPendingToolCallRound(ctx.messages));
					t.true(isPaired(ctx.messages));
					compressions++;
					ctx.latestTotalTokens = 0;
					return true;
				},
				interceptSendMessage: async (ctx: any, calls: ToolCall[]) => {
					if (branch !== 'builtin') return {remainingToolCalls: calls};
					finishTools(ctx, calls);
					return {remainingToolCalls: []};
				},
				interceptQueryStatus: pass,
				interceptSpawnSubAgent: pass,
				interceptAskUser: pass,
				checkAndApproveTools: async (ctx: any, calls: ToolCall[]) => {
					if (branch === 'rejected') finishTools(ctx, calls);
					return {
						approvedToolCalls: calls,
						shouldContinue: branch === 'rejected',
					};
				},
				executeMcpTools: async (ctx: any, calls: ToolCall[]) => {
					finishTools(ctx, calls);
					return {};
				},
				handleSpawnedChildren: async () => false,
				handleCompletionHooks: async () => false,
				emitSubAgentMessage() {},
			},
			['executeSubAgent'],
		);
		const result = await executeSubAgent('fixture', 'prompt');
		t.true(result.success);
		t.is(compressions, 1);
		t.is(requests, 2);
		t.deepEqual(
			snapshots[1]
				?.filter(message => message.role === 'tool')
				.map(message => message.tool_call_id),
			['a', 'b'],
		);
	});
}

async function runTeamScenario(
	t: any,
	enableAutoCompress: boolean,
	abortAtLock = false,
) {
	const controller = new AbortController();
	const longMessage = `${'start'.repeat(
		400,
	)} IMPORTANT_MIDDLE_INSTRUCTION ${'end'.repeat(800)}`;
	let standby = false;
	let requests = 0;
	let compressions = 0;
	let released = 0;
	const snapshots: ChatMessage[][] = [];
	const tracker = {
		register() {},
		unregister() {},
		storeResult() {},
		sendMessageToLead: () => true,
		getRunningTeammates: () => [],
		setStandby() {
			standby = true;
		},
		clearStandby() {
			standby = false;
		},
		dequeueTeammateMessages: () =>
			standby ? [{fromMemberName: 'lead', content: longMessage}] : [],
		isPlanApproved: () => false,
	};
	const createStream = (options: {messages: ChatMessage[]}) => {
		requests++;
		snapshots.push(copy(options.messages));
		return (async function* () {
			if (requests === 1) {
				yield {type: 'usage', usage: {total_tokens: 96}};
				yield {
					type: 'tool_calls',
					tool_calls: [
						call('wait', 'wait_for_messages'),
						call('regular'),
						call('extra_wait', 'wait_for_messages'),
					],
				};
			} else {
				controller.abort();
			}
			yield {type: 'done'};
		})();
	};
	const policyApi = loadSource<any>(
		'../utils/execution/agentExecutionPolicy.ts',
		{
			AsyncLocalStorage,
			getSubAgentMaxSpawnDepth: () => 1,
		},
	);
	const modules: Record<string, unknown> = {
		'../team/teamConfig.js': {updateMember() {}},
		'./mcpToolsManager.js': {
			collectAllMCPTools: async () => [
				{type: 'function', function: {name: 'test_tool'}},
			],
			executeMCPTool: async () => {
				throw new Error('Skipped tools must not run');
			},
		},

		'../config/apiConfig.js': {
			getSnowConfig: () => ({
				requestMethod: 'responses',
				advancedModel: 'fixture',
				maxContextTokens: 100,
				enableAutoCompress,
			}),
		},
		'../session/sessionManager.js': {
			sessionManager: {getCurrentSession: () => undefined},
		},
		'../../api/chat.js': {},
		'../../api/anthropic.js': {},
		'../../api/gemini.js': {},
		'../../api/responses.js': {createStreamingResponse: createStream},
		'../core/subAgentContextCompressor.js': {
			shouldCompressSubAgentContext: () => true,
			getContextPercentage: () => 96,
			countMessagesTokens: () => 96,
			compressSubAgentContext: async (messages: ChatMessage[]) => {
				t.true(isPaired(messages));
				t.false(
					messages.some(message =>
						message.content.includes('IMPORTANT_MIDDLE_INSTRUCTION'),
					),
				);
				compressions++;
				return {
					compressed: true,
					messages: [{role: 'user', content: 'summary'}, ...messages],
					afterTokensEstimate: 10,
				};
			},
		},
		'../team/teamTaskList.js': {listTasks: () => []},
		'../team/teamWorktree.js': {autoCommitWorktreeChanges() {}},
	};
	const {executeTeammate} = loadSource<{
		executeTeammate: (...args: any[]) => Promise<unknown>;
	}>(
		'../utils/execution/teamExecutor.ts',
		{
			teamTracker: tracker,
			...policyApi,
			resolveTeammateRole: () => undefined,
			filterAllowedTools: (_agent: any, tools: any[]) => tools,
			buildAgentWorkerSystemPrompt,
			ensureAgentWorkerSystemPrompt,
			hasPendingToolCallRound,
			compressionCoordinator: {
				waitUntilFree: async () => {},
				acquireLock: async () => {
					if (abortAtLock) controller.abort();
				},
				releaseLock: () => {
					released++;
				},
			},
			mockImport: async (specifier: string) => {
				if (!(specifier in modules))
					throw new Error(`Unexpected import: ${specifier}`);
				return modules[specifier];
			},
		},
		['executeTeammate'],
	);
	await executeTeammate(
		'member',
		'fixture',
		'prompt',
		'fixture-worktree',
		'fixture-team',
		undefined,
		{abortSignal: controller.signal},
	);
	return {snapshots, compressions, released, longMessage};
}

test('Team wait mixed batch closes skipped calls and injects full instructions after compression', async t => {
	const result = await runTeamScenario(t, true);
	t.is(result.compressions, 1);
	t.is(result.released, 1);
	t.is(result.snapshots.length, 2);
	const request = result.snapshots[1]!;
	t.true(isPaired(request));
	t.true(
		request.some(
			message =>
				message.role === 'user' &&
				message.content === `[Message from lead]\n${result.longMessage}`,
		),
	);
	t.deepEqual(
		request
			.filter(message => message.role === 'tool')
			.map(message => message.tool_call_id),
		['regular', 'extra_wait', 'wait'],
	);
});

test('Team respects explicitly disabled auto-compression', async t => {
	const result = await runTeamScenario(t, false);
	t.is(result.compressions, 0);
	t.is(result.released, 0);
	t.is(result.snapshots.length, 2);
	t.true(isPaired(result.snapshots[1]!));
});

test('Team stops before summary/next API if aborted while waiting for the lock', async t => {
	const result = await runTeamScenario(t, true, true);
	t.is(result.compressions, 0);
	t.is(result.released, 1);
	t.is(result.snapshots.length, 1);
});
