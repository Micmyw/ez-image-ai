import { isImageAutomaticDeletionEnabled } from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import { releaseCreditsInTransaction, reserveCreditsInTransaction } from "./credits";
import {
	guestAssetCleanupAllowed,
	guestAssetCleanupEvents,
	type GuestCleanupAsset,
	type GuestCleanupSession,
} from "./guest-asset-cleanup";
import { ACTIVE_GENERATION_JOB_STATUSES } from "./state-machine";
import {
	type MediaMutation,
	type MediaTransactionClient,
	ModelTransactionRequired,
	runMediaMutation,
} from "./types";

export interface GuestQueueEstimateInput {
	now: Date;
	queueDepth: number;
	queueCapacity: number;
	serviceTimeMs: number;
	immutableExpiry: Date;
}

export function deriveGuestQueueEstimate(input: GuestQueueEstimateInput): {
	projectedDispatchAt: Date;
	estimateExpiresAt: Date;
} | null {
	if (
		Number.isNaN(input.now.getTime()) ||
		Number.isNaN(input.immutableExpiry.getTime()) ||
		!Number.isSafeInteger(input.queueDepth) ||
		input.queueDepth < 0 ||
		!Number.isSafeInteger(input.queueCapacity) ||
		input.queueCapacity <= 0 ||
		!Number.isSafeInteger(input.serviceTimeMs) ||
		input.serviceTimeMs <= 0
	) {
		throw new Error("GUEST_QUEUE_ESTIMATE_INVALID");
	}
	const waves = Math.ceil(input.queueDepth / input.queueCapacity);
	const queueDelayMs = waves * input.serviceTimeMs;
	if (!Number.isSafeInteger(queueDelayMs)) throw new Error("GUEST_QUEUE_ESTIMATE_INVALID");
	const projectedDispatchAt = new Date(input.now.getTime() + queueDelayMs);
	if (projectedDispatchAt.getTime() >= input.immutableExpiry.getTime()) return null;
	return {
		projectedDispatchAt,
		estimateExpiresAt: new Date(
			Math.min(
				projectedDispatchAt.getTime() + input.serviceTimeMs,
				input.immutableExpiry.getTime(),
			),
		),
	};
}

export interface ExpireGuestMediaInput {
	now: Date;
	limit: number;
}

export interface ExpireGuestMediaResult {
	expiredAssets: number;
	expiredJobs: number;
	cleanupEvents: number;
	removedAnonymousUsers: number;
}

function cleanupModels(tx: MediaMutation) {
	if (!("generationJob" in tx)) throw new ModelTransactionRequired();
	return tx;
}

export async function expireGuestMediaTransaction(
	input: ExpireGuestMediaInput,
	client: MediaTransactionClient,
): Promise<ExpireGuestMediaResult> {
	assertExpiryInput(input);
	// Most runs only expire rate counters or session evidence. Reuse the
	// request connection until a row needs model operations. runMediaMutation
	// can switch to those operations only after a confirmed rollback.
	return runMediaMutation(client, async (tx) => {
		const assetResult = await expireDueGuestAssets(input, tx);
		const expiredJobs = await expireUndispatchedGuestJobs(input, tx);
		const removedAnonymousUsers = await removeExpiredGuestPrincipals(input, tx);
		return {
			expiredAssets: assetResult.expiredAssets,
			expiredJobs,
			cleanupEvents: assetResult.cleanupEvents,
			removedAnonymousUsers,
		};
	});
}

// Scheduled probes use the very same cutoffs and exclusions as the locked writes.
// An expired anonymous marker alone is not actionable while its owner is retained.
function dueGuestAssets(now: Date, autoDelete: boolean) {
	return Prisma.sql`"retentionClass"='GUEST_TRIAL'
			  AND ${guestAssetCleanupAllowed(autoDelete)}
			  AND "deleteAfter" <= ${now}
			  AND (status <> 'DELETED' OR "deletedAt" IS NULL)`;
}

