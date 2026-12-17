import { auth } from "@repo/auth";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import type { Context } from "hono";

type MaybePromise<T> = T | Promise<T>;

export interface ApiAppDependencies {
	hasGuestLinkIntent: (
		request: Request,
		guestUserId: string,
		guestSessionId: string,
	) => MaybePromise<boolean>;
}

// Keep the exact same guest linking and session policy for the website and
// editor transports. Never turn an anonymous session into a general account.
export async function handleAuthRequest(
	c: Context,
	checkIntent?: ApiAppDependencies["hasGuestLinkIntent"],
) {
	const route = `${c.req.method} ${c.req.path.slice("/api/auth".length)}`;
	const session = await auth.api.getSession({ headers: c.req.raw.headers });
	if (session && isAnonymousUser(session.user) && !ANONYMOUS_SESSION_AUTH_ROUTES.has(route)) {
		if (!GUEST_LINK_AUTH_ROUTES.has(route))
			return c.json({ code: "ANONYMOUS_AUTH_ROUTE_FORBIDDEN" }, 403);
		const hasGuestLinkIntent =
			checkIntent ?? (await import("./modules/media/lib/guest-capability")).hasGuestLinkIntent;
		if (!(await hasGuestLinkIntent(c.req.raw, session.user.id, session.session.id)))
			return c.json({ code: "GUEST_LINK_INTENT_REQUIRED" }, 403);
	}
	return auth.handler(c.req.raw);
}

const ANONYMOUS_SESSION_AUTH_ROUTES = new Set(["GET /get-session", "POST /sign-out"]);

const GUEST_LINK_AUTH_ROUTES = new Set([
	"POST /sign-in/email",
	"POST /sign-up/email",
	"POST /sign-in/magic-link",
	"GET /magic-link/verify",
	"POST /sign-in/social",
	"POST /one-tap/callback",
	"GET /callback/google",
	"GET /callback/github",
	"GET /verify-email",
]);
