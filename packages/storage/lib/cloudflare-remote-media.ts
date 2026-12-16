import { mediaByteReader } from "./media-byte-reader";
import {
	runWithRemoteMediaTransport,
	type PrivateImageWriter,
	type PrivateMediaBucket,
	type RemoteMediaReader,
	type RemoteMediaTransport,
} from "./remote-media-runtime";
import type { ResolvedAddress, ValidatedRemoteUrl } from "./remote-url-policy";
import type { RemoteMediaRequestOptions, RemoteStreamResponse } from "./stream-copy";

// Capture the native public-Internet capability before framework fetch wrappers.
// Never replace this with a VPC or service-binding fetch implementation. Deploy
// with global_fetch_strictly_public: the platform rejects private destinations
// at connection time even if DNS changes after the application preflight.
const publicInternetFetch = globalThis.fetch.bind(globalThis);

const transport: RemoteMediaTransport = {
	exactHostsOnly: true,
	resolve: resolveCloudflareRemoteHostname,
	request: requestCloudflareRemoteHttps,
};

export function runWithCloudflareRemoteMedia<T>(
	operation: () => T,
	bucket?: unknown,
	access: "read" | "image-write" = "read",
): T {
	const navigator = (globalThis as { navigator?: { userAgent?: string } }).navigator;
	if (navigator?.userAgent !== "Cloudflare-Workers") {
		throw new Error("Public Internet media transport requires the Cloudflare Workers runtime");
	}
	const binding = bucket as (PrivateMediaBucket & Partial<PrivateImageWriter>) | undefined;
	if (typeof binding?.get !== "function" || typeof binding.head !== "function") {
		return runWithRemoteMediaTransport(
			binding == null && access === "image-write"
				? { ...transport, privateImageWriter: "s3" }
				: transport,
			operation,
		);
	}
	const scoped: RemoteMediaTransport = {
		...transport,
		privateBucket: { head: binding.head.bind(binding), get: binding.get.bind(binding) },
	};
	if (access === "image-write" && typeof binding.put === "function")
		scoped.privateImageWriter = { put: binding.put.bind(binding) };
	return runWithRemoteMediaTransport(scoped, operation);
}

async function resolveCloudflareRemoteHostname(hostname: string): Promise<ResolvedAddress[]> {
	const results = await Promise.all([
		resolveFamily(hostname, "A", 1, 4),
		resolveFamily(hostname, "AAAA", 28, 6),
	]);
	return results.flat();
}

async function resolveFamily(
	hostname: string,
	type: "A" | "AAAA",
	recordType: 1 | 28,
	family: 4 | 6,
): Promise<ResolvedAddress[]> {
	const url = new URL("https://cloudflare-dns.com/dns-query");
	url.searchParams.set("name", hostname);
	url.searchParams.set("type", type);
	const response = await publicInternetFetch(url.toString(), {
		headers: { Accept: "application/dns-json" },
		redirect: "manual",
		signal: AbortSignal.timeout(5_000),
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error("Remote media DNS resolver request failed");
	}
	const data: unknown = await response.json();
	if (!isRecord(data) || data.Status !== 0) throw new Error("Remote media DNS lookup failed");
	if (data.Answer === undefined) return [];
	if (!Array.isArray(data.Answer)) throw new Error("Remote media DNS answer is malformed");
	const addresses: ResolvedAddress[] = [];
	for (const record of data.Answer) {
		if (!isRecord(record)) throw new Error("Remote media DNS answer is malformed");
		if (record.type !== recordType) continue;
		if (typeof record.data !== "string") throw new Error("Remote media DNS address is malformed");
		addresses.push({ address: record.data, family });
	}
	return addresses;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function requestCloudflareRemoteHttps(
	validated: ValidatedRemoteUrl,
	options: RemoteMediaRequestOptions,
): Promise<RemoteStreamResponse<RemoteMediaReader>> {
	const controller = new AbortController();
	let reader: ReturnType<typeof mediaByteReader> | undefined;
	let failure: Error | undefined;
	let firstByteTimer: ReturnType<typeof setTimeout> | undefined;
	const fail = (message: string) => {
		failure = new Error(message);
		cancel();
	};
	const totalTimer = setTimeout(
		() => fail("Remote media total timeout"),
		options.totalTimeoutMs ?? 600_000,
	);
	// Fetch does not expose the TCP handshake. Bound the stricter interval from
	// connection start through headers instead, then separately bound first byte.
	const connectionTimer = setTimeout(
		() => fail("Remote media connection timeout"),
		options.connectTimeoutMs ?? 5_000,
	);
	function cancel() {
		if (controller.signal.aborted) return;
		clearTimeout(totalTimer);
		clearTimeout(connectionTimer);
		clearTimeout(firstByteTimer);
		controller.abort(failure);
		void reader?.cancel(failure).catch(() => undefined);
	}
	try {
		const response = await publicInternetFetch(validated.url.toString(), {
			method: "GET",
			redirect: "manual",
			headers: { Accept: "image/*,video/*", "Accept-Encoding": "identity" },
			signal: controller.signal,
		});
		clearTimeout(connectionTimer);
		if (failure) throw failure;
		if (response.body) reader = mediaByteReader(response.body);
		firstByteTimer = setTimeout(
			() => fail("Remote media first-byte timeout"),
			options.firstByteTimeoutMs ?? 10_000,
		);
		return {
			status: response.status,
			headers: Object.fromEntries(response.headers.entries()),
			stream: {
				get failure() {
					return failure;
				},
				async read() {
					try {
						if (failure) throw failure;
						for (;;) {
							const part = await reader?.read();
							// Cancelling a pending BYOB read can look like EOF.
							if (failure) throw failure;
							if (!part || part.done) {
								cancel();
								return null;
							}
							if (!part.value.byteLength) continue;
							if (firstByteTimer !== undefined) {
								clearTimeout(firstByteTimer);
								firstByteTimer = undefined;
							}
							return part.value;
						}
					} catch (error) {
						cancel();
						throw failure ?? error;
					}
				},
				cancel,
			},
		};
	} catch (error) {
		cancel();
		throw error;
	}
}
