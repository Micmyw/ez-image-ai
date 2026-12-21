import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const funding = vi.hoisted(() => ({
	discover: vi.fn(),
	read: vi.fn(),
	write: vi.fn(),
	bindings: vi.fn(),
	lookup: vi.fn(),
	settle: vi.fn(),
	finalizePass: vi.fn(),
	grace: vi.fn(),
	approved: vi.fn(),
	kieRejection: vi.fn(),
}));
vi.mock("@repo/database", () => ({
	discoverImageSettlement: funding.discover,
	readImageSettlement: funding.read,
	writeImageSettlement: funding.write,
	readSettlementBindings: funding.bindings,
	SERIALIZABLE_RETRY_LIMIT: 4,
	getGenerationFundingReservation: funding.lookup,
	settleCreditsInTransaction: funding.settle,
	finalizeImagePassReservationInTransaction: funding.finalizePass,
	claimOutputModerationGraceInTransaction: funding.grace,
	hasCurrentApprovedMediaAssetEvidence: funding.approved,
	canSettleKieZeroCostRejection: funding.kieRejection,
	isDatabaseSerializationConflict: (error: { code?: string } | null) => error?.code === "P2034",
	isDatabaseLockNotAvailable: (error: { code?: string } | null) => error?.code === "55P03",
	runMediaMutation: async (
		database: { $transaction: (...args: unknown[]) => unknown },
		operation: unknown,
		isolationLevel = "ReadCommitted",
	) => database.$transaction(operation, { isolationLevel }),
}));
vi.mock("@repo/database/client", () => ({ db: {} }));

import { SettlementTransactionConflictError } from "./contracts";
import { settleGeneration } from "./handlers/settle-generation";
import { createDatabaseSettlementStore } from "./runtime";

const payload = { jobId: "job", version: 7 };
beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("MEDIA_SETTLEMENT_FRESH_READ_ENABLED", "true");
	funding.approved.mockImplementation(
		(asset, { now }) =>
			asset.approved && (!asset.verificationValidUntil || asset.verificationValidUntil > now),
	);
});
afterEach(() => vi.unstubAllEnvs());

function fixture() {
	const operations: string[] = [];
	const job = {
		id: "job",
		version: 7,
		ownerType: "USER",
		ownerId: "owner",
		status: "FINALIZING",
		fundingSource: "CREDITS",
		creditsReserved: 5n,
		guestTrialId: null,
		serviceClass: "STANDARD",
		failureCode: null,
		pricingSnapshot: {
			settlementPolicy: { unitCredits: "5", requestedOutputCount: 1, maxCharge: "5" },
		},
		reservation: { id: "reservation", accountId: "account", amount: 5n, status: "ACTIVE" },
		assets: [
			{
				assetId: "output",
				assetChecksum: "checksum",
				asset: {
					id: "output",
					status: "READY",
					kind: "OUTPUT",
					mimeType: "image/png",
					checksum: "checksum",
					deletedAt: null,
					approved: true,
					verificationValidUntil: new Date("2030-01-01T00:00:00Z"),
					moderationResults: [],
				},
			},
		],
		attempts: [],
	};
	const state = {
		now: new Date("2029-01-01T00:00:00Z"),
		account: { id: "account", ownerType: "USER", ownerId: "owner" },
		jobPresent: true,
	};
	funding.discover.mockImplementation(async () => {
		operations.push("discover");
		return structuredClone({
			assets: job.assets,
			fundingSource: job.fundingSource,
			reservationId: job.reservation?.id ?? null,
			accountId: job.reservation?.accountId,
			amount: job.reservation?.amount,
		});
	});
	funding.read.mockImplementation(async () => {
		operations.push("evidence");
		return structuredClone(job);
	});
	funding.write.mockImplementation(async () => {
		operations.push("terminal");
		return 1;
	});
	funding.bindings.mockImplementation(async () => {
		operations.push("bindings");
		return job.assets.map(({ assetId, assetChecksum }) => ({ assetId, assetChecksum }));
	});
	const tx = {
		generationAttempt: { findMany: vi.fn(async () => []) },
		generationJob: {},
		$executeRaw: vi.fn(async (_query: unknown, key: unknown) => {
			operations.push(...(key as string[]));
			return 1;
		}),
		$queryRaw: vi.fn(async (query: TemplateStringsArray) => {
			const sql = query.join("?");
			if (sql.includes('FROM "credit_account"')) {
				operations.push("account-lock");
				return [state.account];
			}
			if (sql.includes('FROM "generation_job"')) {
				expect(sql).toContain("FOR UPDATE NOWAIT");
				operations.push("job-lock");
				return state.jobPresent ? [{ id: job.id }] : [];
			}
			if (sql.includes('FROM "media_asset"')) {
				expect(sql).toContain("FOR UPDATE NOWAIT");
				operations.push("asset-lock");
				return job.assets.map(({ assetId }) => ({ id: assetId }));
			}
			expect(sql).toContain('clock_timestamp() AS "now"');
			operations.push("clock");
			return [{ now: state.now }];
		}),
	};
	const database = {
		...tx,
		$transaction: vi.fn(
			async (operation: (client: typeof tx) => Promise<unknown>, _options: unknown) =>
				operation(tx),
		),
	};
	funding.lookup.mockImplementation(async (_id, _tx, known) =>
		known
			? { ...known, fundingSource: "CREDITS" }
			: { id: "pass", amount: 1n, status: "ACTIVE", fundingSource: "IMAGE_PASS" },
	);
	funding.settle.mockImplementation(async () => {
		operations.push("settle");
	});
	const store = createDatabaseSettlementStore(database as never);
	return { job, state, tx, database, store, operations };
}

