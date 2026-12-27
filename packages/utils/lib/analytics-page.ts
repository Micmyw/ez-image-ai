import { portraitToolForPath } from "@repo/config/homepage-ideas";
import { PORTRAIT_PACK_PATH } from "@repo/config/portrait-packs";

import {
	collectFirstTouchAttribution,
	sanitizeAttributionPath,
} from "./acquisition-attribution-core";
import type { StarterEntry } from "./pvuv";

const publicPaths = new Set([
	"/",
	"/pricing",
	"/image-pass",
	"/create",
	"/try",
	"/image-to-image",
	"/reference-image-editor",
	"/photo-to-coloring-page",
	"/gta-6-wallpaper",
	"/gta-loading-screen-generator",
	"/models",
	"/blog",
	"/docs",
	"/examples",
	"/privacy",
	"/terms",
	"/contact",
	"/changelog",
	"/video-effects/hotel-lobby-ai",
]);

/** Only reviewed public route shapes; never send private IDs, prompts or arbitrary query values. */
export function publicAnalyticsPath(url: URL): string | null {
	const path = sanitizeAttributionPath(url.pathname, url.origin);
	return path && (publicPaths.has(path) || /^\/(blog|docs|models)\//.test(path)) ? path : null;
}

const authenticationPaths = new Set([
	"/auth/login",
	"/auth/signup",
	"/auth/verify",
	"/auth/forgot-password",
	"/auth/reset-password",
]);

// Some public editor pages are outside the pageview tracker. Keep this extension
// specific to the editor offer and its inline plan picker, with no arbitrary slug or query.
const starterEditorPaths = new Set([
	"/",
	"/create",
	"/image-to-image",
	"/reference-image-editor",
	"/photo-to-coloring-page",
	"/ai-gif-generator",
	"/ai-svg-generator",
	"/christmas-wallpaper",
	"/gpt-image-2-6-flare",
	"/gpt-image-2-6-sunburst",
	"/minimax-h3-image",
	"/nano-banana-3",
	"/seedream-5-5",
]);

/** Extra first-party diagnostic paths do not enable vendor analytics or expose query values. */
export function growthAnalyticsPath(url: URL, starterEntry?: StarterEntry): string | null {
	const pathname = url.pathname.replace(/\/$/, "") || "/";
	// Only first-party observations need the tool path. Do not opt these editors into replay.
	if (
		portraitToolForPath(pathname) &&
		(!starterEntry || starterEntry === "plan_picker" || starterEntry === "editor_offer")
	)
		return pathname;
	if (starterEntry) {
		const path = publicAnalyticsPath(url);
		if (starterEntry === "editor_offer" || starterEntry === "plan_picker") {
			if (starterEditorPaths.has(pathname)) return pathname;
			if (starterEntry === "editor_offer" && !path?.match(/^\/(blog|models)\//)) return null;
		}
		return path;
	}
	return (
		publicAnalyticsPath(url) ??
		(authenticationPaths.has(url.pathname) || url.pathname === PORTRAIT_PACK_PATH
			? url.pathname
			: null)
	);
}

export function isAuthenticationAnalyticsPath(path: string | null): boolean {
	return Boolean(path && authenticationPaths.has(path));
}

export function sanitizeGrowthAnalyticsPath(
	value: string,
	origin: string,
	starterEntry?: StarterEntry,
): string | null {
	try {
		if (
			value.includes("\\") ||
			Array.from(value).some((character) => character.charCodeAt(0) <= 32)
		)
			return null;
		const url = new URL(value, origin);
		if (url.origin !== new URL(origin).origin || url.username || url.password) return null;
		return growthAnalyticsPath(url, starterEntry);
	} catch {
		return null;
	}
}

export function analyticsPageLocation(url: URL): string {
	const path = publicAnalyticsPath(url);
	if (!path) return `${url.origin}/`;
	const attribution = collectFirstTouchAttribution(url.href, "");
	const safe = new URL(path, url.origin);
	for (const [parameter, value] of [
		["utm_source", attribution.utmSource],
		["utm_medium", attribution.utmMedium],
		["utm_campaign", attribution.utmCampaign],
		["utm_term", attribution.utmTerm],
		["utm_content", attribution.utmContent],
	])
		if (value) safe.searchParams.set(parameter!, value);
	return safe.href;
}
