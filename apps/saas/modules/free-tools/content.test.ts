import { describe, expect, it } from "vitest";

import { freeTool, type ToolId } from "./catalog";
import { boundDimensions, outputFormat } from "./compress";
import { toolContent } from "./content";
import { examples } from "./examples";
import { targetBytes } from "./presets";

function instructions(tool: ToolId) {
	const { guide, faq } = toolContent[tool];
	return [
		...guide.flatMap(({ lead, points, notes }) => [lead, ...points.flat(), ...notes.flat()]),
		...faq.flat(),
	].join("\n");
}

describe("browser image tool guidance", () => {
	it.each([
		["compress", 100, 600],
		["heic", 150, 640],
	] as const)("uses actual byte and pixel limits for %s examples", (tool, kb, edge) => {
		const copy = instructions(tool);
		expect(copy).toContain("Strictly under");
		expect(copy).toContain(`${targetBytes(kb, true).toLocaleString("en-US")} bytes`);
		expect(copy).toContain("Resize only if needed");
		const { width, height } = examples[tool];
		for (const size of [
			{ width, height },
			{ width: height, height: width },
		]) {
			const result = boundDimensions(size, { maxWidth: edge, maxHeight: edge });
			expect(copy).toContain(`${result.width} × ${result.height}`);
		}
	});

	it("keeps JPG as the default destination and explains the two alternate exports on the same HEIC page", () => {
		expect(freeTool("heic").href).toBe("/heic-to-jpg");
		expect(outputFormat("image/heic")).toBe("image/jpeg");
		expect(toolContent.heic.title).toMatch(/^HEIC to JPG/);
		expect(toolContent.heic.description).toContain("HEIF to JPG, PNG or WebP");
		expect(toolContent.heic.guide[0].table?.rows.map(([format]) => format)).toEqual([
			"JPG",
			"PNG",
			"WebP",
		]);
		const copy = instructions("heic");
		expect(copy).toContain("HEIC to PNG");
		expect(copy).toContain("HEIC to WebP");
		expect(copy).toContain("its own rotation");
		expect(copy).toContain("blocks the ZIP");
	});

	it("explains the white JPG background and the formats that can retain transparency", () => {
		const copy = instructions("compress");
		expect(copy).toContain("JPG turns those areas white");
		expect(copy).toContain("Both PNG and WebP can preserve transparent areas");
	});

	it("distinguishes the manual focus area from the selections that can be covered together", () => {
		const copy = instructions("blur");
		expect(copy).toContain("Soften background");
		expect(copy).toContain("Focus size");
		expect(copy).toContain("one ellipse or rectangle");
		expect(copy).toContain("at least two areas marked");
		expect(copy).toContain("Cover all areas");
		expect(copy).toContain("leaves background blur and whole-image effects alone");
	});
});
