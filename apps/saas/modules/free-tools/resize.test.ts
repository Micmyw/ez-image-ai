import { describe, expect, it } from "vitest";

import { boundDimensions, fitByResizing, outputFormat } from "./compress";
import { resultName } from "./files";
import { targetBytes, validTarget } from "./presets";

const blob = (bytes: number) => new Blob([new Uint8Array(bytes)]);

describe("image output and pixel limits", () => {
	it("defaults HEIF stills to JPG and honors explicit conversion choices", () => {
		expect(outputFormat("image/heic")).toBe("image/jpeg");
		expect(outputFormat("image/heic", "same")).toBe("image/jpeg");
		for (const [format, extension] of [
			["image/jpeg", "jpg"],
			["image/webp", "webp"],
			["image/png", "png"],
		] as const) {
			expect(outputFormat(format, "same")).toBe(format);
			expect(outputFormat("image/png", format)).toBe(format);
			expect(resultName("photo.HEIF", outputFormat("image/heic", format), "heic")).toBe(
				"photo." + extension,
			);
		}
	});
	it("fits both bounds without stretching, cropping or enlarging", () => {
		const photo = { width: 960, height: 540 };
		expect(boundDimensions(photo, { maxWidth: 480 })).toEqual({ width: 480, height: 270 });
		expect(boundDimensions(photo, { maxHeight: 90 })).toEqual({ width: 160, height: 90 });
		expect(boundDimensions(photo, { maxWidth: 720, maxHeight: 360 })).toEqual({
			width: 640,
			height: 360,
		});
		expect(boundDimensions(photo, { maxWidth: 8192, maxHeight: null })).toEqual(photo);
		expect(boundDimensions(photo, {})).toEqual(photo);
		expect(boundDimensions({ width: 1, height: 8192 }, { maxHeight: 1 })).toEqual({
			width: 1,
			height: 1,
		});
	});
	it.each([0, -1, 0.5, NaN, Infinity, 8193])("rejects invalid pixel limits (%s)", (n) => {
		const photo = { width: 800, height: 600 };
		expect(() => boundDimensions(photo, { maxWidth: n })).toThrow(/pixel/);
		expect(() => boundDimensions(photo, { maxHeight: n })).toThrow(/pixel/);
	});
});

describe("optional target-size resizing", () => {
	it("distinguishes a strict KB ceiling from an inclusive byte limit", async () => {
		expect(targetBytes(100)).toBe(100_000);
		expect(targetBytes(100, true)).toBe(99_999);
		const exact = { width: 1000, height: 800, blob: blob(100_000) };
		expect(await fitByResizing(exact, targetBytes(100), async () => blob(98_000))).toBe(exact);
		const fit = await fitByResizing(exact, targetBytes(100, true), async () => blob(98_000));
		expect(fit.blob.size).toBeLessThan(100_000);
		expect([0, 1.5, NaN, 25_001].some(validTarget)).toBe(false);
		expect([1, 137, 25_000].every(validTarget)).toBe(true);
	});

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
