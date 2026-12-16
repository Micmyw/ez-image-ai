import { readBoundedBody, verifyRequest } from "@repo/jobs/orchestration/auth";
import { ExecutionCapacity } from "@repo/jobs/orchestration/capacity";
import type {
	TaskRequest,
	TaskExecutionContext,
	PollingTickResult,
} from "@repo/jobs/orchestration/contracts";
import { GenerationTransferRequiresHeavyError } from "@repo/jobs/orchestration/contracts";
import {
	executeForWorkflow,
	parseExecutionEnvelope,
} from "@repo/jobs/orchestration/execution-envelope";
import {
	executionFailureEvidence,
	databaseConflictRetryFor,
} from "@repo/jobs/orchestration/execution-recovery";
import { logTaskStarted } from "@repo/jobs/orchestration/task-timing";

export interface WorkerExecutionOptions {
	secret: string;
	execute(request: TaskRequest, context: TaskExecutionContext): Promise<unknown>;
	poll(input: { attemptId: string }, context: TaskExecutionContext): Promise<PollingTickResult>;
	maxActive?: number;
	/** Independent service requests have no shared count-based admission queue. */
	admission?: "managed" | "request";
	streamingTransfersOnly?: boolean;
	acceptsTask?(request: TaskRequest): boolean;
	onEvent?(event: {
		phase: "busy" | "completed";
		taskId: string;
		runId: string;
		active: number;
		maximum: number | null;
		elapsedMs?: number;
		startedAt?: number;
		completedAt?: number;
		capacityWaitMs?: number;
		outcome?: "ok" | "failed" | "rerouted";
	}): void;
	env?: Record<string, string | undefined>;
}

export function createWorkerExecutionHandler(options: WorkerExecutionOptions) {
	if (options.secret.length < 32) throw new Error("INVALID_RUNTIME_SECRET");
	const maximum = options.admission === "request" ? null : (options.maxActive ?? 4);
	if (maximum !== null && (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 16))
		throw new Error("INVALID_RUNTIME_CONCURRENCY");
	const capacity = maximum === null ? undefined : new ExecutionCapacity(maximum);
	let requestActive = 0;
	const respond = (status: number, data: unknown) =>
		Response.json(data, { status, headers: { "cache-control": "no-store" } });
	const report = (event: Parameters<NonNullable<WorkerExecutionOptions["onEvent"]>>[0]) => {
		try {
			options.onEvent?.(event);
		} catch {
			// Observability must not turn completed work into a retry.
		}
	};
	return async (incoming: Request): Promise<Response> => {
		const url = new URL(incoming.url);
		if (incoming.method !== "POST" || url.pathname !== "/internal/execute" || url.search)
			return respond(404, { status: "not_found" });
		let body: string;
		try {
			body = await readBoundedBody(incoming);
			if (
				!(await verifyRequest(options.secret, "POST", "/internal/execute", body, incoming.headers))
			)
				return respond(401, { status: "unauthorized" });
		} catch {
			return respond(413, { status: "invalid_body" });
		}
		let envelope: ReturnType<typeof parseExecutionEnvelope>;
		try {
			envelope = parseExecutionEnvelope(body, options.env);
			if (options.acceptsTask && !options.acceptsTask(envelope.request))
				throw new Error("WRONG_TASK_EXECUTOR");
		} catch {
			return respond(400, { status: "invalid_task" });
		}
		const { request, context, definition, waitForCapacityMs } = envelope;
		const identity = { taskId: request.taskId, runId: context.runId, maximum };
		const requestedAt = Date.now();
		const admission = capacity
			? await capacity.acquire(definition, waitForCapacityMs, incoming.signal)
			: {
					release: () => {
						requestActive--;
					},
					waited: false,
				};
		const admittedAt = Date.now();
		if (!admission.release) {
			report({
				...identity,
				phase: "busy",
				active: capacity?.active ?? requestActive,
				capacityWaitMs: admittedAt - requestedAt,
			});
			return respond(429, {
				status: "busy",
				...(admission.waited ? { capacityWaited: true } : {}),
			});
		}
		const startedAt = admittedAt;
		if (!capacity) requestActive++;
		logTaskStarted(request, context, startedAt);
		let outcome: "ok" | "failed" | "rerouted" = "ok";
		try {
			return respond(200, await executeForWorkflow(options, request, context));
		} catch (error) {
			if (
				options.streamingTransfersOnly &&
				["media-finalize-generation", "media-archive-output"].includes(request.taskId) &&
				error instanceof GenerationTransferRequiresHeavyError
			) {
				outcome = "rerouted";
				return respond(409, { status: "reroute", executor: "heavy" });
			}
			outcome = "failed";
			const retry = databaseConflictRetryFor(error, request);
			process.stderr.write(
				JSON.stringify({
					event: "job_execution_failed",
					taskId: request.taskId,
					runId: context.runId,
					attempt: context.attempt,
					...executionFailureEvidence(error),
				}) + "\n",
			);
			if (retry) return respond(503, retry);
			return respond(502, { status: "failed" });
		} finally {
			const completedAt = Date.now();
			admission.release();
			report({
				...identity,
				phase: "completed",
				active: capacity?.active ?? requestActive,
				outcome,
				startedAt,
				completedAt,
				capacityWaitMs: admittedAt - requestedAt,
				elapsedMs: completedAt - startedAt,
			});
		}
	};
}
