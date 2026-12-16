import { randomUUID } from "node:crypto";

import { db } from "@repo/database/client";
import {
	claimMediaUploadSessionFinalizationTransaction,
	clearMediaUploadPromotionMultipartTransaction,
	completeMediaUploadSessionTransaction,
	MediaUploadSessionExpiredError,
	recordMediaUploadPromotionMultipartTransaction,
	renewMediaUploadSessionFinalizationLeaseTransaction,
} from "@repo/database/media-assets";
import {
	abortMultipartUpload,
	completeMultipartUpload,
	deleteObject,
	listMultipartUploads,
	MediaValidationError,
	promoteStagedObject,
} from "@repo/storage";
import { deferOrWait } from "@repo/utils/request-lifecycle";
import { z } from "zod";

import { requireOwnedUploadSession } from "../media/lib/asset-authorization";
import { validateMultipartCompletionParts } from "../media/lib/upload-parts";
import { terminalizeDeterministicFinalizationFailure } from "../media/lib/upload-review";

const MULTIPART_PART_SIZE = 8 * 1024 * 1024;
const multipartPartsSchema = z
	.array(z.object({ partNumber: z.number().int().positive(), etag: z.string().min(1) }))
	.min(1);

export async function sealVideoUpload(
	input: { sessionId: string },
	ownerId: string,
	kind: "video" | "video-template",
) {
	const session = await requireOwnedUploadSession(input.sessionId, ownerId);
	if (session.asset.verificationEngine !== "video-workflow-v1")
		throw new Error("UPLOAD_ENGINE_MISMATCH");
	if (
		session.asset.kind !== "INPUT" ||
		(kind === "video-template" &&
			!session.asset.objectKey.endsWith(".template-source") &&
			!session.asset.objectKey.endsWith(".template-source.template-input.png"))
	)
		throw new Error("VIDEO_UPLOAD_NOT_FOUND");
	if (session.status === "COMPLETED") return;
	if (!["PENDING", "FINALIZING"].includes(session.status)) {
		throw new Error("Upload session is not pending");
	}
	if (session.status === "PENDING" && session.multipartUploadId)
		throw new Error("VIDEO_UPLOAD_NOT_FOUND");

	const claimed = await claimMediaUploadSessionFinalizationTransaction(
		{
			sessionId: session.id,
			ownerId,
		},
		db,
	).catch(async (error: unknown) => {
		if (error instanceof MediaUploadSessionExpiredError && session.status === "PENDING") {
			await cleanExpiredStaging(session);
		}
		throw error;
	});
	if (claimed.outcome === "COMPLETED") return;
	if (claimed.outcome === "IN_PROGRESS") {
		throw new Error("Upload session finalization is in progress");
	}

	const staging = { bucket: "media" as const, key: claimed.stagingObjectKey };
	const final = { bucket: "media" as const, key: claimed.asset.objectKey };
	let promoted: Awaited<ReturnType<typeof promoteStagedObject>>;
	let promotion =
		claimed.promotionMultipartUploadId && claimed.promotionToken
			? {
					multipartUploadId: claimed.promotionMultipartUploadId,
					promotionToken: claimed.promotionToken,
				}
			: undefined;
	let retriedMissingPromotionMultipart = false;
	try {
		if (claimed.multipartUploadId) {
			const parts = storedMultipartParts(claimed.finalizationParts);
			validateMultipartCompletionParts(parts, Number(session.expectedBytes), MULTIPART_PART_SIZE);
			try {
				await completeMultipartUpload({ ...staging, uploadId: claimed.multipartUploadId, parts });
			} catch (error) {
				if (!isNoSuchUpload(error)) throw error;
			}
		}

		const cleanupStaleMultipart = () =>
			abortStaleFinalMultipartUploads({
				sessionId: session.id,
				ownerId,
				finalizationToken: claimed.finalizationToken,
				final,
			});
		for (;;) {
			if (!promotion) await cleanupStaleMultipart();
			try {
				promoted = await promoteStagedObject({
					staging,
					final,
					contentLength: Number(session.expectedBytes),
					contentType: claimed.asset.mimeType as
						| "image/jpeg"
						| "image/png"
						| "image/webp"
						| "video/mp4"
						| "video/webm"
						| "video/quicktime",
					promotion: promotion
						? { uploadId: promotion.multipartUploadId }
						: {
								onMultipartUploadCreated: async ({ uploadId }) => {
									promotion = await recordMediaUploadPromotionMultipartTransaction(
										{
											sessionId: session.id,
											ownerId,
											finalizationToken: claimed.finalizationToken,
											multipartUploadId: uploadId,
											promotionToken: randomUUID(),
										},
										db,
									);
								},
							},
				});
				break;
			} catch (error) {
				if (!promotion || !isNoSuchUpload(error) || retriedMissingPromotionMultipart) {
					throw error;
				}
				const missingPromotion = promotion;
				await clearMediaUploadPromotionMultipartTransaction(
					{
						sessionId: session.id,
						ownerId,
						finalizationToken: claimed.finalizationToken,
						multipartUploadId: missingPromotion.multipartUploadId,
						promotionToken: missingPromotion.promotionToken,
					},
					db,
				);
				promotion = undefined;
				retriedMissingPromotionMultipart = true;
			}
		}
	} catch (error) {
		if (isDeterministicFinalizationFailure(error)) {
			await terminalizeDeterministicFinalizationFailure({
				sessionId: session.id,
				ownerId,
				finalizationToken: claimed.finalizationToken,
			});
		}
		throw error;
	}
	await completeMediaUploadSessionTransaction(
		{
			sessionId: session.id,
			ownerId,
			checksum: promoted.sha256,
			storageEtag: promoted.etag,
			storageVersionId: promoted.versionId,
			finalizationToken: claimed.finalizationToken,
			...(promotion ? { promotion } : {}),
		},
		db,
	);
	// Video starts its own verification. The durable cleanup also covers late staging writes.
	await deferOrWait(deleteObject(staging).catch(() => undefined));
}

