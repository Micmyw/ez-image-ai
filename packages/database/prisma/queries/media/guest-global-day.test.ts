import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { Prisma } from "#prisma-runtime-client";

import { fingerprintGenerationQuoteSecurityPayload } from "./quotes";

vi.mock("../../client", () => ({
	getRequestSqlDatabase: (client: unknown) => client,
	getDatabaseClient: () => {
		throw new Error("Unexpected implicit database connection");
	},
}));
vi.mock("./credits", () => ({
	reserveSponsoredGuestCredits: vi.fn(),
}));

import { createGuestGenerationTransaction } from "./guest-admission";
import {
	acquireGuestBootstrapPrincipalLease,
	createGuestMediaUploadIntentTransaction,
} from "./guest-bootstrap";

const now = new Date("2026-10-19T12:00:00Z");
const hash = "a".repeat(64);
const limits = {
	maximumTemporaryPrincipals: 100,
	maximumGlobalRequestsPerMinute: 100,
	maximumGlobalRequestsPerHour: 100,
};
const boundaries = ["upload", "bootstrap", "generate"] as const;

function statement(sql: Prisma.Sql | TemplateStringsArray, ...values: unknown[]) {
	return "text" in sql ? sql : Prisma.sql(sql, ...values);
}

const pgTestUrl = process.env.GUEST_BOUNDARY_PG_TEST_DATABASE_URL;
describe.skipIf(!pgTestUrl)("PostgreSQL guest network boundary regression", () => {
	let connection: import("pg").Client;
	const schema = `guest_boundary_${crypto.randomUUID().replaceAll("-", "")}`;
	beforeAll(async () => {
		const url = new URL(pgTestUrl!);
		if (
			!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
			!/test/i.test(url.pathname)
		) {
			throw new Error("LOCAL_GUEST_TEST_DATABASE_REQUIRED");
		}
		const { Client } = await import("pg");
		connection = new Client({ connectionString: pgTestUrl });
		await connection.connect();
		await connection.query(`CREATE SCHEMA "${schema}"`);
		await connection.query(`SET search_path TO "${schema}"`);
		await connection.query(`CREATE TABLE "user" ("isAnonymous" boolean NOT NULL);
CREATE TABLE runtime_config_override ("configKey" text, value jsonb, version int, active boolean, "revertedAt" timestamptz);
			CREATE TABLE generation_draft (id text PRIMARY KEY, status text, "expiresAt" timestamptz);
			CREATE TABLE media_upload_session (id text PRIMARY KEY, status text);
			CREATE TABLE guest_session_bootstrap (id text PRIMARY KEY, "ownerId" text, "claimHash" text, "promotionPeriod" text,
				"claimedDraftId" text, "expiresAt" timestamptz, "completedAt" timestamptz, version int DEFAULT 0,
				"principalLeaseToken" text, "principalLeaseExpiresAt" timestamptz)`);
		await connection.query(`CREATE TABLE guest_abuse_bucket (
      id text PRIMARY KEY, scope text NOT NULL, "subjectHash" text NOT NULL,
      "windowStart" timestamptz NOT NULL, "windowEnd" timestamptz NOT NULL,
      "requestCount" bigint NOT NULL, "rejectionCount" bigint NOT NULL,
      "expiresAt" timestamptz NOT NULL, version integer NOT NULL, "updatedAt" timestamptz NOT NULL,
      UNIQUE(scope, "subjectHash", "windowStart"))`);
	});
	afterAll(async () => {
		if (!connection) return;
		await connection.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		await connection.end();
	});
	it.each(boundaries)(
		"allows independent %s guests sharing one network using real PostgreSQL buckets",
		async (boundary) => {
			await connection.query("TRUNCATE guest_abuse_bucket");
			const admissionTime = boundary === "upload" ? new Date() : now;
			for (const [scope, windowMs] of [
				["ip:ten-minute", 600_000],
				["ip:day", 86_400_000],
				["subnet:day", 86_400_000],
			] as const) {
				const start = new Date(Math.floor(admissionTime.getTime() / windowMs) * windowMs);
				const end = new Date(start.getTime() + windowMs);
				await connection.query(
					"INSERT INTO guest_abuse_bucket VALUES ($1,$2,$3,$4,$5,100,0,$6,0,$4)",
					[
						crypto.randomUUID(),
						`guest-${boundary}:launch:${scope}`,
						hash,
						start,
						end,
						new Date(end.getTime() + 86_400_000),
					],
				);
			}
			for (let index = 0; index < 3; index++) {
				const fixture = boundaryFixture(
					boundary,
					"global:day",
					limits.maximumTemporaryPrincipals,
					`upload-${index}`,
					String(index).repeat(64),
				);
				if (boundary === "bootstrap") {
					const id = `upload-${index}`;
					await connection.query(`INSERT INTO generation_draft VALUES ($1,'ACTIVE',$2)`, [
						id,
						new Date(now.getTime() + 60_000),
					]);
					await connection.query(
						`INSERT INTO guest_session_bootstrap
						(id,"claimHash","promotionPeriod","claimedDraftId","expiresAt") VALUES ($1,$1,'launch',$1,$2)`,
						[id, new Date(now.getTime() + 60_000)],
					);
				}
				fixture.tx.$queryRaw.mockImplementation(async (sql, ...values) => {
					const query = statement(sql, ...values);
					if (query.text.includes('"guest_session_bootstrap"')) return [fixture.admission];
					if (query.text.includes("guest_risk_budget_bucket")) throw fixture.passedRateChecks;
					const result = await connection.query(query.text, query.values);
					return result.rows;
				});
				if (boundary === "bootstrap")
					await expect(fixture.run()).resolves.toMatchObject({
						leaseToken: expect.any(String),
						leaseVersion: 1,
					});
				else await expect(fixture.run()).rejects.toBe(fixture.passedRateChecks);
			}
			const { rows } = await connection.query(
				'SELECT scope, "requestCount" FROM guest_abuse_bucket ORDER BY scope',
			);
			const globalRows = rows.filter(({ scope }) => scope.includes(":global:"));
			expect(globalRows).toHaveLength(2);
			expect(
				globalRows.every(
					({ scope, requestCount }) =>
						/^guest-(upload|bootstrap|generate):global:(minute|hour)$/.test(scope) &&
						requestCount === "3",
				),
			).toBe(true);
			expect(
				rows
					.filter(({ scope }) => /:ip:|:subnet:/.test(scope))
					.map(({ requestCount }) => requestCount),
			).toEqual(["100", "100", "100"]);
		},
	);
});

