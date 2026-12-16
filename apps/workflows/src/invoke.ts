import { signRequest } from "@repo/jobs/orchestration/auth";
import { CAPACITY_WAIT_MS } from "@repo/jobs/orchestration/capacity";
import type { TaskRequest } from "@repo/jobs/orchestration/contracts";
import { parseDatabaseConflictRetry } from "@repo/jobs/orchestration/execution-recovery";
import { parseEventDeliveryResult, taskDefinition } from "@repo/jobs/orchestration/registry";
import { workerExecutionTarget, type ManagedLane } from "@repo/jobs/orchestration/worker-executors";

import type { InvocationResult, InvokeTask } from "./orchestrator";

type ExecutorService = { fetch(request: Request): Promise<Response> };
export interface ExecutionBindings {
	WORKFLOWS_DISPATCH_SECRET: string;
	JOBS_CONTROL: ExecutorService;
	JOBS_TRANSFER: ExecutorService;
}

export function createJobsInvoker(
	env: ExecutionBindings,
	managed: (lane: ManagedLane) => ExecutorService,
) {
	return createExecutorInvoker(
		env.WORKFLOWS_DISPATCH_SECRET,
		(request) => {
			const target = workerExecutionTarget(request);
			return target === "JOBS_CONTROL" || target === "JOBS_TRANSFER"
				? env[target]
				: managed(target);
		},
		() => managed("heavy"),
	);
}

/** Same bounded signed contract for Workflow and direct callback continuations. */
export function createExecutorInvoker(
	secret: string,
	executorFor: (request: TaskRequest) => ExecutorService,
	heavyExecutorFor?: (request: TaskRequest) => ExecutorService | undefined,
): InvokeTask {
	return async (request, context): Promise<InvocationResult> => {
		const body = JSON.stringify({
			request,
			context,
			waitForCapacityMs: CAPACITY_WAIT_MS,
			supportsImmediatePolling: true,
		});
		const signed = async () =>
			new Request("https://executor/internal/execute", {
				method: "POST",
				body,
				headers: await signRequest(secret, "POST", "/internal/execute", body),
				signal: AbortSignal.timeout(
					(taskDefinition(request.taskId).timeoutSeconds + 10) * 1000 + CAPACITY_WAIT_MS,
				),
			});
		let response = await executorFor(request).fetch(await signed());
		if (
			response.status === 409 &&
			["media-finalize-generation", "media-archive-output"].includes(request.taskId)
		) {
			const result = (await response.json().catch(() => null)) as {
				status?: unknown;
				executor?: unknown;
			} | null;
			const heavy =
				result?.status === "reroute" && result.executor === "heavy"
					? heavyExecutorFor?.(request)
					: undefined;
			// Only an explicit no-buffer receiver decision may switch execution.
			// Transport failure or timeout never means that work was not accepted.
			if (!heavy) return { status: "failed" };
			response = await heavy.fetch(await signed());
		}
		if (response.status === 429) {
			// Container startup may return plain text.
			const result = (await response.json().catch(() => null)) as {
				capacityWaited?: unknown;
			} | null;
			return {
				status: "busy",
				...(result?.capacityWaited === true ? { capacityWaited: true } : {}),
			};
		}
		if (response.status === 503) {
			const retry = parseDatabaseConflictRetry(request, await response.json().catch(() => null));
			return retry ?? { status: "failed" };
		}
		if (!response.ok) return { status: "failed" };
		const result = (await response.json()) as InvocationResult;
		if (result.status !== "ok") throw new Error("INVALID_RUNTIME_RESPONSE");
		if ("eventRetryAfterMs" in result) {
			const delivery = parseEventDeliveryResult(request, result);
			if (delivery.eventRetryAfterMs !== undefined) {
				// The DB and a hybrid Node executor need not share the Workflow clock.
				// Convert here inside step.do, so replay retains this exact local due time.
				const { eventRetryAfterMs: _remaining, ...normalized } = result as typeof result & {
					eventRetryAfterMs?: number;
				};
				const eventRetryAt = Date.now() + delivery.eventRetryAfterMs;
				if (!Number.isSafeInteger(eventRetryAt)) throw new Error("INVALID_RUNTIME_RESPONSE");
				return { ...normalized, eventRetryAt };
			}
		}
		return result;
	};
}
