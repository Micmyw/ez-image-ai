import { createHmac } from "node:crypto";

import { ORPCError } from "@orpc/server";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { createFeedbackTicket } from "@repo/database";
import { recordGrowthEvent } from "@repo/database/media-editor";
import { persistGenerationJourneyConfirmation } from "@repo/utils/lib/generation-journey-server";
import { deferOrWait } from "@repo/utils/request-lifecycle";
import type { z } from "zod";

import type { ApiRequestContext } from "../../../orpc/procedures";
import { trustedGuestClientIdentity } from "../../media/lib/draft-client-identity";
import { assertExactOrigin } from "../../media/lib/draft-security";
import type { feedbackInputSchema } from "../types";

function guestFeedbackHash(headers: Headers) {
	const secret = process.env.BETTER_AUTH_SECRET;
	if (!secret) throw new ORPCError("SERVICE_UNAVAILABLE");
	const identity = trustedGuestClientIdentity(headers, process.env);
	// Missing trusted headers share one limited bucket. Do not trust arbitrary forwarded IPs.
	const address = identity?.ip.includes(":") ? identity.subnet : (identity?.ip ?? "unattributed");
	return createHmac("sha256", secret).update(`feedback:v1:${address}`).digest("hex");
}

export async function submitFeedback({
	input,
	context,
}: {
	input: z.infer<typeof feedbackInputSchema>;
	context: ApiRequestContext;
}) {
	const { headers, defer } = context;
	try {
		assertExactOrigin(headers.get("origin"), process.env.NEXT_PUBLIC_SAAS_URL ?? "");
	} catch {
		throw new ORPCError("FORBIDDEN");
	}
	const { auth } = await import("@repo/auth");
	const session = await auth.api.getSession({ headers });
	const user = session && !isAnonymousUser(session.user) ? session.user : null;
	const kind = input.kind === "bug" ? "Bug report" : "Suggestion";
	const result = await createFeedbackTicket({
		requestKey: input.requestKey,
		userId: user?.id ?? null,
		guestHash: user ? null : guestFeedbackHash(headers),
		subject: input.topic ? `[Feedback: ${input.topic}] ${kind}` : `[Feedback] ${kind}`,
		body: input.description,
		email: input.accountEmail ?? null,
	});
	// A guest address is never an identity or an authorization to contact someone.
	// Only a committed first write may produce a consented analytics confirmation.
	if (result.created) {
		await deferOrWait(
			persistGenerationJourneyConfirmation(
				{
					headers,
					stage: "feedback_received",
					entityKey: result.ticket.id,
					feedbackTopic: input.topic,
					user: user ? { id: user.id, isAnonymous: false, role: user.role } : null,
					impersonated: Boolean(session?.session.impersonatedBy),
				},
				{ save: recordGrowthEvent },
			),
			defer,
		);
	}
	return { ticketId: result.ticket.id, hasInbox: !!result.ticket.createdByUserId };
}
