import anyTest, {type TestFn, type ExecutionContext} from 'ava';
import {AsyncLocalStorage} from 'node:async_hooks';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import type {ChatMessage, ToolCall} from '../api/types.js';
import type {
	AgentChildPayload,
	ChildProcessRequestMessage,
} from '../utils/execution/agentChildProcess.js';
import type {RunningTeammate} from '../utils/execution/teamTracker.js';
import type {
	TeammateExecutionOptions,
	TeammateExecutionResult,
} from '../utils/execution/teamExecutor.js';
import {hasPendingToolCallRound} from '../utils/core/toolCallPairs.js';
import {rewriteToolArgsForWorktree} from '../utils/team/teamWorktree.js';
import {extractMultimodalContent} from '../utils/execution/toolResultNormalizer.js';
import {filterAllowedTools} from '../utils/execution/subAgentResolver.js';
import {loadSource} from './helpers/loadSource.js';
import {
	buildAgentWorkerSystemPrompt,
	ensureAgentWorkerSystemPrompt,
} from '../prompt/agentWorkerSystemPrompt.js';

const test = anyTest as unknown as TestFn;
type Tracker = typeof import('../utils/execution/teamTracker.js').teamTracker;

function createTracker(): Tracker {
	return loadSource<{teamTracker: Tracker}>(
		new URL('../utils/execution/teamTracker.ts', import.meta.url),
	).teamTracker;
}

function member(instanceId = 'worker'): RunningTeammate {
	return {
		instanceId,
		memberId: `member-${instanceId}`,
		memberName: instanceId,
		worktreePath: 'test-worktree',
		teamName: 'test-team',
		prompt: 'Implement the task',
		startedAt: new Date(),
	};
}

function call(
	id: string,
	name: string,
	args: Record<string, unknown> = {},
): ToolCall {
	return {
		id,
		type: 'function',
		function: {name, arguments: JSON.stringify(args)},
	};
}

const plan = (id = 'plan') =>
	call(id, 'request_plan_approval', {plan: `Plan ${id}`});
const wait = call('wait', 'wait_for_messages', {
	summary: 'Waiting for approval',
});
const create = (id: string) =>
	call(id, 'filesystem-create', {filePath: `${id}.txt`, content: id});

test('only the latest plan can unlock a teammate; pending revisions supersede old requests', t => {
	const tracker = createTracker();
	tracker.register(member());
	tracker.register(member('other'));
	t.false(tracker.isPlanApproved('worker'));
	t.false(tracker.resolvePlanApproval('worker', true));
	t.true(tracker.requestPlanApproval('worker', 'First plan'));
	t.true(tracker.resolvePlanApproval('worker', true));
	t.true(tracker.isPlanApproved('worker'));
	t.false(tracker.isPlanApproved('other'));
	t.true(tracker.requestPlanApproval('worker', 'Revision 1'));
	t.false(tracker.isPlanApproved('worker'));
	t.true(tracker.requestPlanApproval('worker', 'Revision 2'));
	t.is(tracker.getPendingApprovals().length, 1);
	t.is(tracker.getPendingApprovals()[0]?.plan, 'Revision 2');
	t.true(tracker.resolvePlanApproval('worker', false, 'Revise again'));
	t.false(tracker.isPlanApproved('worker'));
	t.true(tracker.requestPlanApproval('worker', 'Final plan'));
	t.true(tracker.resolvePlanApproval('worker', true));
	t.true(tracker.isPlanApproved('worker'));
});

