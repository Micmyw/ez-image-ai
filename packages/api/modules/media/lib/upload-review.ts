import { getRequestSqlDatabase } from "@repo/database/client";
import {
	type completeMediaUploadSessionTransaction,
	failMediaUploadSessionFinalizationTransaction,
} from "@repo/database/media-assets";
import { dispatchJob } from "@repo/jobs/orchestration/client";
import { logger } from "@repo/logs";

export async function dispatchSealedReview(
	asset: Awaited<ReturnType<typeof completeMediaUploadSessionTransaction>>,
) {
	if (!("reviewEventId" in asset) || !asset.reviewEventId) return;
	try {
		await dispatchJob(
			"media-deliver-events",
			{ eventIds: [asset.reviewEventId] },
			{
				idempotencyKey: `upload-review:${asset.reviewEventId}`,
				timeoutMs: 3000,
			},
		);
	} catch {
		logger.warn("Upload review deferred to durable recovery", { assetId: asset.id });
	}
}

export async function terminalizeDeterministicFinalizationFailure(input: {
	sessionId: string;
	ownerId: string;
	finalizationToken: string;
}): Promise<void> {
	try {
		await failMediaUploadSessionFinalizationTransaction(
			{ ...input, reason: "UPLOAD_FINALIZATION_VALIDATION_FAILED" },
			getRequestSqlDatabase(),
		);
	} catch (error) {
		if (!isFinalizationOwnershipLost(error)) throw error;
	}
}

function isFinalizationOwnershipLost(error: unknown): boolean {
	return Boolean(
		error instanceof Error && /not owned|lease expired|changed concurrently/i.test(error.message),
	);
}
