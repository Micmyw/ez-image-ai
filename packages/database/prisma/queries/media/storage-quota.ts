import {
	isImageAutomaticDeletionEnabled,
	TEMPORARY_REFERENCE_RESERVATION_PREFIX,
} from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import { effectiveSubscriptionSql, findEffectivePaidSubscription } from "./effective-subscription";
import type { MediaDatabaseClient } from "./types";

type StorageOwner = { ownerType: "USER" | "ORGANIZATION"; ownerId: string };

/** null means no aggregate byte quota. All callers still meter and reserve bytes. */
export async function effectiveMediaStorageLimit(
	owner: StorageOwner,
	freeMaximumBytes: bigint,
	client: SnapshotReader,
	now = new Date(),
): Promise<bigint | null> {
	if (freeMaximumBytes <= 0n) throw new Error("MEDIA_STORAGE_QUOTA_INVALID");
	return (await findEffectivePaidSubscription({ ...owner, now }, client)) ? null : freeMaximumBytes;
}

/** Shared by upload and generation. The outer query scopes r to this owner's
 * ACTIVE and COMMITTED reservations. During the pause even expired bytes count. */
export function reservedStorageBytesSql(now: Prisma.Sql) {
	return Prisma.sql`COALESCE(SUM(r.bytes) FILTER (WHERE
		${!isImageAutomaticDeletionEnabled()} OR r."expiresAt" > ${now}
		OR NOT starts_with(r."referenceKey", ${TEMPORARY_REFERENCE_RESERVATION_PREFIX})
	),0)::bigint`;
}

/** Run in the next statement after the owner fence, never in the lock statement.
 * All writes select from reserved. A denial cannot create an object, session or
 * audit. A subscription can only lift the byte cap, never the pending limit. */
export function uploadReservationSql(
	input: {
		ownerId: string;
		bytes: bigint;
		maximumBytes: bigint;
		expiresAt: Date;
	} & (
		| { assetId: string; sessionId?: never }
		| { sessionId: string; maximumActiveSessions: number; guest?: boolean }
	),
) {
	const { ownerId, bytes, maximumBytes, expiresAt } = input;
	if (maximumBytes <= 0n) throw new Error("MEDIA_STORAGE_QUOTA_INVALID");
	if (bytes <= 0n) throw new Error("STORAGE_QUOTA_EXCEEDED");
	const reference = input.sessionId === undefined;
	const expiryCheck = reference
		? Prisma.sql`WHEN tick."now">=${expiresAt} THEN 'TEMPORARY_REFERENCE_EXPIRED'`
		: input.guest
			? Prisma.sql`WHEN tick."now">=${expiresAt} THEN 'GUEST_UPLOAD_SESSION_EXPIRED'`
			: Prisma.empty;
	const referenceKey = reference
		? TEMPORARY_REFERENCE_RESERVATION_PREFIX + input.assetId
		: "media-upload:" + input.sessionId;
	const now = Prisma.sql`tick."now"`;
	const pending = reference
		? Prisma.sql`COUNT(*) FILTER (WHERE r.status='ACTIVE'
		AND starts_with(r."referenceKey", ${TEMPORARY_REFERENCE_RESERVATION_PREFIX})
		AND r."createdAt">tick."now"-INTERVAL '15 minutes') >= 5`
		: Prisma.sql`(SELECT COUNT(*) FROM media_upload_session s JOIN media_asset a ON a.id=s."assetId"
			WHERE a."ownerType"='USER' AND a."ownerId"=${ownerId} AND s.status='PENDING'
			AND s."expiresAt">tick."now") >= ${input.maximumActiveSessions}`;
	return Prisma.sql`tick AS MATERIALIZED (SELECT clock_timestamp() AS "now"),
		admission AS MATERIALIZED (
			SELECT CASE
				${expiryCheck}
				WHEN usage.capped THEN 'ACTIVE_UPLOAD_SESSION_LIMIT_EXCEEDED'
				WHEN usage.used + ${bytes}::numeric <= ${maximumBytes}::bigint THEN NULL
				WHEN EXISTS (${effectiveSubscriptionSql({ ownerId, ownerType: "USER", now })}) THEN NULL
				ELSE 'STORAGE_QUOTA_EXCEEDED'
			END AS denial
			FROM tick CROSS JOIN LATERAL (
				SELECT ${reservedStorageBytesSql(now)} AS used,${pending} AS capped
				FROM storage_usage_reservation r
				WHERE r."ownerType"='USER' AND r."ownerId"=${ownerId} AND r.status IN ('ACTIVE','COMMITTED')
			) usage
		), reserved AS (
			INSERT INTO storage_usage_reservation (id,"ownerType","ownerId",bytes,"referenceKey","expiresAt")
			SELECT gen_random_uuid()::text,'USER',${ownerId},${bytes},${referenceKey},${expiresAt}
			FROM admission WHERE denial IS NULL RETURNING id,bytes
		)`;
}

