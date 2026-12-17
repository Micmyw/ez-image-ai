import { dispatchRouteForTask } from "@repo/ai/media/catalog/dispatch-manifest";
import { isMediaAssetStorageReservationReference } from "@repo/config";
import type { ScheduledWork } from "@repo/database";

import { parseMediaQueueLimits, providerQueueKey, QUEUE_NAMES } from "../queues";
import type { TaskDefinition, TaskRequest, OutboxExecutionState } from "./contracts";
import { parsePollingTickResult, type PollingTickResult } from "./contracts";

type Parser<T> = (value: unknown) => T;

function invalid(): never {
	throw new Error("INVALID_TASK_REQUEST");
}

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return invalid();
	return value as Record<string, unknown>;
}

function text(value: unknown): string {
	if (typeof value !== "string" || !value.trim() || value.length > 2_048 || value.includes("\0")) {
		return invalid();
	}
	return value;
}

function integer(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return invalid();
	return value;
}

function timestamp(value: unknown): number {
	const result = integer(value);
	if (!Number.isFinite(new Date(result).getTime())) return invalid();
	return result;
}

function boolean(value: unknown): boolean {
	if (typeof value !== "boolean") return invalid();
	return value;
}

function optional<T>(parser: Parser<T>): Parser<T | undefined> {
	return (value) => (value === undefined ? undefined : parser(value));
}

function strictObject<S extends Record<string, Parser<unknown>>>(
	shape: S,
): Parser<{ [K in keyof S]: ReturnType<S[K]> }> {
	return (value) => {
		const input = record(value);
		if (Object.keys(input).some((key) => !Object.hasOwn(shape, key))) return invalid();
		const result: Record<string, unknown> = {};
		for (const [key, parser] of Object.entries(shape)) {
			const parsed = parser(input[key]);
			if (parsed !== undefined) result[key] = parsed;
		}
		// Each field has passed the corresponding parser above; omitted fields are optional.
		return result as { [K in keyof S]: ReturnType<S[K]> };
	};
}

function objectKeys(value: unknown): string[] {
	if (!Array.isArray(value) || value.length > 100) return invalid();
	return value.map(text);
}

function reservationStatus(value: unknown): "EXPIRED" | "RELEASED" {
	if (value !== "EXPIRED" && value !== "RELEASED") return invalid();
	return value;
}

const job = { jobId: text, version: integer };
const cleanup = {
	assetId: text,
	objectKey: text,
	cleanupObjectKeys: optional(objectKeys),
	uploadSessionId: optional(text),
	reservationStatus: optional(reservationStatus),
	storageReservationReferenceKey: optional(text),
};
const scheduled = strictObject({ timestamp: optional(timestamp) });
const expiryChecks = { drafts: boolean, uploads: boolean, analytics: boolean };
const dispatchPayload = strictObject({
	...job,
	provider: optional(text),
	providerModelId: optional(text),
});

