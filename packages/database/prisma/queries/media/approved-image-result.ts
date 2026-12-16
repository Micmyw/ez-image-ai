import {
	isApprovedImageResult,
	imageResultPriorReview,
	IMAGE_APPROVAL_NO_TIME_EXPIRY,
	type ImageResultReceipt,
} from "@repo/config/image-result";

import type { SnapshotReader } from "../../client";
import type { SqlDatabase } from "../../request-sql";
import { MEDIA_ASSET_BINDING_LOCK_NAMESPACE } from "./asset-binding-locks";
import { readCommittedOptions } from "./types";

export function imageResultObjectKey(receipt: ImageResultReceipt) {
	const extension =
		receipt.mimeType === "image/svg+xml"
			? "svg"
			: receipt.mimeType === "image/jpeg"
				? "jpg"
				: receipt.mimeType.slice(6);
	return `provider-original-v1/users/${receipt.context.ownerId}/assets/${receipt.assetId}/original.${extension}`;
}

/** Before a source download this is a hint. Writers repeat it after the binding lock. */
export async function readImageImportState(receipt: ImageResultReceipt, tx: SnapshotReader) {
	const key = imageResultObjectKey(receipt);
	const prior = imageResultPriorReview(receipt);
	const task = receipt.submission.moderationTaskId;
	const token = receipt.submission.idempotency.key;
	const [asset] = await tx.$queryRaw<
		Array<{
			matches: boolean;
			ready: boolean;
			pending: boolean;
			attempt: number;
			checksum: string | null;
			bytes: bigint;
		}>
	>`
		SELECT a.checksum, a."byteSize" AS bytes,
			(a."ownerType"='USER' AND a."ownerId"=${receipt.context.ownerId} AND a.kind='OUTPUT'
			AND a."verificationEngine"='legacy' AND a."deletedAt" IS NULL
			AND a."retentionClass"=${receipt.context.guest ? "GUEST_TRIAL" : "ACCOUNT"}::"MediaRetentionClass"
			AND (a."deleteAfter" IS NULL OR a."deleteAfter">clock_timestamp())
			AND a."mimeType"=${receipt.mimeType} AND a."objectKey"=${key}
			AND a."sourceUrl"=${`provider-output:${receipt.context.attemptId}:0`}
			AND o.url=${receipt.completion.outputUrl} AND b.position=0) IS TRUE AS matches,
			(a.status='READY' AND a."verificationGeneration"=1 AND a."verificationProvider"='seeapi'
			AND a."verificationProviderTaskId"=${task} AND a."verificationRuleVersion"=${receipt.submission.ruleVersion}
			AND a."verificationPolicyVersion"=${receipt.policyVersion} AND a."verificationValidUntil">clock_timestamp()
			AND a.checksum=b."assetChecksum") IS TRUE AS ready,
			(a.status='VERIFYING' AND a."verificationGeneration"<=1
			AND (a."verificationProviderTaskId" IS NULL OR a."verificationProviderTaskId" IN (${task},${prior?.moderationTaskId ?? task}))
			AND (a."verificationSubmissionToken" IS NULL OR a."verificationSubmissionToken" IN (${token},${prior?.idempotencyKey ?? token}))
			AND reviews.valid) AS pending,
			GREATEST(1, a."verificationAttemptCount" + reviews.present::int) AS attempt
		FROM media_asset a
		LEFT JOIN media_output_origin o ON o."assetId"=a.id
		LEFT JOIN generation_job_asset b ON b."jobId"=${receipt.context.jobId} AND b."assetId"=a.id AND b.role='OUTPUT'
		CROSS JOIN LATERAL (
			SELECT count(*)>0 AS present, count(*) FILTER (WHERE r.status<>'PENDING'
				OR r."providerTaskId" IS NULL OR r."providerTaskId" NOT IN (${task},${prior?.moderationTaskId ?? task}))=0 AS valid
			FROM asset_moderation_result r WHERE r."assetId"=a.id AND a.status='VERIFYING'
		) reviews
		WHERE a.id=${receipt.assetId}`;
	if (!asset) return { state: "new" as const, key, attempt: 1 };
	if (!asset.matches || (!asset.ready && !asset.pending)) return { state: "conflict" as const };
	return {
		state: asset.ready ? ("ready" as const) : ("pending" as const),
		key,
		attempt: asset.attempt,
		checksum: asset.checksum,
		bytes: asset.bytes,
	};
}

/** Background import of a URL review. The digest describes the subsequently
 * fetched original; it is not claimed to be a digest returned by SeeAPI. */
