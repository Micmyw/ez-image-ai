import { describe, expect, it } from "vitest";

import {
	referenceModeForPrompt,
	referencePrompts,
	switchReferencePrompt,
} from "./reference-prompt";

describe("two-image defaults", () => {
	it("binds both roles without any typing and keeps notes over mode and draft changes", () => {
		const style = switchReferencePrompt("", "style", 500);
		expect(style).toBe(referencePrompts.style);
		const note = " Keep the small blue mark.\nLeave space above.";
		let prompt = style + note;
		for (const mode of ["background", "lighting", "style", "style"] as const) {
			prompt = switchReferencePrompt(prompt, mode, 500)!;
			expect(referenceModeForPrompt(prompt)).toBe(mode);
			expect(prompt).toBe(referencePrompts[mode] + note);
			expect(prompt).toContain("image 1");
			expect(prompt).toContain("image 2");
		}
	});

	it("keeps a rewritten instruction intact and refuses to truncate it", () => {
		const custom = "Preserve the exact lettering.";
		expect(switchReferencePrompt(custom, "lighting", 500)).toBe(
			referencePrompts.lighting + "\n" + custom,
		);
		expect(switchReferencePrompt(custom, "lighting", 30)).toBeNull();
	});
});
