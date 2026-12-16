import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { requestRemoteHttps } from "#remote-media-node-transport";

import type { MediaContentType } from "../types";
import {
	assertDetectedMediaType,
	assertMediaKind,
	detectMediaType,
	MediaValidationError,
	type MediaKind,
} from "./media-signatures";
import { currentRemoteMediaTransport, type RemoteMediaReader } from "./remote-media-runtime";
import type { RemoteUrlPolicyOptions, ValidatedRemoteUrl } from "./remote-url-policy";
import { assertAllowedRemoteUrl, RemoteMediaPolicyError } from "./remote-url-policy";

export interface MultipartStreamTarget {
	maxBytes: number;
	partSize: number;
	uploadPart(input: { partNumber: number; body: Buffer; signal?: AbortSignal }): Promise<string>;
	complete(parts: Array<{ partNumber: number; etag: string }>): Promise<void>;
	abort(): Promise<void>;
	validateHeader?(header: Buffer): void;
	/** Incremental validation of every source byte before it can be uploaded. */
	inspectChunk?(chunk: Buffer): void;
}

export interface MultipartStreamResult {
	bytes: number;
	sha256: string;
	header: Buffer;
}

export async function copyRemoteStreamToMultipart(
	source: Readable,
	target: MultipartStreamTarget,
): Promise<MultipartStreamResult> {
	if (!Number.isSafeInteger(target.maxBytes) || target.maxBytes <= 0)
		throw new Error("Byte limit is invalid");
	if (!Number.isSafeInteger(target.partSize) || target.partSize <= 0)
		throw new Error("Part size is invalid");
	const hash = createHash("sha256");
	const parts: Array<{ partNumber: number; etag: string }> = [];
	const header = Buffer.allocUnsafe(64);
	let headerBytes = 0;
	let isHeaderValidated = false;
	// One uploading part and one assembly buffer. The source transport owns its
	// high-water mark/current chunk; never retain a list of previously read chunks.
	const partCapacity = Math.min(target.partSize, target.maxBytes);
	let pending = Buffer.allocUnsafe(partCapacity);
	let pendingBytes = 0;
	let bytes = 0;
	let inFlight: Promise<void> | undefined;
	let uploadFailed = false;
	let uploadError: unknown;
	const uploadController = new AbortController();
	const waitForUpload = async () => {
		await inFlight;
		if (uploadFailed) throw uploadError;
	};
	const upload = async (body: Buffer) => {
		await waitForUpload();
		const partNumber = parts.length + 1;
		// Install the rejection handler before pulling more bytes. In particular,
		// a failed upload must wake an iterator stalled on the supplier response.
		inFlight = Promise.resolve()
			.then(() => target.uploadPart({ partNumber, body, signal: uploadController.signal }))
			.then(
				(etag) => {
					parts.push({ partNumber, etag });
				},
				(error: unknown) => {
					uploadFailed = true;
					uploadError = error;
					source.destroy();
				},
			);
	};
	try {
		for await (const value of source) {
			if (uploadFailed) throw uploadError;
			const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
			bytes += chunk.byteLength;
			if (bytes > target.maxBytes) {
				throw new MediaValidationError(
					"OUTPUT_MEDIA_SIZE_EXCEEDED",
					"Remote media byte limit exceeded",
				);
			}
			hash.update(chunk);
			target.inspectChunk?.(chunk);
			if (headerBytes < 64) {
				headerBytes += chunk.copy(header, headerBytes, 0, 64 - headerBytes);
			}
			if (!isHeaderValidated && headerBytes >= Math.min(target.partSize, 16)) {
				target.validateHeader?.(header.subarray(0, headerBytes));
				isHeaderValidated = true;
			}
			for (let offset = 0; offset < chunk.byteLength;) {
				const length = Math.min(chunk.byteLength - offset, partCapacity - pendingBytes);
				chunk.copy(pending, pendingBytes, offset, offset + length);
				pendingBytes += length;
				offset += length;
				if (pendingBytes === target.partSize) {
					await upload(pending);
					pending = Buffer.allocUnsafe(partCapacity);
					pendingBytes = 0;
				}
			}
		}
		if (bytes === 0) {
			throw new MediaValidationError(
				"OUTPUT_MEDIA_SIZE_EXCEEDED",
				"Remote media response was empty",
			);
		}
		if (!isHeaderValidated) target.validateHeader?.(header.subarray(0, headerBytes));
		if (pendingBytes > 0) {
			await upload(pending.subarray(0, pendingBytes));
		}
		await waitForUpload();
		await target.complete(parts);
		return { bytes, sha256: hash.digest("hex"), header: header.subarray(0, headerBytes) };
	} catch (error) {
		const failure = uploadFailed ? uploadError : error;
		uploadController.abort();
		source.destroy();
		// A part must not finish after the upload has been aborted and leave new
		// remote state behind. Adapters which support cancellation stop promptly;
		// older adapters are still drained before multipart cleanup.
		await inFlight;
		try {
			await target.abort();
		} catch {
			/* preserve the transfer failure */
		}
		throw failure;
	} finally {
		source.destroy();
	}
}

