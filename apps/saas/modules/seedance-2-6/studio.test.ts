import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { parseVideoDraft, videoConfirmationKey, videoDraftKey } from "../video-v1/draft-storage";
import { saveSeedanceDraft } from "./draft";
import { seedanceMessages } from "./messages.server";
import { CLIPS, clipPath, timedPrompt } from "./studio";

function storageFixture() {
	const data = new Map<string, string>();
	return {
		data,
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => {
			data.set(key, value);
		},
	};
}

describe("Seedance example storyboards", () => {
	it.each(["en", "de", "es", "fr"])(
		"pairs each %s video with captions, thumbnails and three editable scenes",
		(locale) => {
			const copy = seedanceMessages(locale);
			expect(JSON.stringify(copy)).not.toMatch(/https?:|www\./);
			for (const clip of CLIPS) {
				const example = copy.studio[clip.id];
				expect(example.shots).toHaveLength(clip.starts.length);
				expect(example.moves).toHaveLength(clip.starts.length);
				expect(new Set(example.shots).size).toBe(3);
				if (locale !== "en")
					expect(example.shots).not.toEqual(seedanceMessages("en").studio[clip.id].shots);
				for (const suffix of [".webp", "-thumb.webp"] as const)
					expect(
						readFileSync("public" + clipPath(clip, suffix))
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

	it.each(CLIPS)("transfers $id only to an owner-bound, unsubmitted 2.5 draft", (clip) => {
		const storage = storageFixture();
		const prompt = timedPrompt(clip, seedanceMessages("en").studio[clip.id].shots);
		const replace = vi.fn(() => false);
		for (const owner of ["guest", "owner-a"]) {
			expect(saveSeedanceDraft(storage, owner, clip, prompt, replace)).toBe("saved");
			const raw = storage.getItem(videoDraftKey(owner));
			expect(parseVideoDraft(raw, owner)).toEqual({
				productKey: "video-seedance-2-5",
				mode: "text-to-video",
				inputAssetId: null,
				aspectRatio: clip.aspectRatio,
				duration: clip.seconds,
				resolution: "720p",
				sound: true,
				prompt,
			});
			expect(parseVideoDraft(raw, "other")).toBeNull();
		}
		expect(replace).not.toHaveBeenCalled();
		expect([...storage.data.keys()]).toEqual([videoDraftKey("guest"), videoDraftKey("owner-a")]);
	});

	it("preserves pending requests and requires confirmation before replacing a draft", () => {
		const storage = storageFixture();
		const key = videoDraftKey("u");
		const pending = videoConfirmationKey("u");
		storage.setItem(key, "original");
		const save = (replace: () => boolean) =>
			saveSeedanceDraft(storage, "u", CLIPS[0], "edited", replace);
		expect(save(() => false)).toBe("cancelled");
		expect(
			save(() => {
				storage.setItem(pending, "unresolved");
				return true;
			}),
		).toBe("pending");
		const replace = vi.fn(() => true);
		expect(save(replace)).toBe("pending");
		expect(replace).not.toHaveBeenCalled();
		expect(storage.getItem(key)).toBe("original");
		expect(storage.getItem(pending)).toBe("unresolved");
		storage.data.delete(pending);
		expect(save(replace)).toBe("saved");
		expect(replace).toHaveBeenCalledOnce();
		expect(parseVideoDraft(storage.getItem(key), "u")?.prompt).toBe("edited");
	});
});
