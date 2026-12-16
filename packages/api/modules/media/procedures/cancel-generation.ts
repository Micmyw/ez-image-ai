import { ORPCError } from "@orpc/server";
import { providerSupportsCancellation } from "@repo/ai/media/providers/cancellation";
import { db } from "@repo/database/client";

import { dispatchCommittedTask } from "../../../lib/dispatch-committed-task";
import { protectedProcedure } from "../../../orpc/procedures";
import { jobIdInputSchema } from "../types";

export const cancelGeneration = protectedProcedure
	.route({ method: "POST", path: "/media/jobs/{jobId}/cancel", tags: ["Media"] })
	.input(jobIdInputSchema)
	.handler(async ({ context: { user, defer }, input }) => {
		const result = await db.$transaction(async (tx) => {
			const job = await tx.generationJob.findFirst({
				where: { id: input.jobId, executionEngine: "legacy", ownerType: "USER", ownerId: user.id },
				select: {
					id: true,
					status: true,
					version: true,
					attempts: {
						where: {
							OR: [
								{ uncertainSubmission: true },
								{ status: { in: ["SUBMISSION_UNCERTAIN", "NEEDS_RECONCILIATION"] } },
							],
						},
						select: { id: true },
						take: 1,
					},
				},
			});
			if (!job) throw new ORPCError("NOT_FOUND");
			if (["SUCCEEDED", "FAILED", "CANCELED"].includes(job.status)) {
				return { id: job.id, status: job.status };
			}
			if (job.status === "NEEDS_RECONCILIATION" || job.attempts.length > 0) {
				throw new ORPCError("CONFLICT", {
					message: "This generation requires provider reconciliation before cancellation",
				});
			}
			const canCancelBeforeProviderSubmission = ["RESERVED", "DISPATCH_QUEUED"].includes(
				job.status,
			);
			const canRequestProviderCancellation = ["PROVIDER_PENDING", "PROVIDER_RUNNING"].includes(
				job.status,
			);
			if (!canCancelBeforeProviderSubmission && !canRequestProviderCancellation) {
				throw new ORPCError("CONFLICT", {
					message: "This generation can no longer be canceled safely",
				});
			}
			if (canRequestProviderCancellation) {
				const attempt = await tx.generationAttempt.findFirst({
					where: { jobId: job.id },
					orderBy: { attemptNumber: "desc" },
					select: { provider: true, providerTaskId: true },
				});
				if (!attempt?.providerTaskId || !providerSupportsCancellation(attempt.provider)) {
					throw new ORPCError("CONFLICT", {
						message: "This submitted generation does not support cancellation",
					});
				}
			}
			const canceled = await tx.generationJob.updateMany({
				where: {
					id: job.id,
					executionEngine: "legacy",
					version: job.version,
					status: {
						in: canCancelBeforeProviderSubmission
							? ["RESERVED", "DISPATCH_QUEUED"]
							: ["PROVIDER_PENDING", "PROVIDER_RUNNING"],
					},
					attempts: {
						none: {
							OR: [
								{ uncertainSubmission: true },
								{ status: { in: ["SUBMISSION_UNCERTAIN", "NEEDS_RECONCILIATION"] } },
							],
						},
					},
				},
				data: canCancelBeforeProviderSubmission
					? { status: "CANCELED", version: { increment: 1 }, terminalAt: new Date() }
					: { version: { increment: 1 } },
			});
			if (canceled.count !== 1) {
				const current = await tx.generationJob.findFirst({
					where: { id: job.id, submittedByUserId: user.id },
					select: { id: true, status: true },
				});
				if (current && ["SUCCEEDED", "FAILED", "CANCELED"].includes(current.status)) {
					return current;
				}
				throw new ORPCError("CONFLICT", {
					message: "This generation changed state and cannot be canceled",
				});
			}
			const canceledJob = await tx.generationJob.findUniqueOrThrow({
				where: { id: job.id },
				select: { id: true, status: true, version: true },
			});
			await tx.outboxEvent.upsert({
				where: {
					dedupeKey: canCancelBeforeProviderSubmission
						? `generation-settle:${job.id}`
						: `generation-cancel:${job.id}`,
				},
				create: {
					eventType: canCancelBeforeProviderSubmission
						? "GENERATION_SETTLE"
						: "GENERATION_CANCEL_REQUESTED",
					aggregateType: "GENERATION_JOB",
					aggregateId: job.id,
					dedupeKey: canCancelBeforeProviderSubmission
						? `generation-settle:${job.id}`
						: `generation-cancel:${job.id}`,
					payload: { jobId: job.id, version: canceledJob.version },
				},
				update: {},
			});
			return {
				id: canceledJob.id,
				status: canceledJob.status,
				wake: {
					taskId: canCancelBeforeProviderSubmission
						? "media-settle-generation"
						: "media-cancel-generation",
					payload: { jobId: canceledJob.id, version: canceledJob.version },
				},
			};
		});
		if ("wake" in result && result.wake)
			await dispatchCommittedTask(
				result.wake.taskId,
				result.wake.payload,
				`generation-cancel:${result.id}:${result.wake.payload.version}`,
				defer,
			);
		return { id: result.id, status: result.status };
	});
