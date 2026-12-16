import { Prisma } from "#prisma-runtime-client";

import {
	lockMediaAssetGenerationBindings,
	LIVE_GENERATION_JOB_STATUSES,
} from "./asset-binding-locks";
import {
	isSourceTemplateMaterialObjectKey,
	sourceTemplateMaterialFilter,
} from "./source-template-material-retention";
import { lockOwnerStorageUsage } from "./storage-usage-locks";
import { runSerializable, type MediaTransactionClient } from "./types";

const ENGINE = "video-workflow-v1";
const DAY = 86_400_000;
const OUTPUT_ORPHAN_AGE = 30 * DAY;
const WRITE_GRACE = 600_000;
const TERMINAL = ["READY", "FAILED", "REJECTED"];

/** An explicit delivery deadline always wins over the orphan-age fallback. */
function outputRetentionDue(now: Date): Prisma.MediaAssetWhereInput {
	return {
		kind: "OUTPUT",
		OR: [
			{ deleteAfter: { lte: now } },
			{
				deleteAfter: null,
				status: { not: "READY" },
				createdAt: { lte: new Date(now.getTime() - OUTPUT_ORPHAN_AGE) },
				// Missing retention on delivered content needs repair, not guessed expiry.
				jobBindings: {
					none: {
						role: "OUTPUT",
						job: { OR: [{ status: "SUCCEEDED" }, { videoExecution: { stage: "READY" } }] },
					},
				},
			},
		],
	};
}

export interface VideoResourceCleanup {
	assetId: string;
	objectKeys: string[];
	multipart: Array<{ objectKey: string; uploadId: string }>;
	sessionIds: string[];
}

/** Bounded engine-indexed orphan selection; execution and accounting are never advanced here. */
export async function listVideoResourceCleanupCandidates(
	input: { limit: number; now: Date },
	db: MediaTransactionClient,
) {
	return db.mediaAsset.findMany({
		where: {
			verificationEngine: ENGINE,
			videoCleanupCompletedAt: null,
			NOT: sourceTemplateMaterialFilter,
			templateScenes: {
				none: {
					OR: [
						{ sceneSubmissionUncertain: true },
						{
							sceneState: {
								in: ["SUBMITTING", "SUBMISSION_UNCERTAIN", "GENERATING", "NEEDS_REVIEW"],
							},
						},
						{ job: { videoExecution: { stage: { notIn: ["READY", "FAILED", "REJECTED"] } } } },
					],
				},
			},
			jobBindings: {
				none: {
					job: {
						OR: [
							{ status: { in: [...LIVE_GENERATION_JOB_STATUSES] } },
							{ videoExecution: { stage: { notIn: ["READY", "FAILED", "REJECTED"] } } },
							{
								attempts: {
									some: {
										OR: [
											{ uncertainSubmission: true },
											{ status: { in: ["SUBMISSION_UNCERTAIN", "NEEDS_RECONCILIATION"] } },
										],
									},
								},
							},
						],
					},
				},
			},
			OR: [
				{ deletedAt: { not: null } },
				{
					kind: "INPUT",
					jobBindings: { none: {} },
					AND: [{ OR: [{ templateScenes: { none: {} } }, { deleteAfter: { lte: input.now } }] }],
					OR: [
						{ deleteAfter: { lte: input.now } },
						{ createdAt: { lte: new Date(input.now.getTime() - DAY) } },
						{
							uploadSessions: {
								some: {
									status: { in: ["PENDING", "FINALIZING", "ABORTED", "EXPIRED"] },
									expiresAt: { lte: new Date(input.now.getTime() - WRITE_GRACE) },
								},
							},
						},
					],
				},
				outputRetentionDue(input.now),
			],
		},
		select: { id: true },
		orderBy: [{ createdAt: "asc" }, { id: "asc" }],
		take: Math.min(100, Math.max(1, input.limit)),
	});
}

