import { call } from "@orpc/server";
import { auth } from "@repo/auth";
import { CREDIT_PACK_KEYS, type CreditPackKey } from "@repo/config";
import { createCreditPackCheckoutSnapshot } from "@repo/config/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { readPlans, ready } = vi.hoisted(() => ({ readPlans: vi.fn(), ready: vi.fn() }));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/client", () => ({ getSnapshotReader: () => "reader", db: {} }));
vi.mock("@repo/database/media-payment-environment", () => ({ readCheckoutPlans: readPlans }));
vi.mock("@repo/payments/checkout-availability", () => ({
	isPaymentProviderCheckoutAvailable: ready,
}));
vi.mock("@repo/payments/catalog", () => ({
	getCreditPackProviderProductId: (provider: string, key: string) => provider + "-" + key,
	resolvePaymentProvider: (name: string) => ({ name, capabilities: { checkout: true } }),
}));

import { getCreditPackProviderAvailability } from "./get-credit-pack-provider-availability";

const read = () =>
	call(getCreditPackProviderAvailability, {}, { context: { headers: new Headers() } });
function plan(provider: string, key: CreditPackKey) {
	const snapshot = createCreditPackCheckoutSnapshot(key, false);
	return {
		id: "private",
		name: key,
		provider,
		providerPriceId: provider + "-" + key,
		creditsPerPeriod: BigInt(snapshot.baseCredits),
		priceMicros: BigInt(snapshot.priceMicros),
		currency: snapshot.currency,
		productKind: "CREDIT_PACK",
		version: 1,
		active: true,
		metadata: {
			version: 1,
			productKind: "CREDIT_PACK",
			packKey: key,
			catalogVersion: snapshot.catalogVersion,
			pricingVersion: snapshot.pricingVersion,
			expiryMonths: snapshot.expiryMonths,
			providerEnvironment: provider === "paypal" ? "live" : "prod",
		},
	};
}
describe("credit pack availability", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("BILLING_ENABLED", "true");
		vi.stubEnv("PAYPAL_ENVIRONMENT", "live");
		vi.stubEnv("WAFFO_ENVIRONMENT", "prod");
		ready.mockResolvedValue(true);
		readPlans.mockResolvedValue(
			CREDIT_PACK_KEYS.flatMap((key) => [plan("paypal", key), plan("waffo", key)]),
		);
	});
	afterEach(() => vi.unstubAllEnvs());
	it("checks each merchant once, shares one plan snapshot and only exposes authorized pairs", async () => {
		expect(await read()).toEqual({
			providers: CREDIT_PACK_KEYS.flatMap((packKey) => [
				{ packKey, name: "paypal" },
				{ packKey, name: "waffo" },
			]),
		});
		expect(ready.mock.calls).toEqual([["paypal"], ["waffo"]]);
		expect(readPlans).toHaveBeenCalledExactlyOnceWith(
			"reader",
			expect.arrayContaining([
				expect.objectContaining({ provider: "waffo", priceId: "waffo-credits-8000" }),
			]),
		);
		expect(readPlans.mock.calls[0]![1]).toHaveLength(8);
		expect(auth.api.getSession).not.toHaveBeenCalled();
	});
	it("uses the current snapshot for every pack, registration and merchant", async () => {
		const stale = plan("paypal", "credits-3000");
		const mixed = plan("waffo", "credits-5000");
		mixed.metadata.providerEnvironment = "test";
		readPlans.mockResolvedValue([
			plan("paypal", "credits-1500"),
			{ ...stale, priceMicros: stale.priceMicros + 1n },
			mixed,
			plan("stripe", "credits-1500"),
			plan("waffo", "credits-8000"),
		]);
		expect(await read()).toEqual({
			providers: [
				{ packKey: "credits-1500", name: "paypal" },
				{ packKey: "credits-8000", name: "waffo" },
			],
		});
		ready.mockResolvedValue(false);
		expect(await read()).toEqual({ providers: [] });
		expect(ready).toHaveBeenCalledTimes(4);
		expect(readPlans).toHaveBeenCalledOnce();
	});
	it("rejects the old single pack and caller-controlled provider selections", async () => {
		for (const payload of [
			{ packKey: "credits-1500" },
			{ provider: "stripe", providerProductId: "other" },
		]) {
			await expect(
				call(getCreditPackProviderAvailability, payload as never, {
					context: { headers: new Headers() },
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(ready).not.toHaveBeenCalled();
		expect(readPlans).not.toHaveBeenCalled();
	});
	it("does not probe merchants or the database while disabled", async () => {
		vi.stubEnv("BILLING_ENABLED", "false");
		expect(await read()).toEqual({ providers: [] });
		expect(ready).not.toHaveBeenCalled();
		expect(readPlans).not.toHaveBeenCalled();
	});
	it("fails closed on a lost read without a second attempt", async () => {
		readPlans.mockRejectedValueOnce(new Error("closed"));
		await expect(read()).rejects.toThrow("closed");
		expect(readPlans).toHaveBeenCalledOnce();
	});
});