function dueGuestJobs(now: Date) {
	return Prisma.sql`SELECT job."id"
		FROM "generation_job" job
		JOIN "guest_media_trial" trial ON trial."id" = job."guestTrialId"
		LEFT JOIN "media_asset" asset ON asset."id" = trial."sourceAssetId"
		WHERE job."serviceClass" = 'GUEST_SLOW'::"GenerationServiceClass"
		  AND job."executionEngine" = 'legacy' AND trial."currentJobId"=job.id
		  AND trial."consumedJobId" IS NULL AND trial."providerBoundaryAt" IS NULL AND trial."riskState"='HELD'
		  AND job."status" IN ('RESERVED'::"GenerationJobStatus", 'DISPATCH_QUEUED'::"GenerationJobStatus")
		  AND (trial."expiresAt" <= ${now} OR asset."id" IS NULL
		       OR asset."deleteAfter" <= ${now} OR asset."deletedAt" IS NOT NULL
		       OR asset."status" IN ('DELETED'::"MediaAssetStatus", 'QUARANTINED'::"MediaAssetStatus", 'VERIFICATION_FAILED'::"MediaAssetStatus"))
		  AND NOT EXISTS (
			SELECT 1 FROM "generation_attempt" attempt WHERE attempt."jobId" = job."id"
		  )`;
}

// Better Auth stores session timestamps in UTC without a time zone. Bind an
// instant before comparing so a non-UTC pg client cannot advance the cutoff.
function sessionCutoff(now: Date) {
	return Prisma.sql`(${now}::timestamptz AT TIME ZONE 'UTC')`;
}

function dueGuestOwners(now: Date) {
	// Only a deleted asset with no outstanding cleanup releases its owner.
	// Start with the expired identities, excluding retained sources as a set.
	const deleted = Prisma.sql`asset.status='DELETED' AND asset."deletedAt" IS NOT NULL`;
	const retained = Prisma.sql`asset.id IS NULL OR EXISTS (
		SELECT 1 FROM outbox_event cleanup
		WHERE cleanup."aggregateId"=asset.id
			AND cleanup."eventType" IN ('MEDIA_OBJECT_DELETE','MEDIA_MULTIPART_ABORT','MEDIA_UPLOAD_CLEANUP')
			-- Match the status index even when almost all events are processed.
			AND cleanup.status IN ('PENDING','LEASED','DEAD_LETTER')
	)`;
	return Prisma.sql`SELECT candidate.id FROM "user" candidate
		WHERE candidate."isAnonymous" AND candidate.id IN (
			SELECT "ownerId" FROM guest_session_bootstrap WHERE "expiresAt"<=${now} AND "ownerId" IS NOT NULL
			UNION ALL SELECT "ownerId" FROM guest_media_trial WHERE "expiresAt"<=${now} AND "ownerId" IS NOT NULL
			UNION ALL SELECT "anonymousOwnerId" FROM guest_link_intent WHERE "expiresAt"<=${now}
			EXCEPT
			SELECT t."ownerId" FROM guest_media_trial t
			LEFT JOIN media_asset asset ON asset.id=t."sourceAssetId" AND ${deleted}
			WHERE t."ownerId" IS NOT NULL AND t."sourceAssetId" IS NOT NULL AND (${retained})
		)
		AND NOT EXISTS (SELECT FROM "session" WHERE "userId"=candidate.id AND "expiresAt">${sessionCutoff(now)})
		AND NOT EXISTS (SELECT FROM guest_session_bootstrap WHERE "ownerId"=candidate.id AND "expiresAt">${now})
		AND NOT EXISTS (SELECT FROM guest_link_intent WHERE "anonymousOwnerId"=candidate.id AND "expiresAt">${now})
		AND NOT EXISTS (SELECT FROM guest_media_trial WHERE "ownerId"=candidate.id AND "expiresAt">${now})
		AND NOT EXISTS (
			SELECT FROM guest_media_trial t
			JOIN generation_job j ON j."guestTrialId"=t.id
			JOIN generation_job_asset b ON b."jobId"=j.id
			LEFT JOIN media_asset asset ON asset.id=b."assetId" AND ${deleted}
			WHERE t."ownerId"=candidate.id AND (${retained})
		)`;
}

