import { createHash } from "node:crypto";

import { getSnapshotReader, type SnapshotReader } from "../../client";

export function generationOutputAssetId(jobId: string, candidateKey: string) {
	return `asset_${createHash("sha256").update(`${jobId}:${candidateKey}`).digest("base64url").slice(0, 32)}`;
}

/** Internal output inspection, consumed only by the current finalization call. */
export interface GenerationOutputTarget {
	assetId: string;
	productKey: string;
	inputSnapshot?: unknown;
	placeholder?: {
		objectKey: string;
		mimeType: string;
		exhausted: boolean;
		finalized: boolean;
		transferInProgress: boolean;
	};
}

interface TargetRow {
	boundId: string | null;
	productKey: string;
	inputSnapshot: unknown;
	objectKey: string | null;
	mimeType: string;
	status: string | null;
	matches: boolean;
	bound: boolean;
	exhausted: boolean;
	finalized: boolean;
	transferInProgress: boolean;
}

/**
 * Read the exact output binding, format contract and transfer state together.
 * A missing binding is normal before transfer. A conflicting deterministic
 * identity must never authorize another owner's placeholder or storage write.
 * All mutations still take their own locks and check transfer leases.
 */
export async function inspectGenerationOutput(
	jobId: string,
	candidateKey: string,
	watermarkVersion: string,
	tx: SnapshotReader,
): Promise<GenerationOutputTarget | { assetId: string; approved: boolean }> {
	const assetId = generationOutputAssetId(jobId, candidateKey);
	const sourceUrl = `provider-output:${candidateKey}`;
	const [row, conflict] = await getSnapshotReader(tx).$queryRaw<TargetRow[]>`
		SELECT j."productKey",
			CASE WHEN j."productKey" IN ('image-gpt-image-2-6-flare','image-gpt-image-2-6-sunburst')
				THEN (SELECT jsonb_object_agg(key,value) FROM jsonb_each(
					CASE WHEN jsonb_typeof(j."inputSnapshot")='object' THEN j."inputSnapshot" ELSE '{}'::jsonb END
				) WHERE key IN ('skuKey','aspectRatio','outputFormat','background','frameCount','frameDurationMs')) END AS "inputSnapshot",
			b."assetId" AS "boundId",a."objectKey",a."mimeType",a.status,
			a.id IS NULL OR (a."verificationEngine"='legacy' AND a.kind='OUTPUT'
				AND a."ownerType"='USER' AND a."ownerId"=j."ownerId" AND a."sourceUrl"=${sourceUrl}) AS matches,
			b."assetId" IS NOT NULL AND (j."serviceClass"<>'GUEST_SLOW' OR (
				a."retentionClass"='GUEST_TRIAL' AND a."watermarkedAt" IS NOT NULL
				AND (a."watermarkVersion"='ezpic-guest-origin-v1'
					OR (a."watermarkVersion"=${watermarkVersion} AND a."cleanStagingDeletedAt" IS NOT NULL))
				AND a."deleteAfter"=trial."expiresAt"
			)) AS bound,
			(a.status='VERIFICATION_FAILED' AND a."verificationLastErrorCode"='STORAGE_TRANSFER_EXHAUSTED'
				AND COALESCE(a.checksum,'')='') IS TRUE AS exhausted,
			a."finalizedAt" IS NOT NULL AS finalized,
			a."outputTransferToken" IS NOT NULL OR a."outputTransferLeaseExpiresAt" IS NOT NULL OR
				a."outputStagingObjectKey" IS NOT NULL OR a."outputPromotionMultipartUploadId" IS NOT NULL AS "transferInProgress"
		FROM generation_job j
		LEFT JOIN LATERAL (
			SELECT binding."assetId" FROM generation_job_asset binding
			JOIN media_asset output ON output.id=binding."assetId"
			WHERE binding."jobId"=j.id AND binding.role='OUTPUT' AND output."sourceUrl"=${sourceUrl}
			LIMIT 2
		) b ON true
		LEFT JOIN media_asset a ON a.id=COALESCE(b."assetId",${assetId})
		LEFT JOIN guest_media_trial trial ON trial.id=j."guestTrialId" AND trial."ownerId"=j."ownerId" AND trial."consumedJobId"=j.id
		WHERE j.id=${jobId} AND j."executionEngine"='legacy' AND j."ownerType"='USER'
	`;
	if (!row) throw new Error("LEGACY_EXECUTOR_NOT_MANAGED");
	if (conflict || !row.matches) throw new Error("OUTPUT_CANDIDATE_IDENTITY_CONFLICT");
	if (
		row.boundId &&
		row.bound &&
		row.status &&
		row.status !== "VERIFYING" &&
		row.status !== "UPLOADING" &&
		!row.exhausted
	) {
		return { assetId: row.boundId, approved: row.status === "READY" };
	}
	if (row.boundId && row.boundId !== assetId) throw new Error("OUTPUT_CANDIDATE_IDENTITY_CONFLICT");
	return {
		assetId,
		productKey: row.productKey,
		inputSnapshot: row.inputSnapshot,
		...(row.objectKey === null
			? {}
			: {
					placeholder: {
						objectKey: row.objectKey,
						mimeType: row.mimeType,
						exhausted: row.exhausted,
						finalized: row.finalized,
						transferInProgress: row.transferInProgress,
					},
				}),
	};
}
