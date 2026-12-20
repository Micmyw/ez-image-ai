import { BILLING_PRICING_VERSION, DEFAULT_PRODUCT_CONFIG, getPlanEntitlement } from "@repo/config";
import { createCreditPackCheckoutSnapshot } from "@repo/config/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => vi.stubEnv("BILLING_ENABLED", "true"));
afterEach(() => vi.unstubAllEnvs());

import {
	isExactBillingPlanSnapshot,
	isExactCreditPackBillingPlanSnapshot,
	resolveCreditPackProviderAvailability,
	resolveProviderAvailability,
} from "./provider-availability";

interface BillingPlanDrift {
	version?: number;
	metadataVersion?: number;
	pricingVersion?: string;
}

const billingPlanDrifts: Array<[string, BillingPlanDrift]> = [
	["a mutated row version", { version: 2 }],
	["a mismatched metadata version", { metadataVersion: 2 }],
	["a stale pricing version", { pricingVersion: "2026-08-25.1" }],
];

type AvailabilityKind = "subscription" | "credit-pack";
type AvailabilityDependencies = Parameters<typeof resolveProviderAvailability>[1];
type BillingSnapshot = NonNullable<
	Awaited<ReturnType<AvailabilityDependencies["findBillingPlan"]>>
>;

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function availabilitySnapshot(
	kind: AvailabilityKind,
	provider: "paypal" | "waffo",
): BillingSnapshot {
	const pack = createCreditPackCheckoutSnapshot("credits-1500", false);
	return {
		id: `${provider}-plan`,
		provider,
		providerPriceId: `${provider}-price`,
		active: true,
		version: 1,
		productKind: kind === "subscription" ? "PLAN" : "CREDIT_PACK",
		name: kind === "subscription" ? "creator" : pack.packKey,
		creditsPerPeriod: kind === "subscription" ? 700n : BigInt(pack.baseCredits),
		priceMicros: kind === "subscription" ? 19_000_000n : BigInt(pack.priceMicros),
		currency: "USD",
		metadata:
			kind === "subscription"
				? {
						planId: "creator",
						interval: "month",
						version: 1,
						pricingVersion: DEFAULT_PRODUCT_CONFIG.pricingVersion,
					}
				: {
						version: 1,
						productKind: "CREDIT_PACK",
						packKey: pack.packKey,
						catalogVersion: pack.catalogVersion,
						pricingVersion: pack.pricingVersion,
						expiryMonths: pack.expiryMonths,
					},
	};
}

function availability(
	kind: AvailabilityKind,
	dependencies: Pick<AvailabilityDependencies, "isCheckoutAvailable" | "findBillingPlan">,
) {
	return kind === "subscription"
		? resolveProviderAvailability(
				{ planId: "creator", interval: "month" },
				{ ...dependencies, getProviderPriceId: (provider) => `${provider}-price` },
			)
		: resolveCreditPackProviderAvailability(
				{ packKey: "credits-1500" },
				{ ...dependencies, getProviderProductId: (provider) => `${provider}-price` },
			);
}

