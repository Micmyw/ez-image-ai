import type { CreateGenerationJobResult } from "@repo/database/media-editor";
import { dispatchJob } from "@repo/jobs/orchestration/client";
import { logger } from "@repo/logs";
import { deferOrWait, type RequestDefer } from "@repo/utils/request-lifecycle";

import type { FlowTiming } from "./flow-timing";

export interface CommittedDispatch extends Pick<
	CreateGenerationJobResult,
	"replayed" | "continuationEventIds" | "notBefore"
> {
	job: { id: string; status: string; version: number };
}

/** Start only after durable admission. The optional hook owns short wake work, not generation. */
export async function startCreatedGenerationDispatch(
	result: CommittedDispatch,
	timing: FlowTiming,
	defer?: RequestDefer,
	dispatch: typeof dispatchCreatedGeneration = dispatchCreatedGeneration,
): Promise<void> {
	// Observed transaction return, not a database clock. Replays have no new commit.
	const observedAt = performance.now();
	const boundary = result.replayed ? "admission.replay_to_wake" : "admission.commit_to_wake";
	const task = timing.measure(defer ? "background.dispatch" : "admission.dispatch", async () => {
		timing.mark(`${boundary}.start`, performance.now() - observedAt);
		try {
			await dispatch(result);
		} finally {
			timing.mark(`${boundary}.complete`, performance.now() - observedAt);
		}
	});
	const background = task.catch(() => {
		logger.warn("Generation wake deferred to durable recovery", { jobId: result.job.id });
	});
	return defer ? deferOrWait(background, defer) : background;
}

export async function dispatchCreatedGeneration(result: CommittedDispatch): Promise<void> {
	// Only a job still awaiting admission to the provider can have a send to wake.
	if (result.job.status !== "RESERVED" && result.job.status !== "DISPATCH_QUEUED") return;
	const eventIds = result.continuationEventIds;
	if (!eventIds.length) return;
	await dispatchJob(
		"media-deliver-events",
		{ eventIds },
		{
			idempotencyKey: `generation-start:${result.job.id}:${result.job.version}`,
			...(result.notBefore !== undefined && { notBefore: result.notBefore }),
			timeoutMs: 3000,
		},
	);
}
