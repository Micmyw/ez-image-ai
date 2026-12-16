import { randomUUID } from "node:crypto";

import { Prisma } from "#prisma-runtime-client";

import { getRequestSqlDatabase, type SqlExecutor } from "../../client";
import type { MediaAsset, GenerationJob } from "../../generated/client";
import { lockMediaAssetGenerationBindings } from "./asset-binding-locks";
import { normalizeMediaTransferLease } from "./assets";
import {
	effectiveMediaStorageLimit,
	readImageOutputUsage,
	generationOutputStorageReferenceKey,
} from "./storage-quota";
import {
	isStorageFreshReadEnabled,
	lockOwnerStorageUsage,
	lockUserStorageAndBinding,
} from "./storage-usage-locks";
import { runUploadTransaction, type MediaTransactionClient } from "./types";

export interface ClaimGenerationOutputTransferInput {
	jobId: string;
	ownerId: string;
	assetId: string;
	objectKey: string;
	mimeType: string;
	sourceUrl: string;
	guest?: { deleteAfter: Date };
	deferOutputReview?: boolean;
	/** Reject an existing staged or multipart transfer atomically before allocating a stream-only claim. */
	streamingTransfersOnly?: boolean;
	/** Trusted source length for an ordinary stream-only claim; committed with its lease. */
	storageReservation?: { bytes: bigint; maximumStorageBytes: bigint };
	createStagingObjectKey: (transferToken: string) => string;
	now?: Date;
	leaseDurationMs?: number;
}

type GenerationOutputTransferAsset = Pick<
	MediaAsset,
	| "id"
	| "status"
	| "objectKey"
	| "mimeType"
	| "byteSize"
	| "checksum"
	| "storageEtag"
	| "storageVersionId"
	| "finalizedAt"
>;

type TransferRow = GenerationOutputTransferAsset &
	Pick<
		MediaAsset,
		| "ownerType"
		| "ownerId"
		| "kind"
		| "sourceUrl"
		| "retentionClass"
		| "deleteAfter"
		| "watermarkVersion"
		| "watermarkedAt"
		| "cleanStagingDeletedAt"
		| "deletedAt"
		| "verificationGeneration"
		| "verificationEngine"
		| "outputTransferToken"
		| "outputTransferLeaseExpiresAt"
		| "outputStagingObjectKey"
		| "outputPromotionMultipartUploadId"
	>;
type TransferInput = { assetId: string; ownerId: string; now?: Date };
type TransferJob = Pick<GenerationJob, "id" | "serviceClass" | "guestTrialId">;

export type GenerationOutputTransferClaim =
	| { outcome: "REQUIRES_HEAVY" }
	| {
			outcome: "COMPLETED";
			asset: GenerationOutputTransferAsset;
			outputReviewEventId?: string;
	  }
	| { outcome: "IN_PROGRESS"; asset: { id: string } }
	| {
			outcome: "CLAIMED";
			asset: GenerationOutputTransferAsset;
			/** Set only by the transaction that creates the absent asset. Missing means recovery. */
			freshAsset?: boolean;
			/** Same-call proof only: capacity reserved atomically for this asset and transfer token. */
			reservedStorageBytes?: bigint;
			transferToken: string;
			stagingObjectKey: string;
			promotionMultipartUploadId: string | null;
	  };

export class GenerationOutputStorageError extends Error {
	readonly code = "STORAGE_QUOTA_EXCEEDED" as const;
	readonly stage = "TRANSFER" as const;
	readonly retryable = false as const;

	constructor() {
		super("STORAGE_QUOTA_EXCEEDED");
		this.name = "GenerationOutputStorageError";
	}
}

export async function fenceGenerationOutputBindingJob(
	input: { jobId: string; ownerId: string },
	tx: SqlExecutor,
): Promise<TransferJob | undefined> {
	// Every binding inserter, including Serializable callers, owns the job before
	// its binding/asset locks. The write also fences a stale SSI snapshot when a
	// fresh-read settlement changes the job; a row lock or plain eligibility read
	// alone cannot protect an empty output set across both isolation levels.
	// Raw SQL preserves updatedAt, version, and every other business field.
	const [job] = await tx.$queryRaw<TransferJob[]>`
		UPDATE "generation_job" SET "updatedAt" = "updatedAt"
		WHERE "id" = ${input.jobId} AND "executionEngine" = 'legacy'
		  AND "ownerType" = 'USER' AND "ownerId" = ${input.ownerId}
		  AND "status" = 'FINALIZING'
		RETURNING id,"serviceClass"::text,"guestTrialId"
	`;
	return job;
}

