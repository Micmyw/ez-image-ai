import { GENERATION_JOURNEY_OBSERVED } from "@repo/config/generation-journey";
import { PORTRAIT_PACK_OBSERVED } from "@repo/config/portrait-packs";
import { PRICING_EVENTS } from "@repo/config/pricing-events";
import type { GrowthAnalyticsEvent } from "@repo/utils/lib/growth-analytics";
import { isStarterEventName } from "@repo/utils/lib/pvuv";

/** Project only validated scalar diagnostics; never persist the inbound properties object. */
export function growthDiagnosticProjection(
	event: GrowthAnalyticsEvent,
): Record<string, string | number | boolean> | null {
	const properties = event.properties;
	if (event.name === "portrait_tool_observed" && properties.portrait) return properties.portrait;
	if (event.name === PRICING_EVENTS.plan && properties.plan) return { plan: properties.plan };
	if (isStarterEventName(event.name) && properties.starterEntry)
		return { starterEntry: properties.starterEntry };
	if (event.name === "photo_example_selected" && properties.photoExample)
		return { example: properties.photoExample };
	if (event.name === "reference_look_applied" && properties.referenceMode)
		return { referenceMode: properties.referenceMode };
	if (event.name === "result_version_selected" && properties.resultVersion)
		return { version: properties.resultVersion };
	if (event.name === GENERATION_JOURNEY_OBSERVED && properties.journey) {
		return {
			...properties.journey,
			...(properties.task_hash ? { jobHash: properties.task_hash } : {}),
		};
	}
	if (event.name === PORTRAIT_PACK_OBSERVED && properties.portraitPack) {
		return properties.portraitPack;
	}
	if (
		properties.photoStyle &&
		[
			"photo_style_shared",
			"photo_style_opened",
			"photo_style_recovery_selected",
			"next_photo_selected",
		].includes(event.name)
	) {
		return { photoStyle: properties.photoStyle };
	}
	const legacy = {
		...(properties.task_hash ? { task_hash: properties.task_hash } : {}),
		...(properties.latencyBucket ? { latencyBucket: properties.latencyBucket } : {}),
		...(properties.productKey ? { productKey: properties.productKey } : {}),
	};
	if (
		["homepage_idea_selected", "homepage_idea_preview_selected"].includes(event.name) &&
		properties.homepageIdea
	) {
		return {
			...legacy,
			homepageIdea: properties.homepageIdea,
			homepagePlacement: properties.homepagePlacement ?? "quick-start",
			...(properties.homepageIdea === "birthday-card" && properties.homepageVariant
				? { homepageVariant: properties.homepageVariant }
				: {}),
		};
	}
	const diagnostics = { ...legacy, ...(properties.experiment ?? properties.generation ?? {}) };
	return Object.keys(diagnostics).length ? diagnostics : null;
}
