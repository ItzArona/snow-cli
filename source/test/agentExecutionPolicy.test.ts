import anyTest, {type TestFn} from 'ava';
import {AsyncLocalStorage} from 'node:async_hooks';

import {loadSource} from './helpers/loadSource.js';

const test = anyTest as unknown as TestFn;

function loadPolicy(maxSpawnDepth = 1) {
	return loadSource<{
		canAgentDelegate: (agent: any, depth: number) => boolean;
		filterWorkerTools: (tools: any[], policy: any) => any[];
		getAgentToolPermissionError: (
			name: string,
			policy?: any,
		) => string | undefined;
		getChildAgentBoundary: (
			targetId: string,
			depth?: number,
			ancestors?: readonly string[],
		) => {spawnDepth: number; ancestorAgentIds: string[]; error?: string};
		getAgentExecutionPolicy: () => any;
		runWithAgentExecutionPolicy: <T>(policy: any, run: () => T) => T;
	}>(new URL('../utils/execution/agentExecutionPolicy.ts', import.meta.url), {
		AsyncLocalStorage,
		getSubAgentMaxSpawnDepth: () => maxSpawnDepth,
	});
}

test('worker capability checks reject undisclosed, coordinator, and delegated tools at runtime', t => {
	const policyApi = loadPolicy();
	const policy = {
		agentId: 'agent_explore',
		allowedTools: ['filesystem-read'],
		canDelegate: false,
		spawnDepth: 0,
		ancestorAgentIds: [],
	};

	t.is(
		policyApi.getAgentToolPermissionError('filesystem-read', policy),
		undefined,
	);
	t.true(
		policyApi
			.getAgentToolPermissionError('terminal-execute', policy)
			?.includes('not allowed'),
	);
	t.true(
		policyApi
			.getAgentToolPermissionError('team-cleanup_team', policy)
			?.includes('coordinator'),
	);
	t.true(
		policyApi
			.getAgentToolPermissionError('subagent-agent_general', policy)
			?.includes('cannot delegate'),
	);

	const tools = [
		{function: {name: 'filesystem-read'}},
		{function: {name: 'team-cleanup_team'}},
		{function: {name: 'subagent-agent_general'}},
	];
	t.deepEqual(
		policyApi.filterWorkerTools(tools, policy).map(tool => tool.function.name),
		['filesystem-read'],
	);
});

test('only configured custom agents may delegate, and built-in specialists stay single-level', t => {
	const policyApi = loadPolicy();
	const customAgent = {
		id: 'custom-reviewer',
		builtin: false,
		tools: ['subagent-agent_general'],
	};
	const exploreAgent = {
		id: 'agent_explore',
		builtin: true,
		tools: ['subagent-agent_general'],
	};

	t.true(policyApi.canAgentDelegate(customAgent, 0));
	t.false(policyApi.canAgentDelegate(customAgent, 1));
	t.false(policyApi.canAgentDelegate(exploreAgent, 0));
});

test('spawn boundaries inherit ancestry and enforce the maximum depth', t => {
	const policyApi = loadPolicy(1);
	const parent = {
		agentId: 'custom-parent',
		allowedTools: ['subagent-agent_general'],
		canDelegate: true,
		spawnDepth: 0,
		ancestorAgentIds: [],
	};
	let childBoundary:
		| ReturnType<typeof policyApi.getChildAgentBoundary>
		| undefined;
	let recursiveBoundary:
		| ReturnType<typeof policyApi.getChildAgentBoundary>
		| undefined;

	policyApi.runWithAgentExecutionPolicy(parent, () => {
		childBoundary = policyApi.getChildAgentBoundary('agent_general', 1);
	});

	t.is(childBoundary?.error, undefined);
	t.is(childBoundary?.spawnDepth, 1);
	t.deepEqual(childBoundary?.ancestorAgentIds, ['custom-parent']);

	policyApi.runWithAgentExecutionPolicy(
		{
			...parent,
			agentId: 'agent_general',
			spawnDepth: childBoundary!.spawnDepth,
			ancestorAgentIds: childBoundary!.ancestorAgentIds,
			canDelegate: false,
		},
		() => {
			recursiveBoundary = policyApi.getChildAgentBoundary('custom-parent', 2);
		},
	);

	t.true(recursiveBoundary?.error?.includes('cannot spawn sub-agents'));
	const exhausted = policyApi.getChildAgentBoundary('another-agent', 2);
	t.true(exhausted.error?.includes('exhausted'));
});