const payloadParsers = {
	"media-archive-output": strictObject({ assetId: text }),
	"media-copy-account-input": strictObject({ promotionId: text }),
	"media-cleanup-account-input-copy": strictObject({ promotionId: text }),
	"media-recover-account-input-copies": scheduled,
	"media-deliver-outbox": scheduled,
	"media-deliver-cleanup-outbox": scheduled,
	"media-deliver-events": strictObject({
		eventIds: (value) => {
			const ids = objectKeys(value);
			if (!ids.length || ids.some((id) => id.length > 256)) return invalid();
			return [...new Set(ids)];
		},
	}),
	"media-execute-event": strictObject({ eventId: text, recoverOnly: optional(boolean) }),
	"media-cancel-generation": strictObject(job),
	"media-finalize-generation": strictObject(job),
	"media-settle-generation": strictObject(job),
	"media-process-payment-event": strictObject({ paymentEventId: text }),
	"media-terminate-refunded-subscription": strictObject({ subscriptionId: text }),
	"media-confirm-subscription-cancellation": strictObject({ subscriptionId: text }),
	"media-recover-subscription-checkout": strictObject({
		checkoutIntentId: text,
		sequence: integer,
	}),
	"media-process-provider-webhook": strictObject({ providerWebhookEventId: text }),
	"media-poll-generation": strictObject({ attemptId: text }),
	"media-verify-upload": strictObject({
		assetId: text,
		queryOnly: optional(boolean),
		requiresGeneratedImageProcessing: optional(boolean),
	}),
	"media-delete-object": strictObject(cleanup),
	"media-abort-multipart": strictObject({ ...cleanup, multipartUploadId: text }),
	"media-cleanup-upload-promotion": strictObject({
		...cleanup,
		multipartUploadId: optional(text),
		promotionObjectKey: text,
		promotionMultipartUploadId: optional(text),
	}),
	"media-abort-promotion-multipart": strictObject({
		assetId: text,
		objectKey: text,
		multipartUploadId: text,
		promotionAbortOnly: optional((value) => (value === true ? true : invalid())),
	}),
	"media-expire-guest-media": scheduled,
	"media-expire-uploads": strictObject({
		timestamp: optional(timestamp),
		expiry: optional(strictObject(expiryChecks)),
	}),
	"media-grant-billing-periods": scheduled,
	"media-reconcile-generations": scheduled,
	"media-reconcile-subscriptions": scheduled,
	"media-reconcile-provider-payments": strictObject({
		provider: (value) => (value === "paypal" || value === "waffo" ? value : invalid()),
	}),
	"media-recover-finalizing-generations": scheduled,
	"media-recover-verifications": scheduled,
	"media-recover-payment-events": scheduled,
	"media-reconcile-subscriptions-continuation": strictObject({
		sweepId: text,
		continuationKey: text,
		sequence: integer,
	}),
};

export function parseTaskPayload<T extends keyof typeof payloadParsers>(
	taskId: T,
	payload: unknown,
): ReturnType<(typeof payloadParsers)[T]> {
	const parsed = payloadParsers[taskId](payload);
	if (
		["media-delete-object", "media-abort-multipart", "media-cleanup-upload-promotion"].includes(
			taskId,
		)
	) {
		const fields: Record<string, unknown> = parsed;
		if (
			fields.storageReservationReferenceKey !== undefined &&
			!isMediaAssetStorageReservationReference(
				fields.storageReservationReferenceKey,
				text(fields.assetId),
			)
		)
			return invalid();
		if (Boolean(fields.uploadSessionId) !== Boolean(fields.reservationStatus)) return invalid();
	}
	return parsed as ReturnType<(typeof payloadParsers)[T]>;
}

export { dispatchRouteForTask };

export function parseDispatchPayload(taskId: string, payload: unknown) {
	const route = dispatchRouteForTask(taskId);
	if (!route) return invalid();
	const parsed = dispatchPayload(payload);
	if (
		(parsed.provider !== undefined && parsed.provider !== route.provider) ||
		(parsed.providerModelId !== undefined && parsed.providerModelId !== route.providerModelId)
	)
		return invalid();
	return { ...parsed, provider: route.provider, providerModelId: route.providerModelId };
}

