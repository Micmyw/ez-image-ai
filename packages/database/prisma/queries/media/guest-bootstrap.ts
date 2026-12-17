import { createHash, randomUUID } from "node:crypto";

import { Prisma } from "#prisma-runtime-client";

import type { SqlDatabase, SqlExecutor } from "../../request-sql";
import {
	createMediaUploadSessionTransaction,
	type CreateMediaUploadSessionTransactionInput,
} from "./assets";
import {
	assertGuestPrincipalCapacity,
	guestPrincipalOverride,
	lockGuestBootstrapCapacity,
} from "./guest-capacity";

type GuestTurnstileEvidence = { tokenHash: string; challengeTimestamp: Date; expiresAt: Date };

/** A token is single-use across upload, sign-in and admission. */
export function insertGuestTurnstileReceipt(
	input: GuestTurnstileEvidence,
	condition = Prisma.empty,
) {
	return Prisma.sql`
		INSERT INTO guest_abuse_bucket
			(id,scope,"subjectHash","windowStart","windowEnd","requestCount","expiresAt","updatedAt")
		SELECT gen_random_uuid()::text,'guest-turnstile-token',${input.tokenHash},to_timestamp(0),
			${input.expiresAt},1,${input.expiresAt},${input.challengeTimestamp} ${condition}
		ON CONFLICT (scope,"subjectHash","windowStart") DO NOTHING`;
}

export async function consumeGuestTurnstileTokenHash(
	input: GuestTurnstileEvidence,
	client: Pick<SqlExecutor, "$executeRaw">,
): Promise<boolean> {
	return (await client.$executeRaw(insertGuestTurnstileReceipt(input))) === 1;
}

interface GuestBoundaryAbuseLimits {
	maximumGlobalRequestsPerMinute: number;
	maximumGlobalRequestsPerHour: number;
}

export interface CreateGuestMediaUploadIntentTransactionInput extends Omit<
	CreateMediaUploadSessionTransactionInput,
	"guest" | "tokenHash"
> {
	capabilityVersion: string;
	promotionPeriod: string;
	originHash: string;
	expectedSha256: string;
	deleteAfter: Date;
	abuseLimits: GuestBoundaryAbuseLimits;
	abuseEvidenceTtlMs?: number;
	completionTokenHash: string;
	finalizationToken: string;
	browserSubjectHash: string;
}

