import { describe, expect, it } from "vitest";

import {
	getPlanEntitlement,
	getPlanAllowedImageSkuKeys,
	planIncludesImageSelection,
	PLAN_ENTITLEMENTS,
	resolvePlanEntitlement,
} from "./plans";
import { DEFAULT_PRODUCT_CONFIG, PLAN_IDS } from "./product";
import { planEntitlementSchema, productConfigSchema } from "./product-schemas";
import { getPublicConfig } from "./public";

describe("subscription plan catalog", () => {
	it("validates the built-in defaults without reparsing them on every cold start", () => {
		expect(productConfigSchema.parse(DEFAULT_PRODUCT_CONFIG)).toEqual(DEFAULT_PRODUCT_CONFIG);
		expect(PLAN_ENTITLEMENTS.map((plan) => plan.id)).toEqual(PLAN_IDS);
		for (const plan of PLAN_ENTITLEMENTS) expect(planEntitlementSchema.parse(plan)).toEqual(plan);
		expect(resolvePlanEntitlement({ planId: "unknown" }, "constructor").id).toBe("free");
	});
	it("includes GPT Image 2 1K alongside the two existing free 1K tiers", () => {
		const free = getPlanEntitlement("free");
		expect(free.allowedProducts).toEqual([
			"image-minimax-h3",
			"image-nano-banana-2-lite",
			"image-gpt-image-2",
		]);
		expect(getPlanAllowedImageSkuKeys(free)).toEqual([
			"minimax-h3-1k",
			"nano-banana-2-lite-1k",
			"gpt-image-2-1k",
		]);
		expect(planIncludesImageSelection(free, "image-minimax-h3", "minimax-h3-1k")).toBe(true);
		expect(planIncludesImageSelection(free, "image-gpt-image-2", "gpt-image-2-1k")).toBe(true);
		for (const sku of ["gpt-image-2-2k", "gpt-image-2-4k"]) {
			expect(planIncludesImageSelection(free, "image-gpt-image-2", sku)).toBe(false);
			expect(
				planIncludesImageSelection(getPlanEntitlement("creator"), "image-gpt-image-2", sku),
			).toBe(true);
		}
		for (const sku of ["minimax-h3-2k", "minimax-h3-4k"]) {
			expect(planIncludesImageSelection(free, "image-minimax-h3", sku)).toBe(false);
			expect(
				planIncludesImageSelection(getPlanEntitlement("creator"), "image-minimax-h3", sku),
			).toBe(true);
		}
	});
	it("does not advertise an unfinished-job quota in account or public plans", () => {
		for (const plan of [...PLAN_ENTITLEMENTS, ...getPublicConfig().plans]) {
			expect(plan).not.toHaveProperty("maximumConcurrentJobs");
		}
	});
	it("publishes the approved paid tiers under stable internal plan IDs", () => {
		expect(DEFAULT_PRODUCT_CONFIG.planIds).toEqual([
			"free",
			"starter",
			"creator",
			"ultimate",
			"studio",
		]);
		expect(
			PLAN_ENTITLEMENTS.filter(({ id }) => id !== "free").map(({ id, monthlyCredits, prices }) => ({
				id,
				monthlyCredits,
				prices,
			})),
		).toEqual([
			{
				id: "starter",
				monthlyCredits: 250,
				prices: [{ interval: "month", amount: 9.9, currency: "USD" }],
			},
			{
				id: "creator",
				monthlyCredits: 700,
				prices: [
					{ interval: "month", amount: 19, currency: "USD" },
					{ interval: "year", amount: 114, currency: "USD" },
				],
			},
			{
				id: "ultimate",
				monthlyCredits: 1_800,
				prices: [
					{ interval: "month", amount: 49, currency: "USD" },
					{ interval: "year", amount: 294, currency: "USD" },
				],
			},
			{
				id: "studio",
				monthlyCredits: 3_000,
				prices: [
					{ interval: "month", amount: 79, currency: "USD" },
					{ interval: "year", amount: 474, currency: "USD" },
				],
			},
		]);
	});

	it("keeps recurring annual prices at half of twelve monthly payments", () => {
		for (const plan of PLAN_ENTITLEMENTS.filter(({ id }) => id !== "free" && id !== "starter")) {
			const monthly = plan.prices.find(({ interval }) => interval === "month");
			const yearly = plan.prices.find(({ interval }) => interval === "year");

			expect(monthly, `${plan.id} monthly price`).toBeDefined();
			expect(yearly, `${plan.id} yearly price`).toBeDefined();
			expect(yearly?.amount).toBe(monthly!.amount * 12 * 0.5);
			expect(Math.round((1 - yearly!.amount / (monthly!.amount * 12)) * 100)).toBe(50);
		}
	});

	it("resolves Ultimate from its stable ID and public plan name", () => {
		const getByString = getPlanEntitlement as unknown as (planId: string) => {
			id: string;
			monthlyCredits: number;
		};

		expect(getByString("ultimate")).toMatchObject({
			id: "ultimate",
			monthlyCredits: 1_800,
		});
		expect(resolvePlanEntitlement({ planId: "ultimate" }, undefined).id).toBe("ultimate");
		expect(resolvePlanEntitlement(undefined, "Ultimate").id).toBe("ultimate");
		expect(resolvePlanEntitlement(undefined, "Starter").id).toBe("starter");
		expect(resolvePlanEntitlement(undefined, "Pro").id).toBe("creator");
		expect(resolvePlanEntitlement(undefined, "Max").id).toBe("studio");
	});
});
