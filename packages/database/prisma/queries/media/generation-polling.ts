import type { MediaProviderKey } from "@repo/config";

import {
	IMAGE_PHASE_OWNER_LEASE_MS,
	assertImageWorkflowId,
	imagePhaseIdentity,
	sameImagePhaseOwner,
	type ImagePhaseContext,
	type ImagePhaseOwner,
} from "../../../shared/image-phase-ownership";
import { getRequestSqlDatabase } from "../../client";
import type { SqlExecutor } from "../../request-sql";
import { claimImagePhaseOwnerInTransaction } from "./image-phase-ownership";
import {
	KIE_IMAGE_COMPLETION_NOTICE_PREFIX,
	KIE_IMAGE_COMPLETION_NOTICE_PROVIDER,
} from "./kie-callback";
import type { MediaTransactionClient } from "./types";

export async function getGenerationPollingState(
	attemptId: string,
	options: ImagePhaseContext,
	database: MediaTransactionClient,
) {
	if (!attemptId.trim()) throw new Error("INVALID_GENERATION_ATTEMPT_ID");
	// Keep each observation fresh while reading the attempt and its job in
	// one statement instead of Prisma's separate relation query.
	const [attempt] = await getRequestSqlDatabase(database).$queryRaw<
		Array<{
			nextReconcileAt: Date | null;
			reconcileLeasedUntil: Date | null;
			pending: boolean;
			phaseKey: string | null;
			workflowId: string | null;
			epoch: number | null;
		}>
	>`
		SELECT attempt."nextReconcileAt", attempt."reconcileLeasedUntil",
		  (attempt."providerTaskId" IS NOT NULL AND attempt."providerTaskId" <> ''
		   AND attempt."status" IN ('SUBMISSION_UNCERTAIN', 'SUBMITTED', 'RUNNING')
		   AND job."status" IN ('SUBMITTING', 'PROVIDER_PENDING', 'PROVIDER_RUNNING')) AS "pending",
		  owner."phaseKey", owner."workflowId", owner."epoch"
		FROM "generation_attempt" attempt
		JOIN "generation_job" job ON job."id" = attempt."jobId"
		LEFT JOIN "media_workflow_phase_owner" owner ON owner."phaseKind" = 'generation'
		 AND owner."subjectId" = attempt."id" AND owner."generation" = 0 AND owner."leasedUntil" > clock_timestamp()
		WHERE attempt."id" = ${attemptId} AND job."executionEngine" = 'legacy'`;
	const phaseOwner =
		attempt?.phaseKey && attempt.workflowId && attempt.epoch
			? { phaseKey: attempt.phaseKey, workflowId: attempt.workflowId, epoch: attempt.epoch }
			: undefined;
	if (
		(phaseOwner && phaseOwner.workflowId !== options.workflowId) ||
		(options.phaseOwner && (!phaseOwner || !sameImagePhaseOwner(phaseOwner, options.phaseOwner)))
	)
		return {
			pollAt: new Date(0),
			phaseOwnershipLost: true as const,
			...(phaseOwner ? { phaseOwner } : {}),
		};
	if (!attempt || !attempt.pending) return null;
	return {
		...(phaseOwner ? { phaseOwner } : {}),
		pollAt: new Date(
			Math.max(
				attempt.nextReconcileAt?.getTime() ?? 0,
				attempt.reconcileLeasedUntil?.getTime() ?? 0,
			),
		),
		leasedUntil: attempt.reconcileLeasedUntil,
	};
}

/** The attempt is locked and its current owner was checked after the lock.
 * Updating the observation and releasing the lease must be one fenced write. */
