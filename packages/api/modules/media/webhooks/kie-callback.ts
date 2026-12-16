import { verifyKieWebhook } from "@repo/ai/media/providers/kie-webhook";
import {
	kieImageCallbackTaskId,
	parseKieImageCallbackCompletion,
	type KieImageCallbackCompletion,
} from "@repo/config/kie-image-callback";
import { db, getRequestSqlDatabase } from "@repo/database/client";
import { wakeKieGenerationAttempt } from "@repo/database/media-kie-callback";
import { wakeJob } from "@repo/jobs/orchestration/client";
import { verifyKieCompletionCallback } from "@repo/jobs/orchestration/kie-callback-auth";
import { providerCdnAllowlist } from "@repo/jobs/provider-output-policy";
import { importImageResult } from "@repo/jobs/realtime/import-image-result";
import { submitImageResult, pollImageResult } from "@repo/jobs/realtime/review-image-result";
import { deferOrWait } from "@repo/utils/request-lifecycle";

import { createFlowTiming, type FlowTiming } from "../lib/flow-timing";
import { readImageCallbackBytes } from "./image-callback-body";

interface Dependencies {
	secret(): string | undefined;
	webhookSecret?(): string | undefined;
	allowedHosts?(): readonly string[];
	now?(): Date;
	wake(
		input: Parameters<typeof wakeKieGenerationAttempt>[0],
		timing: FlowTiming,
	): ReturnType<typeof wakeKieGenerationAttempt>;
	dispatch: typeof wakeJob;
	startOutputReview?: typeof submitImageResult;
	pollOutputReview?: typeof pollImageResult;
	importOutput?: typeof importImageResult;
}

export function createKieCallbackHandler(
	dependencies: Dependencies = {
		secret: () => process.env.WORKFLOWS_DISPATCH_SECRET,
		webhookSecret: () => process.env.KIE_WEBHOOK_SECRET,
		allowedHosts: () => providerCdnAllowlist(process.env),
		wake: (input, timing) =>
			wakeKieGenerationAttempt(input, getRequestSqlDatabase(), {
				onTiming: (stage, elapsedMs, outcome) =>
					timing.mark(`callback.db.${stage}`, elapsedMs, undefined, outcome),
			}),
		dispatch: wakeJob,
		startOutputReview: submitImageResult,
		pollOutputReview: pollImageResult,
		importOutput: importImageResult,
	},
) {
	return async (
		request: Request,
		timing = createFlowTiming({ requestId: crypto.randomUUID() }),
	): Promise<Response> => {
		return timing.measure("callback.total", async () => {
			const authStarted = performance.now();
			const authorization = verifyKieCompletionCallback(
				new URL(request.url),
				dependencies.secret(),
			);
			const attemptId = authorization?.attemptId;
			if (attemptId) timing.bind({ attemptId });
			timing.mark("callback.auth", performance.now() - authStarted);
			if (!attemptId)
				return Response.json({ code: "WEBHOOK_VERIFICATION_FAILED" }, { status: 401 });
			let providerTaskId: string;
			let body: unknown;
			try {
				body = await timing.measure("callback.body", async () =>
					JSON.parse(new TextDecoder().decode(await readImageCallbackBytes(request))),
				);
				const taskId = kieImageCallbackTaskId(body);
				if (!taskId) throw new Error("INVALID_TASK_ID");
				providerTaskId = taskId;
			} catch {
				return Response.json({ code: "WEBHOOK_INVALID" }, { status: 400 });
			}
			const receivedAt = dependencies.now?.() ?? new Date();
			const webhookSecret = dependencies.webhookSecret?.();
			let completion: KieImageCallbackCompletion | undefined;
			if (webhookSecret) {
				const verified = await timing.measure("callback.signature", () =>
					verifyKieWebhook({
						taskId: providerTaskId,
						timestamp: request.headers.get("x-webhook-timestamp"),
						signature: request.headers.get("x-webhook-signature"),
						secret: webhookSecret,
						nowSeconds: Math.floor(receivedAt.getTime() / 1000),
					}),
				);
				if (!verified)
					return Response.json({ code: "WEBHOOK_VERIFICATION_FAILED" }, { status: 401 });
				completion = parseKieImageCallbackCompletion(body, {
					allowedHosts: dependencies.allowedHosts?.() ?? providerCdnAllowlist(process.env),
					receivedAt,
				});
			}
			// An unconfigured receiver keeps query-only recovery. A configured receiver
			// never downgrades a missing/invalid official signature to a URL-token-only result.
			const persistAndWake = async (review?: Promise<unknown>) => {
				const { status, phaseOwner } = await timing.measure("callback.database", () =>
					dependencies.wake(
						{ attemptId, providerTaskId, ...(completion ? { completion } : {}) },
						timing,
					),
				);
				if (status === "invalid")
					return Response.json({ code: "WEBHOOK_INVALID" }, { status: 400 });
				// Early or duplicate notices are durable; the original acceptance/query owns recovery.
				if (status === "ready") {
					// The receipt is already visible on ALLOW. Let this bounded review finish
					// before waking the finalizer, so it can adopt the committed result.
					if (review) await review;
					try {
						await timing.measure("callback.wake", () =>
							dependencies.dispatch(
								"media-poll-generation",
								{ attemptId },
								{
									idempotencyKey: `generation-callback:${attemptId}`,
									timeoutMs: 3_000,
									...(phaseOwner ? { phaseOwner } : {}),
								},
							),
						);
					} catch {
						// Keep normal polling and scheduled recovery; let the provider retry the same wake-up.
						return Response.json({ code: "CALLBACK_RETRY" }, { status: 503 });
					}
				}
				return Response.json({ accepted: true }, { status: 202 });
			};
			const context = authorization?.context;
			if (
				completion &&
				context &&
				dependencies.startOutputReview &&
				dependencies.pollOutputReview
			) {
				try {
					// Start SeeAPI before any association, dedupe record, provider GET or DB write.
					const { receipt, created } = await timing.measure("callback.output-review-submit", () =>
						dependencies.startOutputReview!(context, completion!),
					);
					// Both branches have a managed lifetime. Neither database work nor the wake
					// response is a prerequisite for querying/publishing the approved original.
					const review = created
						? dependencies
								.pollOutputReview(receipt)
								.then((reviewed) => dependencies.importOutput?.(reviewed, db, "callback"))
								.catch(() => false)
						: undefined;
					await deferOrWait(Promise.allSettled([persistAndWake(review), review]));
					return Response.json({ accepted: true }, { status: 202 });
				} catch {
					// Retry this exact signed callback/key. Unknown acceptance never falls
					// through into a second submission with a different request identity.
					return Response.json({ code: "CALLBACK_RETRY" }, { status: 503 });
				}
			}
			return persistAndWake();
		});
	};
}
