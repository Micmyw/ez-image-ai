import { describe, expect, it } from "vitest";

import {
	FIGURINE_PRESETS,
	buildFigurinePrompt,
	figurineHref,
	parseFigurinePreset,
} from "./presets";

describe("figurine looks", () => {
	it("maps every control to a distinct, built-in portrait edit", () => {
		const prompts = FIGURINE_PRESETS.map(buildFigurinePrompt);
		expect(new Set(prompts).size).toBe(FIGURINE_PRESETS.length);
		for (const prompt of prompts) {
			expect(prompt).toContain("main subject in the reference image");
			expect(prompt).toContain("recognizable face shape");
			expect(prompt.length).toBeLessThan(4000);
		}
		expect(buildFigurinePrompt("camera")).toContain("film camera");
		expect(buildFigurinePrompt("guitar")).toContain("acoustic guitar");
		expect(buildFigurinePrompt("postcard")).toContain("café window");
	});

	it("only accepts named looks from a public or restored URL", () => {
		expect(parseFigurinePreset("guitar")).toBe("guitar");
		for (const value of [undefined, ["postcard", "guitar"], "my custom instruction", "toString"]) {
			expect(parseFigurinePreset(value)).toBe("camera");
		}
	});

	it("continues from the homepage to the same look and supported language", () => {
		expect(figurineHref("fr", "guitar")).toBe("/photo-to-figurine?lang=fr&look=guitar");
		expect(figurineHref("en", "postcard")).toBe("/photo-to-figurine?look=postcard");
		expect(figurineHref("unsupported", "camera")).toBe("/photo-to-figurine?look=camera");
	});
});
