import { sanitizeEffectEditorReturnPath } from "../../effects/lib/editor-selection";
import { sanitizeToolReturnPath } from "../../media/lib/tool-return-path";
import type { GuestDraftHandoff } from "./guest-draft-client";
import { sharedPhotoStyle } from "./quick-start-ideas";

/** Reuse the existing HttpOnly claim and bootstrap boundaries without navigating. */
export async function prepareInlineGuestTrial(
	handoff: GuestDraftHandoff,
	fetcher: typeof fetch = fetch,
	returnTo?: string,
	claimOnSubmit = false,
): Promise<boolean> {
	if (handoff.accessHint !== "guest-trial") throw new Error("ACCOUNT_HANDOFF_REQUIRED");
	const returnPath = sanitizeToolReturnPath(returnTo) ?? sanitizeEffectEditorReturnPath(returnTo);
	const prepared = await fetcher("/draft/continue", {
		method: "POST",
		credentials: "same-origin",
		redirect: "error",
		headers: { Accept: "application/json" },
		body: new URLSearchParams({
			intent: "continue-marketing-draft",
			claimToken: handoff.claimToken,
			...(claimOnSubmit && { claimOnSubmit: "1" }),
			...(returnPath ? { returnTo: returnPath } : {}),
		}),
		signal: AbortSignal.timeout(45_000),
	});
	const preparation = (await prepared.json()) as {
		status?: string;
		code?: string;
		claimOnSubmit?: boolean;
	};
	if (!prepared.ok) throw new Error(preparation.code ?? "GUEST_SESSION_PREPARATION_FAILED");
	if (preparation.status === "BOOTSTRAP_REQUIRED") {
		const session = await fetcher("/api/auth/sign-in/anonymous", {
			method: "POST",
			credentials: "same-origin",
			redirect: "error",
			headers: { "Content-Type": "application/json" },
			body: "{}",
			signal: AbortSignal.timeout(45_000),
		});
		if (!session.ok) throw new Error("GUEST_SESSION_PREPARATION_FAILED");
	} else if (preparation.status !== "SESSION_READY") {
		throw new Error("GUEST_SESSION_PREPARATION_FAILED");
	}
	if (claimOnSubmit && preparation.claimOnSubmit === true) return true;
	await claimInlineGuestDraft(fetcher);
	return false;
}

export async function claimInlineGuestDraft(
	fetcher: typeof fetch = fetch,
	expectedAssetId?: string,
): Promise<void> {
	const claimOptions = {
		credentials: "same-origin",
		redirect: "error",
		headers: {
			Accept: "application/json",
			...(expectedAssetId && { "X-Ezpic-Draft-Asset": expectedAssetId }),
		},
		signal: AbortSignal.timeout(45_000),
	} as const;
	for (let attempt = 0; attempt < 2; attempt++) {
		const claimed = await fetcher("/draft/continue", claimOptions);
		const claim = (await claimed.json()) as { status?: string; code?: string };
		if (claimed.ok && claim.status === "READY") return;
		if (attempt === 0 && claimed.status === 503 && claim.code === "DRAFT_RETRY_REQUIRED") {
			// The server kept the same HttpOnly owner-bound claim. Retry only this GET.
			continue;
		}
		throw new Error(claim.code ?? "GUEST_DRAFT_CLAIM_FAILED");
	}
}

const RECOVERY_KEY = "ezpic:inline-guest-trial:v1";

export function rememberInlineGuestTrial(pendingClaim = false): void {
	try {
		window.sessionStorage.setItem(
			RECOVERY_KEY,
			JSON.stringify({
				path: window.location.pathname,
				sharedStyle: sharedPhotoStyle(new URLSearchParams(window.location.search).get("example")),
				pendingClaim,
				expiresAt: Date.now() + 24 * 60 * 60_000,
			}),
		);
	} catch {
		// The current mounted trial and its server-side result remain available.
	}
}

export function shouldRestoreInlineGuestTrial(pendingOnly = false): boolean {
	try {
		const saved = JSON.parse(window.sessionStorage.getItem(RECOVERY_KEY) ?? "null");
		return (
			saved?.path === window.location.pathname &&
			saved.sharedStyle ===
				sharedPhotoStyle(new URLSearchParams(window.location.search).get("example")) &&
			saved.expiresAt > Date.now() &&
			(!pendingOnly || saved.pendingClaim === true)
		);
	} catch {
		return false;
	}
}
