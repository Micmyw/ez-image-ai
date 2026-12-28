import {
	HUNGRY_CAT_ACTIONS as timing,
	HUNGRY_CAT_BEATS,
	HUNGRY_CAT_LINES as lines,
	HUNGRY_CAT_SELECTION,
	HUNGRY_CAT_TITLE,
	matchesHungryCatSelection,
} from "@repo/config/hungry-cat";

import type { VideoDraft } from "../video-v1/model";

export const catTool = {
	scope: "hungry-cat-at-5-am-ai",
	locale: "en",
	initialDraft: {
		...HUNGRY_CAT_SELECTION,
		resolution: "768p",
		prompt: HUNGRY_CAT_TITLE,
		inputAssetId: null,
	} satisfies VideoDraft,
	accepts: (draft: VideoDraft) =>
		matchesHungryCatSelection(draft) && draft.prompt === HUNGRY_CAT_TITLE,
} as const;

// These are stills, not generated video results. A jump cut may contain
// several storyboards, all keeping the same clock.
const alt = {
	bed: "A rumpled duvet and dark bedroom seen from the owner's pillow",
	breakfast: "A calico cat gets nose to nose with the phone in the dark",
	stare: "The cat stares into the flash on the bed",
	scratch: "The cat stands on its hind legs and scratches the bedroom wall",
	march: "The cat turns and yells at the camera",
	sob: "A tiny cat hides its face in both paws in the corner",
	ask: "The cat pops up beside the bed and tilts its head",
	scream: "Both paws on its head, the cat yells at the ceiling",
	bat: "The cat appears at the foot of the bed holding a black baseball bat",
	bottle:
		"Still holding the bat upright, the cat pushes a green bottle off the dresser with its free paw",
} as const;

export const scenes = [
	{
		...HUNGRY_CAT_BEATS[0],
		poster: "breakfast",
		frames: [
			[HUNGRY_CAT_BEATS[0].at, "bed"],
			[timing.land, "breakfast"],
			[timing.stare, "stare"],
		],
	},
	{
		...HUNGRY_CAT_BEATS[1],
		poster: "scratch",
		frames: [
			[HUNGRY_CAT_BEATS[1].at, "scratch"],
			[timing.turn, "march"],
		],
	},
	{ ...HUNGRY_CAT_BEATS[2], poster: "sob", frames: [[HUNGRY_CAT_BEATS[2].at, "sob"]] },
	{
		...HUNGRY_CAT_BEATS[3],
		poster: "scream",
		frames: [
			[HUNGRY_CAT_BEATS[3].at, "bed"],
			[timing.ask, "ask"],
			[timing.yowl, "scream"],
		],
	},
	{
		...HUNGRY_CAT_BEATS[4],
		poster: "bat",
		frames: [
			[HUNGRY_CAT_BEATS[4].at, "bat"],
			[timing.bottle, "bottle"],
		],
	},
] as const satisfies ReadonlyArray<{
	at: number;
	clock: string;
	poster: keyof typeof alt;
	frames: readonly (readonly [number, keyof typeof alt])[];
}>;

export const storyLength = HUNGRY_CAT_SELECTION.duration * 1000;

export function storyFrame(position: number, poster = false) {
	const scene = scenes.findLast((item) => position >= item.at) ?? scenes[0];
	const frame = scene.frames.findLast(([ms]) => ms <= position);
	const file = poster ? scene.poster : (frame?.[1] ?? scene.poster);
	return { scene, file, alt: alt[file] };
}

// Optional editable captions for the original dialogue and sound cues.
// An actual performance may have slightly different timing.
export const cues = [
	{ at: timing.wake, text: lines.wake },
	{ at: timing.stare, text: lines.snooze },
	{ at: HUNGRY_CAT_BEATS[1].at, text: "[Scratching]" },
	{ at: timing.turn, text: lines.wall },
	{ at: HUNGRY_CAT_BEATS[2].at, text: "[Sobs fade to silence]" },
	{ at: timing.ask, text: lines.ask },
	{ at: timing.reply, text: lines.reply },
	{ at: timing.yowl, text: "[Yowling]" },
	{ at: HUNGRY_CAT_BEATS[4].at, text: lines.water },
	{ at: timing.bottle, text: "[Bottle clatters]" },
] as const;

export function catCaptions() {
	const stamp = (ms: number) =>
		"00:00:" +
		String(Math.floor(ms / 1000)).padStart(2, "0") +
		"," +
		String(ms % 1000).padStart(3, "0");
	return (
		cues
			.map(({ at, text }, index) =>
				[index + 1, stamp(at) + " --> " + stamp(cues[index + 1]?.at ?? storyLength), text].join(
					"\r\n",
				),
			)
			.join("\r\n\r\n") + "\r\n"
	);
}

// ASS can set a fixed center anchor and outline independently of the bottom
// dialogue subtitles. The 9:16 play resolution scales to either output tier.
export function catClockTrack() {
	const stamp = (ms: number) => "0:00:" + (ms / 1000).toFixed(2).padStart(5, "0");
	return [
		"[Script Info]",
		"ScriptType: v4.00+",
		"PlayResX: 1080",
		"PlayResY: 1920",
		"ScaledBorderAndShadow: yes",
		"",
		"[V4+ Styles]",
		"Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
		"Style: Clock,Arial,64,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,4,0,5,0,0,0,1",
		"",
		"[Events]",
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
		...HUNGRY_CAT_BEATS.map(
			({ at, clock }, i) =>
				`Dialogue: 0,${stamp(at)},${stamp(HUNGRY_CAT_BEATS[i + 1]?.at ?? storyLength)},Clock,,0,0,0,,${clock}`,
		),
		"",
	].join("\r\n");
}
