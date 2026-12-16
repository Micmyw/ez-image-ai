import { createHash } from "node:crypto";
import type { Readable } from "node:stream";

import type { MediaContentType } from "../types";
import { MEDIA_STREAM_CHUNK_BYTES, mediaByteReader } from "./media-byte-reader";
import { assertDetectedMediaType, IMAGE_MAX_BYTES, MediaValidationError } from "./media-signatures";
import type { PrivateImageWriter } from "./remote-media-runtime";

// Capture native fetch before application wrappers; the target is a server-only
// signed storage URL, never a provider-controlled destination.
const storageFetch = globalThis.fetch.bind(globalThis);
export const MAX_STREAMING_GENERATION_IMAGE_BYTES = IMAGE_MAX_BYTES;

export function canStreamImmutableGenerationImage(input: {
	contentType: string;
	contentLength: string | number | undefined;
}): boolean {
	if (!["image/jpeg", "image/png", "image/webp"].includes(input.contentType)) return false;
	if (typeof input.contentLength === "string" && !/^\d+$/.test(input.contentLength)) return false;
	const bytes = Number(input.contentLength);
	return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= MAX_STREAMING_GENERATION_IMAGE_BYTES;
}

/** Conflict and incomplete writes require a fresh inspection of the private object. */
export async function putConditionalPrivateImage(
	bucket: PrivateImageWriter,
	key: string,
	body: ReadableStream<Uint8Array> | Uint8Array,
	contentType: string,
	length: number,
	sha256?: string,
) {
	const result = await bucket.put(key, body, {
		onlyIf: new Headers({ "If-None-Match": "*" }),
		httpMetadata: { contentType },
		...(sha256 ? { sha256, customMetadata: { sha256 } } : {}),
	});
	if (!result)
		throw Object.assign(new Error("Private object already exists"), {
			$metadata: { httpStatusCode: 412 },
		});
	if (result.size !== length || !result.httpEtag)
		throw new Error("PRIVATE_IMAGE_WRITE_UNCONFIRMED");
	return { etag: result.httpEtag, versionId: null };
}

/** A single conditional write with no complete-image buffer. Keep the final byte
 * until EOF and validation, so a truncated/oversized stream cannot commit a
 * valid-length prefix which a later recovery would mistake for the full object.
 */