export async function recordGenerationPoll(
	input: {
		attemptId: string;
		jobId: string;
		providerTaskId: string;
		leaseToken: string;
		status: "RUNNING" | "SUCCEEDED" | null;
		progress: number | null;
		response: unknown;
		providerCostMicros: bigint | undefined;
		next: Date | null;
	},
	tx: SqlExecutor,
) {
	const completed = input.status === "SUCCEEDED";
	const written = await tx.$executeRaw`
		UPDATE generation_attempt a SET
			status=COALESCE(${input.status}::"GenerationAttemptStatus", a.status),
			progress=${input.progress}, "responseSnapshot"=${JSON.stringify(input.response)}::jsonb,
			"providerCostMicros"=COALESCE(${input.providerCostMicros ?? null}::bigint, a."providerCostMicros"),
			"uncertainSubmission"=CASE WHEN ${completed} THEN false ELSE a."uncertainSubmission" END,
			"completedAt"=CASE WHEN ${completed} THEN clock_timestamp() ELSE a."completedAt" END,
			"reconcileLeaseToken"=NULL, "reconcileLeasedUntil"=NULL,
			"nextReconcileAt"=${input.next}, "updatedAt"=clock_timestamp()
		FROM generation_job j WHERE j.id=a."jobId" AND j."executionEngine"='legacy'
			AND a.id=${input.attemptId} AND a."jobId"=${input.jobId}
			AND a."providerTaskId"=${input.providerTaskId} AND a."reconcileLeaseToken"=${input.leaseToken}`;
	return written === 1;
}

export type GenerationPollRow = {
	attemptId: string;
	jobId: string;
	version: number;
	provider: MediaProviderKey;
	providerModelId: string;
	providerTaskId: string | null;
	statusUrl: string | null;
	resultUrl: string | null;
	leaseToken: string;
	staleAgeMinutes: number;
	submissionAgeMs: number | null;
	repairCount: number;
	productKey: string;
	savedCompletion: unknown;
	transferEnvelope: unknown;
	callback: unknown;
};

