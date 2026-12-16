import { ORPCError } from "@orpc/server";
import { setPvuvAnalyticsConsent } from "@repo/database/analytics";
import { pvuvConsentUntil } from "@repo/utils/lib/pvuv";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";

export const syncPvuvConsent = protectedProcedure
	.route({
		method: "POST",
		path: "/analytics/pvuv-consent",
		tags: ["Analytics"],
		summary: "Update payment analytics permission",
		description:
			"Apply this signed-in browser's current analytics choice to future payment reporting.",
	})
	.input(z.object({ allowed: z.boolean(), expectedUserId: z.string().min(1).max(128) }).strict())
	.output(z.null())
	.handler(async ({ context, input }) => {
		context.responseHeaders?.set("Cache-Control", "private, no-store");
		const origin = new URL(process.env.NEXT_PUBLIC_SAAS_URL || "http://localhost:3000").origin;
		if (context.headers.get("origin") !== origin) throw new ORPCError("FORBIDDEN");
		// A queued browser mutation can arrive after the signed-in account changes.
		if (
			input.expectedUserId === context.user.id &&
			!context.session.impersonatedBy &&
			context.user.role !== "admin"
		) {
			await setPvuvAnalyticsConsent(
				context.user.id,
				input.allowed ? pvuvConsentUntil(context.headers) : null,
			);
		}
		return null;
	});
