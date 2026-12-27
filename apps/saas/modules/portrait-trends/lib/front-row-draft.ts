import {
	FRONT_ROW_SELECTION,
	frontRowPrompt,
	matchesFrontRow,
	type FrontRowPreset,
} from "@repo/config/front-row";

import type { VideoDraft } from "../../video-v1/model";

export function frontRowSettings(frontRow: FrontRowPreset, sound: boolean) {
	return { frontRow, sound, prompt: frontRowPrompt(frontRow, sound) };
}

export const frontRowTool = {
	scope: "fashion-show-front-row-ai",
	locale: "en",
	initialDraft: {
		...FRONT_ROW_SELECTION,
		...frontRowSettings("couture-v1", false),
		inputAssetId: null,
	} satisfies VideoDraft,
	accepts: matchesFrontRow,
} as const;
