import { describe, expect, it } from "vitest";

import { fitByResizing } from "./compress";

const blob = (bytes: number) => new Blob([new Uint8Array(bytes)]);

describe("optional target-size resizing", () => {
	it("keeps an exact fit and never enlarges small results", async () => {
		const source = { width: 1000, height: 750, blob: blob(5000) };
		for (const limit of [5000, 6000]) {
			const result = await fitByResizing(source, limit, async () => {
				throw new Error("The original already fits");
			});
			expect(result).toBe(source);
		}
	});

	it.each([
		[1200, 800],
		[800, 1200],
		[900, 900],
	])("scales both sides of a %i × %i image and checks the encoded bytes", async (width, height) => {
		const source = { width, height, blob: blob(4000) };
		const sizes: number[][] = [];
		const result = await fitByResizing(source, 1000, async (size) => {
			sizes.push([size.width, size.height]);
			return blob(sizes.length === 1 ? 1300 : 990);
		});
		expect(sizes).toEqual([
			[width / 2, height / 2],
			[width * 0.4, height * 0.4],
		]);
		expect([result.width, result.height]).toEqual(sizes[1]);
		expect(result.blob.size).toBe(990);
	});

	it("keeps the smallest actual result when subsequent encodes are larger", async () => {
		let attempts = 0;
		const result = await fitByResizing(
			{ width: 1, height: 8192, blob: blob(4000) },
			1000,
			async ({ width, height }) => {
				expect(width).toBe(1);
				expect(height).toBeGreaterThanOrEqual(1);
				return blob(++attempts === 1 ? 1800 : 2000);
			},
		);
		expect(attempts).toBe(6);
		expect([result.width, result.height, result.blob.size]).toEqual([1, 4096, 1800]);
	});
});
