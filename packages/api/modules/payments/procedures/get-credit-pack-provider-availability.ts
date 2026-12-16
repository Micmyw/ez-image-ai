import { CREDIT_PACK_KEYS, creditPackKeySchema } from "@repo/config";
import { getCreditPackProviderProductId } from "@repo/payments/catalog";
import { z } from "zod";

import { publicProcedure } from "../../../orpc/procedures";
import { checkoutOptions } from "../checkout-options";
import { resolveCreditPackProviderAvailability } from "../provider-availability";

export const getCreditPackProviderAvailability = publicProcedure
	.route({
		method: "GET",
		path: "/payments/credit-pack-provider-availability",
		tags: ["Payments"],
		summary: "List available credit-pack payment providers",
		description: "Lists server-authorized PayPal and Waffo credit-pack checkout options",
	})
	.input(z.object({}).strict())
	.output(
		z.object({
			providers: z.array(
				z.object({
					packKey: creditPackKeySchema,
					name: z.enum(["paypal", "waffo"]),
				}),
			),
		}),
	)
	.handler(async ({ context: { responseHeaders } }) => {
		responseHeaders?.set("Cache-Control", "no-store");
		const options = checkoutOptions(CREDIT_PACK_KEYS, getCreditPackProviderProductId);
		const packs = await Promise.all(
			CREDIT_PACK_KEYS.map(async (packKey) => {
				const providers = await resolveCreditPackProviderAvailability(
					{ packKey },
					{
						...options,
						getProviderProductId: (provider) => options.priceId(provider, packKey),
					},
				);
				return providers.flatMap(({ name, capabilities }) =>
					capabilities.checkout && (name === "paypal" || name === "waffo")
						? [{ packKey, name }]
						: [],
				);
			}),
		);
		return { providers: packs.flat() };
	});
