import { getDraftClaimFailure } from "@repo/api/modules/media/lib/draft-claim-recovery";
import { getExpiredDraftClaimCookie } from "@repo/api/modules/media/lib/draft-security";
import { claimGenerationDraft } from "@repo/api/modules/media/procedures/claim-generation-draft";
import { logger } from "@repo/logs";
import { getBaseUrl } from "@shared/lib/base-url";
import { NextResponse } from "next/server";

import { readEffectEditorReturnCookie } from "../../../modules/effects/lib/editor-return";
import { resolvePublishedEffectReturnPath } from "../../../modules/effects/lib/editor-return.server";
import { sanitizeToolReturnPath } from "../../../modules/media/lib/tool-return-path";

function resolveDraftReturnPath(value: unknown) {
	return sanitizeToolReturnPath(value) ?? resolvePublishedEffectReturnPath(value);
}

// Only account login/checkout returns here. The protected procedure checks
// the current session once, before it reads or transfers the draft.
export async function GET(request: Request) {
	const origin = getBaseUrl();
	const effectReturn = resolveDraftReturnPath(
		readEffectEditorReturnCookie(request.headers.get("cookie")),
	);
	const secure = process.env.NODE_ENV === "production";
	let response: NextResponse;
	try {
		const draft = await claimGenerationDraft.callable({ context: { headers: request.headers } })(
			{},
		);
		response = draftRedirect(effectReturn ?? "/create", origin);
		response.cookies.set("media_claimed_draft", draft.id, {
			httpOnly: true,
			sameSite: "lax",
			secure,
			path: effectReturn ? new URL(effectReturn, origin).pathname : "/create",
			// This is an owner-checked recovery pointer, never an access grant.
			maxAge: 24 * 60 * 60,
		});
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "UNAUTHORIZED") {
			return draftRedirect("/login?redirectTo=%2Fdraft%2Fcontinue", origin);
		}
		const failure = getDraftClaimFailure(error);
		logger.warn("media.draft.handoff.failed", { stage: "claim", ...failure });
		if (failure.recoverable) return draftRedirect("/draft/retry", origin);
		const target = effectReturn
			? `${effectReturn}${effectReturn.includes("?") ? "&" : "?"}draftError=unavailable`
			: "/create?draftError=unavailable";
		response = draftRedirect(target, origin);
	}
	response.headers.append("Set-Cookie", getExpiredDraftClaimCookie(secure));
	return response;
}

function draftRedirect(target: string, origin: string): NextResponse {
	const response = NextResponse.redirect(new URL(target, origin));
	response.headers.set("Cache-Control", "private, no-store");
	response.headers.set("Referrer-Policy", "origin");
	response.headers.set("X-Robots-Tag", "noindex, nofollow");
	return response;
}