function dueGuestRecords(now: Date, ids: string[]) {
	return {
		expired: Prisma.sql`"expiresAt" <= ${now}`,
		link: Prisma.sql`i."expiresAt" <= ${now}
			  AND (i."anonymousOwnerId"=ANY(${ids}::text[]) OR EXISTS (
				SELECT 1 FROM "user" u WHERE u.id=i."anonymousOwnerId" AND u."isAnonymous"=false))`,
		bootstrap: Prisma.sql`b."expiresAt" <= ${now}
			  AND (b."ownerId"=ANY(${ids}::text[]) OR EXISTS (
				SELECT 1 FROM "user" u WHERE u.id=b."ownerId" AND u."isAnonymous"=false)
				OR (b."ownerId" IS NULL AND (b."principalLeaseExpiresAt" IS NULL OR b."principalLeaseExpiresAt" <= ${now})))`,
		session: Prisma.sql`s."userId"=u.id AND u."isAnonymous" AND s."expiresAt" <= ${sessionCutoff(now)}`,
		evidence: Prisma.sql`"abuseEvidenceDeletedAt" IS NULL AND "abuseEvidenceExpiresAt" <= ${now}`,
	};
}

export function guestExpiryPending(now: Date, autoDelete: boolean) {
	const due = dueGuestRecords(now, []);
	return Prisma.sql`
		EXISTS (SELECT 1 FROM media_asset asset WHERE ${dueGuestAssets(now, autoDelete)})
		OR EXISTS (${dueGuestJobs(now)})
		OR EXISTS (SELECT 1 FROM guest_media_trial WHERE ${due.evidence})
		OR EXISTS (SELECT 1 FROM guest_result_access_grant WHERE ${due.expired})
		OR EXISTS (SELECT 1 FROM guest_abuse_bucket WHERE ${due.expired})
		OR EXISTS (SELECT 1 FROM guest_risk_budget_bucket WHERE ${due.expired})
		OR EXISTS (SELECT 1 FROM "session" s, "user" u WHERE ${due.session})
		OR EXISTS (SELECT 1 FROM guest_link_intent i WHERE ${due.link})
		OR EXISTS (SELECT 1 FROM guest_session_bootstrap b WHERE ${due.bootstrap})
		OR EXISTS (${dueGuestOwners(now)})`;
}

async function expireDueGuestAssets(
	input: ExpireGuestMediaInput,
	tx: MediaMutation,
): Promise<{ expiredAssets: number; cleanupEvents: number }> {
	// Keep the old staging keys in the locked projection. Cleanups and the
	// tombstones commit together even when multiple sweepers share the batch.
	const due = await tx.$queryRaw<GuestCleanupAsset[]>`
		WITH due AS MATERIALIZED (
			SELECT id,kind,"objectKey","outputStagingObjectKey","outputPromotionMultipartUploadId"
			FROM media_asset asset
			WHERE ${dueGuestAssets(input.now, isImageAutomaticDeletionEnabled())}
			ORDER BY "deleteAfter","createdAt",id
			FOR UPDATE SKIP LOCKED LIMIT ${input.limit}
		)
		UPDATE media_asset AS asset SET status='DELETED',"deletedAt"=coalesce(asset."deletedAt",${input.now}),
			"verificationValidUntil"=NULL,"verificationNextAttemptAt"=NULL,"verificationLeaseToken"=NULL,
			"verificationLeasedUntil"=NULL,"outputTransferToken"=NULL,"outputTransferLeaseExpiresAt"=NULL,
			"outputStagingObjectKey"=NULL,"outputPromotionMultipartUploadId"=NULL,"updatedAt"=clock_timestamp()
		FROM due WHERE asset.id=due.id RETURNING due.*`;
	if (!due.length) return { expiredAssets: 0, cleanupEvents: 0 };
	const events = cleanupModels(tx).outboxEvent;

	// Read sessions after taking the asset locks, using a fresh snapshot.
	const sessions = await tx.$queryRaw<GuestCleanupSession[]>`
		SELECT DISTINCT ON ("assetId") id,"assetId","stagingObjectKey","multipartUploadId","promotionMultipartUploadId"
		FROM media_upload_session WHERE "assetId"=ANY(${due.map((asset) => asset.id)}::text[])
		ORDER BY "assetId","createdAt",id`;
	const byAsset = new Map(sessions.map((session) => [session.assetId, session]));
	const queued = await events.createMany({
		data: due.flatMap((asset) => guestAssetCleanupEvents(asset, byAsset.get(asset.id), input.now)),
		skipDuplicates: true,
	});
	return { expiredAssets: due.length, cleanupEvents: queued.count };
}

