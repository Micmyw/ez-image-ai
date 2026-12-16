import { createHash } from "node:crypto";

import {
	imageResultReceiptSchema,
	isGuestImageResultTechnicalFailure,
	isInvalidImageResultMedia,
	isTerminalImageResult,
	type ImageResultReceipt,
} from "@repo/config/image-result";

import { signRequest } from "../orchestration/auth";
import { getMediaJobEventsBinding, mediaJobEventsStub } from "./context";
import { MEDIA_JOB_EVENTS_PATH } from "./contracts";

const imageResultIdLength = 32;
const imageResultIdPattern = new RegExp(`^asset_[a-zA-Z0-9_-]{${imageResultIdLength}}$`);

export function isImageResultAssetId(id: string) {
	return imageResultIdPattern.test(id);
}

export function imageResultAssetId(jobId: string, attemptId: string) {
	return `asset_${createHash("sha256").update(`${jobId}:${attemptId}:0`).digest("base64url").slice(0, imageResultIdLength)}`;
}

type ResultRead = "approved" | "recovery";

export type ImageResultAction =
	| { read: ResultRead }
	| { receipt: ImageResultReceipt }
	| { query: { taskId: string; due: number } };

export type ImageResultReply = {
	status: number;
	receipt?: ImageResultReceipt;
	preview?: Uint8Array<ArrayBuffer>;
	firstPreview?: true;
};

async function imageResultRequest(
	jobId: string,
	action: ImageResultAction,
	renderAssetId?: string,
): Promise<ImageResultReply> {
	const binding = getMediaJobEventsBinding();
	if (binding) return mediaJobEventsStub(binding, jobId).imageResult(jobId, action, renderAssetId);

	// Only the private Node service crosses an HTTP boundary. It never transports pixels.
	const secret = process.env.WORKFLOWS_DISPATCH_SECRET;
	if (!secret || !process.env.WORKFLOWS_DISPATCH_URL)
		throw new Error("IMAGE_RESULT_TRANSPORT_UNAVAILABLE");
	const body = JSON.stringify({ type: "image-result", jobId, ...action });
	const response = await fetch(new URL(MEDIA_JOB_EVENTS_PATH, process.env.WORKFLOWS_DISPATCH_URL), {
		method: "POST",
		body,
		headers: await signRequest(secret, "POST", MEDIA_JOB_EVENTS_PATH, body),
		redirect: "manual",
		signal: AbortSignal.timeout(5_000),
	});
	const { status } = response;
	if (status === 200 || status === 201)
		return { status, receipt: imageResultReceiptSchema.parse(await response.json()) };
	await response.body?.cancel();
	return { status };
}

async function readResult(jobId: string, read: ResultRead, renderAssetId?: string) {
	const result = await imageResultRequest(jobId, { read }, renderAssetId);
	if (result.status === 404) return null;
	if (result.status !== 200 || !result.receipt) throw new Error("IMAGE_RESULT_UNAVAILABLE");
	const { context } = result.receipt;
	if (context.jobId !== jobId || context.expiresAt <= Date.now()) return null;
	return { receipt: result.receipt, preview: result.preview, firstPreview: result.firstPreview };
}

export async function readImageResult(jobId: string, read: ResultRead) {
	return (await readResult(jobId, read))?.receipt ?? null;
}

/** Only an actual GET can claim the first preview or an in-flight watermarked copy. */
export function readImageDelivery(jobId: string, renderAssetId?: string) {
	return readResult(jobId, "approved", renderAssetId);
}

/** Only a grant for this exact pending task and due time permits the next GET. */
export async function claimImageResultQuery(receipt: ImageResultReceipt) {
	const result = await imageResultRequest(receipt.context.jobId, {
		query: { taskId: receipt.submission.moderationTaskId, due: receipt.nextQueryAt },
	});
	if (result.status === 204) return null;
	if (result.status !== 200 || !result.receipt) throw new Error("IMAGE_RESULT_QUERY_UNAVAILABLE");
	return mergeImageResult(receipt, result.receipt);
}

