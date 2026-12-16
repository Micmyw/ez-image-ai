import { parseImageSelection } from "@repo/config";
import {
	GUEST_TRIAL_PRODUCT_KEYS,
	GUEST_TRIAL_MODELS,
	type GuestTrialProductKey,
	type GuestTrialSkuKey,
} from "@repo/config/guest-trial";
import { isKiePolicyRejectionCode } from "@repo/config/kie-zero-cost-rejection";
import { z } from "zod";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import { hasCurrentApprovedMediaAssetEvidence } from "./assets";
import { imageJobSelection } from "./job-history";
import { directReviewAttempt, hasOwnedHeldKiePolicyRejection } from "./job-status";

const GUEST_JOB_PRODUCT_KEYS = [...GUEST_TRIAL_PRODUCT_KEYS, "image-fast"] as const;

export function guestSelection(productKey: string, snapshot: unknown) {
	const model = GUEST_TRIAL_MODELS.find((item) => item.productKey === productKey);
	const selection = model && parseImageSelection(model.productKey, snapshot);
	return model && selection?.skuKey === model.skuKey
		? { versionSelection: { ...selection, productKey: model.productKey, skuKey: model.skuKey } }
		: {};
}

export type GuestJobStage =
	| "WAITING"
	| "EDITING"
	| "FINISHING"
	| "READY"
	| "REJECTED"
	| "FAILED"
	| "EXPIRED";

export interface GuestJobSnapshot {
	providerPolicyRejected?: true;
	/** Private routing hint. Never sufficient to authorize delivery. */
	directReview?: true;
	versionSelection?: { productKey: GuestTrialProductKey; skuKey: GuestTrialSkuKey } & NonNullable<
		ReturnType<typeof parseImageSelection>
	>;
	/** Server-only prefix of the frozen input, filtered to a public preset header by the status API. */
	inputPrompt?: string;
	/** Server-only evidence summary; the API maps this to public categories. */
	outputSafety?: { status: string; reasonCode?: string; sexualContentConfirmed?: true };
	jobId: string;
	stage: GuestJobStage;
	projectedDispatchAt: Date;
	estimateExpiresAt: Date;
	resultExpiresAt: Date;
	/** Private projection. Only the signed preview may leave the API. */
	approvedResult: GuestGrantedAsset | null;
	trialConsumed: boolean;
	linkReady: boolean;
}

export interface GuestGrantedAsset {
	guestGrantId?: string;
	id: string;
	objectKey: string;
	verificationValidUntil: Date;
	deleteAfter: Date;
	resultExpiresAt: Date;
}

type GuestSnapshotInput = {
	assetId?: string;
	jobId: string;
	knownInput?: true;
	now: Date;
	verification: { provider: string; ruleVersion: string; policyVersion: string };
};

type GuestApproval = Parameters<typeof hasCurrentApprovedMediaAssetEvidence>[0];
type GuestEvidence = GuestApproval["moderationResults"][number] & {
	rawEnvelope?: Prisma.JsonValue;
};
type GuestSnapshotAsset = Omit<GuestApproval, "moderationResults"> & {
	id: string;
	ownerId: string;
	objectKey: string | null;
	deleteAfter: Date | null;
	watermarkVersion: string | null;
	watermarkedAt: Date | null;
	cleanStagingDeletedAt: Date | null;
	moderationResults: GuestEvidence[];
};

type DateFieldsAsText<T> = { [K in keyof T]: T[K] extends Date | null ? string | null : T[K] };
type GuestSnapshotRow = {
	guestGrantId: string | null;
	id: string;
	ownerId: string;
	productKey: string;
	inputSnapshot: Prisma.JsonValue;
	inputPrompt: string | null;
	status: string;
	failureCode: string | null;
	projectedDispatchAt: Date;
	estimateExpiresAt: Date;
	expiresAt: Date;
	trialConsumed: boolean;
	hasLinkIntent: boolean;
	directReview: boolean | null;
	output:
		| (DateFieldsAsText<Omit<GuestSnapshotAsset, "moderationResults">> & {
				role: string;
				assetChecksum: string;
				evidence: DateFieldsAsText<GuestEvidence> | null;
		  })
		| null;
};

export type GuestJobReader = { ownerId: string } | { registeredUserId: string };