/** Tombstone under the exact binding lock used by admission before any physical deletion. */
export async function claimVideoResourceCleanup(
	assetId: string,
	now: Date,
	db: MediaTransactionClient,
): Promise<VideoResourceCleanup | null> {
	const owner = await db.mediaAsset.findFirst({
		where: { id: assetId, verificationEngine: ENGINE },
		select: { ownerType: true, ownerId: true },
	});
	if (!owner) return null;
	return runSerializable(db, async (tx) => {
		await lockOwnerStorageUsage(owner, tx);
		await lockMediaAssetGenerationBindings([assetId], tx);
		const asset = await tx.mediaAsset.findFirst({
			where: {
				id: assetId,
				verificationEngine: ENGINE,
				videoCleanupCompletedAt: null,
				// Revalidate the exact candidate deadline under owner and binding locks.
				OR: [{ kind: { not: "OUTPUT" } }, { deletedAt: { not: null } }, outputRetentionDue(now)],
			},
			include: {
				uploadSessions: true,
				templateScenes: { include: { job: { include: { videoExecution: true } } } },
				jobBindings: {
					include: {
						job: {
							include: {
								videoExecution: true,
								attempts: { select: { uncertainSubmission: true, status: true } },
							},
						},
					},
				},
			},
		});
		if (!asset) return null;
		// Recheck stale candidates under the same lock, including old tombstones.
		if (asset.kind === "INPUT" && isSourceTemplateMaterialObjectKey(asset.objectKey)) return null;
		if (
			asset.templateScenes.some(
				(scene) =>
					scene.sceneSubmissionUncertain ||
					["SUBMITTING", "SUBMISSION_UNCERTAIN", "GENERATING", "NEEDS_REVIEW"].includes(
						scene.sceneState,
					) ||
					!TERMINAL.includes(scene.job.videoExecution?.stage ?? ""),
			)
		)
			return null;
		if (
			asset.jobBindings.some(
				({ job }) =>
					(LIVE_GENERATION_JOB_STATUSES as readonly string[]).includes(job.status) ||
					(job.videoExecution && !TERMINAL.includes(job.videoExecution.stage)) ||
					job.attempts.some(
						(a) =>
							a.uncertainSubmission ||
							a.status === "NEEDS_RECONCILIATION" ||
							a.status === "SUBMISSION_UNCERTAIN",
					),
			)
		)
			return null;
		if (asset.outputTransferLeaseExpiresAt && asset.outputTransferLeaseExpiresAt > now) return null;
		if (asset.verificationLeasedUntil && asset.verificationLeasedUntil > now) return null;
		const openUploads = asset.uploadSessions.filter(
			(s) => s.status === "PENDING" || s.status === "FINALIZING",
		);
		if (
			openUploads.some(
				(s) =>
					s.expiresAt.getTime() + WRITE_GRACE > now.getTime() ||
					(s.finalizationLeaseExpiresAt && s.finalizationLeaseExpiresAt > now),
			)
		)
			return null;
		const expiredUpload = asset.uploadSessions.some(
			(s) => s.status !== "COMPLETED" && s.expiresAt.getTime() + WRITE_GRACE <= now.getTime(),
		);
		const due =
			asset.deletedAt ||
			(asset.kind === "INPUT" &&
				asset.jobBindings.length === 0 &&
				(asset.templateScenes.length
					? !!(asset.deleteAfter && asset.deleteAfter <= now)
					: expiredUpload ||
						(asset.deleteAfter && asset.deleteAfter <= now) ||
						asset.createdAt.getTime() + DAY <= now.getTime())) ||
			// The locked read already applied outputRetentionDue to non-tombstoned outputs.
			asset.kind === "OUTPUT";
		if (!due) return null;
		const originalKey = asset.objectKey.endsWith(".template-input.png")
			? asset.objectKey.slice(0, -".template-input.png".length)
			: asset.objectKey.endsWith(".video-input.png")
				? asset.objectKey.slice(0, -".video-input.png".length)
				: asset.objectKey;
		const objectKeys = [
			...new Set(
				[
					asset.objectKey,
					...(asset.objectKey.endsWith(".template-source")
						? [`${asset.objectKey}.template-input.png`]
						: []),
					originalKey,
					asset.outputStagingObjectKey,
					...asset.uploadSessions.map((s) => s.stagingObjectKey),
				].filter((key): key is string => Boolean(key)),
			),
		];
		const multipart: VideoResourceCleanup["multipart"] = [];
		if (asset.outputPromotionMultipartUploadId)
			multipart.push({
				objectKey: asset.objectKey,
				uploadId: asset.outputPromotionMultipartUploadId,
			});
		for (const session of asset.uploadSessions) {
			if (session.multipartUploadId && session.stagingObjectKey)
				multipart.push({
					objectKey: session.stagingObjectKey,
					uploadId: session.multipartUploadId,
				});
			if (session.promotionMultipartUploadId)
				multipart.push({ objectKey: originalKey, uploadId: session.promotionMultipartUploadId });
		}
		await tx.mediaAsset.update({
			where: { id: asset.id },
			data: { status: "DELETED", deletedAt: asset.deletedAt ?? now },
		});
		if (openUploads.length) {
			// Consume the exact staged write markers with the terminal transition.
			// A stale claim must roll back the tombstone and every session together.
			const expired = await tx.mediaUploadSession.updateMany({
				where: {
					assetId,
					OR: openUploads.map((s) => ({
						id: s.id,
						status: s.status,
						stagingObjectKey: s.stagingObjectKey,
						stagedTerminalizationToken: s.stagedTerminalizationToken,
						finalizationToken: s.finalizationToken,
						expiresAt: s.expiresAt,
						finalizationLeaseExpiresAt: s.finalizationLeaseExpiresAt,
					})),
				},
				data: {
					status: "EXPIRED",
					stagedTerminalizationToken: null,
					finalizationToken: null,
					finalizationLeaseExpiresAt: null,
				},
			});
			if (expired.count !== openUploads.length) throw new Error("VIDEO_UPLOAD_CLEANUP_CONFLICT");
		}
		return { assetId, objectKeys, multipart, sessionIds: asset.uploadSessions.map((s) => s.id) };
	});
}

