import { auth } from "@repo/auth";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { inviteCodePattern, writeInviteIntent } from "@repo/auth/lib/invite-intent";
import { getSnapshotReader } from "@repo/database/client";
import { isInviteLinkActive } from "@repo/database/media-invite-rewards";
import { logger } from "@repo/logs";

/** Strip the code before entering the signup UI. A visit never creates an account or grants credits. */
export async function handleInviteLanding(request: Request) {
	const headers = new Headers({
		Location: "/signup?redirectTo=%2Fcreate",
		"Cache-Control": "private, no-store",
		"Referrer-Policy": "no-referrer",
		"X-Robots-Tag": "noindex, nofollow",
	});
	const redirect = () => new Response(null, { status: 302, headers });
	const query = new URL(request.url).searchParams;
	const code = query.get("code");
	const destination = request.headers.get("sec-fetch-dest");
	const mode = request.headers.get("sec-fetch-mode");
	if (
		request.method !== "GET" ||
		!code ||
		!inviteCodePattern.test(code) ||
		query.getAll("code").length !== 1 ||
		(destination && destination !== "document") ||
		(mode && mode !== "navigate") ||
		["purpose", "sec-purpose"].some((key) =>
			/prefetch|prerender/i.test(request.headers.get(key) ?? ""),
		)
	)
		return redirect();

	try {
		const current = await auth.api.getSession({ headers: request.headers });
		if (current && !isAnonymousUser(current.user)) headers.set("Location", "/create");
		else if (await isInviteLinkActive(code, getSnapshotReader()))
			writeInviteIntent(code, request.headers, headers);
	} catch {
		logger.warn("Invite landing unavailable", { ctx: "inviteLanding" });
	}
	return redirect();
}