describe("guest admission without a global daily request cap", () => {
	beforeEach(() => vi.stubEnv("VIDEO_V1_PROVIDER_CONCURRENCY", ""));
	afterEach(() => vi.unstubAllEnvs());
	it("admits the next guest without counting existing guest identities when uncapped", async () => {
		const fixture = boundaryFixture("bootstrap", "global:day", null);
		fixture.usage.owners = 100;
		await expect(fixture.run()).resolves.toMatchObject({
			leaseToken: expect.any(String),
			leaseVersion: 1,
		});
		expect(fixture.tx.$executeRaw).toHaveBeenCalledOnce();
		expect(fixture.tx.$executeRaw.mock.calls[0][0].join("")).toContain(
			"guest-bootstrap-cap:global",
		);
		expect(fixture.tx.$queryRaw).toHaveBeenCalledTimes(2);
		const lease = statement(...fixture.tx.$queryRaw.mock.calls[0]!);
		expect(lease.text).toContain("runtime_config_override");
		expect(lease.text).toContain("UPDATE guest_session_bootstrap");
		expect(lease.text).toContain("WHEN tick.maximum IS NULL THEN NULL");
		expect(fixture.scopes).toEqual([
			"guest-bootstrap:global:minute",
			"guest-bootstrap:global:hour",
		]);
	});
	it("keeps the minute rate limit with no total capacity cap", async () => {
		const fixture = boundaryFixture("bootstrap", "global:minute", null);
		await expect(fixture.run()).rejects.toThrow("GUEST_TEMPORARY_USER_CAP_EXCEEDED");
		expect(fixture.scopes).toContain("guest-bootstrap:global:minute");
	});
	it("uses the saved administrator capacity when the deployment default is full", async () => {
		const fixture = boundaryFixture("bootstrap");
		fixture.usage.owners = 100;
		fixture.usage.override = 200;
		await expect(fixture.run()).resolves.toMatchObject({
			leaseToken: expect.any(String),
			leaseVersion: 1,
		});
	});
	it("stops creating guest identities at a lowered administrator capacity", async () => {
		const fixture = boundaryFixture("bootstrap", "global:day", null);
		fixture.usage.owners = 20;
		fixture.usage.override = 10;
		await expect(fixture.run()).rejects.toThrow("GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED");
		expect(fixture.scopes).toEqual([]);
	});
	it("counts active identity creation leases against the saved capacity", async () => {
		const fixture = boundaryFixture("bootstrap");
		fixture.usage.owners = 19;
		fixture.usage.leases = 1;
		fixture.usage.override = 20;
		await expect(fixture.run()).rejects.toThrow("GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED");
	});
	it("keeps the lifetime receipt independent from task-count admission", async () => {
		const fixture = boundaryFixture("generate");
		fixture.admission.trialUsed = true;
		await expect(fixture.run()).rejects.toThrow("GUEST_TRIAL_UNAVAILABLE");
		expect(fixture.holdRisk).not.toHaveBeenCalled();
	});
	it.each([
		[{ tokenAccepted: false, linkInProgress: true }, "TURNSTILE_REPLAYED"],
		[{ linkInProgress: true, trialUsed: true, anonymous: false }, "GUEST_LINK_IN_PROGRESS"],
		[{ trialUsed: true, anonymous: false }, "GUEST_TRIAL_UNAVAILABLE"],
		[{ anonymous: false }, "GUEST_OWNER_UNAVAILABLE"],
		[{ deleteAfter: null }, "GUEST_INPUT_UNAVAILABLE"],
		[{ now: new Date(now.getTime() + 60_000) }, "TURNSTILE_EXPIRED"],
	] as const)("preserves the locked admission refusal for %j", async (change, error) => {
		const fixture = boundaryFixture("generate");
		Object.assign(fixture.admission, change);
		await expect(fixture.run()).rejects.toThrow(error);
		expect(fixture.tx.$queryRaw).toHaveBeenCalledOnce();
		const sql = statement(...fixture.tx.$queryRaw.mock.calls[0]!).text;
		expect(sql).toContain("FROM generation_job job");
		expect(sql).toContain('"guest_session_bootstrap"');
		expect(sql).toContain("NOT EXISTS (SELECT FROM replay)");
		expect(fixture.scopes).toEqual([]);
		expect(fixture.holdRisk).not.toHaveBeenCalled();
	});
	it("does not reject by estimated queue depth or queue time before the actual file expires", async () => {
		const fixture = boundaryFixture("generate");
		fixture.holdRisk.mockResolvedValue([{ slow: false, queueDepth: 80 }]);
		await expect(fixture.run()).rejects.toThrow("GUEST_PRICE_CHANGED");
		expect(fixture.resolveCanonicalQuote).toHaveBeenCalledOnce();
		expect(fixture.issue).not.toHaveBeenCalled();
	});
	it("preserves the risk denial before price validation when the bucket refuses the hold", async () => {
		const fixture = boundaryFixture("generate");
		fixture.holdRisk.mockResolvedValue([]);
		await expect(fixture.run()).rejects.toThrow("GUEST_RISK_CAPACITY");
		expect(fixture.holdRisk).toHaveBeenCalledOnce();
		expect(fixture.resolveCanonicalQuote).not.toHaveBeenCalled();
		expect(fixture.issue).not.toHaveBeenCalled();
	});
	it.each([
		[0n, "GUEST_PRICE_CHANGED"],
		[-1n, "GUEST_PRICE_CHANGED"],
		[207_000n, "GUEST_RISK_CAPACITY"],
		[230_001n, "GUEST_RISK_CAPACITY"],
	] as const)(
		"rejects invalid or over-budget first holds (%s) before inserting",
		async (costMicros, error) => {
			const fixture = boundaryFixture("generate");
			await expect(fixture.run({ costMicros })).rejects.toThrow(error);
			expect(fixture.holdRisk).not.toHaveBeenCalled();
			expect(fixture.resolveCanonicalQuote).not.toHaveBeenCalled();
		},
	);
	it.each([false, true])("uses one atomic hold for the queue estimate (slow=%s)", async (slow) => {
		const fixture = boundaryFixture("generate");
		fixture.holdRisk.mockResolvedValue([{ slow, queueDepth: 0 }]);
		fixture.resolveCanonicalQuote.mockResolvedValue({
			productKey: "image-nano-banana-2-lite",
			catalogVersion: "catalog-v1",
			pricingVersion: "pricing-v1",
			credits: 5n,
			costMicros: 23_000n,
			pricingSnapshot: {},
		});
		const riskBudgetMicros = slow ? 230_000n : null;
		await expect(fixture.run({ riskBudgetMicros })).rejects.toBe(fixture.passedRateChecks);
		expect(fixture.holdRisk).toHaveBeenCalledExactlyOnceWith(
			"launch",
			23_000n,
			riskBudgetMicros,
			new Date(now.getTime() + 60_000),
			"launch",
			expect.arrayContaining(["RESERVED", "PROVIDER_PENDING"]),
			60,
		);
		expect(fixture.issue).toHaveBeenCalledOnce();
		const issued = fixture.issue.mock.calls[0]![0] as Prisma.Sql;
		expect(issued.text).toContain("INSERT INTO guest_media_trial");
		expect(issued.text).toContain("INSERT INTO generation_job ");
		expect(issued.values).toEqual(
			expect.arrayContaining([23_000n, new Date(now.getTime() + (slow ? 2_000 : 0))]),
		);
	});
	it("does not reject guest admission when other owners occupy provider execution capacity", async () => {
		vi.stubEnv("VIDEO_V1_PROVIDER_CONCURRENCY", "1");
		const fixture = boundaryFixture("generate");
		await expect(fixture.run()).rejects.toBe(fixture.passedRateChecks);
		expect(fixture.scopes).toHaveLength(2);
	});

	it.each(boundaries)(
		"does not share IP or subnet quotas during %s admission",
		async (boundary) => {
			for (const scope of ["launch:ip:ten-minute", "launch:ip:day", "launch:subnet:day"]) {
				const fixture = boundaryFixture(boundary, scope);
				if (boundary === "bootstrap") {
					await expect(fixture.run()).resolves.toMatchObject({
						leaseToken: expect.any(String),
						leaseVersion: 1,
					});
				} else {
					await expect(fixture.run()).rejects.toBe(fixture.passedRateChecks);
				}
				expect(fixture.counts.get(`${fixture.prefix}:${scope}`)).toBe(100n);
				expect(fixture.scopes).toEqual([
					...(boundary === "upload"
						? ["guest-upload:browser:hour", `guest-upload-active:${hash}`]
						: []),
					`${fixture.prefix}:global:minute`,
					`${fixture.prefix}:global:hour`,
				]);
			}
		},
	);

	it("computes the display estimate by campaign without an IP predicate", async () => {
		const fixture = boundaryFixture("generate");
		await expect(fixture.run()).rejects.toBe(fixture.passedRateChecks);
		const hold = statement(...fixture.tx.$queryRaw.mock.calls.at(-1)!).text;
		expect(hold).toContain('t."promotionPeriod"');
		expect(hold).not.toMatch(/ipHash|subnetHash/);
	});

	it.each(boundaries)(
		"ignores a full legacy global-day bucket during %s admission",
		async (boundary) => {
			const fixture = boundaryFixture(boundary);

			if (boundary === "bootstrap") {
				await expect(fixture.run()).resolves.toMatchObject({
					leaseToken: expect.any(String),
					leaseVersion: 1,
				});
			} else {
				// Stop at the first downstream business boundary after the real rate checks.
				await expect(fixture.run()).rejects.toBe(fixture.passedRateChecks);
			}

			expect(fixture.scopes).toEqual(
				expect.arrayContaining([
					`${fixture.prefix}:global:minute`,
					`${fixture.prefix}:global:hour`,
				]),
			);
			expect(fixture.scopes).toHaveLength(boundary === "upload" ? 4 : 2);
			expect(
				fixture.tx.$queryRaw.mock.calls.filter((args) =>
					statement(...args).text.includes(
						'ON CONFLICT (scope,"subjectHash","windowStart") DO UPDATE',
					),
				),
			).toHaveLength(1);
			if (boundary === "upload") {
				expect(fixture.tx.$executeRaw).toHaveBeenCalledOnce();
				expect(fixture.tx.$queryRaw).toHaveBeenCalledOnce();
				expect(fixture.tx.$executeRaw).toHaveBeenCalledBefore(fixture.tx.$queryRaw);
			}
			if (boundary === "generate") {
				const [sql, keys] = fixture.tx.$executeRaw.mock.calls[0] ?? [];
				expect(sql.join("?")).toContain("ORDER BY position");
				expect(JSON.parse(keys)).toEqual([
					`guest-device:${hash}`,
					`guest-entitlement:browser:${hash}`,
					"guest-entitlement:owner:guest-owner",
					"guest-owner-promotion:guest-owner:launch",
				]);
			}
			expect(fixture.counts.get(`${fixture.prefix}:global:day`)).toBe(100n);
		},
	);

	it.each(
		boundaries.flatMap(
			(boundary) =>
				[
					[
						boundary,
						"global:minute",
						boundary === "generate"
							? "GUEST_GLOBAL_RATE_LIMIT"
							: boundary === "upload"
								? "GUEST_UPLOAD_RATE_LIMITED"
								: "GUEST_TEMPORARY_USER_CAP_EXCEEDED",
					],
					[
						boundary,
						"global:hour",
						boundary === "generate"
							? "GUEST_GLOBAL_RATE_LIMIT"
							: boundary === "upload"
								? "GUEST_UPLOAD_RATE_LIMITED"
								: "GUEST_TEMPORARY_USER_CAP_EXCEEDED",
					],
				] as const,
		),
	)("retains the %s %s request limit", async (boundary, scope, errorCode) => {
		const fixture = boundaryFixture(boundary, scope);

		await expect(fixture.run()).rejects.toThrow(errorCode);
		expect(fixture.scopes).toContain(`${fixture.prefix}:${scope}`);
		expect(fixture.scopes).not.toContain(`${fixture.prefix}:global:day`);
	});
});

