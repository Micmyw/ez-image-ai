import type { Prisma, PrismaClient } from "@repo/database/generated-client";
import {
	FINALIZATION_RECOVERY_MAX_ATTEMPTS,
	FINALIZATION_RECOVERY_EXHAUSTED_CODE,
	listFinalizationRecoveries,
	lockFinalizationRecovery,
} from "@repo/database/media-finalization-recovery";

import type { FinalizingGenerationRecoveryDependencies } from "./recover-finalizing-generations";

export const FINALIZATION_RECOVERY_EXHAUSTED_ACTION =
	"MEDIA_GENERATION_FINALIZATION_RECOVERY_EXHAUSTED";

type FinalizingGenerationRecoveryStore = Pick<
	FinalizingGenerationRecoveryDependencies,
	"listCandidates" | "recoverCandidate"
>;

type RecoveryRoute = "FINALIZE" | "SETTLE";

export function createDatabaseFinalizingGenerationRecoveryStore(
	database: PrismaClient,
): FinalizingGenerationRecoveryStore {
	return {
		listCandidates: (input) => listFinalizationRecoveries(database, input),
		async recoverCandidate(candidate, input) {
			return database.$transaction(
				async (tx) => {
					const job = await lockFinalizationRecovery(tx, candidate.jobId, input);
					if (!job) return "SKIPPED";
					if (job === "EXHAUSTED") return job;
					const { route } = job;
					if (job.finalizationRetryCount >= FINALIZATION_RECOVERY_MAX_ATTEMPTS) {
						await recordRecoveryExhaustion(tx, {
							jobId: job.id,
							jobStatus: job.status,
							retryCount: job.finalizationRetryCount,
							route,
						});
						return "EXHAUSTED";
					}

					const recoveryAttempt = job.finalizationRetryCount + 1;
					const nextFinalizeAt = new Date(
						input.now.getTime() + Math.min(60, 2 ** recoveryAttempt) * 60_000,
					);
					const eventType =
						route === "FINALIZE" ? "GENERATION_FINALIZE_RETRY" : "GENERATION_SETTLE";
					await tx.generationJob.update({
						where: { id: job.id },
						data: {
							finalizationRetryCount: recoveryAttempt,
							finalizationErrorCode:
								route === "FINALIZE"
									? "FINALIZATION_RECOVERY_QUEUED"
									: "SETTLEMENT_RECOVERY_QUEUED",
							nextFinalizeAt,
						},
					});
					await tx.outboxEvent.create({
						data: {
							eventType,
							aggregateType: "GENERATION_JOB",
							aggregateId: job.id,
							dedupeKey: `generation-recovery:${job.id}:${route.toLowerCase()}:${recoveryAttempt}`,
							payload: {
								jobId: job.id,
								version: job.version,
								recoveryRoute: route,
								recoveryAttempt,
							},
							availableAt: input.now,
						},
					});
					return "RECOVERED";
				},
				{ isolationLevel: "ReadCommitted", maxWait: 5_000, timeout: 20_000 },
			);
		},
	};
}

async function recordRecoveryExhaustion(
	tx: Prisma.TransactionClient,
	input: {
		jobId: string;
		jobStatus: string;
		retryCount: number;
		route: RecoveryRoute;
	},
): Promise<void> {
	const existingAudit = await tx.auditLog.findFirst({
		where: {
			action: FINALIZATION_RECOVERY_EXHAUSTED_ACTION,
			targetType: "GENERATION_JOB",
			targetId: input.jobId,
		},
		select: { id: true },
	});
	if (!existingAudit) {
		await tx.auditLog.create({
			data: {
				action: FINALIZATION_RECOVERY_EXHAUSTED_ACTION,
				targetType: "GENERATION_JOB",
				targetId: input.jobId,
				after: {
					finalizationRetryCount: input.retryCount,
					finalizationErrorCode: FINALIZATION_RECOVERY_EXHAUSTED_CODE,
				},
				metadata: {
					automatic: true,
					jobStatus: input.jobStatus,
					recoveryRoute: input.route,
				},
			},
		});
	}
	await tx.generationJob.update({
		where: { id: input.jobId },
		data: {
			finalizationErrorCode: FINALIZATION_RECOVERY_EXHAUSTED_CODE,
			nextFinalizeAt: null,
		},
	});
}
