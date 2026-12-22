import {
	getVideoModel,
	SEEDANCE_26_VIDEO_KEY,
	validateVideoModelSelection,
} from "@repo/config/video-models";

import type { VideoDraft } from "../video-v1/model";

const model = getVideoModel(SEEDANCE_26_VIDEO_KEY)!;
export const SETTINGS = model.groups[0]!;
export const seedanceTool = {
	scope: "seedance-2-6",
	initialDraft: {
		...model.defaults["text-to-video"]!,
		productKey: SEEDANCE_26_VIDEO_KEY,
		mode: "text-to-video",
		prompt: "",
		inputAssetId: null,
	} satisfies VideoDraft,
	accepts(this: void, draft: VideoDraft) {
		return draft.productKey === SEEDANCE_26_VIDEO_KEY && validateVideoModelSelection(draft);
	},
} as const;

export function estimate(
	rate: { base: number; seconds: number; extra: number; annualExtra: number },
	duration: number,
	annual = false,
) {
	return rate.base + (duration - rate.seconds) * (annual ? rate.annualExtra : rate.extra);
}
export const SEEDANCE_PATH = "/seedance-2-6";

export const CLIPS = [
	{ id: "runway", starts: [0, 6, 15], seconds: 24, aspectRatio: "16:9" },
	{ id: "orbit", starts: [0, 8, 16], seconds: 29, aspectRatio: "21:9" },
	{ id: "eye", starts: [0, 7, 17], seconds: 28, aspectRatio: "16:9" },
] as const;

export type Clip = (typeof CLIPS)[number];
export const FEATURED = CLIPS[2];
export function coverPath(clip: Clip) {
	return clip.id === "orbit" ? "/videos/seedance-2-6/orbit-sky.webp" : clipPath(clip, ".webp");
}
export function shotPath(clip: Clip, index: number) {
	return `/videos/seedance-2-6/${clip.id}-shot-${index}.webp`;
}

export function clipPath(clip: Clip, suffix: ".mp4" | ".webp" | "-thumb.webp" | `.${string}.vtt`) {
	return `/videos/seedance-2-6/${clip.id}${suffix}`;
}

function clock(second: number) {
	return "0:" + String(second).padStart(2, "0");
}

export function timeRange(clip: Clip, index: number) {
	return clock(clip.starts[index]!) + "–" + clock(clip.starts[index + 1] ?? clip.seconds);
}

export function timedPrompt(clip: Clip, shots: readonly string[]) {
	return shots
		.flatMap((shot, index) => (shot.trim() ? [timeRange(clip, index) + "  " + shot.trim()] : []))
		.join("\n\n");
}
