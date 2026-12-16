import { IMAGE_CATALOG_SWITCH_KEYS } from "@repo/config";
import type { GenerationJourneyRefs } from "@repo/config/generation-journey";
import { recordGrowthEvent } from "@repo/database/analytics";
import { getSnapshotReader } from "@repo/database/client";
import { readGuestUploadReview } from "@repo/database/media-guest-runtime";
import { SqlConnectionTimeout } from "@repo/database/transaction-errors";
import { guestReviewSignal, mediaJobEventsAvailable } from "@repo/jobs/realtime/context";
import { logger } from "@repo/logs";
import { persistGenerationJourneyConfirmation } from "@repo/utils/lib/generation-journey-server";

import { resolveGuestPublicOrigin } from "./draft-security";
import { guestUploadIdentity, readGuestBrowserSubject } from "./guest-browser";
import { hashGuestAbuseBinding } from "./guest-capability";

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

function pause(ms: number, signal?: AbortSignal) {
	if (signal?.aborted || ms <= 0) return;
	return new Promise<void>((resolve) => {
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

// Only a pending, owner-bound SQL read opens a private listener. A close, a
// lost connection and an early commit all mean exactly one thing: re-read.
async function listenForReview(assetId: string, signal?: AbortSignal) {
	const response = await guestReviewSignal(assetId, "GET", signal);
	if (response?.status === 204) return { signal: AbortSignal.abort() };
	const socket = (response as { webSocket?: WebSocket & { accept(): void } } | null)?.webSocket;
	if (response?.status !== 101 || !socket) return;
	const wake = new AbortController();
	const notify = () => wake.abort();
	socket.addEventListener("close", notify, { once: true });
	socket.addEventListener("error", notify, { once: true });
	try {
		socket.accept();
		return {
			signal: signal ? AbortSignal.any([signal, wake.signal]) : wake.signal,
			socket,
		};
	} catch {
		// A failed upgrade must not change the outcome of the upload.
		return;
	}
}

// No open transaction while waiting. Only an accepted listener can wait longer,
// with a two-second fallback and the same six-read limit per request.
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
			if (poll === maxReviewWaits || remaining <= 0 || (!listener && delay > remaining)) {
				return {
					...review,
					retryAfterMs: Math.max(review.retryAfterMs, Math.min(1000, remaining)),
				};
			}
			await pause(Math.min(delay, remaining), listener?.signal ?? signal);
			if (listener?.signal.aborted) {
				listener.socket?.close(1000);
				listener = undefined;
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
