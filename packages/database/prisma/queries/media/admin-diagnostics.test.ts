import { describe, expect, it, vi } from "vitest";

import type { Prisma } from "#prisma-runtime-client";

vi.mock("../../client", () => ({
	getSnapshotReader: (client: unknown) => client,
	getDatabaseClient: () => {
		throw new Error("Diagnostics unit tests must supply their own database dependencies");
	},
}));

import {
	evaluateGuestOperationalSafety,
	guestSafetyDecision,
	listAdminUncertainGenerationAttempts,
	monitorGuestOperationalSafety,
	getAdminMediaHealth,
	getAdminMediaTotals,
	getAdminMediaDiagnostics,
	getAdminGuestDiagnostics,
} from "./admin-diagnostics";

const safeMetrics = {
	heldRiskMicros: 0n,
	committedRiskMicros: 0n,
	riskBudgetMicros: 100_000n,
	queueDepth: 0,
	oldestQueueAgeSeconds: 0,
	uncertainOlderThanTenMinutes: 0,
	moderationErrorRate: 0,
	watermarkFailures: 0,
	billedSpendMismatch: 0,
	overdueCleanupAssets: 0,
};

describe("guest diagnostic time regression", () => {
	it("returns null percentiles for an empty promotion and performs no writes", async () => {
		const client = {
			$queryRaw: vi.fn(async () => []),
			runtimeConfigOverride: { findFirst: vi.fn(async () => null) },
		};
		const result = await getAdminGuestDiagnostics(client as never, new Date(), {
			guestEnvironmentEnabled: true,
			guestRiskBudgetMicros: null,
		});
		expect(result.queue.waitMs).toEqual({
			p50: null,
			p95: null,
			sampleCount: 0,
			invalidSampleCount: 0,
		});
		expect(result.controls.admissionOpen).toBe(false);
	});
	it("isolates invalid wait samples and clamps displayed ages", async () => {
		const values: Record<string, bigint | number | null> = {
			waitP50Ms: -250n,
			waitP95Ms: 500n,
			oldestQueueAgeSeconds: -2,
			oldestOverdueSeconds: -3,
			waitSampleCount: 1n,
			invalidWaitSampleCount: 1n,
		};
		const row = new Proxy(values, {
			get: (target, key: string) => (key in target ? target[key] : 0n),
		});
		const query = vi.fn(async (strings: TemplateStringsArray) =>
			strings.join("").includes("WITH guest_trial") ? [row] : [],
		);
		const client = {
			$queryRaw: query,
			runtimeConfigOverride: { findFirst: vi.fn(async () => null) },
		};
		const result = await getAdminGuestDiagnostics(client as never, new Date(), {
			guestEnvironmentEnabled: false,
			guestRiskBudgetMicros: null,
		});
		expect(result.queue.waitMs).toMatchObject({ p50: null, p95: 500 });
		expect(result.queue.oldestAgeSeconds).toBe(0);
		expect(result.cleanup.oldestOverdueSeconds).toBe(0);
		const sql = query.mock.calls[0]![0].join("");
		expect(sql).not.toContain('job."dispatchEligibleAt"');
		expect(sql).toContain('"firstAttemptAt"');
		expect(sql).toContain('"invalidWaitSampleCount"');
	});
});

