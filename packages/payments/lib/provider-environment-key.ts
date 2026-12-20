import type { PaidPlanId } from "@repo/config/client";

import type { PaymentProviderName } from "../types";
import type { RecurringInterval } from "./plans";

export function providerEnvironmentKey(
	provider: PaymentProviderName,
	planId: PaidPlanId,
	interval: RecurringInterval,
): string {
	const prefix =
		provider === "stripe"
			? "PRICE_ID"
			: provider === "paypal"
				? "PAYPAL_PLAN_ID"
				: "WAFFO_PRODUCT_ID";
	return `${prefix}_${planId.toUpperCase()}_${interval === "month" ? "MONTHLY" : "YEARLY"}`;
}
