import { describe, expect, it, vi } from "vitest";

import { runWithMediaJobEvents } from "../realtime/context";
import { jobEventsFixture } from "../realtime/job-events.fixture";
import { deleteStorageObject } from "./cleanup-storage-object";
import { deliverOutboxEvent } from "./deliver-outbox-event";
import { dispatchOutbox } from "./dispatch-outbox";

describe("outbox delivery routes", () => {
	it("does not let an outbox payload or unregistered route choose a provider", async () => {
		const trigger = vi.fn();
		const resolveDispatchRoute = vi.fn(async () => null);
		const event = {
			id: "event",
			aggregateId: "job",
			eventType: "GENERATION_DISPATCH",
			payload: { jobId: "job", version: 0, dispatchHint: ["kie", "nano-banana-2-lite"] },
			leaseToken: "lease",
			attempts: 1,
		};
		await deliverOutboxEvent(event, { trigger, resolveDispatchRoute });
		await deliverOutboxEvent(
			{ ...event, dispatchHint: ["kie", "unknown"] },
			{ trigger, resolveDispatchRoute },
		);
		expect(resolveDispatchRoute).toHaveBeenCalledTimes(2);
		expect(trigger).not.toHaveBeenCalled();
	});
	it("preserves query-only recovery intent when scheduled delivery resumes a review", async () => {
		const trigger = vi.fn();
		await deliverOutboxEvent(
			{
				id: "recovery",
				eventType: "MEDIA_ASSET_VERIFY",
				aggregateId: "asset",
				payload: { assetId: "asset", queryOnly: true },
				leaseToken: "lease",
				attempts: 1,
			},
			{ trigger, resolveDispatchRoute: vi.fn() },
		);
		expect(trigger).toHaveBeenCalledWith("media-verify-upload", {
			assetId: "asset",
			queryOnly: true,
		});
	});
	it("returns callback normalization directly to the durable parent before ACK", async () => {
		const trigger = vi.fn();
		const triggerAndWait = vi.fn(async () => undefined);
		await deliverOutboxEvent(
			{
				id: "callback-intent",
				eventType: "PROVIDER_EVENT_RECEIVED",
				aggregateId: "event",
				payload: { providerWebhookEventId: "event" },
				leaseToken: "lease",
				attempts: 1,
			},
			{ trigger, triggerAndWait, resolveDispatchRoute: vi.fn() },
		);
		expect(triggerAndWait).toHaveBeenCalledWith("media-process-provider-webhook", {
			providerWebhookEventId: "event",
		});
		expect(trigger).not.toHaveBeenCalled();
	});
	it("delivers a committed notification directly and rejects mismatched event identity", async () => {
		const eventId = `mju_${"a".repeat(64)}`;
		const event = {
			id: eventId,
			eventType: "MEDIA_JOB_UPDATED",
			aggregateId: "job",
			payload: { eventId, jobId: "job", version: "ready" },
			leaseToken: "lease",
			attempts: 1,
		};
		const send = vi.fn(async () => eventId);
		const dependencies = { trigger: vi.fn(), resolveDispatchRoute: vi.fn() };
		await runWithMediaJobEvents(jobEventsFixture({ publish: send }), () =>
			deliverOutboxEvent(event, dependencies),
		);
		expect(send).toHaveBeenCalledExactlyOnceWith({ jobId: "job", eventId });
		expect(dependencies.trigger).not.toHaveBeenCalled();
		await expect(
			deliverOutboxEvent({ ...event, aggregateId: "another-job" }, dependencies),
		).rejects.toThrow("MEDIA_JOB_NOTIFICATION_IDENTITY_MISMATCH");
	});
	it("dispatches account-copy bytes across lanes and waits inline only for orphan cleanup", async () => {
		const delivered: string[] = [];
		const dependencies = {
			trigger: async (task: string, payload: Record<string, unknown>) => {
				delivered.push(
					`${task}:${typeof payload.promotionId === "string" ? payload.promotionId : "INVALID"}`,
				);
			},
			triggerAndWait: async (task: string, payload: Record<string, unknown>) => {
				delivered.push(
					`inline:${task}:${typeof payload.promotionId === "string" ? payload.promotionId : "INVALID"}`,
				);
			},
			resolveDispatchRoute: async () => null,
		};
		for (const eventType of ["ACCOUNT_INPUT_COPY_REQUESTED", "ACCOUNT_INPUT_COPY_ORPHAN_CHECK"])
			await deliverOutboxEvent(
				{
					id: "event",
					eventType,
					aggregateId: "copy-1",
					payload: { promotionId: "copy-1" },
					leaseToken: "lease",
					attempts: 1,
				},
				dependencies,
			);
		expect(delivered).toEqual([
			"media-copy-account-input:copy-1",
			"inline:media-cleanup-account-input-copy:copy-1",
		]);
	});
	it("delivers each checkout recovery sequence through the registered durable task", async () => {
		const triggerAndWait = vi.fn();
		await deliverOutboxEvent(
			{
				id: "checkout-event",
				eventType: "SUBSCRIPTION_CHECKOUT_RECOVERY",
				aggregateId: "i1",
				payload: { checkoutIntentId: "i1", sequence: 7 },
				leaseToken: "lease",
				attempts: 1,
			},
			{ trigger: vi.fn(), triggerAndWait, resolveDispatchRoute: vi.fn() },
		);
		expect(triggerAndWait).toHaveBeenCalledWith("media-recover-subscription-checkout", {
			checkoutIntentId: "i1",
			sequence: 7,
		});
	});
	it("retries ordinary cancellation until confirmation is available", async () => {
		const triggerAndWait = vi
			.fn()
			.mockRejectedValue(new Error("SUBSCRIPTION_CANCELLATION_CONFIRMATION_PENDING"));
		await expect(
			deliverOutboxEvent(
				{
					id: "cancel-event",
					eventType: "SUBSCRIPTION_CANCELLATION_REQUESTED",
					aggregateId: "subscription-1",
					payload: { subscriptionId: "subscription-1" },
					leaseToken: "lease",
					attempts: 1,
				},
				{ trigger: vi.fn(), triggerAndWait, resolveDispatchRoute: vi.fn() },
			),
		).rejects.toThrow("SUBSCRIPTION_CANCELLATION_CONFIRMATION_PENDING");
		expect(triggerAndWait).toHaveBeenCalledWith("media-confirm-subscription-cancellation", {
			subscriptionId: "subscription-1",
		});
	});
	it("waits for refund termination confirmation and propagates failure for Outbox retry", async () => {
		const trigger = vi.fn();
		const triggerAndWait = vi
			.fn()
			.mockRejectedValue(new Error("REFUND_TERMINATION_CONFIRMATION_PENDING"));
		await expect(
			deliverOutboxEvent(
				{
					id: "refund-event",
					eventType: "SUBSCRIPTION_REFUND_TERMINATION",
					aggregateId: "subscription-1",
					payload: { subscriptionId: "subscription-1" },
					leaseToken: "lease-1",
					attempts: 1,
				},
				{ trigger, triggerAndWait, resolveDispatchRoute: vi.fn() },
			),
		).rejects.toThrow("REFUND_TERMINATION_CONFIRMATION_PENDING");
		expect(triggerAndWait).toHaveBeenCalledWith("media-terminate-refunded-subscription", {
			subscriptionId: "subscription-1",
		});
		expect(trigger).not.toHaveBeenCalled();
	});
	it.each(["CREDIT_PACK_FULFILLED", "CREDIT_PACK_ADJUSTED"])(
		"acknowledges the durable %s domain record without dispatching another payment job",
		async (eventType) => {
			const trigger = vi.fn(async () => undefined);
			const triggerAndWait = vi.fn(async () => undefined);
			const resolveDispatchRoute = vi.fn(async () => null);

			await deliverOutboxEvent(
				{
					id: `event-${eventType}`,
					eventType,
					aggregateId: "credit-pack-record-1",
					payload: {},
					leaseToken: "lease-1",
					attempts: 1,
				},
				{ trigger, triggerAndWait, resolveDispatchRoute },
			);

			expect(trigger).not.toHaveBeenCalled();
			expect(triggerAndWait).not.toHaveBeenCalled();
			expect(resolveDispatchRoute).not.toHaveBeenCalled();
		},
	);

	it("does not trigger generation when its dispatch route is unavailable", async () => {
		const eventType = "GENERATION_DISPATCH";
		const trigger = vi.fn(async () => undefined);
		const resolveDispatchRoute = vi.fn(async () => null);
		await deliverOutboxEvent(
			{
				id: "event-1",
				eventType,
				aggregateId: "job-1",
				payload: { jobId: "job-1", version: 3 },
				leaseToken: "lease-1",
				attempts: 1,
			},
			{ trigger, resolveDispatchRoute },
		);
		expect(resolveDispatchRoute).toHaveBeenCalledOnce();
		expect(resolveDispatchRoute).toHaveBeenCalledWith("job-1");
		expect(trigger).not.toHaveBeenCalled();
	});

	it("pins the resolved provider route into every generation dispatch payload", async () => {
		const trigger = vi.fn(async () => undefined);
		await deliverOutboxEvent(
			{
				id: "event-pinned-route",
				eventType: "GENERATION_DISPATCH",
				aggregateId: "job-1",
				payload: { jobId: "job-1", version: 3 },
				leaseToken: "lease-1",
				attempts: 1,
			},
			{
				trigger,
				resolveDispatchRoute: async () => ({
					taskId: "media-dispatch-image-replicate-black-forest-labs_flux-schnell",
					provider: "replicate" as const,
					providerModelId: "black-forest-labs/flux-schnell",
				}),
			},
		);

		expect(trigger).toHaveBeenCalledWith(
			"media-dispatch-image-replicate-black-forest-labs_flux-schnell",
			{
				jobId: "job-1",
				version: 3,
				provider: "replicate",
				providerModelId: "black-forest-labs/flux-schnell",
			},
		);
	});

	it("routes an accepted-job cancellation request to the cancellation worker, not settlement", async () => {
		const triggerAndWait = vi.fn(async () => undefined);
		await deliverOutboxEvent(
			{
				id: "event-cancel-request",
				eventType: "GENERATION_CANCEL_REQUESTED",
				aggregateId: "job-1",
				payload: { version: 5 },
				leaseToken: "lease-1",
				attempts: 1,
			},
			{ trigger: vi.fn(), triggerAndWait, resolveDispatchRoute: vi.fn() },
		);

		expect(triggerAndWait).toHaveBeenCalledWith("media-cancel-generation", {
			jobId: "job-1",
			version: 5,
		});
	});

	it("keeps a failed provider cancellation intent retryable in the outbox", async () => {
		const event = {
			id: "event-cancel-retry",
			eventType: "GENERATION_CANCEL_REQUESTED",
			aggregateId: "job-1",
			payload: { version: 5 },
			leaseToken: "lease-cancel-retry",
			attempts: 1,
		};
		const store = {
			claimBatch: vi.fn(async () => [event]),
			complete: vi.fn(async () => undefined),
			release: vi.fn(async () => undefined),
		};

		await dispatchOutbox(
			{ workerId: "worker-1", scope: "recovery" },
			{
				store,
				deliver: (leasedEvent) =>
					deliverOutboxEvent(leasedEvent, {
						trigger: vi.fn(),
						triggerAndWait: async () => {
							throw new Error("cancellation temporarily unavailable");
						},
						resolveDispatchRoute: vi.fn(),
					}),
			},
		);

		expect(store.complete).not.toHaveBeenCalled();
		expect(store.release).toHaveBeenCalledWith(
			expect.objectContaining({
				id: event.id,
				leaseToken: event.leaseToken,
				errorCode: "DELIVERY_FAILED",
			}),
		);
	});

	it("uses only the current verification event with an explicit asset", async () => {
		const trigger = vi.fn(async () => undefined);
		const deps = { trigger, resolveDispatchRoute: vi.fn() };
		const event = {
			id: "event-1",
			eventType: "MEDIA_ASSET_VERIFY",
			aggregateId: "asset-1",
			payload: { assetId: "asset-1" },
			leaseToken: "lease-1",
			attempts: 1,
		};
		for (const eventType of ["MEDIA_ASSET_MODERATION_REQUESTED", "MEDIA_ASSET_LEGACY_REVERIFY"])
			await expect(deliverOutboxEvent({ ...event, eventType }, deps)).rejects.toThrow(
				"Unsupported outbox event type",
			);
		expect(trigger).not.toHaveBeenCalled();
		await deliverOutboxEvent(event, deps);
		expect(trigger).toHaveBeenCalledExactlyOnceWith("media-verify-upload", { assetId: "asset-1" });
	});
	it.each([
		"GENERATION_DISPATCH",
		"GENERATION_SETTLE",
		"GENERATION_FINALIZE",
		"GENERATION_FINALIZE_RETRY",
		"MEDIA_OUTPUT_ARCHIVE",
		"MEDIA_ASSET_VERIFY",
	])(
		"rejects missing or contradictory %s subjects before starting any handler",
		async (eventType) => {
			const deps = { trigger: vi.fn(), resolveDispatchRoute: vi.fn() };
			for (const payload of [{}, { assetId: "another", jobId: "another" }])
				await expect(
					deliverOutboxEvent(
						{
							id: "event",
							eventType,
							aggregateId: "original",
							payload,
							leaseToken: "lease",
							attempts: 1,
						},
						deps,
					),
				).rejects.toThrow("OUTBOX_IMAGE_SUBJECT_MISMATCH");
			expect(deps.trigger).not.toHaveBeenCalled();
			expect(deps.resolveDispatchRoute).not.toHaveBeenCalled();
		},
	);

	it.each([
		[
			"MEDIA_OBJECT_DELETE",
			"media-delete-object",
			{ assetId: "asset-1", objectKey: "key", cleanupObjectKeys: ["final-key"] },
		],
		[
			"MEDIA_MULTIPART_ABORT",
			"media-abort-multipart",
			{
				assetId: "asset-1",
				objectKey: "key",
				multipartUploadId: "upload-1",
				cleanupObjectKeys: ["final-key"],
			},
		],
		[
			"MEDIA_UPLOAD_CLEANUP",
			"media-delete-object",
			{
				assetId: "asset-1",
				objectKey: "key",
				cleanupObjectKeys: ["final-key"],
				uploadSessionId: "session-1",
				reservationStatus: "RELEASED",
			},
		],
		[
			"MEDIA_UPLOAD_CLEANUP",
			"media-abort-multipart",
			{
				assetId: "asset-1",
				objectKey: "key",
				multipartUploadId: "upload-1",
				cleanupObjectKeys: ["final-key"],
				uploadSessionId: "session-1",
				reservationStatus: "RELEASED",
			},
		],
		[
			"MEDIA_UPLOAD_CLEANUP",
			"media-cleanup-upload-promotion",
			{
				assetId: "asset-1",
				objectKey: "staging-key",
				multipartUploadId: "staging-upload",
				promotionObjectKey: "final-key",
				promotionMultipartUploadId: "final-upload",
				cleanupObjectKeys: ["final-key"],
				uploadSessionId: "session-1",
				reservationStatus: "RELEASED",
			},
		],
		[
			"MEDIA_UPLOAD_CLEANUP",
			"media-abort-promotion-multipart",
			{
				assetId: "asset-1",
				objectKey: "final-key",
				multipartUploadId: "final-upload",
				promotionAbortOnly: true,
			},
		],
	])("routes %s to its real cleanup task", async (eventType, taskId, payload) => {
		const triggerAndWait = vi.fn(async () => undefined);
		await deliverOutboxEvent(
			{
				id: "event-1",
				eventType,
				aggregateId: "asset-1",
				payload,
				leaseToken: "lease-1",
				attempts: 1,
			},
			{ trigger: vi.fn(), triggerAndWait, resolveDispatchRoute: vi.fn() },
		);
		expect(triggerAndWait).toHaveBeenCalledWith(taskId, payload);
	});

	it.each([
		{ allowQuarantinedReverification: true },
		{ allowQuarantinedReverification: false },
		{ queryOnly: "true" },
		{ requiresGeneratedImageProcessing: 1 },
	])("rejects unsupported verification instructions %j before dispatch", async (instructions) => {
		const trigger = vi.fn();
		await expect(
			deliverOutboxEvent(
				{
					id: "event-reverify",
					eventType: "MEDIA_ASSET_VERIFY",
					aggregateId: "asset-1",
					payload: { assetId: "asset-1", ...instructions },
					leaseToken: "lease-1",
					attempts: 1,
				},
				{ trigger, resolveDispatchRoute: vi.fn() },
			),
		).rejects.toThrow("INVALID_VERIFICATION_PAYLOAD");
		expect(trigger).not.toHaveBeenCalled();
	});

	it("completes a soft-delete outbox event after storage cleanup and keeps replay safe", async () => {
		const sequence: string[] = [];
		let cleanupComplete = false;
		const deleteObject = vi.fn(async () => {
			sequence.push("storage-delete");
		});
		const event = {
			id: "event-1",
			eventType: "MEDIA_OBJECT_DELETE",
			aggregateId: "asset-1",
			payload: { assetId: "asset-1", objectKey: "users/u/assets/asset-1/original.png" },
			leaseToken: "lease-1",
			attempts: 1,
		};
		const store = {
			claimBatch: vi.fn(async () => [event]),
			complete: vi.fn(async () => {
				sequence.push("outbox-complete");
			}),
			release: vi.fn(async () => undefined),
		};
		const deliver = (leasedEvent: typeof event) =>
			deliverOutboxEvent(leasedEvent, {
				trigger: vi.fn(),
				resolveDispatchRoute: vi.fn(),
				triggerAndWait: async (taskId, payload) => {
					if (taskId !== "media-delete-object") throw new Error("Unexpected cleanup task");
					await deleteStorageObject(payload as { assetId: string; objectKey: string }, {
						claimDeletion: async () => "DELETE",
						isComplete: async () => cleanupComplete,
						deleteObject,
						abortMultipartUpload: vi.fn(),
						complete: async () => {
							cleanupComplete = true;
							sequence.push("cleanup-complete");
						},
					});
				},
			});

		await dispatchOutbox({ workerId: "worker-1", scope: "cleanup" }, { store, deliver });
		expect(sequence).toEqual(["storage-delete", "cleanup-complete", "outbox-complete"]);

		await dispatchOutbox({ workerId: "worker-1", scope: "cleanup" }, { store, deliver });
		expect(deleteObject).toHaveBeenCalledOnce();
		expect(sequence).toEqual([
			"storage-delete",
			"cleanup-complete",
			"outbox-complete",
			"outbox-complete",
		]);
	});

	it.each(["generation-output", "media-draft", "temporary-reference"])(
		"forwards the exact %s reservation reference to deletion cleanup",
		async (prefix) => {
			const triggerAndWait = vi.fn(async () => undefined);
			await deliverOutboxEvent(
				{
					id: "event-generated-output-delete",
					eventType: "MEDIA_OBJECT_DELETE",
					aggregateId: "asset-output",
					payload: {
						assetId: "asset-output",
						objectKey: "users/u/assets/asset-output/original.png",
						storageReservationReferenceKey: `${prefix}:asset-output`,
					},
					leaseToken: "lease-generated-output-delete",
					attempts: 1,
				},
				{ trigger: vi.fn(), triggerAndWait, resolveDispatchRoute: vi.fn() },
			);

			expect(triggerAndWait).toHaveBeenCalledWith("media-delete-object", {
				assetId: "asset-output",
				objectKey: "users/u/assets/asset-output/original.png",
				storageReservationReferenceKey: `${prefix}:asset-output`,
			});
		},
	);

	it("releases cleanup delivery for retry when storage or cleanup completion fails", async () => {
		const event = {
			id: "event-cleanup-failure",
			eventType: "MEDIA_OBJECT_DELETE",
			aggregateId: "asset-1",
			payload: { assetId: "asset-1", objectKey: "users/u/assets/asset-1/original.png" },
			leaseToken: "lease-cleanup-failure",
			attempts: 2,
		};
		const store = {
			claimBatch: vi.fn(async () => [event]),
			complete: vi.fn(async () => undefined),
			release: vi.fn(async () => undefined),
		};
		await dispatchOutbox(
			{ workerId: "worker-1", scope: "cleanup" },
			{
				store,
				deliver: (leasedEvent) =>
					deliverOutboxEvent(leasedEvent, {
						trigger: vi.fn(),
						resolveDispatchRoute: vi.fn(),
						triggerAndWait: async () => {
							throw new Error("storage cleanup failed");
						},
					}),
			},
		);
		expect(store.complete).not.toHaveBeenCalled();
		expect(store.release).toHaveBeenCalledWith(
			expect.objectContaining({
				id: event.id,
				leaseToken: event.leaseToken,
				errorCode: "DELIVERY_FAILED",
			}),
		);
	});
});
