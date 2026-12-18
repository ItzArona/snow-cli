import type {FetchLike} from '@modelcontextprotocol/client';
import {fetch as undiciFetch, type Dispatcher} from 'undici';
import {addProxyToFetchOptions} from '../core/proxyUtils.js';

// Keep fetch and its dispatcher on the same Undici version. Mixing Node's
// bundled fetch with an older Agent can silently discard all response headers.
const mcpFetch = undiciFetch as unknown as FetchLike;

export function createMCPHttpOptions(
	url: URL,
	requestInit: RequestInit = {},
): {requestInit: RequestInit; fetch: FetchLike} {
	const options = addProxyToFetchOptions(url.toString(), requestInit);
	const {dispatcher} = options as RequestInit & {dispatcher?: Dispatcher};

	return {
		requestInit: options,
		// Legacy SSE GETs omit requestInit; keep their proxy routing consistent.
		fetch: (input, init) =>
			mcpFetch(input, {dispatcher, ...init} as RequestInit),
	};
}
