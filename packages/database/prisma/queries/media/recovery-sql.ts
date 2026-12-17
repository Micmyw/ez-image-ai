import { TEMPORARY_REFERENCE_PREFIX } from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

// A stable cutoff lets PostgreSQL look up the due range by index. Only the
// read-only probe looks ahead. Claims keep their own database clock and locks.
export const scheduledCutoff = Prisma.sql`(statement_timestamp() + interval '5 seconds')`;

// Keep the exact predicate of outbox_copy_pending_idx, even with prepared
// statements. The journal is PROCESSED before the physical copy has finished.
// A READY copy with an uncertain writer retains its reservation. The orphan
// watch only has work after deletion. Leave its due time intact, so the next
// tick can observe deletion even if it races this read. Missing rows still
// go through the locked recovery path.
export function pendingAccountCopy() {
	return Prisma.sql`"eventType" = 'ACCOUNT_INPUT_COPY_INTENT' AND (
		"payload"->>'phase' NOT IN ('READY','CLEANED')
		OR ("payload"->>'phase' = 'READY' AND "payload"->>'uncertainWriter' = 'true')
	) AND ("payload"->>'phase' <> 'READY' OR NOT EXISTS (
		SELECT 1 FROM media_asset watched
		WHERE watched.id = outbox_event.payload #>> '{target,assetId}'
			AND watched."deletedAt" IS NULL AND watched.status <> 'DELETED'
	))`;
}

// Sharing these predicates keeps the minute probe and the bounded archive
// sweeper aligned. A live lease or a scheduled retry is already owned.
export function archiveRecoverySql(until: Prisma.Sql) {
	return {
		expired: Prisma.sql`SELECT o."assetId" FROM media_output_origin o
			WHERE o."archiveState"='PENDING' AND o."leaseToken" IS NOT NULL AND o."leasedUntil"<=${until}`,
		guards: Prisma.sql`SELECT e.id FROM outbox_event e
			WHERE e."eventType"='MEDIA_OUTPUT_ARCHIVE' AND e."aggregateType"='MEDIA_ASSET'
				AND e.status IN ('PENDING','LEASED') AND (e."leasedUntil" IS NULL OR e."leasedUntil"<=${until})
				AND split_part(e."lastError",':',1) IN ('RECOVERY_REQUIRED','EXECUTION_IN_PROGRESS')
				AND EXISTS (SELECT FROM media_output_origin o WHERE o."assetId"=e."aggregateId"
					AND (o."leasedUntil" IS NULL OR o."leasedUntil"<=${until}))`,
		stranded: Prisma.sql`SELECT o."assetId",latest.id AS "eventId",latest."createdAt"
			FROM media_output_origin o JOIN LATERAL (
				SELECT e.id,e."createdAt" FROM outbox_event e
				WHERE e."aggregateType"='MEDIA_ASSET' AND e."aggregateId"=o."assetId" AND e."eventType"='MEDIA_OUTPUT_ARCHIVE'
				ORDER BY e."createdAt" DESC,e.id DESC LIMIT 1
			) latest ON true
			WHERE o."archiveState"='PENDING' AND o."leaseToken" IS NULL
				AND latest."createdAt"<${until}-interval '15 minutes'
				AND NOT EXISTS (SELECT FROM outbox_event e WHERE e."aggregateType"='MEDIA_ASSET'
					AND e."aggregateId"=o."assetId" AND e."eventType"='MEDIA_OUTPUT_ARCHIVE'
					AND e.status IN ('PENDING','LEASED'))`,
	};
}

// Even an old phase receipt can still protect a live review or provider
// attempt. Apply the same exclusions before scheduling and under the row lock.
export function expiredPhaseOwners(until = Prisma.sql`statement_timestamp()`) {
	return Prisma.sql`SELECT owner."phaseKey" FROM "media_workflow_phase_owner" owner
		WHERE owner."leasedUntil" < ${until} - INTERVAL '24 hours'
		AND NOT EXISTS (SELECT 1 FROM "media_asset" asset WHERE owner."phaseKind" = 'verification'
			AND asset."id" = owner."subjectId" AND asset."verificationGeneration" = owner."generation"
			AND asset."verificationLeasedUntil" > clock_timestamp())
		AND NOT EXISTS (SELECT 1 FROM "generation_attempt" attempt WHERE owner."phaseKind" = 'generation'
			AND attempt."id" = owner."subjectId" AND attempt."reconcileLeasedUntil" > clock_timestamp())`;
}

export function dueDraft(now: Date) {
	return Prisma.sql`status='ACTIVE' AND "expiresAt" <= ${now}`;
}

