import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Prisma } from "#prisma-runtime-client";

vi.mock("../../client", () => ({
	getRequestSqlDatabase: (client: unknown) => client,
	getDatabaseClient: () => {
		throw new Error("Unexpected implicit database connection");
	},
}));
vi.mock("./credits", () => ({
	releaseCreditsInTransaction: vi.fn(),
	reserveCreditsInTransaction: vi.fn(),
}));

import { expireGuestMediaTransaction } from "./guest-retention";

const schema = `guest_queue_${randomUUID().replaceAll("-", "")}`;
const now = new Date("2026-10-19T12:00:00Z");
let pool: Pool;
beforeAll(async () => {
	const raw = process.env.TEST_DATABASE_URL;
	if (!raw) throw new Error("TEST_DATABASE_URL_REQUIRED");
	const url = new URL(raw);
	if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !url.pathname.includes("test"))
		throw new Error("ISOLATED_TEST_DATABASE_REQUIRED");
	pool = new Pool({ connectionString: raw });
	await pool.query(`CREATE SCHEMA "${schema}"`);
	await pool.query(
		`CREATE TABLE "${schema}".generation_job (id text PRIMARY KEY, "serviceClass" public."GenerationServiceClass", status public."GenerationJobStatus", "createdAt" timestamptz, "guestTrialId" text, "executionEngine" text DEFAULT 'legacy')`,
	);
	await pool.query(
		`CREATE TABLE "${schema}".guest_media_trial (id text PRIMARY KEY, "expiresAt" timestamptz, "sourceAssetId" text, "currentJobId" text, "consumedJobId" text, "providerBoundaryAt" timestamptz, "riskState" text DEFAULT 'HELD')`,
	);
	await pool.query(
		`CREATE TABLE "${schema}".media_asset (id text PRIMARY KEY, "deleteAfter" timestamptz, "deletedAt" timestamptz, status public."MediaAssetStatus")`,
	);
	await pool.query(
		`CREATE TABLE "${schema}".generation_attempt (id text PRIMARY KEY, "jobId" text)`,
	);
	for (const [id, ageMinutes, trialMinutes, fileMinutes] of [
		["waiting-valid", 30, 60, 60],
		["expired-trial", 30, -1, 60],
		["expired-file", 5, 60, -1],
		["unknown-fenced", 30, -1, -1],
	] as const) {
		await pool.query(
			`INSERT INTO "${schema}".generation_job VALUES ($1,'GUEST_SLOW','DISPATCH_QUEUED',$2,$1)`,
			[id, new Date(now.getTime() - ageMinutes * 60_000)],
		);
		await pool.query(`INSERT INTO "${schema}".guest_media_trial VALUES ($1,$2,$1,$1)`, [
			id,
			new Date(now.getTime() + trialMinutes * 60_000),
		]);
		await pool.query(`INSERT INTO "${schema}".media_asset VALUES ($1,$2,NULL,'READY')`, [
			id,
			new Date(now.getTime() + fileMinutes * 60_000),
		]);
	}
	await pool.query(
		`INSERT INTO "${schema}".generation_attempt VALUES ('unknown-attempt','unknown-fenced')`,
	);
});
afterAll(async () => {
	if (pool) {
		await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
		await pool.end();
	}
});

describe("guest provider queue expiry", () => {
	it("selects real trial or file expiry, keeps a valid 30-minute wait, and excludes any send-fenced request", async () => {
		const client = await pool.connect();
		const selected: string[] = [];
		try {
			await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
			await client.query(`SET LOCAL search_path TO "${schema}", public`);
			const tx = {
				$queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
					const sql = Prisma.sql(strings, ...values);
					if (!sql.text.includes("FOR UPDATE OF job, trial SKIP LOCKED")) return [];
					const result = await client.query<{ id: string }>(sql.text, sql.values);
					selected.push(...result.rows.map((row) => row.id));
					return result.rows;
				},
				// Stop after exercising the real expiry selector. Settlement/cancellation
				// is covered by the existing full Prisma lifecycle integration suite.
				generationJob: { update: vi.fn() },
				$executeRaw: vi.fn(async () => 0),
			};
			await expireGuestMediaTransaction({ now, limit: 10 }, {
				$transaction: async (operation: (value: typeof tx) => Promise<unknown>) => operation(tx),
			} as never);
			expect(selected.sort()).toEqual(["expired-file", "expired-trial"]);
			expect(tx.generationJob.update).not.toHaveBeenCalled();
			await client.query("ROLLBACK");
		} finally {
			await client.query("ROLLBACK");
			client.release();
		}
	});
});
