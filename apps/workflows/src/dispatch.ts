import { readBoundedBody, verifyRequest, workflowInstanceId } from "@repo/jobs/orchestration/auth";
import { createJobDispatcher } from "@repo/jobs/orchestration/client";
import type { TaskRequest } from "@repo/jobs/orchestration/contracts";
import { parseTaskRequest, type scheduledTasksAt } from "@repo/jobs/orchestration/registry";

export type JobsParams =
	| { kind: "task"; request: TaskRequest; notBefore?: number }
	| ScheduledBatch;

export interface ScheduledBatch {
	kind: "maintenance";
	timestamp: number;
	scope: "maintenance" | "cleanup";
	tasks: ReturnType<typeof scheduledTasksAt>["maintenance"];
	expiry?: ReturnType<typeof scheduledTasksAt>["expiry"];
}

// PostgreSQL runs in Singapore. Revisit this hint when moving the primary.
const imageWorkflowRegion = "apac-se";

export interface WorkflowCreator {
	createBatch(
		batch: {
			id: string;
			params: JobsParams;
			locationHint?: typeof imageWorkflowRegion;
			retention?: { successRetention: "1 day"; errorRetention: "7 days" };
		}[],
	): Promise<unknown>;
	get(id: string): Promise<{
		status(): Promise<{ status: string }>;
		restart(): Promise<void>;
		sendEvent?(event: { type: string; payload: unknown }): Promise<void>;
	}>;
}

export function createWorkflowBindingDispatcher(input: {
	url: string;
	secret: string;
	workflows: WorkflowCreator;
}) {
	return createJobDispatcher({
		url: input.url,
		secret: input.secret,
		// Use the Workflow binding for nested work instead of public self-fetch.
		// Keep the signed ingress contract and durable replay checks on the binding.
		fetch: async (request, init) =>
			handleDispatch(new Request(request, init), input.secret, input.workflows),
	});
}

export async function readSignedJob(
	request: Request,
	secret: string,
	path: "/internal/dispatch" | "/internal/wake",
): Promise<{ task: TaskRequest; id: string; notBefore?: number } | Response> {
	const url = new URL(request.url);
	if (request.method !== "POST" || url.pathname !== path || url.search)
		return new Response("Not found", { status: 404 });
	if (!secret || secret.length < 32) return new Response("Unavailable", { status: 503 });
	let body: string;
	try {
		body = await readBoundedBody(request);
	} catch {
		return new Response("Invalid body", { status: 413 });
	}
	if (!(await verifyRequest(secret, "POST", url.pathname, body, request.headers)))
		return new Response("Unauthorized", { status: 401 });
	let task: TaskRequest;
	let idempotencyKey: string;
	let notBefore: number | undefined;
	try {
		const value = JSON.parse(body) as Record<string, unknown>;
		if (
			!value ||
			Object.keys(value).some(
				(key) => !["taskId", "payload", "idempotencyKey", "trace", "notBefore"].includes(key),
			)
		)
			throw new Error();
		if (
			typeof value.idempotencyKey !== "string" ||
			!value.idempotencyKey ||
			value.idempotencyKey.length > 512
		)
			throw new Error();
		idempotencyKey = value.idempotencyKey;
		task = parseTaskRequest({
			taskId: value.taskId,
			payload: value.payload,
			...(value.trace === undefined ? {} : { trace: value.trace }),
		});
		if (value.notBefore !== undefined) {
			if (
				path !== "/internal/dispatch" ||
				task.taskId !== "media-deliver-events" ||
				!Array.isArray(task.payload.eventIds) ||
				task.payload.eventIds.length !== 1 ||
				typeof value.notBefore !== "number" ||
				!Number.isSafeInteger(value.notBefore) ||
				value.notBefore <= 0 ||
				value.notBefore > 8_640_000_000_000_000
			)
				throw new Error();
			notBefore = value.notBefore;
		}
	} catch {
		return new Response("Invalid task", { status: 400 });
	}
	// Recovery may omit timing data. It must still address the original instance.
	const id = await workflowInstanceId({
		idempotencyKey,
		task: { taskId: task.taskId, payload: task.payload },
	});
	return { task, id, notBefore };
}

// createBatch skips existing ids. Use a newly created handle when present and
// look up a duplicate by its original id. In both cases only status can prove completion.
export async function createJobInstance(
	workflows: WorkflowCreator,
	id: string,
	params: JobsParams,
) {
	// Keep the control executor's database round trips local when possible.
	// Placement is outside the durable identity and payload.
	const task = params.kind === "task" ? params.request.taskId : undefined;
	const nearDatabase =
		task === "media-deliver-events" ||
		task === "media-verify-upload" ||
		task === "media-poll-generation" ||
		task?.startsWith("media-dispatch-image-");
	const batch = await workflows.createBatch([
		{
			id,
			params,
			...(nearDatabase ? { locationHint: imageWorkflowRegion } : {}),
			retention: { successRetention: "1 day", errorRetention: "7 days" },
		},
	]);
	const created = Array.isArray(batch) && batch.length === 1 && batch[0]?.id === id;
	const instance = created
		? (batch[0] as Awaited<ReturnType<WorkflowCreator["get"]>>)
		: await workflows.get(id);
	return { created, instance };
}

export async function handleDispatch(
	request: Request,
	secret: string,
	workflows: WorkflowCreator,
): Promise<Response> {
	const job = await readSignedJob(request, secret, "/internal/dispatch");
	if (job instanceof Response) return job;
	const { task, id, notBefore } = job;
	try {
		const { created, instance } = await createJobInstance(workflows, id, {
			kind: "task",
			request: task,
			...(notBefore !== undefined && { notBefore }),
		});
		// Fresh event delivery only needs durable acceptance. A replay must
		// check the existing instance. Neither path infers an Outbox ACK.
		if (created && task.taskId === "media-deliver-events")
			return Response.json({ accepted: true, completed: false, id }, { status: 202 });
		const { status } = await instance.status();
		if (["errored", "terminated"].includes(status)) {
			// Only these read/reconcile handlers can restart the same instance. A
			// generation submission is recovered through its persisted attempt.
			if (
				![
					"media-poll-generation",
					"media-reconcile-subscriptions-continuation",
					"media-reconcile-provider-payments",
				].includes(task.taskId)
			)
				throw new Error("TERMINAL_WORKFLOW");
			await instance.restart();
		} else if (["unknown", "paused", "waitingForPause"].includes(status))
			throw new Error("WORKFLOW_UNAVAILABLE");
		return Response.json({ accepted: true, completed: status === "complete", id }, { status: 202 });
	} catch {
		return new Response("Dispatch unavailable", { status: 503 });
	}
}
