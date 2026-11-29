import { getImageProductSelectionContract } from "@repo/config";
import {
	readApprovedRumpelstiltskinMotionReference,
	readRumpelstiltskinCostApproval,
} from "@repo/config/rumpelstiltskin-reference.server";
import {
	videoEffectName,
	RUMPELSTILTSKIN_SOLO_EFFECT_ID,
	type VideoEffectId,
	VIDEO_EFFECT_MAX_INPUT_BYTES,
	type VideoEffectRequest,
	type VideoEffectCreateInput,
} from "@repo/config/video-effects";
import { canAccessVideoEffect } from "@repo/config/video-effects-access.server";
import {
	resolveVideoEffectTemplate,
	resolveVideoEffectPrice,
	assertApprovedVideoEffectRetailPrice,
	parseVideoEffectTemplateSnapshot,
	isVideoEffectRetailPricingApproved,
	readVideoEffectPricingDisplay,
} from "@repo/config/video-effects.server";
import { readVideoOutputReport } from "@repo/config/video-output-report";
import type { VideoRetailPricingContext } from "@repo/config/video-pricing.server";
import { applyVideoSharedFunding } from "@repo/config/video-shared-funding";
import type { VideoV1Bindings } from "@repo/config/video-v1";
import { db } from "@repo/database/client";
import { generationQueueWait } from "@repo/database/media-dispatch-eligibility";
import { resolveVideoRetailEligibility } from "@repo/database/video-retail-eligibility";
import {
	createVideoTemplateQuoteRecord,
	createVideoTemplateJobRecord,
	findExistingVideoTemplateAdmission,
	getVideoTemplateJobRecord,
	listVideoTemplateJobRecords,
	type VideoTemplateHistoryFamily,
} from "@repo/database/video-template";
import type { VideoAdmissionLimits, VideoPrice } from "@repo/database/video-v1";
import {
	authorizeVideoPlayback,
	authorizeVideoPlaybackSnapshot,
	type VideoPlaybackSnapshot,
} from "@repo/database/video-v1-fulfillment";

import { ensureVideoWorkflowStarted, requireVideoModelReadiness } from "./admission";
import type { VideoOwnerContext, VideoWorkflowBinding } from "./contracts";
import {
	requireVideoTemplateRuntimeEnabled,
	requireVideoTemplateSceneEnvironment,
	VIDEO_TEMPLATE_SCENE_PRODUCT_KEY,
} from "./template-runtime-gates";
import { getVideoWorkflowBinding } from "./workflow-binding";
export { requireVideoTemplateRuntimeEnabled } from "./template-runtime-gates";

export const VIDEO_EFFECT_CAPABILITY_REQUEST: VideoEffectRequest = {
	effectId: "hotel-lobby-duo",
	presetKey: "standard",
	inputs: { leftAssetId: "capability-left", rightAssetId: "capability-right" },
};

/** Client-safe readiness diagnostics. Private manifests and approval data stay here. */
export function readVideoEffectTestReadiness(
	effectId: VideoEffectId,
	environment: Record<string, string | undefined>,
): string[] {
	if (effectId !== RUMPELSTILTSKIN_SOLO_EFFECT_ID) return [];
	const reasons: string[] = [];
	let reference;
	try {
		reference = readApprovedRumpelstiltskinMotionReference(environment);
	} catch {
		reasons.push(
			environment.RUMPELSTILTSKIN_APPROVED_MOTION_REFERENCE
				? "MOTION_REFERENCE_INVALID"
				: "MOTION_REFERENCE_REQUIRED",
		);
	}
	// The dated public budget is bound to the actual reference duration at quotation.
	// Missing material alone does not imply missing public pricing approval.
	if (reference || environment.RUMPELSTILTSKIN_COST_APPROVAL) {
		try {
			readRumpelstiltskinCostApproval(environment, reference);
		} catch {
			reasons.push(
				environment.RUMPELSTILTSKIN_COST_APPROVAL
					? "COST_APPROVAL_INVALID"
					: "COST_APPROVAL_REQUIRED",
			);
		}
	}
	return reasons;
}

/** Read-only retail display, independent of generation readiness; never authorizes a job. */
export function resolveVideoEffectDisplayPrice(
	request: VideoEffectRequest,
	environment: Record<string, string | undefined>,
	pricingContext: VideoRetailPricingContext = {},
) {
	const price = resolveVideoEffectPrice(request, environment, pricingContext);
	assertApprovedVideoEffectRetailPrice(request, environment, price, pricingContext);
	const pricing = readVideoEffectPricingDisplay(price.pricingDetails);
	return { credits: price.credits.toString(), ...(pricing ? { pricing } : {}) };
}