export async function claimGenerationPolls(
	{
		limit,
		leaseSeconds,
		now,
		attemptId,
	}: { limit: number; leaseSeconds: number; now: Date; attemptId?: string },
	options: ImagePhaseContext,
	database: MediaTransactionClient,
): Promise<{ rows: GenerationPollRow[]; phaseOwner?: ImagePhaseOwner }> {
	if (attemptId !== undefined && !attemptId.trim())
		throw new Error("INVALID_GENERATION_ATTEMPT_ID");
	const { workflowId, phaseOwner: expected } = options;
	const sql = getRequestSqlDatabase(database);
	const leasedUntil = new Date(now.getTime() + leaseSeconds * 1_000);
	const scopedAttemptId = attemptId ?? null;
	// An existing Workflow must renew its exact live epoch after locking the attempt.
	// Only a successful renewal (or unowned recovery) can consume the callback.
	const claim = async (tx: SqlExecutor, phaseOwner?: ImagePhaseOwner) => {
		const rows = await tx.$queryRaw<GenerationPollRow[]>`
		WITH claimable AS (
			SELECT "id" FROM "generation_attempt" candidate
			WHERE "jobId" IN (
				SELECT id FROM generation_job WHERE "executionEngine" = 'legacy'
					AND (${!expected} OR status IN ('SUBMITTING','PROVIDER_PENDING','PROVIDER_RUNNING'))
			)
			  AND (NULLIF("providerTaskId",'') IS NOT NULL OR (${!expected} AND "uncertainSubmission"))
			  AND "status" IN ('SUBMISSION_UNCERTAIN', 'SUBMITTED', 'RUNNING')
			  AND (${scopedAttemptId}::text IS NULL OR "id" = ${scopedAttemptId})
			  AND ("nextReconcileAt" IS NULL OR "nextReconcileAt" <= ${now})
			  AND ("reconcileLeasedUntil" IS NULL OR "reconcileLeasedUntil" <= ${now})
			  AND (${!!phaseOwner} OR NOT EXISTS (SELECT 1 FROM media_workflow_phase_owner owner
			    WHERE owner."phaseKind"='generation' AND owner."subjectId"=candidate.id
			      AND owner.generation=0 AND owner."leasedUntil">clock_timestamp()))
			ORDER BY "updatedAt", "id" FOR UPDATE SKIP LOCKED LIMIT ${limit}
		), renewed AS (
			UPDATE media_workflow_phase_owner o
			SET "leasedUntil"=clock_timestamp()+${IMAGE_PHASE_OWNER_LEASE_MS}*interval '1 millisecond',
			    "updatedAt"=clock_timestamp()
			FROM claimable c WHERE o."phaseKind"='generation' AND o."subjectId"=c.id AND o.generation=0
			  AND o."workflowId"=${expected?.workflowId ?? null} AND o."phaseKey"=${expected?.phaseKey ?? null}
			  AND o.epoch=${expected?.epoch ?? null}::int AND o."leasedUntil">clock_timestamp()
			RETURNING c.id
		), leased AS (
			UPDATE "generation_attempt" attempt
			SET "reconcileLeaseToken" = gen_random_uuid()::text,
			    "reconcileLeasedUntil" = ${leasedUntil},
			    "reconciliationCount" = attempt."reconciliationCount" + ${attemptId === undefined ? 1 : 0}
			FROM claimable WHERE attempt."id" = claimable."id"
			  AND (${!expected} OR attempt.id IN (SELECT id FROM renewed))
			RETURNING attempt."jobId", attempt."id" AS "attemptId", attempt."provider",
			          attempt."providerTaskId", attempt."providerModelId", attempt."providerStatusUrl" AS "statusUrl",
			          attempt."providerResultUrl" AS "resultUrl",
			          attempt."reconcileLeaseToken" AS "leaseToken",
			          GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${now} - attempt."updatedAt")) / 60))::int AS "staleAgeMinutes",
			          (EXTRACT(EPOCH FROM (clock_timestamp() - attempt."submittedAt")) * 1000)::double precision AS "submissionAgeMs",
			          attempt."reconciliationCount" AS "repairCount", attempt."responseSnapshot"->'phaseCompletion' AS "savedCompletion"
		), consumed AS (
			UPDATE "provider_webhook_event" notice
			SET "status" = 'PROCESSED', "processedAt" = ${now}
			FROM leased WHERE leased."provider" = 'kie'
			  AND notice."provider" = ${KIE_IMAGE_COMPLETION_NOTICE_PROVIDER}
			  AND notice."providerEventId" = ${KIE_IMAGE_COMPLETION_NOTICE_PREFIX} || leased."attemptId" || ':' || leased."providerTaskId"
			  AND notice."providerTaskId" = leased."providerTaskId"
			  AND notice."status" = 'RECEIVED'
			RETURNING notice."id"
		)
		SELECT leased.*, envelope."payload" AS "transferEnvelope", job."version",job."productKey", notice."envelope"->'completion' AS "callback"
		FROM leased JOIN "generation_job" job ON job."id" = leased."jobId"
		LEFT JOIN "provider_webhook_event" notice ON leased."provider" = 'kie'
		 AND notice."provider" = ${KIE_IMAGE_COMPLETION_NOTICE_PROVIDER}
		 AND notice."providerEventId" = ${KIE_IMAGE_COMPLETION_NOTICE_PREFIX} || leased."attemptId" || ':' || leased."providerTaskId"
		 AND notice."providerTaskId" = leased."providerTaskId"
		LEFT JOIN "generation_attempt_transfer_envelope" envelope ON envelope."attemptId" = leased."attemptId"
		 AND leased."savedCompletion" IS NOT NULL`;
		return { rows, phaseOwner };
	};
	if (expected) {
		if (!attemptId || workflowId !== expected.workflowId) return { rows: [] };
		assertImageWorkflowId(workflowId);
		imagePhaseIdentity({ kind: "generation", attemptId });
		return claim(sql, expected);
	}
	// A recovery Workflow with no owner must acquire one under the attempt lock.
	if (!workflowId || !attemptId) return claim(sql);
	return sql.$transaction(async (tx) => {
		const [attempt] = await tx.$queryRaw<Array<{ reconcileLeasedUntil: Date | null }>>`
				 SELECT "reconcileLeasedUntil" FROM "generation_attempt"
				 WHERE "id" = ${attemptId} AND "status" IN ('SUBMISSION_UNCERTAIN', 'SUBMITTED', 'RUNNING')
				 AND "jobId" IN (SELECT "id" FROM "generation_job" WHERE "executionEngine" = 'legacy')
				 AND ("providerTaskId" IS NOT NULL OR "uncertainSubmission" = true)
				 AND ("nextReconcileAt" IS NULL OR "nextReconcileAt" <= ${now})
				 AND ("reconcileLeasedUntil" IS NULL OR "reconcileLeasedUntil" <= ${now}) FOR UPDATE`;
		if (!attempt) return { rows: [] };
		const ownership = await claimImagePhaseOwnerInTransaction(
			{
				phase: { kind: "generation", attemptId },
				workflowId,
				businessLeasedUntil: attempt.reconcileLeasedUntil,
			},
			tx,
		);
		if (!ownership.owned || !ownership.phaseOwner) return { rows: [] };
		return claim(tx, ownership.phaseOwner);
	});
}
