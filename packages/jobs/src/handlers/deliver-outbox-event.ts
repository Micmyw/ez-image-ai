import type { ProviderKey } from "@repo/ai";
import { STATIC_DISPATCH_ROUTE_MANIFEST } from "@repo/ai/media/catalog/dispatch-manifest";
import { isMediaAssetStorageReservationReference } from "@repo/config";

import type { OutboxLease } from "../contracts";
import { deliverMediaJobNotification } from "../realtime/publish";

interface OutboxDeliveryDependencies {
	deliverModerationAlert?(incidentId: string, state: "OPEN" | "RECOVERED"): Promise<void>;
	trigger(taskId: string, payload: Record<string, unknown>): Promise<void>;
	triggerAndWait?(taskId: string, payload: Record<string, unknown>): Promise<void>;
	resolveDispatchRoute(jobId: string): Promise<{
		taskId: string;
		provider: ProviderKey;
		providerModelId: string;
	} | null>;
}

export async function deliverOutboxEvent(
	event: OutboxLease,
	dependencies: OutboxDeliveryDependencies,
): Promise<void> {
	const payload = objectValue(event.payload);
	switch (event.eventType) {
		case "MEDIA_OUTPUT_ARCHIVE":
			return dependencies.trigger("media-archive-output", {
				assetId: imageSubject(event, payload.assetId),
			});
		case "MEDIA_JOB_UPDATED":
			if (payload.eventId !== event.id || payload.jobId !== event.aggregateId)
				throw new Error("MEDIA_JOB_NOTIFICATION_IDENTITY_MISMATCH");
			return deliverMediaJobNotification(payload);
		case "ACCOUNT_INPUT_COPY_REQUESTED":
			return dependencies.trigger("media-copy-account-input", {
				promotionId: requiredString(payload.promotionId, event.aggregateId),
			});
		case "ACCOUNT_INPUT_COPY_ORPHAN_CHECK":
			return triggerAndWait(dependencies, "media-cleanup-account-input-copy", {
				promotionId: requiredString(payload.promotionId, event.aggregateId),
			});
		case "MODERATION_INCIDENT_ALERT":
			if (
				!dependencies.deliverModerationAlert ||
				(payload.state !== "OPEN" && payload.state !== "RECOVERED")
			)
				throw new Error("MODERATION_ALERT_DELIVERY_UNAVAILABLE");
			return dependencies.deliverModerationAlert(requiredString(payload.incidentId), payload.state);
		case "PAYMENT_EVENT_RECEIVED":
			return dependencies.trigger("media-process-payment-event", {
				paymentEventId: requiredString(payload.paymentEventId),
			});
		case "SUBSCRIPTION_REFUND_TERMINATION":
			return triggerAndWait(dependencies, "media-terminate-refunded-subscription", {
				subscriptionId: requiredString(payload.subscriptionId, event.aggregateId),
			});
		case "SUBSCRIPTION_CANCELLATION_REQUESTED":
			return triggerAndWait(dependencies, "media-confirm-subscription-cancellation", {
				subscriptionId: requiredString(payload.subscriptionId, event.aggregateId),
			});
		case "SUBSCRIPTION_CHECKOUT_RECOVERY":
			return triggerAndWait(dependencies, "media-recover-subscription-checkout", {
				checkoutIntentId: requiredString(payload.checkoutIntentId, event.aggregateId),
				sequence: integerValue(payload.sequence, 0),
			});
		case "CREDIT_PACK_FULFILLED":
		case "CREDIT_PACK_ADJUSTED":
			// These are durable domain records for audit and future notifications. The
			// payment event that created them has already completed all credit mutations.
			return;

		case "GENERATION_DISPATCH": {
			const jobId = imageSubject(event, payload.jobId);
			// Only a server-projected, single registered route can select the executor.
			// The locked claim checks the full graph, price and switches before submission.
			const hint = event.dispatchHint;
			const route =
				(hint &&
					STATIC_DISPATCH_ROUTE_MANIFEST.find(
						(r) =>
							r.mediaKind === "image" && r.provider === hint[0] && r.providerModelId === hint[1],
					)) ??
				(await dependencies.resolveDispatchRoute(jobId));
			if (!route) return;
			return dependencies.trigger(route.taskId, {
				jobId,
				version: integerValue(payload.version, 0),
				provider: route.provider,
				providerModelId: route.providerModelId,
			});
		}
		case "PROVIDER_EVENT_RECEIVED":
			return triggerAndWait(dependencies, "media-process-provider-webhook", {
				providerWebhookEventId: requiredString(payload.providerWebhookEventId),
			});
		case "GENERATION_FINALIZE":
		case "GENERATION_FINALIZE_RETRY":
			return dependencies.trigger("media-finalize-generation", {
				jobId: imageSubject(event, payload.jobId),
				version: integerValue(payload.version, 0),
			});
		case "GENERATION_SETTLE":
			return dependencies.trigger("media-settle-generation", {
				jobId: imageSubject(event, payload.jobId),
				version: integerValue(payload.version, 0),
			});
		case "GENERATION_CANCEL_REQUESTED":
			return triggerAndWait(dependencies, "media-cancel-generation", {
				jobId: event.aggregateId,
				version: integerValue(payload.version, 0),
			});
		case "MEDIA_ASSET_VERIFY": {
			const assetId = imageSubject(event, payload.assetId);
			if (!validVerificationPayload(payload)) throw new Error("INVALID_VERIFICATION_PAYLOAD");
			return dependencies.trigger("media-verify-upload", {
				assetId,
				...(payload.queryOnly === true ? { queryOnly: true } : {}),
				...(payload.requiresGeneratedImageProcessing === true
					? { requiresGeneratedImageProcessing: true }
					: {}),
			});
		}
		case "MEDIA_OBJECT_DELETE":
			return triggerCleanup(dependencies, "media-delete-object", {
				assetId: requiredString(payload.assetId, event.aggregateId),
				objectKey: requiredString(payload.objectKey),
				...cleanupObjectKeysPayload(payload),
				...cleanupReservationPayload(payload),
				...generatedOutputReservationPayload(payload, event.aggregateId),
			});
		case "MEDIA_MULTIPART_ABORT":
			return triggerCleanup(dependencies, "media-abort-multipart", {
				assetId: requiredString(payload.assetId, event.aggregateId),
				objectKey: requiredString(payload.objectKey),
				multipartUploadId: requiredString(payload.multipartUploadId),
				...cleanupObjectKeysPayload(payload),
				...cleanupReservationPayload(payload),
			});
		case "MEDIA_UPLOAD_CLEANUP":
			return triggerUploadCleanup(event, payload, dependencies);
		default:
			throw new Error(`Unsupported outbox event type: ${event.eventType}`);
	}
}