function parentRequests(tracker: Tracker, payload: AgentChildPayload) {
	let queries = 0;
	const {handleChildRequest, handleChildTeamTrackerMessage} = loadSource<{
		handleChildRequest: (
			message: ChildProcessRequestMessage,
			child: unknown,
			options: unknown,
		) => Promise<void>;
		handleChildTeamTrackerMessage: (action: string, payload: unknown) => void;
	}>(
		new URL('../utils/execution/agentChildProcess.ts', import.meta.url),
		{
			teamTracker: tracker,
			safeSend: (child: {send: (message: unknown) => void}, message: unknown) =>
				child.send(message),
		},
		['handleChildRequest', 'handleChildTeamTrackerMessage'],
	);
	return {
		handleChildTeamTrackerMessage,
		get queries() {
			return queries;
		},
		async request(
			kind: ChildProcessRequestMessage['kind'],
			requestPayload: unknown = {},
		) {
			if (kind === 'isPlanApproved') queries++;
			let reply: any;
			await handleChildRequest(
				{
					type: 'request',
					requestId: 'test-request',
					kind,
					payload: requestPayload,
				},
				{
					send: (message: unknown) => {
						reply = message;
					},
				},
				{payload},
			);
			if (!reply?.payload.ok)
				throw new Error(reply?.payload.error || 'Missing IPC reply');
			return reply.payload.value as unknown;
		},
	};
}

test('approval IPC is bound to the requesting worker, not an instance ID supplied by the child', async t => {
	const tracker = createTracker();
	tracker.register(member());
	tracker.register(member('other'));
	tracker.requestPlanApproval('other', 'Approved other plan');
	tracker.resolvePlanApproval('other', true);
	const payload: Extract<AgentChildPayload, {kind: 'teammate'}> = {
		kind: 'teammate',
		...member(),
		teammates: [],
		requirePlanApproval: true,
	};
	const requests = parentRequests(tracker, payload);
	t.is(await requests.request('isPlanApproved', {instanceId: 'other'}), false);
	tracker.requestPlanApproval('worker', 'Own plan');
	tracker.resolvePlanApproval('worker', true);
	t.is(await requests.request('isPlanApproved'), true);
	const subagent = parentRequests(tracker, {
		kind: 'subagent',
		agentId: 'worker',
		prompt: '',
		spawnDepth: 0,
	});
	t.is(await subagent.request('isPlanApproved', {instanceId: 'worker'}), false);
});

interface Scenario {
	rounds: ToolCall[][];
	roleAgent?: any;
	requirePlanApproval?: boolean;
	local?: boolean;
	decision?: boolean | 'message-only';
	rejectToolConfirmation?: boolean;
	beforeRound?: (round: number, tracker: Tracker) => void;
}

