import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { referenceModeForPrompt, referencePrompts } from "../lib/reference-prompt";
import {
	appendReferenceExample,
	applyReferenceMode,
	referenceExamples,
} from "./reference-example-prompts";
import { ReferenceGuide } from "./ReferenceGuide";

describe("reference photo walkthrough", () => {
	it("links each capture to its full local image and explains what changes across modes", () => {
		const html = renderToStaticMarkup(<ReferenceGuide />);
		expect(html.match(/<figure>/g)).toHaveLength(3);
		for (const name of ["pair", "palette", "prompt"]) {
			const url = `/images/image-tools/guides/image-to-image-${name}.webp`;
			expect(html).toContain(`href="${url}"`);
			expect(html).toContain(`src="${url}"`);
		}
		for (const name of ["Style", "Background", "Lighting"])
			expect(html).toContain(`<dt>${name}</dt>`);
		expect(html).toContain('href="/image-to-image"');
		expect(html).toContain("Add this detail to my prompt");
	});

	it("switches only the example instructions and keeps a custom note through repeated edits", () => {
		const note = "\nPreserve the tiny silver mark.";
		let draft = referencePrompts.style + note;
		for (const key of ["background", "portrait", "style", "style"] as const) {
			const { mode, prompt } = referenceExamples[key];
			draft = appendReferenceExample(draft, prompt, 500)!;
			expect(referenceModeForPrompt(draft)).toBe(mode);
			expect(draft).toBe(prompt + note);
		}
		expect(applyReferenceMode(draft, "lighting", 500)).toBe(referencePrompts.lighting + note);
	});

	it("keeps rewritten prompts, handles repeat detail clicks and rejects oversized combinations", () => {
		const custom = "Keep the beak sharp.";
		const detail = "Leave out the mouse.";
		const draft = appendReferenceExample(custom, detail, 100)!;
		expect(appendReferenceExample(draft, detail, 100)).toBe(custom + "\n" + detail);
		const { prompt } = referenceExamples.portrait;
		expect(appendReferenceExample(draft, prompt, 500)).toBe(prompt + "\n" + draft);
		expect(appendReferenceExample(draft, prompt, 50)).toBeNull();
		expect(appendReferenceExample(draft, "more", draft.length)).toBeNull();
	});
});
