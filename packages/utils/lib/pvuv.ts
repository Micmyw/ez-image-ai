import { analyticsCookieValue, resolveAnalyticsPolicy } from "./analytics-policy";

export const PORTRAIT_LINK_ENTRIES = [
	"image_tools",
	"video_templates",
	"desktop_menu",
	"mobile_menu",
	"sidebar",
	"footer",
	"related_tool",
] as const;
export type PortraitLinkEntry = (typeof PORTRAIT_LINK_ENTRIES)[number];
export const PORTRAIT_ACTIONS = [
	"upload_clicked",
	"photo_selected",
	"sign_in_clicked",
	"generate_clicked",
] as const;
export type PortraitAction = (typeof PORTRAIT_ACTIONS)[number];

// Stable, public categories only. Player URLs, creator handles and post IDs stay off the wire.
export const CAT_TIKTOK_REFERENCES = ["tk_black", "tk_skit", "tk_original"] as const;
export const CAT_REFERENCES = [
	"ig_siamese",
	"ig_calico",
	"ig_ginger",
	...CAT_TIKTOK_REFERENCES,
] as const;
export type CatReference = (typeof CAT_REFERENCES)[number];
export const CAT_REFERENCE_STEPS = [
	"reference_viewed",
	"reference_selected",
	"reference_error",
	"reference_opened",
] as const;
export const CAT_SCRIPT_STEPS = [
	"storyboard_selected",
	"script_opened",
	"captions_clicked",
	"clock_clicked",
] as const;

export const PVUV_SITE = "rTVWLsSg";
export const PVUV_ORIGIN = "https://ezimageai.com";

export const REFERENCE_LOOK_MODES = ["background", "style", "lighting"] as const;
export type ReferenceLookMode = (typeof REFERENCE_LOOK_MODES)[number];

export const STARTER_ENTRIES = [
	"homepage_popup",
	"homepage_pricing",
	"create_pricing",
	"pricing_page",
	"plan_picker",
	"editor_offer",
] as const;
export type StarterEntry = (typeof STARTER_ENTRIES)[number];

export const STARTER_ACTION_NAMES = [
	"starter_sign_in_requested",
	"starter_checkout_requested",
	"starter_checkout_redirected",
	"starter_checkout_failed",
] as const;
export type StarterActionName = (typeof STARTER_ACTION_NAMES)[number];
export const STARTER_EVENT_NAMES = [
	"starter_plan_viewed",
	"starter_plan_clicked",
	...STARTER_ACTION_NAMES,
] as const;
export type StarterEventName = (typeof STARTER_EVENT_NAMES)[number];

export function isStarterEventName(name: string): name is StarterEventName {
	return STARTER_EVENT_NAMES.some((event) => event === name);
}

export function pvuvVisitorId(cookie: string) {
	const value = analyticsCookieValue(cookie, "_pv_id");
	return value && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : undefined;
}

/** The server must be able to expire or withdraw permission even when a payment arrives without a browser. */
export function pvuvConsentUntil(headers: Headers, now = Date.now()): Date | null {
	if (!resolveAnalyticsPolicy(headers).analyticsAllowed) return null;
	const cookie = headers.get("cookie") ?? "";
	const explicit = analyticsCookieValue(cookie, "consent") === "true";
	const deadline = Number(analyticsCookieValue(cookie, "pvuv_consent_until"));
	const maximum = now + (explicit ? 30 : 1) * 86_400_000;
	// Older consent cookies have no recorded expiry. Use the current visit for at most one day.
	if (!Number.isSafeInteger(deadline) || !deadline) return new Date(now + 86_400_000);
	return deadline > now ? new Date(Math.min(deadline, maximum)) : null;
}
