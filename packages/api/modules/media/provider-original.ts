import {
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
} from "@repo/ai/media/moderation/types";
import { imageModerationProviderForEnvironment } from "@repo/config";
import { isApprovedImageResult } from "@repo/config/image-result";
import { getSnapshotReader } from "@repo/database/client";
import { hasCurrentApprovedMediaAssetEvidence } from "@repo/database/media-assets";
import { getProviderOriginalAccess } from "@repo/database/media-image-result-access";
import { providerCdnAllowlist } from "@repo/jobs/provider-output-policy";
import { readImageDelivery } from "@repo/jobs/realtime/image-result";
import {
	IMAGE_MAX_BYTES,
	PROVIDER_ORIGINAL_PREFIX,
	verifyProviderOriginalReadUrl,
	readArchivedMediaStream,
	openInspectedRemoteBody,
	config as storageConfig,
} from "@repo/storage";
import {
	readProviderOriginalBytes,
	readProviderCandidateBytes,
} from "@repo/storage/lib/provider-original-bytes";
import { assertAllowedRemoteAuthority } from "@repo/storage/lib/remote-url-policy";

import { authorizeImageResult, verifyImageResultReadUrl } from "./lib/image-result";

async function readOriginal(grant: NonNullable<ReturnType<typeof verifyProviderOriginalReadUrl>>) {
	const asset = await getProviderOriginalAccess(grant.key, getSnapshotReader(), grant.guestGrantId);
	const now = new Date();
	if (
		!asset ||
		grant.expires <= now.getTime() ||
		asset.kind !== "OUTPUT" ||
		asset.verificationEngine !== "legacy" ||
		asset.ownerType !== "USER" ||
		!grant.key.startsWith(
			`${PROVIDER_ORIGINAL_PREFIX}users/${asset.ownerId}/assets/${asset.id}/original.`,
		) ||
		asset.deletedAt ||
		asset.status === "DELETED" ||
		(asset.deleteAfter && asset.deleteAfter <= now)
	)
		return null;
	if (
		grant.scope !== "admin" &&
		(!asset.customerReadable ||
			!hasCurrentApprovedMediaAssetEvidence(asset, {
				provider: imageModerationProviderForEnvironment(process.env),
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				now,
			}))
	)
		return null;
	return asset;
}

type PrivateBody = ReadableStream<Uint8Array> | Uint8Array;

async function openOriginalBody(input: {
	key: string;
	bytes: number;
	checksum: string;
	mimeType: string;
	url: string;
	archived: boolean;
	watermark: boolean;
}): Promise<PrivateBody> {
	if (!Number.isSafeInteger(input.bytes) || input.bytes < 1 || input.bytes > IMAGE_MAX_BYTES)
		throw new Error("ORIGINAL_IDENTITY_INVALID");
	if (input.archived) {
		try {
			const stored = await readArchivedMediaStream({ bucket: "media", key: input.key });
			if (stored.contentLength === input.bytes && stored.contentType === input.mimeType)
				return stored.body;
			await stored.body.cancel();
		} catch {
			// A storage outage still permits a checksum-verified copy of this exact image.
		}
	}
	return readProviderOriginalBytes({
		url: input.url,
		checksum: input.checksum,
		bytes: input.bytes,
		mimeType: input.mimeType,
		allowedHosts: providerCdnAllowlist(process.env),
		...(input.watermark ? { watermark: true } : {}),
	});
}

type ResultBody = { body: PrivateBody; length?: number; checksum?: string };

async function openResultBody(
	{ receipt, preview, firstPreview }: NonNullable<Awaited<ReturnType<typeof readImageDelivery>>>,
	grant: NonNullable<ReturnType<typeof verifyImageResultReadUrl>>,
): Promise<ResultBody | null> {
	const url = receipt.completion.outputUrl;
	const allowedHosts = providerCdnAllowlist(process.env);
	const { mimeType } = receipt;
	const { guest } = receipt.context;
	if (guest || !firstPreview || grant.disposition !== "inline") {
		assertAllowedRemoteAuthority(url, allowedHosts);
		if (guest && preview) return { body: preview, length: preview.length };
		// Repeat visits and downloads may outlive the original or its grant.
		// Reuse the bound archive and stop a revoked read before fetching bytes.
		const access = await authorizeImageResult(
			receipt,
			grant.ownerId,
			getSnapshotReader(),
			"original",
		);
		if (!access || grant.expires <= Date.now()) return null;
		if (access.assetStatus === "READY") {
			const { original, checksum } = access;
			if (!original || !checksum) return null;
			const body = await openOriginalBody({
				...original,
				url,
				mimeType,
				checksum,
				watermark: guest,
			});
			return { body, length: original.bytes, checksum };
		}
		if (guest) {
			const body = await readProviderCandidateBytes({
				url,
				mimeType,
				allowedHosts,
				watermark: true,
			});
			return { body, length: body.length };
		}
	}
	const opened = await openInspectedRemoteBody(url, {
		allowedHosts,
		expectedKind: "image",
		maximumBytes: IMAGE_MAX_BYTES,
		maxRedirects: storageConfig.media.remoteMaxRedirects,
		connectTimeoutMs: storageConfig.media.remoteConnectTimeoutMs,
		firstByteTimeoutMs: storageConfig.media.remoteFirstByteTimeoutMs,
		totalTimeoutMs: storageConfig.media.remoteTotalTimeoutMs,
	});
	if (opened.contentType !== mimeType) {
		await opened.body.cancel().catch(() => undefined);
		throw new Error("ORIGINAL_IDENTITY_INVALID");
	}
	// The inspection reader counts actual bytes, including undeclared bodies.
	return { body: opened.body, length: opened.declared };
}