/** Server-owned job data, separate from the reviewed quote and all price fields. */
export function freezeAggregateStoragePolicy(
	pricingSnapshot: Prisma.JsonValue,
	maximumBytes: bigint | null,
): Prisma.JsonObject {
	if (!pricingSnapshot || typeof pricingSnapshot !== "object" || Array.isArray(pricingSnapshot))
		throw new Error("GENERATION_PRICING_SNAPSHOT_INVALID");
	if (maximumBytes !== null && maximumBytes <= 0n) throw new Error("MEDIA_STORAGE_QUOTA_INVALID");
	return {
		...pricingSnapshot,
		aggregateStoragePolicy: { schemaVersion: 1, maximumBytes: maximumBytes?.toString() ?? null },
	};
}

export function readAggregateStoragePolicy(snapshot: Prisma.JsonValue): bigint | null | undefined {
	if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return undefined;
	if (!("aggregateStoragePolicy" in snapshot)) return undefined;
	const policy = snapshot.aggregateStoragePolicy;
	if (!policy || typeof policy !== "object" || Array.isArray(policy) || policy.schemaVersion !== 1)
		throw new Error("AGGREGATE_STORAGE_POLICY_INVALID");
	if (policy.maximumBytes === null) return null;
	if (typeof policy.maximumBytes !== "string" || !/^[1-9][0-9]*$/.test(policy.maximumBytes))
		throw new Error("AGGREGATE_STORAGE_POLICY_INVALID");
	return BigInt(policy.maximumBytes);
}

/** Only the server-owned job extension is excluded; quote comparisons remain exact. */
export function pricingWithoutAggregateStoragePolicy(snapshot: Prisma.JsonValue): Prisma.JsonValue {
	if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return snapshot;
	const { aggregateStoragePolicy: _policy, ...pricing } = snapshot;
	return pricing;
}

export function generationOutputStorageReferenceKey(assetId: string): string {
	return `generation-output:${assetId}`;
}

/** Read the current reservation, other metered bytes and the policy of the
 * bound output in one statement after the owner and binding fences. The policy
 * belongs to the admitted job, never to a client-provided asset snapshot. */
export async function readImageOutputUsage(
	owner: StorageOwner & { id: string },
	referenceKey: string,
	tx: SnapshotReader,
) {
	const [row] = await tx.$queryRaw<
		Array<{
			ownerType: StorageOwner["ownerType"] | null;
			ownerId: string | null;
			status: string | null;
			bytes: bigint | null;
			reserved: bigint;
			snapshot: Prisma.JsonValue;
		}>
	>`
		WITH quota AS MATERIALIZED (
			SELECT (
				SELECT jsonb_build_object('aggregateStoragePolicy',j."pricingSnapshot"->'aggregateStoragePolicy')
				FROM generation_job_asset b JOIN generation_job j ON j.id=b."jobId"
				WHERE b."assetId"=${owner.id} AND b.role='OUTPUT' AND j."executionEngine"='legacy'
					AND j."ownerType"=${owner.ownerType}::"OwnerType" AND j."ownerId"=${owner.ownerId}
					AND j."pricingSnapshot" ? 'aggregateStoragePolicy'
			) AS snapshot
		)
		SELECT prior."ownerType"::text,prior."ownerId",prior.status::text,prior.bytes,q.snapshot,
			CASE WHEN q.snapshot#>'{aggregateStoragePolicy,maximumBytes}'='null'::jsonb THEN 0::bigint
			ELSE (SELECT ${reservedStorageBytesSql(Prisma.sql`statement_timestamp()`)}
				FROM storage_usage_reservation r
				WHERE r."ownerType"=${owner.ownerType}::"OwnerType" AND r."ownerId"=${owner.ownerId}
					AND r.status IN ('ACTIVE','COMMITTED') AND r."referenceKey"<>${referenceKey})
			END AS reserved
		FROM quota q LEFT JOIN storage_usage_reservation prior ON prior."referenceKey"=${referenceKey}`;
	if (!row) throw new Error("OUTPUT_STORAGE_USAGE_UNAVAILABLE");
	if (row.status && (row.ownerType !== owner.ownerType || row.ownerId !== owner.ownerId))
		throw new Error("GENERATION_OUTPUT_STORAGE_RESERVATION_OWNER_CONFLICT");
	if (row.status === "COMMITTED")
		throw new Error("GENERATION_OUTPUT_STORAGE_RESERVATION_ALREADY_COMMITTED");
	return {
		reserved: row.reserved,
		activeBytes: row.status === "ACTIVE" ? (row.bytes ?? 0n) : 0n,
		unlimited: readAggregateStoragePolicy(row.snapshot) === null,
	};
}

export async function outputMediaStorageLimit(
	owner: StorageOwner & { jobId: string },
	freeMaximumBytes: bigint,
	client: MediaDatabaseClient,
): Promise<bigint | null> {
	if (!owner.jobId) throw new Error("OUTPUT_STORAGE_BINDING_REQUIRED");
	const job = await client.generationJob.findFirst({
		where: { id: owner.jobId, ownerType: owner.ownerType, ownerId: owner.ownerId },
		select: { pricingSnapshot: true },
	});
	if (job && readAggregateStoragePolicy(job.pricingSnapshot) === null) return null;
	return effectiveMediaStorageLimit(owner, freeMaximumBytes, client);
}