export function requireVideoTemplateAdmission(
	context: VideoOwnerContext,
	environment: Record<string, string | undefined>,
	bindings: VideoV1Bindings,
	request: VideoEffectRequest,
	pricingContext: VideoRetailPricingContext = {},
) {
	if (
		!canAccessVideoEffect(environment, { id: context.userId, role: context.role }, request.effectId)
	)
		throw new Error("VIDEO_ACCESS_DENIED");
	const template = resolveVideoEffectTemplate(request, environment);
	requireVideoTemplateSceneEnvironment(template, environment);
	// Effect prices include every paid stage and never inherit ordinary-video retail markups.
	const effectPrice = resolveVideoEffectPrice(request, environment, pricingContext);
	assertApprovedVideoEffectRetailPrice(request, environment, effectPrice, pricingContext);
	const admitted = requireVideoModelReadiness(environment, bindings, template.video, {
		priceOverride: effectPrice,
	});
	// Templates use the same valid account credits as images and ordinary video.
	// Cost approval retains the debit; it does not certify the receipt value of the reserved lots.
	const price = applyVideoSharedFunding(effectPrice) satisfies VideoPrice;
	return {
		...admitted,
		template,
		price,
		maximumInputBytes: Math.min(
			VIDEO_EFFECT_MAX_INPUT_BYTES,
			admitted.config.maxInputBytes,
			getImageProductSelectionContract(VIDEO_TEMPLATE_SCENE_PRODUCT_KEY)?.maximumInputBytes ??
				VIDEO_EFFECT_MAX_INPUT_BYTES,
		),
	};
}

export async function createVideoTemplateQuote(
	context: VideoOwnerContext,
	request: VideoEffectRequest,
	options: {
		bindings: VideoV1Bindings;
		maximumInputBytes: number;
		environment?: Record<string, string | undefined>;
	},
) {
	const environment = options.environment ?? process.env;
	const pricingContext = await resolveVideoEffectPricingContext(
		context.userId,
		request.effectId,
		environment,
	);
	const admitted = requireVideoTemplateAdmission(
		context,
		environment,
		options.bindings,
		request,
		pricingContext,
	);
	await requireVideoTemplateRuntimeEnabled(admitted.template, options.environment ?? process.env);
	const result = await createVideoTemplateQuoteRecord(
		{
			ownerId: context.userId,
			request,
			template: admitted.template,
			price: admitted.price,
			visualSafetyProfile: admitted.visualSafetyProfile,
			textSafetyProfile: admitted.textSafetyProfile,
			audioSafetyPolicy: admitted.audioSafetyPolicy,
			maximumInputBytes: Math.min(admitted.maximumInputBytes, options.maximumInputBytes),
		},
		db,
	);
	const pricing = readVideoEffectPricingDisplay(admitted.price.pricingDetails);
	return {
		quoteId: result.quoteId,
		credits: result.credits,
		expiresAt: result.expiresAt,
		...(pricing ? { pricing } : {}),
	};
}

/** Shared read model for access and quotation; admission rechecks the proof under the account lock. */
export async function resolveVideoEffectPricingContext(
	ownerId: string,
	effectId: VideoEffectId,
	environment: Record<string, string | undefined>,
): Promise<VideoRetailPricingContext> {
	if (
		effectId === RUMPELSTILTSKIN_SOLO_EFFECT_ID ||
		!isVideoEffectRetailPricingApproved(environment)
	)
		return {};
	const eligibility = await resolveVideoRetailEligibility(ownerId, db);
	return { audience: eligibility.audience, eligibility };
}

export async function createVideoTemplateJob(
	context: VideoOwnerContext,
	input: VideoEffectCreateInput,
	options: {
		bindings: VideoV1Bindings;
		limits: Pick<VideoAdmissionLimits, "maximumStorageBytes" | "maximumInputBytes">;
		environment?: Record<string, string | undefined>;
		binding?: VideoWorkflowBinding;
		requestReceivedAt?: Date;
	},
) {
	// Accepted orders survive a changed price, closed template or expired quote.
	const replay = await findExistingVideoTemplateAdmission(
		{ ownerId: context.userId, ...input },
		db,
	);
	const binding = options.binding ?? getVideoWorkflowBinding();
	if (replay) {
		await ensureVideoWorkflowStarted(replay.id, binding);
		return getVideoTemplatePublicState(context, replay.id);
	}
	const environment = options.environment ?? process.env;
	const pricingContext = await resolveVideoEffectPricingContext(
		context.userId,
		input.request.effectId,
		environment,
	);
	const admitted = requireVideoTemplateAdmission(
		context,
		environment,
		options.bindings,
		input.request,
		pricingContext,
	);
	await requireVideoTemplateRuntimeEnabled(admitted.template, options.environment ?? process.env);
	const result = await createVideoTemplateJobRecord(
		{
			ownerId: context.userId,
			...input,
			template: admitted.template,
			price: admitted.price,
			visualSafetyProfile: admitted.visualSafetyProfile,
			textSafetyProfile: admitted.textSafetyProfile,
			audioSafetyPolicy: admitted.audioSafetyPolicy,
			paidFundingPolicy: admitted.price.paidFundingPolicy,
			requestReceivedAt: options.requestReceivedAt,
			limits: {
				...options.limits,
				maximumInputBytes: Math.min(admitted.maximumInputBytes, options.limits.maximumInputBytes),
			},
		},
		db,
	);
	await ensureVideoWorkflowStarted(result.jobId, binding);
	return getVideoTemplatePublicState(context, result.jobId);
}

