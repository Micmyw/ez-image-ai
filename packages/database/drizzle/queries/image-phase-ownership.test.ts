import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Prisma } from "#prisma-runtime-client";

import * as prisma from "../../prisma/queries/media/image-phase-ownership";
import type { ImagePhaseLease } from "../../shared/image-phase-ownership";
import * as drizzle from "./image-phase-ownership";

const now = new Date("2026-10-22T10:00:00.000Z");
const phase = { kind: "verification", assetId: "asset-1", generation: 7 } as const;
const owner = {
	workflowId: "workflow-1",
	phaseKey: "10000000-0000-4000-8000-000000000001",
	epoch: 4,
};
const lease: ImagePhaseLease = { ...owner, leasedUntil: new Date(now.getTime() + 30_000) };
const uuid = "20000000-0000-4000-8000-000000000001";

type Adapter = "Prisma" | "Drizzle";
type Call = { sql: string; params: unknown[] };

// Only SQL construction and returned-record handling are exercised here. This
// does not execute PostgreSQL, acquire database locks or certify cleanup races.
function harness(adapter: Adapter, responses: Record<string, unknown>[][]) {
	const calls: Call[] = [];
	const record = (sql: string, params: unknown[]) => {
		calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
	};
	if (adapter === "Prisma") {
		const run = (strings: TemplateStringsArray, ...params: unknown[]) => {
			const query = Prisma.sql(strings, ...params);
			record(query.text, query.values);
			return responses.shift() ?? [];
		};
		const tx = {
			$queryRaw: async (...args: Parameters<typeof run>) => run(...args),
			$executeRaw: async (...args: Parameters<typeof run>) => run(...args).length,
		} as unknown as Parameters<typeof prisma.claimImagePhaseOwnerInTransaction>[1];
		return {
			calls,
			claim: (input: Parameters<typeof prisma.claimImagePhaseOwnerInTransaction>[0]) =>
				prisma.claimImagePhaseOwnerInTransaction(input, tx),
			get: (input: Parameters<typeof prisma.getImagePhaseOwner>[0]) =>
				prisma.getImagePhaseOwner(input, tx),
			current: (input: Parameters<typeof prisma.isImagePhaseOwnerCurrent>[0], receipt = owner) =>
				prisma.isImagePhaseOwnerCurrent(input, receipt, tx),
			cleanup: (limit: number) => prisma.deleteExpiredImagePhaseOwners({ limit }, tx),
			wait: (includeProcessingLease = true) =>
				prisma.getProviderEventDeliveryWait(
					{ eventId: "event", attemptId: "attempt", includeProcessingLease },
					tx,
				),
		};
	}
	const dialect = new PgDialect();
	const tx = {
		execute: vi.fn(async (statement: SQL) => {
			const query = dialect.sqlToQuery(statement);
			record(query.sql, query.params);
			const rows = responses.shift() ?? [];
			return { rows, rowCount: rows.length };
		}),
	} as unknown as Parameters<typeof drizzle.claimImagePhaseOwnerInTransaction>[1];
	return {
		calls,
		claim: (input: Parameters<typeof drizzle.claimImagePhaseOwnerInTransaction>[0]) =>
			drizzle.claimImagePhaseOwnerInTransaction(input, tx),
		get: (input: Parameters<typeof drizzle.getImagePhaseOwner>[0]) =>
			drizzle.getImagePhaseOwner(input, tx),
		current: (input: Parameters<typeof drizzle.isImagePhaseOwnerCurrent>[0], receipt = owner) =>
			drizzle.isImagePhaseOwnerCurrent(input, receipt, tx),
		cleanup: (limit: number) => drizzle.deleteExpiredImagePhaseOwners({ limit }, tx),
		wait: (includeProcessingLease = true) =>
			drizzle.getProviderEventDeliveryWait(
				{ eventId: "event", attemptId: "attempt", includeProcessingLease },
				tx,
			),
	};
}

afterEach(() => vi.restoreAllMocks());