function storedMultipartParts(value: unknown): Array<{ partNumber: number; etag: string }> {
	const parsed = multipartPartsSchema.safeParse(value);
	if (!parsed.success) throw new Error("Stored multipart completion parts are invalid");
	return parsed.data;
}

async function abortStaleFinalMultipartUploads(input: {
	sessionId: string;
	ownerId: string;
	finalizationToken: string;
	final: { bucket: "media"; key: string };
}): Promise<void> {
	// Capture the exact candidate IDs before renewing the lease. A stale handler
	// can resume after another claimant takes the lease, but it can never abort
	// an MPU that claimant created after this immutable snapshot.
	const multipartUploadIds = await listMultipartUploads(input.final);
	if (multipartUploadIds.length === 0) return;

	await renewMediaUploadSessionFinalizationLeaseTransaction(
		{
			sessionId: input.sessionId,
			ownerId: input.ownerId,
			finalizationToken: input.finalizationToken,
		},
		db,
	);
	for (const uploadId of multipartUploadIds) {
		try {
			await abortMultipartUpload({ ...input.final, uploadId });
		} catch (error) {
			if (!isNoSuchUpload(error)) throw error;
		}
	}
}

async function cleanExpiredStaging(session: {
	multipartUploadId: string | null;
	stagingObjectKey: string | null;
}): Promise<void> {
	if (!session.stagingObjectKey) return;
	const staging = { bucket: "media" as const, key: session.stagingObjectKey };
	if (session.multipartUploadId) {
		await abortMultipartUpload({ ...staging, uploadId: session.multipartUploadId }).catch(
			() => undefined,
		);
		return;
	}
	await deleteObject(staging).catch(() => undefined);
}

function isNoSuchUpload(error: unknown): boolean {
	return Boolean(
		error && typeof error === "object" && "name" in error && error.name === "NoSuchUpload",
	);
}

function isDeterministicFinalizationFailure(error: unknown): boolean {
	if (error instanceof MediaValidationError) return true;
	if (!error || typeof error !== "object") return false;
	const details = error as {
		name?: unknown;
		message?: unknown;
		$metadata?: { httpStatusCode?: unknown };
	};
	if (
		details.name === "NoSuchKey" ||
		details.name === "InvalidPart" ||
		details.name === "InvalidPartOrder" ||
		details.name === "EntityTooSmall" ||
		details.name === "InvalidRequest" ||
		details.$metadata?.httpStatusCode === 404
	) {
		return true;
	}
	const message = typeof details.message === "string" ? details.message : "";
	return /^(Multipart completion|Multipart expected|Multipart part|Multipart upload has no parts|Stored multipart completion parts|Staging (and final keys|object (body|metadata|signature|size))|Remote media (byte limit|response was empty)|Stored object|Final object checksum mismatch)/.test(
		message,
	);
}
