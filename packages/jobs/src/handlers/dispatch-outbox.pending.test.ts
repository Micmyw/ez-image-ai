import { describe, expect, it, vi } from "vitest";

import {
	OutboxDeliveryPendingError,
	ImageDeletionPausedError,
	ProviderEventPhaseHeldError,
	type OutboxLease,
	type OutboxStore,
} from "../contracts";
import { dispatchOutbox } from "./dispatch-outbox";

function fixture(eventType: OutboxLease["eventType"] = "PAYMENT_EVENT_RECEIVED") {
	let attempts = 0;
	let leaseSequence = 0;
	let processed = false;
	const store = {
		claimBatch: vi.fn<OutboxStore["claimBatch"]>(async () => {
			if (processed) return [];
			attempts += 1;
			return [
				{
					id: "outbox-payment",
					eventType,
					aggregateId: "payment-1",
					payload: { paymentEventId: "payment-1" },
					attempts,
					leaseToken: `lease-${++leaseSequence}`,
				},
			];
		}),
		complete: vi.fn<OutboxStore["complete"]>(async () => {
			processed = true;
		}),
		defer: vi.fn<NonNullable<OutboxStore["defer"]>>(async () => {
			attempts -= 1;
		}),
		release: vi.fn<OutboxStore["release"]>().mockResolvedValue(undefined),
	};
	const now = () => new Date("2026-09-08T16:00:00.000Z");
	return { store, now, attempts: () => attempts };
}

