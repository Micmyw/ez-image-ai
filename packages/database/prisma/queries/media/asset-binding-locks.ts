import type { SqlExecutor } from "../../client";

export const MEDIA_ASSET_BINDING_LOCK_NAMESPACE = "media-asset-generation-binding";

export const LIVE_GENERATION_JOB_STATUSES = [
	"RESERVED",
	"DISPATCH_QUEUED",
	"SUBMITTING",
	"PROVIDER_PENDING",
	"PROVIDER_RUNNING",
	"NEEDS_RECONCILIATION",
	"FINALIZING",
] as const;

export async function lockMediaAssetGenerationBindings(
	assetIds: readonly string[],
	client: SqlExecutor,
	includeVerification = false,
): Promise<void> {
	const sortedAssetIds = [...new Set(assetIds)].sort();
	if (!sortedAssetIds.length) return;
	if (sortedAssetIds.length === 1 && !includeVerification) {
		const assetId = sortedAssetIds[0]!;
		await client.$executeRaw`
			SELECT pg_advisory_xact_lock(
				hashtextextended(${`${MEDIA_ASSET_BINDING_LOCK_NAMESPACE}:${assetId}`}, 0)
			)`;
		return;
	}
	// Always take every binding before any review. Use the JS order in
	// PostgreSQL regardless of the database collation.
	const keys = sortedAssetIds.map((id) => MEDIA_ASSET_BINDING_LOCK_NAMESPACE + ":" + id);
	if (includeVerification) keys.push(...sortedAssetIds.map((id) => "media-verification:" + id));
	await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(name,0))
		FROM unnest(${keys}::text[]) WITH ORDINALITY AS keys(name,position) ORDER BY position`;
}