async function runScenario(t: ExecutionContext, scenario: Scenario) {
	const tempRoot = fileURLToPath(new URL('../../.snow/temp/', import.meta.url));
	mkdirSync(tempRoot, {recursive: true});
	const worktree = mkdtempSync(join(tempRoot, 'snow-team-plan-'));
	t.teardown(() => rmSync(worktree, {recursive: true, force: true}));
	const parent = createTracker();
	const child = scenario.local ? parent : createTracker();
	const teammate = {...member(), worktreePath: worktree};
	parent.register(teammate);
	const payload: Extract<AgentChildPayload, {kind: 'teammate'}> = {
		kind: 'teammate',
		...teammate,
		teammates: [teammate],
		requirePlanApproval: scenario.requirePlanApproval ?? true,
	};
	const requests = parentRequests(parent, payload);
	const policySource = new URL(
		'../utils/execution/agentExecutionPolicy.ts',
		import.meta.url,
	);
	const policyGlobals = {AsyncLocalStorage, getSubAgentMaxSpawnDepth: () => 1};
	const policyApi = loadSource<any>(policySource, policyGlobals);
	const parentPolicyApi = loadSource<any>(policySource, policyGlobals);
	const {teamService} = loadSource<{
		teamService: {execute: (options: unknown) => Promise<{success: boolean}>};
	}>(new URL('../mcp/team.ts', import.meta.url), {
		teamTracker: parent,
		mockImport: async (specifier: string) => {
			if (specifier === '../utils/execution/agentExecutionPolicy.js')
				return parentPolicyApi;
			throw new Error(`Unexpected import: ${specifier}`);
		},
	});
	const controller = new AbortController();
	const executed: string[] = [];
	const events: any[] = [];
	const approvals: Array<Promise<{success: boolean}>> = [];
	const snapshots: ChatMessage[][] = [];
	const toolSnapshots: string[][] = [];
	let round = 0;

	const relayMessages = () => {
		if (scenario.local) return;
		for (const message of parent.dequeueTeammateMessages(teammate.instanceId)) {
			child.enqueueExternalTeammateMessage(teammate.instanceId, message);
		}
	};
	const onMessage = (event: any) => {
		events.push(event.message);
		if (event.message.type !== 'status' || event.message.status !== 'standby')
			return;
		if (scenario.decision === 'message-only') {
			parent.sendMessageToTeammate(
				'lead',
				teammate.instanceId,
				'Your plan has been approved.',
			);
			relayMessages();
		} else {
			approvals.push(
				teamService
					.execute({
						toolName: 'approve_plan',
						args: {
							target_id: teammate.memberName,
							approved: scenario.decision ?? true,
						},
					})
					.then(result => {
						relayMessages();
						return result;
					}),
			);
		}
	};
	const createStream = async function* (options: {
		messages: ChatMessage[];
		tools?: Array<{function: {name: string}}>;
	}) {
		round++;
		scenario.beforeRound?.(round, parent);
		relayMessages();
		toolSnapshots.push(options.tools?.map(tool => tool.function.name) ?? []);
		snapshots.push(
			JSON.parse(JSON.stringify(options.messages)) as ChatMessage[],
		);
		if (round > scenario.rounds.length) {
			controller.abort();
			return;
		}
		yield {type: 'tool_calls', tool_calls: scenario.rounds[round - 1]};
		yield {type: 'done'};
	};
	const modules: Record<string, unknown> = {
		'../team/teamConfig.js': {updateMember() {}},
		'./mcpToolsManager.js': {
			collectAllMCPTools: async () =>
				[
					'filesystem-read',
					'filesystem-create',
					'filesystem-edit',
					'filesystem-replaceedit',
					'filesystem-move',
					'terminal-execute',
					'subagent-agent_general',
					'team-spawn_teammate',
				].map(name => ({type: 'function', function: {name}})),
			executeMCPTool: async (name: string, args: any) => {
				const permissionError = policyApi.getAgentToolPermissionError(name);
				if (permissionError) throw new Error(permissionError);
				executed.push(name);
				if (name === 'filesystem-create')
					writeFileSync(args.filePath, args.content, 'utf8');
				return `Executed ${name}`;
			},
		},
		'../config/apiConfig.js': {
			getSnowConfig: () => ({
				requestMethod: 'responses',
				advancedModel: 'fixture',
				enableAutoCompress: false,
			}),
		},
		'../session/sessionManager.js': {
			sessionManager: {getCurrentSession: () => undefined},
		},
		'../../api/chat.js': {},
		'../../api/anthropic.js': {},
		'../../api/gemini.js': {},
		'../../api/responses.js': {createStreamingResponse: createStream},
		'../core/subAgentContextCompressor.js': {},
		'../team/teamTaskList.js': {listTasks: () => []},
		'../team/teamWorktree.js': {autoCommitWorktreeChanges() {}},
	};
	const {executeTeammate} = loadSource<{
		executeTeammate: (
			memberId: string,
			memberName: string,
			prompt: string,
			worktree: string,
			teamName: string,
			role: string | undefined,
			options: TeammateExecutionOptions,
		) => Promise<TeammateExecutionResult>;
	}>(
		new URL('../utils/execution/teamExecutor.ts', import.meta.url),
		{
			teamTracker: child,
			...policyApi,
			resolveTeammateRole: () => scenario.roleAgent,
			filterAllowedTools,
			buildAgentWorkerSystemPrompt,
			ensureAgentWorkerSystemPrompt,
			hasPendingToolCallRound,
			rewriteToolArgsForWorktree,
			extractMultimodalContent,
			extractFilesystemEditDiffFromRawResult: () => undefined,
			unifiedHooksExecutor: {executeHooks: async () => ({})},
			interpretHookResult: () => ({action: 'allow'}),
			compressionCoordinator: {waitUntilFree: async () => {}},
			resolveTeammateToolApproval: async (
				toolName: string,
				_toolArgs: any,
				yoloMode: boolean,
				isToolAutoApproved?: (name: string) => boolean,
			) => ({
				approved: Boolean(
					yoloMode || (isToolAutoApproved && isToolAutoApproved(toolName)),
				),
				isSensitive: false,
			}),
			mockImport: async (specifier: string) => {
				if (!(specifier in modules))
					throw new Error(`Unexpected import: ${specifier}`);
				return modules[specifier];
			},
		},
		['executeTeammate'],
	);
	const options: TeammateExecutionOptions = {
		instanceId: teammate.instanceId,
		requirePlanApproval: payload.requirePlanApproval,
		abortSignal: controller.signal,
		onMessage,
		requestToolConfirmation: async () =>
			scenario.rejectToolConfirmation ? 'reject' : 'approve',
	};
	let result: TeammateExecutionResult;
	if (scenario.local) {
		result = await executeTeammate(
			teammate.memberId,
			teammate.memberName,
			teammate.prompt,
			worktree,
			teammate.teamName,
			undefined,
			options,
		);
	} else {
		// Run the real worker bridge and payload wiring, isolating only the IPC transport.
		const {runTeammatePayload} = loadSource<{
			runTeammatePayload: (
				payload: AgentChildPayload,
			) => Promise<TeammateExecutionResult>;
		}>(
			new URL('../utils/execution/agentChildProcessWorker.ts', import.meta.url),
			{
				teamTracker: child,
				abortController: controller,
				setConversationContext() {},
				requestParent: requests.request,
				executeTeammate: (...args: Parameters<typeof executeTeammate>) => {
					args[6] = {...args[6], ...options};
					return executeTeammate(...args);
				},
				send: (message: any) => {
					if (message.type === 'teamTracker')
						requests.handleChildTeamTrackerMessage(
							message.action,
							message.payload,
						);
					else if (message.type === 'event') onMessage(message.message);
				},
			},
			[
				'restoreConversationContext',
				'registerTeammateSnapshots',
				'sendTeamTrackerAction',
				'bridgeTeamTrackerToParent',
				'runTeammatePayload',
			],
		);
		result = await runTeammatePayload(payload);
	}
	t.is(result.error, 'Teammate execution aborted');
	for (const approval of approvals) t.true((await approval).success);
	return {
		parent,
		child,
		executed,
		events,
		snapshots,
		toolSnapshots,
		worktree,
		queries: requests.queries,
	};
}

