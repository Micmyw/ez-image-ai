import { getImagePassOfferSnapshot } from "@repo/config/image-pass";
import { imagePassBillingPlanMatchesOffer } from "@repo/config/image-pass.server";
import { getSnapshotReader } from "@repo/database/client";
import { readImagePassOfferPlan } from "@repo/database/media-payment-environment";
import { isPaymentProviderCheckoutAvailable } from "@repo/payments/checkout-availability";
import { z } from "zod";

import { publicProcedure } from "../../../orpc/procedures";
import {
	requiresLiveBillingIsolation,
	isNewBillingEnabled,
	isBillingPlanEnvironmentCompatible,
} from "../billing-gate";

export const getImagePassOffer = publicProcedure
	.route({ method: "GET", path: "/payments/image-pass-offer", tags: ["Payments"] })
	.input(z.object({}).strict().optional())
	.output(z.object({ available: z.boolean() }))
	.handler(async ({ context: { responseHeaders } }) => {
		responseHeaders?.set("Cache-Control", "no-store");
		try {
			if (!isNewBillingEnabled() || !(await isPaymentProviderCheckoutAvailable("paypal")))
				return { available: false };
			const plan = await readImagePassOfferPlan(
				getSnapshotReader(),
				requiresLiveBillingIsolation(),
			);
			return {
				available: Boolean(
					plan &&
					imagePassBillingPlanMatchesOffer(plan, getImagePassOfferSnapshot()) &&
					isBillingPlanEnvironmentCompatible(plan.metadata, "paypal"),
				),
			};
		} catch {
			// Public advertising must fail closed without exposing billing details.
			return { available: false };
		}
	});
