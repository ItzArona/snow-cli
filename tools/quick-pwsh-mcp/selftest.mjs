#!/usr/bin/env node
// 自检脚本：node selftest.mjs
// 启动 server.mjs，走一遍 MCP 握手，并执行几条测试命令（含中文输出与敏感命令拦截）。

import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = spawn(process.execPath, [path.join(here, 'server.mjs')], {
	stdio: ['pipe', 'pipe', 'inherit'],
	windowsHide: true,
});

const pending = new Map();
let nextId = 1;
createInterface({input: server.stdout}).on('line', line => {
	const msg = JSON.parse(line);
	const resolve = pending.get(msg.id);
	if (resolve) {
		pending.delete(msg.id);
		resolve(msg);
	}
});

function request(method, params) {
	const id = nextId++;
	server.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n');
	return new Promise(resolve => pending.set(id, resolve));
}

function notify(method, params) {
	server.stdin.write(JSON.stringify({jsonrpc: '2.0', method, params}) + '\n');
}

function show(title, res) {
	console.log(`\n===== ${title} =====`);
	if (res.error) console.log('ERROR', res.error);
	else console.log(res.result?.content?.[0]?.text ?? JSON.stringify(res.result, null, 2));
}

const init = await request('initialize', {
	protocolVersion: '2025-06-18',
	capabilities: {},
	clientInfo: {name: 'selftest', version: '0'},
});
show('initialize', init);
notify('notifications/initialized');

const list = await request('tools/list', {});
console.log('\n===== tools/list =====');
console.log(list.result.tools.map(t => t.name).join(', '));

show(
	'环境与中文输出',
	await request('tools/call', {
		name: 'run_pwsh',
		arguments: {
			command: [
				"'pwsh ' + $PSVersionTable.PSVersion.ToString()",
				'git --version',
				'node --version',
				"Write-Output '中文输出测试：雪 ❄ 一步一规划'",
				'git -c core.quotepath=false status --short | Select-Object -First 5',
			].join('\n'),
		},
	}),
);

show(
	'退出码透传（应为 3）',
	await request('tools/call', {name: 'run_pwsh', arguments: {command: 'cmd /c exit 3'}}),
);

show(
	'敏感命令拦截（应被拦截，不会执行）',
	await request('tools/call', {name: 'run_pwsh', arguments: {command: 'git reset --hard HEAD'}}),
);

show(
	'工作目录越界（应被拒绝）',
	await request('tools/call', {name: 'run_pwsh', arguments: {command: 'Get-Location', cwd: 'C:\\Windows'}}),
);

server.stdin.end();
