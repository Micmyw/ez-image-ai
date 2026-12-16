import {
	PUBLIC_MODERATION_REASONS,
	imageAspectRatioSchema,
	imageBackgroundSchema,
	imageOutputFormatSchema,
} from "@repo/config";
import { GUEST_TRIAL_PRODUCT_KEYS, GUEST_TRIAL_SKU_KEYS } from "@repo/config/guest-trial";
import type { GuestJobSnapshot } from "@repo/database";
import { mediaJobEventsAvailable } from "@repo/jobs/realtime/context";
import { z } from "zod";

import { signAuthorizedAssetReadUrl } from "./asset-read-url";
import { publicImageModerationReason } from "./public-moderation-reason";
import { publicToolPrompt } from "./public-tool-prompt";

export const guestJobOutputSchema = z
	.object({
		jobId: z.string().min(1),
		eventsEnabled: z.literal(true).optional(),
		stage: z.enum(["WAITING", "EDITING", "FINISHING", "READY", "REJECTED", "FAILED", "EXPIRED"]),
		projectedDispatchAt: z.string().datetime(),
		estimateExpiresAt: z.string().datetime(),
		resultExpiresAt: z.string().datetime(),
		resultAssetId: z.string().min(1).nullable(),
		watermarked: z.boolean(),
		previewUrl: z.string().url().nullable().optional(),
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
				providerRejection: z.literal(true).optional(),
			})
			.optional(),
	})
	.strict();

// Never spread a database record here. Both Submit replay and status reads
// return only a short-lived signed preview of this owner's watermarked result.
export async function guestJobResponse(
	snapshot: GuestJobSnapshot,
	options: { earlyPreview?: { assetId: string; url: string }; submittedPrompt?: string } = {},
) {
	const stored = snapshot.stage === "READY" ? snapshot.approvedResult : null;
	const resultAssetId = options.earlyPreview?.assetId ?? stored?.id ?? null;
	const previewUrl =
		options.earlyPreview?.url ??
		(stored
			? await signAuthorizedAssetReadUrl(stored)
					.then(({ url }) => url)
					.catch(() => null)
			: null);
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
	const toolPrompt = publicToolPrompt(snapshot.inputPrompt ?? options.submittedPrompt);
	return {
		jobId: snapshot.jobId,
		...(!resultAssetId &&
		["WAITING", "EDITING", "FINISHING"].includes(snapshot.stage) &&
		mediaJobEventsAvailable()
			? { eventsEnabled: true as const }
			: {}),
		stage: options.earlyPreview ? ("READY" as const) : snapshot.stage,
		projectedDispatchAt: snapshot.projectedDispatchAt.toISOString(),
		estimateExpiresAt: snapshot.estimateExpiresAt.toISOString(),
		resultExpiresAt: snapshot.resultExpiresAt.toISOString(),
		resultAssetId,
		watermarked: Boolean(resultAssetId),
		...(resultAssetId ? { previewUrl } : {}),
		trialConsumed: snapshot.trialConsumed,
		linkReady: snapshot.linkReady,
		...(toolPrompt ? { toolPrompt } : {}),
		...(snapshot.versionSelection ? { versionSelection: snapshot.versionSelection } : {}),
		...(snapshot.stage === "REJECTED" && snapshot.providerPolicyRejected
			? {
					safety: {
						outcome: "blocked" as const,
						reason: "restrictedContent" as const,
						providerRejection: true as const,
					},
				}
			: snapshot.stage === "FAILED" && snapshot.outputSafety
				? { safety: { outcome: reason ? ("blocked" as const) : ("unavailable" as const), reason } }
				: {}),
	};
}
