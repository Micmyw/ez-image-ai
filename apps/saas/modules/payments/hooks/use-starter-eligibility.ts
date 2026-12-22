"use client";

import { useSessionQuery } from "@auth/lib/api";
import { createPurchasesHelper } from "@repo/payments/lib/helper";
import { orpc } from "@shared/lib/orpc-query-utils";
import { useQuery } from "@tanstack/react-query";

/** Wait for both account checks before recommending a new subscription. */
export function useStarterEligibility() {
	const session = useSessionQuery();
	const user = session.data?.user;
	const owner = user && !user.isAnonymous ? user.id : null;
	const purchases = useQuery({
		...orpc.payments.listPurchases.queryOptions({ input: {} }),
		enabled: Boolean(owner),
	});
	const pending = useQuery({
		...orpc.payments.getPendingSubscriptionCheckout.queryOptions({ input: {} }),
		queryKey: ["pending-subscription-checkout", owner],
		enabled: Boolean(owner),
	});
	return {
		owner,
		eligible:
			session.isSuccess &&
			(!owner ||
				(purchases.isSuccess &&
					pending.isSuccess &&
					!pending.data &&
					!createPurchasesHelper(purchases.data).hasBlockingSubscription)),
	};
}