export type VideoTemplatePublicStage =
	| "PREPARING_PHOTOS"
	| "CREATING_SCENE"
	| "GENERATING_VIDEO"
	| "CHECKING_VIDEO"
	| "READY"
	| "NEEDS_REVIEW"
	| "FAILED";
export function videoTemplatePublicStage(
	stage: string,
	sceneState: string,
	uncertain: boolean,
	referenceTemplate = false,
): VideoTemplatePublicStage {
	if (stage === "READY") return "READY";
	if (["REJECTED", "FAILED"].includes(stage)) return "FAILED";
	if (uncertain || ["SUBMISSION_UNCERTAIN", "NEEDS_REVIEW"].includes(stage)) return "NEEDS_REVIEW";
	if (["QUEUED", "INPUT_REVIEW"].includes(stage)) {
		if (referenceTemplate) return "PREPARING_PHOTOS";
		return sceneState === "PENDING" || sceneState === "INPUT_REVIEW"
			? "PREPARING_PHOTOS"
			: "CREATING_SCENE";
	}
	if (["OUTPUT_REVIEW", "FINALIZING", "STORING"].includes(stage)) return "CHECKING_VIDEO";
	return "GENERATING_VIDEO";
}

export async function getVideoTemplatePublicState(
	context: Pick<VideoOwnerContext, "userId">,
	jobId: string,
) {
	const job = await getVideoTemplateJobRecord(context.userId, jobId, db);
	return toVideoTemplatePublicState(context.userId, job);
}
async function toVideoTemplatePublicState(
	ownerId: string,
	job: Omit<Awaited<ReturnType<typeof listVideoTemplateJobRecords>>["rows"][number], "assets">,
	playbackSnapshot?: VideoPlaybackSnapshot,
) {
	if (!job?.videoTemplateExecution || !job.videoExecution || !job.reservation)
		throw new Error("NOT_FOUND");
	const template = parseVideoEffectTemplateSnapshot(job.videoTemplateExecution.templateSnapshot);
	const stage = videoTemplatePublicStage(
		job.videoExecution.stage,
		job.videoTemplateExecution.sceneState,
		job.videoTemplateExecution.sceneSubmissionUncertain,
		template.schemaVersion === 2 && template.executionKind === "seedance-reference",
	);
	return {
		jobId: job.id,
		output: readVideoOutputReport(job.videoExecution.stageData),
		...(job.status === "RESERVED" && job.dispatchEligibleAt
			? { queueWait: generationQueueWait(job.dispatchEligibleAt) }
			: {}),
		effectId: template.effectId,
		name: videoEffectName(template.effectId),
		presetKey: template.presetKey,
		templateVersion: template.templateVersion,
		stage,
		creditState:
			job.reservation.status === "ACTIVE" ? ("RESERVED" as const) : job.reservation.status,
		credits: job.creditsReserved.toString(),
		duration: template.output.durationSeconds,
		canPlay:
			stage === "READY" &&
			job.status === "SUCCEEDED" &&
			job.reservation.status === "SETTLED" &&
			Boolean(
				playbackSnapshot
					? authorizeVideoPlaybackSnapshot(ownerId, playbackSnapshot)
					: await authorizeVideoPlayback(ownerId, job.id),
			),
		failureCode:
			stage === "NEEDS_REVIEW"
				? "REVIEW_REQUIRED"
				: stage === "FAILED"
					? "GENERATION_FAILED"
					: null,
		updatedAt: new Date(
			Math.max(job.updatedAt.getTime(), job.videoTemplateExecution.updatedAt.getTime()),
		).toISOString(),
	};
}

export async function listVideoTemplatePublicStates(
	context: Pick<VideoOwnerContext, "userId">,
	input: { cursor?: string; limit?: number; templateFamily?: VideoTemplateHistoryFamily },
) {
	const result = await listVideoTemplateJobRecords(context.userId, input, db);
	return {
		items: await Promise.all(
			result.rows.map((job) => toVideoTemplatePublicState(context.userId, job, job)),
		),
		nextCursor: result.nextCursor,
	};
}
