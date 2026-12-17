import { isImageAutomaticDeletionEnabled } from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import { getRequestSqlDatabase, type SnapshotReader } from "../../client";
import type { MediaAsset, OutboxEvent } from "../../generated/client";
import { expiredAnalyticsPending } from "../analytics-retention";
import {
	scheduledGuestSafetySql,
	guestSafetyDecision,
	type GuestSafetyFacts,
	type MonitorGuestOperationalSafetyOptions,
} from "./admin-diagnostics";
import { actionableFinalizations } from "./finalization-recovery";
import { guestExpiryPending } from "./guest-retention";
import {
	dueDraft,
	dueUploads,
	dueVerifications,
	archiveRecoverySql,
	pendingAccountCopy,
	type VerificationPolicy,
} from "./recovery-sql";
import type { MediaTransactionClient, OutboxClaimInput } from "./types";
import { runSerializable } from "./types";
import { pendingVideoCleanup } from "./video-v1-cleanup";

export interface ClaimedOutboxRow {
	/** One frozen route for executor selection only. Never authorizes a send. */
	dispatchHint?: [string, string] | null;
	id: string;
	eventType: string;
	aggregateType: string;
	aggregateId: string;
	dedupeKey: string;
	payload: Prisma.JsonValue;
	attempts: number;
	leaseToken: string;
	leasedUntil: Date;
	availableAt: Date;
}

export interface WorkflowOutboxReceipt {
	eventId: string;
	workerId: string;
	leaseToken: string;
}

export interface WorkflowOutboxExecutionReceipt extends WorkflowOutboxReceipt {
	/** Returned by begin; a late completion/clear/failure cannot mutate another execution. */
	executionMarker: string;
}

function assertExecutionMarker(marker: string) {
	if (!/^(EXECUTION_IN_PROGRESS|RECOVERY_QUERY_IN_PROGRESS):[0-9a-f-]{36}$/.test(marker))
		throw new Error("INVALID_OUTBOX_EXECUTION_GUARD");
}

function outboxClock(now?: Date): Prisma.Sql {
	return now === undefined ? Prisma.sql`clock_timestamp()` : Prisma.sql`${now}::timestamptz`;
}

const archive = archiveRecoverySql(Prisma.sql`(SELECT "now" FROM tick)`);
const pendingFinalization = Prisma.sql`EXISTS (${actionableFinalizations()})`;
const processingPayments = Prisma.sql`EXISTS (
			SELECT 1 FROM "payment_event" WHERE "status" = 'PROCESSING'
		)`;

const dueOutbox = Prisma.sql`"availableAt" <= tick."now" AND (
	"status" = 'PENDING' OR ("status" = 'LEASED' AND "leasedUntil" <= tick."now")
)`;
const cleanupTypes = Prisma.join([
	"MEDIA_OBJECT_DELETE",
	"MEDIA_MULTIPART_ABORT",
	"MEDIA_UPLOAD_CLEANUP",
	"ACCOUNT_INPUT_COPY_ORPHAN_CHECK",
]);

// Recovery never owns cleanup events. State the exact partial-index predicate
// as well so prepared queries skip parked rows even with bound event types.
const recoveryScope = Prisma.sql`AND "eventType" NOT IN (${cleanupTypes}) ${cleanupRetention(false)}`;
const cleanupScope = Prisma.sql`AND "eventType" IN (${cleanupTypes})`;
// Claim, lease replay and response-loss recovery must bind the exact same identity.
const imageTarget = Prisma.sql`(
	("aggregateType" = 'MEDIA_ASSET' AND "eventType" IN ('MEDIA_ASSET_VERIFY', 'MEDIA_OUTPUT_ARCHIVE')
		AND "payload"->>'assetId' = "aggregateId")
	OR ("aggregateType" = 'GENERATION_JOB' AND "eventType" IN ('GENERATION_DISPATCH','GENERATION_FINALIZE','GENERATION_FINALIZE_RETRY','GENERATION_SETTLE')
		AND "payload"->>'jobId' = "aggregateId")
)`;

