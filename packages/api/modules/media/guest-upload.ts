import { randomUUID } from "node:crypto";

import { optionalGenerationJourneyRefsSchema } from "@repo/config/generation-journey";
import { GUEST_UPLOAD_MAX_BYTES } from "@repo/config/guest-trial";
import { getRequestSqlDatabase } from "@repo/database/client";
import {
	claimMediaUploadSessionFinalizationTransaction,
	completeMediaUploadSessionTransaction,
	MediaUploadSessionExpiredError,
	releaseInterruptedGuestUpload,
} from "@repo/database/media-assets";
import {
	consumeGuestTurnstileTokenHash,
	createGuestMediaUploadIntentTransaction,
} from "@repo/database/media-guest-bootstrap";
import { logger } from "@repo/logs";
import {
	createFinalAssetObjectKey,
	createStagingObjectKey,
	putGuestReference,
	MediaValidationError,
} from "@repo/storage";
import { deferOrWait } from "@repo/utils/request-lifecycle";
import { z } from "zod";

import { trustedGuestClientIdentity } from "./lib/draft-client-identity";
import { resolveGuestPublicOrigin } from "./lib/draft-security";
import { readGuestBrowserSubject, guestUploadIdentity } from "./lib/guest-browser";
import {
	assertGuestCapabilityVersion,
	assertGuestProductAvailable,
	hashGuestAbuseBinding,
	loadGuestCapability,
	requireGuestAbuseHmac,
} from "./lib/guest-capability";
import { recordGuestUploadSealed } from "./lib/guest-upload-preparation";
import { cloudflareTurnstileVerifier, verifyGuestTurnstileToken } from "./lib/turnstile";
import {
	dispatchSealedReview,
	terminalizeDeterministicFinalizationFailure,
} from "./lib/upload-review";

const metadata = z
	.object({
		requestId: z.uuid(),
		capabilityVersion: z.string().min(1).max(128),
		productKey: z.string().min(1).max(64),
		sha256: z.string().regex(/^[a-f0-9]{64}$/),
		bytes: z.number().int().positive().max(GUEST_UPLOAD_MAX_BYTES),
		contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
		journey: optionalGenerationJourneyRefsSchema,
	})
	.strict();

