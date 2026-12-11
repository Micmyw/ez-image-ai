import { ORPCError } from "@orpc/server";
import {
	PUBLIC_MODERATION_REASONS,
	imageAspectRatioSchema,
	imageBackgroundSchema,
	imageOutputFormatSchema,
} from "@repo/config";
import { GUEST_TRIAL_PRODUCT_KEYS, GUEST_TRIAL_SKU_KEYS } from "@repo/config/guest-trial";
import { getGuestJobSnapshot, getRegisteredGuestJobSnapshot } from "@repo/database";
import { db } from "@repo/database/client";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";
import { guestMediaProcedure } from "../guest-procedure";
import { currentMediaAssetVerificationBoundary } from "../lib/asset-authorization";
import { getAuthorizedImageResult } from "../lib/image-result";
import { publicImageModerationReason } from "../lib/public-moderation-reason";
import { publicToolPrompt } from "../lib/public-tool-prompt";

const guestJobInputSchema = z.object({ jobId: z.string().min(1).max(256) }).strict();
const guestJobOutputSchema = z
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
		versionSelection: z
			.object({
				productKey: z.enum(GUEST_TRIAL_PRODUCT_KEYS),
				skuKey: z.enum(GUEST_TRIAL_SKU_KEYS),
				aspectRatio: imageAspectRatioSchema,
				outputFormat: imageOutputFormatSchema.optional(),
				background: imageBackgroundSchema.optional(),
			})
			.optional(),
		safety: z
			.object({
				outcome: z.enum(["blocked", "unavailable"]),
				reason: z.enum(PUBLIC_MODERATION_REASONS).nullable(),
			})
			.optional(),
	})
	.strict();

export const getGuestJob = guestMediaProcedure
	.route({
		method: "GET",
		path: "/media/guest-generations/{jobId}",
		tags: ["Media"],
		summary: "Poll one guest Standard edit",
		description: "Returns a generic public snapshot only for the current anonymous owner.",
	})
	.input(guestJobInputSchema)
	.output(guestJobOutputSchema)
	.handler(async ({ context, input }) => {
		const now = new Date();
		const [snapshot, receipt] = await Promise.all([
			getGuestJobSnapshot(
				{
					ownerId: context.user.id,
					jobId: input.jobId,
					now,
					verification: currentMediaAssetVerificationBoundary(now),
				},
				db,
			),
			getAuthorizedImageResult(input.jobId, context.user.id),
		]);
		if (!snapshot) throw new ORPCError("NOT_FOUND");
		context.responseHeaders?.set("Cache-Control", "no-store");
		return receipt?.context.guest && snapshot.resultExpiresAt > now
			? {
					...serializeGuestJob(snapshot),
					stage: "READY" as const,
					resultAssetId: receipt.assetId,
					watermarked: true,
				}
			: serializeGuestJob(snapshot);
	});

export const getGrantedGuestJob = protectedProcedure
	.route({
		method: "GET",
		path: "/media/guest-result-grants/{jobId}",
		tags: ["Media"],
		summary: "Poll one expiry-bounded linked guest result",
		description: "Allows only the exact guest job granted to the current registered user.",
	})
	.input(guestJobInputSchema)
	.output(guestJobOutputSchema)
	.handler(async ({ context, input }) => {
		const now = new Date();
		const [snapshot, receipt] = await Promise.all([
			getRegisteredGuestJobSnapshot(
				{
					registeredUserId: context.user.id,
					jobId: input.jobId,
					now,
					verification: currentMediaAssetVerificationBoundary(now),
				},
				db,
			),
			getAuthorizedImageResult(input.jobId, context.user.id),
		]);
		if (!snapshot) throw new ORPCError("NOT_FOUND");
		context.responseHeaders?.set("Cache-Control", "no-store");
		return receipt?.context.guest && snapshot.resultExpiresAt > now
			? {
					...serializeGuestJob(snapshot),
					stage: "READY" as const,
					resultAssetId: receipt.assetId,
					watermarked: true,
				}
			: serializeGuestJob(snapshot);
	});

function serializeGuestJob(snapshot: Awaited<ReturnType<typeof getGuestJobSnapshot>>) {
	if (!snapshot) throw new ORPCError("NOT_FOUND");
	const outputSafety = snapshot.outputSafety;
	const classifiedReason = publicImageModerationReason(outputSafety);
	const reason =
		classifiedReason === "sexualContent" ||
		(classifiedReason === "restrictedContent" &&
			outputSafety?.reasonCode === "SEEAPI_CONTENT_NOT_ALLOWED")
			? outputSafety?.sexualContentConfirmed
				? ("sexualContent" as const)
				: ("restrictedContent" as const)
			: classifiedReason;
	const toolPrompt = publicToolPrompt(snapshot.inputPrompt);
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
		...(snapshot.versionSelection ? { versionSelection: snapshot.versionSelection } : {}),
		...(snapshot.stage === "FAILED" && snapshot.outputSafety
			? { safety: { outcome: reason ? ("blocked" as const) : ("unavailable" as const), reason } }
			: {}),
	};
}
