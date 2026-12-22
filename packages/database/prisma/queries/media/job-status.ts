import { kiePolicyRejectionMessage } from "@repo/config/kie-zero-cost-rejection";
import { readProviderDiagnostic } from "@repo/config/provider-diagnostics";
import { readProviderTerminalEvidence } from "@repo/config/provider-terminal-evidence";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import type {
	CreditReservation,
	GenerationAttempt,
	GenerationJob,
	GenerationJobAsset,
	ImagePassReservation,
	MediaAsset,
} from "../../generated/client";
import { type Approval, latestAccessEvidence } from "./reviewed-asset";

export { listOwnedImageJobs } from "./job-history";

// The actual signed submission decides whether this job can have a direct
// receipt, even after the producer switch has changed. This is only a lookup
// hint. Delivery always checks live owner, task, review and expiry evidence.
export const directReviewAttempt = Prisma.sql`(attempt.provider='kie'
	AND attempt."providerTaskId" <> '' AND NOT attempt."uncertainSubmission"
	AND attempt.status NOT IN ('SUBMISSION_UNCERTAIN','NEEDS_RECONCILIATION','FAILED')
	AND attempt."requestSnapshot"->'directOutputReview'='true'::jsonb) IS TRUE`;

type JobStatus = Pick<
	GenerationJob,
	| "id"
	| "status"
	| "dispatchEligibleAt"
	| "version"
	| "productKey"
	| "inputSnapshot"
	| "creditsReserved"
	| "fundingSource"
	| "archivedCreditsCharged"
	| "archivedCreditsReleased"
	| "failureCode"
	| "createdAt"
	| "updatedAt"
> & {
	promptRejected: boolean;
	reservation: Pick<CreditReservation, "status" | "settledAmount" | "releasedAmount"> | null;
	imagePassReservation: Pick<ImagePassReservation, "status"> | null;
	attempt:
		| (Pick<
				GenerationAttempt,
				"id" | "status" | "progress" | "provider" | "providerTaskId" | "uncertainSubmission"
		  > & {
				unresolved: boolean;
				directReview: boolean;
		  })
		| null;
	assets: (Pick<GenerationJobAsset, "role" | "position"> & {
		asset: Approval &
			Pick<
				MediaAsset,
				| "id"
				| "ownerType"
				| "ownerId"
				| "deleteAfter"
				| "objectKey"
				| "byteSize"
				| "width"
				| "height"
				| "durationMillis"
				| "createdAt"
				| "verificationEngine"
			>;
	})[];
};
type JsonProjection<T> = T extends Date | bigint
	? string
	: T extends Array<infer Item>
		? Array<JsonProjection<Item>>
		: T extends object
			? { [Key in keyof T]: JsonProjection<T[Key]> }
			: T;
type JobStatusRow = Omit<JobStatus, "reservation" | "assets"> & {
	reservation: JsonProjection<JobStatus["reservation"]>;
	assets: JsonProjection<JobStatus["assets"]>;
};

