import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";

import { readRasterHeader } from "./moderation-image-header";

describe("moderation image header", () => {
	it("uses a split image header and preserves every source byte exactly once", async () => {
		const bytes = await sharp({
			create: { width: 512, height: 320, channels: 3, background: "red" },
		})
			.png()
			.toBuffer();
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let offset = 0; offset < bytes.length; offset += 7)
					controller.enqueue(bytes.subarray(offset, offset + 7));
				controller.close();
			},
		});
		const prepared = await readRasterHeader(source);
		expect(prepared.side).toBe(512);
		expect(Buffer.from(await new Response(prepared.source).arrayBuffer())).toEqual(bytes);
		expect(source.locked).toBe(false);
	});
	it("falls back after a bounded header while retaining the remaining body", async () => {
		const bytes = new Uint8Array(300_000).fill(1);
		const source = new Blob([bytes]).stream();
		const prepared = await readRasterHeader(source);
		expect(prepared.side).toBe(1568);
		expect(new Uint8Array(await new Response(prepared.source).arrayBuffer())).toEqual(bytes);
	});
	it("passes a large first chunk through by reference without waiting for EOF", async () => {
		const bytes = new Uint8Array(300_000);
		bytes.set(
			await sharp({
				create: { width: 64, height: 64, channels: 3, background: "blue" },
			})
				.png()
				.toBuffer(),
		);
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
			},
		});
		const prepared = await readRasterHeader(source);
		expect(prepared.side).toBe(280);
		const reader = prepared.source.getReader();
		expect((await reader.read()).value).toBe(bytes);
		await reader.cancel();
		expect(source.locked).toBe(false);
	});

	it("does not infer tiny dimensions from a partial lossless WebP header", async () => {
		const bytes = await sharp({
			create: { width: 800, height: 900, channels: 3, background: "blue" },
		})
			.webp({ lossless: true })
			.toBuffer();
		expect(bytes.toString("ascii", 12, 16)).toBe("VP8L");
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(Uint8Array.from(bytes.subarray(0, 24)));
				controller.enqueue(bytes.subarray(24));
				controller.close();
			},
		});
		const prepared = await readRasterHeader(source);
		expect(prepared.side).toBe(900);
		expect(Buffer.from(await new Response(prepared.source).arrayBuffer()).equals(bytes)).toBe(true);
	});

	it("coalesces a fragmented JPEG prefix and returns an oversized tail once", async () => {
		const image = await sharp({
			create: { width: 512, height: 300, channels: 3, background: "blue" },
		})
			.jpeg()
			.toBuffer();
		// Insert an APP2 segment before the first marker.
		const bytes = Buffer.concat([
			image.subarray(0, 2),
			Buffer.from([255, 226, 32, 2]),
			Buffer.alloc(8192),
			image.subarray(2),
			Buffer.alloc(300_000, 37),
		]);
		let offset = 0;
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (offset < 8200) {
					controller.enqueue(bytes.subarray(offset, ++offset));
				} else {
					controller.enqueue(bytes.subarray(offset));
					controller.close();
				}
			},
		});
		const prepared = await readRasterHeader(source);
		expect(prepared.side).toBe(512);
		const reader = prepared.source.getReader();
		const chunks: Uint8Array[] = [];
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			chunks.push(value);
		}
		expect(chunks).toHaveLength(2);
		expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
		expect(source.locked).toBe(false);
	});

	it("releases the original stream when header reads fail", async () => {
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(7));
			},
			pull(controller) {
				controller.error(new Error("source failed"));
			},
		});
		await expect(readRasterHeader(source)).rejects.toThrow("source failed");
		expect(source.locked).toBe(false);
	});

	it("cancels the original reader when preparation stops", async () => {
		const bytes = await sharp({
			create: { width: 512, height: 320, channels: 3, background: "red" },
		})
			.png()
			.toBuffer();
		const cancel = vi.fn();
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
			},
			cancel,
		});
		const prepared = await readRasterHeader(source);
		await prepared.source.cancel("preparation failed");
		expect(cancel).toHaveBeenCalledOnce();
		expect(source.locked).toBe(false);
	});
});
