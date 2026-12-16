import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";

import {
	createCloudflareImagesProcessor,
	type CloudflareImagesBinding,
	type CloudflareImagesTransformer,
} from "./cloudflare-images";

function stream(bytes: Uint8Array = new Uint8Array([1, 2, 3])): ReadableStream<Uint8Array> {
	return new Blob([Uint8Array.from(bytes)]).stream();
}

function bindingDouble(
	options: {
		metadata?: { format: string; width?: number; height?: number; fileSize?: number };
		outputType?: string;
		result?: Uint8Array;
		failure?: Error;
	} = {},
) {
	const draws: Array<{
		image: CloudflareImagesTransformer | ReadableStream<Uint8Array>;
		options: unknown;
	}> = [];
	const transforms: unknown[] = [];
	const inputBytes: Promise<Uint8Array>[] = [];
	const outputs: unknown[] = [];
	const transformer: CloudflareImagesTransformer = {
		transform(input) {
			transforms.push(input);
			return transformer;
		},
		draw(image, drawOptions) {
			draws.push({ image, options: drawOptions });
			return transformer;
		},
		async output(input) {
			outputs.push(input);
			await Promise.all(inputBytes);
			if (options.failure) throw options.failure;
			return {
				contentType: () => options.outputType ?? input.format,
				image: () => stream(options.result ?? new Uint8Array([7, 8, 9])),
			};
		},
	};
	const binding: CloudflareImagesBinding = {
		async info(source) {
			await new Response(source).arrayBuffer();
			return options.metadata ?? { format: "image/png", width: 640, height: 400, fileSize: 3 };
		},
		input(source) {
			inputBytes.push(new Response(source).bytes());
			return transformer;
		},
	};
	return { binding, draws, transforms, inputBytes, outputs };
}