// Scheduled work only owns image sessions. A claimant may expire its own
// specific session, including a video upload, inside the claim transaction.
export function dueUploads(now: Date, target?: { sessionId: string; ownerId: string }) {
	const scope = target
		? Prisma.sql`session.id=${target.sessionId} AND asset."ownerId"=${target.ownerId}`
		: Prisma.sql`asset."verificationEngine"='legacy'`;
	return Prisma.sql`SELECT session.id, session.status, asset."objectKey", session."stagedTerminalizationToken",
			session."promotionMultipartUploadId", session."promotionToken"
		FROM media_upload_session session JOIN media_asset asset ON asset.id=session."assetId"
		WHERE asset."ownerType"='USER' AND ${scope} AND (
			(session.status='PENDING' AND session."expiresAt" <= ${now})
			OR (session.status='FINALIZING' AND session."finalizationLeaseExpiresAt" <= ${now})
		)`;
}

export type VerificationPolicy = { provider: string; rule: string; version: string };

/** Use the same candidates for the minute probe and the bounded recovery batch.
 * Only the probe looks five seconds ahead. No request clock or grant is cached. */
export function dueVerifications(policy: VerificationPolicy, now?: Date) {
	const cutoff = now ? Prisma.sql`${now}::timestamptz` : scheduledCutoff;
	const candidates = Prisma.sql`SELECT "id","mimeType","updatedAt","kind","status","objectKey",
			"deleteAfter","verificationGeneration"
		FROM "media_asset" WHERE "verificationEngine" = 'legacy' AND "deletedAt" IS NULL
		AND ("verificationProvider" IS NULL OR "verificationProvider" NOT LIKE '%sightengine%')
		AND NOT ("kind" = 'OUTPUT' AND ("outputTransferToken" IS NOT NULL
			OR "finalizedAt" IS NULL OR "checksum" IS NULL OR "byteSize" <= 0))`;
	const reviewed = Prisma.sql`${candidates} AND "status"='READY'`;

	// Disjoint ranges skip current approvals using media_asset_ready_policy_idx.
	const key = Prisma.sql`"verificationProvider","verificationRuleVersion","verificationPolicyVersion"`;
	const current = Prisma.sql`${policy.provider},${policy.rule},${policy.version}`;
	const due = Prisma.sql`
		${candidates} AND "status" = 'VERIFYING' AND (
			("verificationLeaseToken" IS NULL AND ("verificationNextAttemptAt" IS NULL
				OR "verificationNextAttemptAt" <= ${cutoff}))
			OR "verificationLeasedUntil" <= ${cutoff}
			OR ("verificationLeaseToken" IS NOT NULL AND "verificationLeasedUntil" IS NULL)
		)
		UNION ALL ${reviewed} AND (${key}) = (${current}) AND "verificationValidUntil" <= ${cutoff}
		UNION ALL ${reviewed} AND (${key}) < (${current})
		UNION ALL ${reviewed} AND (${key}) > (${current})
		-- When ordered comparison stops at a NULL, retain the exact original
		-- policy/expiry test. READY writes now require all three fields.
		UNION ALL ${reviewed} AND (
			"verificationProvider" IS NULL
			OR ("verificationProvider" = ${policy.provider} AND "verificationRuleVersion" IS NULL)
			OR ("verificationProvider" = ${policy.provider} AND "verificationRuleVersion" = ${policy.rule}
				AND "verificationPolicyVersion" IS NULL)
		) AND ((${key}) <> (${current}) OR "verificationValidUntil" <= ${cutoff})`;

	// An expired temporary READY input cannot be reviewed again. Its old decision
	// stays intact. Still wake unsent jobs for rejection/settlement, and let the
	// normal claim terminalize expired VERIFYING inputs. Filter before LIMIT.
	const asOf = now ? Prisma.sql`${now}::timestamptz` : Prisma.sql`statement_timestamp()`;
	return Prisma.sql`SELECT a.id, a."mimeType", a."updatedAt" FROM (${due}) a
		WHERE CASE WHEN a.status='READY' AND a.kind='INPUT'
			AND (a."deleteAfter" IS NULL OR a."deleteAfter" <= ${asOf})
			AND starts_with(a."objectKey", ${TEMPORARY_REFERENCE_PREFIX})
		THEN EXISTS (
			SELECT FROM generation_job_asset b JOIN generation_job j ON j.id=b."jobId"
			WHERE b."assetId"=a.id AND b.role='INPUT' AND j."executionEngine"='legacy'
				AND j.status IN ('RESERVED','DISPATCH_QUEUED')
		) ELSE true END
		AND NOT EXISTS (
			SELECT FROM media_workflow_phase_owner p WHERE p."phaseKind"='verification'
				AND p."subjectId"=a.id AND p.generation=greatest(a."verificationGeneration",1)
				AND p."leasedUntil" > ${cutoff}
		)`;
}
