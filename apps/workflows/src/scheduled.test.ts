import { workflowInstanceId } from "@repo/jobs/orchestration/auth";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runJobsWorkflow, type DurableSteps } from "./orchestrator";
import { runScheduledMaintenance } from "./scheduled";

const { check, create, disconnect } = vi.hoisted(() => {
	const disconnect = vi.fn();
	return { check: vi.fn(), create: vi.fn(() => ({ $disconnect: disconnect })), disconnect };
});
vi.mock("@repo/database/client", () => ({ createSnapshotReader: create }));
vi.mock("@repo/jobs/orchestration/verification-recovery", () => ({ checkScheduledWork: check }));
const idle = {
	copies: false,
	outbox: false,
	finalization: false,
	verification: false,
	payments: false,
	reconcile: false,
	guest: false,
	drafts: false,
	uploads: false,
	analytics: false,
	cleanup: false,
	videoRecovery: false,
	videoCleanup: false,
};

const minute = Date.UTC(2026, 11, 12, 1, 2);
function fixture() {
	const createBatch = vi.fn().mockResolvedValue([]);
	const video = vi.fn().mockResolvedValue(undefined);
	const ctx = { waitUntil: vi.fn() };
	const env = { HYPERDRIVE: { connectionString: "local-test" }, JOBS: { createBatch } };
	return {
		createBatch,
		video,
		ctx,
		run: (time = minute) => runScheduledMaintenance(time + 789, env, video, ctx),
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
	check.mockReset();
});