describe("Cloudflare Images processor", () => {
	it("uses the locally selected smaller geometry without a separate Images info request", async () => {
		const fake = bindingDouble();
		const info = vi.spyOn(fake.binding, "info");
		const output = await createCloudflareImagesProcessor(fake.binding).moderationJpeg!(stream(), {
			contentLength: 3,
			targetSide: 512,
		});
		await new Response(output).arrayBuffer();
		expect(fake.transforms).toEqual([
			{ width: 512, height: 512, fit: "pad", background: "#ffffff" },
		]);
		expect(info).not.toHaveBeenCalled();
	});
	it("prepares a padded static JPEG for SeeAPI 2.0", async () => {
		const fake = bindingDouble();
		const output = await createCloudflareImagesProcessor(fake.binding).moderationJpeg!(stream(), {
			contentLength: 3,
		});
		await new Response(output).arrayBuffer();
		expect(fake.transforms).toEqual([
			{ width: 1568, height: 1568, fit: "pad", background: "#ffffff" },
		]);
		expect(fake.outputs).toEqual([{ format: "image/jpeg", quality: 85, anim: false }]);
	});
	it("uses a remote transform above the binding limit after the source is validated", async () => {
		let validated = false;
		const source = stream().pipeThrough(
			new TransformStream({
				flush() {
					validated = true;
				},
			}),
		);
		const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			expect(validated).toBe(true);
			return new Response(new Uint8Array([255, 216, 255]), {
				headers: { "content-type": "image/jpeg" },
			});
		});
		try {
			const fake = bindingDouble();
			const output = await createCloudflareImagesProcessor(fake.binding).moderationJpeg!(source, {
				contentLength: 20_000_001,
				sourceUrl: "https://private.test/immutable",
			});
			await new Response(output).arrayBuffer();
			expect(fetcher).toHaveBeenCalledWith(
				"https://private.test/immutable",
				expect.objectContaining({
					redirect: "manual",
					cf: {
						image: {
							width: 1568,
							height: 1568,
							fit: "pad",
							background: "#ffffff",
							format: "jpeg",
							quality: 85,
							anim: false,
							metadata: "none",
						},
					},
				}),
			);
			expect(fake.inputBytes).toEqual([]);
		} finally {
			fetcher.mockRestore();
		}
	});
	it("keeps EzImageAI lettering proportional on an extreme panoramic image", async () => {
		const bytes = await sharp({
			create: { width: 12_000, height: 64, channels: 3, background: "#202020" },
		})
			.png()
			.toBuffer();
		const processor = createCloudflareImagesProcessor(rasterizingBindingDouble());
		const output = await processor.watermark(stream(bytes), {
			width: 12_000,
			height: 64,
			contentType: "image/png",
		});
		const pixels = await sharp(Buffer.from(await new Response(output).arrayBuffer()))
			.raw()
			.toBuffer({ resolveWithObject: true });
		let firstWhite = pixels.info.width;
		let lastWhite = 0;
		for (let offset = 0; offset < pixels.data.length; offset += pixels.info.channels) {
			if (
				pixels.data[offset]! > 245 &&
				pixels.data[offset + 1]! > 245 &&
				pixels.data[offset + 2]! > 245
			) {
				const x = (offset / pixels.info.channels) % pixels.info.width;
				firstWhite = Math.min(firstWhite, x);
				lastWhite = Math.max(lastWhite, x);
			}
		}
		expect(lastWhite - firstWhite).toBeGreaterThan(20);
		expect(lastWhite - firstWhite).toBeLessThan(180);
	});

	it("marks only the expected corner of a 1K guest image, including the lettering", async () => {
		const bytes = await sharp({
			create: { width: 1024, height: 1024, channels: 3, background: "#808080" },
		})
			.png()
			.toBuffer();
		const processor = createCloudflareImagesProcessor(rasterizingBindingDouble());
		const output = await processor.watermark(stream(bytes), {
			width: 1024,
			height: 1024,
			contentType: "image/png",
			contentLength: bytes.length,
		});
		const { data, info } = await sharp(await new Response(output).arrayBuffer())
			.removeAlpha()
			.raw()
			.toBuffer({ resolveWithObject: true });
		expect(info).toMatchObject({ width: 1024, height: 1024, channels: 3 });
		let outside = 0,
			dark = 0,
			white = 0;
		for (let i = 0; i < data.length; i += 3) {
			const x = (i / 3) % 1024,
				y = Math.floor(i / 3072);
			if (x < 752 || x >= 998 || y < 924 || y >= 998) {
				if (data[i] !== 128 || data[i + 1] !== 128 || data[i + 2] !== 128) outside++;
			} else if (data[i]! < 80) dark++;
			else if (data[i]! > 245) white++;
		}
		expect(outside).toBe(0);
		expect(dark).toBeGreaterThan(10_000);
		expect(white).toBeGreaterThan(500);
	});

	it.each([false, true])(
		"compares the complete output across different chunk boundaries (modified=%s)",
		async (modified) => {
			const bytes = new Uint8Array(16384).fill(9);
			const result = bytes.slice();
			if (modified) result[result.length - 1] = 22;
			const { binding } = bindingDouble({ result });
			const source = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes.subarray(0, 237));
					controller.enqueue(bytes.subarray(237));
					controller.close();
				},
			});
			const output = await createCloudflareImagesProcessor(binding).watermark(source, {
				width: 1024,
				height: 1024,
				contentType: "image/png",
				contentLength: bytes.length,
			});
			const body = new Response(output).bytes();
			if (modified) expect((await body).at(-1)).toBe(22);
			else await expect(body).rejects.toMatchObject({ code: "GUEST_WATERMARK_UNCHANGED" });
		},
	);

	it("inspects private bytes without creating a transformation", async () => {
		const fake = bindingDouble();
		const processor = createCloudflareImagesProcessor(fake.binding);
		await expect(processor.inspect(stream(), "image/png", { contentLength: 3 })).resolves.toEqual({
			width: 640,
			height: 400,
		});
		expect(fake.outputs).toEqual([]);
		expect(fake.inputBytes).toEqual([]);
	});

	it.each(["image/jpeg", "image/png", "image/webp"] as const)(
		"draws the EzImageAI plate and lettering using private byte streams and returns %s",
		async (contentType) => {
			const fake = bindingDouble();
			const processor = createCloudflareImagesProcessor(fake.binding);
			const output = await processor.watermark(stream(), {
				width: 640,
				height: 400,
				contentType,
				contentLength: 3,
			});
			expect([...(await new Response(output).bytes())]).toEqual([7, 8, 9]);
			expect(fake.draws).toHaveLength(2);
			expect(fake.draws[0]?.options).toEqual({ left: 476, top: 344, composite: "over" });
			expect(fake.transforms[0]).toEqual({ width: 154, height: 46, fit: "squeeze" });
			expect(fake.outputs).toEqual([
				{
					format: contentType,
					anim: false,
					...(contentType === "image/png" ? {} : { quality: 90 }),
				},
			]);
			const sources = await Promise.all(fake.inputBytes);
			const overlay = sources.find((bytes) => bytes.length > 3);
			expect(overlay).toBeDefined();
			const pixels = await sharp(overlay).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
			expect(pixels.info.channels).toBe(4);
			expect(pixels.data[3]).toBe(0);
			const lettering = await sharp(sources[1]).raw().toBuffer();
			expect([...lettering].some((channel) => channel >= 250)).toBe(true);
		},
	);

	it.each([
		{
			format: "image/jpeg",
			width: 640,
			height: 400,
			fileSize: 3,
			code: "OUTPUT_MEDIA_TYPE_MISMATCH",
		},
		{ format: "image/svg+xml", code: "OUTPUT_MEDIA_TYPE_MISMATCH" },
		{
			format: "image/png",
			width: 12_001,
			height: 64,
			fileSize: 3,
			code: "CLOUDFLARE_IMAGES_DIMENSIONS_EXCEEDED",
		},
		{
			format: "image/png",
			width: 10_001,
			height: 10_000,
			fileSize: 3,
			code: "CLOUDFLARE_IMAGES_DIMENSIONS_EXCEEDED",
		},
		{
			format: "image/png",
			width: 640,
			height: 400,
			fileSize: 20_000_001,
			code: "CLOUDFLARE_IMAGES_SIZE_EXCEEDED",
		},
		{
			format: "image/png",
			width: 63,
			height: 64,
			fileSize: 3,
			code: "GUEST_WATERMARK_DIMENSIONS_INVALID",
		},
	])("rejects incompatible inspected metadata: $code", async ({ code, ...metadata }) => {
		const fake = bindingDouble({ metadata });
		await expect(
			createCloudflareImagesProcessor(fake.binding).inspect(stream(), "image/png"),
		).rejects.toMatchObject({ code, retryable: false, stage: "TRANSFER" });
		expect(fake.outputs).toEqual([]);
	});

	it("rejects known over-limit inputs before requesting a paid transformation", async () => {
		const fake = bindingDouble();
		await expect(
			createCloudflareImagesProcessor(fake.binding).watermark(stream(), {
				width: 640,
				height: 400,
				contentType: "image/png",
				contentLength: 20_000_001,
			}),
		).rejects.toMatchObject({ code: "CLOUDFLARE_IMAGES_SIZE_EXCEEDED" });
		expect(fake.outputs).toEqual([]);
	});

	it("rejects a stream that exceeds its declared private-object size", async () => {
		const fake = bindingDouble();
		await expect(
			createCloudflareImagesProcessor(fake.binding).watermark(stream(), {
				width: 640,
				height: 400,
				contentType: "image/png",
				contentLength: 2,
			}),
		).rejects.toMatchObject({ code: "IMAGE_PROCESSOR_SOURCE_SIZE_MISMATCH" });
	});

	it("cancels an unknown-length stream when it exceeds the Images input limit", async () => {
		const cancel = vi.fn();
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(1_000_000));
			},
			cancel,
		});
		const fake = bindingDouble();
		await expect(
			createCloudflareImagesProcessor(fake.binding).inspect(source, "image/png"),
		).rejects.toMatchObject({ code: "CLOUDFLARE_IMAGES_SIZE_EXCEEDED" });
		expect(cancel).toHaveBeenCalled();
	});

	it("propagates provider failure without returning the original stream", async () => {
		const failure = new Error("Images unavailable");
		const fake = bindingDouble({ failure });
		await expect(
			createCloudflareImagesProcessor(fake.binding).watermark(stream(), {
				width: 640,
				height: 400,
				contentType: "image/png",
			}),
		).rejects.toBe(failure);
	});

	it("rejects an output whose type differs from the reserved final object", async () => {
		const fake = bindingDouble({ outputType: "image/jpeg" });
		await expect(
			createCloudflareImagesProcessor(fake.binding).watermark(stream(), {
				width: 640,
				height: 400,
				contentType: "image/png",
			}),
		).rejects.toMatchObject({ code: "OUTPUT_MEDIA_TYPE_MISMATCH" });
	});
});

