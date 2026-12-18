import {once} from 'node:events';
import {
	createServer,
	type RequestListener,
	type ServerResponse,
} from 'node:http';
import anyTest, {type ExecutionContext, type TestFn} from 'ava';
import {
	Client,
	SSEClientTransport,
	StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {getGlobalDispatcher, MockAgent, setGlobalDispatcher} from 'undici';
import {createMCPHttpOptions} from '../utils/execution/mcpHttpTransport.js';

const test = anyTest as unknown as TestFn;

async function listen(t: ExecutionContext, handler: RequestListener) {
	const server = createServer(handler);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.teardown(async () => {
		const closed = new Promise<void>((resolve, reject) => {
			server.close(error => (error ? reject(error) : resolve()));
		});
		server.closeAllConnections();
		await closed;
	});
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected an HTTP listener address');
	}

	return new URL(`http://127.0.0.1:${address.port}/mcp`);
}

function createClient() {
	return new Client(
		{name: 'snow-http-regression', version: '1.0.0'},
		{
			capabilities: {},
			versionNegotiation: {mode: 'auto', probe: {timeoutMs: 2000}},
		},
	);
}

test('preserves response headers and caller request options', async t => {
	const url = await listen(t, (request, response) => {
		response.writeHead(200, {
			'Content-Type': 'application/json',
			'Mcp-Session-Id': 'regression-session',
		});
		response.end(
			JSON.stringify({
				method: request.method,
				authorization: request.headers.authorization,
				extra: request.headers['x-regression'],
			}),
		);
	});
	const headers = new Headers({Authorization: 'Bearer test-token'});
	const original = {headers};
	const options = createMCPHttpOptions(url, original);
	const requestHeaders = new Headers(options.requestInit.headers);
	requestHeaders.set('X-Regression', 'preserved');
	const response = await options.fetch(url, {
		...options.requestInit,
		method: 'POST',
		headers: requestHeaders,
		body: '{}',
	});

	t.is(response.status, 200);
	t.is(response.headers.get('content-type'), 'application/json');
	t.is(response.headers.get('mcp-session-id'), 'regression-session');
	t.deepEqual(await response.json(), {
		method: 'POST',
		authorization: 'Bearer test-token',
		extra: 'preserved',
	});
	t.false('dispatcher' in original);
	t.false(headers.has('X-Regression'));
});

test('preserves authentication errors and challenge headers', async t => {
	const url = await listen(t, (_request, response) => {
		response.writeHead(401, {'WWW-Authenticate': 'Bearer realm="mcp"'});
		response.end('authorization required');
	});
	const options = createMCPHttpOptions(url);
	const response = await options.fetch(url, options.requestInit);

	t.is(response.status, 401);
	t.false(response.ok);
	t.is(response.headers.get('www-authenticate'), 'Bearer realm="mcp"');
	t.is(await response.text(), 'authorization required');
});

test('accepts bodyless notification responses without a content type', async t => {
	const url = await listen(t, (_request, response) => {
		response.writeHead(202);
		response.end();
	});
	const options = createMCPHttpOptions(url);
	const response = await options.fetch(url, {
		...options.requestInit,
		method: 'POST',
		body: '{"jsonrpc":"2.0","method":"notifications/initialized"}',
	});

	t.is(response.status, 202);
	t.is(response.headers.get('content-type'), null);
	t.is(await response.text(), '');
});

test('forwards request cancellation', async t => {
	const url = await listen(t, (_request, response) => response.end());
	const options = createMCPHttpOptions(url);
	const controller = new AbortController();
	controller.abort(new Error('mcp-request-aborted'));

	await t.throwsAsync(
		options.fetch(url, {...options.requestInit, signal: controller.signal}),
		{message: 'mcp-request-aborted'},
	);
});

test.serial(
	'local SSE-style GET bypasses the global dispatcher without requestInit',
	async t => {
		const url = await listen(t, (_request, response) => {
			response.writeHead(200, {'Content-Type': 'text/event-stream'});
			response.end('event: message\ndata: {}\n\n');
		});
		const originalDispatcher = getGlobalDispatcher();
		const blocked = new MockAgent();
		blocked.disableNetConnect();
		setGlobalDispatcher(blocked);
		try {
			const options = createMCPHttpOptions(url);
			const response = await options.fetch(url, {
				headers: {Accept: 'text/event-stream'},
			});
			t.is(response.headers.get('content-type'), 'text/event-stream');
			t.is(await response.text(), 'event: message\ndata: {}\n\n');
		} finally {
			setGlobalDispatcher(originalDispatcher);
			await blocked.close();
		}
	},
);