/** Only a trial on this locked job and owner can supply guest retention. */
export function outputGuestExpiry(job: TransferJob | undefined, ownerId: string) {
	return job?.serviceClass === "GUEST_SLOW"
		? Prisma.sql`(SELECT "expiresAt" FROM guest_media_trial WHERE id=${job.guestTrialId} AND "ownerId"=${ownerId})`
		: Prisma.sql`NULL::timestamptz`;
}

// Read state and time after the binding lock. Retention takes just the row lock,
// so materialize it before sampling the lease clock under either isolation level.
async function readTransfer(input: TransferInput, tx: SqlExecutor, job?: TransferJob) {
	const [row] = await tx.$queryRaw<
		Array<TransferRow & { observedAt: Date; guestDeleteAfter: Date | null }>
	>`
		WITH locked_transfer AS MATERIALIZED (
			SELECT id,"ownerType"::text,"ownerId",kind::text,status::text,"objectKey","mimeType","byteSize",checksum,
				"storageEtag","storageVersionId","finalizedAt","sourceUrl","retentionClass"::text,"deleteAfter",
				"watermarkVersion","watermarkedAt","cleanStagingDeletedAt","deletedAt","verificationGeneration",
				"verificationEngine","outputTransferToken","outputTransferLeaseExpiresAt","outputStagingObjectKey",
				"outputPromotionMultipartUploadId"
			FROM media_asset WHERE id=${input.assetId} FOR UPDATE
		)
		SELECT t.*,clock_timestamp() AS "observedAt",${outputGuestExpiry(job, input.ownerId)} AS "guestDeleteAfter"
		FROM (VALUES (1)) AS seed(n) LEFT JOIN locked_transfer t ON true`;
	if (!row) throw new Error("OUTPUT_TRANSFER_READ_FAILED");
	return {
		asset: row.id ? row : null,
		now: input.now ?? row.observedAt,
		guestDeleteAfter: row.guestDeleteAfter,
	};
}

async function ownedTransfer(input: TransferInput & { transferToken: string }, tx: SqlExecutor) {
	const { asset, now } = await readTransfer(input, tx);
	if (
		!asset ||
		asset.ownerType !== "USER" ||
		asset.ownerId !== input.ownerId ||
		asset.verificationEngine !== "legacy" ||
		asset.kind !== "OUTPUT"
	)
		throw new Error("Generation output asset not found for owner");
	const staging =
		asset.status === "VERIFYING" &&
		!asset.deletedAt &&
		asset.outputTransferToken === input.transferToken &&
		asset.outputTransferLeaseExpiresAt &&
		asset.outputTransferLeaseExpiresAt > now &&
		asset.outputStagingObjectKey;
	return { asset, now, staging };
}

function outputBinding(jobId: string, assetId: string, checksum: string | null) {
	const digest =
		checksum && /^[a-f0-9]{64}$/i.test(checksum) ? checksum : `pending-output:${assetId}`;
	return Prisma.sql`INSERT INTO generation_job_asset (id,"jobId","assetId","assetChecksum",role,position)
		SELECT gen_random_uuid()::text,${jobId},id,${digest},'OUTPUT',0 FROM claimed
		ON CONFLICT ("jobId","assetId",role) DO UPDATE SET "assetChecksum"=EXCLUDED."assetChecksum"
		WHERE generation_job_asset."assetChecksum" IS DISTINCT FROM EXCLUDED."assetChecksum"`;
}

async function ensureBinding(jobId: string, asset: TransferRow, tx: SqlExecutor) {
	await tx.$executeRaw`WITH claimed AS (SELECT ${asset.id}::text AS id)
		${outputBinding(jobId, asset.id, asset.checksum)}`;
}

/**
 * Serializes all writes for one deterministic output asset before any storage
 * transfer begins. A claim owns an isolated staging key; final-object writes
 * are still conditional in the storage provider and this token fences the
 * database commit that follows promotion.
 */
