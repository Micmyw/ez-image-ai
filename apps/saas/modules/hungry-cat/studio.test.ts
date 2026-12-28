import { HUNGRY_CAT_LINES, HUNGRY_CAT_RESOLUTIONS } from "@repo/config/hungry-cat";
import { describe, expect, it } from "vitest";

import matrix from "../../../../packages/config/fixtures/video-retail-approved-2026-10-08.json";
import { parseVideoDraft, serializeVideoDraft } from "../video-v1/draft-storage";
import {
	changeVideoDraft,
	createVideoSubmissionConfirmation,
	parseVideoConfirmation,
	videoRequestFor,
	videoSelectionCredits,
} from "../video-v1/model";
import { hungryCatPlan } from "./plan.server";
import {
	catCaptions,
	catClockTrack,
	catTool,
	cues,
	scenes,
	storyFrame,
	storyLength,
} from "./studio";

describe("cat photo workspace", () => {
	it("has an offline estimate from the approved retail matrix without enabling generation", () => {
		const plan = hungryCatPlan(
			{},
			{ workflow: false, r2: false, hyperdrive: false, uploadCors: false },
		);
		expect(plan.ready).toBe(false);
		for (const resolution of HUNGRY_CAT_RESOLUTIONS) {
			const selection = matrix.rows.find(
				({ selection: s }) =>
					s.productKey === catTool.initialDraft.productKey &&
					s.mode === "image-to-video" &&
					s.duration === 15 &&
					s.resolution === resolution &&
					s.sound,
			);
			expect(plan.prices[resolution]).toBe(selection?.standardCredits);
		}
	});
	it("changes price without dropping the photo, isolates accounts and replays the original consent", () => {
		const start = changeVideoDraft(catTool.initialDraft, { inputAssetId: "mine" });
		const high = changeVideoDraft(start, { resolution: "2k" });
		expect(high.inputAssetId).toBe("mine");
		expect(catTool.accepts(high)).toBe(true);
		expect(catTool.accepts({ ...high, prompt: "override" })).toBe(false);
		const catalog = {
			accessAllowed: true,
			models: [
				{
					productKey: high.productKey,
					available: true,
					options: [{ ...high, available: true, credits: "293" }],
				},
			],
		};
		expect(videoSelectionCredits(high, catalog)).toBe("293");
		expect(videoSelectionCredits(start, catalog)).toBeNull();
		const draft = serializeVideoDraft(high, "owner");
		expect(parseVideoDraft(draft, "other")).toBeNull();
		expect(parseVideoDraft(draft, "owner")).toMatchObject({
			inputAssetId: null,
			resolution: "2k",
			hungryCat: high.hungryCat,
		});
		const consent = createVideoSubmissionConfirmation("owner", videoRequestFor(high), "293", null);
		expect(parseVideoConfirmation(JSON.stringify(consent), "owner")?.input.request).toEqual(
			videoRequestFor(high),
		);
		expect(parseVideoConfirmation(JSON.stringify(consent), "other")).toBeNull();
	});
	it("preserves the clock across each phone cut and shows the punchline only at the end", () => {
		expect(scenes.map((s) => s.clock)).toEqual(["5:00am", "5:03am", "5:06am", "5:08am", "5:10am"]);
		expect(storyLength).toBe(15_000);
		expect(storyFrame(0, true).file).toBe("breakfast");
		for (const [ms, name] of [
			[0, "bed"],
			[250, "breakfast"],
			[1650, "stare"],
			[2700, "scratch"],
			[3850, "march"],
			[5200, "sob"],
			[7700, "bed"],
			[8200, "ask"],
			[10450, "scream"],
			[12000, "bat"],
			[14150, "bottle"],
		] as const) {
			expect(storyFrame(ms).file).toBe(name);
			if (ms > 0) expect(storyFrame(ms - 1).file).not.toBe(name);
		}
		for (const scene of scenes) {
			expect(storyFrame(scene.at, true).file).toBe(scene.poster);
			expect(scene.frames[0][0]).toBe(scene.at);
			for (const [ms, file] of scene.frames) {
				expect(storyFrame(ms).scene.clock).toBe(scene.clock);
				expect(storyFrame(ms).file).toBe(file);
			}
		}
		expect(storyFrame(storyLength).file).toBe("bottle");
	});
	it("exports editable cues across the full 15-second storyboard", () => {
		const srt = catCaptions();
		expect(srt.split("-->")).toHaveLength(cues.length + 1);
		expect(srt).toContain("00:00:00,450 --> 00:00:01,650");
		expect(srt).toContain("00:00:01,650 --> 00:00:02,700\r\nFive more minutes.");
		expect(srt).toContain("00:00:09,450 --> 00:00:10,450\r\nIt can wait.");
		expect(srt).toContain("00:00:14,150 --> 00:00:15,000");
		expect(cues).toHaveLength(10);
		expect(cues.filter(({ text }) => !text.startsWith("[")).map(({ text }) => text)).toEqual(
			Object.values(HUNGRY_CAT_LINES),
		);
		for (const cue of cues) expect(srt).toContain(cue.text);
	});
	it("keeps the editable clock centered and replaces it on the exact cut", () => {
		const track = catClockTrack();
		expect(track).toContain("1,4,0,5,0,0,0,1");
		expect(track.split("\r\n").filter((line) => line.startsWith("Dialogue: "))).toEqual([
			"Dialogue: 0,0:00:00.00,0:00:02.70,Clock,,0,0,0,,5:00am",
			"Dialogue: 0,0:00:02.70,0:00:05.20,Clock,,0,0,0,,5:03am",
			"Dialogue: 0,0:00:05.20,0:00:07.70,Clock,,0,0,0,,5:06am",
			"Dialogue: 0,0:00:07.70,0:00:12.00,Clock,,0,0,0,,5:08am",
			"Dialogue: 0,0:00:12.00,0:00:15.00,Clock,,0,0,0,,5:10am",
		]);
	});
});