describe.each(["Prisma", "Drizzle"] as const)(
	"%s phase ownership persistence contract",
	(adapter) => {
		it.each([true, false])(
			"returns a database-clock callback wait (processing=%s)",
			async (includeProcessingLease) => {
				const test = harness(adapter, [[{ retryAfterMs: 599_123 }]]);
				expect(await test.wait(includeProcessingLease)).toBe(599_123);
				expect(test.calls[0]?.params).toEqual(["attempt", includeProcessingLease, "event"]);
				expect(test.calls[0]?.sql).toContain('owner."leasedUntil" - clock_timestamp()');
				expect(test.calls[0]?.sql).toContain('event."processingLeasedUntil" - clock_timestamp()');
			},
		);
		it.each([undefined, -1, Number.NaN, "60000"])(
			"rejects an unavailable or invalid callback wait %s",
			async (retryAfterMs) => {
				const test = harness(adapter, [retryAfterMs === undefined ? [] : [{ retryAfterMs }]]);
				await expect(test.wait()).rejects.toThrow("INVALID_PROVIDER_EVENT_WAIT");
			},
		);
		it.each([phase, { kind: "generation", attemptId: "attempt-1" }] as const)(
			"performs one locked claim for %j",
			async (subject) => {
				const test = harness(adapter, [[{ ...owner, owned: true }]]);
				expect(
					await test.claim({ phase: subject, workflowId: owner.workflowId, expectedOwner: owner }),
				).toEqual({ owned: true, phaseOwner: owner });
				expect(test.calls).toHaveLength(1);
				const statement = test.calls[0]!;
				expect(statement.params.slice(0, 3)).toEqual(
					subject.kind === "verification"
						? ["verification", "asset-1", 7]
						: ["generation", "attempt-1", 0],
				);
				expect(statement.params).toEqual(
					expect.arrayContaining([owner.phaseKey, owner.epoch, owner.workflowId, 600000]),
				);
				expect(statement.sql).toMatch(/FOR NO KEY UPDATE.*clock_timestamp\(\).*ON CONFLICT/);
				expect(statement.sql).not.toContain(owner.phaseKey);
			},
		);
		it("returns the current owner on contention and no grant for an absent or expired receipt", async () => {
			const test = harness(adapter, [[{ owned: false, ...owner }], []]);
			expect(await test.claim({ phase, workflowId: "other" })).toEqual({
				owned: false,
				phaseOwner: owner,
			});
			expect(
				await test.claim({ phase, workflowId: owner.workflowId, expectedOwner: owner }),
			).toEqual({ owned: false });
		});
		it.each([
			{},
			{ owned: true, ...owner, epoch: 0 },
			{ owned: "true", ...owner },
			{ owned: true, ...owner, phaseKey: "" },
		])("rejects an invalid grant %j", async (row) => {
			const test = harness(adapter, [[row]]);
			await expect(test.claim({ phase, workflowId: owner.workflowId })).rejects.toThrow(
				"INVALID_IMAGE_PHASE_CLAIM",
			);
		});
		it("rejects multiple grants", async () => {
			const test = harness(adapter, [
				[
					{ owned: true, ...owner },
					{ owned: false, ...owner },
				],
			]);
			await expect(test.claim({ phase, workflowId: owner.workflowId })).rejects.toThrow(
				"INVALID_IMAGE_PHASE_CLAIM",
			);
		});

		it("reads only live owner identities for the matching phase", async () => {
			const test = harness(adapter, [[{ ...lease }], []]);
			expect(await test.get(phase)).toEqual(owner);
			expect(test.calls[0]?.params).toEqual(["verification", "asset-1", 7]);
			expect(test.calls[0]?.sql).toMatch(
				/"phaseKind" = \$\d+ AND "subjectId" = \$\d+ AND "generation" = \$\d+ AND "leasedUntil" > clock_timestamp\(\)/,
			);
			expect(await test.get(phase)).toBeUndefined();
		});

		it.each([true, false, undefined])(
			"requires an affirmative database current-owner check (%s)",
			async (current) => {
				const test = harness(adapter, [current === undefined ? [] : [{ current }]]);
				expect(await test.current(phase)).toBe(current === true);
				expect(test.calls[0]?.params).toEqual([
					"verification",
					"asset-1",
					7,
					owner.phaseKey,
					owner.workflowId,
					owner.epoch,
				]);
				expect(test.calls[0]?.sql).toMatch(
					/"phaseKind" = \$\d+ AND "subjectId" = \$\d+ AND "generation" = \$\d+ AND "phaseKey" = \$\d+ AND "workflowId" = \$\d+ AND "epoch" = \$\d+ AND "leasedUntil" > clock_timestamp\(\)/,
				);
			},
		);

		it.each([0, -1, 1.5, 1001, Number.NaN, Number.POSITIVE_INFINITY])(
			"rejects invalid cleanup limit %s before SQL",
			async (limit) => {
				const test = harness(adapter, []);
				await expect(test.cleanup(limit)).rejects.toThrow("INVALID_IMAGE_PHASE_CLEANUP_LIMIT");
				expect(test.calls).toHaveLength(0);
			},
		);

		it.each([1, 1000])(
			"cleans only old rows outside matching business leases (limit=%s)",
			async (limit) => {
				const test = harness(adapter, [[{ phaseKey: uuid }, { phaseKey: owner.phaseKey }]]);
				expect(await test.cleanup(limit)).toBe(2);
				const query = test.calls[0]!;
				expect(query.params).toEqual([limit]);
				expect(query.sql).toContain(
					"owner.\"leasedUntil\" < statement_timestamp() - INTERVAL '24 hours'",
				);
				expect(query.sql).toContain(
					'AND NOT EXISTS (SELECT 1 FROM "media_asset" asset WHERE owner."phaseKind" = \'verification\' AND asset."id" = owner."subjectId" AND asset."verificationGeneration" = owner."generation" AND asset."verificationLeasedUntil" > clock_timestamp())',
				);
				expect(query.sql).toContain(
					'AND NOT EXISTS (SELECT 1 FROM "generation_attempt" attempt WHERE owner."phaseKind" = \'generation\' AND attempt."id" = owner."subjectId" AND attempt."reconcileLeasedUntil" > clock_timestamp())',
				);
				expect(query.sql).toContain(
					'ORDER BY owner."leasedUntil", owner."phaseKey" FOR UPDATE OF owner SKIP LOCKED LIMIT $1',
				);
				expect(query.sql).toContain('WHERE owner."phaseKey" = expired."phaseKey"');
				expect(query.sql).not.toContain("RETURNING");
			},
		);
	},
);

it("keeps Prisma and Drizzle read, current-owner, callback wait and cleanup SQL equivalent", async () => {
	const adapters = [
		harness("Prisma", [[], [{ current: false }], [], [{ retryAfterMs: 0 }]]),
		harness("Drizzle", [[], [{ current: false }], [], [{ retryAfterMs: 0 }]]),
	];
	for (const test of adapters) {
		await test.get(phase);
		await test.current(phase);
		await test.cleanup(10);
		await test.wait();
	}
	expect(adapters[0]!.calls).toEqual(adapters[1]!.calls);
});
