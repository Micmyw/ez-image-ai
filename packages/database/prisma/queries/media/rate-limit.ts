import { createHash } from "node:crypto";

import { Prisma } from "#prisma-runtime-client";

import type { SqlExecutor } from "../../request-sql";

/** The incoming request owns one increment, including on an accepted replay. */
export function mediaRateLimitSql(userId: string, action: string) {
	const subjectHash = createHash("sha256").update(`${action}:${userId}`).digest("hex");
	return Prisma.sql`
		INSERT INTO rate_limit_bucket (id, action, "subjectHash", "windowStart", "windowEnd", count, "updatedAt")
		SELECT gen_random_uuid()::text, ${action}, ${subjectHash}, minute, minute + interval '1 minute', 1,
			statement_timestamp() FROM (SELECT date_trunc('minute', statement_timestamp()) AS minute) tick
		ON CONFLICT (action, "subjectHash", "windowStart") DO UPDATE
		SET count=rate_limit_bucket.count + 1, "updatedAt"=statement_timestamp()
		RETURNING count <= 30 AS allowed`;
}

export async function consumeMediaRateLimit(userId: string, action: string, client: SqlExecutor) {
	const [row] = await client.$queryRaw<Array<{ allowed: boolean }>>(
		mediaRateLimitSql(userId, action),
	);
	if (row?.allowed !== true) throw new Error("RATE_LIMITED");
}

/** Claim the external checks for one candidate. The caller's candidate CTE
 * already enforces the request guard. No transaction spans an HTTP call. */
export function imageSubmissionClaimSql(
	subject: Prisma.Sql,
	eligible: Prisma.Sql,
	leaseId?: string,
) {
	return Prisma.sql`
		INSERT INTO rate_limit_bucket (id, action, "subjectHash", "windowStart", "windowEnd", count, "updatedAt")
		SELECT ${leaseId ?? Prisma.sql`gen_random_uuid()::text`}, 'media:image-claim', ${subject}, to_timestamp(0),
			statement_timestamp()+interval '150 seconds', 1, statement_timestamp()
		FROM candidate WHERE ${eligible}
		ON CONFLICT (action,"subjectHash","windowStart") DO UPDATE
		SET id=EXCLUDED.id, "windowEnd"=EXCLUDED."windowEnd", "updatedAt"=EXCLUDED."updatedAt"
		WHERE rate_limit_bucket."windowEnd" <= statement_timestamp()
		RETURNING id`;
}

/** Only an unsuccessful holder can release its own check. A disconnected one expires. */
export function releaseImageSubmissionSql(leaseId: string) {
	return Prisma.sql`DELETE FROM rate_limit_bucket WHERE id=${leaseId} AND action='media:image-claim'`;
}
