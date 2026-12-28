import { portraitToolForPath, type PortraitTool } from "@repo/config/homepage-ideas";
import {
	growthConsentRevision,
	trackBrowserGrowthEvent,
} from "@repo/utils/lib/growth-analytics-browser";
import { hasGrowthAnalyticsConsent } from "@repo/utils/lib/growth-analytics-cookie";
import type { PortraitAction, PortraitLinkEntry } from "@repo/utils/lib/pvuv";
import type { MouseEvent } from "react";

import { isPublicAnalyticsLanding } from "../../shared/lib/public-analytics-landing";

export function trackPortraitAction(tool: PortraitTool, step: PortraitAction) {
	void trackBrowserGrowthEvent({
		name: "portrait_tool_observed",
		properties: { portrait: { tool, step } },
	});
}

// File preparation can finish after consent changes. Never count a pre-consent selection.
export function startPortraitSelection(tool: PortraitTool) {
	try {
		if (!hasGrowthAnalyticsConsent(document.cookie)) return;
	} catch {
		// A browser with storage disabled must still be able to select a photo.
		return;
	}
	const revision = growthConsentRevision();
	return () => {
		if (
			revision === growthConsentRevision() &&
			portraitToolForPath(window.location.pathname) === tool
		)
			trackPortraitAction(tool, "photo_selected");
	};
}

/** Clicks, including keyboard activation and middle-click. Never derive an event from navigation. */
export function portraitLinkEvents(href: string, entry: PortraitLinkEntry) {
	const tool = portraitToolForPath(href);
	if (!tool) return;
	function record(event: MouseEvent<HTMLAnchorElement>) {
		if (event.defaultPrevented || (event.type === "auxclick" && event.button !== 1)) return;
		if (window.location.pathname === href || event.currentTarget.getAttribute("href") !== href)
			return;
		if (!isPublicAnalyticsLanding(new URL(window.location.href))) return;
		void trackBrowserGrowthEvent({
			name: "portrait_tool_observed",
			properties: { portrait: { tool, step: "clicked", entry } },
		});
	}
	// Only the cat document permits its six original players. A client-side
	// transition from another document would retain that page's stricter CSP.
	const onNavigate =
		tool === "hungry-cat"
			? (event: { preventDefault: () => void }) => {
					event.preventDefault();
					window.location.assign(href);
				}
			: undefined;
	return { onClick: record, onAuxClick: record, onNavigate };
}
