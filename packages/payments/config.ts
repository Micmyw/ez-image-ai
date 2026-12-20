import { getPlanEntitlement, type PaidPlanId } from "@repo/config/client";

import { providerEnvironmentKey } from "./lib/provider-environment-key";
import type { PaymentsConfig } from "./types";

const STRIPE_PRICE_ID = /^price_[A-Za-z0-9]+$/;

function stripePriceId(value: string | undefined): string | undefined {
	const candidate = value?.trim();
	return candidate && STRIPE_PRICE_ID.test(candidate) ? candidate : undefined;
}

function subscriptionPrices(planId: PaidPlanId) {
	const entitlement = getPlanEntitlement(planId);
	return entitlement.prices.map((price) => ({
		type: "subscription" as const,
		...price,
		priceId: stripePriceId(process.env[providerEnvironmentKey("stripe", planId, price.interval)]),
	}));
}

export const config: PaymentsConfig = {
	billingAttachedTo: "user",
	requireActiveSubscription: false,
	plans: {
		starter: { prices: subscriptionPrices("starter") },
		creator: {
			prices: subscriptionPrices("creator"),
		},
		ultimate: {
			recommended: true,
			prices: subscriptionPrices("ultimate"),
		},
		studio: {
			prices: subscriptionPrices("studio"),
		},
	},
};