export function parseTaskRequest(value: unknown): TaskRequest {
	const identity = (value: unknown) => {
		if (typeof value !== "string" || !/^[a-zA-Z0-9_:-]{1,256}$/.test(value)) return invalid();
		return value;
	};
	const envelope = strictObject({
		taskId: text,
		payload: record,
		outboxReceipt: optional(
			strictObject({ eventId: identity, workerId: text, leaseToken: identity }),
		),
		trace: optional(
			strictObject({
				requestId: optional(identity),
				outboxEventId: optional(identity),
				dueAt: optional(timestamp),
				pollTick: optional(integer),
			}),
		),
	})(value);
	if (envelope.outboxReceipt && !isWorkflowEventTask(envelope.taskId)) return invalid();
	const trace = envelope.trace === undefined ? {} : { trace: envelope.trace };
	const receipt =
		envelope.outboxReceipt === undefined ? {} : { outboxReceipt: envelope.outboxReceipt };
	if (dispatchRouteForTask(envelope.taskId)) {
		parseDispatchPayload(envelope.taskId, envelope.payload);
		return {
			taskId: envelope.taskId,
			payload: dispatchPayload(envelope.payload),
			...trace,
			...receipt,
		};
	}
	if (!Object.hasOwn(payloadParsers, envelope.taskId)) return invalid();
	return {
		taskId: envelope.taskId,
		payload: parseTaskPayload(envelope.taskId as keyof typeof payloadParsers, envelope.payload),
		...trace,
		...receipt,
	};
}

/** The optimized lane is intentionally limited to the existing image continuation allowlist. */
export function isWorkflowEventTask(taskId: string): boolean {
	return (
		dispatchRouteForTask(taskId)?.mediaKind === "image" ||
		[
			"media-verify-upload",
			"media-finalize-generation",
			"media-settle-generation",
			"media-archive-output",
		].includes(taskId)
	);
}

export function parsePreparedEvent(value: unknown): TaskRequest | null {
	if (value === null) return null;
	const request = parseTaskRequest(value);
	if (!request.outboxReceipt) return invalid();
	return request;
}

export function parseEventDeliveryResult(
	request: TaskRequest,
	value: unknown,
): {
	preparedEvent?: TaskRequest | null;
	executedEvent?: TaskRequest;
	poll?: PollingTickResult;
	eventRecoveryState?: "completed" | "held" | "missing";
	eventRetryAfterMs?: number;
	eventRetryAt?: number;
	deliveryState?: OutboxExecutionState;
} {
	if (request.taskId === "media-execute-event") {
		const result = record(value);
		const preparedEvent = parsePreparedEvent(result.preparedEvent);
		const executedEvent =
			result.executedEvent === undefined ? undefined : parsePreparedEvent(result.executedEvent);
		const recovery = result.eventRecoveryState;
		if (
			executedEvent !== undefined &&
			(!executedEvent ||
				preparedEvent !== null ||
				request.payload.recoverOnly === true ||
				executedEvent.outboxReceipt!.eventId !== request.payload.eventId ||
				recovery !== undefined)
		)
			return invalid();
		if (preparedEvent && preparedEvent.outboxReceipt!.eventId !== request.payload.eventId)
			return invalid();
		if (
			recovery !== undefined &&
			(preparedEvent !== null ||
				executedEvent !== undefined ||
				typeof recovery !== "string" ||
				!["completed", "held", "missing"].includes(recovery))
		)
			return invalid();
		if (request.payload.recoverOnly === true) {
			// Recovery may hand back only a fenced result query, never a fresh provider submission.
			if (preparedEvent) {
				if (
					preparedEvent.taskId !== "media-verify-upload" ||
					preparedEvent.payload.queryOnly !== true ||
					recovery !== undefined
				)
					return invalid();
			} else if (recovery === undefined) return invalid();
		}
		const execution = executedEvent ? parseEventDeliveryResult(executedEvent, result) : {};
		const poll =
			executedEvent?.taskId === "media-verify-upload"
				? parsePollingTickResult(result.poll)
				: undefined;
		const eventRetryAt = result.eventRetryAt;
		const eventRetryAfterMs = result.eventRetryAfterMs;
		if (
			eventRetryAfterMs !== undefined &&
			(recovery !== undefined ||
				preparedEvent !== null ||
				executedEvent !== undefined ||
				eventRetryAt !== undefined ||
				typeof eventRetryAfterMs !== "number" ||
				!Number.isSafeInteger(eventRetryAfterMs) ||
				eventRetryAfterMs < 0)
		)
			return invalid();
		if (
			eventRetryAt !== undefined &&
			(recovery !== undefined ||
				preparedEvent !== null ||
				executedEvent !== undefined ||
				typeof eventRetryAt !== "number" ||
				!Number.isSafeInteger(eventRetryAt) ||
				eventRetryAt <= 0)
		)
			return invalid();
		return {
			preparedEvent,
			...(executedEvent ? { executedEvent, ...execution } : {}),
			...(poll ? { poll } : {}),
			...(recovery === undefined
				? {}
				: { eventRecoveryState: recovery as "completed" | "held" | "missing" }),
			...(eventRetryAt === undefined ? {} : { eventRetryAt }),
			...(eventRetryAfterMs === undefined ? {} : { eventRetryAfterMs }),
		};
	}
	if (request.outboxReceipt) {
		const result = record(value);
		if (
			typeof result.deliveryState !== "string" ||
			!["completed", "pending", "lost"].includes(result.deliveryState)
		)
			return invalid();
		return { deliveryState: result.deliveryState as OutboxExecutionState };
	}
	return {};
}