export async function writeImageResult(receipt: ImageResultReceipt) {
	const result = await imageResultRequest(receipt.context.jobId, { receipt });
	if ((result.status !== 201 && result.status !== 200) || !result.receipt)
		throw new Error("IMAGE_RESULT_UNCONFIRMED");
	return { receipt: result.receipt, created: result.status === 201 };
}

/** An accepted/terminal task cannot be replaced by a retry or a different candidate. */
export function mergeImageResult(
	previous: ImageResultReceipt | undefined,
	next: ImageResultReceipt,
) {
	if (!previous) return next;
	const convertedRetry =
		isInvalidImageResultMedia(previous) &&
		next.reviewInput === "thumbnail" &&
		next.priorReview?.moderationTaskId === previous.submission.moderationTaskId &&
		next.priorReview.idempotencyKey === previous.submission.idempotency.key;
	const technicalRetry =
		!previous.priorReview &&
		isGuestImageResultTechnicalFailure(previous) &&
		next.reviewInput === previous.reviewInput &&
		next.preparedIdentity?.checksum === previous.preparedIdentity?.checksum &&
		next.preparedIdentity?.bytes === previous.preparedIdentity?.bytes &&
		next.priorReview?.moderationTaskId === previous.submission.moderationTaskId &&
		next.priorReview.idempotencyKey === previous.submission.idempotency.key &&
		next.submission.moderationTaskId !== previous.submission.moderationTaskId &&
		next.submission.idempotency.key !== previous.submission.idempotency.key &&
		next.submission.ruleVersion === previous.submission.ruleVersion;
	const obsoleteTechnicalRetry =
		previous.reviewInput === "thumbnail" &&
		next.reviewInput === "thumbnail" &&
		previous.priorReview?.moderationTaskId === next.submission.moderationTaskId &&
		previous.priorReview.idempotencyKey === next.submission.idempotency.key;
	const obsoleteDirectRetry =
		previous.reviewInput === "thumbnail" && next.reviewInput === "provider-url";
	if (
		previous.context.jobId !== next.context.jobId ||
		previous.context.ownerId !== next.context.ownerId ||
		previous.context.attemptId !== next.context.attemptId ||
		previous.assetId !== next.assetId ||
		previous.completion.outputUrl !== next.completion.outputUrl ||
		previous.completion.providerTaskId !== next.completion.providerTaskId ||
		previous.context.guest !== next.context.guest ||
		previous.mimeType !== next.mimeType ||
		previous.context.providerModelId !== next.context.providerModelId ||
		previous.policyVersion !== next.policyVersion ||
		(!convertedRetry &&
			!technicalRetry &&
			!obsoleteTechnicalRetry &&
			!obsoleteDirectRetry &&
			(previous.submission.moderationTaskId !== next.submission.moderationTaskId ||
				previous.submission.idempotency.key !== next.submission.idempotency.key))
	)
		throw new Error("IMAGE_RESULT_CONFLICT");
	if (obsoleteDirectRetry || obsoleteTechnicalRetry) return previous;
	if (!convertedRetry && !technicalRetry) {
		if (isTerminalImageResult(previous)) return previous;
		// A retried POST or delayed pending response cannot reset an observed
		// Retry-After, erase a query verdict, or postpone recovery indefinitely.
		if (
			!isTerminalImageResult(next) &&
			(!next.decision || next.nextQueryAt <= previous.nextQueryAt)
		)
			return previous;
	}
	return { ...next, context: previous.context, completion: previous.completion };
}

/** The initial preview and its wake share one opaque revision. Never expose a review task ID. */
export function imageResultEventId(assetId: string, moderationTaskId: string) {
	return `mju_${createHash("sha256").update(`image-result:${assetId}:${moderationTaskId}`).digest("hex")}`;
}

export function imageResultNotification(receipt: ImageResultReceipt) {
	return {
		jobId: receipt.context.jobId,
		eventId: imageResultEventId(receipt.assetId, receipt.submission.moderationTaskId),
	};
}
