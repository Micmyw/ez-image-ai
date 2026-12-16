import {
	getFinalizationContinuation,
	getAttemptGenerationContinuation,
	readStreamingImageFinalization,
	type ImagePhaseContext,
} from "@repo/database";
import type { PrismaClient } from "@repo/database/generated-client";

import { GenerationTransferRequiresHeavyError } from "../contracts";
import type { TaskContinuation } from "../orchestration/contracts";
import { createFinalizationDependencies } from "../runtime";
import { finalizeMedia } from "./finalize-media";

/** Continue the authenticated completed attempt in its existing request/Workflow. */
export async function deliverCompletedProviderOriginal(
	attemptId: string,
	database: PrismaClient,
	phaseContext: ImagePhaseContext,
	environment = process.env,
): Promise<TaskContinuation | null> {
	if (environment.MEDIA_PROVIDER_ORIGINAL_DELIVERY_ENABLED !== "true" || !phaseContext.workflowId)
		return null;
	const projection = await readStreamingImageFinalization({ attemptId }, database);
	if (!projection) return null;
	let result;
	try {
		result = await finalizeMedia(
			{ jobId: projection.jobId, version: 0 },
			createFinalizationDependencies(environment, {
				database,
				directOriginal: projection,
				phaseContext: { workflowId: phaseContext.workflowId },
			}),
		);
	} catch (error) {
		// Only this explicit no-write preflight decline permits the normal transfer path.
		// Unknown provider/persistence outcomes are never retried through another path.
		if (error instanceof GenerationTransferRequiresHeavyError) return null;
		throw error;
	}
	if (result.retryEvent)
		return { eventIds: [result.retryEvent.id], notBefore: result.retryEvent.availableAt };
	if (result.outcome === "WAITING_MODERATION") {
		const original = await getAttemptGenerationContinuation(attemptId, database);
		return {
			eventIds: [...new Set([...original.eventIds, ...(result.outputReviewEventIds ?? [])])],
		};
	}
	// The direct commit retires its completed intents. Only outstanding receipts
	// and the actual settlement are eligible for another executor.
	return getFinalizationContinuation(projection.jobId, database, {
		attemptId,
		reviewEventIds: result.completedOutputReviewEventIds,
		recoverRetry: result.outcome === "RETRY_SCHEDULED",
	});
}
