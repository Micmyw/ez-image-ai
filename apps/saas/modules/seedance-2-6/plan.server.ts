import { SEEDANCE_26_VIDEO_KEY } from "@repo/config/video-models";
import {
	resolveSeedance26RetailCredits,
	resolveVideoModelPrice,
} from "@repo/config/video-pricing.server";
import { videoV1Readiness, type VideoV1Bindings } from "@repo/config/video-v1";
import { getVideoWorkflowReadinessBindings } from "@repo/jobs/video-v1/workflow-binding";

import { SETTINGS } from "./studio";

// Only public site credits cross the boundary. The protected catalog replaces these
// estimates once signed in. The signed-in quote is always checked again at submission.
export function seedancePlan(
	env: Record<string, string | undefined> = process.env,
	bindings: VideoV1Bindings = getVideoWorkflowReadinessBindings(),
) {
	const productKey = SEEDANCE_26_VIDEO_KEY;
	let ready =
		env.VIDEO_V1_ACCESS === "authenticated" &&
		videoV1Readiness(env, bindings, { multiModel: true, productKey, sound: true }).ready;
	const rates: Record<
		string,
		{ base: number; seconds: number; extra: number; annualExtra: number }
	> = {};
	for (const resolution of SETTINGS.resolutions) {
		const selection = {
			productKey,
			resolution,
			duration: 5,
			mode: "text-to-video",
			sound: true,
		} as const;
		const { rateCard } = resolveSeedance26RetailCredits(selection);
		rates[resolution] = {
			base: rateCard.baselineCredits,
			seconds: rateCard.baselineSeconds,
			extra: rateCard.standardCreditsPerExtraSecond,
			annualExtra: rateCard.annualCreditsPerExtraSecond,
		};
		if (ready) {
			try {
				for (const duration of [SETTINGS.durations[0]!, SETTINGS.durations.at(-1)!])
					resolveVideoModelPrice({ ...selection, duration }, env);
			} catch {
				ready = false;
			}
		}
	}
	return { ready, rates };
}