describe("scheduled guest safety query budget", () => {
	it.each([
		{ heldRiskMicros: 0 },
		{ committedRiskMicros: "" },
		{ heldRiskMicros: "-1" },
		{ watermarkFailure: undefined },
		{ billedSpendMismatch: 0 },
		{ overdueCleanup: null },
	])("refuses incomplete or rounded safety facts %j", (invalid) => {
		expect(() =>
			guestSafetyDecision(
				{
					heldRiskMicros: "0",
					committedRiskMicros: "0",
					watermarkFailure: false,
					billedSpendMismatch: false,
					overdueCleanup: false,
					...invalid,
				} as never,
				{ guestRiskBudgetMicros: 100_000n },
			),
		).toThrow("GUEST_SAFETY_CHECK_UNAVAILABLE");
	});
	it.each([null, 100_000n])(
		"uses one narrow safety query for open admission (budget=%s)",
		async (guestRiskBudgetMicros) => {
			let sql = "";
			const client = {
				$queryRaw: vi.fn(async (query: Prisma.Sql) => {
					sql = query.sql;
					return [
						{
							value: true,
							safety: {
								heldRiskMicros: "0",
								committedRiskMicros: "0",
								watermarkFailure: false,
								billedSpendMismatch: false,
								overdueCleanup: false,
							},
						},
					];
				}),
				runtimeConfigOverride: { findFirst: vi.fn(async () => ({ value: true })) },
				$transaction: vi.fn(),
			};
			expect(
				await monitorGuestOperationalSafety(client as never, {
					guestEnvironmentEnabled: true,
					guestRiskBudgetMicros,
				}),
			).toEqual({ checked: true, admissionOpen: true, closureReasons: [] });
			expect(client.runtimeConfigOverride.findFirst).not.toHaveBeenCalled();
			expect(client.$queryRaw).toHaveBeenCalledOnce();
			expect(sql).toContain("FROM runtime_config_override");
			expect(sql).toContain("ORDER BY version DESC LIMIT 1");
			expect(client.$transaction).not.toHaveBeenCalled();
			expect(sql).not.toMatch(
				/percentile_cont|credit_ledger_entry|credit_reservation|guest_abuse_bucket|asset_moderation_result|guest_result_access_grant/,
			);
			if (guestRiskBudgetMicros === null) expect(sql).not.toMatch(/SUM\(/i);
		},
	);
	it("does not report safety success after a database failure", async () => {
		const failure = new Error("database unavailable");
		const client = {
			$queryRaw: vi.fn().mockRejectedValue(failure),
			runtimeConfigOverride: { findFirst: vi.fn(async () => ({ value: true })) },
			$transaction: vi.fn(),
		};
		await expect(
			monitorGuestOperationalSafety(client as never, {
				guestEnvironmentEnabled: true,
				guestRiskBudgetMicros: null,
			}),
		).rejects.toBe(failure);
		expect(client.$transaction).not.toHaveBeenCalled();
	});
	it("does no database work when guest generation is disabled in the environment", async () => {
		const client = { $queryRaw: vi.fn(), runtimeConfigOverride: { findFirst: vi.fn() } };
		expect(
			await monitorGuestOperationalSafety(client as never, { guestEnvironmentEnabled: false }),
		).toMatchObject({ checked: false, reason: "ENVIRONMENT_DISABLED" });
		expect(client.$queryRaw).not.toHaveBeenCalled();
		expect(client.runtimeConfigOverride.findFirst).not.toHaveBeenCalled();
	});
	it.each([null, { value: false }, { value: { enabled: true } }])(
		"rejects a missing, false or incomplete override without writing: %s",
		async (override) => {
			const client = {
				$queryRaw: vi.fn(async () => (override ? [override] : [])),
				$transaction: vi.fn(),
			};
			expect(
				await monitorGuestOperationalSafety(client as never, { guestEnvironmentEnabled: true }),
			).toMatchObject({ checked: false, reason: "RUNTIME_DISABLED" });
			expect(client.$queryRaw).toHaveBeenCalledOnce();
			expect(client.$transaction).not.toHaveBeenCalled();
		},
	);
	it("fails on missing evidence for an active switch", async () => {
		const client = { $queryRaw: vi.fn(async () => [{ value: true, safety: null }]) };
		await expect(
			monitorGuestOperationalSafety(client as never, { guestEnvironmentEnabled: true }),
		).rejects.toThrow("GUEST_SAFETY_CHECK_UNAVAILABLE");
	});
});

describe("independent diagnostic sections", () => {
	function client() {
		return {
			$queryRaw: vi.fn(async () => []),
			generationJob: { count: vi.fn(async () => 0) },
			paymentEvent: { findMany: vi.fn(async () => []) },
			runtimeConfigOverride: {
				findMany: vi.fn(async () => []),
				findFirst: vi.fn(async () => null),
			},
			storageUsageReservation: { aggregate: vi.fn(async () => ({ _sum: { bytes: 0n } })) },
			creditLedgerEntry: { aggregate: vi.fn(async () => ({ _sum: { amount: 0n } })) },
			stripeReconciliationIssue: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
		};
	}
	it("reads health without running historical, guest, or resource aggregates", async () => {
		const database = client();
		const result = await getAdminMediaHealth(database as never);
		expect(Object.keys(result).sort()).toEqual([
			"events",
			"generatedAt",
			"outbox",
			"overrides",
			"queue",
		]);
		expect(database.$queryRaw).toHaveBeenCalledTimes(3);
		expect(database.creditLedgerEntry.aggregate).not.toHaveBeenCalled();
		expect(database.stripeReconciliationIssue.count).not.toHaveBeenCalled();
		expect(database.runtimeConfigOverride.findFirst).not.toHaveBeenCalled();
	});
	it("reads totals independently of failing health and guest sources", async () => {
		const database = client();
		database.generationJob.count.mockRejectedValue(new Error("health unavailable"));
		const result = await getAdminMediaTotals(database as never);
		expect(result.storage.readyBytes).toBe("0");
		expect(result.credits.spendable).toBe("0");
		expect(database.generationJob.count).not.toHaveBeenCalled();
	});
	it("preserves all sections of the legacy full response", async () => {
		const result = await getAdminMediaDiagnostics(client() as never);
		expect(Object.keys(result).sort()).toEqual([
			"credits",
			"events",
			"generatedAt",
			"generation",
			"guest",
			"outbox",
			"overrides",
			"queue",
			"storage",
			"stripeReconciliation",
		]);
		expect(result.stripeReconciliation.historicalRefunds.needsReviewCount).toBe(0);
	});
});

describe("guest operational safety thresholds", () => {
	it("keeps uncapped spend observable without budget throttling or automatic closure", () => {
		const result = evaluateGuestOperationalSafety({
			...safeMetrics,
			riskBudgetMicros: null,
			committedRiskMicros: 10_000_000n,
			heldRiskMicros: 20_000n,
		});
		expect(result).toMatchObject({
			usedRiskMicros: 10_020_000n,
			utilizationPercent: null,
			riskState: "UNLIMITED",
			admissionAction: "OPEN",
			warnings: [],
			closureReasons: [],
		});
		expect(result).not.toHaveProperty("automaticOverride");
		expect(
			evaluateGuestOperationalSafety({
				...safeMetrics,
				riskBudgetMicros: null,
				watermarkFailures: 1,
			}),
		).toMatchObject({ admissionAction: "CLOSE", closureReasons: ["WATERMARK_FAILURE"] });
	});
	it("warns on moderation outages without overriding the bounded fail-open policy", () => {
		expect(
			evaluateGuestOperationalSafety({ ...safeMetrics, moderationErrorRate: 1 }),
		).toMatchObject({
			admissionAction: "WARN",
			warnings: ["MODERATION_ERRORS"],
			closureReasons: [],
		});
		expect(
			evaluateGuestOperationalSafety({ ...safeMetrics, moderationErrorRate: 1 }),
		).not.toHaveProperty("automaticOverride");
	});
	it.each([
		[50_000n, "WARN", "WARN"],
		[75_000n, "SLOW", "SLOW"],
		[90_000n, "CLOSED", "CLOSE"],
		[100_000n, "EXHAUSTED", "REJECT"],
	] as const)("applies the exact risk threshold at %s micros", (committed, state, action) => {
		expect(
			evaluateGuestOperationalSafety({ ...safeMetrics, committedRiskMicros: committed }),
		).toMatchObject({ riskState: state, admissionAction: action });
	});

	it("warns after queue depth 20 or five minutes", () => {
		expect(evaluateGuestOperationalSafety({ ...safeMetrics, queueDepth: 20 })).toMatchObject({
			admissionAction: "OPEN",
		});
		expect(evaluateGuestOperationalSafety({ ...safeMetrics, queueDepth: 21 })).toMatchObject({
			admissionAction: "WARN",
			warnings: ["QUEUE_DEPTH"],
		});
		expect(
			evaluateGuestOperationalSafety({ ...safeMetrics, oldestQueueAgeSeconds: 301 }),
		).toMatchObject({ admissionAction: "WARN", warnings: ["QUEUE_AGE"] });
	});

	it.each([25, 26, 25_000])(
		"keeps queue depth %i observable without closing admission",
		(queueDepth) => {
			for (const riskBudgetMicros of [safeMetrics.riskBudgetMicros, null]) {
				const result = evaluateGuestOperationalSafety({
					...safeMetrics,
					riskBudgetMicros,
					queueDepth,
				});
				expect(result).toMatchObject({
					admissionAction: "WARN",
					warnings: ["QUEUE_DEPTH"],
					closureReasons: [],
				});
				expect(result).not.toHaveProperty("automaticOverride");
			}
		},
	);

	it.each([600, 601, 86_400])(
		"keeps queue age %i seconds observable without closing admission",
		(oldestQueueAgeSeconds) => {
			for (const riskBudgetMicros of [safeMetrics.riskBudgetMicros, null]) {
				const result = evaluateGuestOperationalSafety({
					...safeMetrics,
					riskBudgetMicros,
					oldestQueueAgeSeconds,
				});
				expect(result).toMatchObject({
					admissionAction: "WARN",
					warnings: ["QUEUE_AGE"],
					closureReasons: [],
				});
				expect(result).not.toHaveProperty("automaticOverride");
			}
		},
	);

	it("keeps a large, old queue observable without an automatic override", () => {
		const result = evaluateGuestOperationalSafety({
			...safeMetrics,
			queueDepth: 25_000,
			oldestQueueAgeSeconds: 86_400,
		});
		expect(result).toMatchObject({
			admissionAction: "WARN",
			warnings: ["QUEUE_DEPTH", "QUEUE_AGE"],
			closureReasons: [],
		});
		expect(result).not.toHaveProperty("automaticOverride");
	});

	it.each([
		["RISK_BUDGET", { committedRiskMicros: 90_000n }, "CLOSE"],
		["RISK_BUDGET", { committedRiskMicros: 100_000n }, "REJECT"],
		["RISK_BUDGET_CONFIGURATION", { riskBudgetMicros: 0n }, "REJECT"],
		["WATERMARK_FAILURE", { watermarkFailures: 1 }, "CLOSE"],
		["BILLED_SPEND_MISMATCH", { billedSpendMismatch: 1 }, "CLOSE"],
		["CLEANUP_OVERDUE", { overdueCleanupAssets: 1 }, "CLOSE"],
	] as const)(
		"preserves closure for %s while a large, old queue is present",
		(reason, override, admissionAction) => {
			expect(
				evaluateGuestOperationalSafety({
					...safeMetrics,
					queueDepth: 25_000,
					oldestQueueAgeSeconds: 86_400,
					...override,
				}),
			).toMatchObject({
				admissionAction,
				warnings: ["QUEUE_DEPTH", "QUEUE_AGE"],
				closureReasons: [reason],
				automaticOverride: {
					configKey: "media.guestGeneration.enabled",
					value: false,
				},
			});
		},
	);

	it.each([
		["WATERMARK_FAILURE", { watermarkFailures: 1 }],
		["BILLED_SPEND_MISMATCH", { billedSpendMismatch: 1 }],
		["CLEANUP_OVERDUE", { overdueCleanupAssets: 1 }],
	] as const)("closes only the guest admission override for %s", (reason, override) => {
		expect(evaluateGuestOperationalSafety({ ...safeMetrics, ...override })).toMatchObject({
			admissionAction: "CLOSE",
			closureReasons: [reason],
			automaticOverride: {
				configKey: "media.guestGeneration.enabled",
				value: false,
			},
		});
	});

	it("warns immediately for an uncertain guest Attempt older than ten minutes", () => {
		expect(
			evaluateGuestOperationalSafety({
				...safeMetrics,
				uncertainOlderThanTenMinutes: 1,
			}),
		).toMatchObject({ admissionAction: "WARN", warnings: ["UNCERTAIN_ATTEMPT_AGE"] });
	});

	it("fails closed when the guest risk budget is missing or invalid", () => {
		expect(evaluateGuestOperationalSafety({ ...safeMetrics, riskBudgetMicros: 0n })).toMatchObject({
			riskState: "EXHAUSTED",
			admissionAction: "REJECT",
			closureReasons: ["RISK_BUDGET_CONFIGURATION"],
			automaticOverride: {
				configKey: "media.guestGeneration.enabled",
				value: false,
			},
		});
	});
});

describe("uncertain generation attempt diagnostics", () => {
	it("returns only a current matrix-validated product selection", async () => {
		const productDefinitions = [
			{
				productKey: "image-gpt-image-2" as const,
				publicName: "GPT Image 2",
				skuCells: [
					{
						skuKey: "gpt-image-2-1k" as const,
						aspectRatios: ["auto", "1:1"] as const,
					},
					{
						skuKey: "gpt-image-2-4k" as const,
						aspectRatios: ["5:4"] as const,
					},
				],
			},
		];
		const timestamp = new Date("2026-09-07T00:00:00.000Z");
		const findMany = vi.fn().mockResolvedValue([
			{
				id: "attempt-gpt-1k-valid",
				status: "NEEDS_RECONCILIATION",
				reconciliationCount: 1,
				createdAt: timestamp,
				updatedAt: timestamp,
				submittedAt: null,
				completedAt: null,
				lastProviderEventAt: null,
				nextReconcileAt: null,
				job: {
					id: "job-gpt-1k-valid",
					productKey: "image-gpt-image-2",
					inputSnapshot: { skuKey: "gpt-image-2-1k", aspectRatio: "auto" },
					status: "NEEDS_RECONCILIATION",
					failureCode: "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
					reservation: { id: "reservation-gpt-1k-valid", status: "ACTIVE" },
				},
			},
			{
				id: "attempt-valid",
				status: "NEEDS_RECONCILIATION",
				reconciliationCount: 2,
				createdAt: timestamp,
				updatedAt: timestamp,
				submittedAt: null,
				completedAt: null,
				lastProviderEventAt: null,
				nextReconcileAt: null,
				job: {
					id: "job-valid",
					productKey: "image-gpt-image-2",
					inputSnapshot: { skuKey: "gpt-image-2-4k", aspectRatio: "5:4" },
					status: "NEEDS_RECONCILIATION",
					failureCode: "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
					reservation: { id: "reservation-valid", status: "ACTIVE" },
				},
			},
			{
				id: "attempt-invalid",
				status: "NEEDS_RECONCILIATION",
				reconciliationCount: 0,
				createdAt: timestamp,
				updatedAt: timestamp,
				submittedAt: null,
				completedAt: null,
				lastProviderEventAt: null,
				nextReconcileAt: null,
				job: {
					id: "job-invalid",
					productKey: "image-gpt-image-2",
					inputSnapshot: { skuKey: "gpt-image-2-4k", aspectRatio: "1:1" },
					status: "NEEDS_RECONCILIATION",
					failureCode: "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
					reservation: null,
				},
			},
		]);

		const result = await listAdminUncertainGenerationAttempts(
			{ limit: 20 },
			{
				generationAttempt: { findMany },
			} as never,
			productDefinitions,
		);

		expect(result.map((item) => item.selection)).toEqual([
			{
				productKey: "image-gpt-image-2",
				skuKey: "gpt-image-2-1k",
				aspectRatio: "auto",
			},
			{
				productKey: "image-gpt-image-2",
				skuKey: "gpt-image-2-4k",
				aspectRatio: "5:4",
			},
			null,
		]);
		const query = findMany.mock.calls[0]?.[0];
		expect(query.select).not.toHaveProperty("provider");
		expect(query.select).not.toHaveProperty("providerModelId");
		expect(query.select).not.toHaveProperty("providerTaskId");
		expect(query.select).not.toHaveProperty("providerCostMicros");
		expect(query.select.job.select).toMatchObject({ productKey: true, inputSnapshot: true });
		expect(JSON.stringify(result)).not.toMatch(
			/"route":|"provider":|providerModelId|providerTaskId|providerCostMicros|costMicros|marginMicros/i,
		);
	});
});
