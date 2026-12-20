import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	getCreditPackProviderProductId,
	getPlanIdByProviderPriceId,
	getProviderPriceIdByPlanId,
} from "./provider-price-ids";

const PROVIDER_ENV_KEYS = [
	"PAYPAL_PLAN_ID_STARTER_MONTHLY",
	"WAFFO_PRODUCT_ID_STARTER_MONTHLY",
	"PAYPAL_PLAN_ID_STARTER_YEARLY",
	"PRICE_ID_CREATOR_MONTHLY",
	"PRICE_ID_ULTIMATE_MONTHLY",
	"PAYPAL_PLAN_ID_ULTIMATE_MONTHLY",
	"WAFFO_PRODUCT_ID_ULTIMATE_MONTHLY",
	"PAYPAL_PLAN_ID_CREATOR_MONTHLY",
	"PAYPAL_PLAN_ID_CREATOR_YEARLY",
	"WAFFO_PRODUCT_ID_CREATOR_MONTHLY",
	"WAFFO_PRODUCT_ID_CREATOR_YEARLY",
	"PAYPAL_PRODUCT_ID_CREDITS_1500",
	"WAFFO_PRODUCT_ID_CREDITS_1500",
] as const;

describe("provider-scoped price mappings", () => {
	const originalValues = new Map<string, string | undefined>();

	beforeEach(() => {
		for (const key of PROVIDER_ENV_KEYS) {
			originalValues.set(key, process.env[key]);
			delete process.env[key];
		}
	});

	afterEach(() => {
		for (const key of PROVIDER_ENV_KEYS) {
			const value = originalValues.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	it("only resolves the configured monthly Starter for each provider", () => {
		process.env.PAYPAL_PLAN_ID_STARTER_MONTHLY = "P-STARTER-MONTHLY";
		process.env.PAYPAL_PLAN_ID_STARTER_YEARLY = "P-INVALID-YEAR";
		process.env.WAFFO_PRODUCT_ID_STARTER_MONTHLY = "PROD_0123456789AbCdEfGhIjKl";
		for (const [provider, id] of [
			["paypal", "P-STARTER-MONTHLY"],
			["waffo", "PROD_0123456789AbCdEfGhIjKl"],
		] as const) {
			expect(
				getProviderPriceIdByPlanId(provider, "starter", {
					type: "subscription",
					interval: "month",
				}),
			).toBe(id);
			expect(getPlanIdByProviderPriceId(provider, id)).toBe("starter");
			expect(
				getProviderPriceIdByPlanId(provider, "starter", { type: "subscription", interval: "year" }),
			).toBeNull();
		}
		expect(getPlanIdByProviderPriceId("paypal", "P-INVALID-YEAR")).toBeNull();
	});

	it("keeps identical provider identifiers isolated by provider", () => {
		process.env.PRICE_ID_CREATOR_MONTHLY = "price_same123";
		process.env.WAFFO_PRODUCT_ID_CREATOR_MONTHLY = "PROD_0123456789AbCdEfGhIjKl";

		expect(
			getProviderPriceIdByPlanId("stripe", "creator", {
				type: "subscription",
				interval: "month",
			}),
		).toBe("price_same123");
		expect(
			getProviderPriceIdByPlanId("waffo", "creator", {
				type: "subscription",
				interval: "month",
			}),
		).toBe("PROD_0123456789AbCdEfGhIjKl");
		expect(getPlanIdByProviderPriceId("stripe", "PROD_0123456789AbCdEfGhIjKl")).toBeNull();
		expect(getPlanIdByProviderPriceId("waffo", "PROD_0123456789AbCdEfGhIjKl")).toBe("creator");
	});

	it("rejects Waffo product identifiers that the SDK will reject before checkout", () => {
		process.env.WAFFO_PRODUCT_ID_CREATOR_MONTHLY = "PROD_CreatorMonthly";

		expect(
			getProviderPriceIdByPlanId("waffo", "creator", {
				type: "subscription",
				interval: "month",
			}),
		).toBeNull();
		expect(getPlanIdByProviderPriceId("waffo", "PROD_CreatorMonthly")).toBeNull();
	});

	it("fails closed for malformed provider identifiers and absent annual Waffo metadata", () => {
		process.env.PAYPAL_PLAN_ID_CREATOR_MONTHLY = "not-a-paypal-plan";
		process.env.WAFFO_PRODUCT_ID_CREATOR_MONTHLY = "not-a-waffo-product";

		expect(
			getProviderPriceIdByPlanId("paypal", "creator", {
				type: "subscription",
				interval: "month",
			}),
		).toBeNull();
		expect(
			getProviderPriceIdByPlanId("waffo", "creator", {
				type: "subscription",
				interval: "month",
			}),
		).toBeNull();
		expect(
			getProviderPriceIdByPlanId("waffo", "creator", {
				type: "subscription",
				interval: "year",
			}),
		).toBeNull();
	});

	it("maps Ultimate subscriptions for all existing subscription providers", () => {
		process.env.PRICE_ID_ULTIMATE_MONTHLY = "price_UltimateMonthly123";
		process.env.PAYPAL_PLAN_ID_ULTIMATE_MONTHLY = "P-ULTIMATE-MONTHLY";
		process.env.WAFFO_PRODUCT_ID_ULTIMATE_MONTHLY = "PROD_0123456789QrStUvWxYzAb";

		expect(
			getProviderPriceIdByPlanId("stripe", "ultimate", {
				type: "subscription",
				interval: "month",
			}),
		).toBe("price_UltimateMonthly123");
		expect(
			getProviderPriceIdByPlanId("paypal", "ultimate", {
				type: "subscription",
				interval: "month",
			}),
		).toBe("P-ULTIMATE-MONTHLY");
		expect(
			getProviderPriceIdByPlanId("waffo", "ultimate", {
				type: "subscription",
				interval: "month",
			}),
		).toBe("PROD_0123456789QrStUvWxYzAb");
	});

	it("selects an explicit Waffo annual version while monthly and packs keep native IDs", () => {
		const productId = "PROD_0123456789AbCdEfGhIjKl";
		const annualKey = `waffo:${productId}:fixture-version-2`;
		process.env.WAFFO_PRODUCT_ID_CREATOR_YEARLY = annualKey;
		process.env.WAFFO_PRODUCT_ID_CREATOR_MONTHLY = productId;
		process.env.WAFFO_PRODUCT_ID_CREDITS_1500 = annualKey;
		expect(
			getProviderPriceIdByPlanId("waffo", "creator", { type: "subscription", interval: "year" }),
		).toBe(annualKey);
		expect(getPlanIdByProviderPriceId("waffo", annualKey)).toBe("creator");
		expect(
			getProviderPriceIdByPlanId("waffo", "creator", { type: "subscription", interval: "month" }),
		).toBe(productId);
		expect(getCreditPackProviderProductId("waffo", "credits-1500")).toBeNull();
	});

	it("maps credit packs only for PayPal and Waffo and rejects Stripe", () => {
		process.env.PAYPAL_PRODUCT_ID_CREDITS_1500 = "PROD-CREDITS-1500";
		process.env.WAFFO_PRODUCT_ID_CREDITS_1500 = "PROD_0123456789QrStUvWxYzAb";

		expect(getCreditPackProviderProductId("paypal", "credits-1500")).toBe("PROD-CREDITS-1500");
		expect(getCreditPackProviderProductId("waffo", "credits-1500")).toBe(
			"PROD_0123456789QrStUvWxYzAb",
		);
		expect(getCreditPackProviderProductId("stripe", "credits-1500")).toBeNull();
	});
});
