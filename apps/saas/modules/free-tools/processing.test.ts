import { readFile } from "node:fs/promises";

import { unzipSync } from "fflate";
import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { archivePhotos } from "./archive";
import { fitToSize, quantizeColors } from "./compress";
import { examples } from "./examples";
import {
	checkDimensions,
	inspectImage,
	MAX_FILE_BYTES,
	resultName,
	ToolError,
	uniqueNames,
	validateBatch,
} from "./files";

const asset = (name: string) =>
	readFile(new URL("../../public/images/image-tools/" + name, import.meta.url));
const photo = (data: Uint8Array) => new File([Uint8Array.from(data)], "photo.unknown");

describe("local photo inputs", () => {
	it("detects real photos without relying on browser MIME or filename", async () => {
		for (const [name, type] of [
			["kingfisher.jpg", "image/jpeg"],
			["railway-source.webp", "image/webp"],
		] as const) {
			expect(await inspectImage(photo(await asset(name)), "compress")).toBe(type);
		}
		const heic = photo(await asset("railway.heic"));
		expect(await inspectImage(heic, "heic")).toBe("image/heic");
		await expect(inspectImage(heic, "blur")).rejects.toThrow(ToolError);
		const png = await sharp(await asset("blur.webp"))
			.png()
			.toBuffer();
		expect(await inspectImage(photo(png), "blur")).toBe("image/png");
		png.write("acTL", 37);
		await expect(inspectImage(photo(png), "compress")).rejects.toThrow(/still/);
	});

	it("refuses AVIF even with an HEIF compatibility brand, animation and mislabeled inputs", async () => {
		const heic = await asset("railway.heic");
		heic.write("avif", 8);
		await expect(inspectImage(photo(heic), "heic")).rejects.toThrow(/HEIC/);
		const webp = Buffer.alloc(30);
		webp.write("RIFF____WEBPVP8X");
		webp[20] = 2;
		await expect(inspectImage(photo(webp), "blur")).rejects.toThrow(/still/);
		await expect(
			inspectImage(
				new File(["<svg>nothing</svg>"], "logo.jpg", { type: "image/jpeg" }),
				"compress",
			),
		).rejects.toThrow(/still/);
		await expect(inspectImage(new File([], "empty.png"), "blur")).rejects.toThrow(/non-empty/);
		await expect(inspectImage({ size: MAX_FILE_BYTES + 1 } as File, "heic")).rejects.toThrow(
			/25 MB/,
		);
	});

	it("checks count, byte and pixel limits before allocating a canvas", async () => {
		const sample = new File(["1"], "small.jpg");
		expect(validateBatch([sample, sample], "blur")).toContain("one");
		expect(validateBatch(Array(10).fill(sample), "compress")).toBeNull();
		expect(validateBatch(Array(11).fill(sample), "heic")).toContain("10");
		expect(validateBatch(Array(4).fill({ size: 20_000_001 }), "compress")).toContain("80 MB");
		expect(() => checkDimensions(6000, 4000, "heic")).not.toThrow();
		expect(() => checkDimensions(6000, 4000, "blur")).toThrow(/16 megapixels/);
		expect(() => checkDimensions(8193, 1, "compress")).toThrow(/8,192/);
		const heic = await asset("railway.heic");
		const dim = heic.indexOf("ispe");
		expect(dim).toBeGreaterThan(4);
		heic.writeUInt32BE(9999, dim + 8);
		await expect(inspectImage(photo(heic), "heic")).rejects.toThrow(/megapixels/);
	});
});

describe("compression and download", () => {
	it("reduces colors, never the alpha channel", () => {
		const raw = Uint8ClampedArray.from([48, 53, 199, 211, 3, 70, 210, 0, 79, 85, 88, 255]);
		const original = raw.slice();
		quantizeColors(raw, 50);
		expect(raw.slice(0, 3)).not.toEqual(original.slice(0, 3));
		expect([...raw.slice(4, 8)]).toEqual([0, 0, 0, 0]);
		expect([raw[3], raw[7], raw[11]]).toEqual([211, 0, 255]);
	});
	it("seeks a fitting encoded candidate and returns the lowest quality for an impossible limit", async () => {
		const render = async (q: number) => new Blob([new Uint8Array(100 + q * 10)]);
		expect((await fitToSize(502, render)).size).toBe(500);
		expect((await fitToSize(5, render)).size).toBe(150);
	});
	it("prevents archive paths and preserves all results with duplicate and case-variant names", async () => {
		expect(resultName("../photo.HEIC", "image/jpeg", "heic")).not.toMatch(/[/.]{2}|[\\/]/);
		expect(uniqueNames(["cat", "cat", "CAT"])).toEqual(["cat", "cat (2)", "CAT (3)"]);
		const rows = ["IMG.jpg", "img.jpg", "IMG (2).jpg"].map((name, i) => ({
			name,
			width: 2,
			height: 1,
			blob: new Blob([String(i)]),
			keptOriginal: false,
			missedTarget: false,
		}));
		const zip = await archivePhotos(rows);
		const cancelled = new AbortController();
		cancelled.abort();
		await expect(archivePhotos(rows, cancelled.signal)).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(zip.type).toBe("application/zip");
		const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
		expect(Object.keys(files)).toEqual(["IMG.jpg", "img (2).jpg", "IMG (2) (2).jpg"]);
		expect(Object.values(files).map((bytes) => new TextDecoder().decode(bytes))).toEqual([
			"0",
			"1",
			"2",
		]);
	});
	it("keeps on-page comparisons aligned with the actual demonstration files", async () => {
		for (const pair of Object.values(examples)) {
			for (const path of [pair.before, pair.after]) {
				const { width, height } = await sharp(await asset(path)).metadata();
				expect([width, height]).toEqual([pair.width, pair.height]);
			}
		}
		for (const [file, label] of [
			[examples.compress.before, examples.compress.left],
			[examples.compress.after, examples.compress.right],
		] as const)
			expect(label).toContain(Math.round((await asset(file)).byteLength / 1000) + " KB");
	});
});
