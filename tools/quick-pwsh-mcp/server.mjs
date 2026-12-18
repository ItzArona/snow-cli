#!/usr/bin/env node
/**
 * quick-pwsh-mcp
 * 零依赖的本地 PowerShell 执行器（MCP stdio 服务），供 AWS Quick 的 Snow Quick 代理调用。
 *
 * - 固定以 pwsh -NoProfile -NonInteractive 启动，并强制 UTF-8 输入输出，避免中文乱码
 * - 命令通过 -EncodedCommand 传入，不存在引号转义问题
 * - 工作目录限制在 QUICK_PWSH_ROOTS 指定的根目录内
 * - 命中敏感命令规则时默认拦截，需显式 confirmed=true 才执行
 * - 支持超时（结束整个进程树）与输出截断
 *
 * 环境变量：
 *   QUICK_PWSH_EXE         pwsh 可执行文件路径（默认 pwsh，找不到时回退 powershell.exe）
 *   QUICK_PWSH_ROOTS       允许的工作目录根，多个用 ; 分隔（默认 D:\snow-cli）
 *   QUICK_PWSH_TIMEOUT_MS  默认超时毫秒数（默认 120000）
 *   QUICK_PWSH_MAX_OUTPUT  stdout / stderr 各自最多返回的字符数（默认 60000）
 */

