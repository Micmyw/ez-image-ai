import { getPlanEntitlement, isPaidPlanId, type PaidPlanId } from "@repo/config/client";
import { isLocale } from "@repo/i18n";

export type UpgradeSelection = {
	planId: PaidPlanId;
	interval: "month" | "year";
	view?: "plans" | "credit-packs";
	/** Display-only editor estimate. Never read from a link or forwarded to checkout. */
	creditsPerEdit?: number;
	/** Only an explicit dismissal can discard an inline editor checkout snapshot. */
	onDismiss?: () => void;
};

export const defaultUpgradeSelection: UpgradeSelection = { planId: "ultimate", interval: "year" };

export function upgradeHref(selection: UpgradeSelection, locale = "en") {
	const search = new URLSearchParams({ plan: selection.planId, interval: selection.interval });
	if (selection.view === "credit-packs") search.set("view", "credit-packs");
	if (isLocale(locale) && locale !== "en") search.set("lang", locale);
	return `/pricing?${search}`;
}

export function parseUpgradeSelection(search: URLSearchParams): UpgradeSelection | null {
	const planId = search.get("plan");
	if (!isPaidPlanId(planId)) return null;
	const interval = search.get("interval") === "month" ? "month" : "year";
	if (!getPlanEntitlement(planId).prices.some((price) => price.interval === interval)) return null;
	return {
		planId,
		interval,
		view: search.get("view") === "credit-packs" ? "credit-packs" : "plans",
	};
}
