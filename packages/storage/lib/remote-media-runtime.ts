import { AsyncLocalStorage } from "node:async_hooks";

import type { ResolvedAddress, ValidatedRemoteUrl } from "./remote-url-policy";
import type { RemoteMediaRequestOptions, RemoteStreamResponse } from "./stream-copy";

interface PrivateObject {
	httpEtag: string;
	size: number;
	httpMetadata?: { contentType?: string };
}

/** Request-owned binding to the private media bucket, never the public asset cache. */
export interface PrivateMediaBucket {
	head(key: string): Promise<PrivateObject | null>;
	get(
		key: string,
		options?: {
			onlyIf?: Headers;
			range?: { offset: number; length: number };
		},
	): Promise<(PrivateObject & { body?: ReadableStream<Uint8Array> }) | null>;
}

export interface RemoteMediaTransport {
	privateBucket?: PrivateMediaBucket;
	exactHostsOnly: boolean;
	resolve: (hostname: string) => Promise<ResolvedAddress[]>;
	request: (
		input: ValidatedRemoteUrl,
		options: RemoteMediaRequestOptions,
	) => Promise<RemoteStreamResponse>;
}

// Next server chunks and the Worker entrypoint must use the same request scope.
const contextKey = Symbol.for("ezpic.remote-media-transport-context");
const contexts = globalThis as typeof globalThis & {
	[contextKey]?: AsyncLocalStorage<RemoteMediaTransport>;
};
const context = (contexts[contextKey] ??= new AsyncLocalStorage<RemoteMediaTransport>());

export function currentRemoteMediaTransport(): RemoteMediaTransport | undefined {
	return context.getStore();
}

export function runWithRemoteMediaTransport<T>(
	transport: RemoteMediaTransport,
	operation: () => T,
): T {
	return context.run(transport, operation);
}