export async function getOwnedGenerationJobStatus(
	jobId: string,
	ownerId: string,
	client: SnapshotReader,
	knownInput = false,
): Promise<JobStatus | null> {
	// A single statement gives all authorization and funding fields one fresh
	// snapshot, without Prisma's separate relation round trips. Optional one-to-one
	// joins and the lateral asset aggregate cannot multiply a job's bindings.
	const [row] = await client.$queryRaw<JobStatusRow[]>`
		SELECT job."id", job."status", job."version", job."productKey",
			${
				knownInput
					? Prisma.sql`jsonb_build_object('kind',job."inputSnapshot"->'kind','skuKey',job."inputSnapshot"->'skuKey')
				|| CASE WHEN job."inputSnapshot" ? 'referenceAssetId' THEN
					jsonb_build_object('sourceAssetId',job."inputSnapshot"->'sourceAssetId',
						'referenceAssetId',job."inputSnapshot"->'referenceAssetId')
					ELSE '{}'::jsonb END`
					: Prisma.sql`job."inputSnapshot"`
			} AS "inputSnapshot",
			CASE WHEN job."serviceClass" = 'STANDARD' THEN job."dispatchEligibleAt" END AS "dispatchEligibleAt",
			job."creditsReserved", job."fundingSource", job."archivedCreditsCharged",
			job."archivedCreditsReleased", job."failureCode", job."createdAt", job."updatedAt",
			EXISTS (SELECT 1 FROM "moderation_review" review WHERE review."targetType"='QUOTE'
			 AND review."targetId"=job."quoteId" AND review."status" IN ('REJECTED','BLOCKED')) AS "promptRejected",
			CASE WHEN pass."id" IS NULL THEN NULL ELSE
				json_build_object('status', pass."status") END AS "imagePassReservation",
			CASE WHEN credit."id" IS NULL THEN NULL ELSE json_build_object(
				'status', credit."status", 'settledAmount', credit."settledAmount"::text,
				'releasedAmount', credit."releasedAmount"::text) END AS "reservation",
			row_to_json(latest) AS "attempt",
			COALESCE(bindings."assets", '[]'::json) AS "assets"
		FROM "generation_job" job
		LEFT JOIN "credit_reservation" credit ON credit."jobId" = job."id"
		LEFT JOIN "image_pass_reservation" pass ON pass."jobId" = job."id"
		LEFT JOIN LATERAL (
			SELECT attempt."id", attempt."progress", attempt."status", attempt."uncertainSubmission",
				attempt."provider", attempt."providerTaskId",
				${directReviewAttempt} AS "directReview",
				bool_or(attempt."uncertainSubmission" OR
					attempt."status" IN ('SUBMISSION_UNCERTAIN', 'NEEDS_RECONCILIATION')) OVER () AS "unresolved"
			FROM "generation_attempt" attempt WHERE attempt."jobId" = job."id"
			ORDER BY attempt."attemptNumber" DESC LIMIT 1
		) latest ON TRUE
		LEFT JOIN LATERAL (
			SELECT json_agg(json_build_object(
				'role', binding."role", 'position', binding."position", 'asset', json_build_object(
					'id', asset."id", 'ownerType', asset."ownerType", 'ownerId', asset."ownerId",
					'kind', asset."kind", 'status', asset."status", 'deletedAt', asset."deletedAt",
					'deleteAfter', asset."deleteAfter", 'objectKey', asset."objectKey",
					'checksum', CASE WHEN binding."assetChecksum" = asset."checksum" THEN asset."checksum" END,
					'mimeType', asset."mimeType", 'byteSize', asset."byteSize"::text,
					'width', asset."width", 'height', asset."height", 'durationMillis', asset."durationMillis"::text,
					'createdAt', asset."createdAt",
					'verificationEngine', asset."verificationEngine",
					'verificationGeneration', asset."verificationGeneration",
					'verificationAttemptCount', asset."verificationAttemptCount",
					'verificationProvider', asset."verificationProvider",
					'verificationProviderTaskId', asset."verificationProviderTaskId",
					'verificationRuleVersion', asset."verificationRuleVersion",
					'verificationPolicyVersion', asset."verificationPolicyVersion",
					'verificationValidUntil', asset."verificationValidUntil",
					'moderationResults', CASE WHEN evidence."status" IS NULL THEN '[]'::json ELSE
						json_build_array(row_to_json(evidence)) END
				)
			) ORDER BY binding."role", binding."position", binding."id") AS "assets"
			FROM "generation_job_asset" binding
			JOIN "media_asset" asset ON asset."id" = binding."assetId"
			${latestAccessEvidence}
			WHERE binding."jobId" = job."id"
		) bindings ON TRUE
		WHERE job."id" = ${jobId} AND job."executionEngine" = 'legacy'
			AND job."ownerType" = 'USER' AND job."ownerId" = ${ownerId}
	`;
	if (!row) return null;
	// Only relation JSON needs hydration. Cast its bigint values to text in SQL
	// before JSON parsing, which otherwise loses precision above 2^53. Scalar job
	// dates and bigints use the same native types in both readers.
	return {
		...row,
		reservation: row.reservation && {
			...row.reservation,
			settledAmount: BigInt(row.reservation.settledAmount),
			releasedAmount: BigInt(row.reservation.releasedAmount),
		},
		assets: row.assets.map(({ asset, ...binding }) => ({
			...binding,
			asset: {
				...asset,
				byteSize: BigInt(asset.byteSize),
				durationMillis: asset.durationMillis === null ? null : BigInt(asset.durationMillis),
				createdAt: new Date(asset.createdAt),
				deletedAt: asset.deletedAt === null ? null : new Date(asset.deletedAt),
				deleteAfter: asset.deleteAfter === null ? null : new Date(asset.deleteAfter),
				verificationValidUntil:
					asset.verificationValidUntil === null ? null : new Date(asset.verificationValidUntil),
				moderationResults: asset.moderationResults.map((evidence) => ({
					...evidence,
					validUntil: evidence.validUntil === null ? null : new Date(evidence.validUntil),
				})),
			},
		})),
	};
}

