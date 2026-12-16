import type { ImageResultReceipt } from "@repo/config/image-result";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import type { MediaOutputOrigin } from "../../generated/client";
import { imageResultObjectKey } from "./approved-image-result";
import {
	assetPromptAllowedSql,
	hasCurrentApprovedMediaAssetEvidence,
	type MediaAssetVerificationBoundary,
} from "./assets";
import {
	type Approval,
	type StoredEvidence,
	type ReviewedAsset,
	latestEvidence,
	decision,
	reviewedAssetFields,
	withLatestDecision,
} from "./reviewed-asset";

/** One statement resolves the signed physical key, current revocation authority,
 * latest moderation decision and immutable archive receipt. Never cache this read. */
export async function getProviderOriginalAccess(
	objectKey: string,
	database: SnapshotReader,
	guestGrantId?: string,
) {
	const [row] = await database.$queryRaw<
		Array<
			ReviewedAsset & { customerReadable: boolean } & Pick<
					MediaOutputOrigin,
					"url" | "archiveState" | "archiveChecksum" | "archiveBytes"
				>
		>
	>(Prisma.sql`
		SELECT ${reviewedAssetFields},
			origin."url",origin."archiveState",origin."archiveChecksum",origin."archiveBytes",
			(${assetPromptAllowedSql} AND (${guestGrantId ? Prisma.sql`false` : Prisma.sql`asset."retentionClass" <> 'GUEST_TRIAL'`} OR (
				asset."retentionClass"='GUEST_TRIAL' AND
				asset."watermarkVersion" IS NOT NULL AND asset."watermarkedAt" IS NOT NULL
				AND (asset."cleanStagingDeletedAt" IS NOT NULL OR asset."watermarkVersion"='ezpic-guest-origin-v1')
				AND EXISTS (
					SELECT 1 FROM generation_job_asset binding
					JOIN generation_job job ON job.id=binding."jobId"
					JOIN guest_media_trial trial ON trial.id=job."guestTrialId" AND trial."ownerId"=job."ownerId"
					${
						guestGrantId
							? Prisma.sql`JOIN guest_result_access_grant access_grant ON access_grant.id=${guestGrantId}
						AND access_grant."guestJobId"=job.id AND access_grant."trialId"=trial.id
						AND access_grant."expiresAt"=trial."expiresAt"`
							: Prisma.empty
					}
					WHERE binding."assetId"=asset.id AND binding.role='OUTPUT' AND binding.position=0 AND binding."assetChecksum"=asset.checksum
						AND job."ownerType"='USER' AND job."ownerId"=asset."ownerId" AND job."serviceClass"='GUEST_SLOW'
						AND job."executionEngine"='legacy' AND job.status IN ('FINALIZING','SUCCEEDED')
						AND job.id IN (trial."currentJobId",trial."consumedJobId")
						AND asset."deleteAfter" <= trial."expiresAt" AND trial."expiresAt">clock_timestamp()
				)
			))) IS TRUE AS "customerReadable"
		FROM "media_asset" asset
		JOIN "media_output_origin" origin ON origin."assetId"=asset."id"
		${latestEvidence}
		WHERE asset."objectKey"=${objectKey} AND asset."kind"='OUTPUT'
			AND asset."verificationEngine"='legacy'
	`);
	return row ? withLatestDecision(row) : null;
}

/** One fresh read for existing owner/task/revocation authority. A pending asset
 * record is not required: the accepted job existed before model submission. */
