import { createHash } from "node:crypto";

import {
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
} from "@repo/ai/media/moderation/types";
import { auth } from "@repo/auth";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import {
	DEFAULT_PRODUCT_CONFIG,
	PLAN_ENTITLEMENTS,
	imageModerationProviderForEnvironment,
	TEMPORARY_REFERENCE_TTL_MS,
	temporaryReferenceObjectKey,
	type TemporaryReference,
} from "@repo/config";
import { getRequestSqlDatabase } from "@repo/database/client";
import {
	commitTemporaryReferenceVerificationTransaction,
	readTemporaryUpload,
	reserveTemporaryReference,
	type TemporaryReferenceVerificationProfile,
} from "@repo/database/media-temporary-references";
import { dispatchJob } from "@repo/jobs/orchestration/client";
import { logger } from "@repo/logs";
import { inspectExistingFinalObject, putTemporaryReferenceObject } from "@repo/storage";
import { deferOrWait, type RequestDefer } from "@repo/utils/request-lifecycle";

import { stableMediaErrorCode } from "./lib/errors";
import { loadUserPlanEntitlement } from "./lib/plan-entitlement";
import { enforceMediaRateLimit } from "./lib/rate-limit";
import { maximumMediaStorageBytes } from "./lib/storage-limits";
import { signTemporaryReference } from "./lib/temporary-reference-token";

// Check subscription only when the account tier could change this decision.
const commonImageLimit = Math.min(...PLAN_ENTITLEMENTS.map((plan) => plan.maximumInputBytes));
type UploadDatabase = ReturnType<typeof getRequestSqlDatabase>;
interface UploadDependencies {
	getUser(request: Request): Promise<{ id: string } | null>;
	enforceRateLimit(userId: string, database: UploadDatabase): Promise<void>;
	maximumInputBytes(userId: string, database: UploadDatabase): Promise<number>;
	reserve: typeof reserveTemporaryReference;
	read: typeof readTemporaryUpload;
	inspect: typeof inspectExistingFinalObject;
	commit: typeof commitTemporaryReferenceVerificationTransaction;
	verificationProfile(): TemporaryReferenceVerificationProfile | null;
	dispatch(eventIds: string[], assetId: string): Promise<unknown>;
	write: typeof putTemporaryReferenceObject;
	now(): Date;
}

const defaults: UploadDependencies = {
	getUser: async (request) => {
		const session = await auth.api.getSession({ headers: request.headers });
		return session && !isAnonymousUser(session.user) ? session.user : null;
	},
	enforceRateLimit: (userId, database) =>
		enforceMediaRateLimit(userId, "media:temporary-reference-upload", database),
	maximumInputBytes: async (userId, client) =>
		(await loadUserPlanEntitlement(userId, { client })).maximumInputBytes,
	reserve: reserveTemporaryReference,
	read: readTemporaryUpload,
	inspect: inspectExistingFinalObject,
	commit: commitTemporaryReferenceVerificationTransaction,
	verificationProfile: temporaryReferenceVerificationProfile,
	dispatch: (eventIds, assetId) =>
		dispatchJob(
			"media-deliver-events",
			{ eventIds },
			{
				idempotencyKey: `temporary-reference-review:${assetId}`,
				timeoutMs: 3000,
			},
		),
	write: putTemporaryReferenceObject,
	now: () => new Date(),
};

/** A speculative review never makes otherwise valid temporary uploads unavailable. */
export function temporaryReferenceVerificationProfile(
	environment: Record<string, string | undefined> = process.env,
): TemporaryReferenceVerificationProfile | null {
	if (environment.MEDIA_GENERATION_ENABLED !== "true") return null;
	try {
		return {
			provider: imageModerationProviderForEnvironment(environment),
			ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
		};
	} catch {
		logger.warn("Temporary reference pre-review unavailable; retaining pure upload");
		return null;
	}
}

