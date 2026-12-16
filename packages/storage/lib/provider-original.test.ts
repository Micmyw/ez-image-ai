import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ open: vi.fn(), archived: vi.fn() }));
vi.mock("./stream-copy", async () => ({
	...(await vi.importActual<typeof import("./stream-copy")>("./stream-copy")),
	openInspectedRemoteReader: mocks.open,
}));
vi.mock("../provider/s3", async () => ({
	...(await vi.importActual<typeof import("../provider/s3")>("../provider/s3")),
	readArchivedMediaStream: mocks.archived,
}));
import { runWithImageProcessor } from "../image-processing/context";
import { createSharpImageProcessor } from "../image-processing/sharp";
import { prepareProviderImageModeration } from "./image-moderation-input";
import { IMAGE_MAX_BYTES } from "./media-signatures";
import {
	readProviderOriginalBytes,
	readProviderCandidateBytes,
	readProviderCandidateIdentity,
} from "./provider-original-bytes";
const input = {
	url: "https://cdn.test/image.png",
	mimeType: "image/png",
	allowedHosts: ["cdn.test"],
};
async function fixture() {
	const bytes = await sharp({
		create: { width: 160, height: 160, channels: 3, background: "#abcdef" },
	})
		.png()
		.toBuffer();
	mocks.open.mockImplementation(async () => ({
		contentType: "image/png",
		stream: Readable.from([bytes]),
		headers: { "content-length": String(bytes.length) },
	}));
	return bytes;
}
describe("provider original identity and review preparation", () => {
	it.each(["identity", "watermark", "moderation"])(
		"reads a Worker source once for %s",
		async (action) => {
			const bytes = await fixture();
			const chunks = [bytes.subarray(0, 8), bytes.subarray(8, 24), bytes.subarray(24)];
			const stream = { read: vi.fn(async () => chunks.shift() ?? null), cancel: vi.fn() };
			mocks.open.mockClear().mockResolvedValueOnce({
				contentType: input.mimeType,
				headers: { "content-length": String(bytes.length) },
				stream,
			});
			const result = await runWithImageProcessor(createSharpImageProcessor(), () =>
				action === "moderation"
					? prepareProviderImageModeration(input)
					: readProviderCandidateIdentity({
							...input,
							watermark: action === "watermark",
							captureForArchive: true,
						}),
			);
			const checksum = createHash("sha256").update(bytes).digest("hex");
			if (action === "watermark") expect(result.checksum).not.toBe(checksum);
			else expect(result.checksum).toBe(checksum);
			expect(mocks.open).toHaveBeenCalledOnce();
			expect(stream.read).toHaveBeenCalledTimes(4);
			expect(stream.cancel).toHaveBeenCalledOnce();
		},
	);

	it("discards a partly captured original when the transfer fails after inspection", async () => {
		const bytes = await fixture();
		const stream = {
			read: vi.fn().mockResolvedValueOnce(bytes).mockRejectedValueOnce(new Error("timeout")),
			cancel: vi.fn(),
		};
		mocks.open.mockResolvedValueOnce({
			contentType: input.mimeType,
			headers: { "content-length": String(bytes.length) },
			stream,
		});
		await expect(
			readProviderCandidateIdentity({ ...input, captureForArchive: true }),
		).rejects.toThrow("timeout");
		expect(stream.cancel).toHaveBeenCalledOnce();
	});
	it.each(["png", "jpeg", "webp"] as const)(
		"streams a split %s header to the guest decoder without a separate inspection",
		async (format) => {
			const bytes = await sharp({
				create: { width: 512, height: 384, channels: 3, background: "#abcdef" },
			})
				.toFormat(format)
				.toBuffer();
			const mimeType = `image/${format}`;
			const processor = createSharpImageProcessor();
			const inspect = vi.spyOn(processor, "inspect");
			const watermark = vi.spyOn(processor, "watermark");
			const stream = Readable.from([bytes.subarray(0, 9), bytes.subarray(9)]);
			mocks.open.mockResolvedValueOnce({ contentType: mimeType, stream, headers: {} });
			const marked = await runWithImageProcessor(processor, () =>
				readProviderCandidateBytes({ ...input, mimeType, watermark: true }),
			);
			expect(inspect).not.toHaveBeenCalled();
			expect(watermark).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					width: 512,
					height: 384,
					contentType: mimeType,
				}),
			);
			expect(await sharp(marked).metadata()).toMatchObject({ width: 512, height: 384, format });
			expect(bytes.equals(marked)).toBe(false);
			expect(stream.destroyed).toBe(true);
		},
	);

	it("lets the decoder resolve a long JPEG header without fetching the original twice", async () => {
		const jpeg = await sharp({
			create: { width: 512, height: 384, channels: 3, background: "#abcdef" },
		})
			.jpeg()
			.toBuffer();
		const segment = Buffer.concat([Buffer.from([255, 226, 255, 255]), Buffer.alloc(65533)]);
		const bytes = Buffer.concat([jpeg.subarray(0, 2), ...Array(5).fill(segment), jpeg.subarray(2)]);
		const processor = createSharpImageProcessor();
		const inspect = vi.spyOn(processor, "inspect");
		const mimeType = "image/jpeg";
		mocks.open.mockClear().mockResolvedValueOnce({
			contentType: mimeType,
			stream: Readable.from([bytes]),
			headers: { "content-length": String(bytes.length) },
		});
		const marked = await runWithImageProcessor(processor, () =>
			readProviderCandidateBytes({ ...input, mimeType, watermark: true }),
		);
		expect(await sharp(marked).metadata()).toMatchObject({
			width: 512,
			height: 384,
			format: "jpeg",
		});
		expect(inspect).toHaveBeenCalledOnce();
		expect(mocks.open).toHaveBeenCalledOnce();
	});

	it.each([
		[2 * 1024 * 1024, 8, true],
		[2 * 1024 * 1024 + 1, 8, false],
		[513, 513, false],
	] as const)(
		"bounds reusable output to complete small images (%i bytes, %i chunks)",
		async (size, count, reusable) => {
			const bytes = Buffer.alloc(size, 42);
			const chunks = Array.from({ length: count }, (_, i) =>
				bytes.subarray(Math.floor((size * i) / count), Math.floor((size * (i + 1)) / count)),
			);
			mocks.open.mockResolvedValueOnce({
				contentType: input.mimeType,
				headers: {},
				stream: Readable.from(chunks),
			});
			const result = await readProviderCandidateIdentity({ ...input, captureForArchive: true });
			expect(result.bytes).toBe(size);
			expect(result.checksum).toBe(createHash("sha256").update(bytes).digest("hex"));
			if (reusable) expect(result.body?.equals(bytes)).toBe(true);
			else expect(result.body).toBeUndefined();
		},
	);
	it.each([3_152_409, 4 * 1024 * 1024, 4 * 1024 * 1024 + 1])(
		"captures a known-length original without retaining its %i bytes of input chunks",
		async (size) => {
			const expected = Buffer.alloc(size);
			const block = Buffer.alloc(4096);
			function* blocks() {
				for (let offset = 0; offset < size; offset += block.length) {
					block.fill((offset / block.length) % 251);
					const bytes = block.subarray(0, size - offset);
					expected.set(bytes, offset);
					yield bytes;
				}
			}
			const stream = Readable.from(blocks(), { highWaterMark: 0 });
			mocks.open.mockResolvedValueOnce({
				contentType: input.mimeType,
				headers: { "content-length": String(size) },
				stream,
			});
			const result = await readProviderCandidateIdentity({ ...input, captureForArchive: true });
			expect(stream.destroyed).toBe(true);
			expect(result.checksum).toBe(createHash("sha256").update(expected).digest("hex"));
			if (size <= 4 * 1024 * 1024) expect(result.body?.equals(expected)).toBe(true);
			else expect(result.body).toBeUndefined();
		},
	);
	it.each([3_588_029, 5 * 1024 * 1024, 5 * 1024 * 1024 + 1])(
		"bounds guest capture on the marked output length (%i bytes)",
		async (size) => {
			await fixture();
			const processor = createSharpImageProcessor();
			const marked = Buffer.alloc(size, 42);
			vi.spyOn(processor, "watermark").mockImplementation(async (source) => {
				await new Response(source).arrayBuffer();
				// Images returned 877 parts for a 3,588,029 byte watermarked PNG.
				let offset = 0;
				return new ReadableStream<Uint8Array>({
					pull(controller) {
						const part = marked.subarray(offset, offset + 4096);
						offset += part.length;
						controller.enqueue(part);
						if (offset === marked.length) controller.close();
					},
				});
			});
			const onLargeSource = vi.fn();
			const result = await runWithImageProcessor(processor, () =>
				readProviderCandidateIdentity({
					...input,
					watermark: true,
					captureForArchive: true,
					onLargeSource,
				}),
			);
			expect(result.bytes).toBe(size);
			expect(result.checksum).toBe(createHash("sha256").update(marked).digest("hex"));
			expect(onLargeSource).toHaveBeenCalledTimes(Number(size > 5 * 1024 * 1024));
			if (size <= 5 * 1024 * 1024) expect(result.body?.equals(marked)).toBe(true);
			else expect(result.body).toBeUndefined();
		},
	);
	it("releases a waiting preview at large source headers without trusting them as an identity", async () => {
		const onLargeSource = vi.fn();
		const bytes = await fixture();
		const stream = Readable.from(
			(function* () {
				expect(onLargeSource).toHaveBeenCalledOnce();
				yield bytes;
			})(),
		);
		mocks.open.mockResolvedValueOnce({
			contentType: input.mimeType,
			stream,
			headers: { "content-length": String(6 * 1024 * 1024) },
		});
		await expect(
			readProviderCandidateIdentity({
				...input,
				watermark: true,
				captureForArchive: true,
				onLargeSource,
			}),
		).rejects.toThrow("ORIGINAL_IDENTITY_CHANGED");
		expect(onLargeSource).toHaveBeenCalledOnce();
		expect(stream.destroyed).toBe(true);
	});
	it("hashes the exact maximum-length stream once without retaining the chunks", async () => {
		const block = Buffer.alloc(64 * 1024);
		const expected = createHash("sha256");
		function* blocks() {
			for (let i = 0; i < IMAGE_MAX_BYTES / block.length; i++) {
				block.fill(i % 256);
				expected.update(block);
				yield block;
			}
		}
		const source = {
			contentType: "image/png" as const,
			stream: Readable.from(blocks(), { highWaterMark: 0 }),
			headers: { "content-length": String(IMAGE_MAX_BYTES) },
			url: new URL(input.url),
			status: 200,
		};
		mocks.open.mockClear();
		const result = await readProviderCandidateIdentity({ ...input, source });
		expect(result).toEqual({ bytes: IMAGE_MAX_BYTES, checksum: expected.digest("hex") });
		expect(mocks.open).not.toHaveBeenCalled();
		expect(source.stream.destroyed).toBe(true);
	});

	it.each([
		["empty", [], undefined, "image/png", "ORIGINAL_IDENTITY_INVALID"],
		["truncated", [Buffer.alloc(1)], "2", "image/png", "ORIGINAL_IDENTITY_CHANGED"],
		["misdeclared", [Buffer.alloc(2)], "1", "image/png", "ORIGINAL_IDENTITY_CHANGED"],
		["invalid length", [Buffer.alloc(1)], "NaN", "image/png", "ORIGINAL_IDENTITY_CHANGED"],
		["scientific length", [Buffer.alloc(1)], "1e0", "image/png", "ORIGINAL_IDENTITY_CHANGED"],
		["fractional length", [Buffer.alloc(1)], "1.5", "image/png", "ORIGINAL_IDENTITY_CHANGED"],
		["wrong type", [Buffer.alloc(1)], "1", "image/jpeg", "ORIGINAL_IDENTITY_CHANGED"],
		[
			"too large",
			[Buffer.alloc(1)],
			String(IMAGE_MAX_BYTES + 1),
			"image/png",
			"ORIGINAL_SIZE_EXCEEDED",
		],
		[
			"unbounded",
			Array(26).fill(Buffer.alloc(1024 * 1024)),
			undefined,
			"image/png",
			"ORIGINAL_SIZE_EXCEEDED",
		],
	] as const)(
		"rejects a %s candidate and closes the source",
		async (_, chunks, declared, contentType, code) => {
			const stream = Readable.from(chunks);
			mocks.open.mockResolvedValueOnce({
				contentType,
				headers: { "content-length": declared },
				stream,
			});
			await expect(
				readProviderCandidateIdentity({ ...input, captureForArchive: true }),
			).rejects.toThrow(code);
			expect(stream.destroyed).toBe(true);
		},
	);

	it.each([false, true])(
		"reuses the inspected stream for review (guest watermark=%s) without a second fetch",
		async (watermark) => {
			const body = await fixture();
			const source = {
				contentType: "image/png" as const,
				stream: Readable.from([body]),
				headers: { "content-length": String(body.length) },
				url: new URL(input.url),
				status: 200,
			};
			mocks.open.mockClear();
			const prepared = await runWithImageProcessor(createSharpImageProcessor(), () =>
				prepareProviderImageModeration({ ...input, source, watermark }),
			);
			expect(mocks.open).not.toHaveBeenCalled();
			expect(source.stream.destroyed).toBe(true);
			expect(
				await sharp(Buffer.from(prepared.assetUrl.split(",")[1]!, "base64")).metadata(),
			).toMatchObject({ format: "jpeg", width: 280, height: 280 });
			const served = await readProviderOriginalBytes({ ...input, ...prepared, watermark });
			expect(createHash("sha256").update(served).digest("hex")).toBe(prepared.checksum);
			expect(Buffer.from(served).equals(body)).toBe(!watermark);
		},
	);
	it("still rejects an incomplete reused stream before preparing an approved image", async () => {
		const body = await fixture();
		mocks.open.mockClear();
		await expect(
			prepareProviderImageModeration({
				...input,
				source: {
					contentType: "image/png",
					headers: { "content-length": String(body.length + 1) },
					stream: Readable.from([body]),
					url: new URL(input.url),
					status: 200,
				},
			}),
		).rejects.toThrow();
		expect(mocks.open).not.toHaveBeenCalled();
	});
	it("can re-review a matching archived original after the provider URL expires", async () => {
		const body = await fixture();
		const checksum = createHash("sha256").update(body).digest("hex");
		mocks.open.mockClear();
		mocks.open.mockRejectedValue(new Error("expired provider URL"));
		mocks.archived.mockResolvedValue({
			body: new Blob([body]).stream(),
			contentLength: body.length,
			contentType: "image/png",
			etag: '"archive"',
		});
		const prepared = await prepareProviderImageModeration({
			...input,
			checksum,
			archiveKey: "provider-original-v1/users/owner/assets/asset/original.png",
		});
		expect(prepared).toMatchObject({ checksum, bytes: body.length });
		expect(mocks.open).not.toHaveBeenCalled();
	});
	it("prepares SeeAPI from the provider bytes and serves the exact full image without storage", async () => {
		const body = await fixture();
		const prepared = await prepareProviderImageModeration(input);
		expect(prepared.checksum).toBe(createHash("sha256").update(body).digest("hex"));
		expect(prepared.bytes).toBe(body.length);
		const jpeg = Buffer.from(prepared.assetUrl.split(",")[1]!, "base64");
		expect(await sharp(jpeg).metadata()).toMatchObject({
			width: 280,
			height: 280,
			format: "jpeg",
		});
		expect(Buffer.from(await readProviderOriginalBytes({ ...input, ...prepared }))).toEqual(body);
		await expect(
			readProviderOriginalBytes({ ...input, ...prepared, checksum: "f".repeat(64) }),
		).rejects.toThrow("ORIGINAL_IDENTITY_CHANGED");
		await expect(
			readProviderOriginalBytes({ ...input, ...prepared, bytes: body.length - 1 }),
		).rejects.toThrow("ORIGINAL_IDENTITY_CHANGED");
	});
	it("reviews and delivers the same deterministic watermarked guest derivative without a clean staging object", async () => {
		const body = await fixture();
		await runWithImageProcessor(createSharpImageProcessor(), async () => {
			const prepared = await prepareProviderImageModeration({ ...input, watermark: true });
			expect(prepared.checksum).not.toBe(createHash("sha256").update(body).digest("hex"));
			const rendered = await readProviderOriginalBytes({ ...input, ...prepared, watermark: true });
			const archived = await readProviderCandidateBytes({ ...input, watermark: true });
			const identity = await readProviderCandidateIdentity({ ...input, watermark: true });
			expect(identity).toEqual({ bytes: rendered.length, checksum: prepared.checksum });
			const captured = await readProviderCandidateIdentity({
				...input,
				watermark: true,
				captureForArchive: true,
			});
			expect(captured.body?.equals(rendered)).toBe(true);
			expect(captured.body?.equals(body)).toBe(false);
			expect(rendered).toEqual(archived);
			expect(createHash("sha256").update(archived).digest("hex")).toBe(prepared.checksum);
		});
	});
	it("rejects incomplete downloads before moderation or exposure", async () => {
		const body = await fixture();
		mocks.open.mockImplementation(async () => ({
			contentType: "image/png",
			stream: Readable.from([body.subarray(0, body.length - 1)]),
			headers: { "content-length": String(body.length) },
		}));
		await expect(prepareProviderImageModeration(input)).rejects.toThrow();
		await expect(readProviderCandidateBytes({ ...input, watermark: true })).rejects.toThrow(
			"ORIGINAL_IDENTITY_CHANGED",
		);
	});
});