export async function claimGenerationOutputTransferTransaction(
	input: ClaimGenerationOutputTransferInput,
	client: MediaTransactionClient,
): Promise<GenerationOutputTransferClaim> {
	if (
		input.streamingTransfersOnly &&
		(input.guest || !["image/jpeg", "image/png", "image/webp"].includes(input.mimeType))
	) {
		return { outcome: "REQUIRES_HEAVY" };
	}
	if (input.storageReservation) {
		if (!input.streamingTransfersOnly) {
			throw new Error("GENERATION_OUTPUT_STORAGE_RESERVATION_REQUIRES_STREAMING_CLAIM");
		}
		assertGenerationOutputStorageInput(input.storageReservation);
	}
	const freshRead = isStorageFreshReadEnabled();
	return runUploadTransaction(
		getRequestSqlDatabase(client),
		async (tx) => {
			// A combined claim takes the quota writer's owner fence before job/binding
			// locks. A claim without a reservation does not consume capacity yet.
			if (input.storageReservation) {
				await lockOwnerStorageUsage({ ownerType: "USER", ownerId: input.ownerId }, tx);
			}
			const job = await fenceGenerationOutputBindingJob(input, tx);
			if (!job) {
				if (input.streamingTransfersOnly) return { outcome: "REQUIRES_HEAVY" };
				throw new Error("GENERATION_JOB_NOT_FINALIZING_FOR_OUTPUT");
			}
			await lockMediaAssetGenerationBindings([input.assetId], tx);
			if (input.streamingTransfersOnly && job.serviceClass === "GUEST_SLOW")
				return { outcome: "REQUIRES_HEAVY" };
			const { asset, now, guestDeleteAfter } = await readTransfer(input, tx, job);
			if (
				(job.serviceClass === "GUEST_SLOW" &&
					(!guestDeleteAfter ||
						!input.guest ||
						input.guest.deleteAfter.getTime() !== guestDeleteAfter.getTime() ||
						guestDeleteAfter <= now)) ||
				(job.serviceClass !== "GUEST_SLOW" && input.guest)
			) {
				throw new Error("GENERATION_OUTPUT_GUEST_RETENTION_INVALID");
			}
			const freshAsset = asset === null;
			if (asset) {
				if (asset.verificationEngine !== "legacy")
					throw new Error("GENERATION_OUTPUT_ASSET_CONFLICT");
				assertGenerationOutputTransferAssetMatches(asset, input);
				if (
					input.streamingTransfersOnly &&
					(asset.outputTransferToken ||
						asset.outputTransferLeaseExpiresAt ||
						asset.outputStagingObjectKey ||
						asset.outputPromotionMultipartUploadId)
				) {
					return { outcome: "REQUIRES_HEAVY" };
				}
				if (asset.status === "DELETED" || asset.deletedAt) {
					throw new Error("GENERATION_OUTPUT_ASSET_DELETED");
				}
				if (asset.status === "READY" || asset.status === "QUARANTINED") {
					await ensureBinding(job.id, asset, tx);
					return { outcome: "COMPLETED", asset: outputTransferAsset(asset) };
				}
				if (asset.status !== "VERIFYING") {
					throw new Error("GENERATION_OUTPUT_ASSET_NOT_VERIFYING");
				}
				if (asset.outputTransferToken) {
					if (!asset.outputTransferLeaseExpiresAt || !asset.outputStagingObjectKey) {
						throw new Error("GENERATION_OUTPUT_TRANSFER_STATE_INCOMPLETE");
					}
					if (asset.outputTransferLeaseExpiresAt > now) {
						await ensureBinding(job.id, asset, tx);
						return { outcome: "IN_PROGRESS", asset: { id: asset.id } };
					}
					await enqueueTransferEvents(
						asset.id,
						cleanupEvents(asset, asset.outputTransferToken, asset.outputStagingObjectKey, false),
						tx,
					);
				} else if (
					asset.outputTransferLeaseExpiresAt ||
					asset.outputStagingObjectKey ||
					asset.outputPromotionMultipartUploadId
				) {
					throw new Error("GENERATION_OUTPUT_TRANSFER_STATE_INCOMPLETE");
				} else if (asset.finalizedAt) {
					await ensureBinding(job.id, asset, tx);
					const outputReviewEventId =
						input.deferOutputReview && asset.checksum && asset.byteSize > 0n
							? await enqueueTransferEvents(asset.id, reviewEvents(asset, now), tx)
							: undefined;
					return {
						outcome: "COMPLETED",
						asset: outputTransferAsset(asset),
						...(outputReviewEventId ? { outputReviewEventId } : {}),
					};
				}
			}

			const transferToken = randomUUID();
			const stagingObjectKey = createGenerationOutputStagingObjectKey(input, transferToken);
			const outputTransferLeaseExpiresAt = new Date(
				now.getTime() + normalizeMediaTransferLease(input.leaseDurationMs),
			);
			const { assetId, ownerId, mimeType, sourceUrl, objectKey } = input;
			const claim = asset
				? Prisma.sql`
			UPDATE media_asset SET "outputTransferToken"=${transferToken},
				"outputTransferLeaseExpiresAt"=${outputTransferLeaseExpiresAt},"outputStagingObjectKey"=${stagingObjectKey},
				"outputPromotionMultipartUploadId"=NULL,"updatedAt"=clock_timestamp()
			WHERE id=${assetId} AND "ownerType"='USER' AND "ownerId"=${ownerId} AND "verificationEngine"='legacy'
				AND kind='OUTPUT' AND status='VERIFYING' AND "deletedAt" IS NULL
				AND "outputTransferToken" IS NOT DISTINCT FROM ${asset.outputTransferToken}::text RETURNING id`
				: Prisma.sql`INSERT INTO media_asset (id,"ownerType","ownerId",kind,status,"objectKey","mimeType","byteSize","sourceUrl",
				"outputTransferToken","outputTransferLeaseExpiresAt","outputStagingObjectKey","retentionClass","deleteAfter","updatedAt")
			VALUES(${assetId},'USER',${ownerId},'OUTPUT','VERIFYING',${objectKey},${mimeType},0,${sourceUrl},
				${transferToken},${outputTransferLeaseExpiresAt},${stagingObjectKey},
				${guestDeleteAfter ? "GUEST_TRIAL" : "ACCOUNT"}::"MediaRetentionClass",${guestDeleteAfter}::timestamptz,clock_timestamp())
			RETURNING id`;
			const [result] = await tx.$queryRaw<Array<{ id: string }>>`
			WITH claimed AS (${claim}), binding AS (${outputBinding(job.id, assetId, asset?.checksum ?? null)})
			SELECT id FROM claimed`;
			if (result?.id !== assetId)
				throw new Error("GENERATION_OUTPUT_TRANSFER_CHANGED_CONCURRENTLY");
			// Reuse the asset just created or conditionally fenced above. A quota
			// failure rolls back its lease and binding with the reservation, and all
			// non-CLAIMED outcomes keep the existing recovery protocol without reserving.
			const reserved = input.storageReservation
				? await reserveGenerationOutputStorage(
						input.storageReservation,
						{ id: assetId, ownerType: "USER", ownerId, outputTransferLeaseExpiresAt },
						tx,
					)
				: undefined;
			return {
				outcome: "CLAIMED",
				asset: asset
					? outputTransferAsset(asset)
					: {
							id: assetId,
							objectKey,
							mimeType,
							status: "VERIFYING",
							byteSize: 0n,
							checksum: null,
							storageEtag: null,
							storageVersionId: null,
							finalizedAt: null,
						},
				freshAsset,
				...(reserved ? { reservedStorageBytes: reserved.bytes } : {}),
				transferToken,
				stagingObjectKey,
				promotionMultipartUploadId: null,
			};
		},
		freshRead,
	);
}

