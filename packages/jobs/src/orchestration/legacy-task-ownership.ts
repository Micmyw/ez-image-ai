import {
	readGenerationEngine,
	readVerificationObservation,
	readVerificationEngine,
	type MediaVerificationAdmission,
} from "@repo/database";
import type { PrismaClient } from "@repo/database/generated-client";

export interface UnmanagedLegacyTask {
	outcome: "NOT_MANAGED";
	executionEngine: string;
	done: true;
	waitSeconds: 0;
	outboxCommitted: false;
}

/** Read ownership before constructing providers or entering any legacy executor. */
export async function unmanagedLegacyTask(
	database: PrismaClient,
	payload: Record<string, unknown>,
	observeVerification?: (admission: MediaVerificationAdmission) => void,
): Promise<UnmanagedLegacyTask | null> {
	const engines: Array<string | undefined> = [];
	if (typeof payload.jobId === "string") {
		engines.push(await readGenerationEngine({ jobId: payload.jobId }, database));
	}
	if (typeof payload.assetId === "string") {
		if (observeVerification) {
			const asset = await readVerificationObservation(payload.assetId, database);
			engines.push(asset?.verificationEngine);
			observeVerification({ asset });
		} else {
			engines.push(await readVerificationEngine(payload.assetId, database));
		}
	}
	if (typeof payload.attemptId === "string") {
		engines.push(await readGenerationEngine({ attemptId: payload.attemptId }, database));
	}
	if (typeof payload.providerWebhookEventId === "string") {
		const event = await database.providerWebhookEvent.findUnique({
			where: { id: payload.providerWebhookEventId },
			select: { provider: true, providerTaskId: true, providerEventId: true },
		});
		if (
			event?.provider === "kie-video-v1" ||
			event?.provider === "sightengine-video-v1" ||
			event?.provider === "seeapi-video-v1" ||
			event?.providerEventId?.startsWith("video-v1:")
		) {
			engines.push("video-workflow-v1");
		}
		if (event?.providerTaskId) {
			const attempt = await database.generationAttempt.findFirst({
				where: { provider: event.provider, providerTaskId: event.providerTaskId },
				select: { job: { select: { executionEngine: true } } },
			});
			engines.push(attempt?.job.executionEngine);
		}
	}
	const executionEngine = engines.find((engine) => engine !== undefined && engine !== "legacy");
	return executionEngine === undefined
		? null
		: {
				outcome: "NOT_MANAGED",
				executionEngine,
				done: true,
				waitSeconds: 0,
				outboxCommitted: false,
			};
}