export async function writeValidatedPrivateImageStream(
	input: ({ url: string } | { bucket: PrivateImageWriter; key: string }) & {
		source: Readable | ReadableStream<Uint8Array>;
		expectedSha256?: string;
		contentLength: number;
		contentType: MediaContentType;
		timeoutMs: number;
	},
): Promise<{ bytes: number; sha256: string; etag: string | null; versionId: string | null }> {
	const length = input.contentLength;
	if (!canStreamImmutableGenerationImage(input))
		throw new MediaValidationError(
			"OUTPUT_MEDIA_SIZE_EXCEEDED",
			"Streaming image length is invalid",
		);
	const fixed = (
		globalThis as typeof globalThis & {
			FixedLengthStream?: new (length: number) => {
				readable: ReadableStream<Uint8Array>;
				writable: WritableStream<Uint8Array>;
			};
		}
	).FixedLengthStream;
	const body = fixed ? new fixed(length) : new TransformStream<Uint8Array, Uint8Array>();
	const writer = body.writable.getWriter();
	const controller = new AbortController();
	const reader = "getReader" in input.source ? mediaByteReader(input.source) : undefined;
	const cancelSource = () => {
		if ("destroy" in input.source) input.source.destroy();
		else void reader!.cancel().catch(() => undefined);
	};
	let firstFailure: unknown;
	let failed = false;
	const stop = (error: unknown) => {
		if (!failed) {
			failed = true;
			firstFailure = error;
		}
		controller.abort(error);
		cancelSource();
		void body.readable.cancel(error).catch(() => undefined);
		void writer.abort(error).catch(() => undefined);
	};
	const timer = setTimeout(() => stop(new Error("Private object stream timeout")), input.timeoutMs);
	const hash = createHash("sha256");
	const header = new Uint8Array(64);
	let headerBytes = 0;
	let bytes = 0;
	let tail: Uint8Array | undefined;
	let validated = false;
	const pump = async () => {
		try {
			const iterator = "destroy" in input.source ? input.source[Symbol.asyncIterator]() : undefined;
			for (;;) {
				const { value, done } = reader ? await reader.read() : await iterator!.next();
				if (done) break;
				const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
				if (!chunk.length) continue;
				bytes += chunk.byteLength;
				if (bytes > length)
					throw new MediaValidationError(
						"OUTPUT_MEDIA_SIZE_EXCEEDED",
						"Remote media exceeds its declared length",
					);
				hash.update(chunk);
				if (!validated) {
					const prefix = chunk.subarray(0, header.length - headerBytes);
					header.set(prefix, headerBytes);
					headerBytes += prefix.length;
					if (headerBytes >= 16) {
						assertDetectedMediaType(header.subarray(0, headerBytes), input.contentType);
						validated = true;
					}
				}
				// Forward normal Worker reads in one write. Only split a larger
				// producer chunk or hold back the final byte until verified EOF.
				if (bytes < length && chunk.length <= MEDIA_STREAM_CHUNK_BYTES) {
					await writer.write(chunk);
					continue;
				}
				const end = bytes === length ? chunk.length - 1 : chunk.length;
				if (bytes === length) tail = Uint8Array.of(chunk[end]!);
				for (let offset = 0; offset < end; offset += MEDIA_STREAM_CHUNK_BYTES)
					await writer.write(
						chunk.subarray(offset, Math.min(offset + MEDIA_STREAM_CHUNK_BYTES, end)),
					);
			}
			if (bytes !== length || !tail)
				throw new MediaValidationError(
					"OUTPUT_MEDIA_SIZE_EXCEEDED",
					"Remote media does not match its declared length",
				);
			if (!validated) assertDetectedMediaType(header.subarray(0, headerBytes), input.contentType);
			const sha256 = hash.digest("hex");
			if (input.expectedSha256 && sha256 !== input.expectedSha256)
				throw new MediaValidationError("OUTPUT_MEDIA_TYPE_MISMATCH", "UPLOAD_CHECKSUM_MISMATCH");
			await writer.write(tail);
			await writer.close();
			return { bytes, sha256 };
		} catch (error) {
			stop(error);
			throw error;
		}
	};
	try {
		const upload = (async () => {
			if ("bucket" in input)
				return putConditionalPrivateImage(
					input.bucket,
					input.key,
					body.readable,
					input.contentType,
					length,
				);
			const response = await storageFetch(input.url, {
				method: "PUT",
				redirect: "manual",
				headers: {
					"Content-Type": input.contentType,
					"Content-Length": String(length),
					"If-None-Match": "*",
				},
				body: body.readable,
				signal: controller.signal,
				duplex: "half",
			} as RequestInit & { duplex: "half" });
			await response.body?.cancel();
			if (!response.ok)
				throw Object.assign(new Error("Private object conditional write failed"), {
					$metadata: { httpStatusCode: response.status },
				});
			return {
				etag: response.headers.get("etag"),
				versionId: response.headers.get("x-amz-version-id"),
			};
		})().catch((error: unknown) => {
			stop(error);
			throw error;
		});
		const transfer = pump();
		const [uploaded, transferred] = await Promise.allSettled([upload, transfer]);
		// A conditional conflict remains distinguishable even though cancelling its
		// source also rejects the pump. All other source validation failures survive.
		if (uploaded.status === "rejected" && isConditionalConflict(uploaded.reason))
			throw uploaded.reason;
		if (failed) throw firstFailure;
		if (transferred.status === "rejected") throw transferred.reason;
		if (uploaded.status === "rejected") throw uploaded.reason;
		return { ...transferred.value, ...uploaded.value };
	} finally {
		clearTimeout(timer);
		cancelSource();
		reader?.releaseLock();
		writer.releaseLock();
	}
}

function isConditionalConflict(error: unknown): boolean {
	const status = (error as { $metadata?: { httpStatusCode?: unknown } } | undefined)?.$metadata
		?.httpStatusCode;
	return status === 409 || status === 412;
}
