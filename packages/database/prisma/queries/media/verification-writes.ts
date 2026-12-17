import { MODERATION_RETRYABLE_ERROR_CODES, TEMPORARY_REFERENCE_PREFIX } from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import { getRequestSqlDatabase, type SqlExecutor } from "../../client";
import type { MediaDatabaseClient } from "./types";
import { canSealImage, sealedImageDigest } from "./upload-proof";
import type { MediaVerificationClaimAsset } from "./verification-projections";

/** Stop an unsent job and consume only the unused dispatch already locked
 * by readVerificationJobs. The caller writes settlement in the same transaction. */
export async function stopJobForRejectedInput(
	tx: SqlExecutor,
	job: { id: string; version: number },
	dispatchId: string | null,
	failureCode = "INPUT_REVERIFICATION_FAILED",
) {
	const [result] = await tx.$queryRaw<{ stopped: boolean; consumed: boolean }[]>`
		WITH stopped AS (
			UPDATE generation_job SET status='FINALIZING', "failureCode"=${failureCode},
				version=version+1,"updatedAt"=clock_timestamp()
			WHERE id=${job.id} AND version=${job.version} AND "executionEngine"='legacy'
				AND status IN ('RESERVED','DISPATCH_QUEUED')
			RETURNING id
		), consumed AS (
			UPDATE outbox_event e SET status='PROCESSED', "processedAt"=clock_timestamp()
			FROM stopped WHERE e.id=${dispatchId} AND e."aggregateId"=stopped.id
				AND e."eventType"='GENERATION_DISPATCH' AND e.status='PENDING' AND e.attempts=0
			RETURNING e.id
		)
		SELECT EXISTS(SELECT FROM stopped) AS stopped, EXISTS(SELECT FROM consumed) AS consumed`;
	if (!result || (result.stopped && dispatchId && !result.consumed))
		throw new Error("VERIFICATION_DISPATCH_CHANGED");
	return result.stopped;
}

/** Collect the actual due time and identity after an insert or dedupe race.
 * Never move a delayed event earlier or return a speculative event ID. */
export async function enqueueImageContinuation(
	tx: SqlExecutor,
	intent: {
		eventType: "GENERATION_SETTLE" | "GENERATION_DISPATCH" | "GENERATION_FINALIZE_RETRY";
		jobId: string;
		version: number;
		dedupeKey: string;
	},
	collector?: Array<{ id: string; availableAt: Date }>,
) {
	const { jobId, version, eventType, dedupeKey } = intent;
	const [inserted] = await tx.$queryRaw<Array<{ id: string; availableAt: Date }>>`
		INSERT INTO outbox_event(id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
		VALUES(gen_random_uuid()::text,${eventType},'GENERATION_JOB',${jobId},${dedupeKey},${JSON.stringify({ jobId, version })}::jsonb)
		ON CONFLICT ("dedupeKey") DO NOTHING RETURNING id,"availableAt"`;
	if (collector) {
		// ReadCommitted needs a separate snapshot when the winner was concurrent.
		const event =
			inserted ??
			(
				await tx.$queryRaw<Array<{ id: string; availableAt: Date }>>`
			SELECT id,"availableAt" FROM outbox_event WHERE "dedupeKey"=${dedupeKey}
				AND "eventType"=${eventType} AND "aggregateType"='GENERATION_JOB' AND "aggregateId"=${jobId}
				AND payload->>'jobId'=${jobId} AND status IN ('PENDING','LEASED')`
			)[0];
		if (event) collector.push(event);
	}
	return !!inserted;
}

export type VerificationEvidence = {
	assetId: string;
	assetChecksum: string | null;
	verificationGeneration: number;
	attemptNumber: number;
	evidenceKind: "INPUT" | "OUTPUT";
	provider: string;
	providerTaskId: string | null;
	ruleVersion: string;
	policyVersion: string;
	status: "PENDING" | "APPROVED" | "REJECTED" | "REVIEW" | "ERROR";
	reasonCode: string;
	rawEnvelope: Prisma.InputJsonValue;
	scores?: Record<string, number>;
	validUntil?: Date | null;
};