export async function getImageResultAccess(
	jobId: string,
	assetId: string,
	database: SnapshotReader,
	requesterId?: string,
	verification?: MediaAssetVerificationBoundary,
	source?: ImageResultReceipt,
) {
	const [row] = await database.$queryRaw<
		Array<
			Omit<Approval, "status" | "moderationResults"> & {
				ownerId: string;
				status: string;
				attemptId: string;
				providerTaskId: string | null;
				uncertainSubmission: boolean;
				attemptStatus: string;
				assetStatus: Approval["status"] | null;
				deleteAfter: Date | null;
				evidence: StoredEvidence;
				guestExpiresAt: Date | null;
				guestReady: boolean;
				grantedUserId: string | null;
				promptRejected: boolean;
				original?: { key: string; bytes: number; archived: boolean } | null;
			}
		>
	>(Prisma.sql`
		SELECT job."ownerId", job."status", attempt."id" AS "attemptId", attempt."providerTaskId",
			attempt."uncertainSubmission", attempt."status" AS "attemptStatus",
			asset."status" AS "assetStatus", asset."deletedAt", asset."deleteAfter",
			asset."kind", asset."mimeType", asset."checksum", asset."verificationEngine",
			asset."verificationGeneration", asset."verificationAttemptCount",
			asset."verificationProvider", asset."verificationProviderTaskId",
			asset."verificationRuleVersion", asset."verificationPolicyVersion", asset."verificationValidUntil",
			to_jsonb(evidence) AS "evidence",
			trial."expiresAt" AS "guestExpiresAt", grant_access."registeredUserId" AS "grantedUserId",
			(asset."retentionClass"='GUEST_TRIAL' AND asset."watermarkVersion"='ezpic-guest-origin-v1'
				AND asset."watermarkedAt" IS NOT NULL AND asset."deleteAfter" <= trial."expiresAt") IS TRUE AS "guestReady",
			EXISTS (SELECT 1 FROM "moderation_review" review WHERE review."targetType"='QUOTE' AND review."targetId"=job."quoteId" AND review."status" IN ('REJECTED','BLOCKED')) AS "promptRejected"
			${
				source
					? Prisma.sql`, CASE WHEN asset."status"='READY'
				AND ${
					source.context.guest
						? Prisma.sql`asset."retentionClass"='GUEST_TRIAL' AND asset."watermarkVersion"='ezpic-guest-origin-v1'
						AND asset."watermarkedAt" IS NOT NULL`
						: Prisma.sql`asset."retentionClass"='ACCOUNT'`
				}
				AND asset."mimeType"=${source.mimeType}
				AND asset."objectKey"=${imageResultObjectKey(source)}
				AND asset."sourceUrl"=${`provider-output:${source.context.attemptId}:0`}
				THEN (SELECT json_build_object('key',asset."objectKey",'bytes',asset."byteSize",
					'archived',(o."archiveState"='ARCHIVED' AND o."archiveChecksum"=asset."checksum"
					AND o."archiveBytes"=asset."byteSize") IS TRUE)
					FROM "media_output_origin" o WHERE o."assetId"=asset."id" AND o."url"=${source.completion.outputUrl})
				END AS "original"`
					: Prisma.empty
			}
		FROM "generation_job" job
		JOIN LATERAL (SELECT "id", "providerTaskId", "uncertainSubmission", "status" FROM "generation_attempt"
			WHERE "jobId" = job."id" ORDER BY "attemptNumber" DESC LIMIT 1) attempt ON TRUE
		LEFT JOIN "media_asset" asset ON asset."id" = ${assetId}
		${latestEvidence}
		LEFT JOIN "guest_media_trial" trial ON trial."id" = job."guestTrialId"
		LEFT JOIN "guest_result_access_grant" grant_access ON grant_access."guestJobId"=job."id"
		 AND grant_access."registeredUserId"=${requesterId ?? null} AND grant_access."trialId"=trial."id"
		 AND grant_access."expiresAt"=trial."expiresAt" AND grant_access."expiresAt">clock_timestamp()
		WHERE job."id" = ${jobId} AND job."ownerType" = 'USER' AND job."executionEngine" = 'legacy'
		 AND (job."guestTrialId" IS NULL OR (job."serviceClass"='GUEST_SLOW' AND trial."ownerId"=job."ownerId"
			AND job.id IN (trial."currentJobId",trial."consumedJobId") AND trial."expiresAt">clock_timestamp()))
		 AND (asset."id" IS NULL OR (
			asset."ownerType"='USER' AND asset."ownerId"=job."ownerId" AND asset."kind"='OUTPUT'
			AND asset."verificationEngine"='legacy'
			AND EXISTS (SELECT 1 FROM "generation_job_asset" binding WHERE binding."jobId"=job."id"
				AND binding."assetId"=asset."id" AND binding."role"='OUTPUT'
				AND binding.position=0 AND (asset.status<>'READY' OR binding."assetChecksum"=asset.checksum))
		 ))
	`);
	if (!row) return null;
	const { evidence, guestReady, ...access } = row;
	// A direct ALLOW may arrive before import. Once READY, the latest stored
	// evidence must still authorize exactly that task, even at the same job version.
	const approved =
		access.assetStatus === "READY" &&
		(!access.guestExpiresAt || guestReady) &&
		verification &&
		evidence &&
		hasCurrentApprovedMediaAssetEvidence(
			{
				...access,
				status: access.assetStatus,
				moderationResults: [decision(evidence)],
			},
			verification,
		);
	return {
		...access,
		approvedTaskId: approved ? access.verificationProviderTaskId : null,
		latestReviewStatus: evidence?.status,
		latestReviewTaskId: evidence?.providerTaskId,
	};
}
