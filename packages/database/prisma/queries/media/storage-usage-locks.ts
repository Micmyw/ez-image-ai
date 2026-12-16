import { Prisma as SQL } from "#prisma-runtime-client";

import type { SqlExecutor } from "../../request-sql";
import { MEDIA_ASSET_BINDING_LOCK_NAMESPACE } from "./asset-binding-locks";

const STORAGE_USAGE_LOCK_NAMESPACE = "media-owner-storage-usage";

/** Enable only after all quota writers use the owner fence and old writers drain. */
export function isStorageFreshReadEnabled(): boolean {
	return process.env.MEDIA_STORAGE_FRESH_READ_ENABLED === "true";
}

/**
 * Serializes every owner-scoped storage mutation with quota admission. This
 * prevents a generated output from committing durable bytes concurrently with
 * a new job that would otherwise observe stale storage usage.
 *
 * The write fence is unconditional during the receiver-first rollout: an old
 * Serializable snapshot must conflict with a newer ReadCommitted writer and
 * retry, even when it took its snapshot before waiting for the advisory lock.
 * Read quota usage in a separate statement after this function completes, so a
 * ReadCommitted reader observes the writer that just released the owner lock.
 * For admission, zero rows means the job or upload already exists. The daily
 * budget lock, if needed, is taken only after the storage fence has been written.
 */
export async function lockOwnerStorageUsage(
	owner: { ownerType: "USER" | "ORGANIZATION"; ownerId: string },
	client: Pick<SqlExecutor, "$executeRaw">,
	admission?: { idempotencyKey: string; checkDailyCost: boolean } | { guestSessionId: string },
): Promise<number> {
	const job = admission && "idempotencyKey" in admission ? admission : undefined;
	return client.$executeRaw`
		WITH locked AS MATERIALIZED (
			SELECT pg_advisory_xact_lock(
				hashtextextended(${`${STORAGE_USAGE_LOCK_NAMESPACE}:${owner.ownerType}:${owner.ownerId}`}, 0)
			)
			${
				!admission
					? SQL.empty
					: "guestSessionId" in admission
						? SQL.sql`WHERE NOT EXISTS (SELECT FROM media_upload_session WHERE id=${admission.guestSessionId})`
						: SQL.sql`WHERE NOT EXISTS (
					SELECT FROM generation_job WHERE "ownerType"=${owner.ownerType}::"OwnerType"
						AND "ownerId"=${owner.ownerId} AND "idempotencyKey"=${admission.idempotencyKey}
				)`
			}
		)
		INSERT INTO media_owner_storage_fence ("ownerType", "ownerId", revision)
		SELECT ${owner.ownerType}::"OwnerType", ${owner.ownerId}, 1 FROM locked
		ON CONFLICT ("ownerType", "ownerId")
		DO UPDATE SET revision = media_owner_storage_fence.revision + 1
		${job?.checkDailyCost ? SQL.sql`RETURNING pg_advisory_xact_lock(hashtextextended(${`${owner.ownerType}:${owner.ownerId}:media-daily-budget`},0))` : SQL.empty}
	`;
}

/** Acquire user storage fences in JS sort order, then the asset binding.
 * Read assets and quota in fresh statements after any wait. */
export async function lockUserStorageAndBinding(
	assetId: string,
	ownerIds: readonly [string, ...string[]],
	tx: Pick<SqlExecutor, "$executeRaw">,
) {
	const owners = [...new Set(ownerIds)].sort();
	await tx.$executeRaw`
		WITH locked AS MATERIALIZED (
			SELECT id,pg_advisory_xact_lock(hashtextextended(${STORAGE_USAGE_LOCK_NAMESPACE + ":USER:"} || id,0))
			FROM unnest(${owners}::text[]) WITH ORDINALITY AS owners(id,position) ORDER BY position
		), fences AS (
			INSERT INTO media_owner_storage_fence ("ownerType","ownerId",revision)
			SELECT 'USER',id,1 FROM locked
			ON CONFLICT ("ownerType","ownerId")
			DO UPDATE SET revision = media_owner_storage_fence.revision + 1
			RETURNING 1
		)
		SELECT pg_advisory_xact_lock(hashtextextended(${MEDIA_ASSET_BINDING_LOCK_NAMESPACE + ":" + assetId},0))
		FROM (SELECT COUNT(*) FROM fences) completed`;
}
