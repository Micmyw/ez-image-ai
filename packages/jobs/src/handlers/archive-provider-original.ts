import type { ImageResultReceipt } from "@repo/config/image-result";
import { maximumMediaStorageBytes } from "@repo/config/server";
import {
	beginWorkflowOutboxExecution,
	completeWorkflowOutboxExecution,
	deferWorkflowOutboxExecution,
	failWorkflowOutboxExecution,
	prepareWorkflowOutboxDelivery,
	getProviderOriginalArchiveSource,
	type InspectedArchiveSource,
	claimProviderOriginalArchive,
	reserveProviderOriginalArchive,
	completeProviderOriginalArchive,
	retryProviderOriginalArchive,
} from "@repo/database";
import type { PrismaClient } from "@repo/database/generated-client";
import {
	tryWriteImmutableGenerationImage,
	streamRemoteObjectToStorage,
	putPrivateMediaObject,
	promoteStagedObject,
	deleteObject,
	createStagingObjectKey,
	openInspectedRemoteMedia,
	canStreamImmutableGenerationImage,
	config as storageConfig,
	type MediaContentType,
} from "@repo/storage";
import { readProviderCandidateBytes } from "@repo/storage/lib/provider-original-bytes";

import { GenerationTransferRequiresHeavyError } from "../contracts";
import { providerCdnAllowlist } from "../provider-output-policy";
import { executeTargetedEvent } from "./targeted-event-delivery";

type CapturedImage = { body: Buffer; inspected: InspectedArchiveSource };

/** Only the just-committed event can consume these request-owned bytes. Use the
 * same execution receipt, storage lease and retry path as a dispatched archive. */
export async function archiveCapturedImage(
	eventId: string,
	receipt: ImageResultReceipt,
	body: Buffer,
	checksum: string,
	database: PrismaClient,
) {
	const { assetId, context, completion, mimeType, submission } = receipt;
	const workerId = `archive:${crypto.randomUUID()}`;
	const { event } = await prepareWorkflowOutboxDelivery({ eventId, workerId }, database);
	if (!event) return;
	const inspected = {
		ownerId: context.ownerId,
		url: completion.outputUrl,
		mimeType,
		bytes: body.length,
		maximumStorageBytes: maximumMediaStorageBytes(process.env),
		captured: { checksum, guest: context.guest, taskId: submission.moderationTaskId },
	};
	let retry: string | undefined;
	await executeTargetedEvent(
		{
			taskId: "media-archive-output",
			payload: { assetId },
			outboxReceipt: { eventId, workerId, leaseToken: event.leaseToken },
		},
		{
			begin: (input) => beginWorkflowOutboxExecution(input, database),
			complete: (input) => completeWorkflowOutboxExecution(input, database),
			defer: (input) => deferWorkflowOutboxExecution(input, database),
			fail: (input) => failWorkflowOutboxExecution(input, database),
			recover: async () => ({}),
			execute: async () => {
				const result = await archiveProviderOriginal(assetId, database, process.env, {
					body,
					inspected,
				});
				retry = result.continuation.eventIds[0];
				return result;
			},
		},
	);
	return retry;
}

