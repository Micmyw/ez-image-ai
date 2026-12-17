import { auth } from "@repo/auth";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import {
	assertWorkflowsConfiguration,
	getGuestMediaConfig,
	launchControlFailureField,
	serverEnvironmentFailureField,
	validateEzPicLaunchEnvironment,
	validateServerEnvironment,
} from "@repo/config/server";
import { ingestProviderEvent, resolveGuestRuntimeConfigOverride } from "@repo/database";
import { db } from "@repo/database/client";
import { createProviderWebhookVerifierRegistry } from "@repo/jobs";
import { dispatchJob } from "@repo/jobs/orchestration/client";
import { createSeeapiVideoModerationWebhookHandler } from "@repo/jobs/video-v1/seeapi-webhooks";
import { createSourceTemplateWebhookHandler } from "@repo/jobs/video-v1/source-template-webhooks";
import { createVideoTemplateProviderWebhookHandler } from "@repo/jobs/video-v1/template-webhooks";
import { createVideoProviderWebhookHandler } from "@repo/jobs/video-v1/webhooks";
import { getVideoWorkflowBinding } from "@repo/jobs/video-v1/workflow-binding";
import { logger } from "@repo/logs";
import { webhookHandler as paymentsWebhookHandler } from "@repo/payments";
import { checkStorageMetadataAccess } from "@repo/storage";

import { createApiTransport, handleApiProcedure } from "./http";
import { dispatchCommittedTask } from "./lib/dispatch-committed-task";
import { createAdminAgentRoutes } from "./modules/admin-agent/http";
import { serveMediaJobEvents } from "./modules/media/job-events";
import { hashDraftClaimToken } from "./modules/media/lib/draft-security";
import { hashGuestAbuseBinding, requireGuestAbuseHmac } from "./modules/media/lib/guest-capability";
import { serveProviderOriginal } from "./modules/media/provider-original";
import { createImageModerationCallbackHandler } from "./modules/media/webhooks/image-moderation-callback";
import { createKieCallbackHandler } from "./modules/media/webhooks/kie-callback";
import { createProviderWebhookHandler } from "./modules/media/webhooks/provider-webhook";
import { mediaLoadTestHandler } from "./modules/testing/media-load";
import { serveVideoPlayback } from "./modules/video-v1/playback";

type MaybePromise<T> = T | Promise<T>;

export interface ApiAppDependencies {
	hasGuestLinkIntent: (
		request: Request,
		guestUserId: string,
		guestSessionId: string,
	) => MaybePromise<boolean>;
}

const providerWebhookVerifiers = createProviderWebhookVerifierRegistry();
const kieCallbackHandler = createKieCallbackHandler();
const providerWebhookHandler = createProviderWebhookHandler({
	getVerifier(provider) {
		return providerWebhookVerifiers.get(provider) ?? null;
	},
	async persist({ provider, event, envelope }) {
		const result = await ingestProviderEvent(
			{
				provider,
				providerEventId: event.eventId,
				providerTaskId: event.providerTaskId,
				verifiedAt: event.receivedAt,
				receivedAt: event.receivedAt,
				providerOccurredAt: event.providerOccurredAt,
				providerSequence: event.providerSequence,
				envelope: envelope as never,
			},
			db,
		);
		return { replayed: result.replayed, eventId: result.event.id };
	},
	deliver: (payload) =>
		dispatchJob("media-process-provider-webhook", payload, {
			idempotencyKey: `provider-event:${payload.providerWebhookEventId}`,
		}),
});

