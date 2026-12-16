import { Prisma } from "#prisma-runtime-client";

export const DEFAULT_FINALIZATION_STALE_AFTER_SECONDS = 300;
export const FINALIZATION_RECOVERY_MAX_ATTEMPTS = 8;
export const FINALIZATION_RECOVERY_EXHAUSTED_CODE = "FINALIZATION_RECOVERY_EXHAUSTED";

interface RecoveryWindow {
	now: Date;
	staleBefore: Date;
}

interface RecoveryJob {
	id: string;
	version: number;
	status: "FINALIZING" | "CANCELED";
	finalizationRetryCount: number;
	route: "FINALIZE" | "SETTLE";
}

const exhausted = Prisma.sql`job."finalizationRetryCount" >= ${FINALIZATION_RECOVERY_MAX_ATTEMPTS}
	AND job."finalizationErrorCode" IS NOT DISTINCT FROM ${FINALIZATION_RECOVERY_EXHAUSTED_CODE}`;

// The minute probe, bounded batch and post-lock recheck use one definition of
// actionable work. A pending handler must not occupy a recovery slot. Any prior
// settlement (even a completed one) prevents returning to provider finalization.
function dueFinalizations(window?: RecoveryWindow, jobId?: string) {
	const now = window ? Prisma.sql`${window.now}::timestamptz` : Prisma.sql`tick."now"`;
	const stale = window
		? Prisma.sql`${window.staleBefore}::timestamptz`
		: Prisma.sql`tick."now" - ${DEFAULT_FINALIZATION_STALE_AFTER_SECONDS} * interval '1 second'`;
	return Prisma.sql`
		SELECT job.id, job.version, job.status, job."finalizationRetryCount",
			COALESCE(job."nextFinalizeAt",job."updatedAt") AS due,
			CASE WHEN job.status='CANCELED' OR events."settle"
				OR NOT EXISTS (SELECT 1 FROM generation_attempt a WHERE a."jobId"=job.id AND a.status='SUCCEEDED')
				THEN 'SETTLE' ELSE 'FINALIZE' END AS route,
			events."settling", events."finalizing"
		FROM generation_job job
		CROSS JOIN LATERAL (
			SELECT bool_or("eventType"='GENERATION_SETTLE') AS settle,
				bool_or("eventType"='GENERATION_SETTLE' AND status IN ('PENDING','LEASED')) AS settling,
				bool_or("eventType"<>'GENERATION_SETTLE') AS finalizing
			FROM outbox_event
			WHERE "aggregateId"=job.id AND "aggregateType"='GENERATION_JOB'
				AND ("eventType"='GENERATION_SETTLE' OR
					("eventType" IN ('GENERATION_FINALIZE','GENERATION_FINALIZE_RETRY') AND status IN ('PENDING','LEASED')))
		) events
		${window ? Prisma.empty : Prisma.sql`CROSS JOIN tick`}
		WHERE job."executionEngine"='legacy' ${jobId === undefined ? Prisma.empty : Prisma.sql`AND job.id=${jobId}`}
		  AND (job.status='FINALIZING' OR (job.status='CANCELED' AND (
			(job."fundingSource"='CREDITS' AND EXISTS (
				SELECT 1 FROM credit_reservation r WHERE r."jobId"=job.id AND r.status='ACTIVE'))
			OR (job."fundingSource"='IMAGE_PASS' AND job."creditsReserved"=0
				AND NOT EXISTS (SELECT 1 FROM credit_reservation r WHERE r."jobId"=job.id)
				AND EXISTS (SELECT 1 FROM image_pass_reservation p WHERE p."jobId"=job.id
					AND p."ownerId"=job."ownerId" AND p.status='ACTIVE'))
		  )))
		  AND (job."nextFinalizeAt" <= ${now} OR (job."nextFinalizeAt" IS NULL AND job."updatedAt" <= ${stale}))
		  AND NOT (${exhausted})`;
}

export function actionableFinalizations(window?: RecoveryWindow, jobId?: string) {
	return Prisma.sql`SELECT * FROM (${dueFinalizations(window, jobId)}) candidate
		WHERE (CASE WHEN route='SETTLE' THEN settling ELSE finalizing END) IS NOT TRUE`;
}

export function listFinalizationRecoveries(
	db: Pick<Prisma.TransactionClient, "$queryRaw">,
	input: RecoveryWindow & { limit: number },
) {
	return db.$queryRaw<Array<{ jobId: string }>>`
		SELECT id AS "jobId" FROM (${actionableFinalizations(input)}) recoveries
		ORDER BY due, id LIMIT ${input.limit}`;
}

export async function lockFinalizationRecovery(
	tx: Prisma.TransactionClient,
	jobId: string,
	window: RecoveryWindow,
) {
	const [locked] = await tx.$queryRaw<Array<{ exhausted: boolean }>>`
		SELECT (${exhausted}) AS exhausted FROM generation_job job
		WHERE job.id=${jobId} AND job."executionEngine"='legacy'
			AND job.status IN ('FINALIZING','CANCELED') FOR UPDATE`;
	if (!locked) return null;
	if (locked.exhausted) return "EXHAUSTED" as const;
	// A separate statement after the wait sees newly committed reservations and events.
	const [job] = await tx.$queryRaw<RecoveryJob[]>`${actionableFinalizations(window, jobId)}`;
	return job ?? null;
}
