import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { logger } from "@repo/logs";
import { imageSize } from "image-size";

import { config, MAX_AVATAR_UPLOAD_BYTES } from "../../config";
import { getImageProcessor } from "../../image-processing/context";
import type { ImageContentType } from "../../image-processing/types";
import {
	GUEST_WATERMARK_VERSION,
	createWatermarkStagedGuestImage,
} from "../../lib/image-watermark";
import { writeImmutableReference } from "../../lib/immutable-reference";
import { mediaByteReader } from "../../lib/media-byte-reader";
import {
	isProviderOriginalKey,
	createProviderOriginalReadUrl,
} from "../../lib/provider-original-access";
import {
	currentPrivateImageWriter,
	currentRemoteMediaTransport,
	type PrivateImageWriter,
} from "../../lib/remote-media-runtime";
import {
	canStreamImmutableGenerationImage,
	putConditionalPrivateImage,
	writeValidatedPrivateImageStream,
} from "../../lib/streaming-private-image";
export { canStreamImmutableGenerationImage } from "../../lib/streaming-private-image";
import {
	assertDetectedMediaType,
	assertMediaKind,
	getMediaByteLimit,
	getMediaKindByteLimit,
	MediaValidationError,
	type MediaKind,
} from "../../lib/media-signatures";
import type { OpenedRemoteMedia, RemoteMediaRequestOptions } from "../../lib/stream-copy";
import {
	copyRemoteRequestToMultipart,
	copyRemoteStreamToMultipart,
	requestRemoteMediaStream,
} from "../../lib/stream-copy";
import type {
	GetSignedUploadUrlHandler,
	GetSignedUrlHander,
	MediaContentType,
	MediaObjectLocation,
	MediaObjectMetadata,
	MultipartUploadInput,
	SignedReadInput,
	SignedUploadInput,
} from "../../types";

// Native R2 reads, writes and provider-original signatures never initialize the S3 SDK.
const s3 = () => import("./client");

function bucketName(bucket: keyof typeof config.bucketNames): string {
	const value = config.bucketNames[bucket];
	if (!value) throw new Error("Invalid bucket");
	return value;
}

function mediaLocation(location: MediaObjectLocation): { Bucket: string; Key: string } {
	if (
		location.bucket !== "media" ||
		(!location.key.startsWith("users/") && !isProviderOriginalKey(location.key))
	) {
		throw new Error("Invalid private media object location");
	}
	return { Bucket: bucketName("media"), Key: location.key };
}

export async function createSignedUpload(input: SignedUploadInput): Promise<string> {
	return (await s3()).signPut(
		{
			...mediaLocation(input),
			ContentType: input.contentType,
			ContentLength: input.contentLength,
		},
		{ expiresIn: input.expiresIn ?? config.media.signedUploadExpiresSeconds },
	);
}

export async function createMultipartUpload(
	input: MultipartUploadInput,
): Promise<{ uploadId: string }> {
	const client = await s3();
	const result = await client.createMultipartUpload({
		...mediaLocation(input),
		ContentType: input.contentType,
		...(input.metadata ? { Metadata: input.metadata } : {}),
	});
	if (!result.UploadId) throw new Error("Storage did not return a multipart upload ID");
	return { uploadId: result.UploadId };
}

export async function signMultipartPart(
	input: MediaObjectLocation & {
		uploadId: string;
		partNumber: number;
		contentLength: number;
		expiresIn?: number;
	},
): Promise<string> {
	assertPartNumber(input.partNumber);
	if (!Number.isSafeInteger(input.contentLength) || input.contentLength <= 0) {
		throw new Error("Invalid multipart part length");
	}
	return (await s3()).signPart(
		{
			...mediaLocation(input),
			UploadId: input.uploadId,
			PartNumber: input.partNumber,
			ContentLength: input.contentLength,
		},
		input.expiresIn ?? config.media.signedUploadExpiresSeconds,
	);
}

export async function uploadMultipartPart(
	input: MediaObjectLocation & {
		uploadId: string;
		partNumber: number;
		body: Buffer;
		signal?: AbortSignal;
	},
): Promise<string> {
	assertPartNumber(input.partNumber);
	const client = await s3();
	const result = await client.uploadPart(
		{
			...mediaLocation(input),
			UploadId: input.uploadId,
			PartNumber: input.partNumber,
			Body: input.body,
			ContentLength: input.body.byteLength,
		},
		input.signal,
	);
	if (!result.ETag) throw new Error("Storage did not return a multipart part ETag");
	return result.ETag;
}

export async function completeMultipartUpload(
	input: MediaObjectLocation & {
		uploadId: string;
		parts: Array<{ partNumber: number; etag: string }>;
		ifNoneMatch?: "*";
	},
): Promise<void> {
	if (input.parts.length === 0) throw new Error("Multipart upload has no parts");
	const client = await s3();
	await client.completeMultipartUpload({
		...mediaLocation(input),
		UploadId: input.uploadId,
		...(input.ifNoneMatch ? { IfNoneMatch: input.ifNoneMatch } : {}),
		MultipartUpload: {
			Parts: input.parts.map(({ partNumber, etag }) => ({ PartNumber: partNumber, ETag: etag })),
		},
	});
}

export async function abortMultipartUpload(
	input: MediaObjectLocation & { uploadId: string },
): Promise<void> {
	const client = await s3();
	await client.abortMultipartUpload({
		...mediaLocation(input),
		UploadId: input.uploadId,
	});
}

/**
 * Lists incomplete multipart uploads for one exact private object key. S3 only
 * offers prefix filtering, so callers must never act on a result without the
 * exact-key check below.
 */
export async function listMultipartUploads(input: MediaObjectLocation): Promise<string[]> {
	const location = mediaLocation(input);
	const client = await s3();
	const uploadIds: string[] = [];
	let keyMarker: string | undefined;
	let uploadIdMarker: string | undefined;
	for (;;) {
		const result = await client.listMultipartUploads({
			...location,
			Prefix: input.key,
			...(keyMarker ? { KeyMarker: keyMarker } : {}),
			...(uploadIdMarker ? { UploadIdMarker: uploadIdMarker } : {}),
		});
		for (const upload of result.Uploads ?? []) {
			if (upload.Key === input.key && upload.UploadId) uploadIds.push(upload.UploadId);
		}
		if (!result.IsTruncated) break;
		if (!result.NextKeyMarker) {
			throw new Error("Storage multipart listing omitted a continuation key");
		}
		keyMarker = result.NextKeyMarker;
		uploadIdMarker = result.NextUploadIdMarker;
	}
	return [...new Set(uploadIds)];
}

/**
 * Clears every known incomplete multipart upload for an exact final key. This
 * is safe for stale crash recovery only after the caller owns the session
 * finalization lease; it must not be used against an active finalizer.
 */
export async function abortIncompleteMultipartUploads(input: MediaObjectLocation): Promise<number> {
	const uploadIds = await listMultipartUploads(input);
	let aborted = 0;
	for (const uploadId of uploadIds) {
		try {
			await abortMultipartUpload({ ...input, uploadId });
			aborted += 1;
		} catch (error) {
			if (!isNoSuchUpload(error)) throw error;
		}
	}
	return aborted;
}

