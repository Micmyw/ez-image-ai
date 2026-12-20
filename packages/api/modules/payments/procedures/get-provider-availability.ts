import { PAID_PLAN_IDS } from "@repo/config/client";
import { getProviderPriceIdByPlanId } from "@repo/payments/catalog";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";
import { checkoutOptions } from "../checkout-options";
import { resolveProviderAvailability } from "../provider-availability";

const capabilitiesSchema = z.object({
	checkout: z.boolean(),
	portal: z.boolean(),
	cancellation: z.boolean(),
	seatUpdates: z.boolean(),
	webhooks: z.boolean(),
});

export const getProviderAvailability = protectedProcedure
	.route({
		method: "GET",
		path: "/payments/provider-availability",
		tags: ["Payments"],
		summary: "List server-authorized subscription payment providers",
		description: "Lists available PayPal and Waffo subscription checkout options",
	})
	.input(
		z
			.object({
				planId: z.enum(PAID_PLAN_IDS),
				interval: z.enum(["month", "year"]),
			})
			.strict(),
	)
	.output(
		z.object({
			providers: z.array(
				z.object({
					name: z.enum(["paypal", "waffo"]),
					capabilities: capabilitiesSchema,
				}),
			),
		}),
	)
	.handler(async ({ input, context: { responseHeaders } }) => {
		responseHeaders?.set("Cache-Control", "private, no-store");
		const options = checkoutOptions([input.planId], (provider, planId) =>
			getProviderPriceIdByPlanId(provider, planId, {
				type: "subscription",
				interval: input.interval,
			}),
		);
		const providers = await resolveProviderAvailability(input, {
			...options,
			getProviderPriceId: (provider) => options.priceId(provider, input.planId),
		});
		return {
			providers: providers.flatMap((provider) => {
				if (provider.name !== "paypal" && provider.name !== "waffo") return [];
				return [{ name: provider.name, capabilities: provider.capabilities }];
			}),
		};
	});