export async function copyRemoteRequestToMultipart(
	openStream: () => Promise<Readable>,
	target: MultipartStreamTarget,
): Promise<MultipartStreamResult> {
	let source: Readable;
	try {
		source = await openStream();
	} catch (error) {
		try {
			await target.abort();
		} catch {
			// Preserve the remote request or transfer failure.
		}
		throw error;
	}
	return copyRemoteStreamToMultipart(source, target);
}

export interface RemoteStreamResponse<Body = Readable> {
	status: number;
	headers: Record<string, string | undefined>;
	stream: Body;
}

export interface OpenedRemoteMedia extends RemoteStreamResponse {
	url: URL;
	contentType: MediaContentType;
}

export interface RemoteMediaRequestOptions extends RemoteUrlPolicyOptions {
	maxRedirects: number;
	connectTimeoutMs?: number;
	firstByteTimeoutMs?: number;
	totalTimeoutMs?: number;
	request?: (input: ValidatedRemoteUrl) => Promise<RemoteStreamResponse>;
}

/**
 * Reads only the initial bounded prefix of a provider object. This gives the
 * finalizer a detected media type for the immutable object key before it
 * claims a transfer lease. Kept for callers that only need a probe; transfer
 * callers use openInspectedRemoteMedia to retain the same authorized download.
 */
export async function inspectRemoteMedia(
	initialUrl: string,
	options: RemoteMediaRequestOptions & { expectedKind: MediaKind },
): Promise<{ contentType: MediaContentType }> {
	const response = await openInspectedRemoteReader(initialUrl, options);
	response.stream.cancel();
	return { contentType: response.contentType };
}

type Inspection = RemoteMediaRequestOptions & { expectedKind: MediaKind; maximumBytes?: number };

/** Missing lengths can be streamed. Zero and malformed lengths are invalid for images. */
export function remoteMediaLength(value: string | undefined) {
	if (value === undefined) return;
	const length = Number(value);
	return Number.isSafeInteger(length) && /^\d+$/.test(value) ? length : 0;
}

/**
 * Detect a bounded prefix without reopening the supplier URL. Every byte read
 * for detection is replayed, and the caller owns destroying the returned stream.
 * The original transport retains its DNS, redirect and timeout policy.
 */
export async function openInspectedRemoteMedia(
	initialUrl: string,
	options: Inspection,
): Promise<OpenedRemoteMedia> {
	const opened = await openInspectedRemoteReader(initialUrl, options);
	return { ...opened, stream: nodeStream(opened.stream) };
}

/** Keep the approved preview on the Worker byte path through the HTTP response.
 * Do not pull the rest of the image while its owner and approval are rechecked. */
export async function openInspectedRemoteBody(initialUrl: string, options: Inspection) {
	const { stream, ...metadata } = await openInspectedRemoteReader(initialUrl, options);
	return { ...metadata, body: remoteMediaBody(stream) };
}

export function remoteMediaBody(stream: RemoteMediaReader) {
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const chunk = await stream.read();
					if (chunk === null) controller.close();
					else controller.enqueue(chunk);
				} catch (error) {
					stream.cancel();
					throw error;
				}
			},
			cancel: () => stream.cancel(),
		},
		{ highWaterMark: 0 },
	);
}