describe("scheduled recovery", () => {
	it("waits for due video work without creating a legacy workflow", async () => {
		check.mockResolvedValueOnce({ ...idle, videoRecovery: true });
		const { run, createBatch, video } = fixture();
		video.mockRejectedValueOnce(new Error("video"));
		await expect(run()).rejects.toThrow("SCHEDULED_RECOVERY_FAILED");
		expect(video).toHaveBeenCalledExactlyOnceWith({ recovery: true, cleanup: false });
		expect(createBatch).not.toHaveBeenCalled();
		expect(create).toHaveBeenCalledExactlyOnceWith("local-test");
	});
	it("does not block video cleanup on a failed legacy start or vice versa", async () => {
		const { run, video, createBatch } = fixture();
		check.mockResolvedValue({ ...idle, videoCleanup: true, outbox: true });
		createBatch.mockRejectedValueOnce(new Error("legacy"));
		await expect(run()).rejects.toThrow("SCHEDULED_RECOVERY_FAILED");
		video.mockRejectedValueOnce(new Error("video"));
		await expect(run()).rejects.toThrow("SCHEDULED_RECOVERY_FAILED");
		expect(video).toHaveBeenCalledTimes(2);
		expect(video).toHaveBeenCalledWith({ recovery: false, cleanup: true });
		expect(createBatch).toHaveBeenCalledTimes(2);
	});
	it.each(["maintenance", "cleanup"] as const)(
		"retains the exact %s batch and identity",
		async (scope) => {
			check.mockResolvedValueOnce({
				...idle,
				outbox: scope === "maintenance",
				cleanup: scope === "cleanup",
			});
			const { run, createBatch } = fixture();
			await run();
			expect(createBatch).toHaveBeenCalledExactlyOnceWith([
				{
					id: await workflowInstanceId({ [scope]: minute }),
					params: {
						kind: "maintenance",
						timestamp: minute,
						scope,
						tasks: [scope === "cleanup" ? "media-deliver-cleanup-outbox" : "media-deliver-outbox"],
					},
					retention: { successRetention: "1 day", errorRetention: "7 days" },
				},
			]);
		},
	);
	it("checks guest safety on every fifth tick without starting empty expiry workflows", async () => {
		check.mockResolvedValue(idle);
		const { run, createBatch, video } = fixture();
		const step: DurableSteps = {
			do: (_name, _config, fn) => fn(),
			waitForEvent: vi.fn(),
			sleepUntil: vi.fn(),
			sleep: async () => {
				throw new Error("Unexpected idle retry");
			},
		};
		const executions = new Map<string, number>();
		for (let m = 0; m < 1440; m++) await run(Date.UTC(2026, 11, 12, 0, m));
		for (const [batch] of createBatch.mock.calls) {
			const [{ id, params }] = batch;
			await runJobsWorkflow({ payload: params, instanceId: id }, step, async (task) => {
				executions.set(task.taskId, (executions.get(task.taskId) ?? 0) + 1);
				return {
					status: "ok",
					...(task.taskId.startsWith("media-expire-") ? { cleanupIdle: true as const } : {}),
				};
			});
		}
		expect(check).toHaveBeenCalledTimes(1440);
		expect(video).not.toHaveBeenCalled();
		expect(check.mock.calls.filter((args) => args[2] instanceof Date)).toHaveLength(288);
		expect(check.mock.calls.filter((args) => args[3] instanceof Date)).toHaveLength(96);
		expect(create).toHaveBeenCalledTimes(1440);
		expect(disconnect).toHaveBeenCalledTimes(1440);
		expect(createBatch).toHaveBeenCalledTimes(48);
		expect(Object.fromEntries(executions)).toEqual({
			"media-deliver-outbox": 48,
			"media-grant-billing-periods": 24,
			"media-reconcile-subscriptions": 24,
		});
		expect([...executions.values()].reduce((a, b) => a + b, 0)).toBe(96);
	});

	it.each([
		["copies", "media-recover-account-input-copies"],
		["outbox", "media-deliver-outbox"],
		["finalization", "media-recover-finalizing-generations"],
		["verification", "media-recover-verifications"],
		["payments", "media-recover-payment-events"],
		["reconcile", "media-reconcile-generations"],
		["guest", "media-expire-guest-media"],
	] as const)("only schedules %s when other checks are idle", async (field, task) => {
		const { run, createBatch } = fixture();
		check.mockResolvedValueOnce({ ...idle, [field]: true });
		await run(field === "reconcile" || field === "guest" ? Date.UTC(2026, 11, 12, 1, 10) : minute);
		expect(check).toHaveBeenCalledTimes(1);
		expect(createBatch.mock.calls.map(([[{ params }]]) => params.tasks)).toEqual([[task]]);
	});

	it.each(["analytics", "drafts", "uploads"] as const)(
		"carries only due %s work through the scheduled batch and invocation",
		async (field) => {
			const { run, createBatch } = fixture();
			const expiry = { drafts: false, uploads: false, analytics: false, [field]: true };
			const timestamp = Date.UTC(2026, 11, 12, 1, 30);
			check.mockResolvedValueOnce({ ...idle, ...expiry, guest: true });
			await run(timestamp);
			const [[{ id, params }]] = createBatch.mock.calls[0];
			const invoked: unknown[] = [];
			await runJobsWorkflow(
				{ payload: params, instanceId: id },
				{
					do: (_name, _config, fn) => fn(),
					waitForEvent: vi.fn(),
					sleepUntil: vi.fn(),
					sleep: vi.fn(),
				},
				async (task) => {
					invoked.push(task);
					return { status: "ok", cleanupIdle: true };
				},
			);
			expect(invoked).toEqual([
				{ taskId: "media-expire-guest-media", payload: { timestamp } },
				{ taskId: "media-expire-uploads", payload: { timestamp, expiry } },
			]);
		},
	);

	it.each([true, false, undefined])(
		"checks all upload expiry sources before skipping the scheduled sweep (%s)",
		async (uploads) => {
			const { run, createBatch } = fixture();
			check.mockResolvedValue({ ...idle, uploads });
			const quarter = Date.UTC(2026, 11, 12, 1, 30);
			await run(quarter + 900);
			expect(check.mock.calls[0]?.[3]).toEqual(new Date(quarter));
			const tasks = createBatch.mock.calls.flatMap(([[{ params }]]) => params.tasks);
			expect(tasks.includes("media-expire-guest-media")).toBe(uploads === undefined);
			expect(tasks.includes("media-expire-uploads")).toBe(uploads !== false);
			if (uploads === undefined)
				expect(createBatch.mock.calls.every(([[{ params }]]) => !params.expiry)).toBe(true);
		},
	);

	it("never skips guest checks with a missing result", async () => {
		const { run, createBatch } = fixture();
		const at = Date.UTC(2026, 11, 12, 1, 10);
		check.mockResolvedValueOnce({ ...idle, guest: undefined });
		await run(at);
		expect(check.mock.calls[0]?.[2]).toEqual(new Date(at));
		expect(createBatch.mock.calls.flatMap(([[{ params }]]) => params.tasks)).toContain(
			"media-expire-guest-media",
		);
	});
	it("keeps every recovery step on an incomplete or failed probe", async () => {
		const { run, createBatch } = fixture();
		check.mockResolvedValueOnce({ ...idle, payments: null });
		await run();
		expect(createBatch.mock.calls[0][0][0].params.tasks).toEqual([
			"media-recover-account-input-copies",
			"media-deliver-outbox",
			"media-recover-finalizing-generations",
			"media-recover-verifications",
			"media-recover-payment-events",
		]);
	});

	it("runs both groups on read, configuration or result errors", async () => {
		const { run, createBatch, video } = fixture();
		for (const answer of [
			undefined,
			null,
			{ cleanup: false },
			{ ...idle, cleanup: 0 },
			{ ...idle, newTask: false },
			{ ...idle, videoCleanup: undefined },
		]) {
			check.mockResolvedValueOnce(answer);
			await run();
		}
		check.mockRejectedValueOnce(new Error("offline"));
		await run();
		create.mockImplementationOnce(() => {
			throw new Error("invalid binding");
		});
		await run();
		expect(create).toHaveBeenCalledTimes(8);
		expect(createBatch).toHaveBeenCalledTimes(16);
		expect(video.mock.calls).toEqual(Array(8).fill([{ recovery: true, cleanup: true }]));
	});
	it("uses a slow but complete expiry check without triggering every recovery lane", async () => {
		vi.useFakeTimers();
		const { run, ctx, createBatch, video } = fixture();
		check.mockImplementationOnce(
			() => new Promise((resolve) => setTimeout(() => resolve(idle), 2_200)),
		);
		const recovery = run(Date.UTC(2026, 11, 12, 1, 30));
		await vi.advanceTimersByTimeAsync(2_200);
		await recovery;
		expect(check).toHaveBeenCalledOnce();
		expect(disconnect).toHaveBeenCalledOnce();
		expect(ctx.waitUntil).not.toHaveBeenCalled();
		expect(createBatch).not.toHaveBeenCalled();
		expect(video).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
	it("owns a timed out read through disposal and ignores its late answer", async () => {
		vi.useFakeTimers();
		const { run, ctx, createBatch, video } = fixture();
		let resolve!: (value: unknown) => void;
		check.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done;
			}),
		);
		const recovery = run();
		await vi.advanceTimersByTimeAsync(3_000);
		await recovery;
		expect(ctx.waitUntil).toHaveBeenCalledOnce();
		expect(video).toHaveBeenCalledExactlyOnceWith({ recovery: true, cleanup: true });
		expect(createBatch).toHaveBeenCalledTimes(2);

		expect(disconnect).not.toHaveBeenCalled();
		resolve(idle);
		await ctx.waitUntil.mock.calls[0][0];
		expect(disconnect).toHaveBeenCalledOnce();

		expect(createBatch).toHaveBeenCalledTimes(2);
	});
	it("attempts both independent starts and reports any failure", async () => {
		const { run, createBatch } = fixture();
		check.mockResolvedValueOnce({ ...idle, outbox: true, cleanup: true });
		createBatch.mockRejectedValueOnce(new Error("failed"));
		await expect(run()).rejects.toThrow("SCHEDULED_RECOVERY_FAILED");
		expect(createBatch).toHaveBeenCalledTimes(2);
	});
});
