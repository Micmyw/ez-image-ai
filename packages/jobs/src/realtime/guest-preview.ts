import { createHash } from "node:crypto";

import { isApprovedImageResult, type ImageResultReceipt } from "@repo/config/image-result";

import { getMediaJobEventsBinding, mediaJobEventsStub } from "./context";

// The browser never sees the receipt, the RPC handle or this content identity.
export function guestPreviewKey(receipt: ImageResultReceipt) {
	const { context, assetId, completion, mimeType, submission, policyVersion } = receipt;
	return createHash("sha256")
		.update(
			JSON.stringify([
				context.jobId,
				context.attemptId,
				context.ownerId,
				assetId,
				completion.providerTaskId,
				completion.outputUrl,
				mimeType,
				submission.moderationTaskId,
				submission.idempotency.key,
				submission.ruleVersion,
				policyVersion,
			]),
		)
		.digest("hex");
}

/** Hold a callback capability only for the duration of the current transformation.
 * Its pixels cross the binding only when an actual private GET overlaps it. */
export async function offerGuestPreview(
	receipt: ImageResultReceipt,
	rendering: Promise<{ body?: Buffer }>,
) {
	const binding = getMediaJobEventsBinding();
	if (!binding || !receipt.context.guest || !isApprovedImageResult(receipt)) return;
	await mediaJobEventsStub(binding, receipt.context.jobId).offerGuestPreview(
		guestPreviewKey(receipt),
		async (read) => {
			const { body } = await rendering;
			return read && body ? Uint8Array.from(body) : null;
		},
	);
}