export async function getGuestJobSnapshot(
	input: GuestSnapshotInput & GuestJobReader,
	client: SnapshotReader,
): Promise<GuestJobSnapshot | null> {
	// Only the server session selects the identity. Anonymous reads never join
	// the grant table. A registered reader needs this exact job, trial and expiry.
	const linked = "registeredUserId" in input;
	const access = linked
		? Prisma.sql`JOIN guest_result_access_grant access_grant ON access_grant."guestJobId"=job.id
			AND access_grant."trialId"=trial.id AND access_grant."registeredUserId"=${input.registeredUserId}
			AND access_grant."expiresAt"=trial."expiresAt" AND access_grant."expiresAt" > ${input.now}`
		: Prisma.empty;
	const includeInput = !input.knownInput && !input.assetId;
	const [job] = await client.$queryRaw<GuestSnapshotRow[]>`
		SELECT job."id", job."ownerId", job."status", job."productKey",
			${linked ? Prisma.sql`access_grant.id` : Prisma.sql`NULL`} AS "guestGrantId",
			${includeInput ? imageJobSelection : Prisma.sql`NULL`} AS "inputSnapshot",
			${includeInput ? Prisma.sql`left(job."inputSnapshot"->>'prompt',256)` : Prisma.sql`NULL`} AS "inputPrompt",
			job."failureCode", trial."projectedDispatchAt", trial."estimateExpiresAt", trial."expiresAt",
			(trial."eligibility"='CONSUMED' OR trial."consumedJobId" IS NOT NULL) AS "trialConsumed",
			${input.assetId || linked ? Prisma.sql`true` : Prisma.sql`EXISTS (SELECT 1 FROM "guest_link_intent" intent WHERE intent."trialId"=trial."id")`} AS "hasLinkIntent",
			CASE WHEN job.status IN ('PROVIDER_PENDING','PROVIDER_RUNNING','FINALIZING')
				AND trial."expiresAt" > ${input.now} AND (first_output.id IS NULL OR first_output.status='VERIFYING')
				THEN (SELECT ${directReviewAttempt} FROM generation_attempt attempt
					WHERE attempt."jobId"=job.id ORDER BY attempt."attemptNumber" DESC LIMIT 1)
			END AS "directReview",
			to_jsonb(first_output) AS "output"
		FROM "generation_job" job
		JOIN "guest_media_trial" trial ON trial."id"=job."guestTrialId" AND trial."ownerId"=job."ownerId"
			AND (job."id"=trial."currentJobId" OR job."id"=trial."consumedJobId")
		${access}
		LEFT JOIN LATERAL (
			SELECT binding."role", binding."assetChecksum", asset."id", asset."ownerType", asset."ownerId",
				CASE WHEN asset.status='READY' AND asset."ownerType"='USER' AND asset."ownerId"=job."ownerId"
					AND asset."retentionClass"='GUEST_TRIAL' AND asset."watermarkVersion" IS NOT NULL
					AND NOT EXISTS (SELECT 1 FROM moderation_review review WHERE review."targetType"='QUOTE'
						AND review."targetId"=job."quoteId" AND review.status IN ('REJECTED','BLOCKED'))
					THEN asset."objectKey" END AS "objectKey",
				asset."kind", asset."status", asset."mimeType", asset."checksum", asset."retentionClass",
				asset."deletedAt", asset."deleteAfter", asset."watermarkVersion", asset."watermarkedAt",
				asset."cleanStagingDeletedAt", asset."verificationEngine", asset."verificationGeneration",
				asset."verificationAttemptCount", asset."verificationProvider", asset."verificationProviderTaskId",
				asset."verificationRuleVersion", asset."verificationPolicyVersion", asset."verificationValidUntil",
				to_jsonb(evidence) AS "evidence"
			FROM "generation_job_asset" binding
			JOIN "media_asset" asset ON asset."id"=binding."assetId"
			LEFT JOIN LATERAL (
				SELECT result."status", result."reasonCode", result."assetChecksum", result."verificationGeneration",
					result."attemptNumber", result."evidenceKind", result."provider", result."providerTaskId",
					result."ruleVersion", result."policyVersion", result."validUntil",
					CASE WHEN job."status"='FAILED' AND asset."status"='QUARANTINED' AND
						result."status"='REJECTED' AND result."reasonCode"='SEEAPI_CONTENT_NOT_ALLOWED'
						THEN jsonb_build_object('evidence', result."rawEnvelope"->'evidence') END AS "rawEnvelope"
				FROM "asset_moderation_result" result WHERE result."assetId"=asset."id"
				ORDER BY result."verificationGeneration" DESC, result."attemptNumber" DESC,
					result."createdAt" DESC, result."id" DESC LIMIT 1
			) evidence ON TRUE
			WHERE binding."jobId"=job."id" AND binding."role"='OUTPUT'
				AND job."status" IN ('FINALIZING', 'SUCCEEDED', 'FAILED', 'NEEDS_RECONCILIATION')
				AND trial."expiresAt" > ${input.now}
			ORDER BY binding."position", binding."createdAt", binding."id" LIMIT 1
		) first_output ON TRUE
		WHERE job."id"=${input.jobId} AND job."ownerType"='USER' AND job."executionEngine"='legacy'
			AND job."serviceClass"='GUEST_SLOW' AND job."productKey"=ANY(${GUEST_JOB_PRODUCT_KEYS}::text[])
			${linked ? Prisma.empty : Prisma.sql`AND job."ownerId"=${input.ownerId}`}
		LIMIT 1
	`;
	if (!job || (linked && !job.guestGrantId)) return null;
	// Before import the signed receipt must supply the exact requested id.
	if (input.assetId && (job.output ? job.output.id !== input.assetId : !job.directReview))
		return null;
	const row = job.output;
	const date = (value: string | null) => (value ? new Date(value) : null);
	const output = row && {
		...row,
		deletedAt: date(row.deletedAt),
		deleteAfter: date(row.deleteAfter),
		watermarkedAt: date(row.watermarkedAt),
		cleanStagingDeletedAt: date(row.cleanStagingDeletedAt),
		verificationValidUntil: date(row.verificationValidUntil),
		moderationResults: row.evidence
			? [{ ...row.evidence, validUntil: date(row.evidence.validUntil) }]
			: [],
	};
	const outputEvidence = output?.moderationResults[0];
	const providerPolicyRejected =
		!input.assetId &&
		job.expiresAt > input.now &&
		!output &&
		((["FAILED", "FINALIZING"].includes(job.status) && isKiePolicyRejectionCode(job.failureCode)) ||
			(job.status === "NEEDS_RECONCILIATION" &&
				job.failureCode === "RECONCILIATION_TERMINAL_UNVERIFIED" &&
				(await hasOwnedHeldKiePolicyRejection(job.id, job.ownerId, client))));
	const approvedResult =
		output && (job.status === "FINALIZING" || job.status === "SUCCEEDED")
			? guestAccessAsset(output, job.ownerId, job.expiresAt, input, job.guestGrantId)
			: null;
	return {
		jobId: job.id,
		...(includeInput && guestSelection(job.productKey, job.inputSnapshot)),
		...(providerPolicyRejected ? { providerPolicyRejected: true } : {}),
		...(job.directReview && !providerPolicyRejected ? { directReview: true } : {}),
		stage: providerPolicyRejected
			? "REJECTED"
			: approvedResult
				? "READY"
				: guestStage(job.status, job.expiresAt, input.now),
		projectedDispatchAt: job.projectedDispatchAt,
		estimateExpiresAt: job.estimateExpiresAt,
		resultExpiresAt: job.expiresAt,
		approvedResult,
		trialConsumed: job.trialConsumed,
		linkReady: job.expiresAt > input.now && !job.hasLinkIntent,
		...(job.inputPrompt ? { inputPrompt: job.inputPrompt } : {}),
		...(job.status === "FAILED" &&
		job.expiresAt > input.now &&
		output?.role === "OUTPUT" &&
		output?.kind === "OUTPUT" &&
		output.ownerType === "USER" &&
		output.ownerId === job.ownerId &&
		!output.deletedAt &&
		["QUARANTINED", "VERIFICATION_FAILED"].includes(output.status)
			? {
					outputSafety: {
						status: outputEvidence?.status ?? "ERROR",
						reasonCode: outputEvidence?.reasonCode,
						...(hasGuestOutputSexualContentReason(output, output.assetChecksum)
							? { sexualContentConfirmed: true as const }
							: {}),
					},
				}
			: {}),
	};
}