// This external binding double rasterizes only the documented operations used
// by our adapter, so assertions inspect output pixels instead of call counts.
function rasterizingBindingDouble(): CloudflareImagesBinding {
	type RasterHandle = CloudflareImagesTransformer & { render(): Promise<Buffer> };
	return {
		async info(source) {
			const bytes = Buffer.from(await new Response(source).arrayBuffer());
			const metadata = await sharp(bytes).metadata();
			return {
				format: `image/${metadata.format}`,
				width: metadata.width,
				height: metadata.height,
				fileSize: bytes.length,
			};
		},
		input(source) {
			const bytes = new Response(source).arrayBuffer();
			let dimensions: { width: number; height: number } | undefined;
			const layers: Array<{ image: RasterHandle; left: number; top: number }> = [];
			const handle: RasterHandle = {
				transform(options) {
					dimensions = options;
					return handle;
				},
				draw(image, options) {
					layers.push({ image: image as RasterHandle, left: options.left, top: options.top });
					return handle;
				},
				async render() {
					let image = sharp(Buffer.from(await bytes));
					if (dimensions)
						image = image.resize(dimensions.width, dimensions.height, { fit: "fill" });
					let current = await image.png().toBuffer();
					for (const layer of layers) {
						current = await sharp(current)
							.composite([{ input: await layer.image.render(), left: layer.left, top: layer.top }])
							.png()
							.toBuffer();
					}
					return current;
				},
				async output(options) {
					const output = await handle.render();
					return { contentType: () => options.format, image: () => stream(output) };
				},
			};
			return handle;
		},
	};
}
