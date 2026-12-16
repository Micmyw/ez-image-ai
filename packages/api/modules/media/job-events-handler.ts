import {
	mediaJobEventsStub,
	type MediaJobSubscriptionNamespace,
} from "@repo/jobs/realtime/context";
import {
	MEDIA_JOB_EVENTS_PROTOCOL,
	MEDIA_JOB_SUBSCRIPTION_TTL_MS,
} from "@repo/jobs/realtime/contracts";

export function mediaJobEventsRoute(request: Request): string | null {
	return (
		/^\/api\/media\/jobs\/([A-Za-z0-9_-]{1,128})\/events$/.exec(
			new URL(request.url).pathname,
		)?.[1] ?? null
	);
}

export interface MediaJobSubscriptionDependencies {
	binding?: MediaJobSubscriptionNamespace;
	getSession(headers: Headers): Promise<{
		user: { id: string; isAnonymous?: boolean | null };
		session: { expiresAt: Date | string };
	} | null>;
	ownsJob(userId: string, jobId: string): Promise<boolean>;
	guestExpiry(userId: string, jobId: string): Promise<number | null>;
	now?(): number;
}

export async function subscribeMediaJobEvents(
	request: Request,
	dependencies: MediaJobSubscriptionDependencies,
): Promise<Response> {
	const jobId = mediaJobEventsRoute(request);
	const fail = (code: string, status: number) =>
		Response.json({ code }, { status, headers: { "cache-control": "no-store" } });
	if (!jobId) return fail("NOT_FOUND", 404);
	if (request.method !== "GET") return fail("METHOD_NOT_ALLOWED", 405);
	const url = new URL(request.url);
	if (request.headers.get("origin") !== url.origin) return fail("ORIGIN_REQUIRED", 403);
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
		return fail("WEBSOCKET_REQUIRED", 426);
	const protocol = url.searchParams.getAll("protocol");
	if (protocol.length !== 1 || protocol[0] !== String(MEDIA_JOB_EVENTS_PROTOCOL))
		return fail("UNSUPPORTED_PROTOCOL", 400);
	const audience = url.searchParams.getAll("audience");
	if (audience.length > 1 || (audience.length && audience[0] !== "guest"))
		return fail("INVALID_AUDIENCE", 400);
	const guest = audience[0] === "guest";
	if (!dependencies.binding) return fail("NOTIFICATIONS_UNAVAILABLE", 503);
	const session = await dependencies.getSession(request.headers);
	if (!session || guest !== (session.user.isAnonymous === true)) return fail("UNAUTHORIZED", 401);
	const now = dependencies.now ? dependencies.now() : Date.now();
	const sessionExpiry = new Date(session.session.expiresAt).getTime();
	if (!Number.isFinite(sessionExpiry) || sessionExpiry <= now) return fail("UNAUTHORIZED", 401);
	let expiresAt = Math.min(sessionExpiry, now + MEDIA_JOB_SUBSCRIPTION_TTL_MS);
	if (guest) {
		const deadline = await dependencies.guestExpiry(session.user.id, jobId);
		if (!deadline || !Number.isSafeInteger(deadline) || deadline <= now)
			return fail("NOT_FOUND", 404);
		expiresAt = Math.min(expiresAt, deadline);
	} else if (!(await dependencies.ownsJob(session.user.id, jobId))) return fail("NOT_FOUND", 404);
	const target = new URL("https://media-job-events.internal/subscribe");
	target.searchParams.set("jobId", jobId);
	target.searchParams.set("expiresAt", String(expiresAt));
	target.searchParams.set("protocol", String(MEDIA_JOB_EVENTS_PROTOCOL));
	// Only server-derived identity and a fixed protocol capability enter the hub.
	// Cookies, client identity, cursors and expiry overrides never do.
	return mediaJobEventsStub(dependencies.binding, jobId).fetch(
		new Request(target, { headers: { upgrade: "websocket" } }),
	);
}
