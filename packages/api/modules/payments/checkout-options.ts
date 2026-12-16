import { getSnapshotReader } from "@repo/database/client";
import { readCheckoutPlans } from "@repo/database/media-payment-environment";
import { isPaymentProviderCheckoutAvailable } from "@repo/payments/checkout-availability";

import { checkoutPaymentProviderNames } from "./provider-availability";

type Provider = (typeof checkoutPaymentProviderNames)[number];

/** One merchant check per configured provider and one lazy plan read per request.
 * These observations are only for display. Checkout revalidates the selected price. */
export function checkoutOptions<T>(
	items: readonly T[],
	priceId: (provider: Provider, item: T) => string | null,
) {
	const configured = checkoutPaymentProviderNames.flatMap((provider) =>
		items.flatMap((item) => {
			const id = priceId(provider, item);
			return id ? [{ provider, item, priceId: id }] : [];
		}),
	);
	const ready = new Map<Provider, Promise<boolean>>();
	let plans: ReturnType<typeof readCheckoutPlans> | undefined;
	return {
		priceId: (provider: Provider, item: T) =>
			configured.find((p) => p.provider === provider && p.item === item)?.priceId ?? null,
		isCheckoutAvailable(provider: Provider) {
			if (!configured.some((p) => p.provider === provider)) return false;
			if (!ready.has(provider)) ready.set(provider, isPaymentProviderCheckoutAvailable(provider));
			return ready.get(provider)!;
		},
		async findBillingPlan(provider: Provider, id: string) {
			plans ??= readCheckoutPlans(getSnapshotReader(), configured);
			return (
				(await plans).find((plan) => plan.provider === provider && plan.providerPriceId === id) ??
				null
			);
		},
	};
}
