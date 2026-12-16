import { Prisma as SQL } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import type { Prisma } from "../../generated/client";

// The caller has locked this attempt and recorded success in this transaction.
// Never send the transfer payload (possibly an inline image) back to the Worker.
export async function queueSuccessfulGeneration(
	{
		jobId,
		attemptId,
		transfer,
		source,
	}: {
		jobId: string;
		attemptId: string;
		transfer: Prisma.InputJsonObject;
		source: "submission" | "provider" | "manual";
	},
	tx: SnapshotReader,
) {
	const eligible = {
		submission: SQL.sql`j.status='SUBMITTING'`,
		provider: SQL.sql`j.status IN ('SUBMITTING','PROVIDER_PENDING','PROVIDER_RUNNING')`,
		manual: SQL.sql`j.status='NEEDS_RECONCILIATION'`,
	};
	const reset =
		source === "manual"
			? SQL.sql`"failureCode"=NULL, "finalizationStage"=NULL, "finalizationErrorCode"=NULL, "nextFinalizeAt"=NULL,`
			: SQL.empty;
	const key = `generation-finalize:${jobId}:${attemptId}`;
	const [event] = await tx.$queryRaw<Array<{ eventId: string; inserted: boolean }>>`
		WITH result AS (
			SELECT a.id, a."jobId", ${JSON.stringify(transfer)}::jsonb AS payload
			FROM generation_attempt a
			WHERE a.id=${attemptId} AND a."jobId"=${jobId} AND a.status='SUCCEEDED'
		), saved AS (
			INSERT INTO generation_attempt_transfer_envelope ("attemptId",payload,"updatedAt")
			SELECT id,payload,clock_timestamp() FROM result
			ON CONFLICT ("attemptId") DO NOTHING RETURNING "attemptId"
		), advanced AS (
			UPDATE generation_job j SET status='FINALIZING', ${reset}
				version=j.version+1, "updatedAt"=clock_timestamp()
			FROM result r WHERE j.id=r."jobId" AND j."executionEngine"='legacy' AND ${eligible[source]}
				AND (EXISTS (SELECT FROM saved) OR EXISTS (
					SELECT FROM generation_attempt_transfer_envelope e
					WHERE e."attemptId"=r.id AND e.payload=r.payload
				))
			RETURNING j.id
		), queued AS (
			INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
			SELECT gen_random_uuid()::text,'GENERATION_FINALIZE','GENERATION_JOB',id,${key},jsonb_build_object('jobId',id)
			FROM advanced ON CONFLICT ("dedupeKey") DO NOTHING RETURNING id
		)
		SELECT id AS "eventId", true AS inserted FROM queued
		UNION ALL
		SELECT e.id, false FROM advanced j JOIN outbox_event e ON e."aggregateId"=j.id
		WHERE e."dedupeKey"=${key} AND e."eventType"='GENERATION_FINALIZE' AND e."aggregateType"='GENERATION_JOB'
			AND e.payload=jsonb_build_object('jobId',j.id) AND e.status IN ('PENDING','LEASED')`;
	// A different original, job state or event identity must roll back the attempt too.
	if (!event) throw new Error("GENERATION_OUTPUT_STATE_CONFLICT");
	return event;
}
