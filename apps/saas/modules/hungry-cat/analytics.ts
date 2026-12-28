import type { GrowthAnalyticsProperties } from "@repo/utils/lib/growth-analytics";
import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";

import { HUNGRY_CAT_PATH } from "../portrait-trends/lib/paths";

type CatObservation = Extract<
	NonNullable<GrowthAnalyticsProperties["portrait"]>,
	{ tool: "hungry-cat" }
>;
type Selection<T> = T extends CatObservation ? Omit<T, "tool"> : never;

export function trackCat(selection: Selection<CatObservation>) {
	const url = new URL(window.location.href);
	if (
		url.pathname !== HUNGRY_CAT_PATH ||
		url.searchParams.has("videoJob") ||
		url.searchParams.has("videoResume")
	)
		return;
	void trackBrowserGrowthEvent({
		name: "portrait_tool_observed",
		properties: { portrait: { tool: "hungry-cat", ...selection } },
	});
}