// Matches outbox_unparked_due_idx. Only a confirmed wait can be parked. Unmarked intents
// still run their first check and ancillary cleanup; owner/admin deletion and
// new staging cleanup have separate intents and retain their consumer fences.
function cleanupRetention(autoDelete: boolean) {
	return autoDelete
		? Prisma.empty
		: Prisma.sql`AND NOT ("aggregateType" = 'MEDIA_ASSET'
			AND "eventType" IN ('MEDIA_OBJECT_DELETE', 'MEDIA_UPLOAD_CLEANUP', 'MEDIA_MULTIPART_ABORT')
			AND "lastError" IS NOT DISTINCT FROM 'MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED')`;
}

export type ScheduledWork = {
	copies: boolean;
	outbox: boolean;
	finalization: boolean;
	verification: boolean;
	payments: boolean;
	reconcile: boolean;
	guest: boolean;
	drafts: boolean;
	uploads: boolean;
	analytics: boolean;
	cleanup: boolean;
	videoRecovery: boolean;
	videoCleanup: boolean;
};

/** One snapshot per tick. A positive check starts the normal lease-guarded
 * handler, including for future reservations and imminent review deadlines. */
export async function readScheduledWork(
	client: SnapshotReader,
	policy: VerificationPolicy & {
		autoDelete: boolean;
		fiveMinute: Required<MonitorGuestOperationalSafetyOptions> | null;
		uploadsAt: Date | null;
	},
) {
	const { uploadsAt, fiveMinute, autoDelete } = policy;
	const guest = fiveMinute ? guestExpiryPending(fiveMinute.now, autoDelete) : Prisma.sql`FALSE`;
	const safety = fiveMinute
		? scheduledGuestSafetySql(fiveMinute, autoDelete)
		: Prisma.sql`NULL::jsonb`;
	// A quarter-hour snapshot chooses the writes independently. Expired
	// counters alone should never wake either media sweeper.
	const expiry = uploadsAt
		? Prisma.sql`EXISTS (SELECT 1 FROM generation_draft WHERE ${dueDraft(uploadsAt)}) AS drafts,
			EXISTS (${dueUploads(uploadsAt)}) AS uploads, (${expiredAnalyticsPending()}) AS analytics`
		: Prisma.sql`FALSE AS drafts, FALSE AS uploads, FALSE AS analytics`;
	const [row] = await client.$queryRaw<
		Array<ScheduledWork & { safety: GuestSafetyFacts | null }>
	>(Prisma.sql`
		WITH tick AS MATERIALIZED (SELECT clock_timestamp() + interval '5 seconds' AS "now")
		SELECT
			EXISTS (SELECT 1 FROM "outbox_event", tick
				WHERE ${pendingAccountCopy()} AND "availableAt" <= tick."now") AS "copies",
			EXISTS (SELECT 1 FROM "outbox_event", tick
				WHERE ${dueOutbox} ${recoveryScope}) AS "outbox",
			${pendingFinalization} AS "finalization",
			${processingPayments} AS "payments",
			${expiry},
			(${guest}) AS "guest", ${safety} AS safety,
			-- Include late callback evidence even after the last active video finishes.
			(EXISTS (SELECT 1 FROM video_execution WHERE stage NOT IN ('READY','FAILED','REJECTED','NEEDS_REVIEW'))
				OR EXISTS (SELECT 1 FROM provider_webhook_event
					WHERE provider IN ('kie-video-v1','kie-video-template-scene') AND status='RECEIVED')) AS "videoRecovery",
			(${pendingVideoCleanup()}) AS "videoCleanup",
			(${!!fiveMinute} AND EXISTS (SELECT 1 FROM "generation_attempt"
				WHERE "status" IN ('SUBMISSION_UNCERTAIN', 'SUBMITTED', 'RUNNING'))) AS "reconcile",
			(EXISTS (${archive.expired}) OR EXISTS (${archive.guards}) OR EXISTS (${archive.stranded})
				OR EXISTS (SELECT 1 FROM "media_workflow_phase_owner", tick
					WHERE "leasedUntil" < tick."now" - interval '24 hours')
				OR EXISTS (${dueVerifications(policy)})) AS "verification",
			EXISTS (SELECT 1 FROM "outbox_event", tick
				WHERE ${dueOutbox} ${cleanupScope} ${cleanupRetention(policy.autoDelete)}
			) AS "cleanup"`);
	if (!row || row.safety === undefined) throw new Error("SCHEDULED_CHECK_UNAVAILABLE");
	const { safety: facts, ...work } = row;
	if (fiveMinute && facts !== null && guestSafetyDecision(facts, fiveMinute).automaticOverride)
		work.guest = true;
	return work;
}