export async function serveProviderOriginal(request: Request): Promise<Response> {
	const headers = new Headers({
		"Cache-Control": "private, no-store",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
	});
	const url = new URL(request.url);
	if (url.searchParams.has("result")) {
		const grant = verifyImageResultReadUrl(url);
		if (!grant) return new Response(null, { status: 403, headers });
		const delivery = await readImageDelivery(
			grant.jobId,
			request.method === "GET" ? grant.assetId : undefined,
		).catch(() => null);
		const receipt = delivery?.receipt;
		if (
			!receipt ||
			grant.expires <= Date.now() ||
			receipt.assetId !== grant.assetId ||
			(!receipt.context.guest && receipt.context.ownerId !== grant.ownerId) ||
			!isApprovedImageResult(receipt) ||
			receipt.submission.ruleVersion !== MEDIA_VERIFICATION_RULE_VERSION ||
			receipt.policyVersion !== MEDIA_VERIFICATION_POLICY_VERSION
		)
			return new Response(null, { status: 404, headers });
		let source: ResultBody | null = null;
		try {
			// HEAD never opens a body and cannot promise the length of a derivative.
			if (request.method === "HEAD")
				assertAllowedRemoteAuthority(
					receipt.completion.outputUrl,
					providerCdnAllowlist(process.env),
				);
			else {
				source = await openResultBody(delivery, grant);
				if (!source) return new Response(null, { status: 404, headers });
			}
			// No bytes may leave before checking live authority after source setup.
			const current = await authorizeImageResult(
				receipt,
				grant.ownerId,
				getSnapshotReader(),
				source?.checksum ? "original" : undefined,
			);
			if (
				!current ||
				grant.expires <= Date.now() ||
				(source?.checksum &&
					(current.checksum !== source.checksum || current.original?.bytes !== source.length))
			) {
				if (source?.body instanceof ReadableStream)
					await source.body.cancel().catch(() => undefined);
				return new Response(null, { status: 404, headers });
			}
			headers.set("Content-Type", receipt.mimeType);
			headers.set(
				"Content-Disposition",
				grant.disposition === "inline"
					? "inline"
					: `attachment; filename="${receipt.assetId}.${receipt.mimeType === "image/svg+xml" ? "svg" : receipt.mimeType.slice(6)}"`,
			);
			if (receipt.mimeType === "image/svg+xml")
				headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
			if (source?.length) headers.set("Content-Length", String(source.length));
			return new Response((source?.body ?? null) as BodyInit | null, { headers });
		} catch {
			if (source?.body instanceof ReadableStream) await source.body.cancel().catch(() => undefined);
			return new Response(null, { status: 503, headers });
		}
	}
	const grant = verifyProviderOriginalReadUrl(url);
	if (!grant) return new Response(null, { status: 403, headers });
	const asset = await readOriginal(grant);
	if (!asset) return new Response(null, { status: 404, headers });
	if (!asset.checksum || asset.byteSize < 1n || asset.byteSize > IMAGE_MAX_BYTES)
		return new Response(null, { status: 503, headers });
	const etag = `"${asset.checksum}"`;
	if (request.headers.has("if-match") && request.headers.get("if-match") !== etag)
		return new Response(null, { status: 412, headers });
	headers.set("ETag", etag);
	headers.set("Content-Type", asset.mimeType);
	if (asset.mimeType === "image/svg+xml")
		headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
	headers.set("Content-Disposition", grant.disposition);
	headers.set("Content-Length", String(asset.byteSize));
	if (request.method === "HEAD") return new Response(null, { headers });
	let body: PrivateBody | undefined;
	try {
		body = await openOriginalBody({
			key: grant.key,
			bytes: Number(asset.byteSize),
			checksum: asset.checksum,
			mimeType: asset.mimeType,
			url: asset.url,
			watermark: asset.retentionClass === "GUEST_TRIAL",
			archived:
				asset.archiveState === "ARCHIVED" &&
				asset.archiveChecksum === asset.checksum &&
				asset.archiveBytes === asset.byteSize,
		});
		// Withdrawal/deletion/expiry may race either download. Recheck before releasing bytes.
		const current = await readOriginal(grant);
		if (
			!current ||
			current.checksum !== asset.checksum ||
			current.byteSize !== asset.byteSize ||
			current.mimeType !== asset.mimeType ||
			current.retentionClass !== asset.retentionClass ||
			current.verificationGeneration !== asset.verificationGeneration
		) {
			if (body instanceof ReadableStream) await body.cancel().catch(() => undefined);
			return new Response(null, { status: 404, headers: { "Cache-Control": "private, no-store" } });
		}
		return new Response(body as BodyInit, { headers });
	} catch {
		if (body instanceof ReadableStream) await body.cancel().catch(() => undefined);
		return new Response(null, {
			status: 503,
			headers: { "Cache-Control": "private, no-store", "Retry-After": "2" },
		});
	}
}
