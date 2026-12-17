import { signRequest } from "@repo/jobs/orchestration/auth";
import { OutboxDeliveryPendingError } from "@repo/jobs/orchestration/contracts";
import { describe, expect, it, vi } from "vitest";

import { createWorkflowBindingDispatcher, handleDispatch, type WorkflowCreator } from "./dispatch";

const secret = "test-only-32-character-shared-secret";
async function signed(
	taskId = "media-finalize-generation",
	payload: Record<string, unknown> = { jobId: "j", version: 0 },
	notBefore?: unknown,
) {
	const body = JSON.stringify({ taskId, payload, idempotencyKey: "stable-delivery", notBefore });
	return new Request("https://jobs.example/internal/dispatch", {
		method: "POST",
		body,
		headers: await signRequest(secret, "POST", "/internal/dispatch", body),
	});
}
function binding(status = "queued") {
	const restart = vi.fn().mockResolvedValue(undefined);
	const workflow = { status: vi.fn().mockResolvedValue({ status }), restart };
	const createBatch = vi.fn().mockResolvedValue([]);
	return {
		createBatch,
		get: vi.fn().mockResolvedValue(workflow),
		restart,
	} satisfies WorkflowCreator & { restart: typeof restart };
}

describe("Workflow ingress", () => {
	it.each([
		["media-verify-upload", { assetId: "asset" }],
		["media-deliver-events", { eventIds: ["event"] }],
		["media-poll-generation", { attemptId: "attempt" }],
		["media-dispatch-image-kie-nano-banana-2", { jobId: "job", version: 0 }],
	] as const)("persists a single request contract for %s Workflows", async (taskId, payload) => {
		const workflows = binding();
		expect((await handleDispatch(await signed(taskId, payload), secret, workflows)).status).toBe(
			202,
		);
		const instance = workflows.createBatch.mock.calls[0]?.[0][0];
		expect(instance.locationHint).toBe("apac-se");
		expect(instance.params).toEqual({
			kind: "task",
			request: { taskId, payload },
		});
	});
	it("does not change placement for payment work", async () => {
		const workflows = binding();
		const request = await signed("media-process-payment-event", { paymentEventId: "evt" });
		expect((await handleDispatch(request, secret, workflows)).status).toBe(202);
		expect(workflows.createBatch.mock.calls[0]?.[0][0]).not.toHaveProperty("locationHint");
	});
	it("persists the due time without a fresh status read and checks the original instance on replay", async () => {
		const workflows = binding("complete");
		const status = vi.fn();
		workflows.createBatch.mockImplementationOnce(async ([{ id }]) => [{ id, status }]);
		const dispatch = createWorkflowBindingDispatcher({
			url: "https://jobs.example/internal/dispatch",
			secret,
			workflows,
		});
		const payload = { eventIds: ["dispatch"] };
		const options = { idempotencyKey: "generation-start:job:0", requireCompletion: true };
		const notBefore = Date.now() + 10_000;
		await expect(
			dispatch("media-deliver-events", payload, { ...options, notBefore }),
		).rejects.toBeInstanceOf(OutboxDeliveryPendingError);
		expect(status).not.toHaveBeenCalled();
		expect(workflows.get).not.toHaveBeenCalled();
		const first = workflows.createBatch.mock.calls[0]![0][0];
		expect(first.params).toEqual({
			kind: "task",
			request: { taskId: "media-deliver-events", payload },
			notBefore,
		});
		await expect(dispatch("media-deliver-events", payload, options)).resolves.toBeUndefined();
		const replay = workflows.createBatch.mock.calls[1]![0][0];
		expect(replay.id).toBe(first.id);
		expect(replay.params).not.toHaveProperty("notBefore");
		expect(workflows.get).toHaveBeenCalledExactlyOnceWith(first.id);
	});
	it.each([
		["media-deliver-events", { eventIds: ["one"] }, -1],
		["media-deliver-events", { eventIds: ["one"] }, 1.5],
		["media-deliver-events", { eventIds: ["one"] }, "1"],
		["media-deliver-events", { eventIds: ["one"] }, Number.MAX_SAFE_INTEGER],
		["media-deliver-events", { eventIds: ["one", "two"] }, 1],
		["media-poll-generation", { attemptId: "a" }, 1],
	] as const)(
		"rejects an invalid or ambiguous sleep for %s %j at %j",
		async (taskId, payload, notBefore) => {
			const workflows = binding();
			const response = await handleDispatch(
				await signed(taskId, payload, notBefore),
				secret,
				workflows,
			);
			expect(response.status).toBe(400);
			expect(workflows.createBatch).not.toHaveBeenCalled();
		},
	);
	it("uses a newly returned handle directly and still requires actual completion", async () => {
		const workflows = binding();
		const status = vi
			.fn()
			.mockResolvedValue({ status: "running" })
			.mockResolvedValueOnce({ status: "complete" });
		workflows.createBatch.mockImplementation(async ([{ id }]) => [
			{ id, status, restart: workflows.restart },
		]);
		for (const completed of [true, false]) {
			const response = await handleDispatch(await signed(), secret, workflows);
			expect(await response.json()).toMatchObject({ accepted: true, completed });
		}
		expect(workflows.get).not.toHaveBeenCalled();
		expect(status).toHaveBeenCalledTimes(2);
	});
	it("looks up the actual id if the create response cannot identify the submitted job", async () => {
		const workflows = binding();
		const status = vi.fn().mockResolvedValue({ status: "complete" });
		workflows.createBatch.mockResolvedValueOnce([{ id: "different", status }]);
		const response = await handleDispatch(await signed(), secret, workflows);
		expect(await response.json()).toMatchObject({ accepted: true, completed: false });
		expect(workflows.get).toHaveBeenCalledOnce();
		expect(status).not.toHaveBeenCalled();
	});
	it("keeps dispatch identity when diagnostic trace is added or refreshed", async () => {
		const workflows = binding("complete");
		const dispatch = createWorkflowBindingDispatcher({
			url: "https://jobs.example/internal/dispatch",
			secret,
			workflows,
		});
		const payload = { jobId: "job-1", version: 0 };
		await dispatch("media-finalize-generation", payload, { idempotencyKey: "same-event" });
		await dispatch("media-finalize-generation", payload, {
			idempotencyKey: "same-event",
			trace: { outboxEventId: "event-1", dueAt: 1_800_000_000_000 },
		});
		await dispatch("media-finalize-generation", payload, {
			idempotencyKey: "same-event",
			trace: { outboxEventId: "event-1", dueAt: 1_800_000_030_000 },
		});
		expect(new Set(workflows.createBatch.mock.calls.map(([batch]) => batch[0].id)).size).toBe(1);
		expect(workflows.createBatch.mock.calls[1]?.[0][0].params).toMatchObject({
			kind: "task",
			request: { trace: { outboxEventId: "event-1" } },
		});
	});
	it("dispatches nested jobs through the binding and waits for durable completion on replay", async () => {
		const publicFetch = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("SELF_FETCH_BLOCKED"));
		try {
			const workflows = binding();
			const dispatch = createWorkflowBindingDispatcher({
				url: "https://jobs.example/internal/dispatch",
				secret,
				workflows,
			});
			const options = { idempotencyKey: "outbox:payment-1", requireCompletion: true };
			await expect(
				dispatch("media-process-payment-event", { paymentEventId: "payment-1" }, options),
			).rejects.toBeInstanceOf(OutboxDeliveryPendingError);
			workflows.get.mockResolvedValue({
				status: vi.fn().mockResolvedValue({ status: "complete" }),
				restart: workflows.restart,
			});
			await expect(
				dispatch("media-process-payment-event", { paymentEventId: "payment-1" }, options),
			).resolves.toBeUndefined();
			expect(workflows.createBatch.mock.calls[0]?.[0][0].id).toBe(
				workflows.createBatch.mock.calls[1]?.[0][0].id,
			);
			expect(workflows.createBatch.mock.calls[0]?.[0][0].params).toEqual({
				kind: "task",
				request: {
					taskId: "media-process-payment-event",
					payload: { paymentEventId: "payment-1" },
				},
			});
			expect(publicFetch).not.toHaveBeenCalled();
		} finally {
			publicFetch.mockRestore();
		}
	});
	it("rejects unauthenticated and arbitrary task dispatch", async () => {
		const workflows = binding();
		expect(
			(
				await handleDispatch(
					new Request("https://jobs.example/internal/dispatch", { method: "POST", body: "{}" }),
					secret,
					workflows,
				)
			).status,
		).toBe(401);
		expect(
			(
				await handleDispatch(
					await signed("arbitrary-fetch", { url: "http://internal/secret" }),
					secret,
					workflows,
				)
			).status,
		).toBe(400);
		expect(workflows.createBatch).not.toHaveBeenCalled();
	});
	it("returns acceptance only after persistence and uses the same ID on delivery replay", async () => {
		const workflows = binding();
		const first = await handleDispatch(await signed(), secret, workflows);
		const second = await handleDispatch(await signed(), secret, workflows);
		expect(first.status).toBe(202);
		expect(await first.json()).toEqual(await second.json());
		expect(workflows.createBatch.mock.calls[0]?.[0][0].id).toBe(
			workflows.createBatch.mock.calls[1]?.[0][0].id,
		);
		workflows.createBatch.mockRejectedValueOnce(new Error("service unavailable"));
		expect((await handleDispatch(await signed(), secret, workflows)).status).toBe(503);
	});
	it("never restarts failed generation submission but can resume recovery continuation", async () => {
		const workflows = binding("errored");
		expect(
			(
				await handleDispatch(
					await signed("media-dispatch-image-kie-nano-banana-2"),
					secret,
					workflows,
				)
			).status,
		).toBe(503);
		expect(workflows.restart).not.toHaveBeenCalled();
		expect(
			(
				await handleDispatch(
					await signed("media-poll-generation", { attemptId: "a" }),
					secret,
					workflows,
				)
			).status,
		).toBe(202);
		expect(workflows.restart).toHaveBeenCalledOnce();
	});
	it.each([
		["paypal", "errored"],
		["waffo", "terminated"],
	])(
		"resumes a signed %s payment reconciliation after %s without changing its identity",
		async (provider, status) => {
			const workflows = binding(status);
			const response = await handleDispatch(
				await signed("media-reconcile-provider-payments", { provider }),
				secret,
				workflows,
			);
			expect(response.status).toBe(202);
			expect(workflows.restart).toHaveBeenCalledOnce();
			const result = (await response.json()) as { id: string };
			expect(result).toMatchObject({ accepted: true, completed: false });
			expect(workflows.createBatch.mock.calls[0]?.[0][0]).toMatchObject({
				id: result.id,
				params: {
					kind: "task",
					request: { taskId: "media-reconcile-provider-payments", payload: { provider } },
				},
			});
			expect(workflows.get).toHaveBeenCalledExactlyOnceWith(result.id);
		},
	);
});