type Claim = Pick<
	MediaVerificationClaimAsset,
	| "id"
	| "kind"
	| "retentionClass"
	| "objectKey"
	| "mimeType"
	| "byteSize"
	| "checksum"
	| "storageEtag"
	| "storageVersionId"
	| "finalizedAt"
	| "verificationProviderTaskId"
	| "verificationSubmissionToken"
	| "verificationSubmissionUncertain"
	| "verificationCallbackReceivedAt"
>;

/** The verification lock protects this generation. Only return the material the
 * verifier needs, from the row actually leased. */
export async function leaseVerificationAttempt(
	tx: SqlExecutor,
	asset: MediaVerificationClaimAsset,
	input: {
		provider: string;
		ruleVersion: string;
		policyVersion: string;
		leaseToken: string;
		leasedUntil: Date;
		deadlineAt: Date;
	},
) {
	const [claimed] = await tx.$queryRaw<Array<Claim & { sealedImage: boolean }>>`
		UPDATE media_asset asset SET "verificationGeneration"=GREATEST("verificationGeneration",1),
			"verificationAttemptCount"="verificationAttemptCount"+1,
			"verificationProvider"=${input.provider},"verificationRuleVersion"=${input.ruleVersion},
			"verificationPolicyVersion"=${input.policyVersion},"verificationLeaseToken"=${input.leaseToken},
			"verificationLeasedUntil"=${input.leasedUntil},"verificationDeadlineAt"=${input.deadlineAt},
			"verificationNextAttemptAt"=NULL,"verificationExhaustedAt"=NULL,
			"verificationLastErrorCode"=NULL,"updatedAt"=clock_timestamp()
		WHERE id=${asset.id} AND "verificationEngine"='legacy' AND status='VERIFYING' AND "deletedAt" IS NULL
			AND "verificationGeneration"=${asset.verificationGeneration} AND "verificationAttemptCount"=${asset.verificationAttemptCount}
			AND "verificationLeaseToken" IS NULL
			AND "verificationProviderTaskId" IS NOT DISTINCT FROM ${asset.verificationProviderTaskId}
		RETURNING id,kind,"retentionClass","objectKey","mimeType","byteSize",checksum,"storageEtag","storageVersionId",
			"finalizedAt","verificationProviderTaskId","verificationSubmissionToken","verificationSubmissionUncertain",
			"verificationCallbackReceivedAt",
			CASE WHEN ${canSealImage} AND NOT starts_with(asset."objectKey",${TEMPORARY_REFERENCE_PREFIX}) THEN EXISTS (
				SELECT 1 FROM audit_log l WHERE l."targetType"='MEDIA_ASSET' AND l."targetId"=asset.id
					AND l."actorUserId"=asset."ownerId" AND l.action='MEDIA_UPLOAD_COMPLETED'
					AND l.metadata->>'sealedImage'=${sealedImageDigest}
			) ELSE false END AS "sealedImage"`;
	if (!claimed) throw new Error("VERIFICATION_CLAIM_CHANGED");
	return claimed;
}

/** Non-immutable inputs must persist the checked identity before the detector call. */
export async function recordVerificationInspection(
	database: MediaDatabaseClient,
	claim: { assetId: string; generation: number; leaseToken: string },
	identity: Pick<Claim, "checksum" | "storageEtag" | "storageVersionId" | "finalizedAt">,
) {
	const count = await getRequestSqlDatabase(database).$executeRaw`
		UPDATE media_asset SET checksum=${identity.checksum},"storageEtag"=${identity.storageEtag},
			"storageVersionId"=${identity.storageVersionId},"finalizedAt"=${identity.finalizedAt},"updatedAt"=clock_timestamp()
		WHERE id=${claim.assetId} AND "verificationEngine"='legacy' AND status='VERIFYING' AND "deletedAt" IS NULL
			AND "verificationGeneration"=${claim.generation} AND "verificationLeaseToken"=${claim.leaseToken}
			AND "verificationLeasedUntil">clock_timestamp()`;
	return count === 1;
}

