import { isKiePolicyRejectionCode } from "@repo/config/kie-zero-cost-rejection";
import { getSnapshotReader } from "@repo/database/client";
import {
	listOwnedHeldKiePolicyRejectionIds,
	listOwnedImageJobs,
} from "@repo/database/media-job-status";

import { protectedProcedure } from "../../../orpc/procedures";
import { currentMediaAssetVerificationBoundary } from "../lib/asset-authorization";
import {
	completeMotionLayers,
	isMotionLayerJob,
	publicImageGenerationInput,
} from "../lib/public-generation-input";
import { decodeCursor, encodeCursor, jsonBigInt, listJobsInputSchema } from "../types";

type HistoryRow = Awaited<ReturnType<typeof listOwnedImageJobs>>[number];

function progress(job: HistoryRow) {
	return {
		id: job.id,
		status: job.status,
		version: job.version,
		creditsReserved: jsonBigInt(job.creditsReserved),
		creditsCharged: jsonBigInt(job.creditsCharged),
		creditsReleased: jsonBigInt(job.creditsReleased),
		outputCount:
			isMotionLayerJob(job.inputSnapshot) && !completeMotionLayers(job.status, job.ready, job.total)
				? 0
				: job.ready,
	};
}

export const listJobs = protectedProcedure
	.route({ method: "GET", path: "/media/jobs", tags: ["Media"] })
	.input(listJobsInputSchema)
	.handler(async ({ context: { user, responseHeaders }, input }) => {
		const reader = getSnapshotReader();
		responseHeaders?.set("Cache-Control", "private, no-store");
		const page = "limit" in input ? input : undefined;
		const jobIds = "jobIds" in input ? input.jobIds : undefined;
		const limit = page?.limit ?? jobIds?.length ?? 3;
		let cursor = decodeCursor(page?.cursor);
		const verification = currentMediaAssetVerificationBoundary();
		// The editor and targeted refreshes never load another page. A held job
		// can change public filters, so fill paginated history using the verified status.
		const matches: HistoryRow[] = [];
		while (matches.length <= limit) {
			const rows = await listOwnedImageJobs(
				{
					ownerId: user.id,
					cursor,
					status: page?.status,
					productKey: page?.productKey,
					jobIds,
					recent: "recent" in input,
					take: page ? limit + 1 : limit,
				},
				verification,
				reader,
			);
			const heldIds = rows
				.filter(
					(job) =>
						job.status === "NEEDS_RECONCILIATION" &&
						job.failureCode === "RECONCILIATION_TERMINAL_UNVERIFIED",
				)
				.map((job) => job.id);
			const heldRejections = heldIds.length
				? await listOwnedHeldKiePolicyRejectionIds(heldIds, user.id, reader)
				: undefined;
			for (const job of rows) {
				const rejected =
					heldRejections?.has(job.id) ||
					(job.status === "FINALIZING" && isKiePolicyRejectionCode(job.failureCode) && !job.total);
				const status = rejected ? "FAILED" : job.status;
				if (
					(page?.status === "active" && status === "FAILED") ||
					(page?.status === "failed" && status !== "FAILED")
				)
					continue;
				matches.push(rejected ? { ...job, status } : job);
			}
			if (!page || rows.length <= limit) break;
			cursor = rows[rows.length - 1];
		}
		if (jobIds) return { items: matches.map(progress) };
		const hasMore = matches.length > limit;
		const items = hasMore ? matches.slice(0, limit) : matches;
		const last = items[items.length - 1];
		return {
			items: items.map((job) => {
				const input = publicImageGenerationInput(job.productKey, job.inputSnapshot);
				return {
					...progress(job),
					productKey: job.productKey,
					skuKey: input?.skuKey ?? null,
					aspectRatio: input?.aspectRatio ?? null,
					fundingSource:
						job.fundingSource === "IMAGE_PASS" ? ("IMAGE_PASS" as const) : ("CREDITS" as const),
					imagePassUnits: job.fundingSource === "IMAGE_PASS" ? 1 : 0,
					createdAt: job.createdAt.toISOString(),
				};
			}),
			nextCursor: hasMore && last ? encodeCursor(last) : null,
		};
	});