/** Release bytes only after every physical object/multipart operation succeeded. */
export async function completeVideoResourceCleanup(
	claim: VideoResourceCleanup,
	now: Date,
	db: MediaTransactionClient,
) {
	return runSerializable(db, async (tx) => {
		const asset = await tx.mediaAsset.findFirst({
			where: {
				id: claim.assetId,
				verificationEngine: ENGINE,
				status: "DELETED",
				deletedAt: { not: null },
			},
			include: {
				templateScenes: { select: { jobId: true } },
				jobBindings: {
					where: { role: "OUTPUT", job: { executionEngine: ENGINE } },
					select: { jobId: true },
				},
			},
		});
		if (!asset || asset.videoCleanupCompletedAt) return;
		await lockOwnerStorageUsage({ ownerType: asset.ownerType, ownerId: asset.ownerId }, tx);
		await tx.storageUsageReservation.updateMany({
			where: {
				ownerType: asset.ownerType,
				ownerId: asset.ownerId,
				referenceKey: {
					in: [
						`generation-output:${asset.id}`,
						`video-output:${asset.id}`,
						...asset.templateScenes.map(({ jobId }) => `video-template-scene:${jobId}`),
						...(asset.kind === "OUTPUT"
							? asset.jobBindings.map(({ jobId }) => `video-output:${jobId}`)
							: []),
						...claim.sessionIds.map((id) => `media-upload:${id}`),
					],
				},
				status: { in: ["ACTIVE", "COMMITTED"] },
			},
			data: { status: "RELEASED", releasedAt: now },
		});
		await tx.mediaAsset.update({
			where: { id: asset.id },
			data: {
				videoCleanupCompletedAt: now,
				outputTransferToken: null,
				outputTransferLeaseExpiresAt: null,
				outputPromotionMultipartUploadId: null,
				outputStagingObjectKey: null,
			},
		});
		await tx.auditLog.create({
			data: {
				action: "VIDEO_RESOURCE_CLEANUP_COMPLETED",
				targetType: "MEDIA_ASSET",
				targetId: asset.id,
				metadata: { objects: claim.objectKeys.length, multipart: claim.multipart.length },
			},
		});
	});
}

// Normalization can finish after the staging file is gone. The minute probe
// and the cleanup batch must both notice that outstanding source.
function stagingCandidates(due: Date | Prisma.Sql) {
	return Prisma.sql`
  SELECT s."id" AS "sessionId", s."assetId", s."stagingObjectKey" AS "stagingKey",
   CASE WHEN a."objectKey" LIKE '%.template-input.png' AND r."bytes" > a."byteSize"
    THEN left(a."objectKey", length(a."objectKey")-length('.template-input.png'))
    WHEN a."objectKey" LIKE '%.video-input.png' AND r."bytes" > a."byteSize"
    THEN left(a."objectKey", length(a."objectKey")-length('.video-input.png')) ELSE NULL END AS "sourceKey"
  FROM "media_upload_session" s
  JOIN "media_asset" a ON a."id"=s."assetId"
  LEFT JOIN "storage_usage_reservation" r ON r."referenceKey"='media-upload:'||s."id" AND r."status"='COMMITTED'
  WHERE s."status"='COMPLETED' AND s."completedAt" <= ${due}
   AND a."verificationEngine"='video-workflow-v1' AND a."deletedAt" IS NULL
   AND (s."stagingObjectKey" IS NOT NULL OR ((a."objectKey" LIKE '%.video-input.png' OR a."objectKey" LIKE '%.template-input.png') AND r."bytes" > a."byteSize"))`;
}