const verificationFields = new Set([
	"assetId",
	"queryOnly",
	"requiresGeneratedImageProcessing",
	"verificationGeneration",
	"originalDueAt",
	"ownerType",
	"ownerId",
]);

export function validVerificationPayload(payload: Record<string, unknown>) {
	return (
		Object.keys(payload).every((key) => verificationFields.has(key)) &&
		(payload.queryOnly === undefined || typeof payload.queryOnly === "boolean") &&
		(payload.requiresGeneratedImageProcessing === undefined ||
			typeof payload.requiresGeneratedImageProcessing === "boolean")
	);
}

function imageSubject(event: OutboxLease, id: unknown) {
	if (!event.aggregateId || id !== event.aggregateId)
		throw new Error("OUTBOX_IMAGE_SUBJECT_MISMATCH");
	return event.aggregateId;
}

function triggerUploadCleanup(
	event: OutboxLease,
	payload: Record<string, unknown>,
	dependencies: OutboxDeliveryDependencies,
): Promise<void> {
	const cleanupPayload = {
		assetId: requiredString(payload.assetId, event.aggregateId),
		objectKey: requiredString(payload.objectKey),
		...cleanupObjectKeysPayload(payload),
		...cleanupReservationPayload(payload),
		...generatedOutputReservationPayload(payload, event.aggregateId),
	};
	const multipartUploadId =
		typeof payload.multipartUploadId === "string" ? payload.multipartUploadId : undefined;
	if (payload.promotionAbortOnly === true) {
		return triggerCleanup(dependencies, "media-abort-promotion-multipart", {
			assetId: requiredString(payload.assetId, event.aggregateId),
			objectKey: requiredString(payload.objectKey),
			multipartUploadId: requiredString(multipartUploadId),
			promotionAbortOnly: true,
		});
	}
	const promotionObjectKey =
		typeof payload.promotionObjectKey === "string" ? payload.promotionObjectKey : undefined;
	if (promotionObjectKey) {
		return triggerCleanup(dependencies, "media-cleanup-upload-promotion", {
			...cleanupPayload,
			promotionObjectKey,
			...(typeof payload.promotionMultipartUploadId === "string"
				? { promotionMultipartUploadId: payload.promotionMultipartUploadId }
				: {}),
			...(multipartUploadId ? { multipartUploadId } : {}),
		});
	}
	return multipartUploadId
		? triggerCleanup(dependencies, "media-abort-multipart", {
				...cleanupPayload,
				multipartUploadId,
			})
		: triggerCleanup(dependencies, "media-delete-object", cleanupPayload);
}

