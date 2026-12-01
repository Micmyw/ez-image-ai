import { setPvuvAnalyticsConsent } from "@repo/database";
import { db } from "@repo/database/client";
import { getBaseUrl } from "@repo/utils";
import {
	parseRegistrationAttribution,
	sanitizeAttributionPath,
	type CheckoutAttribution,
} from "@repo/utils/lib/acquisition-attribution";
import { resolveAnalyticsPolicy } from "@repo/utils/lib/analytics-policy";
import { pvuvConsentUntil } from "@repo/utils/lib/pvuv";
import { pvuvReportingEnabled } from "@repo/utils/lib/pvuv-server";
import { z } from "zod";

// Optional analytics data cannot select an owner, price, plan, or redirect destination.
export const checkoutTriggerInputSchema = z
	.object({
		triggerPath: z.string().max(2048).nullable(),
	})
	.strict()
	.optional();

export async function captureCheckoutAttribution(
	context: {
		headers: Headers;
		user: { id: string; role?: string | null };
		session: { impersonatedBy?: string | null };
	},
	input: z.infer<typeof checkoutTriggerInputSchema>,
	now = new Date(),
): Promise<CheckoutAttribution | undefined> {
	const { headers, user, session } = context;
	const origin = getBaseUrl(process.env.NEXT_PUBLIC_SAAS_URL, 3000);
	if (
		pvuvReportingEnabled() &&
		!session.impersonatedBy &&
		user.role !== "admin" &&
		headers.get("origin") === new URL(origin).origin
	) {
		await setPvuvAnalyticsConsent(user.id, pvuvConsentUntil(headers, now.getTime())).catch(() => {
			console.warn("PVUV checkout permission could not be saved");
		});
	}
	if (!input || !resolveAnalyticsPolicy(headers).analyticsAllowed) return undefined;
	const row = await db.user.findUnique({
		where: { id: user.id },
		select: { registrationAttribution: true },
	});
	return {
		version: 1,
		registration: parseRegistrationAttribution(row?.registrationAttribution, origin),
		triggerPath: input.triggerPath ? sanitizeAttributionPath(input.triggerPath, origin) : null,
		triggeredAt: now.toISOString(),
	};
}