export async function headObject(input: MediaObjectLocation): Promise<MediaObjectMetadata> {
	if (input.bucket === "media" && isProviderOriginalKey(input.key)) {
		const response = await fetch(createProviderOriginalReadUrl(input), {
			method: "HEAD",
			redirect: "manual",
			signal: AbortSignal.timeout(60_000),
		});
		if (!response.ok) throw new Error("ORIGINAL_ACCESS_UNAVAILABLE");
		return {
			contentLength: Number(response.headers.get("content-length")),
			contentType: response.headers.get("content-type"),
			etag: response.headers.get("etag"),
			metadata: {},
		};
	}
	const target = mediaLocation(input);
	const bucket = currentRemoteMediaTransport()?.privateBucket;
	if (bucket) {
		const object = await bucket.head(target.Key);
		if (!object) throw missingPrivateObject();
		return {
			contentLength: object.size,
			contentType: object.httpMetadata?.contentType ?? null,
			etag: object.httpEtag,
			metadata: object.customMetadata ?? {},
		};
	}
	const client = await s3();
	const result = await client.headObject(target);
	return {
		contentLength: result.ContentLength ?? 0,
		contentType: result.ContentType ?? null,
		etag: result.ETag ?? null,
		metadata: result.Metadata ?? {},
	};
}

type MediaRange = { start: number; end: number };

function validateRange({ start, end }: MediaRange) {
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start)
		throw new Error("INVALID_MEDIA_RANGE");
}

// Internal signed reads do not promise HTTP Range support. Stop as soon as
// the requested bytes arrive, even when the rest of the image is still remote.
async function readImageRange(body: ReadableStream<Uint8Array>, { start, end }: MediaRange) {
	const reader = body.getReader();
	const bytes = new Uint8Array(end - start + 1);
	let offset = 0;
	try {
		while (offset <= end) {
			const { value, done } = await reader.read();
			if (done) break;
			const next = offset + value.byteLength;
			if (next > start)
				bytes.set(
					value.subarray(Math.max(start - offset, 0), end - offset + 1),
					Math.max(offset - start, 0),
				);
			offset = next;
		}
		return bytes.subarray(0, Math.max(0, offset - start));
	} finally {
		await reader.cancel().catch(() => {});
	}
}

/** Server-authorized private object read. Never buffers a video or follows a remote URL. */
export async function readPrivateMediaStream(
	input: MediaObjectLocation & { range?: MediaRange; ifMatch?: string },
) {
	if (input.bucket === "media" && isProviderOriginalKey(input.key)) {
		if (input.range) {
			validateRange(input.range);
			if (input.range.end >= getMediaKindByteLimit("image")) throw new Error("INVALID_MEDIA_RANGE");
		}
		const response = await fetch(createProviderOriginalReadUrl(input), {
			redirect: "manual",
			signal: AbortSignal.timeout(60_000),
			headers: input.ifMatch ? { "If-Match": input.ifMatch } : {},
		});
		if (!response.ok || !response.body) {
			await response.body?.cancel().catch(() => {});
			throw new Error("ORIGINAL_ACCESS_UNAVAILABLE");
		}
		if (input.range) {
			const bytes = await readImageRange(response.body, input.range);
			return {
				body: new Blob([bytes]).stream(),
				contentLength: bytes.length,
				contentType: response.headers.get("content-type"),
				etag: response.headers.get("etag"),
			};
		}
		return {
			body: response.body,
			contentLength: Number(response.headers.get("content-length")),
			contentType: response.headers.get("content-type"),
			etag: response.headers.get("etag"),
		};
	}
	return readArchivedMediaStream(input);
}

function missingPrivateObject() {
	return Object.assign(new Error("Private object missing"), {
		name: "NoSuchKey",
		$metadata: { httpStatusCode: 404 },
	});
}

// Use the same private location validation and storage binding for the write,
// conflict inspection and authorized read. No public URL or response buffering.
async function archivedObject(
	input: MediaObjectLocation & { range?: MediaRange; ifMatch?: string },
) {
	const target = mediaLocation(input);
	const bucket = currentRemoteMediaTransport()?.privateBucket;
	if (!bucket)
		return (await s3()).getObject({
			...target,
			...(input.ifMatch ? { IfMatch: input.ifMatch } : {}),
			...(input.range ? { Range: `bytes=${input.range.start}-${input.range.end}` } : {}),
		});
	const range = input.range
		? { offset: input.range.start, length: input.range.end - input.range.start + 1 }
		: undefined;
	const stored = await bucket.get(target.Key, {
		...(input.ifMatch ? { onlyIf: new Headers({ "If-Match": input.ifMatch }) } : {}),
		...(range ? { range } : {}),
	});
	if (!stored) throw missingPrivateObject();
	if (!stored.body || (input.ifMatch && stored.httpEtag !== input.ifMatch)) {
		await stored.body?.cancel().catch(() => {});
		throw Object.assign(new Error("Private object changed"), {
			name: "PreconditionFailed",
			$metadata: { httpStatusCode: 412 },
		});
	}
	return {
		Body: stored.body,
		ContentLength: range ? Math.min(range.length, stored.size - range.offset) : stored.size,
		ContentType: stored.httpMetadata?.contentType,
		ETag: stored.httpEtag,
		VersionId: undefined,
	};
}

function webBody(body: ReadableStream<Uint8Array> | { transformToWebStream(): unknown }) {
	return (
		"transformToWebStream" in body ? body.transformToWebStream() : body
	) as ReadableStream<Uint8Array>;
}

/** Physical private storage read; does not resolve provider originals. */
export async function readArchivedMediaStream(
	input: MediaObjectLocation & { range?: MediaRange; ifMatch?: string },
): Promise<{
	body: ReadableStream<Uint8Array>;
	contentLength: number;
	contentType: string | null;
	etag: string | null;
}> {
	if (input.range) validateRange(input.range);
	const result = await archivedObject(input);
	if (!result.Body || !Number.isSafeInteger(result.ContentLength) || result.ContentLength! <= 0) {
		await closeStorageResponse(result.Body);
		throw new Error("PRIVATE_MEDIA_BODY_MISSING");
	}
	return {
		body: webBody(result.Body),
		contentLength: result.ContentLength!,
		contentType: result.ContentType ?? null,
		etag: result.ETag ?? null,
	};
}

const MAX_PRIVATE_REFERENCE_BYTES = 10_000_000;

function imageByteStream(body: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(body);
			controller.close();
		},
	});
}

