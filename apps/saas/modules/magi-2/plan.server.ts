import { MAGI_VIDEO_KEY } from "@repo/config/video-models";
import {
	calculateVideoRetailPrice,
	resolveMagiRetailCredits,
	resolveVideoModelPrice,
	resolveVideoRetailTarget,
	videoSupplierCostMicros,
	type VideoPricingSelection,
} from "@repo/config/video-pricing.server";
import { videoV1Readiness, type VideoV1Bindings } from "@repo/config/video-v1";
import { getVideoWorkflowReadinessBindings } from "@repo/jobs/video-v1/workflow-binding";

import { DURATIONS, STUDIO_MODELS, type StudioPlan } from "./studio";

// The historical video retail budget is a planning reference only. It cannot authorize
// a quote. Both tools have a single 1080p rate for text/one image, with or without audio.
function estimatedCredits(selection: VideoPricingSelection, annual: boolean) {
	if (selection.productKey === MAGI_VIDEO_KEY) {
		const rates = resolveMagiRetailCredits(selection);
		return annual ? rates.annualCredits : rates.standardCredits;
	}
	const target = resolveVideoRetailTarget(selection);
	return calculateVideoRetailPrice({
		...selection,
		providerCostMicros: videoSupplierCostMicros(selection),
		policy: {
			moderationBaseMicros: 5_100n,
			moderationPerSecondMicros: 200n,
			audioModerationPerSecondMicros: 0n,
			runtimeMicros: 100_000n,
			storageMicros: 10_000n,
			paymentFixedAllocationMicros: 0n,
			paymentFeeBps: 654n,
			nonBillableFailureBps: 1_000n,
			markupBps: annual ? target.annualMarkupBps : target.standardMarkupBps,
		},
	}).credits;
}

/** Only non-personal retail credits and readiness cross the server/client boundary. */
export function magiStudioPlan(
	env: Record<string, string | undefined> = process.env,
	bindings: VideoV1Bindings = getVideoWorkflowReadinessBindings(),
): StudioPlan {
	const plan = {} as StudioPlan;
	for (const productKey of STUDIO_MODELS) {
		let ready =
			env.VIDEO_V1_ACCESS === "authenticated" &&
			videoV1Readiness(env, bindings, { multiModel: true, productKey, sound: true }).ready;
		const estimates: StudioPlan[typeof productKey]["estimates"] = {};
		for (const duration of DURATIONS) {
			const selection = {
				productKey,
				duration,
				mode: "text-to-video",
				sound: true,
				resolution: "1080p",
			} as const;
			try {
				const price = resolveVideoModelPrice(selection, env);
				const standard = price.credits.toString();
				estimates[duration] = {
					standard,
					annual: price.pricingDetails.retail?.display.annualCredits ?? standard,
				};
			} catch {
				ready = false;
				estimates[duration] = {
					standard: estimatedCredits(selection, false).toString(),
					annual: estimatedCredits(selection, true).toString(),
				};
			}
		}
		plan[productKey] = { ready, estimates };
	}
	return plan;
}
