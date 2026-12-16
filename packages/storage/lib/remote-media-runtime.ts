import { AsyncLocalStorage } from "node:async_hooks";

import type { ResolvedAddress, ValidatedRemoteUrl } from "./remote-url-policy";
import type { RemoteMediaRequestOptions, RemoteStreamResponse } from "./stream-copy";

/** A Worker fetch owns a byte reader already. Only Node consumers need a Readable. */
export interface RemoteMediaReader {
	/** An upstream timeout can expire while a validated prefix is held. */
	readonly failure?: Error | null;
	read(): Promise<Uint8Array | null>;
	cancel(): void;
}

interface PrivateObject {
	httpEtag: string;
	size: number;
	httpMetadata?: { contentType?: string };
	customMetadata?: Record<string, string>;
}

/** Request-scoped reads never expose the R2 binding or its mutation methods. */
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

export interface PrivateImageWriter {
	put(
		key: string,
		body: ReadableStream<Uint8Array> | Uint8Array,
		options: {
			onlyIf: Headers;
			httpMetadata: { contentType: string };
			/** Native R2 rejects a mismatched payload before publishing the object. */
			sha256?: string;
			customMetadata?: { sha256: string };
		},
	): Promise<{ httpEtag: string; size: number } | null>;
}

export interface RemoteMediaTransport {
	privateBucket?: PrivateMediaBucket;
	/** Only upload and archive scopes opt in. An absent writer is read-only. */
	privateImageWriter?: PrivateImageWriter | "s3";
	exactHostsOnly: boolean;
	resolve: (hostname: string) => Promise<ResolvedAddress[]>;
	request: (
		input: ValidatedRemoteUrl,
		options: RemoteMediaRequestOptions,
	) => Promise<RemoteStreamResponse<RemoteMediaReader> | RemoteStreamResponse>;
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

/** Node and explicitly unbound writers use S3. A reader may never fall back to signing a PUT. */
export function currentPrivateImageWriter(): PrivateImageWriter | undefined {
	const scope = context.getStore();
	if (!scope || scope.privateImageWriter === "s3") return undefined;
	if (!scope.privateImageWriter) throw new Error("PRIVATE_IMAGE_WRITE_UNAVAILABLE");
	return scope.privateImageWriter;
}

export function runWithRemoteMediaTransport<T>(
	transport: RemoteMediaTransport,
	operation: () => T,
): T {
	return context.run(transport, operation);
}