for (const local of [false, true]) {
	test(`${
		local ? 'in-process' : 'child-process'
	} teammate executes the first modifying batch after approval wakes standby`, async t => {
		const result = await runScenario(t, {
			local,
			rounds: [
				[plan(), wait],
				[create('approved'), call('terminal', 'terminal-execute')],
			],
		});
		t.deepEqual(result.executed, ['filesystem-create', 'terminal-execute']);
		t.is(
			readFileSync(join(result.worktree, 'approved.txt'), 'utf8'),
			'approved',
		);
		t.false(
			result.events.some(
				(event: any) =>
					event.type === 'tool_result' &&
					event.content.includes('Plan approval required'),
			),
		);
		if (!local) {
			t.is(result.queries, 1);
			t.false(result.child.isPlanApproved('worker'));
			t.true(result.parent.isPlanApproved('worker'));
		}
	});
}

test('approval received while streaming unlocks the current batch, not one round later', async t => {
	const result = await runScenario(t, {
		rounds: [[plan()], [create('live-approved')]],
		beforeRound(round, tracker) {
			if (round === 2) tracker.resolvePlanApproval('worker', true);
		},
	});
	t.is(
		readFileSync(join(result.worktree, 'live-approved.txt'), 'utf8'),
		'live-approved',
	);
	t.deepEqual(result.executed, ['filesystem-create']);
});