import {spawn, spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';

const SERVER_NAME = 'quick-pwsh';
const SERVER_VERSION = '0.1.0';
const IS_WIN = process.platform === 'win32';

const ROOTS = (process.env.QUICK_PWSH_ROOTS || 'D:\\snow-cli')
	.split(';')
	.map(s => s.trim())
	.filter(Boolean)
	.map(p => path.resolve(p));
const DEFAULT_TIMEOUT_MS = toInt(process.env.QUICK_PWSH_TIMEOUT_MS, 120_000);
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT = toInt(process.env.QUICK_PWSH_MAX_OUTPUT, 60_000);
const HARD_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_CMDLINE = 30_000;

const PWSH = resolvePwsh();

// 敏感命令规则：沿用 Snow CLI 内置列表，并补充 PowerShell 写法
const SENSITIVE_RULES = [
	{re: /\brm\s+(-[a-z]*\s+)*-[a-z]*(rf|fr)[a-z]*\b/i, desc: 'rm -rf 递归强制删除'},
	{re: /\bremove-item\b[^\n|;]*\s-r\w*\b/i, desc: 'Remove-Item -Recurse 递归删除'},
	{re: /\b(rm|del|erase|ri|rd|rmdir)\b[^\n|;]*\s-(recurse|r)\b/i, desc: '递归删除（PowerShell 别名）'},
	{re: /\b(rmdir|rd)\s+\/s\b/i, desc: 'rmdir /s 递归删除目录'},
	{re: /\b(del|erase)\s+(\/[a-z]\s+)*\/f\b/i, desc: 'del /f 强制删除'},
	{re: /\bgit\s+reset\s+[^\n|;]*--hard\b/i, desc: 'git reset --hard 丢弃所有改动'},
	{re: /\bgit\s+clean\s+[^\n|;]*-[a-z]*f/i, desc: 'git clean -f 删除未跟踪文件'},
	{re: /\bgit\s+push\b[^\n|;]*(\s--force(-with-lease)?\b|\s-f\b)/i, desc: 'git push --force 强制推送'},
	{re: /\bgit\s+branch\s+[^\n|;]*-D\b/, desc: 'git branch -D 强制删除分支'},
	{re: /\bgit\s+rebase\b/i, desc: 'git rebase 变基'},
	{re: /\bgit\s+checkout\b[^\n|;]*(\s-f\b|\s--force\b|\s--(\s|$)|\s\.(\s|$))/i, desc: 'git checkout 丢弃未提交改动'},
	{re: /\bgit\s+restore\b/i, desc: 'git restore 还原工作区改动'},
	{re: /\bgit\s+stash\s+(drop|clear)\b/i, desc: 'git stash drop/clear 丢弃暂存'},
	{re: /\bsudo\s+rm\b/i, desc: 'sudo rm 管理员删除'},
	{re: /\bchmod\s+-R\b/, desc: 'chmod -R 递归改权限'},
	{re: /\bchown\s+-R\b/, desc: 'chown -R 递归改所有者'},
	{re: /\bicacls\b[^\n|;]*\/(t|reset)\b/i, desc: 'icacls 递归改权限'},
	{re: /\bdrop\s+(database|table|schema)\b/i, desc: 'DROP 删除数据库对象'},
	{re: /\btruncate\s+table\b/i, desc: 'TRUNCATE 清空表'},
	{re: /\b(format-volume|clear-disk|initialize-disk)\b/i, desc: '磁盘格式化/清空'},
	{re: /\bformat\s+[a-z]:/i, desc: 'format 格式化磁盘'},
	{re: /\b(stop-computer|restart-computer|shutdown(\.exe)?\s)/i, desc: '关机/重启'},
];

const TOOL = {
	name: 'run_pwsh',
	description:
		'在用户本机用 PowerShell 7（-NoProfile，UTF-8 输出）执行命令并返回退出码、stdout、stderr。' +
		'可运行 git、npm、node 等外部程序。工作目录必须位于允许的根目录内：' +
		ROOTS.join('；') +
		'。命中敏感命令规则（递归/强制删除、git reset --hard、强制推送、删库清表等）时会被拦截，' +
		'只有在用户已在对话中明确同意后，才能以 confirmed=true 重新调用。' +
		'交互式命令会因 -NonInteractive 失败，请使用非交互参数（如 git commit -m、npm init -y）。',
	inputSchema: {
		type: 'object',
		properties: {
			command: {
				type: 'string',
				description: '要执行的 PowerShell 命令或脚本，可多行。',
			},
			cwd: {
				type: 'string',
				description: `工作目录（Windows 路径）。默认 ${ROOTS[0] || '当前目录'}。`,
			},
			timeout_ms: {
				type: 'integer',
				description: `超时毫秒数，默认 ${DEFAULT_TIMEOUT_MS}，最大 ${MAX_TIMEOUT_MS}。超时会结束整个进程树。`,
			},
			confirmed: {
				type: 'boolean',
				description: '仅当用户已明确同意执行这条敏感命令时设为 true。',
			},
		},
		required: ['command'],
	},
};

const running = new Map(); // requestId -> child

// ---------------- JSON-RPC over stdio（换行分隔） ----------------

const rl = createInterface({input: process.stdin, crlfDelay: Infinity});

rl.on('line', line => {
	const text = line.trim();
	if (!text) return;
	let msg;
	try {
		msg = JSON.parse(text);
	} catch {
		send({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}});
		return;
	}
	const batch = Array.isArray(msg) ? msg : [msg];
	for (const m of batch) {
		handle(m).catch(err => {
			if (m && m.id !== undefined) {
				send({
					jsonrpc: '2.0',
					id: m.id,
					error: {code: -32603, message: String(err?.message || err)},
				});
			}
		});
	}
});

rl.on('close', () => {
	for (const child of running.values()) killTree(child);
	setTimeout(() => process.exit(0), 200);
});

function send(obj) {
	process.stdout.write(JSON.stringify(obj) + '\n');
}

function log(...args) {
	process.stderr.write(`[${SERVER_NAME}] ${args.join(' ')}\n`);
}

async function handle(msg) {
	if (!msg || typeof msg !== 'object') return;
	const {id, method, params} = msg;
	const isNotification = id === undefined || id === null;

	if (isNotification) {
		if (method === 'notifications/cancelled' && params?.requestId !== undefined) {
			const child = running.get(params.requestId);
			if (child) killTree(child);
		}
		return;
	}

	switch (method) {
		case 'initialize':
			return reply(id, {
				protocolVersion: params?.protocolVersion || '2025-06-18',
				capabilities: {tools: {listChanged: false}},
				serverInfo: {name: SERVER_NAME, version: SERVER_VERSION},
				instructions:
					'使用 run_pwsh 在用户本机执行 PowerShell 命令。敏感命令需用户明确同意后以 confirmed=true 调用。',
			});
		case 'ping':
			return reply(id, {});
		case 'tools/list':
			return reply(id, {tools: [TOOL]});
		case 'tools/call': {
			if (params?.name !== TOOL.name) {
				return replyError(id, -32602, `Unknown tool: ${params?.name}`);
			}
			const result = await runPwsh(id, params.arguments || {});
			return reply(id, result);
		}
		case 'resources/list':
			return reply(id, {resources: []});
		case 'prompts/list':
			return reply(id, {prompts: []});
		default:
			return replyError(id, -32601, `Method not found: ${method}`);
	}
}