/** May overestimate work. The locked claim still checks active jobs, uncertain
 * submissions, leases and ownership before allowing any deletion. */
export function pendingVideoCleanup() {
	const before = (ms: number) => Prisma.sql`tick."now" - ${ms} * interval '1 millisecond'`;
	const expiredUpload = Prisma.sql`EXISTS (
		SELECT 1 FROM media_upload_session s WHERE s."assetId"=a.id
			AND s.status IN ('PENDING','FINALIZING','ABORTED','EXPIRED')
			AND s."expiresAt" <= ${before(WRITE_GRACE)})`;
	const input = Prisma.sql`a.kind='INPUT'
		AND NOT (a."objectKey" LIKE 'users/%' AND strpos(a."objectKey", '/source-templates/') > 0)
		AND NOT EXISTS (SELECT 1 FROM generation_job_asset b WHERE b."assetId"=a.id)
		AND (a."deleteAfter" <= tick."now" OR (
			NOT EXISTS (SELECT 1 FROM video_template_execution v WHERE v."sceneAssetId"=a.id)
			AND (a."createdAt" <= ${before(DAY)} OR ${expiredUpload})))`;
	const output = Prisma.sql`a.kind='OUTPUT' AND (a."deleteAfter" <= tick."now" OR
		(a."deleteAfter" IS NULL AND a.status <> 'READY' AND a."createdAt" <= ${before(OUTPUT_ORPHAN_AGE)}))`;
	return Prisma.sql`EXISTS (SELECT 1 FROM tick WHERE
		EXISTS (${stagingCandidates(before(WRITE_GRACE))})
		OR EXISTS (SELECT 1 FROM media_asset a
			WHERE a."verificationEngine"='video-workflow-v1' AND a."videoCleanupCompletedAt" IS NULL
			AND (a."deletedAt" IS NOT NULL OR (${input}) OR (${output}))))`;
}

export async function listVideoStagingCleanup(
	input: { limit: number; now: Date },
	db: MediaTransactionClient,
) {
	const due = new Date(input.now.getTime() - WRITE_GRACE);
	const limit = Math.min(100, Math.max(1, input.limit));
	return db.$queryRaw<
		Array<{
			sessionId: string;
			assetId: string;
			stagingKey: string | null;
			sourceKey: string | null;
		}>
	>(Prisma.sql`${stagingCandidates(due)} ORDER BY s."completedAt", s."id" LIMIT ${limit}`);
}

export async function completeVideoStagingCleanup(
	input: { sessionId: string; stagingKey: string | null; sourceKey: string | null },
	db: MediaTransactionClient,
) {
	return runSerializable(db, async (tx) => {
		const session = await tx.mediaUploadSession.findFirst({
			where: {
				id: input.sessionId,
				status: "COMPLETED",
				stagingObjectKey: input.stagingKey,
				asset: { verificationEngine: ENGINE, deletedAt: null },
			},
			include: { asset: true },
		});
		if (!session) return;
		await lockOwnerStorageUsage(
			{ ownerType: session.asset.ownerType, ownerId: session.asset.ownerId },
			tx,
		);
		await tx.mediaUploadSession.update({
			where: { id: session.id },
			data: { stagingObjectKey: null },
		});
		if (
			input.sourceKey &&
			(session.asset.objectKey === `${input.sourceKey}.video-input.png` ||
				session.asset.objectKey === `${input.sourceKey}.template-input.png`)
		)
			await tx.storageUsageReservation.updateMany({
				where: { referenceKey: `media-upload:${session.id}`, status: "COMMITTED" },
				data: { bytes: session.asset.byteSize },
			});
		if (input.stagingKey)
			await tx.outboxEvent.updateMany({
				where: {
					eventType: "MEDIA_UPLOAD_CLEANUP",
					aggregateId: session.assetId,
					status: "PENDING",
					payload: { path: ["objectKey"], equals: input.stagingKey },
				},
				data: { status: "PROCESSED", processedAt: new Date() },
			});
	});
}
