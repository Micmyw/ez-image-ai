import { describe, expect, it } from "vitest";

import { imageToolReturnHref, sanitizeToolReturnPath } from "./tool-return-path";

describe("public image tool return paths", () => {
	it.each([
		"/gta-6-wallpaper",
		"/gta-loading-screen-generator",
		"/christmas-wallpaper",
		"/nano-banana-3",
		"/photo-to-figurine",
		"/reference-image-editor",
	])("retains only the registered tool and recovery flags for %s", (path) => {
		expect(sanitizeToolReturnPath(path)).toBe(path);
		expect(sanitizeToolReturnPath(`${path}?upgrade=complete`)).toBe(`${path}?upgrade=complete`);
		expect(sanitizeToolReturnPath(`${path}?resume=text`)).toBe(`${path}?resume=text`);
	});
	it("restores the English reference editor after an Image Pass without a language query", () => {
		const path = imageToolReturnHref(
			{ returnPath: "/reference-image-editor", returnLocale: "fr" },
			{ resume: "workspace" },
		);
		expect(path).toBe("/reference-image-editor?resume=workspace");
		expect(sanitizeToolReturnPath(path)).toBe(path);
	});
	it.each(["camera", "guitar", "postcard"] as const)(
		"restores the same localized %s look",
		(look) => {
			const tool = {
				returnPath: "/photo-to-figurine" as const,
				returnLocale: "fr",
				returnLook: look,
			};
			const path = imageToolReturnHref(tool);
			expect(path).toBe(`/photo-to-figurine?lang=fr&look=${look}`);
			for (const flag of ["", "&resume=text", "&resume=workspace", "&upgrade=complete"])
				expect(sanitizeToolReturnPath(path + flag)).toBe(path + flag);
		},
	);
	it.each([
		"/photo-to-figurine?look=other",
		"/reference-image-editor?lang=fr",
		"/reference-image-editor?look=camera",
		"/reference-image-editor?sourceAssetId=private",
		"/reference-image-editor?resume=workspace&upgrade=complete",
		"/photo-to-figurine?look=camera&look=guitar",
		"/photo-to-figurine?look=camera&prompt=private",
		"/nano-banana-3?look=camera",
		"/nano-banana-3?lang=fr&lang=de",
		"/nano-banana-3?lang=unsupported",
		"//attacker.example/gta-6-wallpaper",
		"https://attacker.example/gta-6-wallpaper",
		"/gta-6-wallpaper?scene=beach-sunset",
		"/gta-6-wallpaper?prompt=private",
		"/gta-6-wallpaper?sourceAssetId=private",
		"/gta-6-wallpaper?resume=text&resume=text",
		"/gta-6-wallpaper?resume=text&upgrade=complete",
		"/gta-loading-screen-generator/phone",
		"/gta-6-ai-photo-generator",
		"/gta-6-wallpaper#private",
		"/gta-6-wallpaper\\@attacker.example",
	])("rejects arbitrary paths and private state in %s", (path) => {
		expect(sanitizeToolReturnPath(path)).toBeNull();
	});
});