/** One bounded read supplies identity, metadata and decoding with the exact same bytes. */
async function readPrivateReferenceImage(
	input: MediaObjectLocation & {
		contentType: ImageContentType;
		contentLength?: number;
		ifMatch?: string;
		maximumBytes: number;
	},
) {
	if (
		!Number.isSafeInteger(input.maximumBytes) ||
		input.maximumBytes < 1 ||
		input.maximumBytes > 25 * 1024 * 1024 ||
		(input.contentLength !== undefined &&
			(!Number.isSafeInteger(input.contentLength) ||
				input.contentLength < 1 ||
				input.contentLength > input.maximumBytes))
	)
		throw new Error("INPUT_TOO_LARGE");
	const resolved =
		input.bucket === "media" && isProviderOriginalKey(input.key)
			? await readPrivateMediaStream(input)
			: null;
	const stored = resolved
		? {
				Body: resolved.body,
				ContentLength: resolved.contentLength,
				ContentType: resolved.contentType,
				ETag: resolved.etag,
				VersionId: undefined,
			}
		: await archivedObject(input);
	if (!stored.Body) throw new Error("PRIVATE_MEDIA_BODY_MISSING");
	const source = webBody(stored.Body);
	const reader = mediaByteReader(source);
	try {
		if (
			!stored.ETag ||
			(input.ifMatch && stored.ETag !== input.ifMatch) ||
			stored.ContentType !== input.contentType ||
			!Number.isSafeInteger(stored.ContentLength) ||
			!stored.ContentLength ||
			stored.ContentLength < 1 ||
			(input.contentLength !== undefined && stored.ContentLength !== input.contentLength)
		)
			throw new Error("VIDEO_INPUT_IDENTITY_MISMATCH");
		if (stored.ContentLength > input.maximumBytes) throw new Error("INPUT_TOO_LARGE");
		// Allocate once; never collect an unbounded stream or double-buffer its chunks.
		const body = Buffer.alloc(stored.ContentLength);
		let bytes = 0;
		for (;;) {
			const item = await reader.read();
			if (item.done) break;
			bytes += item.value.byteLength;
			if (bytes > body.length) throw new Error("VIDEO_INPUT_IDENTITY_MISMATCH");
			body.set(item.value, bytes - item.value.byteLength);
		}
		if (bytes !== body.length) throw new Error("VIDEO_INPUT_IDENTITY_MISMATCH");
		assertDetectedMediaType(body.subarray(0, 64), input.contentType);
		return { body, bytes, etag: stored.ETag, versionId: stored.VersionId ?? null };
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

async function inspectReferenceBytes(
	body: Uint8Array,
	contentType: ImageContentType,
	validateDecoded = true,
) {
	const processor = getImageProcessor();
	if (!processor.validateDecoded) throw new Error("VIDEO_INPUT_DECODER_UNAVAILABLE");
	const dimensions = await processor.inspect(imageByteStream(body), contentType, {
		contentLength: body.byteLength,
	});
	if (validateDecoded)
		await processor.validateDecoded(imageByteStream(body), contentType, {
			contentLength: body.byteLength,
		});
	return dimensions;
}

export async function inspectPrivateImage(
	input: MediaObjectLocation & {
		contentType: "image/jpeg" | "image/png" | "image/webp";
		contentLength: number;
		ifMatch?: string;
	},
): Promise<{ width: number; height: number }> {
	const { body } = await readPrivateReferenceImage({
		...input,
		maximumBytes: MAX_PRIVATE_REFERENCE_BYTES,
	});
	return inspectReferenceBytes(body, input.contentType);
}

/** Read metadata from the exact approved bytes without decoding a large raster. */
export async function inspectPrivateImageDimensions(
	input: MediaObjectLocation & {
		contentType: ImageContentType;
		contentLength: number;
		ifMatch?: string;
		expectedSha256: string;
		maximumBytes: number;
	},
): Promise<{ width: number; height: number }> {
	const { body } = await readPrivateReferenceImage(input);
	if (createHash("sha256").update(body).digest("hex") !== input.expectedSha256)
		throw new Error("IMAGE_INPUT_IDENTITY_MISMATCH");
	const { width, height } = imageSize(body);
	if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1)
		throw new Error("IMAGE_INPUT_DIMENSIONS_INVALID");
	return { width, height };
}

/** Only small reference images use this bounded buffer; generated video stays streamed. */
export async function normalizeVideoReferenceToPng(input: {
	source: MediaObjectLocation;
	final: MediaObjectLocation;
	sourceBytes: number;
	sourceEtag: string;
	maximumBytes: number;
	/** Template uploads canonicalize every supported format; legacy WebP callers keep their default. */
	sourceContentType?: "image/jpeg" | "image/png" | "image/webp";
	/** Ordinary WebP uploads preserve the existing no-geometry-change contract. */
	preserveDimensions?: boolean;
}): Promise<{
	bytes: number;
	sha256: string;
	etag: string | null;
	versionId: string | null;
	width: number;
	height: number;
}> {
	if (
		!Number.isSafeInteger(input.maximumBytes) ||
		input.maximumBytes < 1 ||
		input.maximumBytes > MAX_PRIVATE_REFERENCE_BYTES ||
		!Number.isSafeInteger(input.sourceBytes) ||
		input.sourceBytes < 1 ||
		input.sourceBytes > input.maximumBytes
	)
		throw new Error("INPUT_TOO_LARGE");
	const inspectWinner = async () => {
		const { body, ...identity } = await readPrivateReferenceImage({
			...input.final,
			contentType: "image/png",
			maximumBytes: input.maximumBytes,
		});
		return {
			...identity,
			sha256: createHash("sha256").update(body).digest("hex"),
			...(await inspectReferenceBytes(body, "image/png")),
		};
	};
	const assertDimensions = (
		source: { width: number; height: number },
		final: { width: number; height: number },
	) => {
		if (
			input.preserveDimensions &&
			(source.width !== final.width || source.height !== final.height)
		)
			throw new Error("VIDEO_INPUT_DIMENSIONS_CHANGED");
	};
	// The conditional write arbitrates ownership. Looking for a final object first
	// adds a storage round trip to every new upload, where it can only return 404.
	const original = await readPrivateReferenceImage({
		...input.source,
		contentType: input.sourceContentType ?? "image/webp",
		contentLength: input.sourceBytes,
		ifMatch: input.sourceEtag,
		maximumBytes: input.maximumBytes,
	}).catch((error: unknown) => {
		// Templates may reclaim their source after committing the canonical identity.
		// Ordinary video still needs the source to enforce its geometry contract.
		if (input.preserveDimensions || !isExplicitObjectNotFound(error)) throw error;
		return null;
	});
	if (!original) return inspectWinner();
	const sourceBody = original.body;
	const processor = getImageProcessor();
	if (!processor.normalizePng) throw new Error("VIDEO_WEBP_NORMALIZATION_UNAVAILABLE");
	// Normalization consumes and fully decodes this same bounded source. A separate
	// decode/transcode before it provides no additional evidence.
	const sourceDimensions = await inspectReferenceBytes(
		sourceBody,
		input.sourceContentType ?? "image/webp",
		false,
	);
	const image = await processor.normalizePng(imageByteStream(sourceBody), {
		contentLength: input.sourceBytes,
	});
	const reader = image.getReader();
	// A fixed cap prevents a tiny-chunk stream from retaining an unbounded list or
	// requiring a second complete output allocation when concatenating chunks.
	const normalized = Buffer.alloc(input.maximumBytes);
	let bytes = 0;
	try {
		for (;;) {
			const result = await reader.read();
			if (result.done) break;
			bytes += result.value.byteLength;
			if (bytes > input.maximumBytes) throw new Error("VIDEO_NORMALIZED_INPUT_TOO_LARGE");
			normalized.set(result.value, bytes - result.value.byteLength);
		}
		const body = normalized.subarray(0, bytes);
		assertDetectedMediaType(body.subarray(0, 64), "image/png");
		const sha256 = createHash("sha256").update(body).digest("hex");
		const dimensions = await inspectReferenceBytes(body, "image/png");
		assertDimensions(sourceDimensions, dimensions);
		try {
			const client = await s3();
			const stored = await client.putObject({
				...mediaLocation(input.final),
				Body: body,
				ContentLength: bytes,
				ContentType: "image/png",
				IfNoneMatch: "*",
			});
			return {
				bytes,
				sha256,
				etag: stored.ETag ?? null,
				versionId: stored.VersionId ?? null,
				...dimensions,
			};
		} catch (error) {
			if (!isConditionalWriteConflict(error)) throw error;
			const winner = await inspectWinner();
			assertDimensions(sourceDimensions, winner);
			return winner;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

function stagedImageStream(body: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
	// Workers already supply a web stream. Avoid an unnecessary Node stream round trip.
	if (body instanceof ReadableStream) return body;
	const stream = body instanceof Readable ? body : Readable.from(body);
	return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
}

export async function promoteStagedObject(input: {
	staging: MediaObjectLocation;
	final: MediaObjectLocation;
	contentType: MediaContentType;
	contentLength: number;
	expectedSha256?: string;
	expectedGifFrameCount?: number;
	/**
	 * Allows a recovery caller that owns a deterministic final key to commit the
	 * already-immutable final object's observed identity, even when a mutable
	 * remote source produced different bytes during a later retry.
	 */
	acceptExistingFinalIdentity?: boolean;
	/** Bounded conditional write for small raster images. */
	preferSinglePut?: boolean;
	promotion?: {
		uploadId?: string;
		onMultipartUploadCreated?: (input: { uploadId: string }) => Promise<void>;
	};
}): Promise<{ bytes: number; sha256: string; etag: string | null; versionId: string | null }> {
	if (input.staging.key === input.final.key) throw new Error("Staging and final keys must differ");
	const existing = await inspectExistingFinalObject(input);
	if (existing) return existing;

	const resolved =
		currentRemoteMediaTransport()?.privateBucket ||
		(input.staging.bucket === "media" && isProviderOriginalKey(input.staging.key))
			? await readPrivateMediaStream(input.staging)
			: null;
	const source = resolved
		? {
				Body: Readable.fromWeb(
					resolved.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
				),
				ContentLength: resolved.contentLength,
				ContentType: resolved.contentType,
			}
		: await archivedObject(input.staging);
	if (
		!source.Body ||
		typeof (source.Body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] !== "function"
	) {
		await closeStorageResponse(source.Body);
		throw new MediaValidationError("OUTPUT_MEDIA_SIZE_EXCEEDED", "Staging object body was empty");
	}
	if (source.ContentLength !== input.contentLength) {
		await closeStorageResponse(source.Body);
		throw new MediaValidationError(
			"OUTPUT_MEDIA_SIZE_EXCEEDED",
			"Staging object size does not match the expected provider output",
		);
	}
	if (source.ContentType !== input.contentType) {
		await closeStorageResponse(source.Body);
		throw new MediaValidationError(
			"OUTPUT_MEDIA_TYPE_MISMATCH",
			"Staging object metadata does not match the expected provider output",
		);
	}
	if (
		input.preferSinglePut &&
		!input.promotion?.uploadId &&
		input.contentLength <= 2 * 1024 * 1024 &&
		(input.contentType === "image/jpeg" ||
			input.contentType === "image/png" ||
			input.contentType === "image/webp")
	) {
		let identity: { etag: string | null; versionId: string | null } = {
			etag: null,
			versionId: null,
		};
		const unexpectedMultipart = async (): Promise<never> => {
			throw new Error("SMALL_PROMOTION_MULTIPART_UNEXPECTED");
		};
		try {
			const copied = await writeImmutableReference(
				{
					body: stagedImageStream(source.Body as AsyncIterable<Uint8Array>),
					contentLength: input.contentLength,
					contentType: input.contentType,
				},
				{
					async put(body, sha256) {
						if (input.expectedSha256 && sha256 !== input.expectedSha256)
							throw new MediaValidationError(
								"OUTPUT_MEDIA_TYPE_MISMATCH",
								"UPLOAD_CHECKSUM_MISMATCH",
							);
						const client = await s3();
						const written = await client.putObject({
							...mediaLocation(input.final),
							Body: body,
							ContentType: input.contentType,
							ContentLength: body.length,
							IfNoneMatch: "*",
						});
						identity = { etag: written.ETag ?? null, versionId: written.VersionId ?? null };
					},
					createMultipart: unexpectedMultipart,
					uploadPart: unexpectedMultipart,
					complete: unexpectedMultipart,
					abort: unexpectedMultipart,
				},
			);
			return { ...copied, ...identity };
		} catch (error) {
			if (!isConditionalWriteConflict(error)) throw error;
			const winner = await inspectExistingFinalObject(input);
			// A 409 with no visible winner does not prove the staging object is absent.
			if (!winner) throw error;
			return winner;
		}
	}
	let uploadId = input.promotion?.uploadId;
	if (!uploadId) {
		const created = await createMultipartUpload({
			bucket: input.final.bucket,
			key: input.final.key,
			contentType: input.contentType,
		});
		uploadId = created.uploadId;
		if (input.promotion?.onMultipartUploadCreated) {
			try {
				await input.promotion.onMultipartUploadCreated({ uploadId });
			} catch (error) {
				try {
					await abortMultipartUpload({ ...input.final, uploadId });
				} catch {
					// Preserve the durable-state persistence error.
				}
				throw error;
			}
		}
	}
	let copied: { bytes: number; sha256: string };
	try {
		copied = await copyRemoteStreamToMultipart(source.Body as Readable, {
			maxBytes: input.contentLength,
			partSize: config.media.multipartPartSize,
			validateHeader(header) {
				assertDetectedMediaType(header, input.contentType);
			},
			uploadPart: ({ partNumber, body, signal }) =>
				uploadMultipartPart({ ...input.final, uploadId, partNumber, body, signal }),
			complete: (parts) =>
				completeMultipartUpload({ ...input.final, uploadId, parts, ifNoneMatch: "*" }),
			abort: () => abortMultipartUpload({ ...input.final, uploadId }),
		});
	} catch (error) {
		if (!isConditionalWriteConflict(error)) throw error;
		return inspectStoredMediaObject(
			input.final,
			input.contentType,
			input.acceptExistingFinalIdentity ? undefined : input.contentLength,
			input.expectedSha256,
			input.expectedGifFrameCount,
		);
	}
	if (copied.bytes !== input.contentLength)
		throw new MediaValidationError(
			"OUTPUT_MEDIA_SIZE_EXCEEDED",
			"Staging object size does not match the expected provider output",
		);
	return inspectStoredMediaObject(
		input.final,
		input.contentType,
		input.contentLength,
		input.expectedSha256 ?? copied.sha256,
		input.expectedGifFrameCount,
	);
}

export async function inspectExistingFinalObject(input: {
	final: MediaObjectLocation;
	contentType: MediaContentType;
	contentLength: number;
	expectedSha256?: string;
	expectedGifFrameCount?: number;
	acceptExistingFinalIdentity?: boolean;
}): Promise<{
	bytes: number;
	sha256: string;
	etag: string | null;
	versionId: string | null;
} | null> {
	try {
		return await inspectStoredMediaObject(
			input.final,
			input.contentType,
			input.acceptExistingFinalIdentity ? undefined : input.contentLength,
			input.expectedSha256,
			input.expectedGifFrameCount,
		);
	} catch (error) {
		if (isExplicitObjectNotFound(error)) return null;
		throw error;
	}
}

export async function inspectPrivateMediaObject(
	input: MediaObjectLocation & { contentType: MediaContentType; contentLength: number },
): Promise<{ bytes: number; sha256: string; etag: string | null; versionId: string | null }> {
	if (input.bucket === "media" && isProviderOriginalKey(input.key)) {
		if (!["image/png", "image/jpeg", "image/webp"].includes(input.contentType))
			throw new Error("ORIGINAL_MEDIA_TYPE_INVALID");
		const result = await readPrivateReferenceImage({
			...input,
			contentType: input.contentType as ImageContentType,
			maximumBytes: 25 * 1024 * 1024,
		});
		return {
			bytes: result.bytes,
			sha256: createHash("sha256").update(result.body).digest("hex"),
			etag: result.etag,
			versionId: null,
		};
	}
	return inspectStoredMediaObject(input, input.contentType, input.contentLength);
}

function isExplicitObjectNotFound(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const details = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
	return details.name === "NoSuchKey" || details.$metadata?.httpStatusCode === 404;
}

function isNoSuchUpload(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const details = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
	return details.name === "NoSuchUpload" || details.$metadata?.httpStatusCode === 404;
}

function isConditionalWriteConflict(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const details = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
	return (
		details.name === "PreconditionFailed" ||
		details.name === "ConditionalRequestConflict" ||
		details.$metadata?.httpStatusCode === 409 ||
		details.$metadata?.httpStatusCode === 412
	);
}

function isUncertainGenerationImageWrite(error: unknown): boolean {
	if (error instanceof MediaValidationError) return false;
	const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
		?.httpStatusCode;
	return typeof status !== "number" || status === 408 || status >= 500;
}

async function inspectStoredMediaObject(
	location: MediaObjectLocation,
	contentType: MediaContentType,
	contentLength: number | undefined,
	expectedSha256?: string,
	expectedGifFrameCount?: number,
): Promise<{ bytes: number; sha256: string; etag: string | null; versionId: string | null }> {
	const result = await archivedObject({ bucket: location.bucket, key: location.key });
	const body = result.Body;
	try {
		if (!body || typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] !== "function") {
			throw new MediaValidationError("OUTPUT_MEDIA_SIZE_EXCEEDED", "Stored object body was empty");
		}
		const storedContentLength = result.ContentLength;
		if (
			!Number.isSafeInteger(storedContentLength) ||
			!storedContentLength ||
			storedContentLength > getMediaByteLimit(contentType) ||
			(contentLength !== undefined && storedContentLength !== contentLength)
		) {
			throw new MediaValidationError(
				"OUTPUT_MEDIA_SIZE_EXCEEDED",
				"Stored object size does not match the expected provider output",
			);
		}
		if (result.ContentType !== contentType) {
			throw new MediaValidationError(
				"OUTPUT_MEDIA_TYPE_MISMATCH",
				"Stored object MIME metadata does not match the expected provider output",
			);
		}
		const hash = createHash("sha256");
		const header = Buffer.allocUnsafe(64);
		const generatedImage =
			contentType === "image/gif" || contentType === "image/svg+xml"
				? Buffer.alloc(storedContentLength)
				: undefined;
		let headerBytes = 0;
		let bytes = 0;
		for await (const value of body as AsyncIterable<Uint8Array>) {
			const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
			bytes += chunk.byteLength;
			if (bytes > storedContentLength)
				throw new MediaValidationError(
					"OUTPUT_MEDIA_SIZE_EXCEEDED",
					"Stored object exceeds the expected provider output size",
				);
			hash.update(chunk);
			generatedImage?.set(chunk, bytes - chunk.byteLength);
			if (headerBytes < header.length)
				headerBytes += chunk.copy(header, headerBytes, 0, header.length - headerBytes);
		}
		if (bytes !== storedContentLength) {
			throw new MediaValidationError(
				"OUTPUT_MEDIA_SIZE_EXCEEDED",
				"Stored object does not match the expected provider output size",
			);
		}
		assertDetectedMediaType(header.subarray(0, headerBytes), contentType);
		if (generatedImage) {
			if (contentType === "image/svg+xml") {
				const { validateStaticSvg } = await import("../../image-processing/static-svg");
				validateStaticSvg(generatedImage);
			} else {
				const { inspectGeneratedGif } = await import("../../image-processing/generated-gif");
				const inspected = inspectGeneratedGif(generatedImage);
				if (expectedGifFrameCount !== undefined && inspected.frames !== expectedGifFrameCount)
					throw new MediaValidationError(
						"OUTPUT_MEDIA_TYPE_MISMATCH",
						"GIF frame count does not match the requested animation",
					);
			}
		}
		const sha256 = hash.digest("hex");
		if (expectedSha256 && sha256 !== expectedSha256)
			throw new MediaValidationError(
				"OUTPUT_MEDIA_TYPE_MISMATCH",
				"Final object checksum does not match the expected provider output",
			);
		return { bytes, sha256, etag: result.ETag ?? null, versionId: result.VersionId ?? null };
	} finally {
		await closeStorageResponse(body);
	}
}

// Metadata rejection happens before iteration can release the SDK response.
// Never replace a validation/read error or consume the response a second time.
async function closeStorageResponse(body: unknown) {
	const response = body as
		| {
				destroy?: () => void;
				destroyed?: boolean;
				cancel?: () => Promise<void>;
				locked?: boolean;
		  }
		| undefined;
	try {
		if (typeof response?.destroy === "function") {
			if (!response.destroyed) response.destroy();
		} else if (typeof response?.cancel === "function" && !response.locked) {
			await response.cancel();
		}
	} catch {
		// Preserve the authoritative inspection result.
	}
}

export async function checkStorageMetadataAccess(): Promise<void> {
	const client = await s3();
	await client.headBucket({ Bucket: bucketName("media") });
}

export async function putPrivateMediaObject(
	input: MediaObjectLocation & {
		contentType: MediaContentType;
		body: Buffer;
	},
): Promise<{ bytes: number; sha256: string }> {
	if (input.body.byteLength > getMediaByteLimit(input.contentType)) {
		throw new MediaValidationError("OUTPUT_MEDIA_SIZE_EXCEEDED", "Media byte limit exceeded");
	}
	assertDetectedMediaType(input.body.subarray(0, 64), input.contentType);
	const sha256 = createHash("sha256").update(input.body).digest("hex");
	const client = await s3();
	await client.putObject({
		...mediaLocation(input),
		ContentType: input.contentType,
		ContentLength: input.body.byteLength,
		Body: input.body,
		Metadata: { sha256 },
	});
	return { bytes: input.body.byteLength, sha256 };
}

async function privateImageTarget(
	input: MediaObjectLocation & { contentType: MediaContentType },
	length: number,
	timeoutMs: number,
	bucket: PrivateImageWriter | undefined,
) {
	const location = mediaLocation(input);
	if (bucket) return { bucket, key: location.Key };
	const client = await s3();
	const url = await client.signPut(
		{
			...location,
			ContentLength: length,
			ContentType: input.contentType,
			IfNoneMatch: "*",
		},
		{
			expiresIn: Math.ceil(timeoutMs / 1000) + 60,
			signableHeaders: new Set(["content-length", "content-type", "if-none-match"]),
		},
		true,
	);
	return { url };
}

type ReferenceUpload = MediaObjectLocation & {
	contentType: "image/jpeg" | "image/png" | "image/webp";
	contentLength: number;
	body: ReadableStream<Uint8Array>;
};

async function streamReference(
	input: ReferenceUpload,
	bucket: PrivateImageWriter | undefined,
	expectedSha256?: string,
) {
	const timeoutMs = 120_000;
	return writeValidatedPrivateImageStream({
		...(await privateImageTarget(input, input.contentLength, timeoutMs, bucket)),
		source: input.body,
		contentType: input.contentType,
		contentLength: input.contentLength,
		expectedSha256,
		timeoutMs,
	});
}

/** A browser can only supply bytes. Its private destination comes from the
 * admitted session. Conflicts require the same object, including its digest. */
export async function putGuestReference(input: ReferenceUpload & { expectedSha256: string }) {
	if (
		!/^[a-f0-9]{64}$/.test(input.expectedSha256) ||
		!Number.isSafeInteger(input.contentLength) ||
		input.contentLength < 1 ||
		input.contentLength > 10 * 1024 * 1024
	)
		throw new Error("GUEST_UPLOAD_UNSUPPORTED");
	try {
		return await streamReference(input, currentPrivateImageWriter(), input.expectedSha256);
	} catch (error) {
		if (!isConditionalWriteConflict(error) && !isUncertainGenerationImageWrite(error)) throw error;
		const winner = await inspectExistingFinalObject({
			final: input,
			contentType: input.contentType,
			contentLength: input.contentLength,
			expectedSha256: input.expectedSha256,
		});
		if (!winner) throw error;
		return winner;
	}
}

/** One conditional private object for ordinary images. Remote URL images stream
 * up to the existing image byte limit; inline buffers retain the 10 MiB limit.
 * Unknown-length files retain the multipart path.
 * The caller owns the deterministic key and fences quota/DB commit with its lease.
 */
export async function tryWriteImmutableGenerationImage(
	input: MediaObjectLocation & {
		contentType: MediaContentType;
		body?: Buffer;
		/** If this buffer already backed a committed approval, it must still match before PUT. */
		expectedBodySha256?: string;
		sourceUrl?: string;
		allowedHosts?: readonly string[];
		/** Caller-owned inspected stream; a null fast-path result leaves it reusable. */
		openedSource?: OpenedRemoteMedia;
		/** A concurrent URL-only executor must never enter the buffered fallback. */
		streamingOnly?: boolean;
		/** True only for a newly created output or the first locked archive claim.
		 * Later attempts inspect the immutable winner before opening a new source. */
		freshClaim?: boolean;
		reserve(bytes: number): Promise<void>;
	},
	options: StreamRemoteObjectOptions = {},
): Promise<{
	bytes: number;
	sha256: string;
	etag: string | null;
	versionId: string | null;
} | null> {
	if (
		input.contentType !== "image/jpeg" &&
		input.contentType !== "image/png" &&
		input.contentType !== "image/webp"
	)
		return null;
	if (input.streamingOnly && input.body) return null;
	const expected = input.expectedBodySha256;
	if (expected !== undefined && (!input.body || !/^[a-f0-9]{64}$/.test(expected)))
		throw new Error("ORIGINAL_IDENTITY_CHANGED");
	const bucket = currentPrivateImageWriter();
	async function reserveWinner() {
		const existing = await inspectExistingFinalObject({
			final: input,
			contentType: input.contentType,
			contentLength: 0,
			acceptExistingFinalIdentity: true,
		});
		if (!existing) return null;
		if (expected !== undefined && existing.sha256 !== expected)
			throw new Error("ORIGINAL_IDENTITY_CHANGED");
		await input.reserve(existing.bytes);
		return existing;
	}
	if (input.freshClaim !== true) {
		const existing = await reserveWinner();
		if (existing) return existing;
	}
	let stream: Readable | undefined;
	let writeAttempted = false;
	try {
		// A watermark or inline result already owns the whole buffer. Validate it
		// directly instead of streaming it into a second buffer of the same size.
		if (input.body) {
			const body = input.body;
			const bytes = body.byteLength;
			if (!bytes) throw new Error("INPUT_TOO_LARGE");
			if (bytes > Math.min(10 * 1024 * 1024, getMediaByteLimit(input.contentType))) return null;
			const target = mediaLocation(input);
			assertDetectedMediaType(body.subarray(0, 64), input.contentType);
			// A captured body already has a digest. R2 verifies it atomically at PUT,
			// including any change while waiting for the quota reservation.
			const sha256 =
				bucket && expected !== undefined
					? expected
					: createHash("sha256").update(body).digest("hex");
			if (expected !== undefined && sha256 !== expected)
				throw new Error("ORIGINAL_IDENTITY_CHANGED");
			await input.reserve(bytes);
			if (bucket) {
				writeAttempted = true;
				const identity = await putConditionalPrivateImage(
					bucket,
					target.Key,
					body,
					input.contentType,
					bytes,
					sha256,
				);
				return { bytes, sha256, ...identity };
			}
			const client = await s3();
			writeAttempted = true;
			const result = await client.putObject({
				...target,
				Body: body,
				ContentLength: bytes,
				ContentType: input.contentType,
				Metadata: { sha256 },
				IfNoneMatch: "*",
			});
			return { bytes, sha256, etag: result.ETag ?? null, versionId: result.VersionId ?? null };
		}
		if (!input.openedSource && (!input.sourceUrl || !input.allowedHosts))
			throw new Error("GENERATION_OUTPUT_SOURCE_REQUIRED");
		const response =
			input.openedSource ??
			(await requestRemoteMediaStream(input.sourceUrl!, {
				allowedHosts: input.allowedHosts!,
				maxRedirects: config.media.remoteMaxRedirects,
				connectTimeoutMs: config.media.remoteConnectTimeoutMs,
				firstByteTimeoutMs: config.media.remoteFirstByteTimeoutMs,
				totalTimeoutMs: config.media.remoteTotalTimeoutMs,
				...options,
			}));
		const length = Number(response.headers["content-length"]);
		if (
			!canStreamImmutableGenerationImage({
				contentType: input.contentType,
				contentLength: response.headers["content-length"],
			})
		) {
			if (!input.openedSource) response.stream.destroy();
			return null;
		}
		stream = response.stream;
		await input.reserve(length);
		const timeoutMs = options.totalTimeoutMs ?? config.media.remoteTotalTimeoutMs;
		const target = await privateImageTarget(input, length, timeoutMs, bucket);
		writeAttempted = true;
		return await writeValidatedPrivateImageStream({
			...target,
			source: stream,
			contentLength: length,
			contentType: input.contentType,
			timeoutMs,
		});
	} catch (error) {
		if (
			!isConditionalWriteConflict(error) &&
			!(input.freshClaim === true && writeAttempted && isUncertainGenerationImageWrite(error))
		)
			throw error;
		// A fresh claim does not prove that storage has no orphan or racing winner.
		// After a conflict/uncertain PUT, consume and hash that whole immutable
		// object. Never trust response headers as content or reopen the supplier.
		const winner = await reserveWinner();
		if (!winner) throw error;
		return winner;
	} finally {
		stream?.destroy();
	}
}

/** Template scenes are decoded and normalized before their only private immutable write.
 * The caller must first persist the scene asset and reserve its maximum capacity.
 * Recovery reuses the exact canonical winner even if the remote URL later changes.
 */
export async function storeImmutableVideoTemplateScene(
	input: MediaObjectLocation & {
		sourceUrl: string;
		allowedHosts: readonly string[];
		maximumBytes: number;
	},
): Promise<{
	bytes: number;
	sha256: string;
	etag: string | null;
	versionId: string | null;
	width: number;
	height: number;
}> {
	if (
		!Number.isSafeInteger(input.maximumBytes) ||
		input.maximumBytes < 1 ||
		input.maximumBytes > 10_000_000
	)
		throw new Error("VIDEO_TEMPLATE_SCENE_BYTE_LIMIT_INVALID");
	const inspectWinner = async () => {
		const { body, ...identity } = await readPrivateReferenceImage({
			...input,
			contentType: "image/png",
			maximumBytes: input.maximumBytes,
		});
		const dimensions = await inspectReferenceBytes(body, "image/png");
		if (Math.abs(dimensions.width / dimensions.height - 9 / 16) > 0.015)
			throw new Error("VIDEO_TEMPLATE_SCENE_ASPECT_RATIO_INVALID");
		return { ...identity, sha256: createHash("sha256").update(body).digest("hex"), ...dimensions };
	};
	try {
		return await inspectWinner();
	} catch (error) {
		if (!isExplicitObjectNotFound(error)) throw error;
	}
	const processor = getImageProcessor();
	if (!processor.normalizePng || !processor.validateDecoded)
		throw new Error("VIDEO_TEMPLATE_SCENE_DECODER_UNAVAILABLE");
	const response = await requestRemoteMediaStream(input.sourceUrl, {
		allowedHosts: input.allowedHosts,
		maxRedirects: config.media.remoteMaxRedirects,
		connectTimeoutMs: config.media.remoteConnectTimeoutMs,
		firstByteTimeoutMs: config.media.remoteFirstByteTimeoutMs,
		totalTimeoutMs: config.media.remoteTotalTimeoutMs,
	});
	const bounded = async (source: AsyncIterable<Uint8Array>) => {
		const body = Buffer.alloc(input.maximumBytes);
		let bytes = 0;
		for await (const chunk of source) {
			bytes += chunk.byteLength;
			if (bytes > input.maximumBytes) throw new Error("VIDEO_TEMPLATE_SCENE_TOO_LARGE");
			body.set(chunk, bytes - chunk.byteLength);
		}
		if (!bytes) throw new Error("VIDEO_TEMPLATE_SCENE_EMPTY");
		return body.subarray(0, bytes);
	};
	try {
		const body = await bounded(response.stream);
		const contentType = response.headers["content-type"]?.split(";")[0]?.trim();
		if (contentType !== "image/jpeg" && contentType !== "image/png" && contentType !== "image/webp")
			throw new Error("VIDEO_TEMPLATE_SCENE_FORMAT_INVALID");
		assertDetectedMediaType(body.subarray(0, 64), contentType);
		await inspectReferenceBytes(body, contentType, false);
		const normalized = await processor.normalizePng(imageByteStream(body), {
			contentLength: body.length,
		});
		const reader = normalized.getReader();
		const normalizedBytes = Buffer.alloc(input.maximumBytes);
		let bytes = 0;
		try {
			for (;;) {
				const result = await reader.read();
				if (result.done) break;
				bytes += result.value.byteLength;
				if (bytes > input.maximumBytes) throw new Error("VIDEO_TEMPLATE_SCENE_TOO_LARGE");
				normalizedBytes.set(result.value, bytes - result.value.byteLength);
			}
		} finally {
			await reader.cancel().catch(() => undefined);
			reader.releaseLock();
		}
		const canonical = normalizedBytes.subarray(0, bytes);
		assertDetectedMediaType(canonical.subarray(0, 64), "image/png");
		const dimensions = await inspectReferenceBytes(canonical, "image/png");
		if (Math.abs(dimensions.width / dimensions.height - 9 / 16) > 0.015)
			throw new Error("VIDEO_TEMPLATE_SCENE_ASPECT_RATIO_INVALID");
		const sha256 = createHash("sha256").update(canonical).digest("hex");
		try {
			const client = await s3();
			const stored = await client.putObject({
				...mediaLocation(input),
				Body: canonical,
				ContentLength: bytes,
				ContentType: "image/png",
				Metadata: { sha256 },
				IfNoneMatch: "*",
			});
			return {
				bytes,
				sha256,
				etag: stored.ETag ?? null,
				versionId: stored.VersionId ?? null,
				...dimensions,
			};
		} catch (error) {
			if (!isConditionalWriteConflict(error)) throw error;
			return inspectWinner();
		}
	} finally {
		response.stream.destroy();
	}
}

/** The key is generated by the server; clients never receive write access to it. */
export async function putTemporaryReferenceObject(
	input: ReferenceUpload,
): Promise<{ bytes: number; sha256: string }> {
	const bucket = currentPrivateImageWriter();
	if (bucket) {
		if (input.contentLength > 20 * 1024 * 1024) throw new Error("INPUT_TOO_LARGE");
		return streamReference(input, bucket);
	}
	return writeImmutableReference(input, {
		put: async (body, sha256) => {
			const client = await s3();
			await client.putObject({
				...mediaLocation(input),
				ContentType: input.contentType,
				ContentLength: body.byteLength,
				Body: body,
				Metadata: { sha256 },
				IfNoneMatch: "*",
			});
		},
		createMultipart: async () => (await createMultipartUpload(input)).uploadId,
		uploadPart: (uploadId, partNumber, body) =>
			uploadMultipartPart({ ...input, uploadId, partNumber, body }),
		complete: (uploadId, parts) =>
			completeMultipartUpload({ ...input, uploadId, parts, ifNoneMatch: "*" }),
		abort: (uploadId) => abortMultipartUpload({ ...input, uploadId }),
	});
}

export async function readMediaHeader(input: MediaObjectLocation): Promise<Buffer> {
	const range = { start: 0, end: 63 };
	const { body } = await readPrivateMediaStream({ ...input, range });
	return Buffer.from(await readImageRange(body, range));
}

export async function createSignedReadUrl(input: SignedReadInput): Promise<string> {
	if (input.bucket === "media" && isProviderOriginalKey(input.key))
		return createProviderOriginalReadUrl(input);
	return createArchivedReadUrl(input);
}

/** Physical R2 copy only; callers must authorize its exact completed archive receipt. */
export async function createArchivedReadUrl(input: SignedReadInput): Promise<string> {
	return (await s3()).signGet(
		{
			...mediaLocation(input),
			ResponseContentDisposition: input.responseContentDisposition ?? "inline",
		},
		input.expiresIn ?? config.media.signedReadExpiresSeconds,
	);
}

export async function deleteObject(input: MediaObjectLocation): Promise<void> {
	const client = await s3();
	await client.deleteObject(mediaLocation(input));
}

export const watermarkStagedGuestImage = createWatermarkStagedGuestImage({
	inspectImage: inspectStagedGuestImage,
	transformAndStore: transformAndStoreGuestImage,
	deleteObject,
});

async function inspectStagedGuestImage(
	location: MediaObjectLocation,
	contentType: ImageContentType,
): Promise<{ width: number; height: number }> {
	const result = await archivedObject(location);
	if (!result.Body || result.ContentType !== contentType) {
		await closeStorageResponse(result.Body);
		throw new MediaValidationError(
			"OUTPUT_MEDIA_TYPE_MISMATCH",
			"Guest staging image metadata is invalid",
		);
	}
	const source = webBody(result.Body);
	try {
		return await getImageProcessor().inspect(source, contentType, {
			contentLength: result.ContentLength,
		});
	} finally {
		if (!source.locked) await source.cancel().catch(() => undefined);
	}
}

async function transformAndStoreGuestImage(input: {
	staging: MediaObjectLocation;
	final: MediaObjectLocation;
	contentType: ImageContentType;
	deleteAfter: Date;
	width: number;
	height: number;
}): Promise<{ bytes: number; sha256: string; etag?: string; versionId?: string }> {
	const sourceObject = await archivedObject(input.staging);
	if (
		!sourceObject.Body ||
		sourceObject.ContentType !== input.contentType ||
		!Number.isSafeInteger(sourceObject.ContentLength) ||
		!sourceObject.ContentLength ||
		sourceObject.ContentLength > getMediaByteLimit(input.contentType)
	) {
		await closeStorageResponse(sourceObject.Body);
		throw new MediaValidationError(
			"OUTPUT_MEDIA_SIZE_EXCEEDED",
			"Guest staging image identity is invalid",
		);
	}
	let conditionalConflict = false;
	const source = webBody(sourceObject.Body);
	let transformed: Readable | undefined;
	let copied;
	try {
		const output = await getImageProcessor().watermark(source, {
			width: input.width,
			height: input.height,
			contentType: input.contentType,
			contentLength: sourceObject.ContentLength,
		});
		// DOM and workerd declarations differ, but both supply the standard Web stream contract.
		transformed = Readable.fromWeb(
			output as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
		);
		const { uploadId } = await createMultipartUpload({
			...input.final,
			contentType: input.contentType,
			metadata: {
				watermark: GUEST_WATERMARK_VERSION,
				"delete-after": input.deleteAfter.toISOString(),
			},
		});
		copied = await copyRemoteStreamToMultipart(transformed, {
			maxBytes: getMediaByteLimit(input.contentType),
			partSize: config.media.multipartPartSize,
			validateHeader(header) {
				assertDetectedMediaType(header, input.contentType);
			},
			uploadPart: ({ partNumber, body, signal }) =>
				uploadMultipartPart({ ...input.final, uploadId, partNumber, body, signal }),
			complete: async (parts) => {
				try {
					await completeMultipartUpload({ ...input.final, uploadId, parts, ifNoneMatch: "*" });
				} catch (error) {
					if (!isConditionalWriteConflict(error)) throw error;
					conditionalConflict = true;
					try {
						await abortMultipartUpload({ ...input.final, uploadId });
					} catch (abortError) {
						if (!isNoSuchUpload(abortError)) throw abortError;
					}
				}
			},
			abort: () => abortMultipartUpload({ ...input.final, uploadId }),
		});
	} finally {
		transformed?.destroy();
		if (!source.locked) await source.cancel().catch(() => undefined);
	}
	const stored = await inspectStoredMediaObject(
		input.final,
		input.contentType,
		copied.bytes,
		copied.sha256,
	);
	if (conditionalConflict && stored.sha256 !== copied.sha256) {
		throw new MediaValidationError(
			"OUTPUT_MEDIA_TYPE_MISMATCH",
			"Existing guest watermarked object identity differs",
		);
	}
	return {
		bytes: stored.bytes,
		sha256: stored.sha256,
		...(stored.etag ? { etag: stored.etag } : {}),
		...(stored.versionId ? { versionId: stored.versionId } : {}),
	};
}

export interface StreamRemoteObjectInput extends MediaObjectLocation {
	sourceUrl: string;
	allowedHosts: readonly string[];
	expectedContentType: MediaContentType;
	expectedMediaKind?: MediaKind;
	maxBytes?: number;
	/** A previously inspected, caller-owned download; no second supplier request. */
	openedSource?: OpenedRemoteMedia;
}

export interface StreamRemoteObjectOptions extends Pick<
	RemoteMediaRequestOptions,
	"resolve" | "request" | "totalTimeoutMs"
> {}

export async function streamRemoteObjectToStorage(
	input: StreamRemoteObjectInput,
	options: StreamRemoteObjectOptions = {},
): Promise<{ bytes: number; sha256: string }> {
	const { uploadId } = await createMultipartUpload({
		bucket: input.bucket,
		key: input.key,
		contentType: input.expectedContentType,
	});
	const result = await copyRemoteRequestToMultipart(
		async () => {
			const response =
				input.openedSource ??
				(await requestRemoteMediaStream(input.sourceUrl, {
					allowedHosts: input.allowedHosts,
					maxRedirects: config.media.remoteMaxRedirects,
					connectTimeoutMs: config.media.remoteConnectTimeoutMs,
					firstByteTimeoutMs: config.media.remoteFirstByteTimeoutMs,
					totalTimeoutMs: config.media.remoteTotalTimeoutMs,
					...options,
				}));
			return response.stream;
		},
		{
			maxBytes: Math.min(
				input.maxBytes ?? Number.MAX_SAFE_INTEGER,
				getMediaByteLimit(input.expectedContentType),
				input.expectedMediaKind
					? getMediaKindByteLimit(input.expectedMediaKind)
					: getMediaByteLimit(input.expectedContentType),
			),
			partSize: config.media.multipartPartSize,
			validateHeader(header) {
				const contentType = assertDetectedMediaType(header, input.expectedContentType);
				if (input.expectedMediaKind) assertMediaKind(contentType, input.expectedMediaKind);
			},
			uploadPart: ({ partNumber, body, signal }) =>
				uploadMultipartPart({ ...input, uploadId, partNumber, body, signal }),
			complete: (parts) => completeMultipartUpload({ ...input, uploadId, parts }),
			abort: () => abortMultipartUpload({ ...input, uploadId }),
		},
	);
	return { bytes: result.bytes, sha256: result.sha256 };
}

function assertPartNumber(partNumber: number): void {
	if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
		throw new Error("Invalid multipart part number");
	}
}

// Avatar uploads use a separate bucket and short-lived, size-bound signatures.
export const getSignedUploadUrl: GetSignedUploadUrlHandler = async (
	path,
	{ bucket, contentType, contentLength },
) => {
	if (
		!Number.isSafeInteger(contentLength) ||
		contentLength <= 0 ||
		contentLength > MAX_AVATAR_UPLOAD_BYTES ||
		!(["image/png", "image/jpeg"] as const).some((type) => type === contentType)
	) {
		throw new Error("Invalid avatar upload declaration");
	}
	try {
		const client = await s3();
		return await client.signPut(
			{
				Bucket: bucketName(bucket),
				Key: path,
				ContentType: contentType,
				ContentLength: contentLength,
			},
			{ expiresIn: 60, signableHeaders: new Set(["content-type", "content-length"]) },
		);
	} catch (error) {
		logger.error(error);
		throw new Error("Could not get signed upload url");
	}
};

export const getSignedUrl: GetSignedUrlHander = async (path, { bucket, expiresIn }) => {
	try {
		const client = await s3();
		return await client.signGet({ Bucket: bucketName(bucket), Key: path }, expiresIn);
	} catch (error) {
		logger.error(error);
		throw new Error("Could not get signed url");
	}
};