function reply(id, result) {
	send({jsonrpc: '2.0', id, result});
}

function replyError(id, code, message) {
	send({jsonrpc: '2.0', id, error: {code, message}});
}

// ---------------- 执行 ----------------

function toolText(text, isError = false) {
	return {content: [{type: 'text', text}], isError};
}

async function runPwsh(requestId, args) {
	const command = typeof args.command === 'string' ? args.command : '';
	if (!command.trim()) return toolText('错误：command 不能为空。', true);

	// 工作目录校验
	const cwd = path.resolve(args.cwd || ROOTS[0] || process.cwd());
	if (!isInsideRoots(cwd)) {
		return toolText(
			`已拒绝：工作目录 ${cwd} 不在允许的根目录内（${ROOTS.join('；')}）。` +
				'如需放开，请修改 QUICK_PWSH_ROOTS 后重启该连接器。',
			true,
		);
	}
	if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
		return toolText(`错误：工作目录不存在：${cwd}`, true);
	}

	// 敏感命令拦截
	const hit = SENSITIVE_RULES.find(r => r.re.test(command));
	if (hit && args.confirmed !== true) {
		return toolText(
			`已拦截：命中敏感命令规则「${hit.desc}」。\n` +
				'请先向用户说明这条命令的具体影响并获得明确同意，再以 confirmed=true 重新调用。\n' +
				`命令：${command}`,
			true,
		);
	}

	const timeoutMs = clamp(toInt(args.timeout_ms, DEFAULT_TIMEOUT_MS), 1_000, MAX_TIMEOUT_MS);

	const prelude = [
		"$ErrorActionPreference = 'Continue'",
		"$ProgressPreference = 'SilentlyContinue'",
		'$__utf8 = [System.Text.UTF8Encoding]::new($false)',
		'try { [Console]::InputEncoding = $__utf8 } catch {}',
		'try { [Console]::OutputEncoding = $__utf8 } catch {}',
		'$OutputEncoding = $__utf8',
		"$PSDefaultParameterValues['*:Encoding'] = 'utf8'",
		'try { $null = & chcp.com 65001 2>$null } catch {}',
		"if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
	].join('\n');
	const epilogue = [
		'',
		'$__ok = $?',
		'if ($LASTEXITCODE) { exit $LASTEXITCODE }',
		'if (-not $__ok) { exit 1 }',
		'exit 0',
	].join('\n');
	const script = `${prelude}\n${command}\n${epilogue}`;
	const encoded = Buffer.from(script, 'utf16le').toString('base64');
	if (encoded.length > MAX_CMDLINE) {
		return toolText(
			'错误：命令过长，超出 Windows 命令行长度限制。请把脚本写入 .ps1 文件后用 & .\\script.ps1 执行。',
			true,
		);
	}

	const pwshArgs = [
		'-NoProfile',
		'-NonInteractive',
		'-NoLogo',
		...(IS_WIN ? ['-ExecutionPolicy', 'Bypass'] : []),
		'-OutputFormat',
		'Text',
		'-EncodedCommand',
		encoded,
	];

	const env = {
		...process.env,
		PYTHONUTF8: '1',
		PYTHONIOENCODING: 'utf-8',
		LESSCHARSET: 'utf-8',
		NO_COLOR: '1',
		FORCE_COLOR: '0',
		TERM: 'dumb',
		GIT_PAGER: 'cat',
		PAGER: 'cat',
		GIT_TERMINAL_PROMPT: '0',
		POWERSHELL_TELEMETRY_OPTOUT: '1',
		POWERSHELL_UPDATECHECK: 'Off',
	};

	const started = Date.now();
	log(`exec cwd=${cwd} cmd=${JSON.stringify(command).slice(0, 200)}`);

	return new Promise(resolve => {
		let child;
		try {
			child = spawn(PWSH, pwshArgs, {
				cwd,
				env,
				windowsHide: true,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		} catch (err) {
			resolve(toolText(`错误：无法启动 ${PWSH}：${err.message}`, true));
			return;
		}
		running.set(requestId, child);

		const out = new Capture();
		const errOut = new Capture();
		child.stdout.on('data', b => out.push(b));
		child.stderr.on('data', b => errOut.push(b));

		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killTree(child);
		}, timeoutMs);

		let settled = false;
		const finish = (code, spawnError) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			running.delete(requestId);
			const duration = Date.now() - started;
			const stdout = clean(out.text());
			const stderr = clean(errOut.text());
			const lines = [
				`exit_code: ${code ?? 'null'}`,
				`cwd: ${cwd}`,
				`duration_ms: ${duration}`,
				`timed_out: ${timedOut}`,
				`shell: ${PWSH}`,
			];
			if (spawnError) lines.push(`spawn_error: ${spawnError}`);
			lines.push('--- stdout ---', truncate(stdout, MAX_OUTPUT, out.overflow) || '(空)');
			lines.push('--- stderr ---', truncate(stderr, MAX_OUTPUT, errOut.overflow) || '(空)');
			resolve(toolText(lines.join('\n'), timedOut || spawnError !== undefined || code !== 0));
		};

		child.on('error', err => finish(null, err.message));
		child.on('close', code => finish(code));
	});
}

