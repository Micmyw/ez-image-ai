import { MAGI_VIDEO_KEY, getVideoModel } from "@repo/config/video-models";

import type { VideoDraft } from "../video-v1/model";
import { CLIPS, type Clip } from "./clips";

export const MAGI_PATH = "/magi-2";
export const SEEDANCE_KEY = "video-seedance-2-5";
export const SHOTS = ["coast", "amber", "alpine"] as const;
export type Shot = (typeof SHOTS)[number];
export type Example = Clip | Shot;
export const EXAMPLES = [...CLIPS, ...SHOTS] as const;
export const QUICK_DURATIONS = [4, 8, 15, 30] as const;
export const STUDIO_MODELS = [MAGI_VIDEO_KEY, SEEDANCE_KEY] as const;
export type StudioModel = (typeof STUDIO_MODELS)[number];
export const FORMATS = getVideoModel(MAGI_VIDEO_KEY)!.groups[0]!.aspectRatios;
export const DURATIONS = getVideoModel(MAGI_VIDEO_KEY)!.groups[0]!.durations;

export function isStudioDraft(draft: VideoDraft) {
	return (
		STUDIO_MODELS.some((key) => key === draft.productKey) &&
		draft.resolution === "1080p" &&
		FORMATS.includes(draft.aspectRatio) &&
		DURATIONS.includes(draft.duration)
	);
}

export function studioTool(locale: string) {
	return {
		scope: "magi-2" as const,
		locale,
		accepts: isStudioDraft,
		initialDraft: {
			productKey: MAGI_VIDEO_KEY,
			mode: "text-to-video",
			prompt: "",
			duration: DURATIONS[0]!,
			resolution: "1080p",
			aspectRatio: "16:9",
			sound: true,
			inputAssetId: null,
		} satisfies VideoDraft,
	};
}

export type StudioPlan = Record<
	StudioModel,
	{
		ready: boolean;
		estimates: Record<number, { standard: string; annual: string }>;
	}
>;
