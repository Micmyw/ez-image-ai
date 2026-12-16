import type { AdminAnalyticsQuery } from "./admin-analytics-reader";

export interface GrowthEventInput {
	id: string;
	sessionHash: string;
	userId: string | null;
	internal: boolean;
	name: string;
	path: string | null;
	source: string | null;
	medium: string | null;
	campaign: string | null;
	device: string;
	productKind: string | null;
	errorCategory: string | null;
	diagnostics?: Record<string, string | number | boolean> | null;
}

type Observation = Pick<
	GrowthEventInput,
	"id" | "name" | "productKind" | "errorCategory" | "diagnostics"
>;
export type GrowthObservationBatch = Omit<GrowthEventInput, keyof Observation> & {
	observations: Observation[];
};

/** One server identity and one atomic rate charge per group, counted by event. */
export async function recordGrowthObservationsWithQuery(
	query: AdminAnalyticsQuery,
	batch: GrowthObservationBatch,
) {
	const [result] = await query<{ accepted: boolean; inserted: string[] }>(
		`WITH admission AS (
			INSERT INTO rate_limit_bucket (id, action, "subjectHash", "windowStart", "windowEnd", count, "updatedAt")
			VALUES (gen_random_uuid()::text, 'analytics:ingest', $1, date_trunc('minute', now()),
				date_trunc('minute', now()) + interval '1 minute', $2::int, now())
			ON CONFLICT (action, "subjectHash", "windowStart") DO UPDATE
			SET count = rate_limit_bucket.count + EXCLUDED.count, "updatedAt" = now()
			RETURNING count <= 90 AS allowed
		), recorded AS (
			INSERT INTO growth_event
				(id, "sessionHash", "userId", internal, name, path, source, medium, campaign, device, "productKind", "errorCategory", diagnostics)
			SELECT e.id, $1, $3, $4, e.name, $5, $6, $7, $8, $9, e."productKind", e."errorCategory", e.diagnostics
			FROM admission CROSS JOIN jsonb_to_recordset($10::jsonb)
				AS e(id text, name text, "productKind" text, "errorCategory" text, diagnostics jsonb)
			WHERE allowed
			ORDER BY e.id
			ON CONFLICT (id) DO NOTHING
			RETURNING id
		)
		SELECT allowed AS accepted, ARRAY(SELECT id FROM recorded) AS inserted FROM admission`,
		[
			batch.sessionHash,
			batch.observations.length,
			batch.userId,
			batch.internal,
			batch.path,
			batch.source,
			batch.medium,
			batch.campaign,
			batch.device,
			JSON.stringify(batch.observations),
		],
	);
	return result ?? { accepted: false, inserted: [] };
}

export async function recordGrowthEventWithQuery(
	query: AdminAnalyticsQuery,
	event: GrowthEventInput,
) {
	const { id, name, productKind, errorCategory, diagnostics, ...context } = event;
	const { accepted } = await recordGrowthObservationsWithQuery(query, {
		...context,
		observations: [{ id, name, productKind, errorCategory, diagnostics }],
	});
	return { accepted };
}
