import { DEFAULT_FINALIZATION_STALE_AFTER_SECONDS } from "@repo/database/media-finalization-recovery";

export { DEFAULT_FINALIZATION_STALE_AFTER_SECONDS };

export interface FinalizingGenerationRecoveryCandidate {
	jobId: string;
}

export type FinalizingGenerationRecoveryOutcome = "RECOVERED" | "SKIPPED" | "EXHAUSTED";

export interface FinalizingGenerationRecoveryDependencies {
	listCandidates(input: {
		limit: number;
		now: Date;
		staleBefore: Date;
	}): Promise<FinalizingGenerationRecoveryCandidate[]>;
	recoverCandidate(
		candidate: FinalizingGenerationRecoveryCandidate,
		input: { now: Date; staleBefore: Date },
	): Promise<FinalizingGenerationRecoveryOutcome>;
	now?: () => Date;
}

export interface FinalizingGenerationRecoveryResult {
	scanned: number;
	recovered: number;
	skipped: number;
	exhausted: number;
	failed: number;
}

export async function recoverFinalizingGenerations(
	input: { limit: number; staleAfterSeconds?: number },
	dependencies: FinalizingGenerationRecoveryDependencies,
): Promise<FinalizingGenerationRecoveryResult> {
	const limit = boundedInteger(input.limit, 1, 100, 1);
	const staleAfterSeconds = boundedInteger(
		input.staleAfterSeconds ?? DEFAULT_FINALIZATION_STALE_AFTER_SECONDS,
		60,
		86_400,
		DEFAULT_FINALIZATION_STALE_AFTER_SECONDS,
	);
	const now = dependencies.now?.() ?? new Date();
	const staleBefore = new Date(now.getTime() - staleAfterSeconds * 1_000);
	const candidates = (await dependencies.listCandidates({ limit, now, staleBefore })).slice(
		0,
		limit,
	);
	const summary: FinalizingGenerationRecoveryResult = {
		scanned: candidates.length,
		recovered: 0,
		skipped: 0,
		exhausted: 0,
		failed: 0,
	};
	// Each Worker owns one connection. Waiting for a locked job must not
	// consume the transaction start timeout for the rest of the batch.
	for (const candidate of candidates) {
		try {
			const result = await dependencies.recoverCandidate(candidate, { now, staleBefore });
			if (result === "RECOVERED") summary.recovered += 1;
			else if (result === "EXHAUSTED") summary.exhausted += 1;
			else summary.skipped += 1;
		} catch {
			summary.failed += 1;
		}
	}
	return summary;
}

function boundedInteger(value: number, minimum: number, maximum: number, fallback: number): number {
	if (!Number.isFinite(value)) return fallback;
	return Math.min(Math.max(Math.trunc(value), minimum), maximum);
}
