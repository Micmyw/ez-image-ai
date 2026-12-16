import { createHash, type Hash } from "node:crypto";

import { checkedMediaStream, mediaByteReader } from "../lib/media-byte-reader";
import { assertGuestImageDimensions, guestWatermarkGeometry } from "./geometry";
import { ImageProcessingError, type ImageContentType, type ImageProcessor } from "./types";
import { GUEST_WATERMARK_PNG, GUEST_WATERMARK_TEXT } from "./watermark-assets";

// The binding has a tighter input limit than the existing 25 MiB storage limit.
// Use decimal MB conservatively; no resize, paid-service or Container fallback.
export const CLOUDFLARE_IMAGES_MAX_INPUT_BYTES = 20_000_000;
export const CLOUDFLARE_IMAGES_MAX_DIMENSION = 12_000;
export const CLOUDFLARE_IMAGES_MAX_PIXELS = 100_000_000;

export interface CloudflareImagesTransformer {
	transform(options: {
		width: number;
		height: number;
		fit: "squeeze" | "pad";
		background?: string;
	}): CloudflareImagesTransformer;
	draw(
		image: ReadableStream<Uint8Array> | CloudflareImagesTransformer,
		options: { left: number; top: number; composite: "over" },
	): CloudflareImagesTransformer;
	output(options: { format: ImageContentType; quality?: number; anim: false }): Promise<{
		contentType(): string;
		image(): ReadableStream<Uint8Array>;
	}>;
}

export interface CloudflareImagesBinding {
	info(
		source: ReadableStream<Uint8Array>,
	): Promise<{ format: string; fileSize?: number; width?: number; height?: number }>;
	input(source: ReadableStream<Uint8Array>): CloudflareImagesTransformer;
}

export function createCloudflareImagesProcessor(binding: CloudflareImagesBinding): ImageProcessor {
	return {
		key: "cloudflare-images",
		async moderationJpeg(source, options) {
			const side = options.targetSide ?? 1568;
			const geometry = { width: side, height: side, fit: "pad" as const, background: "#ffffff" };
			// The binding accepts 20 MB. Remote transformations accept the existing
			// 25 MiB media limit, using a signed URL for the same immutable object.
			if ((options.contentLength ?? 0) > CLOUDFLARE_IMAGES_MAX_INPUT_BYTES) {
				if (!options.sourceUrl) throw new ImageProcessingError("IMAGE_MODERATION_SOURCE_INVALID");
				const reader = source.getReader();
				try {
					while (!(await reader.read()).done) {
						// Finish the caller's byte-count and checksum validation before fetching.
					}
				} finally {
					await reader.cancel().catch(() => undefined);
					reader.releaseLock();
				}
				const request: RequestInit & {
					cf: {
						image: typeof geometry & {
							format: "jpeg";
							quality: number;
							anim: false;
							metadata: "none";
						};
					};
				} = {
					redirect: "manual",
					signal: AbortSignal.timeout(30_000),
					cf: {
						image: { ...geometry, format: "jpeg", quality: 85, anim: false, metadata: "none" },
					},
				};
				const response = await fetch(options.sourceUrl, request);
				if (
					!response.ok ||
					!response.body ||
					response.headers.get("content-type") !== "image/jpeg"
				) {
					await response.body?.cancel().catch(() => undefined);
					throw new ImageProcessingError("IMAGE_MODERATION_PREPARATION_FAILED");
				}
				return response.body;
			}
			const bounded = boundedImageSource(source, options.contentLength);
			try {
				const output = await binding
					.input(bounded)
					.transform(geometry)
					.output({ format: "image/jpeg", quality: 85, anim: false });
				const image = output.image();
				if (output.contentType() !== "image/jpeg") {
					await image.cancel().catch(() => undefined);
					throw new ImageProcessingError("OUTPUT_MEDIA_TYPE_MISMATCH");
				}
				return image;
			} catch (error) {
				if (!bounded.locked) await bounded.cancel().catch(() => undefined);
				throw error;
			}
		},
		async validateDecoded(source, contentType, options) {
			const bounded = boundedImageSource(source, options.contentLength);
			try {
				const output = await binding.input(bounded).output({ format: contentType, anim: false });
				const reader = mediaByteReader(output.image());
				let bytes = 0;
				try {
					for (;;) {
						const result = await reader.read();
						if (result.done) break;
						bytes += result.value.byteLength;
						if (bytes > CLOUDFLARE_IMAGES_MAX_INPUT_BYTES)
							throw new ImageProcessingError("CLOUDFLARE_IMAGES_SIZE_EXCEEDED");
					}
					if (!bytes || output.contentType() !== contentType)
						throw new ImageProcessingError("OUTPUT_MEDIA_TYPE_MISMATCH");
				} finally {
					await reader.cancel().catch(() => undefined);
					reader.releaseLock();
				}
			} finally {
				if (!bounded.locked) await bounded.cancel().catch(() => undefined);
			}
		},
		async normalizePng(source, options) {
			const bounded = boundedImageSource(source, options.contentLength);
			try {
				const output = await binding.input(bounded).output({ format: "image/png", anim: false });
				const image = output.image();
				if (output.contentType() !== "image/png") {
					await image.cancel();
					throw new ImageProcessingError("OUTPUT_MEDIA_TYPE_MISMATCH");
				}
				return image;
			} catch (error) {
				if (!bounded.locked) await bounded.cancel().catch(() => undefined);
				throw error;
			}
		},
		async inspect(source, contentType, options) {
			const bounded = boundedImageSource(source, options?.contentLength);
			try {
				const metadata = await binding.info(bounded);
				if (
					metadata.format !== contentType ||
					metadata.width === undefined ||
					metadata.height === undefined
				) {
					throw new ImageProcessingError("OUTPUT_MEDIA_TYPE_MISMATCH");
				}
				assertCloudflareImageDimensions(metadata.width, metadata.height);
				assertInputBytes(metadata.fileSize);
				return { width: metadata.width, height: metadata.height };
			} finally {
				if (!bounded.locked) await bounded.cancel().catch(() => undefined);
			}
		},
		async watermark(source, options) {
			assertCloudflareImageDimensions(options.width, options.height);
			const original: SourceIdentity = { hash: createHash("sha256") };
			const bounded = boundedImageSource(source, options.contentLength, original);
			try {
				const geometry = guestWatermarkGeometry(options.width, options.height);
				const overlay = binding.input(watermarkBytes("plate")).transform({
					width: geometry.plateWidth,
					height: geometry.plateHeight,
					fit: "squeeze",
				});
				// Scale lettering uniformly: a short panoramic image has a wide plate
				// but must retain the same font size as the original Sharp design.
				const textWidth = Math.max(
					1,
					Math.round(
						(GUEST_WATERMARK_TEXT.width * geometry.fontSize) / GUEST_WATERMARK_TEXT.fontSize,
					),
				);
				const textHeight = Math.max(
					1,
					Math.round(
						(GUEST_WATERMARK_TEXT.height * geometry.fontSize) / GUEST_WATERMARK_TEXT.fontSize,
					),
				);
				const text = binding
					.input(watermarkBytes("text"))
					.transform({ width: textWidth, height: textHeight, fit: "squeeze" });
				const output = await binding
					.input(bounded)
					.draw(overlay, { left: geometry.left, top: geometry.top, composite: "over" })
					.draw(text, {
						left: geometry.left + Math.round((geometry.plateWidth - textWidth) / 2),
						top: geometry.top + Math.round(geometry.plateHeight * 0.52 - textHeight / 2),
						composite: "over",
					})
					.output({
						format: options.contentType,
						anim: false,
						...(options.contentType === "image/png" ? {} : { quality: 90 }),
					});
				const image = output.image();
				if (output.contentType() !== options.contentType) {
					await image.cancel().catch(() => undefined);
					throw new ImageProcessingError("OUTPUT_MEDIA_TYPE_MISMATCH");
				}
				// Consumers must finish the stream before delivery or multipart commit.
				// A service that ignored draw() can return the exact clean input.
				const marked = createHash("sha256");
				return checkedMediaStream(
					image,
					(chunk) => marked.update(chunk),
					() => {
						if (!original.digest)
							throw new ImageProcessingError("IMAGE_PROCESSOR_SOURCE_SIZE_MISMATCH");
						if (marked.digest().equals(original.digest))
							throw new ImageProcessingError("GUEST_WATERMARK_UNCHANGED");
					},
				);
			} catch (error) {
				if (!bounded.locked) await bounded.cancel().catch(() => undefined);
				throw error;
			}
		},
	};
}

