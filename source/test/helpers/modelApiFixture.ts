import {EventEmitter} from 'node:events';
import {createHash, randomUUID} from 'node:crypto';

import type {ChatMessage} from '../../api/types.js';
import {cleanToolCallPairs} from '../../utils/core/toolCallPairs.js';
import {
	IDLE_TIMEOUT_CATEGORY_ID,
	matchesRetryKeywords,
	resolveRetryRules,
} from '../../utils/config/retryPolicyConfig.js';
import {loadSource} from './loadSource.js';

const logger: Record<string, any> = {
	log() {},
	info() {},
	warn() {},
	error() {},
	debug() {},
};
logger['child'] = () => logger;
export const retryUtils = loadSource<
	typeof import('../../utils/core/retryUtils.js')
>(new URL('../../utils/core/retryUtils.ts', import.meta.url), {
	logger,
	IDLE_TIMEOUT_CATEGORY_ID,
	matchesRetryKeywords,
	resolveRetryRules,
});
const streamGuards = loadSource<
	typeof import('../../utils/core/streamGuards.js')
>(new URL('../../utils/core/streamGuards.ts', import.meta.url), {logger});

export type ApiMethod =
	| 'chat'
	| 'anthropic'
	| 'gemini'
	| 'responses'
	| 'responses-ws';
export interface FixtureReply {
	events?: Array<Record<string, unknown>>;
	body?: string | null;
	status?: number;
	onRead?: () => void;
}
export interface RetryEvent {
	error: Error;
	attempt: number;
	delay: number;
}

export function createApiFixture(
	method: ApiMethod,
	replies: FixtureReply[],
	maxRetries = 2,
) {
	let attempts = 0;
	const requests: Array<Record<string, unknown>> = [];
	const retryEvents: RetryEvent[] = [];
	const savedUsage: unknown[] = [];
	const telemetryErrors: unknown[] = [];
	const sockets: EventEmitter[] = [];
	const config = {
		baseUrl: 'http://fixture.local/v1',
		apiKey: 'fixture-key',
		advancedModel: 'fixture-model',
		requestMethod: method === 'responses-ws' ? 'responses' : method,
		maxRetries,
		retryDelayMs: 0,
		responsesWebSocket: method === 'responses-ws',
	};
	const nextReply = () => {
		const reply = replies[Math.min(attempts++, replies.length - 1)];
		if (!reply) throw new Error('Missing fixture reply');
		return reply;
	};

	class FixtureSocket extends EventEmitter {
		static OPEN = 1;
		static CONNECTING = 0;
		readyState = FixtureSocket.CONNECTING;

		constructor(..._args: unknown[]) {
			super();
			sockets.push(this);
			queueMicrotask(() => {
				this.readyState = FixtureSocket.OPEN;
				this.emit('open');
			});
		}

		send(payload: string) {
			requests.push(JSON.parse(payload) as Record<string, unknown>);
			const reply = nextReply();
			queueMicrotask(() => {
				reply.onRead?.();
				const events =
					reply.status && reply.status >= 400
						? [
								{
									type: 'error',
									error: {message: `${reply.status} fixture error`},
								},
						  ]
						: reply.events || [];
				for (const event of events) {
					this.emit('message', Buffer.from(JSON.stringify(event)));
				}
			});
		}

		close() {
			this.readyState = 3;
		}

		terminate() {
			this.close();
		}
	}

	const {streamResponsesWebSocket} = loadSource<
		typeof import('../../api/responsesWebSocket.js')
	>(new URL('../../api/responsesWebSocket.ts', import.meta.url), {
		...streamGuards,
		WebSocket: FixtureSocket,
		URL,
		shouldBypassProxy: () => true,
	});

	const api = loadSource<
		Record<string, (...args: any[]) => AsyncGenerator<any>>
	>(
		new URL(
			`../../api/${method === 'responses-ws' ? 'responses' : method}.ts`,
			import.meta.url,
		),
		{
			...retryUtils,
			...streamGuards,
			cleanToolCallPairs,
			streamResponsesWebSocket,
			logger,
			mockImport: async (specifier: string) => {
				if (specifier === '../utils/core/logger.js') return {logger};
				throw new Error(`Unexpected API import: ${specifier}`);
			},
			getSnowConfig: () => config,
			getCustomSystemPromptForConfig: () => undefined,
			getCustomHeadersForConfig: () => ({}),
			getSystemPromptForMode: () => 'Fixture system prompt',
			resolveCustomHeaderPlaceholders: async (headers: unknown) => headers,
			resolveApiEndpoint: (url: string) => url,
			resolveAntigravityEndpoint: (url: string) => url,
			wrapAntigravityPayload: (payload: unknown) => payload,
			applyOAuthProviderHeaders: () => {},
			refreshOAuthTokenIfNeeded: async () => {},
			addProxyToFetchOptions: (_url: string, options: unknown) => options,
			getVersionHeader: () => 'fixture',
			createHash,
			randomUUID,
			isDevMode: () => false,
			getDevUserId: () => 'fixture',
			startChatSpan: () => ({span: {}, startTime: 0, metricAttributes: {}}),
			endChatSpan: (...args: unknown[]) => telemetryErrors.push(args[3]),
			recordChatContent() {},
			recordChatUsage() {},
			saveUsageToFile: (_model: string, usage: unknown) =>
				savedUsage.push(usage),
			fetch: async (_url: string, options: {body: string}) => {
				requests.push(JSON.parse(options.body) as Record<string, unknown>);
				const reply = nextReply();
				if (reply.body === null)
					return new Response(null, {status: reply.status ?? 200});
				const body =
					reply.body ??
					(reply.events || [])
						.map(event => `data: ${JSON.stringify(event)}\n\n`)
						.join('');
				const bytes = new TextEncoder().encode(body);
				let offset = 0;
				let started = false;
				const stream = new ReadableStream<Uint8Array>({
					pull(controller) {
						if (!started) {
							started = true;
							reply.onRead?.();
						}
						if (offset >= bytes.length) {
							controller.close();
							return;
						}
						controller.enqueue(bytes.slice(offset, offset + 17));
						offset += 17;
					},
				});
				return new Response(stream, {status: reply.status ?? 200});
			},
		},
	);
	const exportName = {
		chat: 'createStreamingChatCompletion',
		anthropic: 'createStreamingAnthropicCompletion',
		gemini: 'createStreamingGeminiCompletion',
		responses: 'createStreamingResponse',
		'responses-ws': 'createStreamingResponse',
	}[method];
	const stream = (abortSignal?: AbortSignal) =>
		api[exportName]!(
			{
				model: 'fixture-model',
				messages: [{role: 'user', content: 'Fixture request'}] as ChatMessage[],
				includeBuiltinSystemPrompt: false,
			},
			abortSignal,
			(error: Error, attempt: number, delay: number) =>
				retryEvents.push({error, attempt, delay}),
		);
	return {
		api,
		config,
		stream,
		requests,
		retryEvents,
		savedUsage,
		telemetryErrors,
		sockets,
		get attempts() {
			return attempts;
		},
	};
}
