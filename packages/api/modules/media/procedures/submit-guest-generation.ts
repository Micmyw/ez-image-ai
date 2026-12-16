import { ORPCError } from "@orpc/server";
import { imageAspectRatioSchema, promptSchema } from "@repo/ai/media/catalog/schemas";
import { imageBackgroundSchema } from "@repo/config";
import { optionalGenerationJourneyRefsSchema } from "@repo/config/generation-journey";
import {
	GUEST_TRIAL_PRODUCT_KEYS,
	GUEST_TRIAL_SKU_KEYS,
	isGuestTrialModel,
} from "@repo/config/guest-trial";
import { recordGrowthEvent } from "@repo/database/media-editor";
import { persistGenerationJourneyConfirmation } from "@repo/utils/lib/generation-journey-server";
import { deferOrWait } from "@repo/utils/request-lifecycle";
import { z } from "zod";

import { dispatchCommittedTask } from "../../../lib/dispatch-committed-task";
import { guestMediaProcedure } from "../guest-procedure";
import { toMediaOrpcError } from "../lib/errors";
import { submitGuestGenerationForGuest } from "../lib/guest-admission";
import { guestJobOutputSchema, guestJobResponse } from "../lib/guest-job-response";
import { TextModerationError } from "../lib/public-moderation-reason";

export const submitGuestGeneration = guestMediaProcedure
	.route({
		method: "POST",
		path: "/media/guest-generations",
		tags: ["Media"],
		summary: "Submit one sponsored guest image edit",
		description: "Atomically admits one bounded guest edit and wakes its durable execution intent.",
	})
	.input(
		z
			.object({
				journey: optionalGenerationJourneyRefsSchema,
				capabilityVersion: z.string().min(1).max(128),
				productKey: z.enum(GUEST_TRIAL_PRODUCT_KEYS),
				skuKey: z.enum(GUEST_TRIAL_SKU_KEYS),
				sourceAssetId: z.string().min(1).max(256),
				prompt: promptSchema,
				aspectRatio: imageAspectRatioSchema.default("auto"),
				background: imageBackgroundSchema.optional(),
				idempotencyKey: z.string().regex(/^\w[\w.-]{7,127}$/),
				deviceId: z.string().uuid(),
				turnstileToken: z.string().min(1).max(2_048),
			})
			.strict()
			.refine((input) => isGuestTrialModel(input.productKey, input.skuKey), {
				message: "GUEST_PRODUCT_UNAVAILABLE",
			}),
	)
	.output(guestJobOutputSchema)
	.handler(async ({ context, input }) => {
		const { journey, ...admissionInput } = input;
		const snapshot = await submitGuestGenerationForGuest(
			{
				ownerId: context.user.id,
				sessionId: context.session.id,
				origin: context.headers.get("origin"),
				headers: context.headers,
			},
			admissionInput,
		).catch((error: unknown) => {
			if (error instanceof TextModerationError) throw toMediaOrpcError(error);
			if (!(error instanceof Error) || error instanceof ORPCError) throw error;
			// A confirmed denial is not an interrupted submission. Return only public reasons.
			const code = error.message;
			switch (code) {
				case "GUEST_TRIAL_UNAVAILABLE":
				case "IDEMPOTENCY_CONFLICT":
					throw new ORPCError("CONFLICT", { message: code, data: { code } });
				case "FREE_REGION_EXCLUDED":
				case "FREE_REGION_UNVERIFIED": {
					const reason = code === "FREE_REGION_EXCLUDED" ? "REGION_EXCLUDED" : "REGION_UNVERIFIED";
					throw new ORPCError("FORBIDDEN", { message: reason, data: { code: reason } });
				}
				case "GUEST_DEVICE_LIMIT":
				case "GUEST_GLOBAL_RATE_LIMIT":
				case "GUEST_IP_RATE_LIMIT":
				case "GUEST_SUBNET_RATE_LIMIT":
				case "GUEST_QUEUE_CAPACITY":
				case "GUEST_RISK_CAPACITY":
					throw new ORPCError("TOO_MANY_REQUESTS", { message: "RATE_LIMITED" });
				case "FORBIDDEN_ORIGIN":
				case "GUEST_BROWSER_COOKIE_REQUIRED":
				case "GUEST_TRUSTED_CLIENT_REQUIRED":
				case "GUEST_DEVICE_INVALID":
				case "GUEST_CAPABILITY_DISABLED":
				case "GUEST_CAPABILITY_CHANGED":
				case "GUEST_PRODUCT_UNAVAILABLE":
				case "GUEST_PRICE_CHANGED":
				case "GUEST_INPUT_UNAVAILABLE":
				case "GUEST_OWNER_UNAVAILABLE":
					throw new ORPCError("FORBIDDEN", { message: "GUEST_EDIT_UNAVAILABLE" });
				default:
					throw error;
			}
		});
		context.responseHeaders?.set("Cache-Control", "no-store");
		// The same transaction records the Outbox wake. Only its creator needs
		// to signal the Workflow and record the conversion, even during a replay.
		if (snapshot.created) {
			await dispatchCommittedTask(
				"media-deliver-events",
				{ eventIds: [snapshot.eventId] },
				`generation-start:${snapshot.jobId}:0`,
				context.defer,
			);
			const confirmation = persistGenerationJourneyConfirmation(
				{
					headers: context.headers,
					stage: "job_admitted",
					entityKey: snapshot.jobId,
					refs: journey,
					user: context.user,
				},
				{ save: recordGrowthEvent },
			);
			await deferOrWait(confirmation, context.defer);
		}
		return guestJobResponse(snapshot, { submittedPrompt: input.prompt });
	});