export function readDueVerificationAssets(
	client: Pick<Prisma.TransactionClient, "$queryRaw">,
	policy: VerificationPolicy,
	input: { limit: number; now: Date },
) {
	return client.$queryRaw<Array<Pick<MediaAsset, "id" | "mimeType">>>`SELECT "id","mimeType"
		FROM (${dueVerifications(policy, input.now)}) AS due
		ORDER BY "updatedAt","id" LIMIT ${input.limit}`;
}

export interface WorkflowOutboxPreparation {
	event: ClaimedOutboxRow | null;
	/** Remaining database time, never a cross-runtime absolute clock comparison. */
	retryAfterMs?: number;
}

/** Read-only recovery never claims an event or clears an uncertain execution guard. */
export async function readWorkflowOutboxEvent(
	eventId: string,
	client: MediaTransactionClient,
): Promise<OutboxEvent | null> {
	const [event] = await getRequestSqlDatabase(client).$queryRaw<OutboxEvent[]>`
		SELECT event.* FROM "outbox_event" event WHERE event."id" = ${eventId}
		AND ${imageTarget}`;
	return event ?? null;
}

/** Replaying a lost prepare response resumes only this Workflow's still-live lease. */
export async function prepareWorkflowOutboxDelivery(
	input: { eventId: string; workerId: string; now?: Date },
	client: MediaTransactionClient,
): Promise<WorkflowOutboxPreparation> {
	const claimed = await claimOutboxBatch(
		{
			workerId: input.workerId,
			eventIds: [input.eventId],
			limit: 1,
			leaseSeconds: 90,
			now: input.now,
		},
		client,
	);
	if (claimed[0]) return { event: claimed[0] };
	// The fallback also distinguishes a future due time or another live lease
	// from a terminal/missing event. A failed claim is never a completion receipt.
	const [observed] = await getRequestSqlDatabase(client).$queryRaw<
		Array<OutboxEvent & { observedAt: Date }>
	>`
		SELECT event.*, ${outboxClock(input.now)} AS "observedAt"
		FROM "outbox_event" event
		WHERE event."id" = ${input.eventId} AND event."status" IN ('PENDING', 'LEASED')
		AND ${imageTarget}`;
	if (!observed) return { event: null };
	const { observedAt, ...event } = observed;
	const ownedLease = Boolean(
		event.status === "LEASED" &&
		event.leaseOwner === input.workerId &&
		event.leaseToken &&
		event.leasedUntil &&
		event.leasedUntil > observedAt,
	);
	if (ownedLease && event.availableAt <= observedAt)
		return { event: { ...event, leaseToken: event.leaseToken!, leasedUntil: event.leasedUntil! } };
	if (event.status === "LEASED" && !event.leasedUntil) return { event: null };
	return {
		event: null,
		retryAfterMs: Math.max(
			0,
			event.availableAt.getTime() - observedAt.getTime(),
			event.status === "LEASED" && !ownedLease
				? event.leasedUntil!.getTime() - observedAt.getTime()
				: 0,
		),
	};
}

