import { describe, expect, it } from "vitest";

import { auditCopy, measureCopy } from "./image-tool-density.mjs";

describe("English image tool text audit", () => {
	it("counts overlapping consecutive phrases without crossing punctuation or blocks", () => {
		const { words, grams } = measureCopy("HEIC to JPG. heic TO jpg\nJPG, JPG image");
		expect(words).toBe(9);
		expect(grams[2][0]).toMatchObject({
			phrase: "heic to jpg",
			count: 2,
			percent: 22.222,
			rawRank: 1,
			topicRank: 1,
		});
		expect(grams[1].map((row) => row.phrase)).not.toContain("jpg jpg");
		expect(grams[1].map((row) => row.phrase)).not.toContain("heic jpg");
		expect(grams[1].find((row) => row.phrase === "to jpg")).toMatchObject({
			topicRank: null,
			count: 2,
		});
		expect(grams[1].find((row) => row.phrase === "jpg image")).toMatchObject({
			topicRank: 1,
			rawRank: 3,
		});
	});
	it("does not make phrases from adjacent cells, dimensions or separate labels", () => {
		const { words, grams } = measureCopy(
			"100 KB\t99,242 bytes\n1,440 × 960\nBlur · Image\nJPG & PNG",
		);
		expect(words).toBe(10);
		expect(grams[1].map((row) => row.phrase)).toEqual(["100 kb", "99242 bytes"]);
		expect(grams[2]).toHaveLength(0);
	});
	it("keeps raw words, ties, numbers and four equal-length regions visible", () => {
		const { words, grams } = measureCopy("Blur a face.\nBlur a face.\nBlur a face.\nBlur a face.");
		expect(words).toBe(12);
		expect(grams[0].map((row) => row.rawRank)).toEqual([1, 1, 1]);
		expect(grams[2][0].quarters).toEqual([1, 1, 1, 1]);
		expect(measureCopy("JPG 2.6, 99,242 bytes. You’ll see 100KB.").words).toBe(8);
		expect(measureCopy("").grams).toEqual([[], [], []]);
	});
	it("flags sparse or stacked topics even when the headline itself is repeated", () => {
		const samples = {
			main: "Compress image. ".repeat(8) + "Original quality and size. ".repeat(320),
		};
		expect(auditCopy("compress-image", samples).findings.join(" ")).toMatch(/clustered/);
		expect(auditCopy("blur-image", { page: "Blur Image" }).findings.join(" ")).toMatch(/2 words/);
		const gap = "Blur image. ".repeat(3) + "Select face. ".repeat(160);
		expect(
			auditCopy("blur-image", { page: gap.repeat(3) + "Edit photo. ".repeat(163) }).findings.join(
				" ",
			),
		).toMatch(/missing/);
	});
	it("checks the main phrase even if other terms on the topic rank highly", () => {
		const paragraph = "Blur image. " + "Blur a face. Blur text. Blur faces. Face blur. ".repeat(36);
		const report = auditCopy("blur-image", { main: paragraph.repeat(4) });
		expect(report.findings).toEqual([
			"main does not rank blur image among the first three topic ranks",
		]);
	});
});
