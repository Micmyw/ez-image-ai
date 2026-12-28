import { getVideoModel } from "@repo/config/video-models";

import {
	videoSelectionAvailable,
	videoSelectionCredits,
	videoSelectionPricing,
} from "../video-v1/model";
import type { useVideoWorkspace } from "../video-v1/VideoWorkspace";
import type { StudioModel, StudioPlan } from "./studio";

type Workspace = ReturnType<typeof useVideoWorkspace>;

export function studioQuote(workspace: Workspace) {
	return workspace.confirmation
		? (workspace.pendingPrice ?? workspace.quote)
		: workspace.quoteExpired
			? null
			: workspace.quote;
}

// Suggest only an available, shorter version of this exact model, ratio, audio
// and input mode. A public estimate is never evidence that the account can afford it.
export function shorterWithinBalance(workspace: Workspace, balance: string) {
	if (
		workspace.draft.frontRow ||
		workspace.draft.hungryCat ||
		!workspace.enabled ||
		workspace.confirmation ||
		!/^\d+$/.test(balance)
	)
		return null;
	const catalog = {
		accessAllowed: workspace.registered && !workspace.catalogError,
		models: workspace.models,
	};
	const durations =
		getVideoModel(workspace.draft.productKey)?.groups.find(
			(group) => group.mode === workspace.draft.mode,
		)?.durations ?? [];
	for (let i = durations.length - 1; i >= 0; i--) {
		const duration = durations[i]!;
		if (duration >= workspace.draft.duration) continue;
		const variant = { ...workspace.draft, duration };
		const credits = videoSelectionCredits(variant, catalog);
		if (credits && BigInt(credits) <= BigInt(balance) && videoSelectionAvailable(variant, catalog))
			return { duration, credits };
	}
	return null;
}

// A saved confirmation or changed quote outranks a refreshed catalog for its own
// selection only. Never infer an annual discount from an anonymous estimate.
export function studioPrice(
	workspace: Workspace,
	plan: StudioPlan,
	productKey: StudioModel,
	duration: number,
) {
	const current =
		productKey === workspace.draft.productKey && duration === workspace.draft.duration;
	const quote = current ? studioQuote(workspace) : null;
	const selection = { ...workspace.draft, productKey, duration };
	const catalog = {
		accessAllowed: workspace.registered && !workspace.catalogError,
		models: workspace.models,
	};
	const credits = current
		? (quote?.credits ?? workspace.previewCredits)
		: videoSelectionCredits(selection, catalog);
	const pricing = current
		? quote
			? quote.pricing
			: workspace.previewPricing
		: videoSelectionPricing(selection, catalog);
	if (credits) {
		return {
			estimated: false,
			credits,
			standard: pricing?.standardCredits ?? credits,
			annual: pricing?.annualCredits ?? null,
			isAnnual: pricing?.audience === "annual",
		};
	}
	const estimate = plan[productKey].estimates[duration]!;
	return { estimated: true, credits: estimate.standard, ...estimate, isAnnual: false };
}
