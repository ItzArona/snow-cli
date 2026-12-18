import {canAgentDelegate} from './agentExecutionPolicy.js';
import {buildAgentWorkerSystemPrompt} from '../../prompt/agentWorkerSystemPrompt.js';
import type {SubAgent} from '../config/subAgentConfig.js';
import {runningSubAgentTracker} from './runningSubAgentTracker.js';
import {logger} from '../core/logger.js';

const log = logger.child('execution:subAgentBuiltinTools');
import type {MCPTool} from './mcpToolsManager.js';
import type {ChatMessage} from '../../api/chat.js';

export function createSendMessageTool(): MCPTool {
	return {
		type: 'function' as const,
		function: {
			name: 'send_message_to_agent',
			description:
				"Send a message to another running sub-agent. Use this to share information, findings, or coordinate work with other agents that are executing in parallel. The message will be injected into the target agent's context. IMPORTANT: Use query_agents_status first to check if the target agent is still running before sending.",
			parameters: {
				type: 'object',
				properties: {
					target_agent_id: {
						type: 'string',
						description:
							'The agent ID (type) of the target sub-agent (e.g., "agent_explore", "agent_general"). If multiple instances of the same type are running, the message is sent to the first found instance.',
					},
					target_instance_id: {
						type: 'string',
						description:
							'(Optional) The specific instance ID of the target sub-agent. Use this for precise targeting when multiple instances of the same agent type are running.',
					},
					message: {
						type: 'string',
						description:
							'The message content to send to the target agent. Be clear and specific about what information you are sharing or what action you are requesting.',
					},
				},
				required: ['message'],
			},
		},
	};
}

export function createQueryAgentsStatusTool(): MCPTool {
	return {
		type: 'function' as const,
		function: {
			name: 'query_agents_status',
			description:
				'Query the current status of all running sub-agents. Returns a list of currently active agents with their IDs, names, prompts, and how long they have been running. Use this to check if a target agent is still running before sending it a message, or to discover new agents that have started.',
			parameters: {
				type: 'object',
				properties: {},
				required: [],
			},
		},
	};
}

export function createSpawnSubAgentTool(): MCPTool {
	return {
		type: 'function' as const,
		function: {
			name: 'spawn_sub_agent',
			description: `Request a different specialist for a substantial independent task, only when this custom agent explicitly has delegation permission. Complete your own task directly. Never delegate a single command, a small edit, routine verification, or work outside your role. Missing capabilities must be reported to the lead, not bypassed by spawning an agent. Recursive delegation and exhausted depth are rejected.`,
			parameters: {
				type: 'object',
				properties: {
					agent_id: {
						type: 'string',
						description:
							'The specialist agent ID. Must not match yourself or any ancestor in the delegation chain.',
					},
					prompt: {
						type: 'string',
						description:
							'CRITICAL: The task prompt for the spawned agent. Must include COMPLETE context since the spawned agent has NO access to your conversation history. Include all relevant file paths, findings, constraints, and requirements.',
					},
				},
				required: ['agent_id', 'prompt'],
			},
		},
	};
}

export function injectBuiltinTools(
	allowedTools: MCPTool[],
	spawnDepth: number,
	agent: Pick<SubAgent, 'id' | 'tools' | 'builtin'>,
): void {
	allowedTools.push(createSendMessageTool(), createQueryAgentsStatusTool());
	if (canAgentDelegate(agent, spawnDepth)) {
		allowedTools.push(createSpawnSubAgentTool());
	}
}

export function buildPeerAgentsContext(
	instanceId: string | undefined,
	canSpawn: boolean,
): string {
	const otherAgents = runningSubAgentTracker
		.getRunningAgents()
		.filter(a => a.instanceId !== instanceId);

	if (otherAgents.length > 0) {
		const agentList = otherAgents
			.map(
				a =>
					`- ${a.agentName} (id: ${a.agentId}, instance: ${a.instanceId}): "${
						a.prompt ? a.prompt.substring(0, 120) : 'N/A'
					}"`,
			)
			.join('\n');
		const spawnHint = canSpawn
			? ', or `spawn_sub_agent` to request a DIFFERENT type of agent for specialized help'
			: '';
		const spawnAdvice = canSpawn
			? '\n\n**Spawn rules**: Delegate only substantial independent specialist work explicitly allowed by your configuration. Never relay a single command or bypass missing capabilities; report role mismatches to the lead.'
			: '';
		return `\n\n## Currently Running Peer Agents
The following sub-agents are running in parallel with you. You can use \`query_agents_status\` to get real-time status, \`send_message_to_agent\` to communicate${spawnHint}.

${agentList}

If you discover information useful to another agent, proactively share it.${spawnAdvice}`;
	}

	const spawnToolLine = canSpawn
		? '\n- `spawn_sub_agent`: Spawn a DIFFERENT type of agent for specialized help (do NOT spawn your own type to offload work)'
		: '';
	const spawnUsage = canSpawn
		? '\n\n**Spawn rules**: Only delegate substantial independent specialist work explicitly permitted by your configuration. Never delegate a single command or small edit, or bypass missing capabilities. Return out-of-role work to the lead.'
		: '';
	return `\n\n## Agent Collaboration Tools
You have access to these collaboration tools:
- \`query_agents_status\`: Check which sub-agents are currently running
- \`send_message_to_agent\`: Send a message to a running peer agent (check status first!)${spawnToolLine}${spawnUsage}`;
}

export async function buildInitialMessages(
	agent: any,
	prompt: string,
	instanceId: string | undefined,
	spawnDepth: number,
): Promise<ChatMessage[]> {
	const canSpawn = canAgentDelegate(agent, spawnDepth);
	const otherAgentsContext = buildPeerAgentsContext(instanceId, canSpawn);

	let customRoleContent: string | null = null;
	try {
		const {loadSubAgentCustomRole} = await import(
			'../commands/roleSubagent.js'
		);
		customRoleContent = loadSubAgentCustomRole(agent.name, process.cwd());
	} catch (error) {
		log.debug('Failed to load sub-agent custom role', {
			agentName: agent.name,
			error,
		});
		// roleSubagent module unavailable, skip custom role
	}

	let combinedRole = '';
	if (customRoleContent) {
		combinedRole += customRoleContent;
	}
	if (agent.role) {
		combinedRole += (combinedRole ? '\n\n' : '') + agent.role;
	}
	return [
		{
			role: 'system',
			content: buildAgentWorkerSystemPrompt(
				agent.name,
				`${combinedRole}${otherAgentsContext}`,
				canSpawn,
			),
		},
		{role: 'user', content: prompt},
	];
}