for (const streaming of [false, true]) {
	test(`auto negotiation and repeated tools/list over ${
		streaming ? 'SSE' : 'JSON'
	} responses`, async t => {
		const methods: string[] = [];
		const url = await listen(t, (request, response) => {
			if (request.method === 'GET') {
				response.writeHead(405);
				response.end();
				return;
			}

			let body = '';
			request.setEncoding('utf8');
			request.on('data', (chunk: string) => {
				body += chunk;
			});
			request.on('end', () => {
				const message = JSON.parse(body) as {
					id?: number | string;
					method: string;
				};
				methods.push(message.method);
				if (message.id === undefined) {
					response.writeHead(202);
					response.end();
					return;
				}

				const result =
					message.method === 'initialize'
						? {
								protocolVersion: '2025-03-26',
								capabilities: {tools: {}},
								serverInfo: {name: 'legacy-http-fixture', version: '1.0.0'},
						  }
						: {tools: [{name: 'fixture_tool', inputSchema: {type: 'object'}}]};
				const reply = JSON.stringify({
					jsonrpc: '2.0',
					id: message.id,
					...(message.method === 'server/discover'
						? {error: {code: -32601, message: 'Method not found'}}
						: {result}),
				});
				response.writeHead(200, {
					'Content-Type': streaming ? 'text/event-stream' : 'application/json',
				});
				response.end(streaming ? `event: message\ndata: ${reply}\n\n` : reply);
			});
		});
		const client = createClient();
		const transport = new StreamableHTTPClientTransport(
			url,
			createMCPHttpOptions(url),
		);
		try {
			await client.connect(transport);
			for (let count = 0; count < 2; count++) {
				const result = await client.listTools({}, {timeout: 2000});
				t.is(result.tools[0]?.name, 'fixture_tool');
			}

			t.is(client.getServerVersion()?.name, 'legacy-http-fixture');
			t.deepEqual(methods, [
				'server/discover',
				'initialize',
				'notifications/initialized',
				'tools/list',
				'tools/list',
			]);
		} finally {
			await client.close();
		}
	});
}

test.serial(
	'legacy SSE uses the same fetch and local proxy bypass for GET and POST',
	async t => {
		let eventStream: ServerResponse | undefined;
		const url = await listen(t, (request, response) => {
			if (request.method === 'GET') {
				eventStream = response;
				response.writeHead(200, {'Content-Type': 'text/event-stream'});
				response.write('event: endpoint\ndata: /messages\n\n');
				return;
			}

			let body = '';
			request.setEncoding('utf8');
			request.on('data', (chunk: string) => {
				body += chunk;
			});
			request.on('end', () => {
				const message = JSON.parse(body) as {
					id?: number | string;
					method: string;
				};
				response.writeHead(202);
				response.end();
				if (message.id !== undefined) {
					const reply = {
						jsonrpc: '2.0',
						id: message.id,
						...(message.method === 'server/discover'
							? {error: {code: -32601, message: 'Method not found'}}
							: {
									result:
										message.method === 'initialize'
											? {
													protocolVersion: '2025-03-26',
													capabilities: {tools: {}},
													serverInfo: {
														name: 'legacy-sse-fixture',
														version: '1.0.0',
													},
											  }
											: {tools: []},
							  }),
					};
					eventStream?.write(
						`event: message\ndata: ${JSON.stringify(reply)}\n\n`,
					);
				}
			});
		});
		const originalDispatcher = getGlobalDispatcher();
		const blocked = new MockAgent();
		blocked.disableNetConnect();
		setGlobalDispatcher(blocked);
		const client = createClient();
		try {
			await client.connect(
				new SSEClientTransport(url, createMCPHttpOptions(url)),
			);
			t.is(client.getServerVersion()?.name, 'legacy-sse-fixture');
			t.deepEqual((await client.listTools({}, {timeout: 2000})).tools, []);
		} finally {
			await client.close();
			setGlobalDispatcher(originalDispatcher);
			await blocked.close();
		}
	},
);
