import { HAPPYWAN_VIDEO_KEYS } from "@repo/config/video-models";
import {
	resolveHappyWanRetailCredits,
	resolveVideoModelPrice,
} from "@repo/config/video-pricing.server";
import { videoV1Readiness, type VideoV1Bindings } from "@repo/config/video-v1";
import { getVideoWorkflowReadinessBindings } from "@repo/jobs/video-v1/workflow-binding";

import { SETTINGS, type Rate, type StudioPlan } from "./studio";

/** Six public credit schedules, never provider IDs, prices, private bindings or customer data. */
export function happyWanPlan(
	env: Record<string, string | undefined> = process.env,
	bindings: VideoV1Bindings = getVideoWorkflowReadinessBindings(),
): StudioPlan {
	const plan = {} as StudioPlan;
	for (const productKey of HAPPYWAN_VIDEO_KEYS) {
		let ready =
			env.VIDEO_V1_ACCESS === "authenticated" &&
			videoV1Readiness(env, bindings, { multiModel: true, productKey, sound: true }).ready;
		const rates: Record<string, Rate> = {};
		for (const resolution of SETTINGS.resolutions) {
			const selection = {
				productKey,
				resolution,
				mode: "text-to-video",
				sound: true,
				duration: 5,
			} as const;
			const { rateCard } = resolveHappyWanRetailCredits(selection);
			rates[resolution] = {
				seconds: rateCard.baselineSeconds,
				base: rateCard.baselineCredits,
				extra: rateCard.standardCreditsPerExtraSecond,
				annualExtra: rateCard.annualCreditsPerExtraSecond,
			};
			if (ready) {
				try {
					// Both ends of each linear schedule must cover the configured costs.
					for (const duration of [SETTINGS.durations[0]!, SETTINGS.durations.at(-1)!])
						resolveVideoModelPrice({ ...selection, duration }, env);
				} catch {
					ready = false;
				}
			}
		}
		plan[productKey] = { ready, rates };
	}
	return plan;
}