function reply(body: object, status = 200) {
	return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

/** Raw image body. No multipart parser, remote URL or client-chosen object key. */
export async function uploadGuestReference(request: Request) {
	const headers = request.headers;
	const raw = headers.get("x-ezpic-upload");
	if (!raw || raw.length > 1024 || headers.has("content-encoding"))
		return reply({ message: "GUEST_UPLOAD_INVALID" }, 400);
	let input: z.infer<typeof metadata>;
	try {
		input = metadata.parse(JSON.parse(raw));
	} catch {
		return reply({ message: "GUEST_UPLOAD_INVALID" }, 400);
	}
	const probe = headers.get("x-ezpic-upload-status") === "1";
	const length = headers.get("content-length");
	if (
		probe
			? request.body !== null && length !== "0"
			: !request.body ||
				headers.get("content-type") !== input.contentType ||
				(length !== null && length !== String(input.bytes))
	)
		return reply({ message: "GUEST_UPLOAD_INVALID" }, 400);
	try {
		const publicOrigin = resolveGuestPublicOrigin(headers.get("origin"), {
			saasOrigin: process.env.NEXT_PUBLIC_SAAS_URL,
		});
		const identity = trustedGuestClientIdentity(headers, process.env);
		const browserSubjectHash = readGuestBrowserSubject(headers);
		if (!identity) return reply({ message: "GUEST_TRUSTED_CLIENT_REQUIRED" }, 403);
		if (!browserSubjectHash) return reply({ message: "GUEST_BROWSER_COOKIE_REQUIRED" }, 412);
		const now = new Date();
		const upload = guestUploadIdentity(browserSubjectHash, input.requestId);
		const { assetId, sessionId, ownerId, completionTokenHash } = upload;
		const loaded = await loadGuestCapability(process.env, {
			sessionId,
			probeBrowserSubjectHash: probe ? browserSubjectHash : undefined,
			assetId,
			completionTokenHash,
			sha256: input.sha256,
			capabilityVersion: input.capabilityVersion,
			bytes: BigInt(input.bytes),
			mimeType: input.contentType,
			now,
		});
		if (!loaded.snapshot.enabled || !loaded.config.enabled || !loaded.config.promotionPeriod)
			return reply({ message: "GUEST_CAPABILITY_DISABLED" }, 403);
		const { secretKey: abuseSecret, keyVersion: abuseKeyVersion } = requireGuestAbuseHmac(
			loaded.config,
		);
		assertGuestCapabilityVersion(input.capabilityVersion, loaded.snapshot.version);
		assertGuestProductAvailable(loaded.snapshot, input.productKey);
		if (
			input.bytes > loaded.config.maximumBytes ||
			!loaded.config.mimeTypes.includes(input.contentType)
		)
			return reply({ message: "GUEST_UPLOAD_UNSUPPORTED" }, 413);
		const originHash = hashGuestAbuseBinding(
			abuseSecret,
			abuseKeyVersion,
			"guest-origin",
			publicOrigin,
		);
		const { replay } = loaded;
		if (loaded.expiredSlot) throw new Error("GUEST_UPLOAD_SESSION_EXPIRED");
		if (
			replay &&
			(!replay.matches || replay.originHash !== originHash || replay.ownerId !== ownerId)
		)
			throw new Error("GUEST_UPLOAD_REQUEST_CONFLICT");
		let expiresAt = replay?.expiresAt ?? new Date(now.getTime() + loaded.config.bootstrapTtlMs);
		const objectKey = createFinalAssetObjectKey(
			ownerId,
			assetId,
			upload.objectNonce,
			input.contentType,
		);
		const receipt = () => reply({ status: "SEALED", assetId, expiresAt: expiresAt.toISOString() });
		const pending = () => reply({ status: "PENDING", retryAfterMs: 500 });
		if (replay && replay.objectKey !== objectKey) throw new Error("GUEST_UPLOAD_REQUEST_CONFLICT");
		if (replay?.status === "COMPLETED") return receipt();
		if (probe) return replay?.active ? pending() : reply({ status: "RETRY" });
		const database = getRequestSqlDatabase();
		let finalizationToken: string;
		if (replay) {
			if (replay.active) return pending();
			const claim = await claimMediaUploadSessionFinalizationTransaction(
				{
					sessionId,
					ownerId,
					guestUpload: {
						assetId,
						ownerId,
						stagingObjectKey: replay.stagingObjectKey,
						expectedBytes: input.bytes,
						contentType: input.contentType,
						expectedSha256: input.sha256,
						capabilityVersion: input.capabilityVersion,
					},
				},
				database,
			);
			if (claim.outcome === "COMPLETED") return receipt();
			if (claim.outcome === "IN_PROGRESS") return pending();
			if (claim.asset.objectKey !== objectKey || claim.promotionMultipartUploadId)
				throw new Error("GUEST_UPLOAD_REQUEST_CONFLICT");
			finalizationToken = claim.finalizationToken;
		} else {
			const hostname = new URL(publicOrigin).hostname;
			finalizationToken = randomUUID();
			const verify = loaded.config.turnstile.required
				? cloudflareTurnstileVerifier(requiredTurnstileSecret(loaded.config.turnstile.secretKey))
				: async () => ({
						success: true,
						hostname,
						action: "guest_upload",
						challengeTimestamp: now.toISOString(),
					});
			await verifyGuestTurnstileToken(
				{
					token: headers.get("x-turnstile-token") ?? "",
					action: "guest_upload",
					hostname,
					clientIp: identity.ip,
					now,
				},
				{
					verify,
					consumeTokenHash: (tokenHash, evidence) =>
						consumeGuestTurnstileTokenHash({ tokenHash, ...evidence }, database),
				},
			);

			// The database requires a separate reserved staging key for every open session.
			// No write capability or object is created there.
			const deleteAfter = new Date(now.getTime() + loaded.config.retentionMs);
			const stagingObjectKey = createStagingObjectKey(
				ownerId,
				sessionId,
				upload.stagingNonce,
				input.contentType,
			);
			const intent = await createGuestMediaUploadIntentTransaction(
				{
					assetId,
					finalizationToken,
					browserSubjectHash,
					sessionId,
					ownerType: "USER",
					ownerId,
					kind: "INPUT",
					objectKey,
					stagingObjectKey,
					mimeType: input.contentType,
					expectedBytes: BigInt(input.bytes),
					completionTokenHash,
					expiresAt,
					multipartUploadId: null,
					limits: {
						maximumActiveSessions: 1,
						maximumReservedBytes: BigInt(GUEST_UPLOAD_MAX_BYTES),
					},
					capabilityVersion: loaded.snapshot.version,
					promotionPeriod: loaded.config.promotionPeriod,
					originHash,
					expectedSha256: input.sha256,
					deleteAfter,
					abuseLimits: loaded.config.limits,
					abuseEvidenceTtlMs: loaded.config.abuseEvidenceTtlMs,
				},
				database,
			);
			if (intent.status === "EXISTS") return pending();
			expiresAt = intent.expiresAt;
		}

		const lease = { sessionId, ownerId, finalizationToken };
		let sealed;
		try {
			const stored = await putGuestReference({
				bucket: "media",
				key: objectKey,
				contentType: input.contentType,
				contentLength: input.bytes,
				expectedSha256: input.sha256,
				body: request.body!,
			});
			sealed = await completeMediaUploadSessionTransaction(
				{
					...lease,
					guestAssetId: assetId,
					checksum: stored.sha256,
					storageEtag: stored.etag,
					storageVersionId: stored.versionId,
				},
				database,
			);
		} catch (error) {
			if (error instanceof MediaValidationError) {
				await terminalizeDeterministicFinalizationFailure(lease);
				if (error.code === "OUTPUT_MEDIA_TYPE_MISMATCH") {
					logger.warn("media.guest_upload.preparation_invalid_image");
					return reply({ message: "GUEST_UPLOAD_INVALID_IMAGE" }, 400);
				}
			} else
				await releaseInterruptedGuestUpload(lease, database).catch(() => {
					logger.warn("media.guest_upload.lease_release_failed");
				});
			throw error;
		}
		if ("reviewEventId" in sealed && sealed.reviewEventId) {
			await deferOrWait(
				Promise.all([
					dispatchSealedReview(sealed),
					recordGuestUploadSealed(assetId, headers, input.journey),
				]),
			);
		}
		return receipt();
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		if (error instanceof MediaUploadSessionExpiredError || code === "GUEST_UPLOAD_SESSION_EXPIRED")
			return reply({ message: "GUEST_UPLOAD_SESSION_EXPIRED" }, 410);
		if (code === "GUEST_UPLOAD_PREVIOUS_PENDING" || code === "GUEST_UPLOAD_REQUEST_CONFLICT")
			return reply({ message: code }, 409);
		if (code === "GUEST_UPLOAD_RATE_LIMITED") {
			const response = reply({ message: code }, 429);
			if (error instanceof Error && "retryAt" in error && typeof error.retryAt === "number") {
				const seconds = Math.ceil((error.retryAt - Date.now()) / 1000);
				if (seconds > 0) response.headers.set("Retry-After", String(seconds));
			}
			return response;
		}
		if (code === "FORBIDDEN_ORIGIN" || code.startsWith("TURNSTILE_"))
			return reply({ message: "FORBIDDEN" }, 403);
		if (
			error instanceof MediaValidationError ||
			code === "GUEST_CAPABILITY_CHANGED" ||
			code === "GUEST_PRODUCT_UNAVAILABLE" ||
			code === "GUEST_UPLOAD_UNAVAILABLE"
		)
			return reply({ message: "GUEST_UPLOAD_INVALID" }, 400);
		logger.warn("media.guest_upload.failed");
		return reply({ message: "GUEST_UPLOAD_FAILED" }, 503);
	}
}

function requiredTurnstileSecret(value: string | null): string {
	if (!value) throw new Error("GUEST_CONFIGURATION_ERROR");
	return value;
}
