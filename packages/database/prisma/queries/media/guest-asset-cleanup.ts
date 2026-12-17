import { createHash } from "node:crypto";

import { Prisma } from "#prisma-runtime-client";

import type { MediaAsset, MediaUploadSession } from "../../generated/client";

// Keep the paused branch literal so a generic plan can use media_asset_guest_cleanup_idx.
export function guestAssetCleanupAllowed(autoDelete: boolean) {
	return autoDelete
		? Prisma.sql`TRUE`
		: Prisma.sql`(asset."verificationEngine" <> 'legacy' OR asset."mimeType" NOT LIKE 'image/%')`;
}

export type GuestCleanupAsset = Pick<
	MediaAsset,
	"id" | "objectKey" | "kind" | "outputStagingObjectKey" | "outputPromotionMultipartUploadId"
>;
export type GuestCleanupSession = Pick<
	MediaUploadSession,
	"id" | "assetId" | "stagingObjectKey" | "multipartUploadId" | "promotionMultipartUploadId"
>;

export function guestAssetCleanupEvents(
	asset: GuestCleanupAsset,
	upload: GuestCleanupSession | undefined,
	now: Date,
): Prisma.OutboxEventCreateManyInput[] {
	const events: Prisma.OutboxEventCreateManyInput[] = [];
	function add(
		eventType: string,
		action: string,
		objectKey: string,
		details: Prisma.InputJsonObject,
	) {
		const fingerprint = createHash("sha256").update(objectKey).digest("base64url").slice(0, 16);
		events.push({
			eventType,
			aggregateType: "MEDIA_ASSET",
			aggregateId: asset.id,
			dedupeKey: `guest-retention-${action}:${asset.id}:${fingerprint}`,
			payload: { assetId: asset.id, objectKey, ...details },
			availableAt: now,
		});
	}
	add(
		"MEDIA_OBJECT_DELETE",
		"delete",
		asset.objectKey,
		upload
			? { uploadSessionId: upload.id, reservationStatus: "RELEASED" }
			: {
					storageReservationReferenceKey: `${asset.kind === "OUTPUT" ? "generation-output" : "media-draft"}:${asset.id}`,
				},
	);
	const staging = upload?.stagingObjectKey ?? asset.outputStagingObjectKey;
	if (staging) {
		const multipartUploadId = upload?.multipartUploadId;
		if (multipartUploadId)
			add("MEDIA_MULTIPART_ABORT", `multipart-${multipartUploadId}`, staging, {
				multipartUploadId,
			});
		else add("MEDIA_OBJECT_DELETE", "delete", staging, {});
	}
	const promotion = upload?.promotionMultipartUploadId ?? asset.outputPromotionMultipartUploadId;
	if (promotion)
		add("MEDIA_UPLOAD_CLEANUP", `promotion-${promotion}`, asset.objectKey, {
			multipartUploadId: promotion,
			promotionAbortOnly: true,
		});
	return events;
}
