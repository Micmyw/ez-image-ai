import { afterEach, describe, expect, it, vi } from "vitest";

import { logTaskStarted, withVerificationTiming } from "./task-timing";

const context = { attempt: 1, maxAttempts: 8, runId: "run-1" };
const request = {
	taskId: "media-poll-generation",
	payload: {
		attemptId: "attempt-1",
		prompt: "never-log",
		sourceUrl: "https://private/?token=never-log",
	},
	trace: { requestId: "request-1", outboxEventId: "event-1", dueAt: 1_000, pollTick: 0 },
};

afterEach(() => vi.restoreAllMocks());

describe("task execution timing", () => {
	it("writes one verification timeline with the original commit time before notifications", async () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		const now = vi.spyOn(Date, "now").mockReturnValue(1);
		await withVerificationTiming("asset", async (record) => {
			now.mockReturnValue(11);
			record("claimed", { generation: 1, attemptNumber: 1 });
			now.mockReturnValue(15);
			record("verdict_committed", { status: "READY" });
			now.mockReturnValue(35);
			record("attempt_finished");
		});
		expect(info).toHaveBeenCalledOnce();
		expect(JSON.parse(info.mock.calls[0]![1])).toMatchObject({
			assetId: "asset",
			stages: [
				{ stage: "verification_started", at: 1 },
				{ stage: "claimed", at: 11, stageMs: 10 },
				{ stage: "verdict_committed", at: 15, stageMs: 4, status: "READY" },
				{ stage: "attempt_finished", at: 35, stageMs: 20 },
			],
		});
	});
	it("never retries or masks a verification result when logging fails", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {
			throw new Error("sink failed");
		});
		const operation = vi.fn(async () => "committed");
		await expect(withVerificationTiming("asset", operation)).resolves.toBe("committed");
		expect(operation).toHaveBeenCalledOnce();
		await expect(
			withVerificationTiming("asset", async () => {
				throw new Error("verification failed");
			}),
		).rejects.toThrow("verification failed");
	});
	it("marks a fused child as sharing its parent's executor request", () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		logTaskStarted(request, context, 3_500, {
			executionMode: "inline",
			parentTaskId: "media-execute-event",
		});
		expect(info).toHaveBeenCalledExactlyOnceWith(
			"media.task.started",
			expect.objectContaining({
				executionMode: "inline",
				parentTaskId: "media-execute-event",
				outboxEventId: "event-1",
			}),
		);
	});
	it("records the first admitted event start using bounded identity fields only", () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		logTaskStarted(request, context, 3_500);
		expect(info).toHaveBeenCalledExactlyOnceWith("media.task.started", {
			taskId: "media-poll-generation",
			runId: "run-1",
			executionAttempt: 1,
			attemptId: "attempt-1",
			requestId: "request-1",
			outboxEventId: "event-1",
			dueAt: 1_000,
			pollTick: 0,
			startedAt: 3_500,
			dueToStartMs: 2_500,
			pollDueToStartMs: null,
		});
		expect(JSON.stringify(info.mock.calls)).not.toContain("never-log");
	});

	it.each([
		{ pollTick: 1, attempt: 1 },
		{ pollTick: 0, attempt: 2 },
	])(
		"does not count planned poll waits or retry work as first delivery delay: %o",
		({ pollTick, attempt }) => {
			const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
			logTaskStarted(
				{ ...request, trace: { ...request.trace, pollTick } },
				{ ...context, attempt },
				10_000,
			);
			expect(info).toHaveBeenCalledExactlyOnceWith(
				"media.task.started",
				expect.objectContaining({
					executionAttempt: attempt,
					pollTick,
					dueToStartMs: null,
					pollDueToStartMs: null,
				}),
			);
		},
	);

	it("does not fail execution when logging is unavailable", () => {
		vi.spyOn(console, "info").mockImplementation(() => {
			throw new Error("unavailable");
		});
		expect(() => logTaskStarted(request, context, 3_500)).not.toThrow();
	});
});