const definitions: Record<keyof typeof payloadParsers, TaskDefinition> = {
	"media-copy-account-input": definition("media-account-input-copy", 1, 120, 5),
	"media-cleanup-account-input-copy": definition("media-account-input-copy-cleanup", 1, 120),
	"media-recover-account-input-copies": definition("media-account-input-copy-recovery", 1, 120),
	"media-deliver-outbox": definition("media-outbox", 2, 120),
	"media-deliver-cleanup-outbox": definition("media-cleanup-outbox", 1, 120),
	"media-deliver-events": definition("media-outbox", 2, 120),
	// A lost wrapper response is recovered read-only, never retried as another paid execution.
	"media-execute-event": definition("media-event-execute", 4, 300, 1),
	"media-cancel-generation": definition("media-provider-cancellation", 4, 60, 5),
	"media-finalize-generation": definition(QUEUE_NAMES.finalization, 3, 900, 5),
	"media-archive-output": definition(QUEUE_NAMES.finalization, 3, 900, 5),
	"media-settle-generation": definition(QUEUE_NAMES.settlementRecovery, 2, 60, 8),
	"media-process-payment-event": definition("media-payment-events", 5, 60, 8),
	"media-terminate-refunded-subscription": definition("media-payment-events", 5, 120, 8),
	"media-confirm-subscription-cancellation": definition("media-payment-events", 5, 120, 8),
	"media-recover-subscription-checkout": definition("media-payment-events", 5, 120, 8),
	"media-process-provider-webhook": definition("media-provider-events", 10, 60, 5),
	"media-poll-generation": definition("media-generation-polling", 8, 300, 3),
	"media-verify-upload": definition("media-upload-verification", 5, 120, 8),
	"media-delete-object": definition("media-storage-cleanup", 4, 120),
	"media-abort-multipart": definition("media-storage-cleanup", 4, 120),
	"media-cleanup-upload-promotion": definition("media-storage-cleanup", 4, 120),
	"media-abort-promotion-multipart": definition("media-storage-cleanup", 4, 120),
	"media-expire-guest-media": definition("media-guest-retention", 1, 120),
	"media-expire-uploads": definition("media-upload-maintenance", 1, 120),
	"media-grant-billing-periods": definition("media-billing-periods", 1, 120),
	"media-reconcile-generations": definition("media-reconciliation", 1, 240),
	"media-reconcile-subscriptions": definition("media-subscription-reconciliation", 1, 120, 5),
	"media-reconcile-provider-payments": definition(
		"media-provider-payment-reconciliation",
		1,
		120,
		5,
	),
	"media-reconcile-subscriptions-continuation": definition(
		"media-subscription-reconciliation",
		1,
		120,
		5,
	),
	"media-recover-finalizing-generations": definition("media-finalization-recovery", 1, 120),
	"media-recover-verifications": definition("media-verification-recovery", 1, 120),
	"media-recover-payment-events": definition("media-payment-recovery", 1, 120),
};

