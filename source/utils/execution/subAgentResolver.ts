import {
	getSubAgent,
	getSubAgents,
	type SubAgent,
} from '../config/subAgentConfig.js';
import type {MCPTool} from './mcpToolsManager.js';
import {
	canAgentDelegate,
	isAgentDelegationTool,
} from './agentExecutionPolicy.js';

export interface ResolveAgentResult {
	agent: any;
	error?: string;
}
export function resolveTeammateRole(
	role: string | undefined,
	cwd = process.cwd(),
): SubAgent | undefined {
	if (!role?.trim()) return undefined;
	const key = role
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, '');
	return getSubAgents(cwd).find(agent =>
		[agent.id, agent.id.replace(/^agent_/, ''), agent.name].some(
			name => name.toLowerCase().replace(/[\s_-]+/g, '') === key,
		),
	);
}

export async function resolveAgent(
	agentId: string,
	cwd: string = process.cwd(),
): Promise<ResolveAgentResult> {
	// getSubAgent applies the single effective priority chain for every ID,
	// including built-ins: project > global > user JSON > builtin.
	const agent = getSubAgent(agentId, cwd);
	if (!agent) {
		return {
			agent: null,
			error: `Sub-agent with ID "${agentId}" not found`,
		};
	}
	return {agent};
}

const BUILTIN_PREFIXES = new Set([
	'todo-',
	'notebook-',
	'filesystem-',
	'terminal-',
	'ace-',
	'websearch-',
	'ide-',
	'codebase-',
	'askuser-',
	'skill-',
	'subagent-',
]);

function toolMatchesAllowlist(toolName: string, allowedTool: string): boolean {
	const normalizedToolName = toolName.replace(/_/g, '-');
	const normalizedAllowedTool = allowedTool.replace(/_/g, '-');
	const isQualifiedAllowed =
		normalizedAllowedTool.includes('-') ||
		Array.from(BUILTIN_PREFIXES).some(prefix =>
			normalizedAllowedTool.startsWith(prefix),
		);

	if (
		normalizedToolName === normalizedAllowedTool ||
		normalizedToolName.startsWith(`${normalizedAllowedTool}-`)
	) {
		return true;
	}

	// Backward compatibility: allow unqualified external tool names (missing service prefix)
	const isExternalTool = !Array.from(BUILTIN_PREFIXES).some(prefix =>
		normalizedToolName.startsWith(prefix),
	);
	if (
		!isQualifiedAllowed &&
		isExternalTool &&
		normalizedToolName.endsWith(`-${normalizedAllowedTool}`)
	) {
		return true;
	}

	return false;
}

/**
 * Warn (once per agent) about frontmatter tools that match no registered MCP/builtin tool.
 * Unknown tools are not silently dropped from the allowlist declaration — we only warn.
 */
export function warnUnknownAgentTools(
	agent: any,
	allTools: MCPTool[],
): string[] {
	const declared: string[] = Array.isArray(agent?.tools) ? agent.tools : [];
	if (declared.length === 0) {
		return [];
	}

	const unknown = declared.filter(
		allowedTool =>
			!allTools.some(tool =>
				toolMatchesAllowlist(tool.function.name, allowedTool),
			),
	);

	if (unknown.length > 0) {
		console.warn(
			`[sub-agent] Unknown tools for agent "${
				agent?.id || agent?.name || '?'
			}": ${unknown.join(', ')} (not in MCP/builtin registry)`,
		);
	}
	return unknown;
}

export function filterAllowedTools(
	agent: any,
	allTools: MCPTool[],
	spawnDepth = 0,
): MCPTool[] {
	if (Array.isArray(agent?.tools) && agent.tools.length > 0) {
		warnUnknownAgentTools(agent, allTools);
	}

	return allTools.filter((tool: MCPTool) => {
		const toolName = tool.function.name;
		if (toolName.startsWith('team-') || toolName.startsWith('session-command-'))
			return false;
		if (isAgentDelegationTool(toolName) && !canAgentDelegate(agent, spawnDepth))
			return false;
		return (
			!Array.isArray(agent.tools) ||
			agent.tools.some((allowedTool: string) =>
				toolMatchesAllowlist(toolName, allowedTool),
			)
		);
	});
}
