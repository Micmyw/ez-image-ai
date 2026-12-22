import { EZPIC_PRODUCT_KEYS, MOTION_LAYERS } from "@repo/config";
import {
	KIE_CHARGED_POLICY_REJECTION_CODE,
	KIE_ZERO_COST_REJECTION_CODE,
} from "@repo/config/kie-zero-cost-rejection";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import type { GenerationJob } from "../../generated/client";
import { approvedAssetSql, type MediaAssetVerificationBoundary } from "./assets";
import { latestEvidence } from "./reviewed-asset";

// Only the selection contract is needed for queues and guest history. Preserve
// explicit nulls, and only pass through the fixed public layer separation prompt.
function selectJobInput(fields: Prisma.Sql) {
	return Prisma.sql`(SELECT jsonb_object_agg(k,v)
	FROM jsonb_each(CASE WHEN jsonb_typeof(job."inputSnapshot")='object' THEN job."inputSnapshot" ELSE '{}'::jsonb END) AS field(k,v)
	WHERE k IN ('kind','skuKey','aspectRatio','background','outputFormat','strength','frameCount','frameDurationMs')
		${fields}
)`;
}

export const imageJobSelection = selectJobInput(
	Prisma.sql`OR (k='prompt' AND job."inputSnapshot"->>'skuKey'=${MOTION_LAYERS.skuKey} AND v=to_jsonb(${MOTION_LAYERS.prompt}::text))`,
);
// Only an authorized edit timeline needs private instructions and the original reference.
export const imageEditSelection = selectJobInput(
	Prisma.sql`OR k IN ('prompt','sourceAssetId','referenceAssetId')`,
);

interface HistoryPage {
	ownerId: string;
	take: number;
	cursor?: { createdAt: Date; id: string };
	productKey?: string;
	status?: "active" | "succeeded" | "failed" | "canceled";
	jobIds?: string[];
	recent?: boolean;
}

type HistoryRow = Pick<
	GenerationJob,
	| "id"
	| "status"
	| "failureCode"
	| "version"
	| "productKey"
	| "inputSnapshot"
	| "creditsReserved"
	| "fundingSource"
	| "createdAt"
> & {
	creditsCharged: bigint;
	creditsReleased: bigint;
	total: number;
	ready: number;
};

function statusFilter(status: HistoryPage["status"]) {
	switch (status) {
		case "active":
			return Prisma.sql`AND job.status NOT IN ('SUCCEEDED','FAILED','CANCELED')`;
		case "succeeded":
			return Prisma.sql`AND job.status = 'SUCCEEDED'`;
		case "canceled":
			return Prisma.sql`AND job.status = 'CANCELED'`;
		case "failed":
			return Prisma.sql`AND (job.status = 'FAILED'
				OR (job.status = 'NEEDS_RECONCILIATION' AND job."failureCode" = 'RECONCILIATION_TERMINAL_UNVERIFIED')
				OR (job.status = 'FINALIZING' AND job."failureCode" IN (${KIE_ZERO_COST_REJECTION_CODE}, ${KIE_CHARGED_POLICY_REJECTION_CODE})
					AND NOT EXISTS (SELECT 1 FROM generation_job_asset binding WHERE binding."jobId" = job.id AND binding.role = 'OUTPUT')))`;
		default:
			return Prisma.empty;
	}
}

// Apply the owner and keyset limit before looking up reservations or output counts.
// A count is only a display hint. Opening the result always authorizes it afresh.
export function listOwnedImageJobs(
	page: HistoryPage,
	verification: MediaAssetVerificationBoundary,
	client: SnapshotReader,
) {
	const { ownerId, cursor } = page;
	// A refresh with no visible outputs never needs to inspect the input,
	// even for a layer set. Keep display choices on the initial page.
	const selection = page.jobIds
		? Prisma.sql`CASE WHEN outputs.ready > 0 THEN jsonb_build_object('skuKey', job."inputSnapshot"->'skuKey') END`
		: imageJobSelection;
	return client.$queryRaw<HistoryRow[]>`
		SELECT job.id, job.status, job."failureCode", job.version, job."productKey",
			job."creditsReserved", job."fundingSource", job."createdAt",
			COALESCE(credit."settledAmount",job."archivedCreditsCharged",0) AS "creditsCharged",
			COALESCE(credit."releasedAmount",job."archivedCreditsReleased",0) AS "creditsReleased",
			outputs.total, outputs.ready,
			${selection} AS "inputSnapshot"
		FROM (
			SELECT job.id, job.status, job."failureCode", job.version, job."productKey", job."quoteId",
				job."creditsReserved", job."fundingSource", job."createdAt", job."inputSnapshot",
				job."archivedCreditsCharged", job."archivedCreditsReleased"
			FROM generation_job job
			WHERE job."executionEngine" = 'legacy' AND job."ownerType" = 'USER' AND job."ownerId" = ${ownerId}
				${page.jobIds ? Prisma.sql`AND job.id = ANY(${page.jobIds}::text[])` : Prisma.empty}
				${page.recent ? Prisma.sql`AND job."productKey" = ANY(${[...EZPIC_PRODUCT_KEYS]}::text[])` : Prisma.empty}
				${page.productKey ? Prisma.sql`AND job."productKey" = ${page.productKey}` : Prisma.empty}
				${statusFilter(page.status)}
				${cursor ? Prisma.sql`AND (job."createdAt",job.id) < (${cursor.createdAt},${cursor.id})` : Prisma.empty}
			ORDER BY job."createdAt" DESC, job.id DESC LIMIT ${page.take}
		) job
		LEFT JOIN credit_reservation credit ON credit."jobId" = job.id
		CROSS JOIN LATERAL (
			SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE
				asset."ownerType" = 'USER' AND asset."ownerId" = ${ownerId} AND asset.kind = 'OUTPUT'
				AND binding."assetChecksum" = asset.checksum
				AND ${approvedAssetSql({ ...verification, verificationEngine: "legacy" }, Prisma.sql`statement_timestamp()`)}
				AND NOT EXISTS (SELECT 1 FROM moderation_review review WHERE review."targetType" = 'QUOTE'
					AND review."targetId" = job."quoteId" AND review.status IN ('REJECTED','BLOCKED'))
			)::int AS ready
			FROM generation_job_asset binding
			JOIN media_asset asset ON asset.id = binding."assetId"
			${latestEvidence}
			WHERE binding."jobId" = job.id AND binding.role = 'OUTPUT'
		) outputs
		ORDER BY job."createdAt" DESC, job.id DESC
	`;
}