async function expireUndispatchedGuestJobs(
	input: ExpireGuestMediaInput,
	tx: MediaMutation,
): Promise<number> {
	const due = await tx.$queryRaw<Array<{ id: string }>>`
		${dueGuestJobs(input.now)}
		ORDER BY job."createdAt" ASC, job."id" ASC
		FOR UPDATE OF job, trial SKIP LOCKED
		LIMIT ${input.limit}
	`;
	let expired = 0;
	for (const { id } of due) {
		const result = await expireGuestJobBeforeProvider(
			{ jobId: id, now: input.now, createReplacement: false },
			cleanupModels(tx),
		);
		if (result.outcome !== "SKIPPED") expired += 1;
	}
	return expired;
}

type ExpiringJob = {
	id: string;
	trialId: string;
	expiresAt: Date;
	projectedDispatchAt: Date;
	estimateExpiresAt: Date;
	reservationId: string | null;
	accountId: string | null;
	creditsReserved: bigint;
	replace: boolean;
};

export async function expireGuestJobBeforeProvider(
	input: {
		jobId: string;
		now: Date;
		createReplacement?: boolean;
		queueCapacity?: number;
		serviceTimeMs?: number;
	},
	tx: Prisma.TransactionClient,
): Promise<
	{ outcome: "SKIPPED" } | { outcome: "EXPIRED"; jobId: string; replacementJobId?: string }
> {
	// A send (even one without a confirmed task ID) fences both release and
	// replacement. Do not fetch prompt, price, bindings or attempt payloads here.
	const [job] = await tx.$queryRaw<ExpiringJob[]>`
		SELECT j.id,t.id AS "trialId",t."expiresAt",t."projectedDispatchAt",t."estimateExpiresAt",
			r.id AS "reservationId",a.id AS "accountId",j."creditsReserved",
			(${input.createReplacement !== false} AND t."replacementCount"=0 AND t."expiresAt" > ${input.now}
				AND t."linkedAt" IS NULL AND NOT EXISTS (
					SELECT 1 FROM guest_link_intent i WHERE i."trialId"=t.id AND i.state <> 'NONE')) AS replace
		FROM generation_job j JOIN guest_media_trial t ON t.id=j."guestTrialId" AND t."ownerId"=j."ownerId"
		LEFT JOIN credit_reservation r ON r."jobId"=j.id AND r.status='ACTIVE'
		LEFT JOIN credit_account a ON a.id=r."accountId" AND a."ownerType"='USER' AND a."ownerId"=j."ownerId"
		WHERE j.id=${input.jobId} AND j."ownerType"='USER' AND j."executionEngine"='legacy'
			AND j."serviceClass"='GUEST_SLOW' AND j.status IN ('RESERVED','DISPATCH_QUEUED')
			AND t."currentJobId"=j.id AND t."consumedJobId" IS NULL AND t."providerBoundaryAt" IS NULL
			AND t."riskState"='HELD' AND NOT EXISTS (SELECT 1 FROM generation_attempt WHERE "jobId"=j.id)
		FOR UPDATE OF j,t`;
	if (!job) return { outcome: "SKIPPED" };
	if (!job.reservationId || !job.accountId) throw new Error("GUEST_RESERVATION_UNAVAILABLE");
	await releaseCreditsInTransaction(
		{
			reservationId: job.reservationId,
			referenceKey: `guest-job:${job.id}:queue-expired:release`,
		},
		tx,
	);
	await tx.generationJob.update({
		where: { id: job.id },
		data: {
			status: "FAILED",
			failureCode: "GUEST_QUEUE_EXPIRED",
			terminalAt: input.now,
			version: { increment: 1 },
		},
		select: { id: true },
	});

	if (job.replace) {
		// Keep the same trial and risk hold. The new job still passes dispatch checks.
		const replacementJobId = await createGuestReplacement(job, input, tx);
		await reserveCreditsInTransaction(
			{
				accountId: job.accountId,
				jobId: replacementJobId,
				amount: job.creditsReserved,
				referenceKey: `job:${replacementJobId}:reserve`,
			},
			tx,
		);
		return { outcome: "EXPIRED", jobId: job.id, replacementJobId };
	}
	const released = await tx.$executeRaw`
		WITH released AS (
			UPDATE guest_risk_budget_bucket b SET "reservedMicros"=b."reservedMicros"-t."frozenQuotedRiskMicros",
				version=b.version+1,"updatedAt"=clock_timestamp()
			FROM guest_media_trial t WHERE t.id=${job.trialId} AND t."currentJobId"=${job.id} AND t."riskState"='HELD'
				AND b."promotionPeriod"=t."promotionPeriod" AND b."subjectHash"='global'
				AND b."reservedMicros">=t."frozenQuotedRiskMicros" RETURNING t.id
		)
		UPDATE guest_media_trial t SET "currentJobId"=NULL,"riskState"='RELEASED',"terminalAt"=${input.now},
			eligibility=(CASE WHEN t."expiresAt" <= ${input.now} THEN 'EXPIRED' ELSE 'AVAILABLE' END)::"GuestTrialEligibility",
			"updatedAt"=clock_timestamp() FROM released WHERE t.id=released.id`;
	if (released !== 1) throw new Error("GUEST_RISK_RESERVATION_UNAVAILABLE");
	return { outcome: "EXPIRED", jobId: job.id };
}

