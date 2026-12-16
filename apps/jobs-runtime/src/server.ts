import { createServer } from "node:http";
import { Readable } from "node:stream";

import { readBoundedBody, verifyRequest } from "@repo/jobs/orchestration/auth";
import { ExecutionCapacity } from "@repo/jobs/orchestration/capacity";
import type {
	TaskRequest,
	TaskExecutionContext,
	PollingTickResult,
} from "@repo/jobs/orchestration/contracts";
import {
	executeForWorkflow,
	parseExecutionEnvelope,
} from "@repo/jobs/orchestration/execution-envelope";
import {
	executionFailureEvidence,
	databaseConflictRetryFor,
} from "@repo/jobs/orchestration/execution-recovery";
import { logTaskStarted } from "@repo/jobs/orchestration/task-timing";

import { executionDeadline } from "./deadline";

export function createRuntimeServer(options: {
	secret: string;
	execute(request: TaskRequest, context: TaskExecutionContext): Promise<unknown>;
	poll(input: { attemptId: string }, context: TaskExecutionContext): Promise<PollingTickResult>;
	maxActive?: number;
	env?: Record<string, string | undefined>;
}) {
	if (options.secret.length < 32) throw new Error("INVALID_RUNTIME_SECRET");
	const maximum = options.maxActive ?? 4;
	if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 16)
		throw new Error("INVALID_RUNTIME_CONCURRENCY");
	const capacity = new ExecutionCapacity(maximum);
	const server = createServer(async (incoming, outgoing) => {
		const respond = (status: number, data: unknown) => {
			if (outgoing.destroyed) return;
			outgoing.writeHead(status, {
				"content-type": "application/json",
				"cache-control": "no-store",
			});
			outgoing.end(JSON.stringify(data));
		};
		if (incoming.method === "GET" && incoming.url === "/health") {
			respond(200, { active: capacity.active });
			return;
		}
		if (incoming.method !== "POST" || incoming.url !== "/internal/execute") {
			respond(404, { status: "not_found" });
			return;
		}
		const headers = new Headers();
		for (const [key, value] of Object.entries(incoming.headers)) {
			if (typeof value === "string") headers.set(key, value);
		}
		let body: string;
		try {
			const init: RequestInit & { duplex: "half" } = {
				method: "POST",
				headers,
				body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>,
				duplex: "half",
			};
			body = await readBoundedBody(new Request("http://runtime/internal/execute", init));
			if (!(await verifyRequest(options.secret, "POST", "/internal/execute", body, headers))) {
				respond(401, { status: "unauthorized" });
				return;
			}
		} catch {
			respond(413, { status: "invalid_body" });
			return;
		}
		let envelope: ReturnType<typeof parseExecutionEnvelope>;
		try {
			envelope = parseExecutionEnvelope(body, options.env);
		} catch {
			respond(400, { status: "invalid_task" });
			return;
		}
		const { request, context, definition, waitForCapacityMs } = envelope;
		const waiting = new AbortController();
		const requestedAt = Date.now();
		const abortWait = () => waiting.abort();
		outgoing.once("close", abortWait);
		const admission = await capacity.acquire(definition, waitForCapacityMs, waiting.signal);
		outgoing.removeListener("close", abortWait);
		if (!admission.release) {
			respond(429, { status: "busy", ...(admission.waited ? { capacityWaited: true } : {}) });
			return;
		}
		const startedAt = Date.now();
		logTaskStarted(request, context, startedAt);
		let outcome = "ok";
		const cancelDeadline = executionDeadline(definition.timeoutSeconds + 15, () => {
			// All interrupted work stays recoverable via leases and pending Outbox
			// receipts. Do not keep an abandoned process alive after its deadline.
			process.stderr.write(
				JSON.stringify({ event: "job_deadline_exceeded", taskId: request.taskId }) + "\n",
			);
			process.exit(1);
		});
		try {
			respond(200, await executeForWorkflow(options, request, context));
		} catch (error) {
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
			respond(retry ? 503 : 502, retry ?? { status: "failed" });
		} finally {
			cancelDeadline();
			const completedAt = Date.now();
			admission.release();
			console.info("job.executor", {
				executor: "jobs-runtime",
				taskId: request.taskId,
				runId: context.runId,
				phase: "completed",
				active: capacity.active,
				maximum,
				outcome,
				startedAt,
				completedAt,
				elapsedMs: completedAt - startedAt,
				capacityWaitMs: startedAt - requestedAt,
			});
		}
	});
	server.requestTimeout = 30_000;
	server.headersTimeout = 10_000;
	server.keepAliveTimeout = 5_000;
	return server;
}
