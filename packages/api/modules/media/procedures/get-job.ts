import { createHash } from "node:crypto";

import { ORPCError } from "@orpc/server";
import { providerSupportsCancellation } from "@repo/ai/media/providers/cancellation";
import {
	MOTION_LAYERS,
	PROVIDER_POLICY_REJECTED_BILLING_PENDING,
	generationFailureCategory,
	isKiePolicyRejectionCode,
	isTechnicalGenerationFailureCode,
} from "@repo/config";
import { getSnapshotReader } from "@repo/database/client";
import { hasCurrentApprovedMediaAssetEvidence } from "@repo/database/media-assets";
import { generationQueueWait } from "@repo/database/media-dispatch-eligibility";
import {
	getOwnedGenerationJobStatus,
	getOwnedJobInputSexualContentConfirmation,
	hasOwnedHeldKiePolicyRejection,
} from "@repo/database/media-job-status";
import { mediaJobEventsAvailable } from "@repo/jobs/realtime/context";
import { imageResultEventId } from "@repo/jobs/realtime/image-result";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";
import { currentMediaAssetVerificationBoundary } from "../lib/asset-authorization";
import { signAuthorizedAssetReadUrl } from "../lib/asset-read-url";
import { createFlowTiming } from "../lib/flow-timing";
import { earlyImagePreview } from "../lib/image-result";
import {
	completeMotionLayers,
	isMotionLayerJob,
	isReferencePair,
	publicImageGenerationInput,
} from "../lib/public-generation-input";
import { publicImageModerationReason } from "../lib/public-moderation-reason";
import { jobIdInputSchema, jsonBigInt } from "../types";

