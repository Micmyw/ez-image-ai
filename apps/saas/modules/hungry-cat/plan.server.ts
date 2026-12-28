import {
	HUNGRY_CAT_RESOLUTIONS,
	HUNGRY_CAT_SELECTION,
	type HungryCatResolution,
} from "@repo/config/hungry-cat";
import { resolveVideoModelPrice } from "@repo/config/video-pricing.server";
import { videoV1Readiness, type VideoV1Bindings } from "@repo/config/video-v1";
import { getVideoWorkflowReadinessBindings } from "@repo/jobs/video-v1/workflow-binding";

export type CatPrices = Record<HungryCatResolution, string>;

// An offline or disabled public page still has the last approved standard estimates.
// The authenticated catalog, confirmation and reservation never use this fallback.
export function hungryCatPlan(
	env: Record<string, string | undefined> = process.env,
	bindings: VideoV1Bindings = getVideoWorkflowReadinessBindings(),
) {
	const { productKey, sound } = HUNGRY_CAT_SELECTION;
	let ready =
		env.VIDEO_V1_ACCESS === "authenticated" &&
		videoV1Readiness(env, bindings, { multiModel: true, productKey, sound }).ready;
	const prices: CatPrices = { "768p": "181", "2k": "511" };
	for (const resolution of HUNGRY_CAT_RESOLUTIONS) {
		try {
			prices[resolution] = resolveVideoModelPrice(
				{ ...HUNGRY_CAT_SELECTION, resolution },
				env,
			).credits.toString();
		} catch {
			ready = false;
		}
	}
	return { ready, prices };
}