/** Reuse the inspected bytes directly for hashing and transformations. */
export async function openInspectedRemoteReader(initialUrl: string, options: Inspection) {
	if (
		options.maximumBytes !== undefined &&
		(!Number.isSafeInteger(options.maximumBytes) || options.maximumBytes < 1)
	)
		throw new Error("Byte limit is invalid");
	const response = await requestSource(initialUrl, options);
	const reader = remoteMediaReader(response.stream);
	const prefetched: Uint8Array[] = [];
	try {
		// Bounded previews must never advertise a malformed length or forward
		// bytes beyond it. A missing length still uses the actual byte limit.
		const maximum = options.maximumBytes ?? Infinity;
		const declared =
			options.maximumBytes === undefined
				? undefined
				: remoteMediaLength(response.headers["content-length"]);
		if (declared !== undefined && (!declared || declared > maximum))
			throw new MediaValidationError("OUTPUT_MEDIA_SIZE_EXCEEDED", "Invalid remote media length");
		const contentType = await inspectPrefix(reader, prefetched);
		assertMediaKind(contentType, options.expectedKind);
		let remaining = declared ?? maximum;
		return {
			...response,
			contentType,
			declared,
			stream: {
				async read() {
					if (prefetched.length && reader.failure) throw reader.failure;
					const chunk = prefetched.shift() ?? (await reader.read());
					if (chunk) remaining -= chunk.byteLength;
					if (remaining < 0 || (chunk === null && declared !== undefined && remaining !== 0))
						throw new MediaValidationError(
							"OUTPUT_MEDIA_SIZE_EXCEEDED",
							"Remote media does not match its length or byte limit",
						);
					return chunk;
				},
				cancel: () => {
					prefetched.length = 0;
					reader.cancel();
				},
			},
		};
	} catch (error) {
		reader.cancel();
		throw error;
	}
}

export async function requestRemoteMediaStream(
	initialUrl: string,
	options: RemoteMediaRequestOptions,
): Promise<RemoteStreamResponse & { url: URL }> {
	const response = await requestSource(initialUrl, options);
	const { stream } = response;
	return { ...response, stream: "destroy" in stream ? stream : nodeStream(stream) };
}

function discard(stream: Readable | RemoteMediaReader) {
	if ("destroy" in stream) stream.destroy();
	else stream.cancel();
}

async function requestSource(initialUrl: string, options: RemoteMediaRequestOptions) {
	let current: string | URL = initialUrl;
	for (let redirect = 0; redirect <= options.maxRedirects; redirect += 1) {
		const validated = await assertAllowedRemoteUrl(current, options);
		const request = options.request ?? currentRemoteMediaTransport()?.request ?? requestRemoteHttps;
		const response = await request(validated, options);
		if (response.status >= 300 && response.status < 400) {
			discard(response.stream);
			const location = response.headers.location;
			if (!location || redirect === options.maxRedirects) {
				throw new RemoteMediaPolicyError(
					"OUTPUT_REMOTE_REDIRECT_POLICY_REJECTED",
					location ? "Remote redirect limit exceeded" : "Remote redirect omitted Location",
				);
			}
			try {
				current = new URL(location, validated.url);
			} catch {
				throw new RemoteMediaPolicyError(
					"OUTPUT_REMOTE_REDIRECT_POLICY_REJECTED",
					"Remote redirect Location is invalid",
				);
			}
			continue;
		}
		if (response.status < 200 || response.status >= 300) {
			discard(response.stream);
			throw new Error(`Remote media request failed with status ${response.status}`);
		}
		return { ...response, url: validated.url };
	}
	throw new RemoteMediaPolicyError(
		"OUTPUT_REMOTE_REDIRECT_POLICY_REJECTED",
		"Remote redirect limit exceeded",
	);
}

export function remoteMediaReader(source: Readable | RemoteMediaReader): RemoteMediaReader {
	if (!("destroy" in source)) return source;
	const iterator = source[Symbol.asyncIterator]();
	return {
		get failure() {
			return source.errored;
		},
		async read() {
			const { value, done } = await iterator.next();
			if (done) return null;
			if (!(value instanceof Uint8Array))
				throw new Error("Remote media stream did not produce bytes");
			return value;
		},
		cancel() {
			// Interrupt a pending next() before releasing the iterator.
			source.destroy();
			void iterator.return?.().catch(() => undefined);
		},
	};
}

async function inspectPrefix(reader: RemoteMediaReader, prefetched: Uint8Array[]) {
	const header = new Uint8Array(64);
	let size = 0;
	while (size < header.length) {
		const chunk = await reader.read();
		if (chunk === null) break;
		if (!chunk.byteLength) continue;
		prefetched.push(chunk);
		const prefix = chunk.subarray(0, header.length - size);
		header.set(prefix, size);
		size += prefix.length;
		const type = detectMediaType(header.subarray(0, size));
		if (type) return type;
	}
	return assertDetectedMediaType(header.subarray(0, size));
}

function nodeStream(reader: RemoteMediaReader): Readable {
	return new Readable({
		read() {
			void reader.read().then(
				(chunk) => {
					if (!this.destroyed) this.push(chunk);
				},
				(error: Error) => this.destroy(error),
			);
		},
		destroy(error, callback) {
			reader.cancel();
			callback(error);
		},
	});
}
