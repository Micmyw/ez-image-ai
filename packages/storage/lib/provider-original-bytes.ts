import { createHash } from "node:crypto";

import { config } from "../config";
import { getImageProcessor } from "../image-processing/context";
import { IMAGE_MAX_BYTES } from "./media-signatures";
import { readRasterHeader } from "./moderation-image-header";
import {
	openInspectedRemoteReader,
	remoteMediaLength,
	remoteMediaReader,
	type OpenedRemoteMedia,
} from "./stream-copy";

const GUEST_CAPTURE_LIMIT = 5 * 1024 * 1024;
const CHUNK_CAPTURE_LIMIT = 2 * 1024 * 1024;

interface ProviderCandidate {
	url: string;
	mimeType: string;
	allowedHosts: string[];
	watermark?: boolean;
	source?: OpenedRemoteMedia;
	onLargeSource?: () => void;
}

/** An existing transfer owns the same inspected source. Never reopen it. */
export async function openProviderImageReader(input: ProviderCandidate, totalTimeoutMs: number) {
	const source =
		input.source ??
		(await openInspectedRemoteReader(input.url, {
			allowedHosts: input.allowedHosts,
			expectedKind: "image",
			maxRedirects: config.media.remoteMaxRedirects,
			connectTimeoutMs: config.media.remoteConnectTimeoutMs,
			firstByteTimeoutMs: config.media.remoteFirstByteTimeoutMs,
			totalTimeoutMs,
		}));
	return {
		contentType: source.contentType,
		declared: remoteMediaLength(source.headers["content-length"]),
		stream: remoteMediaReader(source.stream),
	};
}

/** Validate one download through EOF. Never expose clean guest bytes to the consumer. */
async function consumeProviderCandidate(
	input: ProviderCandidate,
	consume: (chunk: Uint8Array, offset: number, declared?: number) => void,
) {
	const source = await openProviderImageReader(input, 60_000);
	try {
		if (source.contentType !== input.mimeType) throw new Error("ORIGINAL_IDENTITY_CHANGED");
		const { declared } = source;
		if (declared !== undefined && declared > IMAGE_MAX_BYTES)
			throw new Error("ORIGINAL_SIZE_EXCEEDED");
		if (declared === 0) throw new Error("ORIGINAL_IDENTITY_CHANGED");
		if (declared !== undefined && declared > GUEST_CAPTURE_LIMIT) input.onLargeSource?.();
		let size = 0;
		function accept(chunk: Uint8Array) {
			if (size + chunk.length > IMAGE_MAX_BYTES) throw new Error("ORIGINAL_SIZE_EXCEEDED");
			if (declared !== undefined && size + chunk.length > declared)
				throw new Error("ORIGINAL_IDENTITY_CHANGED");
			if (!input.watermark) consume(chunk, size, declared);
			size += chunk.length;
		}
		function verify() {
			if (!size) throw new Error("ORIGINAL_IDENTITY_INVALID");
			if (declared !== undefined && declared !== size) throw new Error("ORIGINAL_IDENTITY_CHANGED");
		}
		if (!input.watermark) {
			for (;;) {
				const chunk = await source.stream.read();
				if (chunk === null) break;
				accept(chunk);
			}
			verify();
			return size;
		}
		const contentType = source.contentType;
		if (contentType !== "image/png" && contentType !== "image/jpeg" && contentType !== "image/webp")
			throw new Error("ORIGINAL_WATERMARK_FORMAT_INVALID");
		let complete = false;
		const header = await readRasterHeader(
			new ReadableStream<Uint8Array>({
				async pull(controller) {
					const value = await source.stream.read();
					if (value === null) {
						verify();
						complete = true;
						controller.close();
					} else {
						accept(value);
						controller.enqueue(value);
					}
				},
			}),
		);
		const processor = getImageProcessor();
		let body = header.source;
		let dimensions = header.dimensions;
		// Long metadata and rotated images need the decoder's own geometry.
		// A normal frame goes directly from its bounded prefix to the real decoder.
		if (
			!dimensions ||
			(dimensions.orientation ?? 1) !== 1 ||
			contentType !== `image/${dimensions.type === "jpg" ? "jpeg" : dimensions.type}`
		) {
			const blob = await new Response(body).blob();
			dimensions = await processor.inspect(blob.stream(), contentType, { contentLength: size });
			body = blob.stream();
		}
		const output = await processor.watermark(body, {
			width: dimensions.width,
			height: dimensions.height,
			contentType,
			contentLength: declared,
		});
		let outputBytes = 0;
		const reader = output.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (outputBytes + value.length > IMAGE_MAX_BYTES) throw new Error("ORIGINAL_SIZE_EXCEEDED");
				consume(value, outputBytes);
				outputBytes += value.length;
			}
			if (!complete || !outputBytes) throw new Error("ORIGINAL_IDENTITY_INVALID");
			return outputBytes;
		} finally {
			await reader.cancel().catch(() => undefined);
			reader.releaseLock();
		}
	} finally {
		source.stream.cancel();
	}
}

