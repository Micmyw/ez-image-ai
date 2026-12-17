import { Prisma } from "#prisma-runtime-client";

import { getRequestSqlDatabase } from "../client";

const BATCH_SIZE = 1_000;

interface AnalyticsRetentionCounts {
	growthEvents: number;
	trafficCounters: number;
	rateLimitBuckets: number;
}

function retention(now: Prisma.Sql) {
	return {
		growth: Prisma.sql`"createdAt" < ${now} - interval '90 days'`,
		traffic: Prisma.sql`hour < ${now} - interval '90 days'`,
		buckets: Prisma.sql`action IN ('analytics:aggregate', 'analytics:ingest', 'media:image-claim') AND "windowEnd" < ${now} - interval '1 day'`,
	};
}

/** Probe a few seconds ahead. The delete still uses its transaction's current time. */
export function expiredAnalyticsPending() {
	const cutoff = retention(Prisma.sql`(statement_timestamp() + interval '5 seconds')`);
	return Prisma.sql`EXISTS (SELECT 1 FROM growth_event WHERE ${cutoff.growth})
		OR EXISTS (SELECT 1 FROM traffic_aggregate WHERE ${cutoff.traffic})
		OR EXISTS (SELECT 1 FROM rate_limit_bucket WHERE ${cutoff.buckets})`;
}

/** The scheduled cleanup can skip locked rows; later runs revisit them. */
export async function purgeExpiredAnalytics() {
	const cutoff = retention(Prisma.sql`now()`);
	const [deleted] = await getRequestSqlDatabase().$queryRaw<AnalyticsRetentionCounts[]>`
		WITH growth AS (
			DELETE FROM growth_event WHERE id IN (
				SELECT id FROM growth_event WHERE ${cutoff.growth}
				ORDER BY "createdAt" LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED
			)
			RETURNING 1
		), traffic AS (
			DELETE FROM traffic_aggregate WHERE (hour, path, source, device) IN (
				SELECT hour, path, source, device FROM traffic_aggregate WHERE ${cutoff.traffic}
				ORDER BY hour, path, source, device LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED
			)
			RETURNING 1
		), buckets AS (
			DELETE FROM rate_limit_bucket WHERE id IN (
				SELECT id FROM rate_limit_bucket
				WHERE ${cutoff.buckets}
				ORDER BY "windowEnd" LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED
			)
			RETURNING 1
		)
		SELECT (SELECT count(*)::int FROM growth) AS "growthEvents",
		       (SELECT count(*)::int FROM traffic) AS "trafficCounters",
		       (SELECT count(*)::int FROM buckets) AS "rateLimitBuckets"`;
	return deleted!;
}
