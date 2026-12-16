import type { MediaProviderAdapter } from "@repo/ai/media/providers/provider-adapter";
import { describe, expect, it, vi } from "vitest";

import type { GenerationPollingStore, ReconciliationLease } from "../contracts";
import { parsePollingTickResult } from "./contracts";
import { executePollingTick } from "./polling";

function fixture() {
	const now = new Date("2026-09-08T14:00:00.000Z");
	const lease: ReconciliationLease = {
		jobId: "job-1",
		version: 1,
		attemptId: "attempt-1",
		provider: "kie",
		providerTaskId: "remote-1",
		leaseToken: "lease-1",
		staleAgeMinutes: 1,
		repairCount: 0,
	};
	const adapter = {
		provider: "kie",
		submit: vi.fn(async () => {
			throw new Error("poll must never submit");
		}),
		retrieve: vi.fn(async () => ({
			providerTaskId: "remote-1",
			status: "RUNNING" as const,
			raw: {},
		})),
		normalizeResult: vi.fn(async () => ({
			outputs: [],
			progress: null,
			providerCostMicros: null,
			failure: null,
			retryable: false,
			providerCharged: false,
		})),
	} satisfies MediaProviderAdapter;
	const store = {
		getPollingState: vi
			.fn<GenerationPollingStore["getPollingState"]>()
			.mockResolvedValue({ pollAt: now }),
		claimStale: vi.fn<GenerationPollingStore["claimStale"]>().mockResolvedValue([lease]),
		recordReconciled: vi
			.fn<GenerationPollingStore["recordReconciled"]>()
			.mockResolvedValue({ outboxCommitted: false }),
		releaseReconciliationLease: vi
			.fn<GenerationPollingStore["releaseReconciliationLease"]>()
			.mockResolvedValue(undefined),
		markUncertainForManualReconciliation: vi
			.fn<GenerationPollingStore["markUncertainForManualReconciliation"]>()
			.mockResolvedValue(undefined),
	};
	return {
		now,
		adapter,
		store,
		dependencies: { store, getProvider: () => adapter, now: () => now },
	};
}