/** Display only. A verified image rejection can coexist with an unresolved provider charge. */
export async function hasOwnedHeldKiePolicyRejection(
	jobId: string,
	ownerId: string,
	client: SnapshotReader,
): Promise<boolean> {
	return (await listOwnedHeldKiePolicyRejectionIds([jobId], ownerId, client)).has(jobId);
}

export async function listOwnedHeldKiePolicyRejectionIds(
	jobIds: string[],
	ownerId: string,
	client: SnapshotReader,
): Promise<Set<string>> {
	const rejected = new Set<string>();
	if (!jobIds.length) return rejected;
	const attempts = await client.$queryRaw<
		Array<{
			jobId: string;
			id: string;
			provider: string;
			providerTaskId: string;
			terminal: unknown;
			diagnostic: unknown;
		}>
	>`
		SELECT a."jobId", a."id", a."provider", a."providerTaskId",
			a."responseSnapshot"->'providerTerminalEvidence' AS terminal,
			a."errorSnapshot"->'providerDiagnostic' AS diagnostic
		FROM "generation_job" j JOIN "generation_attempt" a ON a."jobId" = j."id"
		WHERE j."id" = ANY(${jobIds}::text[]) AND j."ownerType" = 'USER' AND j."ownerId" = ${ownerId}
			AND j."executionEngine" = 'legacy' AND j."productKey" LIKE 'image-%'
			AND j."status" = 'NEEDS_RECONCILIATION' AND j."failureCode" = 'RECONCILIATION_TERMINAL_UNVERIFIED'
			AND a."provider" = 'kie' AND a."status" = 'NEEDS_RECONCILIATION' AND a."providerTaskId" IS NOT NULL
			AND a."providerResultUrl" IS NULL
			AND (a."responseSnapshot"->'outputCount' = '0'::jsonb OR
				(NOT (a."responseSnapshot" ? 'outputCount') AND a."responseSnapshot"->'outputs' = '[]'::jsonb))
			AND (NOT (a."responseSnapshot" ? 'outputs') OR a."responseSnapshot"->'outputs' = '[]'::jsonb)
			AND NOT EXISTS (SELECT 1 FROM "generation_attempt" other WHERE other."jobId" = j."id" AND other."id" <> a."id")
			AND NOT EXISTS (SELECT 1 FROM "generation_attempt_transfer_envelope" e WHERE e."attemptId" = a."id")
			AND NOT EXISTS (SELECT 1 FROM "generation_job_asset" b WHERE b."jobId" = j."id" AND b."role" = 'OUTPUT')
	`;
	for (const attempt of attempts) {
		const terminal = readProviderTerminalEvidence(attempt.terminal, attempt);
		const diagnostic = readProviderDiagnostic(attempt.diagnostic, attempt);
		if (
			terminal?.status === "FAILED" &&
			Date.parse(terminal.verifiedAt) <= Date.now() &&
			diagnostic?.source === "AUTHENTICATED_RETRIEVAL" &&
			diagnostic.providerTaskId === attempt.providerTaskId &&
			diagnostic.observedAt === terminal.verifiedAt &&
			kiePolicyRejectionMessage.safeParse(diagnostic.message).success
		)
			rejected.add(attempt.jobId);
	}
	return rejected;
}