export async function createGuestMediaUploadIntentTransaction(
	input: CreateGuestMediaUploadIntentTransactionInput,
	client: SqlDatabase,
) {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.promotionPeriod)) {
		throw new Error("GUEST_UPLOAD_CONFIGURATION_INVALID");
	}
	if (!input.finalizationToken || !/^[a-f0-9]{64}$/.test(input.browserSubjectHash)) {
		throw new Error("GUEST_UPLOAD_UNAVAILABLE");
	}
	// One browser-scoped row is both the slot and the immutable request receipt.
	// The exact unique key is indexed. Its id binds this session to these bytes.
	const scope = `guest-upload-active:${input.browserSubjectHash}`;
	const id = createHash("sha256")
		.update(
			JSON.stringify([
				scope,
				input.sessionId,
				input.capabilityVersion,
				input.promotionPeriod,
				input.originHash,
				input.expectedSha256,
				input.expectedBytes.toString(),
				input.mimeType,
			]),
		)
		.digest("hex");
	const expiresAt = await client.$transaction(async (tx) => {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`guest-upload:${input.browserSubjectHash}`}, 0))`;
		// Read after the browser lock. An interrupted first attempt still occupies
		// a slot, even if the separate storage transaction did not start.
		const limits = guestRateLimits(
			"guest-upload",
			new Date(),
			input.abuseLimits,
			input.abuseEvidenceTtlMs ?? 30 * 86_400_000,
			{
				id,
				scope,
				sessionId: input.sessionId,
				browser: input.browserSubjectHash,
				expiresAt: input.expiresAt,
			},
		);
		const rows = await tx.$queryRaw<
			Array<
				RateCount & {
					receiptId: string | null;
					deadline: Date;
					started: boolean;
					available: boolean;
					expired: boolean;
				}
			>
		>`
			WITH active AS (
				SELECT "subjectHash" FROM guest_abuse_bucket
				WHERE scope = ${scope} AND "windowEnd" > statement_timestamp() LIMIT 17
			), slot AS MATERIALIZED (
				SELECT r.id AS "receiptId", slots.*,
					least(r."windowEnd", ${input.expiresAt}::timestamptz) AS deadline
				FROM (
					SELECT count(*) < 17 AND count(*) FILTER (
						WHERE s.id IS NULL OR s.status IN ('PENDING','FINALIZING')
					) < 2 AS available, coalesce(bool_or(s.id = ${input.sessionId}), false) AS started
					FROM active LEFT JOIN media_upload_session s ON s.id = active."subjectHash"
				) slots
				LEFT JOIN guest_abuse_bucket r ON r.scope = ${scope} AND r."subjectHash" = ${input.sessionId}
					AND r."windowStart" = to_timestamp(0)
			), counted AS (
				${limits.increment(Prisma.sql`WHERE EXISTS (
					SELECT FROM slot WHERE "receiptId" IS NULL AND available AND deadline > statement_timestamp()
				)`)}
			)
			SELECT slot.*, deadline <= statement_timestamp() AS expired, counted.*
			FROM slot LEFT JOIN counted ON TRUE`;
		const state = rows[0];
		if (!state) throw new Error("GUEST_UPLOAD_UNAVAILABLE");
		if (state.receiptId !== null && state.receiptId !== id)
			throw new Error("GUEST_UPLOAD_REQUEST_CONFLICT");
		if (state.expired) throw new Error("GUEST_UPLOAD_SESSION_EXPIRED");
		if (state.receiptId !== null) return state.started ? null : state.deadline;
		if (!state.available) throw new Error("GUEST_UPLOAD_PREVIOUS_PENDING");
		limits.check(rows);
		return input.expiresAt;
	});
	if (!expiresAt) return { status: "EXISTS" } as const;
	// An orphaned receipt carries the initial TTL. Its capability version
	// binds both durations, so retrying cannot extend either deadline.
	const elapsed = input.expiresAt.getTime() - expiresAt.getTime();
	const deleteAfter = elapsed ? new Date(input.deleteAfter.getTime() - elapsed) : input.deleteAfter;
	const status = await createMediaUploadSessionTransaction(
		{
			assetId: input.assetId,
			sessionId: input.sessionId,
			ownerType: input.ownerType,
			ownerId: input.ownerId,
			kind: input.kind,
			objectKey: input.objectKey,
			stagingObjectKey: input.stagingObjectKey,
			mimeType: input.mimeType,
			expectedBytes: input.expectedBytes,
			tokenHash: input.completionTokenHash,
			expiresAt,
			multipartUploadId: input.multipartUploadId,
			limits: input.limits,
			guest: {
				finalizationToken: input.finalizationToken,
				browserSubjectHash: input.browserSubjectHash,
				capabilityVersion: input.capabilityVersion,
				originHash: input.originHash,
				expectedSha256: input.expectedSha256,
				deleteAfter,
			},
		},
		client,
	);
	return status === "CREATED" ? { status, expiresAt } : { status };
}

export interface ConsumeGuestBootstrapInput {
	claimHash: string;
	expectedOrigin: string;
	origin: string | null;
	principalEmail: string;
	promotionPeriod: string;
	limits: GuestBoundaryAbuseLimits & {
		maximumTemporaryPrincipals: number | null;
	};
	abuseEvidenceTtlMs?: number;
	now?: Date;
}

interface GuestBootstrapPrincipalLeaseOptions {
	leaseDurationMs?: number;
}

const DEFAULT_GUEST_PRINCIPAL_LEASE_DURATION_MS = 30_000;

export async function acquireGuestBootstrapPrincipalLease(
	input: ConsumeGuestBootstrapInput,
	client: SqlDatabase,
	options: GuestBootstrapPrincipalLeaseOptions = {},
): Promise<{ leaseToken: string; leaseVersion: number }> {
	assertExactOrigin(input.origin, input.expectedOrigin);
	const maximum = input.limits.maximumTemporaryPrincipals;
	if (maximum !== null) assertGuestPrincipalCapacity(maximum);
	return client.$transaction(
		async (tx) => {
			await lockGuestBootstrapCapacity(input.claimHash, tx);
			const leaseToken = randomUUID();
			const leaseMs = options.leaseDurationMs ?? DEFAULT_GUEST_PRINCIPAL_LEASE_DURATION_MS;
			// Read the active override and usage together after the capacity lock.
			// Only an absent override may use the default. JSON null is invalid.
			const [lease] = await tx.$queryRaw<
				Array<{
					now: Date;
					failure: string | null;
					takeover: boolean;
					version: number | null;
				}>
			>`
				WITH tick AS MATERIALIZED (
					SELECT COALESCE(${input.now ?? null}::timestamptz,clock_timestamp()) AS now,
						COALESCE((SELECT CASE WHEN jsonb_typeof(value)='number' THEN value::numeric ELSE 0 END
							FROM (${guestPrincipalOverride}) setting), ${maximum}::numeric) AS maximum
				),
				candidate AS MATERIALIZED (
					SELECT b.id, b.version, tick.now, b."principalLeaseToken" IS NOT NULL AS takeover,
						CASE WHEN (b."principalLeaseToken" IS NULL) <> (b."principalLeaseExpiresAt" IS NULL)
							THEN 'GUEST_BOOTSTRAP_INVALID_STATE'
						WHEN b."principalLeaseExpiresAt" > tick.now THEN 'GUEST_BOOTSTRAP_IN_PROGRESS'
						WHEN tick.maximum IS NULL THEN NULL
						WHEN tick.maximum NOT BETWEEN 1 AND ${BigInt(Number.MAX_SAFE_INTEGER)}
							OR tick.maximum<>trunc(tick.maximum) THEN 'GUEST_PRINCIPAL_CAPACITY_INVALID'
						WHEN EXISTS (
							SELECT 1 FROM "user" WHERE "isAnonymous" IS TRUE
							UNION ALL
							SELECT 1 FROM guest_session_bootstrap WHERE "ownerId" IS NULL
								AND "principalLeaseToken" IS NOT NULL AND "principalLeaseExpiresAt" > tick.now
							OFFSET (tick.maximum::bigint - 1) LIMIT 1
						) THEN 'GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED' END AS failure
					FROM guest_session_bootstrap b JOIN generation_draft d ON d.id=b."claimedDraftId" CROSS JOIN tick
					WHERE b."claimHash"=${input.claimHash} AND b."promotionPeriod"=${input.promotionPeriod}
						AND b."ownerId" IS NULL AND b."completedAt" IS NULL
						AND b."expiresAt">tick.now AND d.status='ACTIVE' AND d."expiresAt">tick.now
					FOR UPDATE OF b
				), acquired AS (
					UPDATE guest_session_bootstrap b SET "principalLeaseToken"=${leaseToken},
						"principalLeaseExpiresAt"=c.now+${leaseMs} * INTERVAL '1 millisecond', version=b.version+1
					FROM candidate c WHERE b.id=c.id AND b.version=c.version AND c.failure IS NULL
						AND b."ownerId" IS NULL AND b."completedAt" IS NULL
					RETURNING b.id, b.version
				)
				SELECT c.now, c.failure, c.takeover, a.version FROM candidate c LEFT JOIN acquired a USING (id)`;
			if (!lease) throw new Error("GUEST_BOOTSTRAP_UNAVAILABLE");
			if (lease.failure) throw new Error(lease.failure);
			if (lease.version === null) throw new Error("GUEST_BOOTSTRAP_LEASE_RACE");
			// A refusal rolls back the lease and both counters before Better Auth runs.
			await enforceGuestBoundaryRateLimits(
				tx,
				"guest-bootstrap",
				lease.now,
				input.limits,
				input.abuseEvidenceTtlMs,
			);
			if (lease.takeover) await deleteUnboundPrincipalByEmail(input.principalEmail, tx);
			return { leaseToken, leaseVersion: lease.version };
		},
		{ isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 30_000 },
	);
}

export async function bindGuestBootstrapPrincipalLease(
	input: {
		claimHash: string;
		leaseToken: string;
		leaseVersion: number;
		userId: string;
		principalEmail: string;
		now?: Date;
	},
	client: SqlDatabase,
): Promise<void> {
	await client.$transaction(async (tx) => {
		await lockGuestBootstrapClaim(input.claimHash, tx);
		// Verify Better Auth's canonical, still-anonymous identity at the
		// fenced write. No user lookup or session cookie is trusted in isolation.
		const bound = await tx.$executeRaw`
			WITH tick AS MATERIALIZED (SELECT COALESCE(${input.now ?? null}::timestamptz,clock_timestamp()) AS now),
			principal AS MATERIALIZED (
				SELECT id FROM "user" WHERE id=${input.userId} AND email=${input.principalEmail}
					AND "isAnonymous" IS TRUE FOR SHARE
			)
			UPDATE guest_session_bootstrap b SET "ownerId"=principal.id,"completedAt"=tick.now,
				"principalLeaseToken"=NULL,"principalLeaseExpiresAt"=NULL,version=b.version+1
			FROM tick,principal WHERE b."claimHash"=${input.claimHash} AND b."ownerId" IS NULL
				AND b."completedAt" IS NULL AND b."principalLeaseToken"=${input.leaseToken}
				AND b."principalLeaseExpiresAt">tick.now AND b.version=${input.leaseVersion}
				AND b."expiresAt">tick.now AND EXISTS (SELECT FROM generation_draft d
					WHERE d.id=b."claimedDraftId" AND d.status='ACTIVE' AND d."expiresAt">tick.now)`;
		if (bound !== 1) throw new Error("GUEST_BOOTSTRAP_LEASE_LOST");
	});
}

export async function cleanupGuestBootstrapPrincipalLease(
	input: {
		claimHash: string;
		leaseToken: string;
		leaseVersion: number;
		principalEmail: string;
	},
	client: SqlDatabase,
): Promise<void> {
	await client.$transaction(async (tx) => {
		await lockGuestBootstrapClaim(input.claimHash, tx);
		const released = await tx.$executeRaw`
            UPDATE guest_session_bootstrap SET "principalLeaseToken"=NULL,"principalLeaseExpiresAt"=NULL,version=version+1
            WHERE "claimHash"=${input.claimHash} AND "ownerId" IS NULL AND "completedAt" IS NULL
              AND "principalLeaseToken"=${input.leaseToken} AND version=${input.leaseVersion}`;
		if (released !== 1) throw new Error("GUEST_BOOTSTRAP_LEASE_LOST");
		await deleteUnboundPrincipalByEmail(input.principalEmail, tx);
	});
}

export async function consumeGuestBootstrap<T>(
	input: ConsumeGuestBootstrapInput,
	createPrincipal: (input: { email: string }) => Promise<{ userId: string; value: T }>,
	client: SqlDatabase,
	options: GuestBootstrapPrincipalLeaseOptions = {},
): Promise<{ userId: string; value: T }> {
	const lease = await acquireGuestBootstrapPrincipalLease(input, client, options);

	try {
		const principal = await createPrincipal({ email: input.principalEmail });
		await bindGuestBootstrapPrincipalLease(
			{
				claimHash: input.claimHash,
				leaseToken: lease.leaseToken,
				leaseVersion: lease.leaseVersion,
				userId: principal.userId,
				principalEmail: input.principalEmail,
				...(input.now ? { now: input.now } : {}),
			},
			client,
		);
		return principal;
	} catch (error) {
		await cleanupGuestBootstrapPrincipalLease(
			{
				claimHash: input.claimHash,
				leaseToken: lease.leaseToken,
				leaseVersion: lease.leaseVersion,
				principalEmail: input.principalEmail,
			},
			client,
		);
		throw error;
	}
}

async function deleteUnboundPrincipalByEmail(
	email: string,
	tx: Pick<SqlExecutor, "$executeRaw">,
): Promise<void> {
	await tx.$executeRaw`DELETE FROM "user" WHERE email=${email} AND "isAnonymous" IS TRUE`;
}

async function lockGuestBootstrapClaim(
	claimHash: string,
	tx: Pick<SqlExecutor, "$executeRaw">,
): Promise<void> {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${claimHash}, 0))`;
}