function boundaryFixture(
	boundary: (typeof boundaries)[number],
	blockedScope = "global:day",
	maximumTemporaryPrincipals: number | null = limits.maximumTemporaryPrincipals,
	uploadSessionId = "upload-1",
	uploadBrowser = hash,
) {
	const prefix = `guest-${boundary}`;
	const scopes: string[] = [];
	const counts = new Map([
		[`${prefix}:global:day`, 100n],
		[`${prefix}:${blockedScope}`, 100n],
	]);
	const passedRateChecks = new Error("DOWNSTREAM_BUSINESS_CHECK_REACHED");
	const holdRisk = vi.fn().mockRejectedValue(passedRateChecks);
	const issue = vi.fn().mockRejectedValue(passedRateChecks);
	const expiresAt = new Date(now.getTime() + 60_000);
	const admission = {
		now,
		deleteAfter: expiresAt,
		validUntil: expiresAt,
		tokenAccepted: true,
		anonymous: true,
		linkInProgress: false,
		trialUsed: false,
	};
	const usage = { owners: 0, leases: 0, override: undefined as number | undefined };
	const tx = {
		$executeRaw: vi.fn().mockResolvedValue(1),
		$queryRaw: vi.fn(async (sql: Prisma.Sql | TemplateStringsArray, ...values: unknown[]) => {
			const query = statement(sql, ...values);
			if (query.text.includes("UPDATE guest_session_bootstrap")) {
				const maximum = usage.override ?? (values[2] as number | null);
				const full = maximum !== null && usage.owners + usage.leases >= maximum;
				return [
					{
						now,
						takeover: false,
						version: full ? null : 1,
						failure: full ? "GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED" : null,
					},
				];
			}
			if (query.text.includes('"guest_session_bootstrap"')) return [admission];
			if (query.text.includes("guest_risk_budget_bucket")) return holdRisk(...values);
			if (query.text.includes("INSERT INTO guest_media_trial")) return issue(query);
			const windows = JSON.parse(query.values.at(-1) as string) as { scope: string }[];
			return windows.map(({ scope }) => {
				scopes.push(scope);
				const count = (counts.get(scope) ?? 0n) + 1n;
				counts.set(scope, count);
				return { scope, requestCount: count, receiptId: null, available: true, expired: false };
			});
		}),
	};
	const client = {
		...tx,
		$transaction: vi.fn(
			async (
				operation: (transaction: typeof tx) => unknown,
				options?: { isolationLevel?: string },
			) => {
				if (boundary === "upload" && options?.isolationLevel === "Serializable")
					throw passedRateChecks;
				return operation(tx);
			},
		),
	};
	const resolveCanonicalQuote = vi.fn().mockRejectedValue(passedRateChecks);
	const run = ({
		riskBudgetMicros = 230_000n,
		costMicros = 23_000n,
	}: {
		riskBudgetMicros?: bigint | null;
		costMicros?: bigint;
	} = {}) => {
		if (boundary === "upload")
			return createGuestMediaUploadIntentTransaction(
				{
					assetId: "asset-1",
					sessionId: uploadSessionId,
					ownerType: "USER",
					ownerId: "guest-owner",
					kind: "INPUT",
					objectKey: "final.png",
					stagingObjectKey: "staging.png",
					mimeType: "image/png",
					expectedBytes: 8n,
					completionTokenHash: hash,
					expiresAt: new Date(Date.now() + 60_000),
					multipartUploadId: null,
					limits: { maximumActiveSessions: 1, maximumReservedBytes: 10_000n },
					capabilityVersion: "capability-v1",
					promotionPeriod: "launch",
					originHash: hash,
					expectedSha256: hash,
					deleteAfter: new Date(Date.now() + 86_400_000),
					browserSubjectHash: uploadBrowser,
					finalizationToken: "leased",
					abuseLimits: limits,
				},
				client as never,
			);
		if (boundary === "bootstrap")
			return acquireGuestBootstrapPrincipalLease(
				{
					claimHash: uploadSessionId,
					expectedOrigin: "https://example.test",
					origin: "https://example.test",
					principalEmail: "guest@anonymous.invalid",
					promotionPeriod: "launch",
					limits: { ...limits, maximumTemporaryPrincipals },
					now,
				},
				client as never,
			);
		const quote = {
			ownerType: "USER" as const,
			ownerId: "guest-owner",
			submittedByUserId: "guest-owner",
			productKey: "image-nano-banana-2-lite",
			catalogVersion: "catalog-v1",
			pricingVersion: "pricing-v1",
			credits: 5n,
			costMicros,
			inputSnapshot: { kind: "image-to-image", skuKey: "nano-banana-2-lite-1k" },
			pricingSnapshot: {},
			expiresAt,
		};
		return createGuestGenerationTransaction(
			{
				ownerId: "guest-owner",
				promotionPeriod: "launch",
				capabilityVersion: "capability-v1",
				sourceSessionHash: hash,
				browserSubjectHash: hash,
				freeEligibility: "eligible",
				deviceHash: hash,
				ipHash: hash,
				subnetHash: hash,
				idempotencyKey: "guest-generation-1",
				idempotencyFingerprint: hash,
				denialSubjectHash: hash,
				turnstile: { tokenHash: hash, challengeTimestamp: now, expiresAt },
				sourceDraftId: "draft-1",
				sourceBootstrapId: "bootstrap-1",
				sourceAssetId: "asset-1",
				sourceAssetChecksum: hash,
				now,
				retentionMs: 60_000,
				serviceTimeMs: 1_000,
				maximumBytes: 10 * 1024 * 1024,
				...limits,
				abuseEvidenceTtlMs: 60_000,
				riskBudgetMicros,
				sponsorCredits: 5n,
				assetModeration: { provider: "test", ruleVersion: "rule-v1", policyVersion: "policy-v1" },
				quote: {
					...quote,
					moderation: {
						decision: "ALLOW",
						provider: "test",
						ruleVersion: "rule-v1",
						reasonCode: "TEST_ALLOW",
						inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quote),
					},
				},
			},
			client as never,
			resolveCanonicalQuote as never,
		);
	};
	return {
		run,
		prefix,
		scopes,
		counts,
		passedRateChecks,
		tx,
		resolveCanonicalQuote,
		holdRisk,
		issue,
		usage,
		admission,
	};
}