async function createGuestReplacement(
	job: ExpiringJob,
	input: { now: Date; queueCapacity?: number; serviceTimeMs?: number },
	tx: Prisma.TransactionClient,
) {
	const queueDepth = await tx.generationJob.count({
		where: { serviceClass: "GUEST_SLOW", status: { in: [...ACTIVE_GENERATION_JOB_STATUSES] } },
	});
	const estimate = deriveGuestQueueEstimate({
		now: input.now,
		queueDepth,
		queueCapacity: input.queueCapacity ?? 1,
		serviceTimeMs:
			input.serviceTimeMs ??
			Math.max(1, job.estimateExpiresAt.getTime() - job.projectedDispatchAt.getTime()),
		immutableExpiry: job.expiresAt,
	}) ?? { projectedDispatchAt: input.now, estimateExpiresAt: job.expiresAt };
	// Copy the frozen snapshots in PostgreSQL. Only the new job ID crosses the wire.
	const [replacement] = await tx.$queryRaw<Array<{ id: string }>>`
		WITH quote AS (
			INSERT INTO generation_quote (id,"ownerType","ownerId","submittedByUserId","productKey","catalogVersion",
				"pricingVersion",credits,"costMicros","inputSnapshot","pricingSnapshot","moderationDecision",
				"moderationProvider","moderationRuleVersion","moderationReasonCode","inputFingerprint","expiresAt")
			SELECT gen_random_uuid()::text,q."ownerType",q."ownerId",q."submittedByUserId",q."productKey",q."catalogVersion",
				q."pricingVersion",q.credits,q."costMicros",q."inputSnapshot",q."pricingSnapshot",q."moderationDecision",
				q."moderationProvider",q."moderationRuleVersion",q."moderationReasonCode",q."inputFingerprint",${job.expiresAt}
			FROM generation_quote q JOIN generation_job j ON j."quoteId"=q.id WHERE j.id=${job.id} RETURNING id
		), replacement AS (
			INSERT INTO generation_job (id,"ownerType","ownerId","submittedByUserId","quoteId","idempotencyKey",
				"productKey","catalogVersion","pricingVersion","creditsReserved","inputSnapshot","pricingSnapshot",
				"serviceClass",status,"guestTrialId","updatedAt")
			SELECT gen_random_uuid()::text,j."ownerType",j."ownerId",j."submittedByUserId",q.id,j."idempotencyKey"||':replacement-1',
				j."productKey",j."catalogVersion",j."pricingVersion",j."creditsReserved",j."inputSnapshot",j."pricingSnapshot",
				'GUEST_SLOW','DISPATCH_QUEUED',j."guestTrialId",clock_timestamp()
			FROM generation_job j CROSS JOIN quote q WHERE j.id=${job.id} RETURNING id,version
		), binding AS (
			INSERT INTO generation_job_asset (id,"jobId","assetId","assetChecksum",role,position)
			SELECT gen_random_uuid()::text,r.id,b."assetId",b."assetChecksum",b.role,b.position
			FROM generation_job_asset b CROSS JOIN replacement r WHERE b."jobId"=${job.id} AND b.role='INPUT'
			RETURNING "jobId"
		), trial AS (
			UPDATE guest_media_trial t SET "replacementCount"=1,"currentJobId"=r.id,eligibility='IN_FLIGHT',
				"projectedDispatchAt"=${estimate.projectedDispatchAt},"estimateExpiresAt"=${estimate.estimateExpiresAt},
				"terminalAt"=NULL,"updatedAt"=clock_timestamp()
			FROM replacement r WHERE t.id=${job.trialId} AND t."currentJobId"=${job.id} AND t."replacementCount"=0
				AND (SELECT count(*) FROM binding)=1 RETURNING r.id,r.version
		)
		INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
		SELECT gen_random_uuid()::text,'GENERATION_DISPATCH','GENERATION_JOB',id,
			'generation-dispatch:'||id||':'||version,jsonb_build_object('jobId',id,'version',version)
		FROM trial RETURNING "aggregateId" AS id`;
	if (!replacement) throw new Error("GUEST_TRIAL_UNAVAILABLE");
	return replacement.id;
}

