import {AsyncLocalStorage} from 'node:async_hooks';
import {getSubAgentMaxSpawnDepth} from '../config/projectSettings.js';
import type {SubAgent} from '../config/subAgentConfig.js';

export interface AgentExecutionPolicy {
	agentId: string;
	allowedTools?: readonly string[];
	canDelegate: boolean;
	spawnDepth: number;
	ancestorAgentIds: readonly string[];
	kind?: 'subagent' | 'teammate';
	allowTeamTools?: boolean;
}

const policyStorage = new AsyncLocalStorage<AgentExecutionPolicy>();

export function getAgentExecutionPolicy(): AgentExecutionPolicy | undefined {
	return policyStorage.getStore();
}

export function runWithAgentExecutionPolicy<T>(
	policy: AgentExecutionPolicy,
	run: () => T,
): T {
	return policyStorage.run(policy, run);
}

export function isAgentDelegationTool(name: string): boolean {
	return name === 'spawn_sub_agent' || name.startsWith('subagent-');
}

export function canAgentDelegate(
	agent: Pick<SubAgent, 'id' | 'tools' | 'builtin'>,
	spawnDepth: number,
): boolean {
	const builtinIds = [
		'agent_explore',
		'agent_plan',
		'agent_general',
		'agent_analyze',
		'agent_qa',
		'agent_debug',
	];
	return (
		!agent.builtin &&
		!builtinIds.includes(agent.id) &&
		spawnDepth < getSubAgentMaxSpawnDepth() &&
		!!agent.tools?.some(
			tool =>
				tool === 'spawn_sub_agent' ||
				tool === 'subagent' ||
				tool.startsWith('subagent-'),
		)
	);
}

export function getAgentToolPermissionError(
	name: string,
	policy = getAgentExecutionPolicy(),
): string | undefined {
	if (!policy) return undefined;
	if (policy.kind === 'teammate' && name.startsWith('team-')) {
		return `Teammate ${policy.agentId} cannot use lead-only team tool ${name}.`;
	}
	if (name.startsWith('session-command-')) {
		return `Worker ${policy.agentId} cannot use session control tool ${name}.`;
	}
	if (name.startsWith('team-') && !policy.allowTeamTools) {
		return `Worker ${policy.agentId} cannot use coordinator tool ${name}.`;
	}
	if (
		isAgentDelegationTool(name) &&
		(!policy.canDelegate || policy.spawnDepth >= getSubAgentMaxSpawnDepth())
	) {
		return `Worker ${policy.agentId} cannot delegate; complete the assigned task directly or report a role mismatch.`;
	}
	if (
		policy.allowedTools !== undefined &&
		!policy.allowedTools.includes(name)
	) {
		return `Tool ${name} is not allowed for worker ${policy.agentId}.`;
	}
	return undefined;
}

export function filterWorkerTools<T extends {function: {name: string}}>(
	tools: T[],
	policy: AgentExecutionPolicy,
): T[] {
	return tools.filter(
		tool => !getAgentToolPermissionError(tool.function.name, policy),
	);
}

export function getAgentSpawnPermissionError(
	targetAgentId: string,
	spawnDepth: number,
	ancestorAgentIds: readonly string[],
	policy = getAgentExecutionPolicy(),
): string | undefined {
	if (policy && !policy.canDelegate) {
		return `Worker ${policy.agentId} cannot spawn sub-agents. Report the role mismatch to its coordinator instead.`;
	}
	if (spawnDepth >= getSubAgentMaxSpawnDepth()) {
		return `Sub-agent spawn depth limit reached (${getSubAgentMaxSpawnDepth()}). Complete the task without spawning another agent.`;
	}
	if (
		policy?.agentId === targetAgentId ||
		ancestorAgentIds.includes(targetAgentId)
	) {
		return `Recursive delegation to ${targetAgentId} is not allowed in the same agent ancestry.`;
	}
	return undefined;
}

export function getChildAgentBoundary(
	targetAgentId: string,
	requestedDepth = 0,
	ancestorAgentIds: readonly string[] = [],
): {spawnDepth: number; ancestorAgentIds: string[]; error?: string} {
	const parent = getAgentExecutionPolicy();
	const spawnDepth = parent
		? Math.max(requestedDepth, parent.spawnDepth + 1)
		: requestedDepth;
	const ancestors = parent
		? [...parent.ancestorAgentIds, parent.agentId]
		: [...ancestorAgentIds];
	const error = parent
		? getAgentSpawnPermissionError(
				targetAgentId,
				parent.spawnDepth,
				ancestors,
				parent,
		  )
		: ancestors.includes(targetAgentId)
		? `Recursive delegation to ${targetAgentId} is not allowed in the same agent ancestry.`
		: undefined;
	const depthError =
		!Number.isInteger(spawnDepth) ||
		spawnDepth < 0 ||
		spawnDepth > getSubAgentMaxSpawnDepth()
			? `Invalid or exhausted sub-agent spawn depth (${spawnDepth}).`
			: undefined;
	return {
		spawnDepth,
		ancestorAgentIds: ancestors,
		error: error || depthError,
	};
}
