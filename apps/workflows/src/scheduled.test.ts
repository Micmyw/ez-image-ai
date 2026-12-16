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
	uploads: false,
	cleanup: false,
};

const minute = Date.UTC(2026, 11, 12, 1, 2);
function fixture() {
	const createBatch = vi.fn().mockResolvedValue([]);
	const ctx = { waitUntil: vi.fn() };
	const env = { HYPERDRIVE: { connectionString: "local-test" }, JOBS: { createBatch } };
	return {
		createBatch,
		ctx,
		run: (time = minute, video = Promise.resolve()) =>
			runScheduledMaintenance(time + 789, env, video, ctx),
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
	check.mockReset();
});

describe("scheduled recovery", () => {
	it("avoids empty workflows and always waits for independent video recovery", async () => {
		check.mockResolvedValueOnce(idle);
		const { run, createBatch } = fixture();
		await expect(run(minute, Promise.reject(new Error("video")))).rejects.toThrow(
			"SCHEDULED_RECOVERY_FAILED",
		);
		expect(createBatch).not.toHaveBeenCalled();
		expect(create).toHaveBeenCalledExactlyOnceWith("local-test");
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
		const { run, createBatch } = fixture();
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
		const { run, createBatch } = fixture();
		for (const answer of [
			undefined,
			null,
			{ cleanup: false },
			{ ...idle, cleanup: 0 },
			{ ...idle, newTask: false },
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
		expect(create).toHaveBeenCalledTimes(7);
		expect(createBatch).toHaveBeenCalledTimes(14);
	});
	it("owns a timed out read through disposal and ignores its late answer", async () => {
		vi.useFakeTimers();
		const { run, ctx, createBatch } = fixture();
		let resolve!: (value: unknown) => void;
		check.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done;
			}),
		);
		const recovery = run();
		await vi.advanceTimersByTimeAsync(1000);
		await recovery;
		expect(ctx.waitUntil).toHaveBeenCalledOnce();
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