describe("one durable polling tick", () => {
	it("an owned due attempt validates and claims in one statement before retrieval", async () => {
		const f = fixture();
		const phaseOwner = { workflowId: "wf", phaseKey: crypto.randomUUID(), epoch: 3 };
		f.store.getPollingState.mockResolvedValueOnce({
			pollAt: new Date(f.now.getTime() + 5000),
			phaseOwner,
		});
		const tick = await executePollingTick({ attemptId: "attempt-1" }, f.dependencies, {
			workflowId: "wf",
			phaseOwner,
		});
		expect(tick).toMatchObject({ done: false, waitSeconds: 5, phaseOwner });
		expect(f.adapter.retrieve).toHaveBeenCalledOnce();
		expect(f.store.getPollingState).toHaveBeenCalledOnce();
		expect(f.store.claimStale.mock.invocationCallOrder[0]).toBeLessThan(
			f.store.getPollingState.mock.invocationCallOrder[0]!,
		);
	});
	it("immediately consumes a notice that became due while a successful query held the lease", async () => {
		const f = fixture();
		f.store.getPollingState
			.mockResolvedValueOnce({ pollAt: f.now })
			.mockResolvedValueOnce({ pollAt: f.now, leasedUntil: null })
			.mockResolvedValueOnce(null);
		f.store.recordReconciled
			.mockResolvedValueOnce({ outboxCommitted: false })
			.mockResolvedValueOnce({ outboxCommitted: true });
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: true,
			waitSeconds: 0,
			outboxCommitted: true,
		});
		expect(f.adapter.retrieve).toHaveBeenCalledTimes(2);
		expect(f.store.claimStale).toHaveBeenCalledTimes(2);
		expect(f.adapter.submit).not.toHaveBeenCalled();
	});
	it("bounds immediate rechecks and preserves a second committed due time without a new wait floor", async () => {
		const f = fixture();
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: false,
			waitSeconds: 0,
			retryImmediately: true,
			outboxCommitted: false,
		});
		expect(f.adapter.retrieve).toHaveBeenCalledTimes(2);
		expect(f.store.claimStale).toHaveBeenCalledTimes(2);
	});
	it("honors a short persisted provider due time without imposing a five-second minimum", async () => {
		const f = fixture();
		f.store.getPollingState.mockResolvedValue({ pollAt: new Date(f.now.getTime() + 1500) });
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: false,
			waitSeconds: 2,
			outboxCommitted: false,
		});
		expect(f.adapter.retrieve).not.toHaveBeenCalled();
	});
	it("does not accelerate an unsuccessful read or bypass its persisted retry delay", async () => {
		const f = fixture();
		f.adapter.retrieve.mockRejectedValueOnce(new Error("provider retry-after"));
		f.store.getPollingState
			.mockResolvedValueOnce({ pollAt: f.now })
			.mockResolvedValueOnce({ pollAt: new Date(f.now.getTime() + 120_000) });
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: false,
			waitSeconds: 60,
			outboxCommitted: false,
		});
		expect(f.adapter.retrieve).toHaveBeenCalledOnce();
		expect(f.store.releaseReconciliationLease).toHaveBeenCalledOnce();
	});
	it.each(["before", "commit", "after"])(
		"returns a valid stop signal when the phase moves %s a poll",
		async (when) => {
			const f = fixture();
			const phaseOwner = { workflowId: "new-owner", epoch: 2, phaseKey: crypto.randomUUID() };
			const lost = { pollAt: f.now, phaseOwnershipLost: true as const, phaseOwner };
			if (when === "before") f.store.getPollingState.mockResolvedValueOnce(lost);
			else if (when === "commit")
				f.store.recordReconciled.mockResolvedValueOnce({ ...lost, outboxCommitted: false });
			else
				f.store.getPollingState
					.mockResolvedValueOnce({ pollAt: f.now })
					.mockResolvedValueOnce(lost);
			const tick = await executePollingTick({ attemptId: "attempt-1" }, f.dependencies, {
				workflowId: "old-owner",
			});
			expect(parsePollingTickResult(tick)).toEqual({
				done: false,
				waitSeconds: 60,
				phaseOwnershipLost: true,
				phaseOwner,
				outboxCommitted: false,
			});
			expect(f.adapter.retrieve).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
			expect(f.adapter.submit).not.toHaveBeenCalled();
		},
	);
	it("distinguishes another worker's terminal update from this tick's committed event", async () => {
		const f = fixture();
		f.store.claimStale.mockResolvedValue([]);
		f.store.getPollingState.mockResolvedValueOnce({ pollAt: f.now }).mockResolvedValueOnce(null);
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: true,
			waitSeconds: 0,
			outboxCommitted: false,
		});
		expect(f.adapter.retrieve).not.toHaveBeenCalled();
	});
	it.each([true, false])(
		"carries the transaction's actual committed event signal %s",
		async (outboxCommitted) => {
			const f = fixture();
			f.store.recordReconciled.mockResolvedValueOnce({ outboxCommitted });
			f.store.getPollingState.mockResolvedValueOnce({ pollAt: f.now }).mockResolvedValueOnce(null);
			expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
				done: true,
				waitSeconds: 0,
				outboxCommitted,
			});
		},
	);
	it("rechecks a competing lease shortly without querying the provider or shortening its lease", async () => {
		const f = fixture();
		const leasedUntil = new Date(f.now.getTime() + 60_000);
		f.store.getPollingState.mockResolvedValue({ pollAt: leasedUntil, leasedUntil });
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: false,
			waitSeconds: 5,
			outboxCommitted: false,
		});
		expect(f.store.claimStale).not.toHaveBeenCalled();
		expect(f.adapter.retrieve).not.toHaveBeenCalled();
		f.store.getPollingState.mockResolvedValueOnce({ pollAt: f.now }).mockResolvedValueOnce(null);
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: true,
			waitSeconds: 0,
			outboxCommitted: false,
		});
		expect(f.adapter.retrieve).toHaveBeenCalledTimes(1);
	});

	it("also rechecks shortly when a competing lease is acquired during this tick", async () => {
		const f = fixture();
		const leasedUntil = new Date(f.now.getTime() + 300_000);
		f.store.claimStale.mockResolvedValue([]);
		f.store.getPollingState
			.mockResolvedValueOnce({ pollAt: f.now })
			.mockResolvedValueOnce({ pollAt: leasedUntil, leasedUntil });
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: false,
			waitSeconds: 5,
			outboxCommitted: false,
		});
		expect(f.adapter.retrieve).not.toHaveBeenCalled();
	});

	it("returns a bounded sleep without querying a Provider before the DB due time", async () => {
		const f = fixture();
		f.store.getPollingState.mockResolvedValue({ pollAt: new Date(f.now.getTime() + 75_000) });
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: false,
			waitSeconds: 60,
			outboxCommitted: false,
		});
		expect(f.store.claimStale).not.toHaveBeenCalled();
		expect(f.adapter.retrieve).not.toHaveBeenCalled();
	});

	it("runs exactly one DB-scoped reconciliation and returns the persisted next due time", async () => {
		const f = fixture();
		f.store.getPollingState
			.mockResolvedValueOnce({ pollAt: f.now })
			.mockResolvedValueOnce({ pollAt: new Date(f.now.getTime() + 12_100) });
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: false,
			waitSeconds: 13,
			outboxCommitted: false,
		});
		expect(f.store.claimStale).toHaveBeenCalledExactlyOnceWith({
			attemptId: "attempt-1",
			limit: 1,
			leaseSeconds: 300,
			now: f.now,
		});
		expect(f.adapter.retrieve).toHaveBeenCalledTimes(1);
		expect(f.store.recordReconciled).toHaveBeenCalledTimes(1);
		expect(f.adapter.submit).not.toHaveBeenCalled();
	});

	it("stops when DB evidence disappears after a webhook or terminal observation", async () => {
		const f = fixture();
		f.store.getPollingState.mockResolvedValue(null);
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: true,
			waitSeconds: 0,
			outboxCommitted: false,
		});
		expect(f.store.getPollingState).toHaveBeenCalledWith("attempt-1");
		expect(f.store.claimStale).not.toHaveBeenCalled();
		f.store.getPollingState.mockResolvedValueOnce({ pollAt: f.now }).mockResolvedValueOnce(null);
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: true,
			waitSeconds: 0,
			outboxCommitted: false,
		});
		expect(f.store.claimStale).toHaveBeenCalledTimes(1);
	});

	it("waits after lost lease and uses canonical reconciliation backoff after Provider failure", async () => {
		const f = fixture();
		f.store.claimStale.mockResolvedValueOnce([]);
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: false,
			waitSeconds: 5,
			outboxCommitted: false,
		});
		vi.mocked(f.adapter.retrieve).mockRejectedValueOnce(new Error("transport"));
		expect(await executePollingTick({ attemptId: "attempt-1" }, f.dependencies)).toEqual({
			done: false,
			waitSeconds: 5,
			outboxCommitted: false,
		});
		expect(f.store.releaseReconciliationLease).toHaveBeenCalledWith(
			expect.objectContaining({ attemptId: "attempt-1" }),
			"RECONCILIATION_RETRY",
			new Date(f.now.getTime() + 120_000),
		);
		expect(f.adapter.submit).not.toHaveBeenCalled();
	});

	it("rejects empty or malformed scope before any database access", async () => {
		const f = fixture();
		await expect(executePollingTick({ attemptId: " " }, f.dependencies)).rejects.toThrow();
		expect(f.store.getPollingState).not.toHaveBeenCalled();
	});
});