describe("payment provider availability", () => {
	it("only advertises exact monthly Starter snapshots and never a yearly provider", async () => {
		vi.stubEnv("PAYPAL_ENVIRONMENT", "live");
		vi.stubEnv("WAFFO_ENVIRONMENT", "prod");
		const starter = { planId: "starter", interval: "month" } as const;
		const snapshot = (provider: "paypal" | "waffo") => ({
			...availabilitySnapshot("subscription", provider),
			name: "starter",
			creditsPerPeriod: 250n,
			priceMicros: 9_900_000n,
			currency: getPlanEntitlement("starter").prices[0]!.currency,
			metadata: {
				...starter,
				version: 1,
				billingPricingVersion: BILLING_PRICING_VERSION,
				providerEnvironment: provider === "paypal" ? "live" : "prod",
			},
		});
		const isCheckoutAvailable = vi.fn(() => true);
		const dependencies: AvailabilityDependencies = {
			isCheckoutAvailable,
			getProviderPriceId: (provider) => `${provider}-price`,
			findBillingPlan: async (provider) => snapshot(provider),
		};
		await expect(
			resolveProviderAvailability({ ...starter, interval: "year" }, dependencies),
		).resolves.toEqual([]);
		expect(isCheckoutAvailable).not.toHaveBeenCalled();
		expect(
			(await resolveProviderAvailability(starter, dependencies)).map(({ name }) => name),
		).toEqual(["paypal", "waffo"]);
		for (const drift of [
			{ creditsPerPeriod: 700n },
			{ priceMicros: 9_000_000n },
			{ currency: "EUR" },
			{ name: "creator" },
			{ metadata: { ...snapshot("waffo").metadata, planId: "unknown" } },
		]) {
			const available = await resolveProviderAvailability(starter, {
				...dependencies,
				findBillingPlan: async (provider) =>
					provider === "waffo" ? { ...snapshot(provider), ...drift } : snapshot(provider),
			});
			expect(available.map(({ name }) => name)).toEqual(["paypal"]);
		}
	});

	it.each(["subscription", "credit-pack"] as const)(
		"checks %s providers independently while preserving PayPal then Waffo output order",
		async (kind) => {
			const readiness = { paypal: deferred<boolean>(), waffo: deferred<boolean>() };
			const snapshots = {
				paypal: deferred<BillingSnapshot | null>(),
				waffo: deferred<BillingSnapshot | null>(),
			};
			const isCheckoutAvailable = vi.fn(
				(provider: "paypal" | "waffo") => readiness[provider].promise,
			);
			const findBillingPlan = vi.fn((provider: "paypal" | "waffo") => snapshots[provider].promise);
			const pending = availability(kind, { isCheckoutAvailable, findBillingPlan });
			expect(isCheckoutAvailable.mock.calls).toEqual([["paypal"], ["waffo"]]);
			expect(findBillingPlan).not.toHaveBeenCalled();

			readiness.waffo.resolve(true);
			await vi.waitFor(() => expect(findBillingPlan).toHaveBeenCalledWith("waffo", "waffo-price"));
			expect(findBillingPlan).not.toHaveBeenCalledWith("paypal", expect.any(String));
			readiness.paypal.resolve(true);
			await vi.waitFor(() =>
				expect(findBillingPlan).toHaveBeenCalledWith("paypal", "paypal-price"),
			);
			snapshots.waffo.resolve(availabilitySnapshot(kind, "waffo"));
			snapshots.paypal.resolve(availabilitySnapshot(kind, "paypal"));
			expect((await pending).map(({ name }) => name)).toEqual(["paypal", "waffo"]);
		},
	);

	it.each([
		["subscription", "readiness"],
		["subscription", "snapshot"],
		["credit-pack", "readiness"],
		["credit-pack", "snapshot"],
	] as const)(
		"fails the entire %s availability closed if one provider's %s check errors",
		async (kind, stage) => {
			const failure = new Error("provider check unavailable");
			await expect(
				availability(kind, {
					isCheckoutAvailable: async (provider) => {
						if (provider === "waffo" && stage === "readiness") throw failure;
						return true;
					},
					findBillingPlan: async (provider) => {
						if (provider === "waffo" && stage === "snapshot") throw failure;
						return availabilitySnapshot(kind, provider);
					},
				}),
			).rejects.toBe(failure);
		},
	);

	it.each([
		{ planId: "creator" as const, monthly: 19, yearly: 114, previousYearly: 190, credits: 700 },
		{ planId: "ultimate" as const, monthly: 49, yearly: 294, previousYearly: 490, credits: 1_800 },
		{ planId: "studio" as const, monthly: 79, yearly: 474, previousYearly: 790, credits: 3_000 },
	])(
		"accepts new annual and unchanged monthly snapshots for $planId on both channels",
		async (plan) => {
			vi.stubEnv("PAYPAL_ENVIRONMENT", "live");
			vi.stubEnv("WAFFO_ENVIRONMENT", "prod");
			for (const interval of ["month", "year"] as const) {
				const snapshot = (provider: "paypal" | "waffo", priceMicros: bigint) => ({
					id: `${provider}-${plan.planId}-${interval}`,
					provider,
					providerPriceId: `${provider}-${plan.planId}-${interval}-price`,
					productKind: "PLAN" as const,
					active: true,
					version: 1,
					name: plan.planId,
					creditsPerPeriod: BigInt(plan.credits),
					priceMicros,
					currency: "USD",
					metadata: {
						planId: plan.planId,
						interval,
						version: 1,
						billingPricingVersion: "2026-09-15.1",
						providerEnvironment: provider === "paypal" ? "live" : "prod",
					},
				});
				const selection = { planId: plan.planId, interval };
				expect(
					(
						await resolveProviderAvailability(selection, {
							isCheckoutAvailable: () => true,
							getProviderPriceId: (provider) => `${provider}-${plan.planId}-${interval}-price`,
							findBillingPlan: async (provider) =>
								snapshot(
									provider,
									BigInt((interval === "year" ? plan.yearly : plan.monthly) * 1_000_000),
								),
						})
					).map(({ name }) => name),
				).toEqual(["paypal", "waffo"]);

				if (interval === "year") {
					for (const provider of ["paypal", "waffo"] as const) {
						const previous = snapshot(provider, BigInt(plan.previousYearly * 1_000_000));
						expect(
							isExactBillingPlanSnapshot(previous, provider, previous.providerPriceId, selection),
						).toBe(false);
					}
				}
			}
		},
	);

	it.each(["subscription", "credit-pack"])(
		"awaits merchant readiness for %s and opens Waffo after approval",
		async (kind) => {
			let approved = false;
			const isCheckoutAvailable = vi.fn(
				async (provider: string) => provider === "paypal" || approved,
			);
			const pack = createCreditPackCheckoutSnapshot("credits-1500", false);
			const findBillingPlan = vi.fn(async (provider: string, providerPriceId: string) => ({
				id: `${provider}-plan`,
				provider,
				providerPriceId,
				active: true,
				version: 1,
				productKind: kind === "subscription" ? ("PLAN" as const) : ("CREDIT_PACK" as const),
				name: kind === "subscription" ? "creator" : "credits-1500",
				creditsPerPeriod: kind === "subscription" ? 700n : BigInt(pack.baseCredits),
				priceMicros: kind === "subscription" ? 19_000_000n : BigInt(pack.priceMicros),
				currency: "USD",
				metadata:
					kind === "subscription"
						? {
								planId: "creator",
								interval: "month",
								version: 1,
								pricingVersion: DEFAULT_PRODUCT_CONFIG.pricingVersion,
							}
						: {
								version: 1,
								productKind: "CREDIT_PACK",
								packKey: "credits-1500",
								catalogVersion: pack.catalogVersion,
								pricingVersion: pack.pricingVersion,
								expiryMonths: pack.expiryMonths,
							},
			}));
			const resolve = () =>
				kind === "subscription"
					? resolveProviderAvailability(
							{ planId: "creator", interval: "month" },
							{ isCheckoutAvailable, getProviderPriceId: () => "product", findBillingPlan },
						)
					: resolveCreditPackProviderAvailability(
							{ packKey: "credits-1500" },
							{ isCheckoutAvailable, getProviderProductId: () => "product", findBillingPlan },
						);
			expect((await resolve()).map((provider) => provider.name)).toEqual(["paypal"]);
			approved = true;
			expect((await resolve()).map((provider) => provider.name)).toEqual(["paypal", "waffo"]);
		},
	);

	it("requires exact real-version provenance for a reused Waffo annual product", () => {
		const productId = "PROD_0123456789AbCdEfGhIjKl";
		const key = `waffo:${productId}:fixture-version-2`;
		const currentAnnualPrice = getPlanEntitlement("creator").prices.find(
			(price) => price.interval === "year",
		)!;
		const currentAnnualMicros = BigInt(Math.round(currentAnnualPrice.amount * 1_000_000));
		const plan = {
			id: "versioned-annual",
			provider: "waffo",
			providerPriceId: key,
			productKind: "PLAN" as const,
			active: true,
			version: 1,
			name: "creator",
			creditsPerPeriod: 700n,
			priceMicros: currentAnnualMicros,
			currency: "USD",
			metadata: {
				planId: "creator",
				interval: "year",
				version: 1,
				billingPricingVersion: "2026-09-15.1",
				waffoProductId: productId,
				waffoProductVersionId: "fixture-version-2",
				waffoProductVersionNumber: 2,
				waffoTaxCategory: "saas",
			},
		};
		expect(
			isExactBillingPlanSnapshot(plan, "waffo", key, { planId: "creator", interval: "year" }),
		).toBe(true);
		expect(
			isExactBillingPlanSnapshot(
				{ ...plan, metadata: { ...plan.metadata, waffoProductVersionId: "another-version" } },
				"waffo",
				key,
				{ planId: "creator", interval: "year" },
			),
		).toBe(false);
		expect(
			isExactBillingPlanSnapshot({ ...plan, priceMicros: currentAnnualMicros + 1n }, "waffo", key, {
				planId: "creator",
				interval: "year",
			}),
		).toBe(false);
	});

	it("rejects an unmarked or sandbox plan snapshot when collecting live money", () => {
		vi.stubEnv("PAYPAL_ENVIRONMENT", "live");
		const plan = {
			id: "plan",
			provider: "paypal",
			providerPriceId: "P-CREATOR-MONTHLY",
			productKind: "PLAN" as const,
			active: true,
			version: 1,
			name: "creator",
			creditsPerPeriod: 700n,
			priceMicros: 19000000n,
			currency: "USD",
			metadata: {
				planId: "creator",
				interval: "month",
				version: 1,
				pricingVersion: DEFAULT_PRODUCT_CONFIG.pricingVersion,
			},
		};
		expect(
			isExactBillingPlanSnapshot(plan, "paypal", plan.providerPriceId, {
				planId: "creator",
				interval: "month",
			}),
		).toBe(false);
		expect(
			isExactBillingPlanSnapshot(
				{ ...plan, metadata: { ...plan.metadata, providerEnvironment: "sandbox" } },
				"paypal",
				plan.providerPriceId,
				{ planId: "creator", interval: "month" },
			),
		).toBe(false);
		expect(
			isExactBillingPlanSnapshot(
				{ ...plan, metadata: { ...plan.metadata, providerEnvironment: "live" } },
				"paypal",
				plan.providerPriceId,
				{ planId: "creator", interval: "month" },
			),
		).toBe(true);
	});
	it("hides both subscription and pack payment methods while collection is disabled", async () => {
		vi.stubEnv("BILLING_ENABLED", "false");
		const findBillingPlan = vi.fn();
		expect(
			await resolveProviderAvailability(
				{ planId: "creator", interval: "month" },
				{ isCheckoutAvailable: () => true, getProviderPriceId: () => "P-PLAN", findBillingPlan },
			),
		).toEqual([]);
		expect(
			await resolveCreditPackProviderAvailability(
				{ packKey: "credits-1500" },
				{
					isCheckoutAvailable: () => true,
					getProviderProductId: () => "PROD-PACK",
					findBillingPlan,
				},
			),
		).toEqual([]);
		expect(findBillingPlan).not.toHaveBeenCalled();
	});
	it("advertises only fully configured providers with an exact BillingPlan snapshot", async () => {
		const entitlement = getPlanEntitlement("creator");
		const monthly = entitlement.prices.find((price) => price.interval === "month")!;
		const findBillingPlan = vi.fn(async (provider: string) => {
			if (provider === "paypal") {
				return {
					id: "paypal-plan",
					provider: "paypal",
					providerPriceId: "P-CREATOR-MONTHLY",
					productKind: "PLAN" as const,
					active: true,
					version: 1,
					name: "creator",
					creditsPerPeriod: BigInt(entitlement.monthlyCredits),
					priceMicros: BigInt(Math.round(monthly.amount * 1_000_000)),
					currency: monthly.currency,
					metadata: {
						planId: "creator",
						interval: "month",
						version: 1,
						pricingVersion: DEFAULT_PRODUCT_CONFIG.pricingVersion,
					},
				};
			}
			return {
				id: "stripe-drifted",
				provider,
				providerPriceId: "price_creator_monthly",
				productKind: "PLAN" as const,
				active: true,
				version: 1,
				name: "creator",
				creditsPerPeriod: 999n,
				priceMicros: BigInt(Math.round(monthly.amount * 1_000_000)),
				currency: monthly.currency,
				metadata: {
					planId: "creator",
					interval: "month",
					version: 1,
					pricingVersion: DEFAULT_PRODUCT_CONFIG.pricingVersion,
				},
			};
		});

		await expect(
			resolveProviderAvailability(
				{ planId: "creator", interval: "month" },
				{
					isCheckoutAvailable: (provider) => provider !== "waffo",
					getProviderPriceId: (provider) =>
						provider === "paypal" ? "P-CREATOR-MONTHLY" : "price_creator_monthly",
					findBillingPlan,
				},
			),
		).resolves.toEqual([
			{
				name: "paypal",
				capabilities: {
					checkout: true,
					portal: false,
					cancellation: true,
					seatUpdates: false,
					webhooks: true,
				},
			},
		]);
		expect(findBillingPlan).not.toHaveBeenCalledWith("stripe", expect.any(String));
		expect(findBillingPlan).not.toHaveBeenCalledWith("waffo", expect.any(String));
	});

	it("fails availability closed when the server plan mapping is absent", async () => {
		const findBillingPlan = vi.fn();
		await expect(
			resolveProviderAvailability(
				{ planId: "studio", interval: "year" },
				{
					isCheckoutAvailable: () => true,
					getProviderPriceId: () => null,
					findBillingPlan,
				},
			),
		).resolves.toEqual([]);
		expect(findBillingPlan).not.toHaveBeenCalled();
	});

	it.each(billingPlanDrifts)("rejects %s even when price and credits match", (_label, drift) => {
		const entitlement = getPlanEntitlement("creator");
		const monthly = entitlement.prices.find((price) => price.interval === "month")!;
		const exact = {
			id: "paypal-current-plan",
			provider: "paypal",
			providerPriceId: "P-CREATOR-MONTHLY",
			productKind: "PLAN" as const,
			active: true,
			version: drift.version ?? 1,
			name: "creator",
			creditsPerPeriod: BigInt(entitlement.monthlyCredits),
			priceMicros: BigInt(Math.round(monthly.amount * 1_000_000)),
			currency: monthly.currency,
			metadata: {
				planId: "creator",
				interval: "month",
				version: drift.metadataVersion ?? 1,
				pricingVersion: DEFAULT_PRODUCT_CONFIG.pricingVersion,
				...(drift.pricingVersion ? { billingPricingVersion: drift.pricingVersion } : {}),
			},
		};

		expect(
			isExactBillingPlanSnapshot(exact, "paypal", exact.providerPriceId, {
				planId: "creator",
				interval: "month",
			}),
		).toBe(false);
	});

	it("advertises credit packs through PayPal and Waffo only when the exact product snapshot exists", async () => {
		const snapshot = createCreditPackCheckoutSnapshot("credits-1500", false);
		const findBillingPlan = vi.fn(async (provider: string, providerProductId: string) => ({
			id: `${provider}-pack-plan`,
			provider,
			providerPriceId: providerProductId,
			productKind: "CREDIT_PACK" as const,
			active: provider === "paypal",
			version: 1,
			name: snapshot.packKey,
			creditsPerPeriod: BigInt(snapshot.baseCredits),
			priceMicros: BigInt(snapshot.priceMicros),
			currency: snapshot.currency,
			metadata: {
				productKind: "CREDIT_PACK",
				packKey: snapshot.packKey,
				catalogVersion: snapshot.catalogVersion,
				pricingVersion: snapshot.pricingVersion,
				version: 1,
				expiryMonths: snapshot.expiryMonths,
			},
		}));

		await expect(
			resolveCreditPackProviderAvailability(
				{ packKey: "credits-1500" },
				{
					isCheckoutAvailable: () => true,
					getProviderProductId: (provider) =>
						provider === "paypal" ? "PROD-CREDITS-1500" : "PROD_0123456789QrStUvWxYzAb",
					findBillingPlan,
				},
			),
		).resolves.toEqual([
			{
				name: "paypal",
				capabilities: {
					checkout: true,
					portal: false,
					cancellation: true,
					seatUpdates: false,
					webhooks: true,
				},
			},
		]);
		expect(findBillingPlan).toHaveBeenCalledTimes(2);
		expect(findBillingPlan).not.toHaveBeenCalledWith("stripe", expect.any(String));
	});

	it("rejects a plan-shaped BillingPlan from credit-pack checkout", () => {
		const snapshot = createCreditPackCheckoutSnapshot("credits-3000", false);
		expect(
			isExactCreditPackBillingPlanSnapshot(
				{
					id: "wrong-kind",
					provider: "paypal",
					providerPriceId: "PROD-CREDITS-3000",
					productKind: "PLAN",
					active: true,
					version: 1,
					name: snapshot.packKey,
					creditsPerPeriod: BigInt(snapshot.baseCredits),
					priceMicros: BigInt(snapshot.priceMicros),
					currency: snapshot.currency,
					metadata: {
						productKind: "CREDIT_PACK",
						packKey: snapshot.packKey,
						catalogVersion: snapshot.catalogVersion,
						pricingVersion: snapshot.pricingVersion,
						version: 1,
						expiryMonths: snapshot.expiryMonths,
					},
				},
				"paypal",
				"PROD-CREDITS-3000",
				{ packKey: "credits-3000" },
			),
		).toBe(false);
	});
});