test('approval refresh survives the blocked batch early-continue branch', async t => {
	const result = await runScenario(t, {
		rounds: [[plan(), create('blocked')], [create('after-block')]],
		beforeRound(round, tracker) {
			if (round === 2) tracker.resolvePlanApproval('worker', true);
		},
	});
	t.false(existsSync(join(result.worktree, 'blocked.txt')));
	t.is(
		readFileSync(join(result.worktree, 'after-block.txt'), 'utf8'),
		'after-block',
	);
	t.is(result.queries, 2);
});

for (const decision of [false, 'message-only'] as const) {
	test(`a ${
		decision === false ? 'rejected plan' : 'plain approval-like message'
	} never unlocks writes, edits or commands`, async t => {
		const result = await runScenario(t, {
			decision,
			rounds: [
				[plan(), wait],
				[
					create('blocked'),
					call('edit', 'filesystem-edit'),
					call('replace', 'filesystem-replaceedit'),
					call('move', 'filesystem-move'),
					call('terminal', 'terminal-execute'),
					call('read', 'filesystem-read'),
				],
			],
		});
		t.false(existsSync(join(result.worktree, 'blocked.txt')));
		t.deepEqual(result.executed, ['filesystem-read']);
		t.is(
			result.events.filter(
				(event: any) =>
					event.type === 'tool_result' &&
					event.content.includes('Plan approval required'),
			).length,
			5,
		);
	});
}

test('resubmitting a plan re-locks execution even after an earlier approval', async t => {
	const result = await runScenario(t, {
		rounds: [
			[plan(), wait],
			[create('first')],
			[plan('revision'), create('revision-blocked')],
		],
	});
	t.is(readFileSync(join(result.worktree, 'first.txt'), 'utf8'), 'first');
	t.false(existsSync(join(result.worktree, 'revision-blocked.txt')));
	t.deepEqual(result.executed, ['filesystem-create']);
});

test('teammates without plan approval retain tool access without querying the parent', async t => {
	const result = await runScenario(t, {
		requirePlanApproval: false,
		rounds: [[create('unrestricted')]],
	});
	t.is(
		readFileSync(join(result.worktree, 'unrestricted.txt'), 'utf8'),
		'unrestricted',
	);
	t.is(result.queries, 0);
});

test('plan approval does not bypass normal tool confirmation', async t => {
	const result = await runScenario(t, {
		rejectToolConfirmation: true,
		rounds: [[plan(), wait], [create('tool-rejected')]],
	});
	t.false(existsSync(join(result.worktree, 'tool-rejected.txt')));
	t.deepEqual(result.executed, []);
});

for (const local of [false, true]) {
	test(`${
		local ? 'in-process' : 'child-process'
	} read-only teammate roles restrict exposed and forged tool calls`, async t => {
		const result = await runScenario(t, {
			local,
			requirePlanApproval: false,
			roleAgent: {
				id: 'agent_explore',
				name: 'Explore Agent',
				builtin: true,
				tools: ['filesystem-read', 'ace-search'],
			},
			rounds: [
				[
					call('read', 'filesystem-read'),
					create('forged-write'),
					call('forged-command', 'terminal-execute'),
				],
			],
		});

		const exposedTools = result.toolSnapshots[0] ?? [];
		t.true(exposedTools.includes('filesystem-read'));
		t.false(exposedTools.includes('filesystem-create'));
		t.false(exposedTools.includes('terminal-execute'));
		t.deepEqual(result.executed, ['filesystem-read']);
		t.false(existsSync(join(result.worktree, 'forged-write.txt')));
		t.is(
			result.events.filter(
				(event: any) =>
					event.type === 'tool_result' &&
					event.content.includes('not allowed for worker'),
			).length,
			2,
		);
	});
}