export async function recordGenerationOutputPromotionMultipartTransaction(
	input: {
		assetId: string;
		ownerId: string;
		transferToken: string;
		multipartUploadId: string;
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<{ multipartUploadId: string }> {
	if (!input.multipartUploadId)
		throw new Error("Generation output promotion multipart ID is required");
	return runUploadTransaction(getRequestSqlDatabase(client), async (tx) => {
		await lockMediaAssetGenerationBindings([input.assetId], tx);
		const { asset, now, staging } = await ownedTransfer(input, tx);
		if (!staging) throw new Error("GENERATION_OUTPUT_TRANSFER_NOT_OWNED");
		if (asset.outputPromotionMultipartUploadId) {
			if (asset.outputPromotionMultipartUploadId === input.multipartUploadId) {
				return { multipartUploadId: asset.outputPromotionMultipartUploadId };
			}
			throw new Error("GENERATION_OUTPUT_PROMOTION_MULTIPART_ALREADY_RECORDED");
		}
		const recorded =
			await tx.$executeRaw`UPDATE media_asset SET "outputPromotionMultipartUploadId"=${input.multipartUploadId},"updatedAt"=clock_timestamp()
			WHERE id=${asset.id} AND status='VERIFYING' AND "outputTransferToken"=${input.transferToken}
			AND "outputTransferLeaseExpiresAt">${now} AND "outputPromotionMultipartUploadId" IS NULL`;
		if (recorded !== 1) throw new Error("GENERATION_OUTPUT_TRANSFER_CHANGED_CONCURRENTLY");
		return { multipartUploadId: input.multipartUploadId };
	});
}

/**
 * Reserves aggregate owner storage before the caller can promote a staged
 * provider output to its durable final key. The owner advisory lock is shared
 * with upload and generation admission so concurrent writers cannot each
 * observe capacity that only one of them may consume.
 */
export async function reserveGenerationOutputStorageTransaction(
	input: {
		assetId: string;
		ownerId: string;
		transferToken: string;
		bytes: bigint;
		maximumStorageBytes: bigint;
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<{ outcome: "RESERVED" | "STALE"; bytes: bigint }> {
	assertGenerationOutputStorageInput(input);
	const freshRead = isStorageFreshReadEnabled();
	return runUploadTransaction(
		getRequestSqlDatabase(client),
		async (tx) => {
			await lockUserStorageAndBinding(input.assetId, [input.ownerId], tx);
			const { asset, now, staging } = await ownedTransfer(input, tx);
			if (!staging) return { outcome: "STALE", bytes: 0n };
			if (asset.retentionClass === "GUEST_TRIAL" && asset.deleteAfter && asset.deleteAfter <= now) {
				throw new Error("GENERATION_OUTPUT_GUEST_RETENTION_EXPIRED");
			}

			return reserveGenerationOutputStorage(input, asset, tx);
		},
		freshRead,
	);
}

function assertGenerationOutputStorageInput(input: { bytes: bigint; maximumStorageBytes: bigint }) {
	if (input.bytes <= 0n) throw new Error("Generation output storage bytes must be positive");
	if (input.maximumStorageBytes <= 0n) {
		throw new Error("Generation output storage quota must be positive");
	}
}

/** Caller owns the owner fence, asset binding and a live conditional transfer claim. */
export async function reserveGenerationOutputStorage(
	input: { bytes: bigint; maximumStorageBytes: bigint },
	asset: {
		id: string;
		ownerType: "USER" | "ORGANIZATION";
		ownerId: string;
		outputTransferLeaseExpiresAt: Date | null;
	},
	tx: SqlExecutor,
): Promise<{ outcome: "RESERVED"; bytes: bigint }> {
	const expiresAt = asset.outputTransferLeaseExpiresAt;
	if (!expiresAt) throw new Error("GENERATION_OUTPUT_TRANSFER_STATE_INCOMPLETE");
	const referenceKey = generationOutputStorageReferenceKey(asset.id);
	assertGenerationOutputStorageInput(input);
	const { activeBytes, reserved, unlimited } = await readImageOutputUsage(asset, referenceKey, tx);
	const bytes = activeBytes > input.bytes ? activeBytes : input.bytes;
	// Only a current upgrade can change the answer above the free cap.
	if (
		!unlimited &&
		reserved + bytes > input.maximumStorageBytes &&
		(await effectiveMediaStorageLimit(asset, input.maximumStorageBytes, tx)) !== null
	)
		throw new GenerationOutputStorageError();

	const written = await tx.$executeRaw`
		INSERT INTO storage_usage_reservation (id,"ownerType","ownerId",bytes,status,"referenceKey","expiresAt")
		VALUES(gen_random_uuid()::text,${asset.ownerType}::"OwnerType",${asset.ownerId},${bytes},'ACTIVE',${referenceKey},${expiresAt})
		ON CONFLICT ("referenceKey") DO UPDATE SET bytes=EXCLUDED.bytes,status='ACTIVE',
			"expiresAt"=EXCLUDED."expiresAt","releasedAt"=NULL
		WHERE storage_usage_reservation."ownerType"=EXCLUDED."ownerType"
			AND storage_usage_reservation."ownerId"=EXCLUDED."ownerId" AND storage_usage_reservation.status<>'COMMITTED'`;
	if (written !== 1) throw new Error("GENERATION_OUTPUT_STORAGE_RESERVATION_CHANGED_CONCURRENTLY");
	return { outcome: "RESERVED", bytes };
}

export async function completeGenerationOutputTransferTransaction(
	input: {
		assetId: string;
		ownerId: string;
		transferToken: string;
		bytes: bigint;
		checksum: string;
		storageEtag: string | null;
		storageVersionId: string | null;
		deferOutputReview?: boolean;
		directWrite: boolean;
		/** The watermark writer returns only after physical deletion of the clean staging object. */
		guestWatermark?: {
			version: string;
			deleteAfter: Date;
		};
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<{
	outcome: "COMPLETED" | "STALE";
	asset: GenerationOutputTransferAsset;
	outputReviewEventId?: string;
}> {
	if (input.bytes <= 0n || !/^[a-f0-9]{64}$/i.test(input.checksum)) {
		throw new Error("Generation output transfer identity is invalid");
	}
	const freshRead = isStorageFreshReadEnabled();
	return runUploadTransaction(
		getRequestSqlDatabase(client),
		async (tx) => {
			await lockUserStorageAndBinding(input.assetId, [input.ownerId], tx);
			const { asset, now, staging } = await ownedTransfer(input, tx);
			if (!staging) return { outcome: "STALE", asset: outputTransferAsset(asset) };
			const guestAsset = asset.retentionClass === "GUEST_TRIAL";
			if (guestAsset && asset.deleteAfter && asset.deleteAfter <= now) {
				throw new Error("GENERATION_OUTPUT_GUEST_RETENTION_EXPIRED");
			}
			if (
				(guestAsset &&
					(!asset.deleteAfter ||
						!input.guestWatermark ||
						!input.guestWatermark.version ||
						input.guestWatermark.deleteAfter.getTime() !== asset.deleteAfter.getTime())) ||
				(!guestAsset && input.guestWatermark) ||
				(input.directWrite && guestAsset)
			) {
				throw new Error("GENERATION_OUTPUT_GUEST_WATERMARK_INVALID");
			}
			const referenceKey = generationOutputStorageReferenceKey(asset.id);
			if (input.directWrite && asset.outputPromotionMultipartUploadId)
				throw new Error("GENERATION_OUTPUT_TRANSFER_STATE_INCOMPLETE");
			// Staged promotion leaves this token's object behind. A direct write never
			// creates it. The guest writer has already confirmed its physical deletion.
			const events: TransferEvent[] = [];
			if (!input.directWrite && !guestAsset)
				events.push(stagingDeletion(asset.id, staging, input.transferToken));
			if (input.deferOutputReview) events.push(...reviewEvents(asset, now));
			const watermark = input.guestWatermark?.version ?? null;
			const [result] = await tx.$queryRaw<
				Array<{ completed: boolean; committed: boolean; reviewId: string | null }>
			>`
			WITH completed AS (
				UPDATE media_asset SET "byteSize"=${input.bytes},checksum=${input.checksum},
					"storageEtag"=${input.storageEtag},"storageVersionId"=${input.storageVersionId},"finalizedAt"=${now},
					"watermarkVersion"=COALESCE(${watermark}::text,"watermarkVersion"),
					"watermarkedAt"=CASE WHEN ${guestAsset} THEN ${now} ELSE "watermarkedAt" END,
					"cleanStagingDeletedAt"=CASE WHEN ${guestAsset} THEN ${now} ELSE "cleanStagingDeletedAt" END,
					"outputTransferToken"=NULL,"outputTransferLeaseExpiresAt"=NULL,"outputStagingObjectKey"=NULL,
					"outputPromotionMultipartUploadId"=NULL,"updatedAt"=clock_timestamp()
				WHERE id=${asset.id} AND status='VERIFYING' AND "outputTransferToken"=${input.transferToken}
					AND "outputTransferLeaseExpiresAt">${now} AND "outputStagingObjectKey"=${staging}
					AND "deletedAt" IS NULL AND ("deleteAfter" IS NULL OR "deleteAfter">${now}) RETURNING id
			), committed AS (
				UPDATE storage_usage_reservation SET bytes=${input.bytes}, status='COMMITTED',"expiresAt"=${now},"releasedAt"=NULL
				WHERE "referenceKey"=${referenceKey} AND "ownerType"='USER' AND "ownerId"=${input.ownerId}
					AND status='ACTIVE' AND bytes>=${input.bytes} AND EXISTS (SELECT 1 FROM completed) RETURNING id
			), bound AS (
				UPDATE generation_job_asset SET "assetChecksum"=${input.checksum} FROM completed
				WHERE "assetId"=completed.id AND role='OUTPUT'
			), queued AS (${queueSql(events)})
			SELECT EXISTS (SELECT 1 FROM completed) AS completed, EXISTS (SELECT 1 FROM committed) AS committed,
				(SELECT id FROM queued WHERE "eventType"='MEDIA_ASSET_VERIFY') AS "reviewId"`;
			if (!result?.completed) return { outcome: "STALE", asset: outputTransferAsset(asset) };
			if (!result.committed) throw new Error("GENERATION_OUTPUT_STORAGE_RESERVATION_INSUFFICIENT");
			const outputReviewEventId = result.reviewId ?? (await existingReview(asset.id, events, tx));
			return {
				outcome: "COMPLETED",
				...(outputReviewEventId ? { outputReviewEventId } : {}),
				asset: {
					...outputTransferAsset(asset),
					byteSize: input.bytes,
					checksum: input.checksum,
					storageEtag: input.storageEtag,
					storageVersionId: input.storageVersionId,
					finalizedAt: now,
				},
			};
		},
		freshRead,
	);
}

/**
 * Fails one claimed provider-output transfer without allowing an expired actor
 * to terminalize a newer owner. Cleanup is queued from the same fenced state
 * transition. Only the active token may schedule final/staging deletion and an
 * exact multipart abort; cleanup releases storage accounting after physical
 * deletion succeeds.
 */
export async function failGenerationOutputTransferTransaction(
	input: {
		assetId: string;
		ownerId: string;
		transferToken: string;
		errorCode: string;
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<{ outcome: "FAILED" | "STALE"; asset: GenerationOutputTransferAsset }> {
	if (!input.errorCode.trim()) throw new Error("Generation output transfer error code is required");
	return runUploadTransaction(getRequestSqlDatabase(client), async (tx) => {
		await lockMediaAssetGenerationBindings([input.assetId], tx);
		const { asset, now, staging } = await ownedTransfer(input, tx);
		if (!staging) return { outcome: "STALE", asset: outputTransferAsset(asset) };
		const changed = await tx.$executeRaw`
			UPDATE media_asset SET status='VERIFICATION_FAILED',"verificationLastErrorCode"=${input.errorCode},
				"verificationExhaustedAt"=${now},"verificationNextAttemptAt"=NULL,
				"outputTransferToken"=NULL,"outputTransferLeaseExpiresAt"=NULL,"outputStagingObjectKey"=NULL,
				"outputPromotionMultipartUploadId"=NULL,"updatedAt"=clock_timestamp()
			WHERE id=${asset.id} AND status='VERIFYING' AND "outputTransferToken"=${input.transferToken}
				AND "outputTransferLeaseExpiresAt">${now}`;
		if (changed !== 1) return { outcome: "STALE", asset: outputTransferAsset(asset) };
		await enqueueTransferEvents(
			asset.id,
			cleanupEvents(asset, input.transferToken, staging, true),
			tx,
		);
		return {
			outcome: "FAILED",
			asset: { ...outputTransferAsset(asset), status: "VERIFICATION_FAILED" },
		};
	});
}
function assertGenerationOutputTransferAssetMatches(
	asset: TransferRow,
	input: ClaimGenerationOutputTransferInput,
): void {
	const matches =
		asset.ownerType === "USER" &&
		asset.ownerId === input.ownerId &&
		asset.kind === "OUTPUT" &&
		asset.objectKey === input.objectKey &&
		asset.mimeType === input.mimeType &&
		asset.sourceUrl === input.sourceUrl &&
		(input.guest
			? asset.retentionClass === "GUEST_TRIAL" &&
				asset.deleteAfter?.getTime() === input.guest.deleteAfter.getTime() &&
				(!asset.finalizedAt ||
					(Boolean(asset.watermarkVersion) &&
						Boolean(asset.watermarkedAt) &&
						Boolean(asset.cleanStagingDeletedAt)))
			: asset.retentionClass === "ACCOUNT" && asset.deleteAfter === null);
	if (!matches) throw new Error("GENERATION_OUTPUT_ASSET_CONFLICT");
}

function createGenerationOutputStagingObjectKey(
	input: ClaimGenerationOutputTransferInput,
	transferToken: string,
): string {
	const stagingObjectKey = input.createStagingObjectKey(transferToken);
	if (!stagingObjectKey || stagingObjectKey === input.objectKey) {
		throw new Error("Generation output staging key must differ from final asset key");
	}
	return stagingObjectKey;
}

function outputTransferAsset(asset: GenerationOutputTransferAsset): GenerationOutputTransferAsset {
	return {
		id: asset.id,
		status: asset.status,
		objectKey: asset.objectKey,
		mimeType: asset.mimeType,
		byteSize: asset.byteSize,
		checksum: asset.checksum,
		storageEtag: asset.storageEtag,
		storageVersionId: asset.storageVersionId,
		finalizedAt: asset.finalizedAt,
	};
}

type TransferEvent = {
	eventType: "MEDIA_ASSET_VERIFY" | "MEDIA_OBJECT_DELETE" | "MEDIA_UPLOAD_CLEANUP";
	dedupeKey: string;
	payload: Record<string, unknown>;
	availableAt?: Date;
};
function reviewEvents(asset: TransferRow, now: Date): TransferEvent[] {
	if (!asset.mimeType.startsWith("image/")) return [];
	return [
		{
			eventType: "MEDIA_ASSET_VERIFY",
			dedupeKey: `media-asset-verify:${asset.id}:g${Math.max(asset.verificationGeneration, 1)}:poll`,
			payload: {
				assetId: asset.id,
				originalDueAt: now.getTime(),
				...(["image/gif", "image/svg+xml"].includes(asset.mimeType)
					? { requiresGeneratedImageProcessing: true }
					: {}),
			},
			availableAt: now,
		},
	];
}
function stagingDeletion(assetId: string, objectKey: string, token: string): TransferEvent {
	return {
		eventType: "MEDIA_OBJECT_DELETE",
		dedupeKey: `generation-output-staging-delete:${assetId}:${token}`,
		payload: { assetId, objectKey },
	};
}
function cleanupEvents(asset: TransferRow, token: string, staging: string, terminal: boolean) {
	const { id: assetId, objectKey, outputPromotionMultipartUploadId: multipartUploadId } = asset;
	const events: TransferEvent[] = [
		terminal
			? {
					eventType: "MEDIA_OBJECT_DELETE",
					dedupeKey: `generation-output-terminal-delete:${assetId}:${token}`,
					payload: {
						assetId,
						objectKey,
						cleanupObjectKeys: [staging],
						storageReservationReferenceKey: generationOutputStorageReferenceKey(assetId),
					},
				}
			: stagingDeletion(assetId, staging, token),
	];
	if (multipartUploadId)
		events.push({
			eventType: "MEDIA_UPLOAD_CLEANUP",
			dedupeKey: `generation-output-promotion-abort:${assetId}:${token}`,
			payload: { assetId, objectKey, multipartUploadId, promotionAbortOnly: true },
		});
	return events;
}

// Consumed by both the completion CAS and recovery. A duplicate never moves the
// committed due time or steals a receipt already owned by a review worker.
function queueSql(events: TransferEvent[]) {
	return Prisma.sql`INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload,"availableAt")
		SELECT gen_random_uuid()::text,e."eventType",'MEDIA_ASSET',c.id,e."dedupeKey",e.payload,COALESCE(e."availableAt",clock_timestamp())
		FROM completed c CROSS JOIN jsonb_to_recordset(${JSON.stringify(events)}::jsonb)
			AS e("eventType" text,"dedupeKey" text,payload jsonb,"availableAt" timestamptz)
		ON CONFLICT ("dedupeKey") DO NOTHING RETURNING id,"eventType"`;
}

async function existingReview(assetId: string, events: TransferEvent[], tx: SqlExecutor) {
	const review = events.find((e) => e.eventType === "MEDIA_ASSET_VERIFY");
	if (!review) return;
	const [row] = await tx.$queryRaw<Array<{ id: string }>>`
		SELECT id FROM outbox_event WHERE "dedupeKey"=${review.dedupeKey} AND "eventType"='MEDIA_ASSET_VERIFY'
			AND "aggregateType"='MEDIA_ASSET' AND "aggregateId"=${assetId} AND payload->>'assetId'=${assetId}`;
	if (!row) throw new Error("GENERATION_OUTPUT_EVENT_CONFLICT");
	return row.id;
}

async function enqueueTransferEvents(assetId: string, events: TransferEvent[], tx: SqlExecutor) {
	if (!events.length) return;
	const queued = await tx.$queryRaw<Array<{ id: string; eventType: string }>>`
		WITH completed AS (SELECT ${assetId}::text AS id) ${queueSql(events)}`;
	return (
		queued.find((e) => e.eventType === "MEDIA_ASSET_VERIFY")?.id ??
		existingReview(assetId, events, tx)
	);
}
