import { Prisma } from "#prisma-runtime-client";

import type { SqlExecutor } from "../../client";

type Decision =
	| { kind: "WAIT" | "RETRY" }
	| { kind: "SETTLE"; directAttemptId?: string; failure?: { stage: string; code: string } };

interface LockedJob {
	id: string;
	version: number;
	status: string;
	finalizationRetryCount: number;
	finalizationStage: string | null;
	nextFinalizeAt: Date | null;
}

/**
 * Call in a serializable transaction. The materialized job lock precedes any
 * binding or settlement write. Every output must have the expected owner and
 * candidate identity. A partial set cannot publish a settlement.
 */
export async function bindFinalizationResults(
	tx: SqlExecutor,
	claim: { jobId: string; ownerId: string; candidates: readonly { key: string }[] },
	results: readonly { assetId: string; approved: boolean; candidateKey: string }[],
	decision: Decision,
) {
	const positions = new Map(claim.candidates.map(({ key }, position) => [key, position]));
	if (positions.size !== claim.candidates.length)
		throw new Error("Finalization claim contains duplicate candidate keys");
	const items = results.map(({ assetId, approved, candidateKey }) => {
		const position = positions.get(candidateKey);
		if (position === undefined)
			throw new Error("Finalization result does not belong to the claimed candidates");
		positions.delete(candidateKey);
		return { id: assetId, approved, position, source: `provider-output:${candidateKey}` };
	});
	// A direct poll has already run the transfer and review. Complete only its
	// untouched, due intents in the same commit as their settlement successor.
	// A leased, future or previously attempted row keeps its own delivery fence.
	const attemptId = decision.kind === "SETTLE" && !decision.failure && decision.directAttemptId;
	const direct =
		attemptId &&
		claim.candidates.length === 1 &&
		items.length === 1 &&
		items[0]?.approved &&
		claim.candidates[0]?.key === `${attemptId}:0`
			? Prisma.sql`, fulfilled AS (
			UPDATE outbox_event e SET status='PROCESSED',"processedAt"=clock_timestamp()
			FROM finished j JOIN checked a ON a."jobId"=j.id
			JOIN generation_attempt g ON g."jobId"=j.id AND g.id=${attemptId}
			CROSS JOIN (VALUES
				(${`generation-finalize:${claim.jobId}:${attemptId}`}, 'GENERATION_FINALIZE', 'GENERATION_JOB', ${claim.jobId}, 'jobId'),
				(${`generation-finalize-after-output-verification:${claim.jobId}:${items[0].id}:g1`}, 'GENERATION_FINALIZE_RETRY', 'GENERATION_JOB', ${claim.jobId}, 'jobId'),
				(${`provider-original-review:${items[0].id}`}, 'MEDIA_ASSET_VERIFY', 'MEDIA_ASSET', ${items[0].id}, 'assetId')
			) intent(key,kind,scope,target,field)
			WHERE g.provider='kie' AND g.status='SUCCEEDED' AND NOT g."uncertainSubmission"
				AND e."dedupeKey"=intent.key AND e."eventType"=intent.kind
				AND e."aggregateType"=intent.scope AND e."aggregateId"=intent.target
				AND e.payload->>intent.field=intent.target
				AND (NOT (e.payload ? 'version') OR (intent.field='jobId' AND e.payload->'version'=to_jsonb(j.version)))
				AND e.status='PENDING' AND e."availableAt"<=clock_timestamp() AND e.attempts=0
				AND e."leaseOwner" IS NULL AND e."leaseToken" IS NULL AND e."leasedUntil" IS NULL
				AND e."lastError" IS NULL AND e."processedAt" IS NULL AND a."verificationGeneration"=1
				AND NOT a."verificationSubmissionUncertain" AND a."verificationLeaseToken" IS NULL
				AND a."verificationLeasedUntil" IS NULL AND EXISTS(SELECT 1 FROM settlement)
		)`
			: Prisma.empty;
	const settle =
		decision.kind === "SETTLE"
			? Prisma.sql`, finished AS (
			UPDATE generation_job j SET "finalizationStage"=${decision.failure?.stage ?? null},
				"finalizationErrorCode"=${decision.failure?.code ?? null},"nextFinalizeAt"=NULL,"updatedAt"=clock_timestamp()
			FROM accepted WHERE j.id=accepted.id RETURNING j.id,j.version
		), settlement AS (
			INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
			SELECT gen_random_uuid()::text,'GENERATION_SETTLE','GENERATION_JOB',id,'generation-settle:'||id,
				jsonb_build_object('jobId',id,'version',version) FROM finished
			ON CONFLICT ("dedupeKey") DO NOTHING RETURNING id
		)`
			: Prisma.empty;

	const [job] = await tx.$queryRaw<Array<LockedJob & { valid: boolean }>>`
		WITH locked AS MATERIALIZED (
			SELECT id,status,version,"ownerId","finalizationStage","finalizationRetryCount","nextFinalizeAt"
			FROM generation_job WHERE id=${claim.jobId} AND "ownerId"=${claim.ownerId} AND "executionEngine"='legacy'
			${decision.kind === "RETRY" ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR NO KEY UPDATE`}
		), checked AS MATERIALIZED (
			SELECT job.id AS "jobId",a.id AS "assetId",item.position,
				a."verificationGeneration",a."verificationSubmissionUncertain",a."verificationLeaseToken",a."verificationLeasedUntil",
				CASE WHEN a.checksum ~ '^[a-fA-F0-9]{64}$' THEN a.checksum ELSE 'pending-output:'||a.id END AS checksum
			FROM locked job CROSS JOIN jsonb_to_recordset(${JSON.stringify(items)}::jsonb)
				AS item(id text,approved boolean,position int,source text)
			JOIN media_asset a ON a.id=item.id AND a."sourceUrl"=item.source
			WHERE job.status='FINALIZING' AND a."verificationEngine"='legacy' AND a.kind='OUTPUT'
				AND a."ownerType"='USER' AND a."ownerId"=job."ownerId"
				AND (NOT item.approved OR (a.status='READY' AND a."deletedAt" IS NULL AND a.checksum ~ '^[a-fA-F0-9]{64}$'))
		), accepted AS (
			SELECT id FROM locked WHERE status='FINALIZING' AND (SELECT count(*) FROM checked)=${items.length}
		), bindings AS (
			INSERT INTO generation_job_asset AS b (id,"jobId","assetId","assetChecksum",role,position)
			SELECT gen_random_uuid()::text,job.id,a."assetId",a.checksum,'OUTPUT',a.position
			FROM accepted job JOIN checked a ON a."jobId"=job.id ORDER BY a.position
			ON CONFLICT ("jobId","assetId",role) DO UPDATE
				SET position=EXCLUDED.position,"assetChecksum"=EXCLUDED."assetChecksum"
				WHERE (b.position,b."assetChecksum") IS DISTINCT FROM (EXCLUDED.position,EXCLUDED."assetChecksum")
		)${settle}${direct}
		SELECT id,status,version,"finalizationStage","finalizationRetryCount","nextFinalizeAt",
			EXISTS(SELECT 1 FROM accepted) AS valid FROM locked
	`;
	if (!job && decision.kind !== "RETRY") throw new Error("LEGACY_EXECUTOR_NOT_MANAGED");
	if (job?.status === "FINALIZING" && !job.valid) throw new Error("OUTPUT_BINDING_INVALID");
	return job;
}

/** A retry keeps the already committed event's identity, lease and due time. */
export async function scheduleFinalizationRetry(
	tx: Prisma.TransactionClient,
	job: Pick<LockedJob, "id" | "version">,
	retry: { stage: string; code: string; count: number; dedupeKey: string; availableAt: Date },
) {
	const [event] = await tx.$queryRaw<Array<{ id: string; availableAt: Date }>>`
		WITH inserted AS (
			INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload,"availableAt")
			VALUES (gen_random_uuid()::text,'GENERATION_FINALIZE_RETRY','GENERATION_JOB',${job.id},${retry.dedupeKey},
				jsonb_build_object('jobId',${job.id}::text,'version',${job.version}::int),${retry.availableAt})
			ON CONFLICT ("dedupeKey") DO NOTHING RETURNING id,"availableAt"
		), receipt AS (
			SELECT * FROM inserted UNION ALL
			SELECT id,"availableAt" FROM outbox_event WHERE "dedupeKey"=${retry.dedupeKey}
				AND "aggregateType"='GENERATION_JOB' AND "aggregateId"=${job.id}
				AND "eventType"='GENERATION_FINALIZE_RETRY' AND NOT EXISTS(SELECT 1 FROM inserted)
		)
		UPDATE generation_job j SET "finalizationStage"=${retry.stage},"finalizationRetryCount"=${retry.count},
			"finalizationErrorCode"=${retry.code},"nextFinalizeAt"=r."availableAt","updatedAt"=clock_timestamp()
		FROM receipt r WHERE j.id=${job.id} AND j."executionEngine"='legacy' AND j.status='FINALIZING' AND j.version=${job.version}
		RETURNING r.id,r."availableAt"
	`;
	if (!event) throw new Error("FINALIZATION_RETRY_RECEIPT_MISSING");
	return {
		outcome: "RETRY_SCHEDULED" as const,
		retryCount: retry.count,
		retryEvent: { id: event.id, availableAt: event.availableAt.getTime() },
	};
}
