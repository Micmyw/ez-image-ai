import { VIDEO_RUNTIME_ENVIRONMENT_KEYS } from "@repo/config/video-runtime-environment";
import { signRequest } from "@repo/jobs/orchestration/auth";
import type { TaskRequest } from "@repo/jobs/orchestration/contracts";
import { taskDefinition } from "@repo/jobs/orchestration/registry";
import type { WorkflowStep } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	execute: vi.fn(),
	poll: vi.fn(),
	disconnect: vi.fn(),
	container: vi.fn(),
}));

vi.mock("@cloudflare/containers", () => ({ Container: class {}, getContainer: mocks.container }));

vi.mock("cloudflare:workers", () => {
	class Entry {
		constructor(
			protected ctx: unknown,
			protected env: unknown,
		) {}
	}
	return { DurableObject: Entry, WorkflowEntrypoint: Entry, WorkerEntrypoint: Entry };
});
vi.mock("@repo/jobs/orchestration/executor", () => ({ executeTask: mocks.execute }));
vi.mock("@repo/jobs/orchestration/polling", () => ({ executePollingTick: mocks.poll }));
vi.mock("@repo/database/client", () => ({
	createWorkerDatabaseScope: () => ({
		dispose: mocks.disconnect,
		run: (operation: () => unknown) => operation(),
	}),
}));
vi.mock("@repo/storage/image-processing/cloudflare-images", () => ({
	createCloudflareImagesProcessor: () => ({}),
}));
vi.mock("@repo/storage/image-processing/context", () => ({
	runWithImageProcessor: (_processor: unknown, operation: () => unknown) => operation(),
}));
vi.mock("@repo/storage/lib/cloudflare-remote-media", () => ({
	runWithCloudflareRemoteMedia: (operation: () => unknown) => operation(),
}));

import { GenerationTransferRequiresHeavyError } from "@repo/jobs/orchestration/contracts";

import hybridHttp, { JobsWorkflow as HybridJobsWorkflow } from "./index";
import workersHttp, {
	ControlExecutor,
	TransferExecutor,
	JobsWorkflow,
	WorkerJobs,
	type WorkersEnvironment,
} from "./workers";

const secret = "test-only-32-character-shared-secret";
const heavy: TaskRequest = {
	taskId: "media-finalize-generation",
	payload: { jobId: "heavy", version: 0 },
};
const light: TaskRequest = {
	taskId: "media-verify-upload",
	payload: { assetId: "light", queryOnly: true },
};
const maintenance: TaskRequest = { taskId: "media-deliver-outbox", payload: {} };

