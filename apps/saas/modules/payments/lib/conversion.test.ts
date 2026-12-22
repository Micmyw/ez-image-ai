import { describe, expect, it, vi } from "vitest";
const track = vi.hoisted(() => vi.fn().mockResolvedValue("sent"));
vi.mock("@repo/utils/lib/growth-analytics-browser", () => ({ trackBrowserGrowthEvent: track }));
import { trackCheckoutStage, trackPricingSelection } from "./conversion";

describe("checkout observations", () => {
	it("keeps offer clicks and interval changes separate from purchase intent", () => {
		track.mockClear();
		trackPricingSelection("navigation");
		trackPricingSelection("credits");
		trackPricingSelection("credit-packs");
		trackPricingSelection("month");
		trackPricingSelection("year");
		trackPricingSelection("plan", "creator");
		trackPricingSelection("image-pass");
		expect(track.mock.calls.map(([event]) => event)).toEqual([
			{ name: "pricing_navigation_clicked", properties: {} },
			{ name: "pricing_credits_clicked", properties: {} },
			{ name: "pricing_credit_packs_selected", properties: {} },
			{ name: "pricing_monthly_selected", properties: {} },
			{ name: "pricing_yearly_selected", properties: {} },
			{ name: "pricing_plan_selected", properties: { plan: "creator" } },
			{ name: "image_pass_offer_clicked", properties: {} },
		]);
	});
	it.each(["PLAN", "CREDIT_PACK", "IMAGE_PASS"] as const)(
		"tracks %s without storing error text or payment identifiers",
		(kind) => {
			trackCheckoutStage("purchase_clicked", kind);
			trackCheckoutStage(
				"checkout_failed",
				kind,
				Object.assign(new Error("private provider response"), { code: "CONFLICT" }),
			);
			expect(track).toHaveBeenLastCalledWith({
				name: "checkout_failed",
				properties: { productKind: kind, errorCategory: "conflict" },
			});
			expect(JSON.stringify(track.mock.calls)).not.toContain("private provider response");
		},
	);
	it("analytics rejection cannot reject the purchase action", async () => {
		track.mockRejectedValueOnce(new Error("offline"));
		expect(() => trackCheckoutStage("checkout_requested", "PLAN")).not.toThrow();
		await Promise.resolve();
	});
});
