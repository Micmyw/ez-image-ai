import { ORPCError } from "@orpc/server";
import { isAnonymousUser, runAnonymousBootstrapIdentity } from "@repo/auth/lib/anonymous-boundary";
import { EFFECT_EDITOR_RETURN_COOKIE, type GuestDraftHandoff } from "@repo/config/guest-trial";
import type { GuestMediaConfig } from "@repo/config/server";
import { getRequestSqlDatabase } from "@repo/database/client";
import {
	claimGuestGenerationDraftTransaction,
	consumeGuestBootstrap,
} from "@repo/database/media-editor";
import { hasSessionCredentials } from "@repo/utils/auth-cookie";
import { getRequestGuestTrialEligibility } from "@repo/utils/free-eligibility";

import { trustedGuestClientIdentity } from "./lib/draft-client-identity";
import { getDraftClaimCookie, resolveGuestPublicOrigin } from "./lib/draft-security";
import { guestPrincipalEmail } from "./lib/guest-capability";
import { withGuestDraftClaimTiming } from "./lib/guest-draft-claim-timing";

export async function readDraftSession(headers: Headers) {
	if (!hasSessionCredentials(headers)) return null;
	const session = await (await import("@repo/auth")).auth.api.getSession({ headers });
	if (!session) return null;
	return { id: session.user.id, anonymous: isAnonymousUser(session.user) };
}

/** Called only for a verified, unclaimed upload. Keep the draft secret out of
 * response JSON, forms, URLs and browser storage. */
export async function issueDraftHandoff(
	context: { headers: Headers; responseHeaders?: Headers },
	input: {
		session: Awaited<ReturnType<typeof readDraftSession>>;
		claimToken: string;
		claimTokenHash: string;
		config: GuestMediaConfig;
		accountOnly: boolean;
		draft: Pick<
			Parameters<typeof claimGuestGenerationDraftTransaction>[0],
			"allowedProductKeys" | "selection" | "expectedAssetId"
		>;
		returnTo?: string;
	},
): Promise<GuestDraftHandoff> {
	const { headers, responseHeaders } = context;
	if (!responseHeaders) throw new Error("DRAFT_SERVICE_UNAVAILABLE");
	const { session, config, accountOnly, claimToken, claimTokenHash, returnTo } = input;
	const handoff =
		session && !session.anonymous
			? "ACCOUNT_READY"
			: accountOnly || getRequestGuestTrialEligibility().status !== "eligible"
				? "LOGIN_REQUIRED"
				: "SESSION_READY";
	const secure = process.env.NODE_ENV === "production";
	if (handoff === "SESSION_READY") {
		const created = session ? null : await createGuestSession(headers, config, claimTokenHash);
		// A session is issued only after its principal lease commits. If the
		// following transfer times out the same owner can retry this completion.
		for (const cookie of created?.value ?? []) responseHeaders.append("Set-Cookie", cookie);
		const userId = session?.id ?? created?.userId;
		if (!userId) throw new ORPCError("UNAUTHORIZED");
		try {
			await withGuestDraftClaimTiming((record) =>
				claimGuestGenerationDraftTransaction(
					{
						...input.draft,
						claimTokenHash,
						userId,
					},
					getRequestSqlDatabase(),
					record,
				),
			);
		} catch (error) {
			if (error instanceof Error && error.message === "DRAFT_UNAVAILABLE")
				throw new ORPCError("GONE", { status: 410, message: "GUEST_UPLOAD_SESSION_EXPIRED" });
			if (error instanceof Error && error.message === "STORAGE_QUOTA_EXCEEDED")
				throw new ORPCError("TOO_MANY_REQUESTS", { message: "GUEST_CAPACITY_UNAVAILABLE" });
			throw new ORPCError("CONFLICT", { message: "DRAFT_RETRY_REQUIRED" });
		}
	} else {
		responseHeaders.append("Set-Cookie", getDraftClaimCookie(claimToken, secure));
	}
	// This is only a bounded hint. Both navigation targets validate their
	// current tool and published preset allowlists at consumption.
	if (returnTo || headers.get("cookie")?.includes(EFFECT_EDITOR_RETURN_COOKIE + "=")) {
		responseHeaders.append(
			"Set-Cookie",
			`${EFFECT_EDITOR_RETURN_COOKIE}=${encodeURIComponent(returnTo ?? "")}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${returnTo ? 3600 : 0}${secure ? "; Secure" : ""}`,
		);
	}
	return handoff;
}

async function createGuestSession(headers: Headers, config: GuestMediaConfig, claimHash: string) {
	const origin = headers.get("origin");
	const expectedOrigin = resolveGuestPublicOrigin(origin, {
		saasOrigin: process.env.NEXT_PUBLIC_SAAS_URL,
	});
	const secret = process.env.BETTER_AUTH_SECRET;
	const identity = trustedGuestClientIdentity(headers, process.env);
	if (!config.enabled || !config.promotionPeriod || !identity || !secret)
		throw new ORPCError("FORBIDDEN");
	try {
		// The locked lease checks the current active draft and capacity before
		// Better Auth is allowed to create a user or set session cookies.
		return await consumeGuestBootstrap(
			{
				claimHash,
				expectedOrigin,
				origin,
				principalEmail: guestPrincipalEmail(secret, claimHash),
				promotionPeriod: config.promotionPeriod,
				limits: config.limits,
				abuseEvidenceTtlMs: config.abuseEvidenceTtlMs,
			},
			async ({ email }) => {
				const { auth } = await import("@repo/auth");
				const authHeaders = new Headers(headers);
				authHeaders.set("content-type", "application/json");
				authHeaders.delete("content-length");
				authHeaders.delete("content-encoding");
				authHeaders.delete("transfer-encoding");
				const request = new Request(expectedOrigin + "/api/auth/sign-in/anonymous", {
					method: "POST",
					headers: authHeaders,
					body: "{}",
				});
				const response = await runAnonymousBootstrapIdentity(email, () => auth.handler(request));
				if (!response.ok) throw new Error("GUEST_BOOTSTRAP_FAILED");
				const payload = (await response.json()) as {
					user?: { id?: unknown; isAnonymous?: unknown };
				};
				const cookies = response.headers.getSetCookie();
				if (
					typeof payload.user?.id !== "string" ||
					payload.user.isAnonymous !== true ||
					!cookies.length
				)
					throw new Error("GUEST_PRINCIPAL_INVALID");
				return { userId: payload.user.id, value: cookies };
			},
			getRequestSqlDatabase(),
		);
	} catch (error) {
		const reason = error instanceof Error ? error.message : "";
		if (
			reason === "GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED" ||
			reason === "GUEST_TEMPORARY_USER_CAP_EXCEEDED"
		)
			throw new ORPCError("TOO_MANY_REQUESTS", { message: "GUEST_CAPACITY_UNAVAILABLE" });
		if (
			[
				"GUEST_BOOTSTRAP_IN_PROGRESS",
				"GUEST_BOOTSTRAP_LEASE_LOST",
				"GUEST_BOOTSTRAP_UNAVAILABLE",
			].includes(reason)
		)
			throw new ORPCError("CONFLICT", { message: "GUEST_BOOTSTRAP_UNAVAILABLE" });
		throw new ORPCError("FORBIDDEN", { message: "GUEST_BOOTSTRAP_FAILED" });
	}
}