function definition(
	queue: string,
	concurrency: number,
	timeoutSeconds: number,
	maxAttempts = 3,
): TaskDefinition {
	return { queue, concurrency, timeoutSeconds, maxAttempts };
}

export function taskDefinition(
	taskId: string,
	environment: Record<string, string | undefined> = {},
): TaskDefinition {
	const route = dispatchRouteForTask(taskId);
	if (route) {
		const limits = parseMediaQueueLimits(environment);
		const concurrency =
			limits.models[providerQueueKey(route.provider, route.providerModelId)] ??
			limits.providers[route.provider] ??
			(route.mediaKind === "image" ? limits.imageSubmission : limits.videoSubmission);
		const maxAttempts =
			route.provider === "openrouter" || (route.provider === "kie" && route.mediaKind === "image")
				? 1
				: 5;
		return definition(
			route.queueName,
			concurrency,
			route.provider === "openrouter" ? 300 : 60,
			maxAttempts,
		);
	}
	if (!Object.hasOwn(definitions, taskId)) return invalid();
	const value = { ...definitions[taskId as keyof typeof definitions] };
	if (taskId === "media-finalize-generation")
		value.concurrency = parseMediaQueueLimits(environment).finalization;
	if (taskId === "media-settle-generation")
		value.concurrency = parseMediaQueueLimits(environment).settlementRecovery;
	return value;
}

const scheduledChecks = strictObject({
	copies: boolean,
	outbox: boolean,
	finalization: boolean,
	verification: boolean,
	payments: boolean,
	reconcile: boolean,
	guest: boolean,
	...expiryChecks,
	cleanup: boolean,
	videoRecovery: boolean,
	videoCleanup: boolean,
});

/** On a failed or incomplete probe, run the full schedule for this minute.
 * Neither the database nor client input supplies executable task names. */
export function scheduledTasksAt(value: number, checks?: ScheduledWork) {
	const minute = new Date(timestamp(value)).getUTCMinutes();
	let work: ScheduledWork | undefined;
	try {
		if (checks) work = scheduledChecks(checks);
	} catch {
		// Only a complete database snapshot may suppress a handler.
	}
	const maintenance: (keyof typeof payloadParsers)[] = [];
	if (work?.copies !== false) maintenance.push("media-recover-account-input-copies");
	if (work?.outbox !== false) maintenance.push("media-deliver-outbox");
	if (work?.finalization !== false) maintenance.push("media-recover-finalizing-generations");
	if (work?.verification !== false) maintenance.push("media-recover-verifications");
	if (work?.payments !== false) maintenance.push("media-recover-payment-events");
	if (minute % 5 === 0 && work?.reconcile !== false)
		maintenance.push("media-reconcile-generations");
	if (minute === 5) maintenance.push("media-grant-billing-periods");
	if (minute === 15) maintenance.push("media-reconcile-subscriptions");

	const cleanup: (keyof typeof payloadParsers)[] = [];
	if (minute % 5 === 0 && work?.guest !== false) cleanup.push("media-expire-guest-media");
	let expiry: Pick<ScheduledWork, keyof typeof expiryChecks> | undefined;
	if (minute % 15 === 0 && (!work || work.drafts || work.uploads || work.analytics)) {
		cleanup.push("media-expire-uploads");
		if (work) expiry = { drafts: work.drafts, uploads: work.uploads, analytics: work.analytics };
	}
	// The Workflow also drains new work reported by the expiry steps.
	if (work?.cleanup !== false) cleanup.push("media-deliver-cleanup-outbox");
	const video = { recovery: work?.videoRecovery !== false, cleanup: work?.videoCleanup !== false };
	return { maintenance, cleanup, video, expiry };
}