export async function persistApprovedImageResult(
	input: {
		receipt: ImageResultReceipt;
		checksum: string;
		bytes: number;
		policyVersion: string;
		source?: "callback" | "edit";
	},
	database: SqlDatabase,
) {
	const { receipt } = input;
	const prior = imageResultPriorReview(receipt);
	if (
		!isApprovedImageResult(receipt) ||
		receipt.policyVersion !== input.policyVersion ||
		!/^[a-f0-9]{64}$/.test(input.checksum) ||
		!Number.isSafeInteger(input.bytes) ||
		input.bytes < 1 ||
		input.bytes > 25 * 1024 * 1024
	)
		throw new Error("IMAGE_RESULT_IMPORT_INVALID");
	return database.$transaction(async (tx) => {
		// Each materialized step consumes its predecessor. Keep prompt, verification,
		// job and binding locks in that order. Authority is read in a fresh statement.
		const [identity] = await tx.$queryRaw<Array<{ quoteId: string }>>`
			WITH prompt AS MATERIALIZED (
				SELECT "quoteId",pg_advisory_xact_lock(hashtextextended('moderation-quote:' || "quoteId",0))
				FROM generation_job WHERE id=${receipt.context.jobId} AND "ownerId"=${receipt.context.ownerId}
				AND "ownerType"='USER' AND "executionEngine"='legacy'
			), verification AS MATERIALIZED (
				SELECT "quoteId",pg_advisory_xact_lock(hashtextextended(${`media-verification:${receipt.assetId}`},0)) FROM prompt
			)
			SELECT "quoteId" FROM verification`;
		if (!identity) return null;
		const [job] = await tx.$queryRaw<Array<{ guestExpiresAt: Date | null }>>`
			WITH authorized AS MATERIALIZED (
			SELECT trial."expiresAt" AS "guestExpiresAt" FROM "generation_job" job
			JOIN "generation_attempt" attempt ON attempt."jobId" = job."id" AND attempt."id" = ${receipt.context.attemptId}
			LEFT JOIN "guest_media_trial" trial ON trial."id" = job."guestTrialId"
			WHERE job."id" = ${receipt.context.jobId} AND job."ownerId" = ${receipt.context.ownerId}
			 AND job."ownerType" = 'USER' AND job."executionEngine" = 'legacy' AND job."quoteId"=${identity.quoteId}
			 AND job."status" IN ('PROVIDER_PENDING', 'PROVIDER_RUNNING', 'FINALIZING', 'SUCCEEDED')
			 AND attempt."provider" = 'kie' AND attempt."providerTaskId" = ${receipt.completion.providerTaskId}
			 AND attempt."providerModelId" = ${receipt.completion.providerModelId} AND NOT attempt."uncertainSubmission"
			 AND attempt."status" NOT IN ('SUBMISSION_UNCERTAIN', 'NEEDS_RECONCILIATION', 'FAILED')
			 AND NOT EXISTS (SELECT 1 FROM "generation_attempt" later WHERE later."jobId"=job."id" AND later."attemptNumber">attempt."attemptNumber")
			 AND (trial."id" IS NULL OR trial."expiresAt" > clock_timestamp())
			 AND NOT EXISTS (SELECT 1 FROM "moderation_review" review WHERE review."targetType"='QUOTE' AND review."targetId"=job."quoteId" AND review."status" IN ('REJECTED','BLOCKED'))
			FOR NO KEY UPDATE OF job
			), bound AS MATERIALIZED (
				SELECT "guestExpiresAt",pg_advisory_xact_lock(hashtextextended(${MEDIA_ASSET_BINDING_LOCK_NAMESPACE + ":" + receipt.assetId},0))
				FROM authorized WHERE ("guestExpiresAt" IS NOT NULL)=${receipt.context.guest}
			)
			SELECT "guestExpiresAt" FROM bound`;
		if (!job) return null;
		const existing = await readImageImportState(receipt, tx);
		if (existing.state === "conflict") return null;
		if (
			existing.checksum &&
			(existing.checksum !== input.checksum || existing.bytes !== BigInt(input.bytes))
		)
			return null;
		if (existing.state === "ready") return { archiveEventId: null };
		if (input.source === "callback" && existing.state === "pending") return null;
		const { key, attempt: attemptNumber } = existing;
		const validUntil = new Date(IMAGE_APPROVAL_NO_TIME_EXPIRY);
		// Asset, origin, evidence, binding and archive intent share one write statement.
		// No financial mutation occurs here; the existing finalizer/ledger owns settlement.
		const [written] = await tx.$queryRaw<Array<{ archiveEventId: string | null }>>`
			WITH asset AS (
			 INSERT INTO "media_asset" ("id","ownerType","ownerId","kind","status","retentionClass","deleteAfter",
			 "objectKey","mimeType","byteSize","checksum","finalizedAt","sourceUrl","verificationEngine",
			 "verificationGeneration","verificationAttemptCount","verificationProvider","verificationProviderTaskId",
			 "verificationRuleVersion","verificationPolicyVersion","verificationValidUntil","verificationSubmissionToken",
			 "verificationSubmittedAt","watermarkVersion","watermarkedAt","updatedAt")
			 SELECT ${receipt.assetId},'USER',${receipt.context.ownerId},'OUTPUT','VERIFYING',
			 ${receipt.context.guest ? "GUEST_TRIAL" : "ACCOUNT"}::"MediaRetentionClass",${job.guestExpiresAt},
			 ${key},${receipt.mimeType},${BigInt(input.bytes)},${input.checksum},clock_timestamp(),
			 ${`provider-output:${receipt.context.attemptId}:0`},'legacy',1,${attemptNumber},'seeapi',${receipt.submission.moderationTaskId},
			 ${receipt.submission.ruleVersion},${input.policyVersion},${validUntil},${receipt.submission.idempotency.key},
			 ${new Date(receipt.completion.receivedAt)},${receipt.context.guest ? "ezpic-guest-origin-v1" : null},
			 ${receipt.context.guest ? new Date() : null},clock_timestamp()
			 WHERE (${job.guestExpiresAt}::timestamptz IS NULL OR ${job.guestExpiresAt}::timestamptz > clock_timestamp())
			 AND ${new Date(receipt.context.expiresAt)} > clock_timestamp()
			 AND ${new Date(receipt.approvedAt! + 86_400_000)} > clock_timestamp()
			 ON CONFLICT ("id") DO UPDATE SET "status"='VERIFYING', "byteSize"=EXCLUDED."byteSize", "checksum"=EXCLUDED."checksum",
			 "finalizedAt"=EXCLUDED."finalizedAt", "verificationGeneration"=1, "verificationAttemptCount"=EXCLUDED."verificationAttemptCount",
			 "verificationProvider"=EXCLUDED."verificationProvider", "verificationProviderTaskId"=EXCLUDED."verificationProviderTaskId",
			 "verificationRuleVersion"=EXCLUDED."verificationRuleVersion", "verificationPolicyVersion"=EXCLUDED."verificationPolicyVersion",
			 "verificationValidUntil"=EXCLUDED."verificationValidUntil", "verificationSubmissionToken"=EXCLUDED."verificationSubmissionToken",
			 "verificationSubmissionUncertain"=FALSE,"verificationLeaseToken"=NULL,"verificationLeasedUntil"=NULL,"verificationNextAttemptAt"=NULL,
			 "watermarkVersion"=EXCLUDED."watermarkVersion","watermarkedAt"=EXCLUDED."watermarkedAt","updatedAt"=clock_timestamp()
			 WHERE "media_asset"."status"='VERIFYING' AND "media_asset"."deletedAt" IS NULL
			 AND "media_asset"."verificationGeneration"<=1
			 RETURNING "id"
			), origin AS (
			 INSERT INTO "media_output_origin" ("assetId","url") SELECT "id",${receipt.completion.outputUrl} FROM asset
			 ON CONFLICT ("assetId") DO NOTHING RETURNING "assetId"
			), evidence AS (
			 INSERT INTO "asset_moderation_result" ("id","assetId","assetChecksum","verificationGeneration","attemptNumber",
			 "evidenceKind","provider","providerTaskId","ruleVersion","policyVersion","status","reasonCode","categories","rawEnvelope","validUntil")
			 SELECT gen_random_uuid()::text,"id",${input.checksum},1,${attemptNumber},'OUTPUT','seeapi',${receipt.submission.moderationTaskId},
			 ${receipt.submission.ruleVersion},${input.policyVersion},'APPROVED',${receipt.decision!.reasonCode},'{}'::jsonb,
			 ${JSON.stringify({ source: "provider-url-review-v1", reviewInput: receipt.reviewInput, reviewedUrl: receipt.completion.outputUrl, decision: receipt.decision, ...(prior ? { priorReview: prior } : {}) })}::jsonb,${validUntil} FROM asset RETURNING "assetId"
			), binding AS (
			 INSERT INTO "generation_job_asset" ("id","jobId","assetId","assetChecksum","role","position")
			 SELECT gen_random_uuid()::text,${receipt.context.jobId},"id",${input.checksum},'OUTPUT',0 FROM asset
			 ON CONFLICT ("jobId","assetId","role") DO UPDATE SET "assetChecksum"=EXCLUDED."assetChecksum" RETURNING "assetId"
			), archive AS (
			 INSERT INTO "outbox_event" ("id","dedupeKey","eventType","aggregateType","aggregateId","payload")
			 SELECT gen_random_uuid()::text,${`provider-original-archive:${receipt.assetId}:0`},'MEDIA_OUTPUT_ARCHIVE','MEDIA_ASSET',"id",
			 ${JSON.stringify({ assetId: receipt.assetId })}::jsonb FROM asset ON CONFLICT ("dedupeKey") DO NOTHING RETURNING "id"
			), job_fence AS (UPDATE "generation_job" SET "updatedAt"=clock_timestamp() WHERE "id"=${receipt.context.jobId} AND EXISTS(SELECT 1 FROM asset))
			 SELECT (SELECT id FROM archive) AS "archiveEventId" FROM asset`;
		if (!written) return null;
		// The existing READY trigger must observe the evidence from a previous
		// statement. Keep this last transition in the same transaction, off delivery.
		await tx.$executeRaw`UPDATE "media_asset" SET "status"='READY',"updatedAt"=clock_timestamp() WHERE "id"=${receipt.assetId}`;
		return written;
	}, readCommittedOptions);
}
