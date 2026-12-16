import type { TaskRequest } from "./contracts";
import { dispatchRouteForTask, parseTaskRequest } from "./registry";

export const WORKER_EXECUTORS = {
	heavy: { name: "jobs-primary", maxActive: 1 },
	maintenance: { name: "jobs-maintenance", maxActive: 1 },
	cleanup: { name: "jobs-cleanup", maxActive: 1 },
} as const;

export type ManagedLane = keyof typeof WORKER_EXECUTORS;
export type WorkerExecutorLane = ManagedLane | "control";

/** Admission classes only; PostgreSQL remains the authority for task ownership. */
export function workerExecutorLane(input: TaskRequest): WorkerExecutorLane {
	return classifyTask(parseTaskRequest(input));
}

function classifyTask(request: TaskRequest): WorkerExecutorLane {
	const route = dispatchRouteForTask(request.taskId);
	if (route) {
		// These adapters return small asynchronous acceptance envelopes. Synchronous
		// Gemini/OpenRouter responses can include complete base64 images. New
		// adapters conservatively use the heavy slot until explicitly reviewed.
		return ["kie", "fal", "replicate"].includes(route.provider) ? "control" : "heavy";
	}
	switch (request.taskId) {
		case "media-copy-account-input":
		case "media-finalize-generation":
			return "heavy";
		case "media-verify-upload":
			// Ordinary checks use bounded headers and streaming checksum validation.
			return request.payload.requiresGeneratedImageProcessing === true &&
				request.payload.queryOnly !== true
				? "heavy"
				: "control";
		case "media-poll-generation":
		case "media-deliver-events":
		case "media-execute-event":
		case "media-process-provider-webhook":
		case "media-settle-generation":
		case "media-cancel-generation":
		case "media-process-payment-event":
		case "media-terminate-refunded-subscription":
		case "media-confirm-subscription-cancellation":
		case "media-recover-subscription-checkout":
			return "control";
		case "media-deliver-outbox":
		case "media-recover-account-input-copies":
		case "media-grant-billing-periods":
		case "media-reconcile-generations":
		case "media-reconcile-subscriptions":
		case "media-reconcile-provider-payments":
		case "media-reconcile-subscriptions-continuation":
		case "media-recover-finalizing-generations":
		case "media-recover-verifications":
		case "media-recover-payment-events":
			return "maintenance";
		case "media-deliver-cleanup-outbox":
		case "media-cleanup-account-input-copy":
		case "media-delete-object":
		case "media-abort-multipart":
		case "media-cleanup-upload-promotion":
		case "media-abort-promotion-multipart":
		case "media-expire-guest-media":
		case "media-expire-uploads":
			return "cleanup";
		default:
			return "heavy";
	}
}

/** A transfer may reroute to heavy only after the no-work response. */
export function workerExecutionTarget(
	input: TaskRequest,
): "JOBS_CONTROL" | "JOBS_TRANSFER" | ManagedLane {
	const request = parseTaskRequest(input);
	if (request.taskId === "media-finalize-generation" || request.taskId === "media-archive-output")
		return "JOBS_TRANSFER";
	const lane = classifyTask(request);
	return lane === "control" ? "JOBS_CONTROL" : lane;
}

/** Inline Outbox children retain the parent's slot and completion-before-ACK. */
export function assertWorkerInlineTask(parent: TaskRequest, child: TaskRequest): void {
	// Recovery can finish exceptional customer work under its existing receipt.
	if (
		parent.taskId === "media-deliver-outbox" &&
		[
			"media-cancel-generation",
			"media-terminate-refunded-subscription",
			"media-confirm-subscription-cancellation",
			"media-recover-subscription-checkout",
		].includes(child.taskId)
	)
		return;
	if (parent.taskId === "media-deliver-cleanup-outbox" && workerExecutorLane(child) === "cleanup")
		return;
	// Callback normalization is control-only, performs no provider request and must
	// return its lease wait directly to the original Outbox delivery before ACK.
	if (
		child.taskId === "media-process-provider-webhook" &&
		(parent.taskId === "media-deliver-outbox" || parent.taskId === "media-deliver-events")
	)
		return;
	if (
		parent.taskId !== "media-deliver-outbox" ||
		workerExecutorLane(parent) !== "maintenance" ||
		workerExecutorLane(child) !== "maintenance"
	) {
		throw new Error("CROSS_EXECUTOR_INLINE_TASK");
	}
}
