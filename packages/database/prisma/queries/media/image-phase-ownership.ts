import {
	acquireImagePhaseOwnership,
	imagePhaseIdentity,
	imagePhaseOwner,
	type ImagePhaseIdentity,
	type ImagePhaseLease,
	type ImagePhaseOwner,
	type ImagePhaseWakeResult,
	type ImageWorkflowPhase,
} from "../../../shared/image-phase-ownership";
import { getSnapshotReader, type SqlExecutor } from "../../client";

export * from "../../../shared/image-phase-ownership";

export type CallbackOwnerRow = { [Key in keyof ImagePhaseOwner]: ImagePhaseOwner[Key] | null };

export function readyImagePhase({
	phaseKey,
	workflowId,
	epoch,
}: CallbackOwnerRow): ImagePhaseWakeResult {
	return phaseKey && workflowId && epoch
		? { status: "ready", phaseOwner: { phaseKey, workflowId, epoch } }
		: { status: "ready" };
}

/** Caller must hold the asset verification advisory lock or attempt row lock. */
export async function claimImagePhaseOwnerInTransaction(
	input: Parameters<typeof acquireImagePhaseOwnership>[0],
	tx: SqlExecutor,
) {
	return acquireImagePhaseOwnership(input, (strings, ...values) =>
		tx.$queryRaw(strings, ...values),
	);
}

/** Only callers that already validated the immutable subject may signal this identity. */
export async function getImagePhaseOwner(
	phase: ImageWorkflowPhase,
	tx: SqlExecutor,
): Promise<ImagePhaseOwner | undefined> {
	const identity = imagePhaseIdentity(phase);
	const [owner] = await getSnapshotReader(tx).$queryRaw<ImagePhaseLease[]>`
		SELECT "phaseKey", "workflowId", "epoch", "leasedUntil" FROM "media_workflow_phase_owner"
		WHERE "phaseKind" = ${identity.phaseKind} AND "subjectId" = ${identity.subjectId}
		 AND "generation" = ${identity.generation} AND "leasedUntil" > clock_timestamp()`;
	return owner ? imagePhaseOwner(owner) : undefined;
}

/** Pending callback delivery uses DB lease time and does not spend a failure retry. */
export async function getProviderEventDeliveryWait(
	input: { eventId: string; attemptId?: string; includeProcessingLease: boolean },
	tx: SqlExecutor,
): Promise<number> {
	const [row] = await tx.$queryRaw<Array<{ retryAfterMs: number }>>`
	 SELECT GREATEST(0,
	  COALESCE((SELECT CEIL(EXTRACT(EPOCH FROM (owner."leasedUntil" - clock_timestamp())) * 1000)
	   FROM "media_workflow_phase_owner" owner WHERE owner."phaseKind" = 'generation'
	    AND owner."subjectId" = ${input.attemptId ?? null} AND owner."generation" = 0), 0),
	  COALESCE((SELECT CEIL(EXTRACT(EPOCH FROM (event."processingLeasedUntil" - clock_timestamp())) * 1000)
	   FROM "provider_webhook_event" event WHERE ${input.includeProcessingLease}::boolean
	    AND event."id" = ${input.eventId} AND event."status" = 'PROCESSING'), 0)
	 )::double precision AS "retryAfterMs"`;
	if (!row || !Number.isFinite(row.retryAfterMs) || row.retryAfterMs < 0)
		throw new Error("INVALID_PROVIDER_EVENT_WAIT");
	return row.retryAfterMs;
}

/** Check inside the same subject-locked transaction as the protected mutation. */
export async function isImagePhaseOwnerCurrent(
	phase: ImageWorkflowPhase,
	owner: ImagePhaseOwner,
	tx: SqlExecutor,
): Promise<boolean> {
	const identity: ImagePhaseIdentity = imagePhaseIdentity(phase);
	const [current] = await getSnapshotReader(tx).$queryRaw<Array<{ current: boolean }>>`
		SELECT EXISTS (SELECT 1 FROM "media_workflow_phase_owner"
		 WHERE "phaseKind" = ${identity.phaseKind} AND "subjectId" = ${identity.subjectId}
		 AND "generation" = ${identity.generation} AND "phaseKey" = ${owner.phaseKey}
		 AND "workflowId" = ${owner.workflowId} AND "epoch" = ${owner.epoch}
		 AND "leasedUntil" > clock_timestamp()) AS "current"`;
	return current?.current === true;
}

/** Maintenance only. A replacement gets a fresh UUID, so expired receipts cannot revive. */
export async function deleteExpiredImagePhaseOwners(
	input: { limit: number },
	tx: SqlExecutor,
): Promise<number> {
	if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000)
		throw new Error("INVALID_IMAGE_PHASE_CLEANUP_LIMIT");
	const deleted = await tx.$queryRaw<Array<{ phaseKey: string }>>`
		WITH expired AS (
		 SELECT owner."phaseKey" FROM "media_workflow_phase_owner" owner
		 WHERE owner."leasedUntil" < clock_timestamp() - INTERVAL '24 hours'
		 AND NOT EXISTS (SELECT 1 FROM "media_asset" asset WHERE owner."phaseKind" = 'verification'
		  AND asset."id" = owner."subjectId" AND asset."verificationGeneration" = owner."generation"
		  AND asset."verificationLeasedUntil" > clock_timestamp())
		 AND NOT EXISTS (SELECT 1 FROM "generation_attempt" attempt WHERE owner."phaseKind" = 'generation'
		  AND attempt."id" = owner."subjectId" AND attempt."reconcileLeasedUntil" > clock_timestamp())
		 ORDER BY owner."leasedUntil", owner."phaseKey" FOR UPDATE OF owner SKIP LOCKED LIMIT ${input.limit}
		) DELETE FROM "media_workflow_phase_owner" owner USING expired
		WHERE owner."phaseKey" = expired."phaseKey" RETURNING owner."phaseKey"`;
	return deleted.length;
}
