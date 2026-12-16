import { EZPIC_PRODUCT_KEYS } from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import {
	approvedAssetSql,
	assetPromptAllowedSql,
	type MediaAssetVerificationBoundary,
} from "./assets";
import { imageEditSelection, imageJobSelection } from "./job-history";
import { directReviewAttempt } from "./job-status";
import { latestEvidence } from "./reviewed-asset";

interface EditorOwner {
	ownerId: string;
	verification: MediaAssetVerificationBoundary;
}
type Source = { id: string; status: "READY" | "VERIFYING"; mimeType: string; deletedAt: null };
type Selection = { productKey: string; inputSnapshot: Record<string, unknown> };

const at = Prisma.sql`statement_timestamp()`;
const source = Prisma.sql`json_build_object('id',asset.id,'status',asset.status,'mimeType',asset."mimeType",'deletedAt',null)`;
const supported = Prisma.sql`asset."verificationEngine"='legacy' AND asset."mimeType" IN ('image/png','image/jpeg','image/webp')`;

// An unfinished reference can only restore the waiting UI. Preview and
// submission still require separate, current authorization.
function reference({ ownerId, verification }: EditorOwner) {
	return Prisma.sql`CASE WHEN asset."ownerType"='USER' AND asset."ownerId"=${ownerId}
		AND ${supported} AND ${assetPromptAllowedSql}
		AND ((asset.status='VERIFYING' AND asset."deletedAt" IS NULL
			AND (asset."deleteAfter" IS NULL OR asset."deleteAfter" > ${at}))
			OR (${approvedAssetSql(verification, at)}))
		THEN ${source} END`;
}

export async function getEditorReference(
	input: EditorOwner & { assetId: string },
	reader: SnapshotReader,
) {
	const [row] = await reader.$queryRaw<{ asset: Source | null }[]>`
		SELECT ${reference(input)} AS asset FROM media_asset asset
		${latestEvidence} WHERE asset.id=${input.assetId}`;
	return row?.asset ?? null;
}

export async function getEditorJobInput(
	input: EditorOwner & { jobId: string },
	reader: SnapshotReader,
) {
	const [row] = await reader.$queryRaw<(Selection & { asset: Source | null })[]>`
		SELECT job."productKey",${imageEditSelection} AS "inputSnapshot",${reference(input)} AS asset
		FROM generation_job job
		LEFT JOIN media_asset asset ON asset.id=job."inputSnapshot"->>'sourceAssetId'
		${latestEvidence}
		WHERE job.id=${input.jobId} AND job."ownerType"='USER' AND job."ownerId"=${input.ownerId}
			AND job."executionEngine"='legacy' AND job."productKey"=ANY(${[...EZPIC_PRODUCT_KEYS]}::text[])
			AND job."inputSnapshot"->>'kind' IN ('image-to-image','text-to-image')`;
	return row ?? null;
}

// Read the owned output, its exact binding and the original controls together.
// Only a direct review which can still beat import needs a hub lookup. The
// lookup itself cannot authorize an edit. Re-read this snapshot after import.
export async function getEditorJobOutput(
	input: EditorOwner & { jobId: string; assetId: string; parent: boolean },
	reader: SnapshotReader,
) {
	const [row] = await reader.$queryRaw<
		(Selection & { asset: Source | null; pending: boolean | null })[]
	>`
		SELECT job."productKey",${imageJobSelection} AS "inputSnapshot",
			CASE WHEN binding."assetChecksum"=asset.checksum AND ${approvedAssetSql(input.verification, at)}
				THEN ${source} END AS asset,
			CASE WHEN job.status<>'SUCCEEDED' AND (
				(asset.id IS NULL AND NOT EXISTS (SELECT 1 FROM generation_job_asset b
					WHERE b."jobId"=job.id AND b.role='OUTPUT'))
				OR (asset.status='VERIFYING' AND binding.position=0 AND asset."deletedAt" IS NULL
					AND (asset."deleteAfter" IS NULL OR asset."deleteAfter" > ${at})
					AND asset."verificationGeneration"<=1 AND (evidence.status IS NULL OR evidence.status='PENDING')))
				THEN (SELECT ${directReviewAttempt} FROM generation_attempt attempt
					WHERE attempt."jobId"=job.id ORDER BY attempt."attemptNumber" DESC LIMIT 1)
			END AS pending
		FROM generation_job job
		LEFT JOIN media_asset asset ON asset.id=${input.assetId}
		LEFT JOIN generation_job_asset binding ON binding."jobId"=job.id AND binding.role='OUTPUT' AND binding."assetId"=asset.id
		${latestEvidence}
		WHERE job.id=${input.jobId} AND job."ownerType"='USER' AND job."ownerId"=${input.ownerId}
			AND job."executionEngine"='legacy' AND job."productKey"=ANY(${[...EZPIC_PRODUCT_KEYS]}::text[])
			AND job.status IN ('SUCCEEDED','FINALIZING','PROVIDER_PENDING','PROVIDER_RUNNING')
			AND ${
				input.parent
					? Prisma.sql`job."inputSnapshot"->>'kind'='image-to-image'
				AND EXISTS (SELECT 1 FROM image_edit_session s WHERE s.id=job."editSessionId"
					AND s."ownerId"=job."ownerId" AND s."ownerType"=job."ownerType")`
					: Prisma.sql`job."inputSnapshot"->>'kind'='text-to-image'`
			}
			AND ((asset.id IS NULL AND NOT EXISTS (SELECT 1 FROM moderation_review review
				WHERE review."targetType"='QUOTE' AND review."targetId"=job."quoteId" AND review.status IN ('REJECTED','BLOCKED')))
				OR (binding.id IS NOT NULL AND asset.kind='OUTPUT' AND asset."ownerType"=job."ownerType"
					AND asset."ownerId"=job."ownerId" AND ${supported} AND ${assetPromptAllowedSql}))`;
	return row?.asset || row?.pending ? row : null;
}