function assertCloudflareImageDimensions(width: number, height: number): void {
	assertGuestImageDimensions(width, height);
	if (
		width > CLOUDFLARE_IMAGES_MAX_DIMENSION ||
		height > CLOUDFLARE_IMAGES_MAX_DIMENSION ||
		width * height > CLOUDFLARE_IMAGES_MAX_PIXELS
	) {
		throw new ImageProcessingError("CLOUDFLARE_IMAGES_DIMENSIONS_EXCEEDED");
	}
}

function assertInputBytes(bytes: number | undefined): asserts bytes is number {
	if (
		!Number.isSafeInteger(bytes) ||
		!bytes ||
		bytes < 0 ||
		bytes > CLOUDFLARE_IMAGES_MAX_INPUT_BYTES
	) {
		throw new ImageProcessingError("CLOUDFLARE_IMAGES_SIZE_EXCEEDED");
	}
}

type SourceIdentity = { hash: Hash; digest?: Buffer };

function boundedImageSource(
	source: ReadableStream<Uint8Array>,
	contentLength?: number,
	identity?: SourceIdentity,
): ReadableStream<Uint8Array> {
	if (contentLength !== undefined) assertInputBytes(contentLength);
	return checkedMediaStream(
		source,
		(chunk, bytes) => {
			if (bytes > CLOUDFLARE_IMAGES_MAX_INPUT_BYTES)
				throw new ImageProcessingError("CLOUDFLARE_IMAGES_SIZE_EXCEEDED");
			if (contentLength !== undefined && bytes > contentLength)
				throw new ImageProcessingError("IMAGE_PROCESSOR_SOURCE_SIZE_MISMATCH");
			identity?.hash.update(chunk);
		},
		(bytes) => {
			assertInputBytes(bytes);
			if (contentLength !== undefined && bytes !== contentLength)
				throw new ImageProcessingError("IMAGE_PROCESSOR_SOURCE_SIZE_MISMATCH");
			if (identity) identity.digest = identity.hash.digest();
		},
	);
}

function watermarkBytes(part: keyof typeof GUEST_WATERMARK_PNG): ReadableStream<Uint8Array> {
	const bytes = Buffer.from(GUEST_WATERMARK_PNG[part], "base64");
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}
