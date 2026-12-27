import { portraitToolForPath, type PortraitTool } from "@repo/config/homepage-ideas";
import type { GrowthAnalyticsEvent } from "@repo/utils/lib/growth-analytics";
import type { PortraitLinkEntry } from "@repo/utils/lib/pvuv";
import type { PortraitPvuvEvent } from "@repo/utils/lib/pvuv-server";

function entryClick(
	tool: PortraitTool,
	entry: PortraitLinkEntry | "homepage_popup" | "quick_start",
): PortraitPvuvEvent {
	// PVUV aggregates property values across goals. Use a distinct dimension for each tool.
	return tool === "animal-twin"
		? { name: "animal_twin_clicked", props: { animal_twin_entry: entry } }
		: { name: "front_row_clicked", props: { front_row_entry: entry } };
}

/** Undefined is unrelated. Reject conflicting paths and placements before recording the click. */
export function portraitEvent(
	{ name, properties }: GrowthAnalyticsEvent,
	path: string | null,
): PortraitPvuvEvent | false | undefined {
	const { portrait, homepageIdea, homepagePlacement, generation } = properties;
	if (name === "portrait_showcase_viewed") return path === "/" && { name };
	if (
		(name === "homepage_idea_selected" || name === "homepage_idea_preview_selected") &&
		(homepageIdea === "animal-twin" || homepageIdea === "front-row")
	) {
		if (path !== "/" || properties.status !== "selected") return false;
		if (homepagePlacement === "quick-start")
			return (
				homepageIdea === "animal-twin" &&
				name === "homepage_idea_selected" &&
				entryClick(homepageIdea, "quick_start")
			);
		if (homepagePlacement !== "showcase") return false;
		if (name === "homepage_idea_selected") return entryClick(homepageIdea, "homepage_popup");
		return {
			name:
				homepageIdea === "animal-twin"
					? "animal_twin_preview_selected"
					: "front_row_preview_selected",
		};
	}

	const current = portraitToolForPath(path);
	if (name === "portrait_tool_observed" && portrait) {
		const { tool, step } = portrait;
		if (step === "clicked") {
			if (current === tool) return false;
			const { entry } = portrait;
			if (entry === "related_tool" && !current) return false;
			if (entry === "image_tools" && (path !== "/" || tool !== "animal-twin")) return false;
			if (entry === "video_templates" && (path !== "/" || tool !== "front-row")) return false;
			// Shared menus also appear on public pages outside the first-party path list.
			return entryClick(tool, entry);
		}
		if (current !== tool || (tool === "front-row" && step === "generate_clicked")) return false;
		return { name: `${tool === "animal-twin" ? "animal_twin" : "front_row"}_${step}` };
	}

	// The shared video action emits these only for an actual review or confirmation click.
	// Keep balance offers, catalog retries, passive price updates and replay out of the totals.
	if (
		current === "front-row" &&
		name === "generation_action_observed" &&
		generation?.mediaKind === "video" &&
		generation.publicModel === "video-happywan" &&
		generation.inputCount === 1 &&
		generation.duration === 8 &&
		generation.aspectRatio === "9:16"
	) {
		if (generation.phase === "quote") return { name: "front_row_generate_clicked" };
		if (generation.phase === "confirm") return { name: "front_row_confirm_clicked" };
	}
	return undefined;
}