export async function readProviderCandidateIdentity(
	input: ProviderCandidate & { captureForArchive?: boolean },
): Promise<{ bytes: number; checksum: string; body?: Buffer }> {
	const hash = createHash("sha256");
	// A 1K guest PNG can need 4 MiB plus framing after the overlay adds alpha.
	// Images can deliver 4 KiB frames even when the complete file fits the byte cap.
	const limit = input.watermark ? GUEST_CAPTURE_LIMIT : CHUNK_CAPTURE_LIMIT;
	const maxParts = limit / 4096;
	let parts: Uint8Array[] | undefined = input.captureForArchive ? [] : undefined;
	let body: Buffer | undefined;
	const bytes = await consumeProviderCandidate(input, (chunk, offset, declared) => {
		hash.update(chunk);
		if (!parts) return;
		// Only an unchanged original has a known output length. Fill one exact
		// buffer within the former peak of retained chunks plus their concatenation.
		// The caller receives it only after checking the length at EOF.
		if (declared !== undefined) {
			if (declared > 2 * CHUNK_CAPTURE_LIMIT) {
				parts = undefined;
				return;
			}
			(body ??= Buffer.allocUnsafe(declared)).set(chunk, offset);
			return;
		}
		if (offset + chunk.length > limit || parts.length >= maxParts) {
			parts = undefined;
			input.onLargeSource?.();
		} else parts.push(chunk);
	});
	// For a guest the consumer sees only the transformed bytes, never the clean source.
	return {
		bytes,
		checksum: hash.digest("hex"),
		...(parts ? { body: body ?? Buffer.concat(parts, bytes) } : {}),
	};
}

export async function readProviderCandidateBytes(input: ProviderCandidate) {
	const chunks: Uint8Array[] = [];
	const size = await consumeProviderCandidate(input, (chunk) => chunks.push(chunk));
	const body = Buffer.concat(chunks, size);
	return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
}

/** No bytes become visible before matching the detector's complete source identity. */
export async function readProviderOriginalBytes(input: {
	url: string;
	checksum: string;
	bytes: number;
	mimeType: string;
	allowedHosts: string[];
	watermark?: boolean;
}) {
	if (
		!Number.isSafeInteger(input.bytes) ||
		input.bytes < 1 ||
		input.bytes > IMAGE_MAX_BYTES ||
		!/^[a-f0-9]{64}$/i.test(input.checksum)
	)
		throw new Error("ORIGINAL_IDENTITY_INVALID");
	const body = new Uint8Array(input.bytes);
	const hash = createHash("sha256");
	const size = await consumeProviderCandidate(input, (chunk, offset) => {
		if (offset + chunk.length > input.bytes) throw new Error("ORIGINAL_IDENTITY_CHANGED");
		body.set(chunk, offset);
		hash.update(chunk);
	});
	if (size !== input.bytes || hash.digest("hex") !== input.checksum)
		throw new Error("ORIGINAL_IDENTITY_CHANGED");
	return body;
}