/** Capacity waiting happens before this call; only the admitted task extends its own fence. */
export async function beginWorkflowOutboxExecution(
	input: WorkflowOutboxReceipt & {
		timeoutSeconds: number;
		now?: Date;
		allowQueryRecovery?: boolean;
		/** Same-request fused callers may reuse this observation for the outer engine gate only. */
		observeExecutionEngine?: boolean;
	},
	client: MediaTransactionClient,
) {
	if (
		!Number.isSafeInteger(input.timeoutSeconds) ||
		input.timeoutSeconds < 1 ||
		input.timeoutSeconds > 900
	)
		throw new Error("INVALID_OUTBOX_EXECUTION_TIMEOUT");
	const clock = outboxClock(input.now);
	const engineProjection =
		input.observeExecutionEngine === true
			? Prisma.sql`, CASE
			WHEN event."aggregateType" = 'MEDIA_ASSET' AND event."eventType" IN ('MEDIA_ASSET_VERIFY', 'MEDIA_OUTPUT_ARCHIVE')
				THEN (SELECT asset."verificationEngine" FROM "media_asset" asset WHERE asset."id" = event."aggregateId")
			WHEN event."aggregateType" = 'GENERATION_JOB' AND event."eventType" = 'GENERATION_DISPATCH'
				THEN (SELECT job."executionEngine" FROM "generation_job" job WHERE job."id" = event."aggregateId")
			ELSE NULL END AS "observedExecutionEngine"`
			: Prisma.empty;
	const renewed = await getRequestSqlDatabase(client).$queryRaw<
		Array<OutboxEvent & { observedExecutionEngine?: string | null }>
	>`
		UPDATE "outbox_event" event
		SET "leasedUntil" = ${clock} + ${input.timeoutSeconds + 30} * INTERVAL '1 second',
			"lastError" = (CASE WHEN event."lastError" = 'RECOVERY_REQUIRED'
				THEN 'RECOVERY_QUERY_IN_PROGRESS:' ELSE 'EXECUTION_IN_PROGRESS:' END) || gen_random_uuid()::text
		WHERE event."id" = ${input.eventId} AND event."status" = 'LEASED'
		AND event."leaseOwner" = ${input.workerId} AND event."leaseToken" = ${input.leaseToken}
		AND event."leasedUntil" > ${clock}
		AND (event."lastError" IS NULL OR split_part(event."lastError", ':', 1) NOT IN ('RECOVERY_REQUIRED', 'EXECUTION_IN_PROGRESS', 'RECOVERY_QUERY_IN_PROGRESS')
			OR (${input.allowQueryRecovery === true} AND event."lastError" = 'RECOVERY_REQUIRED' AND event."aggregateType" = 'MEDIA_ASSET'
				AND event."eventType" = 'MEDIA_ASSET_VERIFY'))
		RETURNING event.* ${engineProjection}`;
	if (renewed[0]) {
		const { observedExecutionEngine, ...event } = renewed[0];
		return {
			state: "active" as const,
			event,
			...(input.observeExecutionEngine === true
				? {
						engineObservation: {
							aggregateType: event.aggregateType,
							aggregateId: event.aggregateId,
							engine: observedExecutionEngine ?? null,
						},
					}
				: {}),
		};
	}
	// The common path is one conditional UPDATE RETURNING. Only lost-response
	// replay needs another read, and a completed row never reruns business code.
	const [observed] = await getRequestSqlDatabase(client).$queryRaw<OutboxEvent[]>`
		SELECT event.* FROM "outbox_event" event
		WHERE event."id" = ${input.eventId}
		AND (event."status" = 'PROCESSED' OR (
			event."status" = 'LEASED' AND event."leaseOwner" = ${input.workerId}
			AND event."leaseToken" = ${input.leaseToken} AND event."leasedUntil" > ${clock}
			AND split_part(event."lastError", ':', 1) IN ('RECOVERY_REQUIRED', 'EXECUTION_IN_PROGRESS', 'RECOVERY_QUERY_IN_PROGRESS')
		))`;
	if (!observed) return { state: "lost" as const, event: null };
	return observed.status === "PROCESSED"
		? { state: "completed" as const, event: observed }
		: { state: "recovery-required" as const, event: observed };
}

/** A successful task is the receipt; Workflow creation or PENDING is never sufficient. */
export async function completeWorkflowOutboxExecution(
	input: WorkflowOutboxReceipt & { now?: Date; executionMarker?: string },
	client: MediaTransactionClient,
): Promise<boolean> {
	const clock = outboxClock(input.now);
	const count = await getRequestSqlDatabase(client).$executeRaw`
		UPDATE "outbox_event" event
		SET "status" = 'PROCESSED', "processedAt" = ${clock},
		    "leaseOwner" = NULL, "leaseToken" = NULL, "leasedUntil" = NULL,
			"lastError" = CASE WHEN split_part(event."lastError", ':', 1) IN ('RECOVERY_REQUIRED', 'EXECUTION_IN_PROGRESS', 'RECOVERY_QUERY_IN_PROGRESS')
				THEN NULL ELSE event."lastError" END
		WHERE event."id" = ${input.eventId} AND event."status" = 'LEASED'
		AND event."leaseOwner" = ${input.workerId} AND event."leaseToken" = ${input.leaseToken}
		AND event."leasedUntil" > ${clock}
		AND ((${input.executionMarker ?? null}::text IS NULL
			AND (event."lastError" IS NULL OR split_part(event."lastError", ':', 1) NOT IN ('RECOVERY_REQUIRED', 'EXECUTION_IN_PROGRESS', 'RECOVERY_QUERY_IN_PROGRESS')))
			OR event."lastError" = ${input.executionMarker ?? null})`;
	return count === 1;
}