// A display hint, not a verdict. Until the current, exact output's provider proof
// identifies only documented adult-content categories, the public reason stays generic.
// https://www.seeapi.com/docs/nsfw-filter-2/image-moderation/
const seeapiGuestOutputSexualEvidence = z.object({
	evidence: z.object({
		requestId: z.string().min(1),
		models: z.tuple([z.literal("nsfw-filter-2")]),
		seeapi: z.object({
			taskId: z.string().min(1),
			flagged: z.literal(true),
			nsfw: z
				.array(z.enum(["nudity", "sexual_activity", "sexual_suggestive"]))
				.min(1)
				.max(3),
			specialCare: z.tuple([]),
		}),
	}),
});

function hasGuestOutputSexualContentReason(
	asset: GuestSnapshotAsset,
	bindingChecksum: string,
): boolean {
	const evidence = asset.moderationResults[0];
	if (
		asset.status !== "QUARANTINED" ||
		!asset.checksum ||
		!/^[0-9a-f]{64}$/i.test(asset.checksum) ||
		bindingChecksum !== asset.checksum ||
		!evidence ||
		evidence.status !== "REJECTED" ||
		evidence.evidenceKind !== "OUTPUT" ||
		evidence.assetChecksum !== asset.checksum ||
		evidence.verificationGeneration !== asset.verificationGeneration ||
		evidence.attemptNumber < 1 ||
		evidence.attemptNumber !== asset.verificationAttemptCount ||
		evidence.provider !== asset.verificationProvider ||
		evidence.providerTaskId !== asset.verificationProviderTaskId ||
		evidence.ruleVersion !== asset.verificationRuleVersion ||
		evidence.policyVersion !== asset.verificationPolicyVersion
	)
		return false;

	if (evidence.reasonCode === "SEXUAL_CONTENT") return true;
	if (evidence.provider !== "seeapi" || evidence.reasonCode !== "SEEAPI_CONTENT_NOT_ALLOWED")
		return false;
	const proof = seeapiGuestOutputSexualEvidence.safeParse(evidence.rawEnvelope);
	return (
		proof.success &&
		proof.data.evidence.requestId === evidence.providerTaskId &&
		proof.data.evidence.seeapi.taskId === evidence.providerTaskId
	);
}