export function createApiApp(dependencies: Partial<ApiAppDependencies> = {}) {
	const hasGuestLinkIntent = dependencies.hasGuestLinkIntent ?? defaultHasGuestLinkIntent;

	return (
		createApiTransport()
			.on(["GET", "HEAD"], "/media/original", (c) => serveProviderOriginal(c.req.raw))
			.on(["POST", "GET"], "/auth/*", async (c) => {
				const authPath = c.req.path.slice(c.req.path.indexOf("/auth") + "/auth".length);
				const session = await auth.api.getSession({ headers: c.req.raw.headers });
				if (session && isAnonymousUser(session.user)) {
					if (isAnonymousSessionAuthRoute(c.req.method, authPath)) {
						return auth.handler(c.req.raw);
					}
					if (isGuestLinkAuthRoute(c.req.method, authPath)) {
						if (await hasGuestLinkIntent(c.req.raw, session.user.id, session.session.id)) {
							return auth.handler(c.req.raw);
						}
						return c.json({ code: "GUEST_LINK_INTENT_REQUIRED" }, 403);
					}
					return c.json({ code: "ANONYMOUS_AUTH_ROUTE_FORBIDDEN" }, 403);
				}
				return auth.handler(c.req.raw);
			})
			// Payments webhook handler
			.post("/webhooks/payments", (c) =>
				paymentsWebhookHandler(c.req.raw, (paymentEventId) =>
					dispatchCommittedTask(
						"media-process-payment-event",
						{ paymentEventId },
						`payment-event:${paymentEventId}`,
					),
				),
			)
			.post("/webhooks/video/kie/:attemptToken", (c) =>
				createVideoProviderWebhookHandler({ binding: getVideoWorkflowBinding() })(c.req.raw),
			)
			.post("/webhooks/video-source/:provider/:token", (c) =>
				createSourceTemplateWebhookHandler({ binding: getVideoWorkflowBinding() })(c.req.raw),
			)
			.post("/webhooks/video-source-input/:jobId/:role/:token", (c) =>
				createSourceTemplateWebhookHandler({ binding: getVideoWorkflowBinding() })(c.req.raw),
			)
			.post("/webhooks/video-template/kie/:token", (c) =>
				createVideoTemplateProviderWebhookHandler({ binding: getVideoWorkflowBinding() })(
					c.req.raw,
				),
			)
			.post("/webhooks/video/moderation", (c) =>
				c.json({ code: "MODERATION_PROVIDER_RETIRED" }, 410),
			)
			.post("/webhooks/video-v1/seeapi/:assetId", (c) =>
				createSeeapiVideoModerationWebhookHandler({ binding: getVideoWorkflowBinding() })(
					c.req.raw,
				),
			)
			.on(["GET", "HEAD"], "/video-v1/jobs/:jobId/content", (c) =>
				serveVideoPlayback(c.req.raw, c.req.param("jobId")),
			)
			.get("/media/jobs/:jobId/events", (c) => serveMediaJobEvents(c.req.raw))
			// Provider webhooks must receive the untouched raw body before the oRPC catch-all.
			.post("/webhooks/ai/:provider", (c) =>
				c.req.param("provider") === "kie"
					? kieCallbackHandler(c.req.raw)
					: providerWebhookHandler(c.req.param("provider"), c.req.raw),
			)
			.post("/webhooks/moderation/:provider", (c) =>
				c.req.param("provider") === "seeapi-image"
					? createImageModerationCallbackHandler()(c.req.raw)
					: c.req.param("provider") === "sightengine"
						? c.json({ code: "MODERATION_PROVIDER_RETIRED" }, 410)
						: c.json({ code: "WEBHOOK_NOT_SUPPORTED" }, 404),
			)
			// Pure process liveness; no dependencies or business effects.
			.get("/health", (c) => c.json({ status: "alive" }))
			// Deliberately absent unless the guarded local/staging load-test environment is explicit.
			.post("/testing/media-load", mediaLoadTestHandler)
			// Read-only readiness checks. Storage access is metadata-only.
			.get("/ready", async (c) => {
				const checks = await Promise.allSettled([
					Promise.resolve().then(() =>
						validateServerEnvironment(process.env, { requireProviderCredentials: false }),
					),
					db.$queryRaw`SELECT 1 AS "ready"`,
					checkStorageMetadataAccess(),
					Promise.resolve().then(() => assertWorkflowsConfiguration(process.env)),
					Promise.resolve().then(() => assertEzPicLaunchReadinessEnvironment()),
				]);
				const ready = checks.every((check) => check.status === "fulfilled");
				if (checks[0].status === "rejected") {
					logger.warn("readiness.configuration.failed", {
						field: serverEnvironmentFailureField(checks[0].reason),
					});
				} else if (checks[4].status === "rejected") {
					logger.warn("readiness.launch.failed", {
						field: launchControlFailureField(checks[4].reason),
					});
				}
				const session = await auth.api.getSession({ headers: c.req.raw.headers });
				const isAdmin = session?.user.role === "admin";
				return c.json(
					{
						status: ready ? "ready" : "not_ready",
						...(isAdmin
							? {
									checks: ["configuration", "database", "storage", "workflows", "launch"].map(
										(name, index) => ({
											name,
											ok: checks[index]?.status === "fulfilled",
											error:
												checks[index]?.status === "rejected" ? safeReadinessError() : undefined,
										}),
									),
								}
							: {}),
					},
					ready ? 200 : 503,
				);
			})
			.route("/admin", createAdminAgentRoutes())
			.use("*", handleApiProcedure)
	);
}

export const app = createApiApp();

async function defaultHasGuestLinkIntent(
	request: Request,
	guestUserId: string,
	guestSessionId: string,
): Promise<boolean> {
	const token = request.headers
		.get("cookie")
		?.match(/(?:^|;\s*)media_guest_link_intent=([^;]+)/)?.[1];
	if (!guestUserId || !guestSessionId || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
		return false;
	}
	const runtimeOverride = await resolveGuestRuntimeConfigOverride(db).catch(() => null);
	const guestConfig = getGuestMediaConfig(process.env, runtimeOverride);
	const promotionPeriod = guestConfig.promotionPeriod;
	if (!promotionPeriod) return false;
	let abuseHmac: ReturnType<typeof requireGuestAbuseHmac>;
	try {
		abuseHmac = requireGuestAbuseHmac(guestConfig);
	} catch {
		return false;
	}
	try {
		return Boolean(
			await db.guestLinkIntent.findFirst({
				where: {
					tokenHash: hashDraftClaimToken(token),
					anonymousOwnerId: guestUserId,
					promotionPeriod,
					sourceSessionHash: hashGuestAbuseBinding(
						abuseHmac.secretKey,
						abuseHmac.keyVersion,
						"guest-source-session",
						guestSessionId,
					),
					state: "LINKING",
					expiresAt: { gt: new Date() },
				},
				select: { id: true },
			}),
		);
	} catch {
		return false;
	}
}

function assertEzPicLaunchReadinessEnvironment(): void {
	if (process.env.NODE_ENV === "production") {
		validateEzPicLaunchEnvironment(process.env, { requireProviderCredentials: false });
	}
}

function safeReadinessError(): string {
	return "Readiness check failed";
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

function isAnonymousSessionAuthRoute(method: string, path: string): boolean {
	return ANONYMOUS_SESSION_AUTH_ROUTES.has(`${method} ${path}`);
}

function isGuestLinkAuthRoute(method: string, path: string): boolean {
	return GUEST_LINK_AUTH_ROUTES.has(`${method} ${path}`);
}