class Capture {
	constructor() {
		this.chunks = [];
		this.size = 0;
		this.overflow = false;
	}
	push(buf) {
		if (this.size >= HARD_CAPTURE_BYTES) {
			this.overflow = true;
			return;
		}
		this.chunks.push(buf);
		this.size += buf.length;
	}
	text() {
		return Buffer.concat(this.chunks).toString('utf8');
	}
}

function clean(s) {
	// 去掉 BOM、ANSI 转义序列，统一换行
	return s
		.replace(/^\uFEFF/, '')
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b\][^\x07]*\x07/g, '')
		.replace(/\r\n/g, '\n')
		.trimEnd();
}

function truncate(s, max, overflow) {
	if (s.length <= max && !overflow) return s;
	if (s.length <= max) return `${s}\n...[输出过大，已截断]`;
	const head = Math.floor(max * 0.3);
	const tail = max - head;
	return `${s.slice(0, head)}\n...[中间省略 ${s.length - max} 个字符]...\n${s.slice(-tail)}`;
}

function killTree(child) {
	if (!child || child.exitCode !== null) return;
	if (IS_WIN && child.pid) {
		try {
			spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
			return;
		} catch {
			// 回退到普通 kill
		}
	}
	try {
		child.kill('SIGKILL');
	} catch {
		// 忽略
	}
}

function isInsideRoots(p) {
	const norm = s => (IS_WIN ? s.toLowerCase() : s).replace(/[\\/]+$/, '');
	const target = norm(p);
	return ROOTS.some(root => {
		const r = norm(root);
		return target === r || target.startsWith(r + path.sep.toLowerCase()) || target.startsWith(r + '/');
	});
}

function resolvePwsh() {
	if (process.env.QUICK_PWSH_EXE) return process.env.QUICK_PWSH_EXE;
	const probe = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
		windowsHide: true,
		stdio: 'ignore',
		timeout: 15_000,
	});
	if (!probe.error && probe.status === 0) return 'pwsh';
	log('未找到 pwsh，回退到 Windows PowerShell 5.1（powershell.exe）。建议安装 PowerShell 7 或设置 QUICK_PWSH_EXE。');
	return IS_WIN ? 'powershell.exe' : 'pwsh';
}

function toInt(v, fallback) {
	const n = Number.parseInt(v, 10);
	return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
	return Math.min(hi, Math.max(lo, n));
}

log(`ready shell=${PWSH} roots=${ROOTS.join(';')}`);