function evidenceInsert(input: VerificationEvidence) {
	const { assetChecksum, reasonCode, scores } = input;
	const checksum = assetChecksum && /^[a-f0-9]{64}$/i.test(assetChecksum) ? assetChecksum : null;
	return Prisma.sql`
		INSERT INTO asset_moderation_result (
			id,"assetId","assetChecksum","verificationGeneration","attemptNumber","evidenceKind",
			provider,"providerTaskId","ruleVersion","policyVersion",status,"reasonCode",categories,"rawEnvelope","validUntil"
		) VALUES (
			gen_random_uuid()::text,${input.assetId},${checksum},${input.verificationGeneration},${input.attemptNumber},
			${input.evidenceKind}::"MediaAssetKind",${input.provider},${input.providerTaskId},${input.ruleVersion},${input.policyVersion},
			${input.status}::"ModerationStatus",${reasonCode},${JSON.stringify({ reasonCode, ...(scores ? { scores } : {}) })}::jsonb,
			${JSON.stringify(input.rawEnvelope)}::jsonb,${input.validUntil ?? null}
		) ON CONFLICT ("assetId","verificationGeneration","attemptNumber") DO NOTHING`;
}

/** Failure and audit records never replace an earlier proof. */
export async function appendVerificationEvidence(
	tx: SqlExecutor,
	input: VerificationEvidence,
): Promise<void> {
	await tx.$executeRaw(evidenceInsert(input));
}

/** The statement snapshot contains earlier evidence only. Count the insert via
 * RETURNING so a replay under the same attempt cannot consume another retry. */
export async function appendVerificationFailure(
	tx: SqlExecutor,
	input: VerificationEvidence,
	processingDeadlineExpired: boolean,
) {
	if (input.status !== "ERROR") throw new Error("VERIFICATION_ERROR_EVIDENCE_REQUIRED");
	const [counts] = await tx.$queryRaw<Array<{ total: number; retryable: number }>>`
		WITH inserted AS (${evidenceInsert(input)} RETURNING status,"reasonCode"), history AS (
			SELECT status,"reasonCode" FROM asset_moderation_result
			WHERE "assetId"=${input.assetId} AND "verificationGeneration"=${input.verificationGeneration}
			UNION ALL SELECT status,"reasonCode" FROM inserted
		)
		SELECT count(*) FILTER (WHERE status='ERROR')::int AS total,
			count(*) FILTER (WHERE (status='ERROR' AND "reasonCode"=ANY(${[...MODERATION_RETRYABLE_ERROR_CODES]}::text[]))
				OR (${processingDeadlineExpired} AND status='PENDING' AND "reasonCode"='IMAGE_PROCESSING'))::int AS retryable
		FROM history`;
	if (!counts || !Number.isSafeInteger(counts.total) || !Number.isSafeInteger(counts.retryable))
		throw new Error("VERIFICATION_FAILURE_COUNT_MISSING");
	return counts;
}

type Decision =
	| {
			kind: "verdict";
			storageEtag: string | null;
			storageVersionId: string | null;
			finalizedAt: Date;
	  }
	| { kind: "poll"; retryAt: Date; mimeType: string; now: Date };

/** A claim may publish a verdict or release for the next query only when its
 * own immutable proof was inserted. A stale writer rolls back the whole unit.
 * No provider request is made inside this transaction. */
