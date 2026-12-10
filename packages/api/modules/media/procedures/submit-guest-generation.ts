import { ORPCError } from "@orpc/server";
import { imageAspectRatioSchema, promptSchema } from "@repo/ai";
import { imageBackgroundSchema, imageOutputFormatSchema } from "@repo/config";
import { optionalGenerationJourneyRefsSchema } from "@repo/config/generation-journey";
import {
	GUEST_TRIAL_PRODUCT_KEYS,
	GUEST_TRIAL_SKU_KEYS,
	isGuestTrialModel,
} from "@repo/config/guest-trial";
import { recordGrowthEvent } from "@repo/database";
import { persistGenerationJourneyConfirmation } from "@repo/utils/lib/generation-journey-server";
import { z } from "zod";

import { dispatchCommittedTask } from "../../../lib/dispatch-committed-task";
import { guestMediaProcedure } from "../guest-procedure";
import { getExpiredDraftClaimCookie, getExpiredGuestBootstrapCookie } from "../lib/draft-security";
import { toMediaOrpcError } from "../lib/errors";
import { submitGuestGenerationForGuest } from "../lib/guest-admission";
import { TextModerationError } from "../lib/public-moderation-reason";
import { publicToolPrompt } from "../lib/public-tool-prompt";

const guestJobSnapshotSchema = z
	.object({
		jobId: z.string().min(1),
		stage: z.enum(["WAITING", "EDITING", "FINISHING", "READY", "REJECTED", "FAILED", "EXPIRED"]),
		projectedDispatchAt: z.string().datetime(),
		estimateExpiresAt: z.string().datetime(),
		resultExpiresAt: z.string().datetime(),
		resultAssetId: z.string().min(1).nullable(),
		watermarked: z.boolean(),
		trialConsumed: z.boolean(),
		linkReady: z.boolean(),
		toolPrompt: z.string().max(256).optional(),
	})
	.strict();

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
				claimDraft: z
					.object({ outputFormat: imageOutputFormatSchema.optional() })
					.strict()
					.optional(),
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
	.output(guestJobSnapshotSchema)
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
			"default",
		).catch((error: unknown) => {
			if (error instanceof TextModerationError) throw toMediaOrpcError(error);
			if (error instanceof Error && error.message === "GUEST_TRIAL_UNAVAILABLE") {
				throw new ORPCError("CONFLICT", {
					message: "GUEST_TRIAL_UNAVAILABLE",
					data: { code: "GUEST_TRIAL_UNAVAILABLE" },
				});
			}
			throw error;
		});
		context.responseHeaders?.set("Cache-Control", "no-store");
		if (input.claimDraft) {
			context.responseHeaders?.append(
				"Set-Cookie",
				getExpiredDraftClaimCookie(process.env.NODE_ENV === "production"),
			);
			context.responseHeaders?.append(
				"Set-Cookie",
				getExpiredGuestBootstrapCookie(process.env.NODE_ENV === "production"),
			);
		}
		await dispatchCommittedTask(
			"media-admit-guest-generation",
			{ jobId: snapshot.jobId, trialId: snapshot.trialId },
			`guest-admission:${snapshot.trialId}`,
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
		if (context.defer) {
			try {
				context.defer(confirmation);
			} catch {
				await confirmation.catch(() => false);
			}
		} else await confirmation;
		const toolPrompt = publicToolPrompt(snapshot.inputPrompt ?? input.prompt);
		return {
			jobId: snapshot.jobId,
			stage: snapshot.stage,
			projectedDispatchAt: snapshot.projectedDispatchAt.toISOString(),
			estimateExpiresAt: snapshot.estimateExpiresAt.toISOString(),
			resultExpiresAt: snapshot.resultExpiresAt.toISOString(),
			resultAssetId: snapshot.resultAssetId,
			watermarked: snapshot.watermarked,
			trialConsumed: snapshot.trialConsumed,
			linkReady: snapshot.linkReady,
			...(toolPrompt ? { toolPrompt } : {}),
		};
	});
