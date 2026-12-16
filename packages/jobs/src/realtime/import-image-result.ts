import { MEDIA_VERIFICATION_POLICY_VERSION } from "@repo/ai/media/moderation/types";
import { isApprovedImageResult, type ImageResultReceipt } from "@repo/config/image-result";
import { getRequestSqlDatabase } from "@repo/database/client";
import type { PrismaClient } from "@repo/database/generated-client";
import {
	persistApprovedImageResult,
	readImageImportState,
} from "@repo/database/media-approved-image-result";
import { IMAGE_MAX_BYTES } from "@repo/storage/lib/media-signatures";
import { readProviderCandidateIdentity } from "@repo/storage/lib/provider-original-bytes";
import { currentRemoteMediaTransport } from "@repo/storage/lib/remote-media-runtime";
import { assertAllowedRemoteAuthority } from "@repo/storage/lib/remote-url-policy";
import { deferOrWait, getRequestDefer } from "@repo/utils/request-lifecycle";

import { dispatchJob } from "../orchestration/client";
import { providerCdnAllowlist } from "../provider-output-policy";
import { offerGuestPreview } from "./guest-preview";

function hasArchiveStorage() {
	const scope = currentRemoteMediaTransport();
	if (scope && scope.privateImageWriter !== "s3") return Boolean(scope.privateImageWriter);
	return Boolean(
		process.env.S3_ENDPOINT && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY,
	);
}

/** Only newly committed events need a wake. A failed wake leaves the same Outbox intent. */
export async function wakeImageArchive(eventId: string, dispatch = dispatchJob) {
	const wake = dispatch(
		"media-deliver-events",
		{ eventIds: [eventId] },
		{ idempotencyKey: `original-archive:${eventId}`, timeoutMs: 1_000 },
	);
	await deferOrWait(wake.catch(() => undefined));
}

/** The private thumbnail receipt contains a digest of the complete source, not the
 * JPEG submitted for review. Guests always need the watermarked derivative instead. */
export async function imageResultIdentity(
	receipt: ImageResultReceipt,
	input: Parameters<typeof readProviderCandidateIdentity>[0],
): ReturnType<typeof readProviderCandidateIdentity> {
	if (
		receipt.completion.outputUrl !== input.url ||
		receipt.mimeType !== input.mimeType ||
		receipt.context.guest !== Boolean(input.watermark)
	) {
		input.source?.stream.destroy();
		throw new Error("IMAGE_RESULT_IDENTITY_CONFLICT");
	}
	const prepared = receipt.preparedIdentity;
	if (!input.watermark && receipt.reviewInput === "thumbnail" && prepared) {
		input.source?.stream.destroy();
		assertAllowedRemoteAuthority(input.url, input.allowedHosts);
		const declared = input.source?.headers["content-length"];
		if (
			(input.source && input.source.contentType !== input.mimeType) ||
			(declared !== undefined && Number(declared) !== prepared.bytes) ||
			!Number.isSafeInteger(prepared.bytes) ||
			prepared.bytes < 1 ||
			prepared.bytes > IMAGE_MAX_BYTES ||
			!/^[a-f0-9]{64}$/.test(prepared.checksum)
		)
			throw new Error("IMAGE_RESULT_IDENTITY_CONFLICT");
		return { bytes: prepared.bytes, checksum: prepared.checksum };
	}
	return readProviderCandidateIdentity(input);
}

/** Called after publication or for an explicit edit. Archive work starts only
 * after the asset, evidence, binding and exact event have committed together. */
export async function importImageResult(
	receipt: ImageResultReceipt,
	database: PrismaClient,
	source: "callback" | "edit" = "edit",
) {
	if (
		!isApprovedImageResult(receipt) ||
		receipt.policyVersion !== MEDIA_VERIFICATION_POLICY_VERSION
	)
		return false;
	const sql = getRequestSqlDatabase(database);
	// A converted private original already has a digest. In that case the locked
	// write can decide replay without an extra read or any source request.
	if (receipt.context.guest || receipt.reviewInput !== "thumbnail" || !receipt.preparedIdentity) {
		const existing = await readImageImportState(receipt, sql);
		if (existing.state === "ready") return true;
		if (existing.state === "conflict" || (existing.state === "pending" && source === "callback"))
			return false;
	}
	// A managed callback can reuse its bounded body with either conditional
	// writer. A receiver without private storage must dispatch the durable event.
	const captureForArchive =
		source === "callback" &&
		!!getRequestDefer() &&
		["image/jpeg", "image/png", "image/webp"].includes(receipt.mimeType) &&
		hasArchiveStorage();
	// Release overlapping previews at headers if the source is too large for
	// bounded sharing. The background import still validates the complete body.
	let onLargeSource: (() => void) | undefined;
	const skip =
		captureForArchive && receipt.context.guest
			? new Promise<{ body?: Buffer }>((resolve) => {
					onLargeSource = () => resolve({});
				})
			: undefined;
	const rendering = imageResultIdentity(receipt, {
		url: receipt.completion.outputUrl,
		mimeType: receipt.mimeType,
		allowedHosts: providerCdnAllowlist(process.env),
		...(receipt.context.guest ? { watermark: true } : {}),
		captureForArchive,
		onLargeSource,
	});
	if (skip)
		await deferOrWait(
			offerGuestPreview(receipt, Promise.race([skip, rendering])).catch(() => undefined),
		);
	const { bytes, checksum, body } = await rendering;
	const committed = await persistApprovedImageResult(
		{
			receipt,
			bytes,
			checksum,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			source,
		},
		sql,
	);
	if (!committed) return false;
	const { archiveEventId: eventId } = committed;
	if (!eventId) return true;
	if (body) {
		const archive = import("../handlers/archive-provider-original")
			.then(({ archiveCapturedImage }) =>
				archiveCapturedImage(eventId, receipt, body, checksum, database),
			)
			.then((retry) => (retry ? wakeImageArchive(retry) : undefined))
			.catch(() => console.warn("media.archive.deferred", { eventId }));
		await deferOrWait(archive);
	} else await wakeImageArchive(eventId);
	return true;
}