type RateCount = { scope: string | null; requestCount: bigint | null };

export async function enforceGuestBoundaryRateLimits(
	tx: Pick<SqlExecutor, "$queryRaw">,
	prefix: "guest-bootstrap" | "guest-generate",
	now: Date,
	limits: GuestBoundaryAbuseLimits,
	evidenceTtlMs?: number,
): Promise<void> {
	const rate = guestRateLimits(prefix, now, limits, evidenceTtlMs);
	rate.check(await tx.$queryRaw<RateCount[]>(rate.increment()));
}

// One ordered write. All three callers roll back the owning transaction on
// refusal, so a later window can never consume a rejected request.
function guestRateLimits(
	prefix: "guest-upload" | "guest-bootstrap" | "guest-generate",
	now: Date,
	limits: GuestBoundaryAbuseLimits,
	evidenceTtlMs = 86_400_000,
	upload?: { id: string; scope: string; browser: string; sessionId: string; expiresAt: Date },
) {
	function window(scope: string, ms: number, maximum: number, subject = "global") {
		const start = Math.floor(now.getTime() / ms) * ms;
		return {
			scope: prefix + ":" + scope,
			subject,
			maximum: BigInt(maximum).toString(),
			start: new Date(start),
			end: new Date(start + ms),
			expires: new Date(start + ms + evidenceTtlMs),
		};
	}
	const windows = [
		...(upload
			? [
					window("browser:hour", 3_600_000, 8, upload.browser),
					{
						id: upload.id,
						scope: upload.scope,
						subject: upload.sessionId,
						maximum: "1",
						start: new Date(0),
						end: upload.expiresAt,
						expires: new Date(Math.max(upload.expiresAt.getTime(), now.getTime() + evidenceTtlMs)),
					},
				]
			: []),
		window("global:minute", 60_000, limits.maximumGlobalRequestsPerMinute),
		window("global:hour", 3_600_000, limits.maximumGlobalRequestsPerHour),
	];
	const increment = (condition = Prisma.empty) => Prisma.sql`
		INSERT INTO guest_abuse_bucket
			(id,scope,"subjectHash","windowStart","windowEnd","requestCount","rejectionCount","expiresAt",version,"updatedAt")
		SELECT COALESCE(w->>'id', gen_random_uuid()::text), w->>'scope', w->>'subject', (w->>'start')::timestamptz,
			(w->>'end')::timestamptz, 1, 0, (w->>'expires')::timestamptz, 0, now()
		FROM jsonb_array_elements(${JSON.stringify(windows)}::jsonb) WITH ORDINALITY AS items(w,position)
		${condition}
		ORDER BY position
		ON CONFLICT (scope,"subjectHash","windowStart") DO UPDATE
		SET "requestCount" = guest_abuse_bucket."requestCount" + 1,
			version = guest_abuse_bucket.version + 1, "updatedAt" = now()
		RETURNING scope, "requestCount"`;
	function check(results: RateCount[]) {
		let retryAt: number | undefined;
		for (const { scope, maximum, end } of windows) {
			const count = results.find((row) => row.scope === scope)?.requestCount;
			if (count == null || count > BigInt(maximum)) retryAt = Math.max(retryAt ?? 0, end.getTime());
		}
		if (retryAt === undefined) return;
		if (prefix === "guest-upload")
			throw Object.assign(new Error("GUEST_UPLOAD_RATE_LIMITED"), { retryAt });
		throw new Error(
			prefix === "guest-bootstrap"
				? "GUEST_TEMPORARY_USER_CAP_EXCEEDED"
				: "GUEST_GLOBAL_RATE_LIMIT",
		);
	}
	return { increment, check };
}

function assertExactOrigin(actualValue: string | null, expectedValue: string): void {
	let actual: URL;
	let expected: URL;
	try {
		if (!actualValue) throw new Error("missing");
		actual = new URL(actualValue);
		expected = new URL(expectedValue);
	} catch {
		throw new Error("FORBIDDEN_ORIGIN");
	}
	if (actualValue !== actual.origin || actual.origin !== expected.origin) {
		throw new Error("FORBIDDEN_ORIGIN");
	}
}