// Run only for a rejected reference with a generic SeeAPI reason. Keep raw
// detector evidence inside the database; the authenticated caller gets one bit.
export async function getOwnedJobInputSexualContentConfirmation(
	jobId: string,
	ownerId: string,
	assetId: string,
	client: SnapshotReader,
): Promise<boolean> {
	const [row] = await client.$queryRaw<Array<{ confirmed: boolean }>>`
		SELECT EXISTS (
			SELECT 1
			FROM "generation_job" job
			JOIN "generation_job_asset" binding ON binding."jobId" = job."id"
			JOIN "media_asset" asset ON asset."id" = binding."assetId"
			JOIN LATERAL (
				SELECT result.* FROM "asset_moderation_result" result
				WHERE result."assetId" = asset."id"
				ORDER BY result."verificationGeneration" DESC, result."attemptNumber" DESC,
					result."createdAt" DESC, result."id" DESC LIMIT 1
			) evidence ON TRUE
			WHERE job."id" = ${jobId} AND job."ownerId" = ${ownerId} AND job."ownerType" = 'USER'
				AND job."executionEngine" = 'legacy' AND job."status" = 'FAILED'
				AND binding."role" = 'INPUT' AND binding."assetId" = ${assetId}
				AND asset."ownerType" = 'USER' AND asset."ownerId" = job."ownerId"
				AND asset."kind" = 'INPUT' AND asset."status" = 'QUARANTINED' AND asset."deletedAt" IS NULL
				AND (asset."deleteAfter" IS NULL OR asset."deleteAfter" > now())
				AND asset."checksum" ~ '^[0-9a-fA-F]{64}$' AND binding."assetChecksum" = asset."checksum"
				AND evidence."assetChecksum" = asset."checksum" AND evidence."status" = 'REJECTED'
				AND evidence."evidenceKind" = 'INPUT' AND evidence."reasonCode" = 'SEEAPI_CONTENT_NOT_ALLOWED'
				AND evidence."verificationGeneration" = asset."verificationGeneration"
				AND evidence."attemptNumber" = asset."verificationAttemptCount" AND evidence."attemptNumber" > 0
				AND evidence."provider" = 'seeapi' AND evidence."provider" = asset."verificationProvider"
				AND evidence."providerTaskId" = asset."verificationProviderTaskId"
				AND evidence."ruleVersion" = asset."verificationRuleVersion"
				AND evidence."policyVersion" = asset."verificationPolicyVersion"
				AND evidence."createdAt" <= job."terminalAt"
				AND evidence."rawEnvelope"#>'{evidence,models}' = '["nsfw-filter-2"]'::jsonb
				AND evidence."rawEnvelope"#>>'{evidence,requestId}' = evidence."providerTaskId"
				AND evidence."rawEnvelope"#>>'{evidence,seeapi,taskId}' = evidence."providerTaskId"
				AND evidence."rawEnvelope"#>'{evidence,seeapi,flagged}' = 'true'::jsonb
				AND evidence."rawEnvelope"#>'{evidence,seeapi,specialCare}' = '[]'::jsonb
				AND CASE WHEN jsonb_typeof(evidence."rawEnvelope"#>'{evidence,seeapi,nsfw}') = 'array'
					THEN jsonb_array_length(evidence."rawEnvelope"#>'{evidence,seeapi,nsfw}') BETWEEN 1 AND 3
						AND evidence."rawEnvelope"#>'{evidence,seeapi,nsfw}'
							<@ '["nudity","sexual_activity","sexual_suggestive"]'::jsonb
					ELSE false END
		) AS "confirmed"
	`;
	return row?.confirmed === true;
}
