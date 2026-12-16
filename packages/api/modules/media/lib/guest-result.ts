import { ORPCError } from "@orpc/server";
import { getSnapshotReader } from "@repo/database/client";
import { getGuestJobSnapshot, type GuestJobReader } from "@repo/database/media-guest-job-status";
import { isImageResultAssetId, readImageResult } from "@repo/jobs/realtime/image-result";

import { currentMediaAssetVerificationBoundary } from "./asset-authorization";
import { guestJobResponse } from "./guest-job-response";
import { authorizeImageResult, resultDeadline, signImageResultReadUrl } from "./image-result";

export async function readGuestJob(
	input: { jobId: string; knownInput?: true },
	identity: GuestJobReader,
) {
	const { snapshot, earlyPreview } = await readGuestResult(input, identity);
	return guestJobResponse(snapshot, { earlyPreview });
}

// A stored output needs only the authorized snapshot. Never probe the delivery
// hub for another owner, a completed job or a task without a signed review.
export async function readGuestResult(
	input: {
		jobId: string;
		knownInput?: true;
		assetId?: string;
		disposition?: "inline" | "attachment";
	},
	identity: GuestJobReader,
) {
	const reader = getSnapshotReader();
	const now = new Date();
	const snapshot = await getGuestJobSnapshot(
		{ ...input, ...identity, now, verification: currentMediaAssetVerificationBoundary(now) },
		reader,
	);
	if (!snapshot) throw new ORPCError("NOT_FOUND");
	if (
		!snapshot.directReview ||
		snapshot.resultExpiresAt.getTime() <= Date.now() ||
		(input.assetId && !isImageResultAssetId(input.assetId))
	)
		return { snapshot };
	const receipt = await readImageResult(input.jobId, "approved").catch(() => null);
	if (
		!receipt?.context.guest ||
		receipt.context.jobId !== input.jobId ||
		(input.assetId && receipt.assetId !== input.assetId)
	)
		return { snapshot };
	const requester = "ownerId" in identity ? identity.ownerId : identity.registeredUserId;
	const access = await authorizeImageResult(receipt, requester, reader);
	if (!access) return { snapshot };
	return {
		snapshot,
		earlyPreview: signImageResultReadUrl(
			receipt,
			input.disposition,
			requester,
			Math.min(resultDeadline(access), snapshot.resultExpiresAt.getTime()),
		),
	};
}