export const getJob = protectedProcedure
	.route({ method: "GET", path: "/media/jobs/{jobId}", tags: ["Media"] })
	.input(
		jobIdInputSchema
			.extend({
				knownInput: z.literal(true).optional(),
				previews: z
					.union([
						z.literal(false),
						z
							.array(
								z.strictObject({
									version: z.string().regex(/^(?:mju_)?[a-f0-9]{64}$/),
									expiresAt: z.int().positive(),
								}),
							)
							.min(1)
							.max(MOTION_LAYERS.count),
					])
					.optional(),
			})
			.strict(),
	)
	.handler(async ({ context: { user, requestId, responseHeaders, mediaTiming }, input }) => {
		const reader = getSnapshotReader();
		const timing = mediaTiming ?? createFlowTiming({ requestId });
		timing.bind({ jobId: input.jobId });
		responseHeaders?.set("Cache-Control", "private, no-store");
		const observedAt = Date.now();
		const job = await timing.measure("status.query", () =>
			getOwnedGenerationJobStatus(input.jobId, user.id, reader, input.knownInput),
		);
		if (!job) throw new ORPCError("NOT_FOUND");
		const { attempt } = job;
		timing.bind({ attemptId: attempt?.id });
		const authorizationStarted = performance.now();
		const boundary = currentMediaAssetVerificationBoundary();
		type Asset = (typeof job.assets)[number]["asset"];
		const snapshot = job.inputSnapshot;
		const hasPair =
			snapshot !== null && typeof snapshot === "object" && "referenceAssetId" in snapshot;
		const pair =
			hasPair && isReferencePair(job.productKey, snapshot)
				? [snapshot.sourceAssetId, snapshot.referenceAssetId]
				: null;
		const inputAssets: { id: string; kind: string; mimeType: string; visibleUntil: number }[] = [];
		const outputAssets: Asset[] = [];
		let reference: Asset | undefined;
		let pending: Asset | undefined;
		let rejectedOutputReason: ReturnType<typeof publicImageModerationReason> = null;
		let outputCount = 0;
		let safetyUnavailable = false;
		let inputCount = 0;
		let pairExpired = false;
		for (const { asset, role, position } of job.assets) {
			// All bindings count towards layer completeness, including inaccessible ones.
			if (role === "OUTPUT") outputCount++;
			if (role === "INPUT") {
				inputCount++;
				if (hasPair && (position !== inputCount - 1 || pair?.[position] !== asset.id)) continue;
			}
			if (
				asset.ownerType !== "USER" ||
				asset.ownerId !== user.id ||
				asset.verificationEngine !== "legacy"
			)
				continue;
			if (role === "INPUT") {
				if (!reference || (hasPair && publicImageModerationReason(asset.moderationResults[0])))
					reference = asset;
				if (hasPair && asset.deleteAfter && asset.deleteAfter <= boundary.now) pairExpired = true;
			}
			if (role === "OUTPUT" && asset.kind === "OUTPUT" && asset.status === "VERIFYING")
				pending = asset;
			if (role === "OUTPUT")
				rejectedOutputReason ??= publicImageModerationReason(asset.moderationResults[0]);
			if (asset.status === "VERIFICATION_FAILED" || asset.status === "QUARANTINED")
				safetyUnavailable = true;
			if (
				asset.status !== "READY" ||
				asset.deletedAt !== null ||
				(asset.deleteAfter && asset.deleteAfter <= boundary.now) ||
				!hasCurrentApprovedMediaAssetEvidence(asset, boundary)
			)
				continue;
			if (role === "INPUT") {
				// Only an approved binding may enable the original side of the comparison.
				inputAssets.push({
					id: asset.id,
					kind: asset.kind,
					mimeType: asset.mimeType,
					visibleUntil: visibilityDeadline(asset),
				});
			} else if (role === "OUTPUT" && asset.kind === "OUTPUT" && !job.promptRejected) {
				outputAssets.push(asset);
			}
		}
		// Never show the second photo as the original when the first is no longer readable.
		if (hasPair && (inputCount !== 2 || inputAssets.length !== 2)) inputAssets.length = 0;
		const referenceExpired =
			pairExpired || Boolean(reference?.deleteAfter && reference.deleteAfter <= boundary.now);
		const inputReferenceState = !reference
			? hasPair
				? ("UNAVAILABLE" as const)
				: null
			: referenceExpired
				? ("EXPIRED" as const)
				: reference.status === "VERIFYING"
					? ("VERIFYING" as const)
					: inputAssets.some((asset) => asset.id === reference.id)
						? ("READY" as const)
						: ("UNAVAILABLE" as const);
		const moderationBilling =
			job.failureCode === "OUTPUT_CONTENT_BLOCKED_WAIVED"
				? ("WAIVED" as const)
				: job.failureCode === "OUTPUT_CONTENT_BLOCKED_CHARGED" ||
					  job.failureCode === "PROVIDER_POLICY_REJECTED_CHARGED"
					? ("CHARGED" as const)
					: null;
		const rejectedInputReason = publicImageModerationReason(reference?.moderationResults[0]);
		const confirmedInputSexualContent =
			job.status === "FAILED" &&
			rejectedInputReason !== null &&
			reference?.moderationResults[0]?.reasonCode === "SEEAPI_CONTENT_NOT_ALLOWED" &&
			(await getOwnedJobInputSexualContentConfirmation(job.id, user.id, reference.id, reader).catch(
				() => false,
			));
		const providerRejection =
			!outputCount &&
			((["FAILED", "FINALIZING"].includes(job.status) &&
				isKiePolicyRejectionCode(job.failureCode)) ||
				(job.status === "NEEDS_RECONCILIATION" &&
					job.failureCode === "RECONCILIATION_TERMINAL_UNVERIFIED" &&
					(await hasOwnedHeldKiePolicyRejection(job.id, user.id, reader))));
		const rejectionPendingBilling = providerRejection && job.status !== "FAILED";
		const moderationRejected =
			providerRejection ||
			Boolean(moderationBilling) ||
			Boolean(rejectedOutputReason) ||
			Boolean(rejectedInputReason);
		const canCancel =
			(["RESERVED", "DISPATCH_QUEUED"].includes(job.status) ||
				(["PROVIDER_PENDING", "PROVIDER_RUNNING"].includes(job.status) &&
					Boolean(attempt?.providerTaskId) &&
					providerSupportsCancellation(attempt?.provider))) &&
			!attempt?.unresolved;
		// Compact reads retain the kind, SKU and, when present, both ordered input IDs.
		const publicInput =
			!input.knownInput || job.status === "FAILED"
				? publicImageGenerationInput(job.productKey, job.inputSnapshot)
				: null;
		const layered = isMotionLayerJob(job.inputSnapshot);
		if (layered && !completeMotionLayers(job.status, outputAssets.length, outputCount))
			outputAssets.length = 0;
		const creditsCharged = job.reservation?.settledAmount ?? job.archivedCreditsCharged ?? 0n;
		const creditsReleased = job.reservation?.releasedAmount ?? job.archivedCreditsReleased ?? 0n;
		const fundingSource =
			job.fundingSource === "IMAGE_PASS" ? ("IMAGE_PASS" as const) : ("CREDITS" as const);
		const canRetry =
			job.status === "FAILED" &&
			!moderationRejected &&
			!attempt?.unresolved &&
			job.reservation?.status !== "ACTIVE" &&
			(fundingSource === "CREDITS" || job.imagePassReservation?.status === "RELEASED") &&
			creditsCharged + creditsReleased >= job.creditsReserved &&
			Boolean(
				publicInput && (publicInput.kind === "text-to-image" || inputReferenceState === "READY"),
			);
		timing.mark("status.authorization", performance.now() - authorizationStarted);
		// A hint can only suppress signing *after* a fresh authorization. Both
		// version formats bind the asset ID. No credential ever comes from the client.
		const needsPreview = (version: string, visibleUntil: number) =>
			input.previews !== false &&
			!input.previews?.some(
				(p) =>
					p.version === version && p.expiresAt > Date.now() + 30_000 && p.expiresAt <= visibleUntil,
			);
		const delivered =
			attempt?.directReview &&
			!layered &&
			!providerRejection &&
			(outputCount === 0 || (outputCount === 1 && pending))
				? await earlyImagePreview(
						job.id,
						{
							ownerId: user.id,
							status: job.status,
							attemptId: attempt.id,
							providerTaskId: attempt.providerTaskId,
							uncertainSubmission: attempt.uncertainSubmission,
							attemptStatus: attempt.status,
							assetStatus: pending?.status,
							verificationProviderTaskId: pending?.verificationProviderTaskId,
							latestReviewStatus: pending?.moderationResults[0]?.status,
							latestReviewTaskId: pending?.moderationResults[0]?.providerTaskId,
							verificationValidUntil: pending?.verificationValidUntil,
							deletedAt: pending?.deletedAt,
							deleteAfter: pending?.deleteAfter,
							verificationGeneration: pending?.verificationGeneration,
							promptRejected: job.promptRejected,
						},
						needsPreview,
						pending?.id,
					)
				: undefined;
		const outputs = !outputAssets.length
			? []
			: await Promise.all(
					outputAssets.map(async (asset) => {
						// The first imported decision is the same immutable review that woke
						// the editor. Keep the decoded image mounted across archival and renewal.
						const contentVersion =
							attempt?.directReview &&
							asset.verificationGeneration === 1 &&
							asset.verificationProviderTaskId
								? imageResultEventId(asset.id, asset.verificationProviderTaskId)
								: createHash("sha256")
										.update(
											JSON.stringify([
												asset.id,
												asset.objectKey,
												asset.checksum,
												asset.verificationGeneration,
												asset.verificationProviderTaskId,
											]),
										)
										.digest("hex");
						const deadline = visibilityDeadline(asset);
						const preview = needsPreview(contentVersion, deadline)
							? await timing.measure("status.sign", () => signAuthorizedAssetReadUrl(asset), {
									assetId: asset.id,
								})
							: null;
						if (preview) timing.mark("status.preview", 0, { assetId: asset.id });
						return {
							...assetDto(asset),
							contentVersion,
							visibleUntil: new Date(deadline).toISOString(),
							preview,
						};
					}),
				);
		if (delivered) outputs.push(delivered);
		return {
			requestId,
			eventsEnabled: mediaJobEventsAvailable(),
			observedAt,
			id: job.id,
			...(["RESERVED", "DISPATCH_QUEUED"].includes(job.status) && job.dispatchEligibleAt
				? { queueWait: generationQueueWait(job.dispatchEligibleAt) }
				: {}),
			status: rejectionPendingBilling
				? ("FAILED" as const)
				: outputs.length > 0 && ["PROVIDER_PENDING", "PROVIDER_RUNNING"].includes(job.status)
					? ("FINALIZING" as const)
					: job.status,
			version: job.version,
			creditsReserved: jsonBigInt(job.creditsReserved),
			fundingSource,
			imagePassUnits: fundingSource === "IMAGE_PASS" ? 1 : 0,
			creditsCharged: jsonBigInt(creditsCharged),
			creditsReleased: jsonBigInt(creditsReleased),
			productKey: job.productKey,
			...(!input.knownInput && {
				input: publicInput,
				skuKey: publicInput?.skuKey ?? null,
				aspectRatio: publicInput?.aspectRatio ?? null,
			}),
			progress: attempt?.progress ?? null,
			failureCode: rejectionPendingBilling
				? PROVIDER_POLICY_REJECTED_BILLING_PENDING
				: job.failureCode,
			moderationBilling: rejectionPendingBilling ? null : moderationBilling,
			inputReferenceState,
			moderationStage:
				rejectedInputReason ||
				(reference && ["QUARANTINED", "VERIFICATION_FAILED"].includes(reference.status))
					? ("input" as const)
					: ("output" as const),
			moderationReason: confirmedInputSexualContent
				? ("sexualContent" as const)
				: moderationRejected
					? (rejectedInputReason ?? rejectedOutputReason ?? "restrictedContent")
					: null,
			failureReason: moderationRejected
				? ("CONTENT_NOT_ALLOWED" as const)
				: safetyUnavailable
					? ("SAFETY_CHECK_UNAVAILABLE" as const)
					: job.status === "FAILED"
						? isTechnicalGenerationFailureCode(job.failureCode)
							? job.failureCode
							: ("GENERATION_FAILED" as const)
						: null,
			// Additive: input | provider | timeout | transfer | unknown for FAILED jobs.
			failureCategory:
				job.status === "FAILED" && !moderationRejected && !safetyUnavailable
					? generationFailureCategory(job.failureCode)
					: null,
			canCancel,
			canRetry,
			createdAt: job.createdAt.toISOString(),
			updatedAt: job.updatedAt.toISOString(),
			inputAssets,
			assets: outputs,
		};
	});

function visibilityDeadline(asset: {
	verificationValidUntil: Date | null;
	deleteAfter: Date | null;
}) {
	return Math.min(
		asset.verificationValidUntil!.getTime(),
		asset.deleteAfter?.getTime() ?? Infinity,
	);
}

function assetDto(asset: {
	id: string;
	kind: string;
	mimeType: string;
	byteSize: bigint;
	width: number | null;
	height: number | null;
	durationMillis: bigint | null;
	createdAt: Date;
}) {
	return {
		id: asset.id,
		kind: asset.kind,
		mimeType: asset.mimeType,
		byteSize: jsonBigInt(asset.byteSize),
		width: asset.width,
		height: asset.height,
		durationMillis: asset.durationMillis ? jsonBigInt(asset.durationMillis) : null,
		createdAt: asset.createdAt.toISOString(),
	};
}
