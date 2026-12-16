import type { SqlExecutor } from "../../client";
import type { GenerationJob, MediaAsset, GenerationJobAsset } from "../../generated/client";
import {
	hasCurrentApprovedMediaAssetEvidence,
	type MediaAssetVerificationBoundary,
} from "./assets";
import { generationOutputAssetId } from "./generation-output-target";
import {
	latestEvidence,
	reviewedAssetFields,
	withLatestDecision,
	type ReviewedAsset,
} from "./reviewed-asset";
import { enqueueImageContinuation } from "./verification-writes";

export type FinalizationJob = Pick<
	GenerationJob,
	| "id"
	| "version"
	| "executionEngine"
	| "status"
	| "productKey"
	| "ownerType"
	| "ownerId"
	| "serviceClass"
	| "guestTrialId"
	| "fundingSource"
	| "failureCode"
>;

const imageExtensions: Readonly<Record<string, string>> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
};

/**
 * Complete an image's DB-only finalization after its last review. The caller
 * supplies the job already read in this transaction and checks its catalog kind.
 * No transfer envelope, storage body, remote URL or provider call crosses this
 * boundary. Any incomplete or historical state retains the full finalizer.
 */
export async function completePersistedImageFinalizationInTransaction(
	input: {
		job: FinalizationJob;
		verification: MediaAssetVerificationBoundary;
		/** Transaction-local collector; callers expose these IDs only after commit. */
		settlementEvents?: Array<{ id: string; availableAt: Date }>;
	},
	tx: SqlExecutor,
): Promise<boolean> {
	const { job, verification } = input;
	if (
		job.executionEngine !== "legacy" ||
		job.status !== "FINALIZING" ||
		job.ownerType !== "USER" ||
		job.serviceClass === "GUEST_SLOW" ||
		job.guestTrialId !== null ||
		job.failureCode !== null ||
		!["CREDITS", "IMAGE_PASS"].includes(job.fundingSource)
	) {
		return false;
	}
	// Select the newest success before joining its envelope. A missing envelope
	// must not make an older attempt look authoritative. Project only cardinality;
	// inline image bytes can be tens of MiB and belong solely to heavy execution.
	const [attempt] = await tx.$queryRaw<
		Array<{ attemptId: string; uncertainSubmission: boolean; outputCount: number | null }>
	>`
		WITH latest_success AS (
			SELECT "id", "uncertainSubmission" FROM "generation_attempt"
			WHERE "jobId" = ${job.id} AND "status" = 'SUCCEEDED'
			ORDER BY "attemptNumber" DESC LIMIT 1
		)
		SELECT latest_success."id" AS "attemptId", latest_success."uncertainSubmission",
			CASE WHEN jsonb_typeof(envelope."payload") = 'object'
				AND envelope."payload"->'version' = '1'::jsonb
				AND jsonb_typeof(envelope."payload"->'outputs') = 'array'
			THEN jsonb_array_length(envelope."payload"->'outputs') ELSE NULL END AS "outputCount"
		FROM latest_success
		LEFT JOIN "generation_attempt_transfer_envelope" envelope
			ON envelope."attemptId" = latest_success."id"
	`;
	if (
		!attempt ||
		attempt.uncertainSubmission ||
		attempt.outputCount === null ||
		!Number.isSafeInteger(attempt.outputCount) ||
		attempt.outputCount < 1 ||
		attempt.outputCount > 4 ||
		(job.fundingSource === "IMAGE_PASS" && attempt.outputCount !== 1)
	) {
		return false;
	}
	const rows = await tx.$queryRaw<
		Array<
			ReviewedAsset &
				Pick<GenerationJobAsset, "assetId" | "assetChecksum" | "position"> & {
					bindingId: string;
				} & Pick<
					MediaAsset,
					| "objectKey"
					| "finalizedAt"
					| "outputTransferToken"
					| "outputTransferLeaseExpiresAt"
					| "outputStagingObjectKey"
					| "outputPromotionMultipartUploadId"
					| "sourceUrl"
					| "verificationLeaseToken"
					| "verificationLeasedUntil"
					| "verificationSubmissionUncertain"
				>
		>
	>`
		SELECT b.id AS "bindingId",b."assetId",b."assetChecksum",b.position,${reviewedAssetFields},
			asset."objectKey",asset."finalizedAt",asset."outputTransferToken",asset."outputTransferLeaseExpiresAt",
			asset."outputStagingObjectKey",asset."outputPromotionMultipartUploadId",asset."sourceUrl",
			asset."verificationLeaseToken",asset."verificationLeasedUntil",asset."verificationSubmissionUncertain"
		FROM generation_job_asset b JOIN media_asset asset ON asset.id=b."assetId"
		${latestEvidence}
		WHERE b."jobId"=${job.id} AND b.role='OUTPUT' LIMIT ${attempt.outputCount + 1}`;
	const bindings = rows.map(({ bindingId, assetId, assetChecksum, position, ...asset }) => ({
		id: bindingId,
		assetId,
		assetChecksum,
		position,
		asset: withLatestDecision(asset),
	}));
	if (bindings.length !== attempt.outputCount) return false;
	const positions = new Map<string, { position: number; sourceUrl: string }>(
		Array.from({ length: attempt.outputCount }, (_, position) => {
			const candidateKey = `${attempt.attemptId}:${position}`;
			return [
				generationOutputAssetId(job.id, candidateKey),
				{ position, sourceUrl: `provider-output:${candidateKey}` },
			] as const;
		}),
	);
	const seen = new Set<string>();
	for (const binding of bindings) {
		const asset = binding.asset;
		const candidate = positions.get(binding.assetId);
		const extension = imageExtensions[asset.mimeType];
		if (
			!candidate ||
			seen.has(binding.assetId) ||
			asset.id !== binding.assetId ||
			asset.sourceUrl !== candidate.sourceUrl ||
			asset.ownerType !== job.ownerType ||
			asset.ownerId !== job.ownerId ||
			asset.kind !== "OUTPUT" ||
			asset.verificationEngine !== "legacy" ||
			asset.retentionClass !== "ACCOUNT" ||
			asset.deleteAfter !== null ||
			!extension ||
			![
				`users/${job.ownerId}/assets/${asset.id}/original.${extension}`,
				`provider-original-v1/users/${job.ownerId}/assets/${asset.id}/original.${extension}`,
			].includes(asset.objectKey) ||
			asset.byteSize <= 0n ||
			!asset.finalizedAt ||
			asset.outputTransferToken !== null ||
			asset.outputTransferLeaseExpiresAt !== null ||
			asset.outputStagingObjectKey !== null ||
			asset.outputPromotionMultipartUploadId !== null ||
			asset.verificationLeaseToken !== null ||
			asset.verificationLeasedUntil !== null ||
			asset.verificationSubmissionUncertain ||
			asset.verificationGeneration < 1 ||
			binding.assetChecksum !== asset.checksum ||
			!hasCurrentApprovedMediaAssetEvidence(asset, verification)
		) {
			return false;
		}
		seen.add(binding.assetId);
	}
	// All checks above are read-only. Repair deterministic positions only after
	// the entire output set has passed; settlement still independently rechecks
	// current approval and funding before any credit or terminal-state mutation.
	for (const binding of bindings) {
		const position = positions.get(binding.assetId)!.position;
		if (binding.position === position) continue;
		const changed = await tx.$executeRaw`
			UPDATE generation_job_asset SET position=${position}
			WHERE id=${binding.id} AND "jobId"=${job.id} AND "assetId"=${binding.assetId}
				AND role='OUTPUT' AND "assetChecksum"=${binding.assetChecksum}`;
		if (changed !== 1) return false;
	}
	const changed = await tx.$executeRaw`
		UPDATE generation_job SET "finalizationStage"=NULL,"finalizationErrorCode"=NULL,"nextFinalizeAt"=NULL,"updatedAt"=clock_timestamp()
		WHERE id=${job.id} AND version=${job.version} AND "executionEngine"='legacy' AND status='FINALIZING'
			AND "productKey"=${job.productKey} AND "ownerType"='USER' AND "ownerId"=${job.ownerId}
			AND "serviceClass"=${job.serviceClass}::"GenerationServiceClass" AND "guestTrialId" IS NULL
			AND "fundingSource"=${job.fundingSource} AND "failureCode" IS NULL`;
	if (changed !== 1) return false;
	await enqueueImageContinuation(
		tx,
		{
			eventType: "GENERATION_SETTLE",
			jobId: job.id,
			version: job.version,
			dedupeKey: `generation-settle:${job.id}`,
		},
		input.settlementEvents,
	);
	return true;
}
