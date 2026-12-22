import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parseVideoDraft, serializeVideoDraft } from "../video-v1/draft-storage";
import { seedanceMessages } from "./messages.server";
import { CLIPS, clipPath, coverPath, shotPath, seedanceTool, timedPrompt } from "./studio";

describe("Seedance example storyboards", () => {
	it.each(["en", "de", "es", "fr"])("provides distinct localized FAQs in %s", (locale) => {
		const { faqGroups } = seedanceMessages(locale);
		expect(faqGroups.map((g) => g.questions.length)).toEqual([5, 5, 5]);
		expect(new Set(faqGroups.map((g) => g.heading)).size).toBe(3);
		const entries = faqGroups.flatMap((g) => g.questions);
		expect(new Set(entries.map((item) => item.q)).size).toBe(entries.length);
		const english = seedanceMessages("en").faqGroups.flatMap((g) => g.questions);
		for (const [i, { q, a }] of entries.entries()) {
			expect(q.trim()).toBeTruthy();
			expect(a.trim()).toBeTruthy();
			if (locale !== "en") {
				expect(q).not.toBe(english[i]!.q);
				expect(a).not.toBe(english[i]!.a);
			}
		}
	});
	it.each(["en", "de", "es", "fr"])(
		"pairs each %s video with captions, thumbnails and three editable scenes",
		(locale) => {
			const copy = seedanceMessages(locale);
			expect(JSON.stringify(copy)).not.toMatch(/https?:|www\./);
			for (const clip of CLIPS) {
				const example = copy.studio[clip.id];
				expect(example.shots).toHaveLength(clip.starts.length);
				expect(example.direction).toBeTruthy();
				expect(example.topic).toBeTruthy();
				for (const i of clip.starts.keys())
					expect(
						readFileSync("public" + shotPath(clip, i))
							.subarray(8, 12)
							.toString(),
					).toBe("WEBP");
				expect(example.moves).toHaveLength(clip.starts.length);
				expect(new Set(example.shots).size).toBe(3);
				if (locale !== "en")
					expect(example.shots).not.toEqual(seedanceMessages("en").studio[clip.id].shots);
				for (const file of [
					coverPath(clip),
					clipPath(clip, ".webp"),
					clipPath(clip, "-thumb.webp"),
				])
					expect(
						readFileSync("public" + file)
							.subarray(8, 12)
							.toString(),
					).toBe("WEBP");
				const track = readFileSync("public" + clipPath(clip, `.${locale}.vtt`), "utf8");
				expect(track).toMatch(/^WEBVTT/);
				expect(track).toContain("--> 00:00:" + clip.seconds + ".000");
			}
		},
	);

	it("exports edited shots in order, without empty intervals or unsanitized headings", () => {
		expect(timedPrompt(CLIPS[0], ["  Show the door.  ", "  ", "Pull back."])).toBe(
			"0:00–0:06  Show the door.\n\n0:15–0:24  Pull back.",
		);
		expect(timedPrompt(CLIPS[1], ["", "", ""])).toBe("");
	});

	it.each(CLIPS)("restores $id only as an account-scoped 2.6 draft", (clip) => {
		const draft = {
			...seedanceTool.initialDraft,
			duration: clip.seconds,
			aspectRatio: clip.aspectRatio,
			prompt: timedPrompt(clip, seedanceMessages("en").studio[clip.id].shots),
		};
		expect(seedanceTool.accepts(draft)).toBe(true);
		expect(seedanceTool.accepts({ ...draft, productKey: "video-seedance-2-5" })).toBe(false);
		expect(seedanceTool.accepts({ ...draft, resolution: "480p" })).toBe(false);
		const saved = serializeVideoDraft(draft, "owner-a");
		expect(parseVideoDraft(saved, "owner-a")).toEqual(draft);
		expect(parseVideoDraft(saved, "owner-b")).toBeNull();
	});
});