// The preview and each explicit download use exactly the same current grant,
// watermark and review checks. An approved original alone cannot be signed here.
function guestAccessAsset(
	asset: GuestSnapshotAsset & { role: string; assetChecksum: string },
	ownerId: string,
	resultExpiresAt: Date,
	input: Pick<GuestSnapshotInput, "now" | "verification">,
	guestGrantId: string | null,
): GuestGrantedAsset | null {
	if (
		asset.role !== "OUTPUT" ||
		asset.verificationEngine !== "legacy" ||
		asset.ownerType !== "USER" ||
		asset.ownerId !== ownerId ||
		asset.kind !== "OUTPUT" ||
		asset.retentionClass !== "GUEST_TRIAL" ||
		!asset.objectKey ||
		asset.checksum !== asset.assetChecksum ||
		!asset.watermarkVersion ||
		!asset.watermarkedAt ||
		(!asset.cleanStagingDeletedAt && asset.watermarkVersion !== "ezpic-guest-origin-v1") ||
		!asset.deleteAfter ||
		asset.deleteAfter <= input.now ||
		asset.deleteAfter > resultExpiresAt ||
		!asset.verificationValidUntil ||
		!hasCurrentApprovedMediaAssetEvidence(asset, { ...input.verification, now: input.now })
	)
		return null;
	return {
		...(guestGrantId && { guestGrantId }),
		id: asset.id,
		objectKey: asset.objectKey,
		verificationValidUntil: asset.verificationValidUntil,
		deleteAfter: asset.deleteAfter,
		resultExpiresAt,
	};
}

function guestStage(status: string, expiresAt: Date, now: Date): GuestJobStage {
	if (expiresAt <= now) return "EXPIRED";
	if (status === "RESERVED" || status === "DISPATCH_QUEUED") return "WAITING";
	if (["SUBMITTING", "PROVIDER_PENDING", "PROVIDER_RUNNING"].includes(status)) {
		return "EDITING";
	}
	// Only the caller's verified watermarked output can make a result READY.
	if (["NEEDS_RECONCILIATION", "FINALIZING", "SUCCEEDED"].includes(status)) return "FINISHING";
	return "FAILED";
}