test('teammate policies reject lead-only tools even when a role allowlist includes them', t => {
	const policyApi = loadPolicy();
	const teammatePolicy = {
		agentId: 'teammate-1',
		allowedTools: [
			'team-spawn_teammate',
			'team-cleanup_team',
			'filesystem-read',
		],
		canDelegate: false,
		spawnDepth: 0,
		ancestorAgentIds: [],
		kind: 'teammate',
	};

	t.true(
		policyApi
			.getAgentToolPermissionError('team-spawn_teammate', teammatePolicy)
			?.includes('lead-only'),
	);
	t.true(
		policyApi
			.getAgentToolPermissionError('team-cleanup_team', teammatePolicy)
			?.includes('lead-only'),
	);
	t.is(
		policyApi.getAgentToolPermissionError('filesystem-read', teammatePolicy),
		undefined,
	);
});

test('nested child-process spawns preserve depth and ancestry from the active worker policy', async t => {
	const policyApi = loadPolicy(2);
	const launches: Array<{payload: any}> = [];
	const childApi = loadSource<any>(
		new URL('../utils/execution/agentChildProcess.ts', import.meta.url),
		{
			getChildAgentBoundary: policyApi.getChildAgentBoundary,
			buildChildPayloadWithConversationContext: (payload: any) => payload,
			createSubAgentMessagePump: () => undefined,
			runAgentChildProcess: async (options: {payload: any}) => {
				launches.push(options);
				return options.payload;
			},
		},
		['executeSubAgentInChildProcess'],
	);
	const parentPolicy = {
		agentId: 'custom-parent',
		allowedTools: ['subagent-agent_general'],
		canDelegate: true,
		spawnDepth: 0,
		ancestorAgentIds: ['root-parent'],
	};

	const childPayload = await policyApi.runWithAgentExecutionPolicy(
		parentPolicy,
		() =>
			childApi.executeSubAgentInChildProcess(
				'agent_general',
				'Complete a nested task',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				'nested-instance',
				0,
			),
	);

	t.is(childPayload.spawnDepth, 1);
	t.deepEqual(childPayload.ancestorAgentIds, ['root-parent', 'custom-parent']);
	t.is(launches.length, 1);

	const recursive = await policyApi.runWithAgentExecutionPolicy(
		parentPolicy,
		() =>
			childApi.executeSubAgentInChildProcess('root-parent', 'Recursive task'),
	);
	t.false(recursive.success);
	t.true(recursive.error.includes('Recursive delegation'));
	t.is(launches.length, 1);

	const exhausted = await policyApi.runWithAgentExecutionPolicy(
		{...parentPolicy, spawnDepth: 2},
		() =>
			childApi.executeSubAgentInChildProcess(
				'agent_general',
				'Over-depth task',
			),
	);
	t.false(exhausted.success);
	t.is(launches.length, 1);
});

test('the MCP dispatcher enforces worker permissions at execution time', async t => {
	const policyApi = loadPolicy();
	const {executeMCPTool} = loadSource<any>(
		new URL('../utils/execution/mcpToolsManager.ts', import.meta.url),
		{getAgentToolPermissionError: policyApi.getAgentToolPermissionError},
		['executeMCPTool'],
	);
	const workerPolicy = {
		agentId: 'agent_explore',
		allowedTools: ['filesystem-read'],
		canDelegate: false,
		spawnDepth: 0,
		ancestorAgentIds: [],
	};

	await t.throwsAsync(
		policyApi.runWithAgentExecutionPolicy(workerPolicy, () =>
			executeMCPTool('terminal-execute', {command: 'should not run'}),
		),
		{message: /not allowed/},
	);
	await t.throwsAsync(
		policyApi.runWithAgentExecutionPolicy(workerPolicy, () =>
			executeMCPTool('subagent-agent_general', {prompt: 'should not spawn'}),
		),
		{message: /cannot delegate/},
	);
});

test('concurrent worker permission contexts remain isolated across async boundaries', async t => {
	const policyApi = loadPolicy();
	let release!: () => void;
	const barrier = new Promise<void>(resolve => {
		release = resolve;
	});
	const denied = policyApi.runWithAgentExecutionPolicy(
		{
			agentId: 'agent_explore',
			allowedTools: ['filesystem-read'],
			canDelegate: false,
			spawnDepth: 0,
			ancestorAgentIds: [],
		},
		async () => {
			await barrier;
			return policyApi.getAgentToolPermissionError('terminal-execute');
		},
	);
	const allowed = policyApi.runWithAgentExecutionPolicy(
		{
			agentId: 'agent_general',
			allowedTools: ['terminal-execute'],
			canDelegate: false,
			spawnDepth: 0,
			ancestorAgentIds: [],
		},
		async () => {
			await barrier;
			return policyApi.getAgentToolPermissionError('terminal-execute');
		},
	);

	release();
	const results = await Promise.all([denied, allowed]);
	t.true(results[0]?.includes('not allowed'));
	t.is(results[1], undefined);
});
