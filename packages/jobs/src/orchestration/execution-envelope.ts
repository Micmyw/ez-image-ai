import { parseCapacityWait } from "./capacity";
import {
	parseImagePhaseOwner,
	parsePollingTickResult,
	parseTaskContinuation,
	parseTaskContinuations,
	type TaskExecutionContext,
	type TaskRequest,
} from "./contracts";
import { parseEventDeliveryResult, parseTaskRequest, taskDefinition } from "./registry";

const envelopeKeys = new Set([
	"request",
	"context",
	"waitForCapacityMs",
	"supportsImmediatePolling",
]);
const contextKeys = new Set(["attempt", "maxAttempts", "runId", "workflowId", "phaseOwner"]);

/** The two executors verify the signed bytes before entering this shared contract. */
export function parseExecutionEnvelope(
	body: string,
	environment: Record<string, string | undefined> = process.env,
) {
	const value = JSON.parse(body);
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).some((key) => !envelopeKeys.has(key))
	)
		throw new Error("INVALID_EXECUTION_ENVELOPE");
	const request = parseTaskRequest(value.request);
	if (
		["media-verify-upload", "media-poll-generation", "media-execute-event"].includes(
			request.taskId,
		) &&
		value.supportsImmediatePolling !== true
	)
		throw new Error("IMMEDIATE_POLLING_REQUIRED");
	const definition = taskDefinition(request.taskId, environment);
	const context: TaskExecutionContext = value.context;
	if (
		!context ||
		typeof context !== "object" ||
		Array.isArray(context) ||
		Object.keys(context).some((key) => !contextKeys.has(key)) ||
		!Number.isSafeInteger(context.attempt) ||
		context.attempt < 1 ||
		context.attempt > definition.maxAttempts ||
		context.maxAttempts !== definition.maxAttempts ||
		typeof context.runId !== "string" ||
		!context.runId.trim() ||
		context.runId.length > 256
	)
		throw new Error("INVALID_TASK_CONTEXT");
	if (
		context.workflowId !== undefined &&
		(context.workflowId !== context.runId || !/^[a-zA-Z0-9_-]{1,128}$/.test(context.workflowId))
	)
		throw new Error("INVALID_WORKFLOW_OWNER");
	if (context.phaseOwner !== undefined) {
		context.phaseOwner = parseImagePhaseOwner(context.phaseOwner);
		if (context.phaseOwner.workflowId !== context.workflowId)
			throw new Error("INVALID_WORKFLOW_OWNER");
	}
	return {
		request,
		context,
		definition,
		waitForCapacityMs: parseCapacityWait(value.waitForCapacityMs),
	};
}

type Executor = {
	execute(request: TaskRequest, context: TaskExecutionContext): Promise<unknown>;
	poll(input: { attemptId: string }, context: TaskExecutionContext): Promise<unknown>;
};

/** Only validated control data may leave the executor. Never spread the handler's raw result. */
export async function executeForWorkflow(
	executor: Executor,
	request: TaskRequest,
	context: TaskExecutionContext,
) {
	if (request.taskId === "media-poll-generation") {
		const result = await executor.poll({ attemptId: request.payload.attemptId as string }, context);
		return { status: "ok", poll: parsePollingTickResult(result) };
	}
	const result = await executor.execute(request, context);
	const delivery = parseEventDeliveryResult(request, result);
	if (request.taskId === "media-verify-upload")
		return { status: "ok", poll: parsePollingTickResult(result), ...delivery };

	const next = result as {
		outcome?: unknown;
		cleanupIdle?: unknown;
		continuation?: unknown;
		continuations?: unknown;
	} | null;
	const continuation = parseTaskContinuation(next?.continuation);
	const continuations = parseTaskContinuations(next?.continuations);
	if (
		request.taskId === "media-finalize-generation" &&
		next?.outcome === "WAITING_MODERATION" &&
		!continuation
	)
		throw new Error("MISSING_TASK_CONTINUATION");
	return {
		status: "ok",
		...delivery,
		// A retry may follow a committed write whose reply was lost.
		...(context.attempt === 1 &&
		next?.cleanupIdle === true &&
		(request.taskId === "media-expire-guest-media" || request.taskId === "media-expire-uploads")
			? { cleanupIdle: true }
			: {}),
		...(continuation ? { continuation } : {}),
		...(continuations ? { continuations } : {}),
	};
}