export async function commitVerificationAttempt(
	tx: SqlExecutor,
	proof: VerificationEvidence,
	leaseToken: string,
	decision: Decision,
) {
	const { assetId, verificationGeneration: generation } = proof;
	const approved = proof.status === "APPROVED";
	const pending = decision.kind === "poll";
	if (
		pending
			? proof.status !== "PENDING"
			: !["APPROVED", "REVIEW", "REJECTED"].includes(proof.status)
	)
		throw new Error("VERIFICATION_DECISION_INVALID");
	const update =
		decision.kind === "poll"
			? Prisma.sql`"verificationNextAttemptAt"=${decision.retryAt}`
			: Prisma.sql`status=${approved ? "READY" : "QUARANTINED"}::"MediaAssetStatus",checksum=${proof.assetChecksum},
			"storageEtag"=${decision.storageEtag}, "storageVersionId"=${decision.storageVersionId},"finalizedAt"=${decision.finalizedAt},
			"verificationNextAttemptAt"=NULL,"verificationValidUntil"=${proof.validUntil ?? null},"verificationSubmissionUncertain"=false`;
	const key = `media-asset-verify:${assetId}:g${generation}:poll`;
	// The asset owns the next query time. Immediate delivery uses the database default.
	const poll =
		decision.kind === "poll"
			? Prisma.sql`, inserted AS (
		INSERT INTO outbox_event(id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
		SELECT gen_random_uuid()::text,'MEDIA_ASSET_VERIFY','MEDIA_ASSET',id,${key},${JSON.stringify({
			assetId,
			...(["image/gif", "image/svg+xml"].includes(decision.mimeType)
				? { requiresGeneratedImageProcessing: true }
				: {}),
			...(proof.evidenceKind === "OUTPUT" ? { originalDueAt: decision.now.getTime() } : {}),
		})}::jsonb FROM changed
		ON CONFLICT ("dedupeKey") DO NOTHING RETURNING id
	)
	SELECT inserted.id IS NOT NULL AS inserted, COALESCE(inserted.id,(
		SELECT id FROM outbox_event WHERE "dedupeKey"=${key} AND "aggregateId"=changed.id
			AND "aggregateType"='MEDIA_ASSET' AND "eventType"='MEDIA_ASSET_VERIFY'
	)) AS "eventId" FROM changed LEFT JOIN inserted ON true`
			: Prisma.sql`SELECT false AS inserted,NULL::text AS "eventId",
				CASE WHEN kind='INPUT' AND "retentionClass"='GUEST_TRIAL' AND "verificationGeneration"=1
					THEN NOT EXISTS (SELECT 1 FROM generation_job_asset b WHERE b."assetId"=changed.id)
					ELSE false END AS "unboundGuestInput"
				FROM changed`;
	const [row] = await tx.$queryRaw<
		Array<{ inserted: boolean; eventId: string | null; unboundGuestInput?: boolean }>
	>`
		-- The lease must still be live after waiting on the asset row.
		WITH locked AS MATERIALIZED (
			SELECT id,"verificationLeasedUntil" FROM media_asset
			WHERE id=${assetId} AND "verificationEngine"='legacy' AND status='VERIFYING' AND "deletedAt" IS NULL
				AND "verificationGeneration"=${generation} AND "verificationAttemptCount"=${proof.attemptNumber}
				AND "verificationLeaseToken"=${leaseToken} AND "verificationProviderTaskId" IS NOT DISTINCT FROM ${proof.providerTaskId}
				AND kind=${proof.evidenceKind}::"MediaAssetKind" AND "verificationProvider"=${proof.provider}
				AND "verificationRuleVersion"=${proof.ruleVersion} AND "verificationPolicyVersion"=${proof.policyVersion}
				AND (kind<>'INPUT' OR NOT ${approved || pending} OR checksum IS NOT DISTINCT FROM ${proof.assetChecksum})
			FOR NO KEY UPDATE
		), evidence AS (${evidenceInsert(proof)} RETURNING "assetId"), changed AS (
			UPDATE media_asset a SET ${update},"verificationLeaseToken"=NULL,"verificationLeasedUntil"=NULL,
				"verificationExhaustedAt"=NULL,"verificationLastErrorCode"=${approved ? null : proof.reasonCode},"updatedAt"=clock_timestamp()
			FROM evidence e JOIN locked l ON l.id=e."assetId"
			WHERE a.id=l.id AND l."verificationLeasedUntil">clock_timestamp()
			RETURNING a.id,a.kind,a."retentionClass",a."verificationGeneration"
		) ${poll}`;
	if (!row || (pending && !row.eventId)) throw new Error("VERIFICATION_COMMIT_CHANGED");
	return row;
}
