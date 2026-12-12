import { db } from "@repo/database/client";

import { protectedProcedure } from "../../../orpc/procedures";
import {
	completeMotionLayers,
	isMotionLayerJob,
	publicImageGenerationInput,
} from "../lib/public-generation-input";
import { decodeCursor, encodeCursor, jsonBigInt, listJobsInputSchema } from "../types";

export const listJobs = protectedProcedure
	.route({ method: "GET", path: "/media/jobs", tags: ["Media"] })
	.input(listJobsInputSchema)
	.handler(async ({ context: { user }, input }) => {
		const cursor = decodeCursor(input.cursor);
		const rows = await db.generationJob.findMany({
			where: {
				executionEngine: "legacy",
				ownerType: "USER",
				ownerId: user.id,
				...(input.productKey ? { productKey: input.productKey } : {}),
				...(input.status === "active"
					? { status: { notIn: ["SUCCEEDED", "FAILED", "CANCELED"] as const } }
					: {}),
				...(input.status === "succeeded" ? { status: "SUCCEEDED" as const } : {}),
				...(input.status === "failed" ? { status: "FAILED" as const } : {}),
				...(input.status === "canceled" ? { status: "CANCELED" as const } : {}),
				...(cursor
					? {
							OR: [
								{ createdAt: { lt: cursor.createdAt } },
								{ createdAt: cursor.createdAt, id: { lt: cursor.id } },
							],
						}
					: {}),
			},
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			include: {
				reservation: true,
				assets: {
					where: { role: "OUTPUT" },
					select: { asset: { select: { status: true, deletedAt: true } } },
				},
			},
			take: input.limit + 1,
		});
		const hasMore = rows.length > input.limit;
		const items = rows.slice(0, input.limit);
		const last = items[items.length - 1];
		return {
			items: items.map((job) => {
				const publicInput = publicImageGenerationInput(job.productKey, job.inputSnapshot);
				const ready = job.assets.filter(
					({ asset }) => asset.status === "READY" && asset.deletedAt === null,
				).length;
				return {
					id: job.id,
					status: job.status,
					version: job.version,
					productKey: job.productKey,
					skuKey: publicInput?.skuKey ?? null,
					aspectRatio: publicInput?.aspectRatio ?? null,
					creditsReserved: jsonBigInt(job.creditsReserved),
					fundingSource:
						job.fundingSource === "IMAGE_PASS" ? ("IMAGE_PASS" as const) : ("CREDITS" as const),
					imagePassUnits: job.fundingSource === "IMAGE_PASS" ? 1 : 0,
					creditsCharged: jsonBigInt(
						job.reservation?.settledAmount ?? job.archivedCreditsCharged ?? 0n,
					),
					creditsReleased: jsonBigInt(
						job.reservation?.releasedAmount ?? job.archivedCreditsReleased ?? 0n,
					),
					outputCount:
						isMotionLayerJob(job.inputSnapshot) &&
						!completeMotionLayers(job.status, ready, job.assets.length)
							? 0
							: ready,
					createdAt: job.createdAt.toISOString(),
				};
			}),
			nextCursor: hasMore && last ? encodeCursor(last) : null,
		};
	});