async function removeExpiredGuestPrincipals(
	input: ExpireGuestMediaInput,
	tx: MediaMutation,
): Promise<number> {
	const ownerCandidates = await tx.$queryRaw<Array<{ id: string }>>`
		${dueGuestOwners(input.now)}
		ORDER BY candidate."createdAt" ASC, candidate."id" ASC
		FOR UPDATE OF candidate SKIP LOCKED
		LIMIT ${input.limit}
	`;

	// Keep expired markers for anonymous owners skipped by LIMIT, a live session,
	// or a competing sweeper. Registered owners no longer need those markers.
	const ids = ownerCandidates.map(({ id }) => id);
	// Request the model before writing anything we would have to roll back.
	const users = ids.length ? cleanupModels(tx).user : null;
	const due = dueGuestRecords(input.now, ids);
	await tx.$executeRaw`
		WITH grants AS (
			DELETE FROM guest_result_access_grant WHERE ${due.expired}
		), links AS (
			DELETE FROM guest_link_intent i WHERE ${due.link}
		), bootstraps AS (
			DELETE FROM guest_session_bootstrap b WHERE ${due.bootstrap}
		), sessions AS (
			DELETE FROM "session" s USING "user" u
			WHERE ${due.session}
		), abuse AS (
			DELETE FROM guest_abuse_bucket WHERE ${due.expired}
		)
		DELETE FROM guest_risk_budget_bucket WHERE ${due.expired}`;

	// A bootstrap deletion can clear a trial FK. Scrub the bounded set in a
	// separate statement, leaving the issuance receipts and financial fields intact.
	await tx.$executeRaw`
		WITH due AS (
			SELECT id FROM guest_media_trial
			WHERE ${due.evidence}
			ORDER BY "abuseEvidenceExpiresAt","createdAt",id
			FOR UPDATE SKIP LOCKED LIMIT ${input.limit}
		)
		UPDATE guest_media_trial t SET "sourceSessionHash"=NULL,"deviceHash"=NULL,"ipHash"=NULL,
			"subnetHash"=NULL,"idempotencyFingerprint"=NULL,"abuseEvidenceDeletedAt"=${input.now},"updatedAt"=clock_timestamp()
		FROM due WHERE t.id=due.id`;

	if (!users) return 0;
	const removed = await users.deleteMany({
		where: {
			id: { in: ids },
			isAnonymous: true,
			sessions: { none: {} },
			guestLinkAnonymousOwners: { none: {} },
			guestSessionBootstraps: { none: {} },
			guestMediaTrials: { every: { expiresAt: { lte: input.now } } },
		},
	});
	return removed.count;
}

function assertExpiryInput(input: ExpireGuestMediaInput): void {
	if (Number.isNaN(input.now.getTime())) throw new Error("Guest expiry cutoff is invalid");
	if (!Number.isSafeInteger(input.limit) || input.limit <= 0 || input.limit > 500) {
		throw new Error("Guest expiry limit is invalid");
	}
}
