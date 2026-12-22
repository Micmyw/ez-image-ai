import type { PaidPlanId } from "@repo/config/client";
import { PRICING_EVENTS } from "@repo/config/pricing-events";
import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { hasGrowthAnalyticsConsent } from "@repo/utils/lib/growth-analytics-cookie";
import type { StarterActionName, StarterEntry } from "@repo/utils/lib/pvuv";

type ProductKind = "PLAN" | "CREDIT_PACK" | "IMAGE_PASS";
type Stage = "purchase_clicked" | "checkout_requested" | "checkout_redirected" | "checkout_failed";

export function trackPricingSelection(
	...[action, plan]: [Exclude<keyof typeof PRICING_EVENTS, "plan">] | ["plan", PaidPlanId]
) {
	void trackBrowserGrowthEvent({
		name: PRICING_EVENTS[action],
		properties: plan ? { plan } : {},
	}).catch(() => undefined);
}

export function trackStarterAction(name: StarterActionName) {
	void trackBrowserGrowthEvent({
		name,
		properties: { starterEntry: "plan_picker" },
	}).catch(() => undefined);
}

// One impression per mounted CTA. A fast explicit activation also proves visibility.
const seen = new WeakSet<HTMLElement>();

export function trackStarterView(starterEntry: StarterEntry, target: HTMLElement) {
	if (seen.has(target) || typeof document === "undefined") return;
	try {
		if (!hasGrowthAnalyticsConsent(document.cookie ?? "")) return;
	} catch {
		// Optional analytics must not interrupt checkout in a restricted browser.
		return;
	}
	seen.add(target);
	void trackBrowserGrowthEvent({
		name: "starter_plan_viewed",
		properties: { starterEntry },
	}).catch(() => undefined);
}

export function trackStarterClick(starterEntry: StarterEntry, target: HTMLElement) {
	trackStarterView(starterEntry, target);
	void trackBrowserGrowthEvent({
		name: "starter_plan_clicked",
		properties: { starterEntry },
	}).catch(() => undefined);
}

export function trackCheckoutStage(name: Stage, productKind: ProductKind, error?: unknown) {
	const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
	const errorCategory =
		name === "checkout_failed"
			? code === "CONFLICT"
				? "conflict"
				: code === "UNAUTHORIZED"
					? "unauthorized"
					: code === "SERVICE_UNAVAILABLE"
						? "unavailable"
						: error instanceof TypeError
							? "network"
							: "unknown"
			: undefined;
	void trackBrowserGrowthEvent({
		name,
		properties: { productKind, ...(errorCategory ? { errorCategory } : {}) },
	}).catch(() => undefined);
}
