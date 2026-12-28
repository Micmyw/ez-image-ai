import { z } from "zod";

// The ordinary H3 image picker still offers only a first frame with the source ratio.
export const hungryCatPreset = z.literal("five-am-pov-v1");
export const HUNGRY_CAT_TITLE = "Hungry Cat at 5 AM";
export const HUNGRY_CAT_SELECTION = {
	hungryCat: hungryCatPreset.value,
	productKey: "video-minimax-h3",
	mode: "image-to-video",
	aspectRatio: "9:16",
	duration: 15,
	sound: true,
} as const;
export const HUNGRY_CAT_RESOLUTIONS = ["768p", "2k"] as const;
// The clock jumps ten minutes during a 15-second clip. Share its edit points
// with the server script, public storyboard and downloadable captions.
export const HUNGRY_CAT_BEATS = [
	{ at: 0, clock: "5:00am" },
	{ at: 2700, clock: "5:03am" },
	{ at: 5200, clock: "5:06am" },
	{ at: 7700, clock: "5:08am" },
	{ at: 12000, clock: "5:10am" },
] as const;

// Within-shot timing, in milliseconds from the start of the video. The prompt
// requests these marks. Only the storyboard and caption file can enforce them.
export const HUNGRY_CAT_ACTIONS = {
	land: 250,
	wake: 450,
	stare: 1650,
	turn: 3850,
	ask: 8200,
	reply: 9450,
	yowl: 10450,
	bottle: 14150,
} as const;

export const HUNGRY_CAT_LINES = {
	wake: "Yo. I'm starving.",
	snooze: "Five more minutes.",
	wall: "I'm starving over here!",
	ask: "Can I eat now?",
	reply: "It can wait.",
	water: "Okay. Your water can wait too.",
} as const;

export type HungryCatResolution = (typeof HUNGRY_CAT_RESOLUTIONS)[number];

export function matchesHungryCatSelection(value: {
	hungryCat?: unknown;
	productKey: string;
	mode: string;
	aspectRatio: string;
	duration: number;
	sound: boolean;
	resolution: string;
	frontRow?: unknown;
	veoTier?: unknown;
}) {
	const fixed = HUNGRY_CAT_SELECTION;
	return (
		value.hungryCat === fixed.hungryCat &&
		value.productKey === fixed.productKey &&
		value.mode === fixed.mode &&
		value.aspectRatio === fixed.aspectRatio &&
		value.duration === fixed.duration &&
		value.sound === fixed.sound &&
		HUNGRY_CAT_RESOLUTIONS.some((resolution) => resolution === value.resolution) &&
		value.frontRow === undefined &&
		value.veoTier === undefined
	);
}

export function validHungryCatPhoto(width: number, height: number) {
	const short = Math.min(width, height);
	const long = Math.max(width, height);
	return short >= 256 && long <= 5760 && long * 2 <= short * 5;
}