// UUIDv8. The browser chooses a request nonce, never an object key or an asset
// belonging to another owner. The existing unique reservation fences all retries.
function temporaryAssetId(ownerId: string, requestId: string) {
	const hex = createHash("sha256").update(`temporary-upload:${ownerId}:${requestId}`).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Immutable bounded upload followed by durable, optionally deferred review preparation. */
export async function uploadTemporaryReference(
	request: Request,
	dependencies: UploadDependencies = defaults,
	defer?: RequestDefer,
): Promise<Response> {
	const origin = request.headers.get("origin");
	if (
		!origin ||
		(origin !== new URL(request.url).origin && origin !== process.env.NEXT_PUBLIC_SAAS_URL)
	) {
		return Response.json({ code: "FORBIDDEN" }, { status: 403 });
	}
	const user = await dependencies.getUser(request);
	if (!user) return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
	const requestId = request.headers.get("x-upload-id");
	const status = request.headers.get("x-ezpic-upload-status");
	const probe = status === "1";
	const checksum = request.headers.get("x-upload-sha256");
	const contentType = request.headers.get("content-type");
	const bytes = Number(request.headers.get("x-upload-size"));
	const declared = request.headers.get("content-length");
	if (
		!requestId ||
		!/^[\w-]{16,96}$/.test(requestId) ||
		(status !== null && !probe) ||
		request.headers.has("content-encoding") ||
		((probe || checksum !== null) && !/^[a-f0-9]{64}$/.test(checksum ?? "")) ||
		!Number.isSafeInteger(bytes) ||
		bytes <= 0 ||
		(probe
			? declared !== null
				? declared !== "0"
				: request.body !== null
			: !request.body || (declared !== null && declared !== String(bytes))) ||
		!["image/jpeg", "image/png", "image/webp"].includes(contentType ?? "")
	) {
		return Response.json({ code: "TEMPORARY_REFERENCE_INVALID" }, { status: 400 });
	}
	try {
		const database = getRequestSqlDatabase();
		await dependencies.enforceRateLimit(user.id, database);
		if (
			bytes > DEFAULT_PRODUCT_CONFIG.uploadLimits.imageBytes ||
			(bytes > commonImageLimit &&
				bytes > (await dependencies.maximumInputBytes(user.id, database)))
		)
			return Response.json({ code: "INPUT_TOO_LARGE" }, { status: 413 });
		const assetId = temporaryAssetId(user.id, requestId);
		const target = {
			bucket: "media" as const,
			key: temporaryReferenceObjectKey({ ownerId: user.id, assetId }),
			contentType: contentType as TemporaryReference["contentType"],
			contentLength: bytes,
		};
		// The usual path has no pre-read, client hashing or second upload. A
		// lost reply is checked against the exact owner, object and digest.
		const prior = checksum
			? await dependencies.read(
					{
						ownerId: user.id,
						assetId,
						contentType: target.contentType,
						bytes,
						checksum,
					},
					database,
				)
			: undefined;
		let stored: { bytes: number; sha256: string } | null = null;
		if (prior && checksum) {
			stored = prior.checksum
				? { bytes, sha256: prior.checksum }
				: await dependencies.inspect({
						final: target,
						contentLength: bytes,
						contentType: target.contentType,
						expectedSha256: checksum,
					});
			// A completed object can be recovered until receipt expiry. An empty
			// slot can only be filled within the original active upload window.
			if (!stored && !prior.writable) throw new Error("TEMPORARY_REFERENCE_INVALID");
		}
		if (probe && !stored)
			return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
		const expiresAt =
			prior?.expiresAt ?? new Date(dependencies.now().getTime() + TEMPORARY_REFERENCE_TTL_MS);
		const reservation =
			prior ??
			(await dependencies.reserve(
				{ ownerId: user.id, assetId, bytes, expiresAt, maximumBytes: maximumMediaStorageBytes() },
				database,
			));
		const written = stored ?? (await dependencies.write({ ...target, body: request.body! }));
		if (written.bytes !== bytes || (checksum && checksum !== written.sha256))
			throw new Error("TEMPORARY_REFERENCE_INVALID");
		const reference: TemporaryReference = {
			v: 1,
			ownerId: user.id,
			assetId,
			contentType: target.contentType,
			bytes: written.bytes,
			checksum: written.sha256,
			createdAt: new Date(expiresAt.getTime() - TEMPORARY_REFERENCE_TTL_MS).toISOString(),
			expiresAt: expiresAt.toISOString(),
		};
		const token = signTemporaryReference(reference);
		// Failed/uncertain writes retain their reservation until expiry; no early quota release.
		const committed = prior?.committed
			? null
			: await dependencies.commit(
					{
						ownerId: user.id,
						reservationId: reservation.id,
						reference,
						verification: dependencies.verificationProfile(),
					},
					database,
				);
		if (committed?.continuationEventIds.length) {
			const task = Promise.resolve()
				.then(() => dependencies.dispatch(committed.continuationEventIds, assetId))
				.catch(() => {
					logger.warn("Temporary reference review wake deferred to durable recovery", { assetId });
				});
			await deferOrWait(task, defer);
		}
		return Response.json(
			{ assetId, token, expiresAt: reference.expiresAt },
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch (error) {
		return Response.json({ code: stableMediaErrorCode(error) }, { status: 400 });
	}
}
