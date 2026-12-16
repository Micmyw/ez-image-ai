// A negative hint for optional public reads only. Never use it to authorize work.
// Better Auth accepts both cookie separators and may split session data.
export function hasBetterAuthCookie(cookie: string) {
	return /(?:^|[;,])\s*(?:__Secure-|__Host-)?better-auth[.-]/.test(cookie);
}

export function hasSessionCredentials(headers: Pick<Headers, "get" | "has">) {
	return headers.has("authorization") || hasBetterAuthCookie(headers.get("cookie") ?? "");
}
