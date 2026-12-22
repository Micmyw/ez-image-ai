import { ingestProviderEvent } from "@repo/database";
import { db } from "@repo/database/client";
import { createProviderWebhookVerifierRegistry } from "@repo/jobs";
import { dispatchJob } from "@repo/jobs/orchestration/client";
import { createSeeapiVideoModerationWebhookHandler } from "@repo/jobs/video-v1/seeapi-webhooks";
import { createSourceTemplateWebhookHandler } from "@repo/jobs/video-v1/source-template-webhooks";
import { createVideoTemplateProviderWebhookHandler } from "@repo/jobs/video-v1/template-webhooks";
import { createVideoProviderWebhookHandler } from "@repo/jobs/video-v1/webhooks";
import { getVideoWorkflowBinding } from "@repo/jobs/video-v1/workflow-binding";
import { webhookHandler as paymentsWebhookHandler } from "@repo/payments";

import type { ApiAppDependencies } from "./auth-http";
import { createApiTransport, handleApiProcedure } from "./http";
import { dispatchCommittedTask } from "./lib/dispatch-committed-task";
import { createAdminAgentRoutes } from "./modules/admin-agent/http";
import { serveMediaJobEvents } from "./modules/media/job-events";
import { serveProviderOriginal } from "./modules/media/provider-original";
import { createImageModerationCallbackHandler } from "./modules/media/webhooks/image-moderation-callback";
import { createKieCallbackHandler } from "./modules/media/webhooks/kie-callback";
import { createProviderWebhookHandler } from "./modules/media/webhooks/provider-webhook";
import { mediaLoadTestHandler } from "./modules/testing/media-load";
import { serveVideoPlayback } from "./modules/video-v1/playback";

export type { ApiAppDependencies } from "./auth-http";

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
	return (
		createApiTransport("application", dependencies)
			.get("/rewards/invite", async (c) =>
				(await import("./modules/media/invite-landing")).handleInviteLanding(c.req.raw),
			)
			.on(["GET", "HEAD"], "/media/original", (c) => serveProviderOriginal(c.req.raw))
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
			// Deliberately absent unless the guarded local/staging load-test environment is explicit.
			.post("/testing/media-load", mediaLoadTestHandler)
			.route("/admin", createAdminAgentRoutes())
			.use("*", handleApiProcedure)
	);
}

export const app = createApiApp();