function cleanupObjectKeysPayload(payload: Record<string, unknown>): {
	cleanupObjectKeys?: string[];
} {
	const cleanupObjectKeys = Array.isArray(payload.cleanupObjectKeys)
		? payload.cleanupObjectKeys.filter(
				(value): value is string => typeof value === "string" && value.length > 0,
			)
		: [];
	return cleanupObjectKeys.length ? { cleanupObjectKeys } : {};
}

function triggerCleanup(
	dependencies: OutboxDeliveryDependencies,
	taskId: string,
	payload: Record<string, unknown>,
): Promise<void> {
	return triggerAndWait(dependencies, taskId, payload);
}

function triggerAndWait(
	dependencies: OutboxDeliveryDependencies,
	taskId: string,
	payload: Record<string, unknown>,
): Promise<void> {
	if (!dependencies.triggerAndWait) throw new Error("Task waiter is unavailable");
	return dependencies.triggerAndWait(taskId, payload);
}

function objectValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function integerValue(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isSafeInteger(value) ? value : fallback;
}

function requiredString(value: unknown, fallback?: string): string {
	const resolved = typeof value === "string" && value ? value : fallback;
	if (!resolved) throw new Error("Outbox payload omitted internal ID");
	return resolved;
}

function cleanupReservationPayload(payload: Record<string, unknown>): {
	uploadSessionId?: string;
	reservationStatus?: "EXPIRED" | "RELEASED";
} {
	const uploadSessionId =
		typeof payload.uploadSessionId === "string" ? payload.uploadSessionId : undefined;
	const reservationStatus =
		payload.reservationStatus === "EXPIRED" || payload.reservationStatus === "RELEASED"
			? payload.reservationStatus
			: undefined;
	return {
		...(uploadSessionId && reservationStatus ? { uploadSessionId, reservationStatus } : {}),
	};
}

function generatedOutputReservationPayload(
	payload: Record<string, unknown>,
	assetIdFallback: string,
): { storageReservationReferenceKey?: string } {
	if (payload.storageReservationReferenceKey === undefined) return {};
	const assetId = requiredString(payload.assetId, assetIdFallback);
	if (!isMediaAssetStorageReservationReference(payload.storageReservationReferenceKey, assetId)) {
		throw new Error("Generated output storage reservation reference is invalid");
	}
	return { storageReservationReferenceKey: payload.storageReservationReferenceKey };
}