describe("fresh-read credit settlement", () => {
	it.each(["true", "false"])(
		"charges the frozen quote for a confirmed Kie sensitive rejection with fresh reads %s",
		async (freshReads) => {
			vi.stubEnv("MEDIA_SETTLEMENT_FRESH_READ_ENABLED", freshReads);
			const f = fixture();
			Object.assign(f.job, { failureCode: "PROVIDER_POLICY_REJECTED_NO_CHARGE", assets: [] });
			Object.assign(f.job.pricingSnapshot, {
				kiePolicyRejectionBillingPolicy: "charge-quoted-credits-v1",
			});
			const rejection = {
				version: 1,
				provider: "kie",
				source: "record-info",
				taskId: "task",
				state: "fail",
				failCode: "400",
				failMsg:
					"The input or output was flagged as sensitive. Please try again with different inputs.",
				consumptionField: "creditsConsumed",
				consumedCredits: 0,
				outputCount: 0,
				observedAt: "2026-10-24T00:00:00.000Z",
			};
			f.tx.generationAttempt.findMany.mockResolvedValue([
				{ id: "attempt", responseSnapshot: { confirmedZeroCostRejection: rejection } },
			] as never);
			funding.kieRejection.mockResolvedValue(true);
			await settleGeneration(payload, { store: f.store });
			expect(funding.settle).toHaveBeenCalledExactlyOnceWith(
				{ reservationId: "reservation", amount: 5n, referenceKey: "settle:job" },
				f.tx,
			);
			expect(funding.grace).not.toHaveBeenCalled();
			expect(funding.write).toHaveBeenCalledWith(
				expect.objectContaining({
					status: "FAILED",
					failureCode: "PROVIDER_POLICY_REJECTED_CHARGED",
				}),
				f.tx,
			);
		},
	);
	it.each(["KIE_IMAGE_FAILED_NO_OUTPUT", "PROVIDER_POLICY_REJECTED_NO_CHARGE"])(
		"holds %s if an output appeared before settlement",
		async (failureCode) => {
			const f = fixture();
			Object.assign(f.job, { failureCode });
			await expect(settleGeneration(payload, { store: f.store })).rejects.toThrow(
				"KIE_FAILURE_OUTPUT_CONFLICT",
			);
			expect(funding.settle).not.toHaveBeenCalled();
			expect(funding.write).not.toHaveBeenCalled();
		},
	);
	it("does not charge a claimed content rejection without the same attempt evidence", async () => {
		const f = fixture();
		Object.assign(f.job, { failureCode: "PROVIDER_POLICY_REJECTED_NO_CHARGE", assets: [] });
		Object.assign(f.job.pricingSnapshot, {
			kiePolicyRejectionBillingPolicy: "charge-quoted-credits-v1",
		});
		await expect(settleGeneration(payload, { store: f.store })).rejects.toThrow(
			"KIE_REJECTION_BILLING_EVIDENCE_CONFLICT",
		);
		expect(funding.settle).not.toHaveBeenCalled();
	});
	it("keeps historical unmarked provider rejection quotes at zero charge", async () => {
		const f = fixture();
		Object.assign(f.job, { failureCode: "PROVIDER_POLICY_REJECTED_NO_CHARGE", assets: [] });
		await settleGeneration(payload, { store: f.store });
		expect(funding.settle).toHaveBeenCalledWith(expect.objectContaining({ amount: 0n }), f.tx);
		expect(funding.kieRejection).not.toHaveBeenCalled();
	});
	it("holds unsupported rejection billing policies instead of charging or releasing credits", async () => {
		const f = fixture();
		Object.assign(f.job, { failureCode: "PROVIDER_POLICY_REJECTED_NO_CHARGE", assets: [] });
		Object.assign(f.job.pricingSnapshot, {
			kiePolicyRejectionBillingPolicy: "unknown-future-policy",
		});
		await expect(settleGeneration(payload, { store: f.store })).rejects.toThrow(
			"KIE_REJECTION_BILLING_POLICY_UNSUPPORTED",
		);
		expect(funding.settle).not.toHaveBeenCalled();
	});
	it("keeps ordinary technical failures and sponsored trials outside customer rejection charges", async () => {
		for (const sponsored of [false, true]) {
			const f = fixture();
			Object.assign(f.job, {
				failureCode: sponsored ? "PROVIDER_POLICY_REJECTED_NO_CHARGE" : "GENERATION_TIMEOUT",
				assets: [],
				guestTrialId: sponsored ? "trial" : null,
			});
			Object.assign(f.job.pricingSnapshot, {
				kiePolicyRejectionBillingPolicy: "charge-quoted-credits-v1",
			});
			await settleGeneration(payload, { store: f.store });
			expect(funding.settle).toHaveBeenLastCalledWith(
				expect.objectContaining({ amount: 0n }),
				f.tx,
			);
		}
		expect(funding.kieRejection).not.toHaveBeenCalled();
	});
	it.each([undefined, "false", "TRUE", "1"])(
		"uses one Serializable transaction for %s",
		async (value) => {
			vi.stubEnv("MEDIA_SETTLEMENT_FRESH_READ_ENABLED", value);
			const f = fixture();
			expect(await f.store.settleForJob(payload.jobId)).toEqual({ outcome: "SETTLED" });
			expect(f.database.$transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
				isolationLevel: "Serializable",
			});
			expect(f.operations).toEqual([
				"discover",
				"media-verification:output",
				"evidence",
				"settle",
				"terminal",
				"asset-lock",
			]);
		},
	);

	it("settles directly from committed locked evidence without an outer claim graph", async () => {
		const f = fixture();
		expect(await settleGeneration(payload, { store: f.store })).toEqual({ outcome: "SETTLED" });
		expect(funding.discover).toHaveBeenCalledExactlyOnceWith("job", f.tx);
		expect(funding.read).toHaveBeenCalledExactlyOnceWith("job", f.tx);
		expect(f.operations).toEqual([
			"discover",
			"media-verification:output",
			"account-lock",
			"job-lock",
			"bindings",
			"asset-lock",
			"evidence",
			"clock",
			"settle",
			"terminal",
		]);
		expect(f.database.$transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
			isolationLevel: "ReadCommitted",
		});
		expect(funding.settle).toHaveBeenCalledWith(
			{ reservationId: "reservation", amount: 5n, referenceKey: "settle:job" },
			f.tx,
		);
		expect(funding.write).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "job",
				version: 7,
				fundingSource: "CREDITS",
				status: "SUCCEEDED",
				terminalAt: f.state.now,
				advanceVersion: true,
			}),
			f.tx,
		);
	});

	it("accepts only the task ID and computes charges from the authoritative job", async () => {
		const f = fixture();
		const settle = vi.spyOn(f.store, "settleForJob");
		const untrusted = { ...payload, chargeCredits: 999n, reservationId: "fake" };
		await settleGeneration(untrusted, { store: f.store });
		expect(settle).toHaveBeenCalledExactlyOnceWith(payload.jobId);
		expect(funding.settle).toHaveBeenCalledWith(
			expect.objectContaining({ reservationId: "reservation", amount: 5n }),
			f.tx,
		);
	});

	it("keeps IMAGE_PASS on its original serializable consumer", async () => {
		const f = fixture();
		Object.assign(f.job, { fundingSource: "IMAGE_PASS", creditsReserved: 0n, reservation: null });
		expect(await settleGeneration(payload, { store: f.store })).toEqual({ outcome: "SETTLED" });
		expect(f.database.$transaction.mock.calls.map(([, options]) => options)).toEqual([
			{ isolationLevel: "ReadCommitted" },
			{ isolationLevel: "Serializable" },
		]);
		expect(funding.finalizePass).toHaveBeenCalledOnce();
		expect(funding.settle).not.toHaveBeenCalled();
	});

	it("rechecks moderation after the asset lock and uses database wall time", async () => {
		const f = fixture();
		f.state.now = new Date("2031-01-01T00:00:00Z");
		expect(await f.store.settleForJob(payload.jobId)).toEqual({ outcome: "SKIPPED" });
		expect(funding.approved).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ now: f.state.now }),
		);
		expect(funding.settle).not.toHaveBeenCalled();
		expect(funding.write).not.toHaveBeenCalled();
	});

	it("does not use an earlier READY result when the locked read is VERIFYING", async () => {
		const f = fixture();
		funding.read.mockImplementation(async () => {
			const read = structuredClone(f.job);
			read.assets[0]!.asset.status = "VERIFYING";
			return read;
		});
		expect(await f.store.settleForJob(payload.jobId)).toEqual({ outcome: "SKIPPED" });
		expect(funding.settle).not.toHaveBeenCalled();
	});

	it("restarts discovery rather than appending advisory locks after a changed binding set", async () => {
		const f = fixture();
		funding.bindings.mockResolvedValueOnce([]);
		expect(await f.store.settleForJob(payload.jobId)).toEqual({ outcome: "SETTLED" });
		expect(f.database.$transaction).toHaveBeenCalledTimes(2);
		expect(f.operations).toEqual([
			"discover",
			"media-verification:output",
			"account-lock",
			"job-lock",
			"discover",
			"media-verification:output",
			"account-lock",
			"job-lock",
			"bindings",
			"asset-lock",
			"evidence",
			"clock",
			"settle",
			"terminal",
		]);
	});

	it("detects a newly added binding even when the original set was empty", async () => {
		const f = fixture();
		f.job.assets = [];
		funding.bindings.mockResolvedValue([{ assetId: "new-output", assetChecksum: "checksum" }]);
		await expect(f.store.settleForJob(payload.jobId)).rejects.toMatchObject({
			code: "SETTLEMENT_TRANSACTION_CONFLICT",
			cause: { code: "SETTLEMENT_FRESH_READ_CONFLICT", reason: "OUTPUT_BINDINGS_CHANGED" },
		});
		expect(f.database.$transaction).toHaveBeenCalledTimes(4);
		expect(funding.settle).not.toHaveBeenCalled();
	});

	it.each(["checksum", "account", "amount"])(
		"retries changed %s evidence as an internal rollback",
		async (change) => {
			const f = fixture();
			funding.read.mockImplementation(async () => {
				const read = structuredClone(f.job);
				if (change === "checksum") read.assets[0]!.assetChecksum = "new-checksum";
				if (change === "account") read.reservation.accountId = "new-account";
				if (change === "amount") read.reservation.amount = 9n;
				return read;
			});
			await expect(f.store.settleForJob(payload.jobId)).rejects.toMatchObject({
				cause: { code: "SETTLEMENT_FRESH_READ_CONFLICT" },
			});
			expect(f.database.$transaction).toHaveBeenCalledTimes(4);
			expect(funding.settle).not.toHaveBeenCalled();
		},
	);

	it("shares four attempts across internal read changes and real database conflicts", async () => {
		const f = fixture();
		funding.bindings.mockResolvedValueOnce([]);
		f.database.$transaction
			.mockRejectedValueOnce({ code: "55P03" })
			.mockRejectedValueOnce({ code: "P2034" });
		expect(await f.store.settleForJob(payload.jobId)).toEqual({ outcome: "SETTLED" });
		expect(f.database.$transaction).toHaveBeenCalledTimes(4);
	});

	it("does not retry an unknown commit result", async () => {
		const f = fixture();
		const unknown = new Error("connection lost at commit");
		f.database.$transaction.mockRejectedValueOnce(unknown);
		await expect(f.store.settleForJob(payload.jobId)).rejects.toBe(unknown);
		expect(f.database.$transaction).toHaveBeenCalledOnce();
		expect(unknown).not.toBeInstanceOf(SettlementTransactionConflictError);
	});

	it("repairs a finalized reservation only under all locks, without another financial mutation", async () => {
		const f = fixture();
		f.job.reservation.status = "SETTLED";
		expect(await f.store.settleForJob(payload.jobId)).toEqual({ outcome: "SKIPPED" });
		expect(f.database.$transaction).toHaveBeenCalledOnce();
		expect(f.operations.indexOf("asset-lock")).toBeLessThan(f.operations.indexOf("terminal"));
		expect(funding.write).toHaveBeenCalledOnce();
		expect(funding.settle).not.toHaveBeenCalled();
	});

	it("rechecks evidence for non-active repairs after acquiring verification locks", async () => {
		vi.stubEnv("MEDIA_SETTLEMENT_FRESH_READ_ENABLED", undefined);
		const f = fixture();
		f.job.reservation.status = "SETTLED";
		funding.read.mockImplementation(async () => {
			const read = structuredClone(f.job);
			read.assets[0]!.asset.status = "VERIFYING";
			return read;
		});
		expect(await f.store.settleForJob(payload.jobId)).toEqual({ outcome: "SKIPPED" });
		expect(f.database.$transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
			isolationLevel: "Serializable",
		});
		expect(funding.write).not.toHaveBeenCalled();
		expect(funding.settle).not.toHaveBeenCalled();
	});

	it("rolls back and retries a lost terminal CAS with the same budget", async () => {
		const f = fixture();
		funding.write.mockResolvedValue(0);
		await expect(f.store.settleForJob(payload.jobId)).rejects.toMatchObject({
			cause: { reason: "JOB_CHANGED" },
		});
		expect(f.database.$transaction).toHaveBeenCalledTimes(4);
	});

	it("preserves cancellation and settles zero", async () => {
		const f = fixture();
		f.job.status = "CANCELED";
		expect(await f.store.settleForJob(payload.jobId)).toEqual({ outcome: "SETTLED" });
		expect(funding.settle).toHaveBeenCalledWith(expect.objectContaining({ amount: 0n }), f.tx);
		expect(funding.write).not.toHaveBeenCalled();
	});

	it("rejects mismatched account ownership without financial writes or retry", async () => {
		const f = fixture();
		f.state.account.ownerId = "other-owner";
		await expect(f.store.settleForJob(payload.jobId)).rejects.toThrow(
			"GENERATION_FUNDING_CONFLICT",
		);
		expect(f.database.$transaction).toHaveBeenCalledOnce();
		expect(funding.settle).not.toHaveBeenCalled();
	});
});
