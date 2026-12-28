import { describe, expect, it } from "vitest";

import {
	HUNGRY_CAT_ACTIONS,
	HUNGRY_CAT_BEATS,
	HUNGRY_CAT_LINES,
	HUNGRY_CAT_SELECTION,
	HUNGRY_CAT_TITLE,
	validHungryCatPhoto,
} from "./hungry-cat";
import { HUNGRY_CAT_PROMPT, resolveVideoPreset } from "./hungry-cat.server";
import { videoModelInputSchema, videoModelReceiptInputSchema } from "./video-models";
import { createVideoOutputReport, videoOutputConstraints } from "./video-output";

const selection = {
	...HUNGRY_CAT_SELECTION,
	resolution: "768p",
	prompt: HUNGRY_CAT_TITLE,
	inputAssetId: "private-cat",
};
describe("Hungry Cat single reference", () => {
	it("directs the five handheld POV beats, preserving the customer's own cat", () => {
		expect(HUNGRY_CAT_PROMPT).toContain("single cat in <Picture 1>");
		expect(HUNGRY_CAT_PROMPT).toContain("phone flash");
		expect(HUNGRY_CAT_PROMPT).toContain(
			"small bold white letters with a thin black outline at the exact CENTER of the screen",
		);
		expect(HUNGRY_CAT_PROMPT).toContain("Never read the clock aloud");
		expect(HUNGRY_CAT_PROMPT).toContain("Replace it instantly at each hard cut");
		const shots = HUNGRY_CAT_PROMPT.split("\n").filter((line) => line.startsWith("[Shot "));
		expect(shots).toHaveLength(5);
		expect(shots.map((shot) => shot.match(/\d:\d\dam/g))).toEqual([
			["5:00am"],
			["5:03am"],
			["5:06am"],
			["5:08am"],
			["5:10am"],
		]);
		expect(
			shots.map((shot) =>
				Array.from(
					shot.matchAll(/\((S[12])\)[^<]*<d>\[English\] (.*?)<\/d>/g),
					([, speaker, line]) => [speaker, line],
				),
			),
		).toEqual([
			[
				["S1", HUNGRY_CAT_LINES.wake],
				["S2", HUNGRY_CAT_LINES.snooze],
			],
			[["S1", HUNGRY_CAT_LINES.wall]],
			[],
			[
				["S1", HUNGRY_CAT_LINES.ask],
				["S2", HUNGRY_CAT_LINES.reply],
			],
			[["S1", HUNGRY_CAT_LINES.water]],
		]);
		const actions = [
			"inches from the lens",
			"scratching",
			"covers both eyes",
			"at the ceiling",
			"bat stays upright and never swings",
		];
		for (const [index, beat] of HUNGRY_CAT_BEATS.entries()) {
			const prefix = index
				? `At 00:${(beat.at / 1000).toFixed(3).padStart(6, "0")}, hard cut. `
				: "";
			expect(shots[index]).toContain(`[Shot ${index + 1}] ${prefix}Clock reads "${beat.clock}"`);
			expect(shots[index]).toContain("<Subject 1> (S1)");
			expect(shots[index]).toContain(actions[index]);
		}
		expect(shots.slice(0, 4).join(" ")).not.toContain("baseball bat");
		expect(shots[4]).toContain("free paw");
		expect(shots[4]).toContain("bottle off the dresser");
		expect(HUNGRY_CAT_PROMPT).not.toMatch(/<Video |<Audio |<Picture [2-9]/);
		expect(HUNGRY_CAT_PROMPT).not.toMatch(/service bell|cat minutes|calico|ginger cat/i);
		expect(HUNGRY_CAT_PROMPT.length).toBeLessThanOrEqual(7000);
	});
	it("orders hard cuts, action cues and separate cat and off-screen voices", () => {
		const times = Array.from(
			HUNGRY_CAT_PROMPT.matchAll(/At 00:(\d{2})\.(\d{3})/g),
			([, seconds, millis]) => Number(seconds) * 1000 + Number(millis),
		);
		expect(times).toEqual(
			[
				...HUNGRY_CAT_BEATS.slice(1).map((beat) => beat.at),
				...Object.values(HUNGRY_CAT_ACTIONS),
			].sort((a, b) => a - b),
		);
		const dialogue = Array.from(
			HUNGRY_CAT_PROMPT.matchAll(/<d>\[English\] (.*?)<\/d>/g),
			([, text]) => text,
		);
		expect(dialogue).toEqual(Object.values(HUNGRY_CAT_LINES));
		expect(dialogue).toHaveLength(6);
		expect(HUNGRY_CAT_PROMPT.match(/\(S2\)/g)).toHaveLength(2);
		expect(HUNGRY_CAT_PROMPT).toContain(
			`(S2) says in an off-screen voiceover, <d>[English] ${HUNGRY_CAT_LINES.snooze}</d>`,
		);
		expect(HUNGRY_CAT_PROMPT).toContain("mouth shut throughout the reply");
		expect(HUNGRY_CAT_PROMPT).toContain("heard only in shots 1 and 4");
		expect(HUNGRY_CAT_PROMPT).toContain(
			`(S2) says in an off-screen voiceover, <d>[English] ${HUNGRY_CAT_LINES.reply}</d>`,
		);
		expect(HUNGRY_CAT_PROMPT).toContain("mouth stays completely closed during the reply");
		expect(HUNGRY_CAT_PROMPT).toContain("non_diegetic_music: N/A");
	});
	it.each(["768p", "2k"])(
		"locks the script before review and requests %s vertical output",
		(resolution) => {
			const input = videoModelInputSchema.parse({ ...selection, resolution });
			const frozen = resolveVideoPreset(input);
			expect(frozen).toEqual({ ...input, prompt: HUNGRY_CAT_PROMPT });
			expect(videoModelReceiptInputSchema.parse(frozen)).toEqual(frozen);
			expect(() => resolveVideoPreset({ ...input, prompt: "custom" })).toThrow(
				"VIDEO_MODEL_SELECTION_UNSUPPORTED",
			);
			const output = videoOutputConstraints({
				...frozen,
				audioSafetyPolicy: { schemaVersion: 1, mode: "not_requested" },
			});
			expect(output).toMatchObject({
				durationSeconds: 15,
				sound: true,
				resolution,
				aspectRatio: "9:16",
			});
			expect(
				createVideoOutputReport(
					{ width: 1280, height: 720, durationMillis: 15000, audioTracks: 0, videoTracks: 1 },
					output,
				).warnings,
			).toEqual(expect.arrayContaining(["MISSING_AUDIO", "ASPECT_RATIO_MISMATCH"]));
		},
	);
	it.each([
		{ hungryCat: undefined },
		{ hungryCat: "new-version" },
		{ hungryCat: "breakfast-bell-v1" },
		{ mode: "text-to-video", inputAssetId: undefined },
		{ productKey: "video-happywan" },
		{ resolution: "720p" },
		{ duration: 14 },
		{ aspectRatio: "source" },
		{ aspectRatio: "1:1" },
		{ sound: false },
		{ inputAssetId: undefined },
		{ frontRow: "original-v1" },
		{ veoTier: "fast" },
		{ reference_image_urls: ["private"] },
	])("rejects a changed contract %j", (patch) => {
		for (const schema of [videoModelInputSchema, videoModelReceiptInputSchema]) {
			expect(schema.safeParse({ ...selection, ...patch }).success).toBe(false);
		}
	});
	it("keeps ordinary uploads as source frames even when the title is typed", () => {
		const { hungryCat: _, ...ordinary } = selection;
		const parsed = videoModelInputSchema.parse({ ...ordinary, aspectRatio: "source" });
		expect(resolveVideoPreset(parsed)).toBe(parsed);
	});
	it.each([
		[256, 640, true],
		[640, 256, true],
		[255, 300, false],
		[5760, 5760, true],
		[5761, 5600, false],
		[256, 641, false],
		[1500, 500, false],
	] as const)("checks a %i x %i reference", (width, height, valid) => {
		expect(validHungryCatPhoto(width, height)).toBe(valid);
	});
});