function runtime(videoEnvironment: Record<string, string> = {}, stateless = true) {
	const objects = new Map<string, WorkerJobs>();
	const routed: string[] = [];
	const idFromName = (name: string) => ({
		name,
		equals: (other: { name: string }) => other.name === name,
	});
	const environment = {
		...videoEnvironment,
		WORKFLOWS_DISPATCH_SECRET: secret,
		WORKFLOWS_DISPATCH_URL: "https://jobs.example/internal/dispatch",
		HYPERDRIVE: { connectionString: "test-only" },
		IMAGES: {},
		JOBS: {},
		...(stateless
			? {
					JOBS_CONTROL: {
						fetch(request: Request) {
							routed.push("jobs-control-request");
							return new ControlExecutor(
								{ waitUntil: () => undefined } as unknown as ExecutionContext,
								environment as unknown as WorkersEnvironment,
							).fetch(request);
						},
					},
					JOBS_TRANSFER: {
						fetch(request: Request) {
							routed.push("jobs-transfer-request");
							return new TransferExecutor(
								{ waitUntil: () => undefined } as unknown as ExecutionContext,
								environment as unknown as WorkersEnvironment,
							).fetch(request);
						},
					},
				}
			: {}),
		JOBS_EXECUTOR: {
			idFromName,
			get(id: { name: string }) {
				routed.push(id.name);
				let object = objects.get(id.name);
				if (!object) {
					object = new WorkerJobs(
						{ id, waitUntil: () => undefined } as unknown as DurableObjectState,
						environment as unknown as WorkersEnvironment,
					);
					objects.set(id.name, object);
				}
				return object;
			},
		},
	};
	async function send(name: string, request: TaskRequest) {
		const body = JSON.stringify({
			supportsImmediatePolling: true,
			request,
			context: {
				attempt: 1,
				maxAttempts: taskDefinition(request.taskId).maxAttempts,
				runId: "test",
			},
		});
		const target =
			name === "jobs-control-request"
				? environment.JOBS_CONTROL!
				: name === "jobs-transfer-request"
					? environment.JOBS_TRANSFER!
					: environment.JOBS_EXECUTOR.get(idFromName(name));
		return target.fetch(
			new Request("https://executor/internal/execute", {
				method: "POST",
				body,
				headers: await signRequest(secret, "POST", "/internal/execute", body),
			}),
		);
	}
	async function run(request: TaskRequest, hybrid = false) {
		const Workflow = hybrid ? HybridJobsWorkflow : JobsWorkflow;
		const workflow = new Workflow(
			{} as ExecutionContext,
			environment as unknown as WorkersEnvironment & Cloudflare.Env,
		);
		return workflow.run(
			{ instanceId: "test", payload: { kind: "task", request } } as Parameters<
				JobsWorkflow["run"]
			>[0],
			{
				do: async (_name: string, _config: unknown, callback: () => Promise<unknown>) => callback(),
				sleep: async () => {
					throw new Error("UNEXPECTED_CAPACITY_WAIT");
				},
			} as unknown as WorkflowStep,
		);
	}
	return {
		send,
		run,
		routed,
		environment: environment as unknown as WorkersEnvironment & Cloudflare.Env,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	for (const key of [...VIDEO_RUNTIME_ENVIRONMENT_KEYS, "VIDEO_RUNTIME_CONFIG", "VIDEO_V1_ENABLED"])
		vi.stubEnv(key, undefined);
	mocks.disconnect.mockResolvedValue(undefined);
	mocks.execute.mockResolvedValue({ done: true, waitSeconds: 0 });
	mocks.poll.mockResolvedValue({ done: true, waitSeconds: 0 });
	vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("Workers executor routing", () => {
	it("keeps review runnable during independent archival and routes the archive to transfer", async () => {
		let finish!: () => void;
		mocks.execute.mockImplementation(async (task: TaskRequest) => {
			if (task.taskId === "media-archive-output")
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
			return { done: true, waitSeconds: 0, continuation: { eventIds: [] } };
		});
		const worker = runtime();
		const archive = worker.run({
			taskId: "media-archive-output",
			payload: { assetId: "original" },
		});
		try {
			await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
			await expect(worker.run(light)).resolves.toEqual({ completed: true });
			expect(worker.routed).toContain("jobs-transfer-request");
			expect(worker.routed).toContain("jobs-control-request");
			expect(worker.routed).not.toContain("jobs-primary");
		} finally {
			finish?.();
			await archive;
		}
	});
	it.each(["review", "transfer"])(
		"admits 50 independent %s requests with no global count queue",
		async (kind) => {
			const finishes: Array<() => void> = [];
			mocks.execute.mockImplementation(
				() =>
					new Promise((resolve) => {
						finishes.push(() => resolve({ done: true, waitSeconds: 0 }));
					}),
			);
			const worker = runtime();
			const running: Array<Promise<Response>> = [];
			try {
				for (let index = 0; index < 50; index++) {
					running.push(
						worker.send(
							kind === "review" ? "jobs-control-request" : "jobs-transfer-request",
							kind === "review"
								? {
										taskId: "media-verify-upload",
										payload: { assetId: `initial-${index}` },
									}
								: {
										taskId: "media-finalize-generation",
										payload: { jobId: `job-${index}`, version: 0 },
									},
						),
					);
				}
				await vi.waitFor(() => expect(finishes).toHaveLength(50));
				expect(mocks.disconnect).not.toHaveBeenCalled();
			} finally {
				finishes.forEach((finish) => finish());
				const responses = await Promise.all(running);
				expect(responses.every((response) => response.status === 200)).toBe(true);
			}
			expect(mocks.disconnect).toHaveBeenCalledTimes(50);
		},
	);
	it("hydrates current video policy before the first legacy executor task", async () => {
		mocks.execute.mockImplementation(async () => {
			expect(process.env.VIDEO_V1_UPLOAD_CORS_READY).toBe("true");
			return { done: true, waitSeconds: 0 };
		});
		const worker = runtime({
			VIDEO_RUNTIME_CONFIG: JSON.stringify({ VIDEO_V1_UPLOAD_CORS_READY: "true" }),
		});
		expect((await worker.send("jobs-primary", heavy)).status).toBe(200);
		expect(mocks.execute).toHaveBeenCalledTimes(1);
	});

	it("accepts conflicting retired dispatch limits without disabling active video policy", async () => {
		mocks.execute.mockImplementation(async () => {
			expect(process.env.VIDEO_V1_ENABLED).toBe("true");
			expect(process.env.VIDEO_V1_PROVIDER_CONCURRENCY).toBe("3");
			return { done: true, waitSeconds: 0 };
		});
		const worker = runtime({
			VIDEO_V1_ENABLED: "true",
			VIDEO_V1_PROVIDER_CONCURRENCY: "2",
			VIDEO_RUNTIME_CONFIG: JSON.stringify({ VIDEO_V1_PROVIDER_CONCURRENCY: "3" }),
		});
		expect((await worker.send("jobs-primary", heavy)).status).toBe(200);
		expect(mocks.execute).toHaveBeenCalledTimes(1);
	});

	it("keeps legacy tasks executable when active packed video policy conflicts with a flat binding", async () => {
		mocks.execute.mockImplementation(async () => {
			expect(process.env.VIDEO_V1_ENABLED).toBe("false");
			expect(process.env.VIDEO_V1_PROVIDER_CONCURRENCY).toBeUndefined();
			return { done: true, waitSeconds: 0 };
		});
		const worker = runtime({
			VIDEO_V1_ENABLED: "true",
			VIDEO_V1_PROVIDER_CONCURRENCY: "2",
			VIDEO_V1_UPLOAD_CORS_READY: "false",
			VIDEO_RUNTIME_CONFIG: JSON.stringify({ VIDEO_V1_UPLOAD_CORS_READY: "true" }),
		});
		expect((await worker.send("jobs-primary", heavy)).status).toBe(200);
		expect(mocks.execute).toHaveBeenCalledTimes(1);
	});

	it("advances verification and its Outbox while a heavy transfer is still running", async () => {
		let finish!: () => void;
		mocks.execute.mockImplementation(async (task: TaskRequest) => {
			if (task.taskId === heavy.taskId)
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
			return { done: true, waitSeconds: 0 };
		});
		const worker = runtime();
		const transfer = worker.send("jobs-primary", heavy);
		await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
		try {
			await expect(worker.run(light)).resolves.toEqual({ completed: true });
			expect(worker.routed).toEqual(["jobs-primary", "jobs-control-request"]);
		} finally {
			finish();
			await transfer;
		}
	});
	it("runs guest admission and payment processing while cleanup holds its only slot", async () => {
		let finish!: () => void;
		mocks.execute.mockImplementation(async (task: TaskRequest) => {
			if (task.taskId === "media-deliver-cleanup-outbox")
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
			if (task.taskId === "media-execute-event") {
				expect(task.payload).toEqual({ eventId: "guest-event" });
				return { preparedEvent: null, continuation: { eventIds: [] } };
			}
			return { continuation: { eventIds: [] } };
		});
		const worker = runtime();
		const cleanup = worker.send("jobs-cleanup", {
			taskId: "media-deliver-cleanup-outbox",
			payload: {},
		});
		await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
		try {
			await expect(
				worker.run({
					taskId: "media-deliver-events",
					payload: { eventIds: ["guest-event"] },
				}),
			).resolves.toEqual({ completed: true });
			await expect(
				worker.run({
					taskId: "media-process-payment-event",
					payload: { paymentEventId: "payment" },
				}),
			).resolves.toEqual({ completed: true });
			expect(worker.routed).toEqual([
				"jobs-cleanup",
				"jobs-control-request",
				"jobs-control-request",
			]);
		} finally {
			finish();
			await cleanup;
		}
	});

	it("bounds heavy and maintenance independently", async () => {
		const finishes: Array<() => void> = [];
		mocks.execute.mockImplementation(
			() =>
				new Promise((resolve) => {
					finishes.push(() => resolve({ done: true, waitSeconds: 0 }));
				}),
		);
		const worker = runtime();
		const active: Array<Promise<Response>> = [];
		try {
			for (const [name, task] of [
				["jobs-primary", heavy],
				["jobs-maintenance", maintenance],
			] as const) {
				active.push(worker.send(name, task));
				await vi.waitFor(() => expect(finishes).toHaveLength(active.length));
			}
			for (const [name, task] of [
				["jobs-primary", heavy],
				["jobs-maintenance", maintenance],
			] as const) {
				expect((await worker.send(name, task)).status).toBe(429);
			}
		} finally {
			for (const finish of finishes) finish();
			await Promise.all(active);
		}
	});

	it("rejects misrouted heavy work before opening runtime resources", async () => {
		const worker = runtime();
		expect((await worker.send("jobs-control-request", heavy)).status).toBe(400);
		expect((await worker.send("jobs-control-request", maintenance)).status).toBe(400);
		expect((await worker.send("jobs-transfer-request", light)).status).toBe(400);
		expect((await worker.send("jobs-transfer-request", maintenance)).status).toBe(400);
		expect((await worker.send("jobs-control", heavy)).status).toBe(400);
		expect((await worker.send("jobs-primary", light)).status).toBe(400);
		expect((await worker.send("jobs-maintenance", light)).status).toBe(400);
		for (const task of [
			{ taskId: "media-deliver-events", payload: { eventIds: ["guest-event"] } },
			{ taskId: "media-cancel-generation", payload: { jobId: "job", version: 0 } },
			{ taskId: "media-delete-object", payload: { assetId: "asset", objectKey: "key" } },
		])
			expect((await worker.send("jobs-maintenance", task)).status).toBe(400);
		expect(mocks.execute).not.toHaveBeenCalled();
		expect(mocks.disconnect).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"fails closed on missing service bindings without invoking another runtime (hybrid=%s)",
		async (hybrid) => {
			const worker = runtime({}, false);
			await expect(worker.run(light, hybrid)).rejects.toThrow();
			expect(worker.routed).toEqual([]);
			expect(mocks.execute).not.toHaveBeenCalled();
			expect(mocks.container).not.toHaveBeenCalled();
		},
	);
	it.each([false, true])(
		"routes a signed wake directly to control without allocating a DO or container (hybrid=%s)",
		async (hybrid) => {
			const worker = runtime();
			const body = JSON.stringify({ ...light, idempotencyKey: "wake" });
			const make = (headers?: Headers) =>
				new Request("https://executor/internal/wake", { method: "POST", body, headers });
			const pending: Promise<unknown>[] = [];
			const ctx = {
				waitUntil: (work: Promise<unknown>) => pending.push(work),
			} as unknown as ExecutionContext;
			const handler = hybrid ? hybridHttp : workersHttp;
			expect((await handler.fetch(make(), worker.environment, ctx)).status).toBe(401);
			expect(pending).toHaveLength(0);
			expect(
				(
					await handler.fetch(
						make(await signRequest(secret, "POST", "/internal/wake", body)),
						worker.environment,
						ctx,
					)
				).status,
			).toBe(202);
			expect(pending).toHaveLength(1);
			await Promise.all(pending);
			expect(worker.routed).toEqual(["jobs-control-request"]);
			expect(mocks.execute).toHaveBeenCalledOnce();
			expect(mocks.container).not.toHaveBeenCalled();
		},
	);
	it("uses the same stateless control service in the hybrid profile", async () => {
		mocks.execute.mockResolvedValue({ done: true, waitSeconds: 0, continuation: { eventIds: [] } });
		const worker = runtime();
		await expect(worker.run(light, true)).resolves.toEqual({ completed: true });
		expect(worker.routed).toEqual(["jobs-control-request"]);
		expect(mocks.container).not.toHaveBeenCalled();
	});
	it.each([false, true])(
		"routes eligible finalization through the transfer service (hybrid=%s)",
		async (hybrid) => {
			mocks.execute.mockResolvedValue({ continuation: { eventIds: [] } });
			const worker = runtime();
			await expect(worker.run(heavy, hybrid)).resolves.toEqual({ completed: true });
			expect(worker.routed).toEqual(["jobs-transfer-request"]);
			expect(mocks.execute).toHaveBeenCalledWith(
				expect.objectContaining({ taskId: heavy.taskId }),
				expect.anything(),
				expect.objectContaining({ streamingTransfersOnly: true }),
			);
			expect(mocks.container).not.toHaveBeenCalled();
		},
	);
	it.each([heavy, { taskId: "media-archive-output", payload: { assetId: "original" } }])(
		"reroutes excluded $taskId transfers without changing execution identity",
		async (request) => {
			mocks.execute.mockImplementation(async (_task, _context, options) => {
				if (options.streamingTransfersOnly) throw new GenerationTransferRequiresHeavyError();
				return { continuation: { eventIds: [] } };
			});
			const worker = runtime();
			await expect(worker.run(request)).resolves.toEqual({ completed: true });
			expect(worker.routed).toEqual(["jobs-transfer-request", "jobs-primary"]);
			expect(mocks.execute).toHaveBeenCalledTimes(2);
			expect(mocks.execute.mock.calls[0]!.slice(0, 2)).toEqual(
				mocks.execute.mock.calls[1]!.slice(0, 2),
			);
		},
	);
	it.each([5, 10, 50])(
		"completes %i concurrent light requests while heavy and maintenance work stay occupied",
		async (count) => {
			const finishes: Array<() => void> = [];
			// Hold every request until we have observed the full batch in flight.
			// Signing and dispatching the batch can take more than a timer tick.
			let release!: () => void;
			const barrier = new Promise<void>((resolve) => {
				release = resolve;
			});
			let activeLight = 0;
			const processed: string[] = [];
			mocks.execute.mockImplementation(async (task: TaskRequest) => {
				if (task.taskId !== light.taskId) {
					await new Promise<void>((resolve) => {
						finishes.push(resolve);
					});
					return;
				}
				activeLight++;
				processed.push(String(task.payload.assetId));
				try {
					await barrier;
					return { done: true, waitSeconds: 0 };
				} finally {
					activeLight--;
				}
			});
			const worker = runtime();
			const held = [
				worker.send("jobs-primary", heavy),
				worker.send("jobs-maintenance", maintenance),
			];
			await vi.waitFor(() => expect(finishes).toHaveLength(2));
			try {
				const responses = Promise.all(
					Array.from({ length: count }, (_, index) => {
						const request = { ...light, payload: { assetId: `asset-${index}`, queryOnly: true } };
						return worker.send("jobs-control-request", request);
					}),
				);
				let results: Response[];
				try {
					await vi.waitFor(() => expect(activeLight).toBe(count));
				} finally {
					release();
					results = await responses;
				}
				for (const response of results) expect(response.status).toBe(200);
				expect(activeLight).toBe(0);
				expect(new Set(processed).size).toBe(count);
				expect(processed).toHaveLength(count);
				expect(mocks.disconnect).toHaveBeenCalledTimes(count);
			} finally {
				for (const finish of finishes) finish();
				await Promise.all(held);
			}
		},
	);
});
