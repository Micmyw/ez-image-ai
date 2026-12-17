import { IMAGE_CATALOG_SWITCH_KEYS } from "@repo/config";
import type { GenerationJourneyRefs } from "@repo/config/generation-journey";
import { recordGrowthEvent } from "@repo/database/analytics";
import { getSnapshotReader } from "@repo/database/client";
import { readGuestUploadReview } from "@repo/database/media-guest-runtime";
import { SqlConnectionTimeout } from "@repo/database/transaction-errors";
import { mediaJobEventsAvailable } from "@repo/jobs/realtime/context";
import { logger } from "@repo/logs";
import { persistGenerationJourneyConfirmation } from "@repo/utils/lib/generation-journey-server";

import { resolveGuestPublicOrigin } from "./draft-security";
import { guestUploadIdentity, readGuestBrowserSubject } from "./guest-browser";
import { hashGuestAbuseBinding } from "./guest-capability";
import { listenForReview, pauseReview } from "./input-review-listener";

export function guestUploadBinding(
	input: { requestId: string; capabilityVersion: string; sha256: string },
	headers: Headers,
) {
	if (process.env.GUEST_MEDIA_ENABLED !== "true") throw new Error("GUEST_CAPABILITY_DISABLED");
	const publicOrigin = resolveGuestPublicOrigin(headers.get("origin"), {
		saasOrigin: process.env.NEXT_PUBLIC_SAAS_URL,
	});
	const subject = readGuestBrowserSubject(headers);
	if (!subject) throw new Error("GUEST_UPLOAD_UNAVAILABLE");
	const { sessionId, assetId, ownerId, completionTokenHash } = guestUploadIdentity(
		subject,
		input.requestId,
	);
	return {
		sessionId,
		assetId,
		ownerId,
		completionTokenHash,
		capabilityVersion: input.capabilityVersion,
		originHash: hashGuestAbuseBinding(
			process.env.GUEST_ABUSE_HMAC_SECRET?.trim() ?? "",
			process.env.GUEST_ABUSE_HMAC_VERSION?.trim() ?? "",
			"guest-origin",
			publicOrigin,
		),
		expectedSha256: input.sha256,
	};
}

// No open transaction while waiting. Only an accepted listener can wait longer,
// with a two-second fallback and at most six scheduled reads.
const reviewRecoveryMs = 2_000;
const maxReviewWaits = 5;

export async function waitForGuestReview(
	binding: ReturnType<typeof guestUploadBinding>,
	signal?: AbortSignal,
) {
	const reader = getSnapshotReader();
	const started = Date.now();
	let listener: Awaited<ReturnType<typeof listenForReview>>;
	try {
		for (let poll = 0; ; poll++) {
			signal?.throwIfAborted();
			const review = await readGuestUploadReview(binding, reader, IMAGE_CATALOG_SWITCH_KEYS);
			signal?.throwIfAborted();
			if (review.state !== "VERIFYING") return review;
			const checked = Date.now();
			if (poll === 0 && checked - started < 3_000 && mediaJobEventsAvailable()) {
				listener = await listenForReview(binding.assetId, signal);
				signal?.throwIfAborted();
			}
			const now = Date.now();
			const remaining =
				started + (listener?.socket ? reviewRecoveryMs * maxReviewWaits : 3_000) - now;
			const delay = (listener ? reviewRecoveryMs : review.retryAfterMs) - (now - checked);
			const done = poll >= maxReviewWaits || remaining <= 0 || (!listener && delay > remaining);
			if (!done) await pauseReview(Math.min(delay, remaining), listener?.signal ?? signal);
			if (listener?.signal.aborted) {
				// A commit can race even the last SQL snapshot. Consume the wake
				// exactly once before returning a stale PENDING to the browser.
				listener.socket?.close(1000);
				listener = undefined;
			} else if (done) {
				return {
					...review,
					retryAfterMs: Math.max(review.retryAfterMs, Math.min(1000, remaining)),
				};
			}
		}
	} finally {
		listener?.socket?.close(1000);
	}
}

export async function recordGuestUploadSealed(
	assetId: string,
	headers: Headers,
	refs?: GenerationJourneyRefs,
): Promise<void> {
	await persistGenerationJourneyConfirmation(
		{ headers, stage: "upload_sealed", entityKey: assetId, refs },
		{ save: recordGrowthEvent },
	);
}

export function guestUploadPendingAfterStartTimeout(error: unknown) {
	// Prisma also uses P2028 after writes. The exact start-timeout message
	// establishes that the transaction callback was skipped.
	if (
		!(error instanceof SqlConnectionTimeout) &&
		!(
			error instanceof Error &&
			"code" in error &&
			error.code === "P2028" &&
			error.message === "Transaction API error: Unable to start a transaction in the given time."
		)
	)
		return;
	logger.warn("media.guest_upload.transaction_start_timeout", { stage: "claim", code: error.code });
	return { status: "PENDING" as const, retryAfterMs: 500 };
}
