import {
	getVideoModel,
	HAPPYWAN_VIDEO_KEYS,
	isHappyWanVideo,
	validateVideoModelSelection,
	type HappyWanVideoKey,
} from "@repo/config/video-models";

import type { VideoDraft } from "../video-v1/model";

export const HAPPY_WAN_PATH = "/happywan";
export const [STANDARD, PRIME] = HAPPYWAN_VIDEO_KEYS;
const model = getVideoModel(STANDARD)!;
export const SETTINGS = model.groups[0]!;

export const studioTool = {
	scope: "happywan",
	locale: "en",
	initialDraft: {
		...model.defaults["text-to-video"]!,
		productKey: STANDARD,
		mode: "text-to-video",
		prompt: "",
		inputAssetId: null,
	} satisfies VideoDraft,
	accepts(this: void, draft: VideoDraft) {
		return (
			!draft.frontRow && isHappyWanVideo(draft.productKey) && validateVideoModelSelection(draft)
		);
	},
} as const;

export type Rate = { seconds: number; base: number; extra: number; annualExtra: number };
export type StudioPlan = Record<HappyWanVideoKey, { ready: boolean; rates: Record<string, Rate> }>;

export function estimate(rate: Rate, duration: number, annual = false) {
	return rate.base + (duration - rate.seconds) * (annual ? rate.annualExtra : rate.extra);
}

// Short, editable directions for these camera moves. The examples play independently
// of the requested model, length, sound setting and private first frame.
export const SHOTS = [
	{
		id: "fireline",
		title: "Fireline",
		move: "Low-angle orbit",
		seconds: 15,
		description:
			"A firefighter rises against a wall of flames. The camera circles below the visor as sparks drift overhead.",
		prompt:
			"Start low on a firefighter crouching in the dark. As they rise, circle slowly around them, keeping the helmet against a wall of orange flame. Embers float past the lens. Crackling fire and a low string swell.",
	},
	{
		id: "red-canyon",
		title: "Red Canyon",
		move: "FPV fly-through",
		seconds: 10,
		description:
			"A first-person flight skims a rust-red ridge, banks between rock walls and opens onto a sunlit canyon.",
		prompt:
			"Fly just above the spine of a rust-red canyon on Mars. Bank sharply between two rock faces, then level out as the view opens to a pale sun. A rush of wind cuts through the rising score.",
	},
	{
		id: "orbit",
		title: "Orbit",
		move: "360° tracking shot",
		seconds: 15,
		description:
			"The view circles a pilot at a spacecraft console, passing behind the seat before returning to her face.",
		prompt:
			"A pilot taps a glowing console in a dark cockpit. Make a steady 360-degree move around her chair, briefly passing behind the headrest. Finish on her concentrated expression. Soft electronic beeps over a constant engine hum.",
	},
	{
		id: "first-light",
		title: "First Light",
		move: "Spiral reveal",
		seconds: 20,
		description:
			"The camera spirals up a tree with a red squirrel, then emerges above a misty forest at sunrise.",
		prompt:
			"Follow a red squirrel racing up an old oak. Spiral up the trunk with it, slip between the leaves and rise into the sunlight above a sea of mist. Birdsong gives way to a bright orchestral finish.",
	},
] as const;
export type Shot = (typeof SHOTS)[number];
export function shotPath(shot: Shot, suffix: ".mp4" | ".webp" | "-thumb.webp" | ".vtt") {
	return "/videos/happywan/" + shot.id + suffix;
}