/** Only a confirmed safe continuation may release this execution guard, never its lease. */
export async function deferWorkflowOutboxExecution(
	input: WorkflowOutboxExecutionReceipt & { now?: Date },
	client: MediaTransactionClient,
): Promise<boolean> {
	assertExecutionMarker(input.executionMarker);
	const clock = outboxClock(input.now);
	const count = await getRequestSqlDatabase(client).$executeRaw`
		UPDATE "outbox_event" event
		SET "lastError" = CASE WHEN split_part(event."lastError", ':', 1) = 'RECOVERY_QUERY_IN_PROGRESS'
			THEN 'RECOVERY_REQUIRED' ELSE NULL END
		WHERE event."id" = ${input.eventId} AND event."status" = 'LEASED'
		AND event."leaseOwner" = ${input.workerId} AND event."leaseToken" = ${input.leaseToken}
		AND event."leasedUntil" > ${clock}
		AND event."lastError" = ${input.executionMarker}`;
	return count === 1;
}

/** Preserve the current fence for recovery; failure is never an ACK or permission to replay. */
export async function failWorkflowOutboxExecution(
	input: WorkflowOutboxExecutionReceipt & { now?: Date },
	client: MediaTransactionClient,
): Promise<boolean> {
	assertExecutionMarker(input.executionMarker);
	const clock = outboxClock(input.now);
	const count = await getRequestSqlDatabase(client).$executeRaw`
		UPDATE "outbox_event" event
		SET "lastError" = 'RECOVERY_REQUIRED'
		WHERE event."id" = ${input.eventId} AND event."status" = 'LEASED'
		AND event."leaseOwner" = ${input.workerId} AND event."leaseToken" = ${input.leaseToken}
		AND event."leasedUntil" > ${clock} AND event."lastError" = ${input.executionMarker}`;
	return count === 1;
}

export async function claimOutboxBatch(
	input: OutboxClaimInput,
	client: MediaTransactionClient | Prisma.TransactionClient,
) {
	if (input.limit < 1 || input.limit > 100) throw new Error("Outbox claim limit is invalid");
	if (input.leaseSeconds < 1) throw new Error("Outbox lease duration is invalid");
	const { eventIds, scope } = input;
	if (eventIds !== undefined) {
		if (scope !== undefined) throw new Error("Invalid Outbox scope");
		if (
			!Array.isArray(eventIds) ||
			eventIds.length < 1 ||
			eventIds.length > 100 ||
			eventIds.some((id) => typeof id !== "string" || !id || id.length > 256)
		)
			throw new Error("Invalid continuation events");
	} else if (scope !== "cleanup" && scope !== "recovery") throw new Error("Invalid Outbox scope");
	const clock = outboxClock(input.now);
	const target = eventIds
		? Prisma.sql`AND "id" IN (${Prisma.join(eventIds)}) AND ${imageTarget}`
		: scope === "cleanup"
			? Prisma.sql`${cleanupScope} ${cleanupRetention(isImageAutomaticDeletionEnabled())}`
			: recoveryScope;
	const claim = (tx: SnapshotReader) =>
		tx.$queryRaw<ClaimedOutboxRow[]>`
			WITH tick AS MATERIALIZED (SELECT ${clock} AS "now"), claimable AS (
				SELECT "id"
				FROM "outbox_event", tick
				WHERE ${dueOutbox} ${target}
				ORDER BY "availableAt", "createdAt", "id"
				FOR UPDATE OF "outbox_event" SKIP LOCKED
				LIMIT ${input.limit}
			)
			UPDATE "outbox_event" event
			SET "status" = 'LEASED', "leaseOwner" = ${input.workerId},
			    "leaseToken" = gen_random_uuid()::text,
			    "lastError" = CASE WHEN split_part(event."lastError", ':', 1) IN ('RECOVERY_REQUIRED', 'EXECUTION_IN_PROGRESS', 'RECOVERY_QUERY_IN_PROGRESS', 'MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED') THEN NULL ELSE event."lastError" END,
				    "leasedUntil" = (SELECT "now" FROM tick) + ${input.leaseSeconds} * INTERVAL '1 second',
				    "attempts" = event."attempts" + 1
			FROM claimable
			WHERE event."id" = claimable."id"
			RETURNING event."id", event."eventType", event."aggregateType",
			          event."aggregateId", event."dedupeKey", event."payload",
			          event."attempts", event."leaseToken", event."leasedUntil", event."availableAt",
			          CASE WHEN event."eventType"='GENERATION_DISPATCH' AND event."aggregateType"='GENERATION_JOB'
						AND event.payload->>'jobId'=event."aggregateId" THEN (
						SELECT ARRAY[routes->0->>'provider', routes->0->>'providerModelId']
						FROM generation_job j
						CROSS JOIN LATERAL (SELECT j."pricingSnapshot"#>'{routeGraph,allowedRoutes}' AS routes) graph
						WHERE j.id=event."aggregateId" AND j."executionEngine"='legacy'
							AND j.status IN ('RESERVED','DISPATCH_QUEUED') AND to_jsonb(j.version)=event.payload->'version'
							AND jsonb_typeof(routes)='array' AND routes->1 IS NULL
							AND jsonb_typeof(routes->0->'provider')='string' AND jsonb_typeof(routes->0->'providerModelId')='string'
					  ) END AS "dispatchHint"`;
	// Exact event IDs need no cross-statement snapshot: this statement selects,
	// locks and updates the same rows atomically. Keep any caller-owned transaction
	// intact. Both scheduled partitions retain Serializable scans.
	if (input.eventIds !== undefined) return claim(getRequestSqlDatabase(client));
	// The scoped database proxies resolve delegates on property access. An
	// `in` check sees their empty proxy targets, not the transaction delegate.
	const database = client as MediaTransactionClient;
	return typeof database.$transaction === "function"
		? runSerializable(database, claim)
		: claim(client);
}