describe("Outbox completion receipts", () => {
	it("keeps a queued image deletion pending through repeated retention pauses and resumes once", async () => {
		const f = fixture();
		const originalClaim = f.store.claimBatch.getMockImplementation()!;
		f.store.claimBatch.mockImplementation(async (input) =>
			(await originalClaim(input)).map((event) => ({
				...event,
				eventType: "MEDIA_OBJECT_DELETE",
				aggregateId: "asset",
				payload: { assetId: "asset", objectKey: "private/original.png" },
			})),
		);
		const deliver = vi
			.fn<(event: OutboxLease) => Promise<void>>()
			.mockRejectedValue(new ImageDeletionPausedError());
		for (let pass = 0; pass < 20; pass++)
			await dispatchOutbox({ workerId: "worker", scope: "recovery" }, { ...f, deliver });
		expect(f.store.complete).not.toHaveBeenCalled();
		expect(f.store.release).not.toHaveBeenCalled();
		expect(f.attempts()).toBe(0);
		expect(f.store.defer).toHaveBeenLastCalledWith(
			expect.objectContaining({
				retryAt: new Date(f.now().getTime() + 3_600_000),
				reason: "MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED",
			}),
		);
		deliver.mockResolvedValueOnce(undefined);
		expect(
			await dispatchOutbox({ workerId: "worker", scope: "recovery" }, { ...f, deliver }),
		).toEqual({
			claimed: 1,
			delivered: 1,
		});
		expect(f.store.complete).toHaveBeenCalledOnce();
	});
	it.each([new Error("staging unavailable"), undefined])(
		"keeps retrying ancillary cleanup instead of parking a storage failure: %s",
		async (failure) => {
			const f = fixture("MEDIA_OBJECT_DELETE");
			const deliver = vi.fn().mockRejectedValue(new ImageDeletionPausedError(failure));
			await dispatchOutbox({ workerId: "worker", scope: "recovery" }, { ...f, deliver });
			expect(f.store.defer).toHaveBeenCalledOnce();
			expect(f.store.defer.mock.calls[0]![0]).not.toHaveProperty("reason");
			expect(f.store.complete).not.toHaveBeenCalled();
			expect(f.store.release).not.toHaveBeenCalled();
		},
	);
	it.each([false, true])(
		"persists callback lease waits without consuming failure attempts (targeted=%s)",
		async (targeted) => {
			const f = fixture();
			const deliver = vi
				.fn<(event: OutboxLease) => Promise<void>>()
				.mockRejectedValue(new ProviderEventPhaseHeldError(599_123));
			for (let cycle = 0; cycle < 20; cycle++) {
				await dispatchOutbox(
					{
						workerId: "worker",
						...(targeted ? { eventIds: ["outbox-payment"] } : { scope: "recovery" as const }),
					},
					{ ...f, deliver },
				);
			}
			expect(f.store.complete).not.toHaveBeenCalled();
			expect(f.store.release).not.toHaveBeenCalled();
			expect(f.attempts()).toBe(0);
			expect(f.store.defer).toHaveBeenLastCalledWith(
				expect.objectContaining({ retryAt: new Date(f.now().getTime() + 599_123) }),
			);
			deliver.mockResolvedValueOnce(undefined);
			expect(
				await dispatchOutbox({ workerId: "worker", scope: "recovery" }, { ...f, deliver }),
			).toEqual({
				claimed: 1,
				delivered: 1,
			});
		},
	);
	it.each([new TypeError("lost response"), new Error("WORKFLOWS_DISPATCH_UNCONFIRMED")])(
		"retains the same targeted delivery on uncertain acceptance",
		async (error) => {
			const f = fixture();
			const deliver = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);
			await dispatchOutbox({ workerId: "worker", eventIds: ["outbox-payment"] }, { ...f, deliver });
			expect(f.store.complete).not.toHaveBeenCalled();
			expect(f.store.release).not.toHaveBeenCalled();
			expect(f.store.defer).toHaveBeenCalledOnce();
			await dispatchOutbox({ workerId: "worker", eventIds: ["outbox-payment"] }, { ...f, deliver });
			expect(deliver.mock.calls.map(([event]) => event.attempts)).toEqual([1, 1]);
		},
	);
	it.each([
		"WORKFLOWS_DISPATCH_URL is invalid",
		"WORKFLOWS_DISPATCH_SECRET must contain at least 32 characters",
	])("maps known configuration failure to a safe diagnostic: %s", async (message) => {
		const f = fixture();
		await dispatchOutbox(
			{ workerId: "worker-1", scope: "recovery" },
			{
				...f,
				deliver: async () => {
					throw new Error(message);
				},
			},
		);
		expect(f.store.release).toHaveBeenCalledWith(
			expect.objectContaining({ errorCode: "WORKFLOWS_DISPATCH_CONFIG_INVALID" }),
		);
		expect(f.store.complete).not.toHaveBeenCalled();
	});

	it.each([
		"WORKFLOWS_DISPATCH_REJECTED",
		"WORKFLOWS_DISPATCH_UNCONFIRMED",
		"WORKFLOWS_DISPATCH_CONFIG_INVALID",
	])("preserves the safe delivery diagnostic %s", async (code) => {
		const f = fixture();
		await dispatchOutbox(
			{ workerId: "worker-1", scope: "recovery" },
			{
				...f,
				deliver: async () => {
					throw new Error(code);
				},
			},
		);
		expect(f.store.release).toHaveBeenCalledWith(expect.objectContaining({ errorCode: code }));
		expect(f.store.complete).not.toHaveBeenCalled();
	});

	it.each([
		new Error("https://secret.test/?token=do-not-persist"),
		new Error("WORKFLOWS_DISPATCH_REJECTED token=secret"),
		new Error("CUSTOM_UPPERCASE_SECRET"),
		"sensitive string",
	])("redacts unrecognized delivery errors", async (error) => {
		const f = fixture();
		await dispatchOutbox(
			{ workerId: "worker-1", scope: "recovery" },
			{
				...f,
				deliver: async () => {
					throw error;
				},
			},
		);
		expect(f.store.release).toHaveBeenCalledWith(
			expect.objectContaining({ errorCode: "DELIVERY_FAILED" }),
		);
	});

	it("can query pending work repeatedly without ACK or spending the dead-letter attempt budget", async () => {
		const f = fixture();
		const deliver = vi
			.fn<(event: OutboxLease) => Promise<void>>()
			.mockRejectedValue(new OutboxDeliveryPendingError());
		for (let cycle = 0; cycle < 20; cycle += 1) {
			expect(
				await dispatchOutbox({ workerId: "worker-1", scope: "recovery" }, { ...f, deliver }),
			).toEqual({
				claimed: 1,
				delivered: 0,
			});
		}
		expect(deliver.mock.calls.map(([event]) => event.attempts)).toEqual(Array(20).fill(1));
		expect(f.store.defer).toHaveBeenCalledTimes(20);
		expect(f.store.defer).toHaveBeenLastCalledWith({
			id: "outbox-payment",
			workerId: "worker-1",
			leaseToken: "lease-20",
			retryAt: new Date("2026-09-08T16:00:30.000Z"),
		});
		expect(f.store.complete).not.toHaveBeenCalled();
		expect(f.store.release).not.toHaveBeenCalled();
		expect(f.attempts()).toBe(0);
		deliver.mockResolvedValueOnce(undefined);
		expect(
			await dispatchOutbox({ workerId: "worker-1", scope: "recovery" }, { ...f, deliver }),
		).toEqual({
			claimed: 1,
			delivered: 1,
		});
		expect(f.store.complete).toHaveBeenCalledExactlyOnceWith(
			"outbox-payment",
			"worker-1",
			"lease-21",
		);
	});

	it("spends a new delivery attempt only after an actual Workflow failure", async () => {
		const f = fixture();
		const deliver = vi
			.fn<(event: OutboxLease) => Promise<void>>()
			.mockRejectedValueOnce(new OutboxDeliveryPendingError())
			.mockRejectedValueOnce(new Error("WORKFLOW_FAILED"))
			.mockResolvedValueOnce(undefined);
		for (let cycle = 0; cycle < 3; cycle += 1)
			await dispatchOutbox({ workerId: "worker-1", scope: "recovery" }, { ...f, deliver });
		expect(deliver.mock.calls.map(([event]) => event.attempts)).toEqual([1, 1, 2]);
		expect(f.store.defer).toHaveBeenCalledTimes(1);
		expect(f.store.release).toHaveBeenCalledExactlyOnceWith({
			id: "outbox-payment",
			workerId: "worker-1",
			leaseToken: "lease-2",
			errorCode: "DELIVERY_FAILED",
			retryAt: new Date("2026-09-08T16:00:02.000Z"),
		});
		expect(f.store.complete).toHaveBeenCalledExactlyOnceWith(
			"outbox-payment",
			"worker-1",
			"lease-3",
		);
	});

	it("preserves the lease when an older store cannot defer pending completion", async () => {
		const f = fixture();
		const store: OutboxStore = {
			claimBatch: f.store.claimBatch,
			complete: f.store.complete,
			release: f.store.release,
		};
		await expect(
			dispatchOutbox(
				{ workerId: "worker-1", scope: "recovery" },
				{
					store,
					deliver: async () => {
						throw new OutboxDeliveryPendingError();
					},
				},
			),
		).rejects.toBeInstanceOf(OutboxDeliveryPendingError);
		expect(f.store.complete).not.toHaveBeenCalled();
		expect(f.store.release).not.toHaveBeenCalled();
	});
});