export async function archiveProviderOriginal(
	assetId: string,
	database: PrismaClient,
	environment = process.env,
	mode: "stream" | "heavy" | CapturedImage = "heavy",
) {
	let openedSource: Awaited<ReturnType<typeof openInspectedRemoteMedia>> | undefined;
	let inspected = typeof mode === "object" ? mode.inspected : undefined;
	if (mode === "stream") {
		const source = await getProviderOriginalArchiveSource(assetId, database);
		if (!source) return { continuation: { eventIds: [] as string[] } };
		if (
			source.attempts ||
			source.retentionClass === "GUEST_TRIAL" ||
			!["image/jpeg", "image/png", "image/webp"].includes(source.mimeType)
		)
			throw new GenerationTransferRequiresHeavyError();
		const maximumBytes = maximumMediaStorageBytes(environment);
		openedSource = await openInspectedRemoteMedia(source.url, {
			allowedHosts: providerCdnAllowlist(environment),
			expectedKind: "image",
			maxRedirects: storageConfig.media.remoteMaxRedirects,
			connectTimeoutMs: storageConfig.media.remoteConnectTimeoutMs,
			firstByteTimeoutMs: storageConfig.media.remoteFirstByteTimeoutMs,
			totalTimeoutMs: storageConfig.media.remoteTotalTimeoutMs,
		});
		if (
			openedSource.contentType !== source.mimeType ||
			!canStreamImmutableGenerationImage({
				contentType: openedSource.contentType,
				contentLength: openedSource.headers["content-length"],
			})
		) {
			openedSource.stream.destroy();
			throw new GenerationTransferRequiresHeavyError();
		}
		inspected = {
			ownerId: source.ownerId,
			url: source.url,
			mimeType: source.mimeType,
			bytes: Number(openedSource.headers["content-length"]),
			maximumStorageBytes: maximumBytes,
		};
	}
	try {
		const claim = await claimProviderOriginalArchive(assetId, database, inspected);
		if (!claim) return { continuation: { eventIds: [] as string[] } };
		const { asset, origin, token } = claim;
		try {
			// A changed source or rejected quota leaves only a lease to release.
			if (inspected && claim.reservedBytes !== inspected.bytes)
				throw new Error("ORIGINAL_ARCHIVE_NOT_RESERVED");
			const reserve = async (bytes: number) => {
				if (bytes === claim.reservedBytes) return;
				// A conditional PUT can discover a different-size canonical winner.
				await reserveProviderOriginalArchive(
					{
						assetId,
						ownerId: asset.ownerId,
						token,
						bytes,
						maximumStorageBytes: maximumMediaStorageBytes(environment),
					},
					database,
				);
			};
			const location = { bucket: "media" as const, key: asset.objectKey };
			let body = typeof mode === "object" ? mode.body : undefined;
			if (!body && asset.retentionClass === "GUEST_TRIAL") {
				const marked = await readProviderCandidateBytes({
					url: origin.url,
					mimeType: asset.mimeType,
					allowedHosts: providerCdnAllowlist(environment),
					watermark: true,
				});
				body = Buffer.from(marked.buffer, marked.byteOffset, marked.byteLength);
			}
			const written =
				(await tryWriteImmutableGenerationImage({
					...location,
					contentType: asset.mimeType as MediaContentType,
					...(body
						? { body, expectedBodySha256: inspected?.captured?.checksum }
						: { sourceUrl: origin.url, allowedHosts: providerCdnAllowlist(environment) }),
					...(openedSource ? { openedSource } : {}),
					streamingOnly: !body,
					freshClaim: origin.attempts === 0,
					reserve,
				})) ??
				(await (async () => {
					if (mode !== "heavy") throw new Error("ORIGINAL_STREAMING_ARCHIVE_UNAVAILABLE");
					await reserve(25 * 1024 * 1024);
					const staging = {
						bucket: "media" as const,
						key: createStagingObjectKey(
							asset.ownerId,
							asset.id,
							token,
							asset.mimeType as MediaContentType,
						),
					};
					try {
						const staged = body
							? await putPrivateMediaObject({
									...staging,
									body,
									contentType: asset.mimeType as MediaContentType,
								})
							: await streamRemoteObjectToStorage({
									...staging,
									sourceUrl: origin.url,
									allowedHosts: providerCdnAllowlist(environment),
									expectedContentType: asset.mimeType as MediaContentType,
									expectedMediaKind: "image",
								});
						const result = await promoteStagedObject({
							staging,
							final: location,
							contentType: asset.mimeType as MediaContentType,
							contentLength: staged.bytes,
							acceptExistingFinalIdentity: true,
							preferSinglePut: true,
						});
						return result;
					} finally {
						// A failed promotion must not leave the known staging object behind.
						// Unknown late writes also remain covered by the independent staging lifecycle.
						await deleteObject(staging).catch(() => undefined);
					}
				})());
			await completeProviderOriginalArchive(
				{
					assetId,
					ownerId: asset.ownerId,
					token,
					bytes: written.bytes,
					checksum: written.sha256,
					etag: written.etag,
					versionId: written.versionId,
				},
				database,
			);
			return { continuation: { eventIds: [] as string[] } };
		} catch {
			const retry = await retryProviderOriginalArchive(assetId, token, database);
			return {
				continuation: {
					eventIds: retry ? [retry.id] : [],
					...(retry ? { notBefore: retry.availableAt.getTime() } : {}),
				},
			};
		}
	} finally {
		openedSource?.stream.destroy();
	}
}