export async function completeOutboxEvent(
	id: string,
	workerId: string,
	leaseToken: string,
	client: MediaTransactionClient,
) {
	return client.outboxEvent.updateMany({
		where: { id, status: "LEASED", leaseOwner: workerId, leaseToken },
		data: {
			status: "PROCESSED",
			processedAt: new Date(),
			leaseOwner: null,
			leaseToken: null,
			leasedUntil: null,
		},
	});
}

export async function deferOutboxEvent(
	input: {
		id: string;
		workerId: string;
		leaseToken: string;
		retryAt: Date;
		now?: Date;
		reason?: "MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED";
	},
	client: MediaTransactionClient,
): Promise<{ applied: boolean }> {
	const applied = await client.outboxEvent.updateMany({
		where: {
			id: input.id,
			status: "LEASED",
			leaseOwner: input.workerId,
			leaseToken: input.leaseToken,
			leasedUntil: { gt: input.now ?? new Date() },
			attempts: { gt: 0 },
		},
		data: {
			status: "PENDING",
			availableAt: input.retryAt,
			...(input.reason ? { lastError: input.reason } : {}),
			// Polling an accepted Workflow is the same delivery, not a failed retry.
			attempts: { decrement: 1 },
			leaseOwner: null,
			leaseToken: null,
			leasedUntil: null,
		},
	});
	return { applied: applied.count === 1 };
}

export async function releaseOutboxEvent(
	input: {
		id: string;
		workerId: string;
		leaseToken: string;
		error: string;
		maxAttempts: number;
		retryAt: Date;
	},
	client: MediaTransactionClient,
) {
	return runSerializable(client, async (tx) => {
		const event = await tx.outboxEvent.findFirst({
			where: {
				id: input.id,
				status: "LEASED",
				leaseOwner: input.workerId,
				leaseToken: input.leaseToken,
			},
		});
		if (!event) return { applied: false, deadLettered: false };
		const deadLettered = event.attempts >= input.maxAttempts;
		const applied = await tx.outboxEvent.updateMany({
			where: {
				id: event.id,
				status: "LEASED",
				leaseOwner: input.workerId,
				leaseToken: input.leaseToken,
			},
			data: {
				status: deadLettered ? "DEAD_LETTER" : "PENDING",
				lastError: input.error,
				availableAt: input.retryAt,
				leaseOwner: null,
				leaseToken: null,
				leasedUntil: null,
			},
		});
		return { applied: applied.count === 1, deadLettered: applied.count === 1 && deadLettered };
	});
}
