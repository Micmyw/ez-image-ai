import { randomUUID } from "node:crypto";

import {
	isPermittedModerationEvidence,
	TEMPORARY_REFERENCE_PREFIX,
	TEMPORARY_REFERENCE_RESERVATION_PREFIX,
} from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import { getSnapshotReader, type SnapshotReader } from "../../client";
import type {
	AssetModerationResult,
	MediaAsset,
	MediaAssetKind,
	MediaUploadSession,
} from "../../generated/client";
import type { SqlDatabase, SqlExecutor } from "../../request-sql";
import {
	LIVE_GENERATION_JOB_STATUSES,
	lockMediaAssetGenerationBindings,
} from "./asset-binding-locks";
import { dueUploads } from "./recovery-sql";
import { latestEvidence, latestAccessEvidence } from "./reviewed-asset";
import { uploadReservationSql } from "./storage-quota";
import { lockOwnerStorageUsage } from "./storage-usage-locks";
import type { CursorPageInput, MediaDatabaseClient, MediaTransactionClient } from "./types";
import { getMediaDatabaseClient, runSerializable, runUploadTransaction } from "./types";
import { canSealImage, sealedImageDigest } from "./upload-proof";

const FINALIZATION_LEASE_MS = 5 * 60 * 1_000;
// Keep a terminal session's reservation until durable cleanup runs. This must stay
// at least as long as packages/storage/config.ts signedUploadExpiresSeconds.
const STAGING_WRITE_URL_GRACE_MS = 10 * 60 * 1_000;

export interface MediaAssetVerificationBoundary {
	verificationEngine?: "legacy" | "video-workflow-v1";
	provider: string;
	ruleVersion: string;
	policyVersion: string;
	now: Date;
}

export const HISTORICAL_IMAGE_PROVIDERS: readonly string[] = [
	"sightengine",
	"seeapi+sightengine",
	"sightengine+seeapi",
];

/** Identity only: callers must still validate the immutable completed evidence. */
export function isHistoricalImageModerationProvider(provider: string | null): boolean {
	return HISTORICAL_IMAGE_PROVIDERS.includes(provider ?? "");
}

function hasCurrentMediaAssetEvidence(
	asset: Pick<
		MediaAsset,
		| "status"
		| "deletedAt"
		| "kind"
		| "mimeType"
		| "checksum"
		| "verificationGeneration"
		| "verificationAttemptCount"
		| "verificationProvider"
		| "verificationProviderTaskId"
		| "verificationRuleVersion"
		| "verificationPolicyVersion"
		| "verificationValidUntil"
	> & {
		verificationEngine?: string;
		ownerType?: string;
		retentionClass?: string;
		moderationResults: Array<
			Pick<
				AssetModerationResult,
				| "status"
				| "reasonCode"
				| "assetChecksum"
				| "verificationGeneration"
				| "attemptNumber"
				| "evidenceKind"
				| "provider"
				| "providerTaskId"
				| "ruleVersion"
				| "policyVersion"
				| "validUntil"
			>
		>;
	},
	verification: MediaAssetVerificationBoundary,
	allowHistoricalApproval = true,
): boolean {
	const evidence = asset.moderationResults[0];
	// Retiring a provider does not erase an already completed approval. This
	// compatibility only changes the selector comparison; exact content, rule,
	// policy, lifetime, generation and latest APPROVED evidence remain mandatory.
	const historicalApproval =
		allowHistoricalApproval &&
		verification.provider === "seeapi" &&
		(asset.verificationEngine ?? "legacy") === "legacy" &&
		asset.mimeType.startsWith("image/") &&
		isHistoricalImageModerationProvider(asset.verificationProvider) &&
		evidence?.status === "APPROVED";
	if (
		(asset.verificationEngine ?? "legacy") !== (verification.verificationEngine ?? "legacy") ||
		asset.status !== "READY" ||
		asset.deletedAt !== null ||
		!asset.checksum ||
		!/^[a-f0-9]{64}$/i.test(asset.checksum) ||
		asset.verificationAttemptCount < 1 ||
		(asset.verificationProvider !== verification.provider && !historicalApproval) ||
		asset.verificationRuleVersion !== verification.ruleVersion ||
		asset.verificationPolicyVersion !== verification.policyVersion ||
		asset.verificationValidUntil === null ||
		asset.verificationValidUntil <= verification.now
	) {
		return false;
	}

	return (
		!!evidence &&
		isPermittedModerationEvidence(evidence) &&
		evidence.assetChecksum === asset.checksum &&
		evidence.verificationGeneration === asset.verificationGeneration &&
		evidence.attemptNumber === asset.verificationAttemptCount &&
		evidence.evidenceKind === asset.kind &&
		evidence.provider === asset.verificationProvider &&
		evidence.providerTaskId === asset.verificationProviderTaskId &&
		evidence.ruleVersion === asset.verificationRuleVersion &&
		evidence.policyVersion === asset.verificationPolicyVersion &&
		evidence.validUntil !== null &&
		evidence.validUntil.getTime() === asset.verificationValidUntil.getTime() &&
		evidence.validUntil > verification.now
	);
}

/** Detector approval only: outputs, guest uploads and video keep this boundary. */
export function hasCurrentApprovedMediaAssetEvidence(
	asset: Parameters<typeof hasCurrentMediaAssetEvidence>[0],
	verification: MediaAssetVerificationBoundary,
): boolean {
	return hasCurrentMediaAssetEvidence(asset, verification);
}

/** New image inputs require current detector approval, including reused outputs. */
export function hasCurrentImageInputEvidence(
	asset: Parameters<typeof hasCurrentMediaAssetEvidence>[0],
	verification: MediaAssetVerificationBoundary,
): boolean {
	return hasCurrentMediaAssetEvidence(asset, verification, false);
}

interface GuestUploadBinding {
	assetId: string;
	ownerId: string;
	stagingObjectKey: string;
	contentType: string;
	expectedBytes: number;
	expectedSha256: string;
	capabilityVersion: string;
}

export type MediaUploadFinalizationClaim =
	| {
			outcome: "COMPLETED";
			asset: { id: string; status: string; mimeType: string; byteSize: bigint };
	  }
	| { outcome: "IN_PROGRESS"; asset: { id: string } }
	| {
			outcome: "CLAIMED";
			asset: { id: string; objectKey: string; mimeType: string };
			finalizationToken: string;
			finalizationParts: Prisma.InputJsonValue | null;
			multipartUploadId: string | null;
			promotionMultipartUploadId: string | null;
			promotionToken: string | null;
			stagingObjectKey: string;
	  };

type MediaUploadFinalizationClaimResult =
	| MediaUploadFinalizationClaim
	| {
			outcome: "EXPIRED";
			asset: { id: string; status: string; mimeType: string; byteSize: bigint };
	  };

// Match the latest decision before applying the page limit. A matching older
// decision never makes a newer failed review readable.
export function approvedAssetSql(verification: MediaAssetVerificationBoundary, at: Prisma.Sql) {
	const engine = verification.verificationEngine ?? "legacy";
	const historical =
		engine === "legacy" && verification.provider === "seeapi"
			? Prisma.sql`OR (asset."mimeType" LIKE 'image/%' AND asset."verificationProvider" = ANY(${[...HISTORICAL_IMAGE_PROVIDERS]}::text[]))`
			: Prisma.empty;
	return Prisma.sql`asset.status='READY' AND asset."deletedAt" IS NULL
		AND (asset."deleteAfter" IS NULL OR asset."deleteAfter" > ${at})
		AND asset."verificationEngine"=${engine}
		AND (asset."verificationProvider"=${verification.provider} ${historical})
		AND asset."verificationRuleVersion"=${verification.ruleVersion}
		AND asset."verificationPolicyVersion"=${verification.policyVersion}
		AND asset."verificationValidUntil">${at} AND asset."verificationAttemptCount">0
		AND evidence.status='APPROVED' AND evidence."evidenceKind"=asset.kind
		AND evidence."assetChecksum"=asset.checksum AND asset.checksum ~ '^[a-fA-F0-9]{64}$'
		AND evidence."verificationGeneration"=asset."verificationGeneration"
		AND evidence."attemptNumber"=asset."verificationAttemptCount"
		AND evidence.provider=asset."verificationProvider"
		AND evidence."providerTaskId" IS NOT DISTINCT FROM asset."verificationProviderTaskId"
		AND evidence."ruleVersion"=asset."verificationRuleVersion"
		AND evidence."policyVersion"=asset."verificationPolicyVersion"
		AND evidence."validUntil"=asset."verificationValidUntil"`;
}

// Direct downloads and the library also honor a later prompt revocation.
export const assetPromptAllowedSql = Prisma.sql`(asset.kind<>'OUTPUT' OR NOT EXISTS (
	SELECT 1 FROM generation_job_asset binding
	JOIN generation_job job ON job.id=binding."jobId"
	JOIN moderation_review review ON review."targetType"='QUOTE' AND review."targetId"=job."quoteId"
	WHERE binding."assetId"=asset.id AND binding.role='OUTPUT' AND review.status IN ('REJECTED','BLOCKED')
))`;

type LibraryItem = Pick<MediaAsset, "id" | "kind" | "mimeType" | "byteSize" | "createdAt"> & {
	sourceJobId: string | null;
};

export async function listReadableMediaAssets(
	input: CursorPageInput & {
		mimeTypePrefix?: "image/" | "video/";
		verification: MediaAssetVerificationBoundary;
	},
	client: SnapshotReader = getSnapshotReader(),
) {
	const { cursor, verification } = input;
	const take = Math.min(Math.max(input.take ?? 20, 1), 100);
	const rows = await client.$queryRaw<LibraryItem[]>`
		SELECT asset.id, asset.kind, asset."mimeType", asset."byteSize", asset."createdAt",
			(SELECT binding."jobId" FROM generation_job_asset binding
			 WHERE binding."assetId"=asset.id AND binding.role='OUTPUT'
			 ORDER BY binding.id LIMIT 1) AS "sourceJobId"
		FROM media_asset asset
		${latestEvidence}
		WHERE asset."ownerType"=${input.ownerType}::"OwnerType" AND asset."ownerId"=${input.ownerId}
			${input.mimeTypePrefix ? Prisma.sql`AND asset."mimeType" LIKE ${input.mimeTypePrefix + "%"}` : Prisma.empty}
			${cursor ? Prisma.sql`AND (asset."createdAt",asset.id)<(${cursor.createdAt},${cursor.id})` : Prisma.empty}
			AND ${approvedAssetSql(verification, Prisma.sql`${verification.now}::timestamptz`)}
			AND ${assetPromptAllowedSql}
		ORDER BY asset."createdAt" DESC, asset.id DESC LIMIT ${take + 1}`;
	return { items: rows.slice(0, take), hasMore: rows.length > take };
}

export interface CreateMediaUploadSessionTransactionInput {
	reservedBytes?: bigint;
	verificationEngine?: "legacy" | "video-workflow-v1";
	assetId: string;
	sessionId: string;
	ownerType: "USER";
	ownerId: string;
	kind: MediaAssetKind;
	objectKey: string;
	stagingObjectKey: string;
	mimeType: string;
	expectedBytes: bigint;
	tokenHash: string;
	expiresAt: Date;
	multipartUploadId: string | null;
	limits: {
		maximumActiveSessions: number;
		maximumReservedBytes: bigint;
	};
	guest?: {
		/** Verified signed-browser identity, for private administrative grouping only. */
		browserSubjectHash: string;
		/** Direct uploads start with the write lease in this same transaction. */
		finalizationToken: string;
		capabilityVersion: string;
		originHash: string;
		expectedSha256: string;
		deleteAfter: Date;
	};
}

export async function createMediaUploadSessionTransaction(
	input: CreateMediaUploadSessionTransactionInput,
	client: SqlDatabase,
): Promise<"CREATED" | "EXISTS"> {
	if (input.ownerType !== "USER") throw new Error("First-release writes support USER owners only");
	if (input.expectedBytes <= BigInt(0)) throw new Error("Expected upload bytes must be positive");
	const reservedBytes = input.reservedBytes ?? input.expectedBytes;
	if (reservedBytes < input.expectedBytes)
		throw new Error("Reserved upload bytes must cover expected bytes");
	if (!input.stagingObjectKey || input.stagingObjectKey === input.objectKey) {
		throw new Error("Staging upload key must differ from final asset key");
	}
	if (input.guest && input.guest.deleteAfter <= input.expiresAt) {
		throw new Error("Guest asset deletion deadline must outlive its upload session");
	}
	if (input.guest && !/^[a-f0-9]{64}$/.test(input.guest.browserSubjectHash)) {
		throw new Error("GUEST_BROWSER_IDENTITY_INVALID");
	}
	if (
		input.guest &&
		(!input.guest.finalizationToken ||
			input.multipartUploadId !== null ||
			input.kind !== "INPUT" ||
			input.verificationEngine === "video-workflow-v1" ||
			!/^[a-f0-9]{64}$/.test(input.guest.expectedSha256))
	)
		throw new Error("GUEST_UPLOAD_UNAVAILABLE");
	return runUploadTransaction(client, async (tx) => {
		// Guest IDs are stable across requests. If two preflights missed the same
		// session, the loser must not reserve bytes or obtain a second write lease.
		const claimed = await lockOwnerStorageUsage(
			input,
			tx,
			input.guest ? { guestSessionId: input.sessionId } : undefined,
		);
		if (input.guest && claimed === 0) return "EXISTS";
		if (claimed !== 1) throw new Error("UPLOAD_SESSION_NOT_CREATED");
		const guest = input.guest;
		const direct = guest?.finalizationToken;
		const after = {
			assetId: input.assetId,
			mimeType: input.mimeType,
			expectedBytes: input.expectedBytes.toString(),
		};
		const metadata = guest
			? { guestBrowserIdentityVersion: 1, browserSubjectHash: guest.browserSubjectHash }
			: {};
		// One all-or-nothing write after quota admission. The deadline is explicit
		// for guests only. A unique conflict must also roll back the metering and audit.
		const [created] = await tx.$queryRaw<Array<{ denial: string | null; id: string | null }>>`
			WITH ${uploadReservationSql({
				ownerId: input.ownerId,
				sessionId: input.sessionId,
				guest: Boolean(guest),
				bytes: reservedBytes,
				expiresAt: input.expiresAt,
				maximumActiveSessions: input.limits.maximumActiveSessions,
				maximumBytes: input.limits.maximumReservedBytes,
			})}, asset AS (
				INSERT INTO media_asset (id,"verificationEngine","ownerType","ownerId",kind,
					"objectKey","mimeType","byteSize","retentionClass","deleteAfter","updatedAt")
				SELECT ${input.assetId},${input.verificationEngine ?? "legacy"},'USER',${input.ownerId},
					${input.kind}::"MediaAssetKind",${input.objectKey},${input.mimeType},${input.expectedBytes},
					${guest ? "GUEST_TRIAL" : "ACCOUNT"}::"MediaRetentionClass",${guest?.deleteAfter ?? null}::timestamptz,clock_timestamp() FROM reserved
				RETURNING id
			), audited AS (
				INSERT INTO audit_log (id,"actorUserId",action,"targetType","targetId","after",metadata)
				SELECT gen_random_uuid()::text,${input.ownerId},'MEDIA_UPLOAD_SESSION_CREATED',
					'MEDIA_UPLOAD_SESSION',${input.sessionId},${JSON.stringify(after)}::jsonb,${JSON.stringify(metadata)}::jsonb FROM reserved
			), cleanup AS (
				INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey","availableAt",payload)
				SELECT gen_random_uuid()::text,'MEDIA_OBJECT_DELETE','MEDIA_ASSET',${input.assetId},
					${`guest-media-deadline-cleanup:${input.assetId}`},${guest?.deleteAfter ?? null}::timestamptz,
					${guest ? JSON.stringify({ assetId: input.assetId, objectKey: input.objectKey }) : null}::jsonb
				FROM reserved WHERE ${Boolean(guest)}
			), session AS (
			INSERT INTO media_upload_session
				(id,"assetId","tokenHash","expectedBytes","expiresAt","multipartUploadId","stagingObjectKey",
				"stagedTerminalizationToken","guestCapabilityVersion","guestOriginHash","guestExpectedSha256",status,"finalizationToken","finalizationLeaseExpiresAt")
			SELECT ${input.sessionId},asset.id,${input.tokenHash},${input.expectedBytes},${input.expiresAt},
				${input.multipartUploadId},${input.stagingObjectKey},${randomUUID()},${guest?.capabilityVersion ?? null},
				${guest?.originHash ?? null},${guest?.expectedSha256 ?? null},
				${direct ? "FINALIZING" : "PENDING"}::"UploadSessionStatus",${direct ?? null},
				CASE WHEN ${Boolean(direct)} THEN clock_timestamp() + ${FINALIZATION_LEASE_MS} * interval '1 millisecond' END
			FROM asset RETURNING id)
			SELECT denial, id FROM admission LEFT JOIN session ON TRUE`;
		if (created?.denial) throw new Error(created.denial);
		if (created?.id !== input.sessionId) throw new Error("UPLOAD_SESSION_NOT_CREATED");
		return "CREATED";
	});
}

type UploadLeaseAsset = Pick<
	MediaAsset,
	| "checksum"
	| "storageEtag"
	| "storageVersionId"
	| "finalizedAt"
	| "ownerId"
	| "mimeType"
	| "objectKey"
	| "kind"
	| "retentionClass"
	| "verificationEngine"
	| "deleteAfter"
	| "deletedAt"
	| "byteSize"
>;

// Read the session, immutable input identity and database time in one snapshot.
// Do not deserialize unrelated output, moderation and transfer fields on every upload.
export async function getOwnedMediaUploadSession(
	sessionId: string,
	ownerId: string,
	tx: SnapshotReader = getSnapshotReader(),
	lock = false,
) {
	const [row] = await tx.$queryRaw<
		Array<
			Pick<
				MediaUploadSession,
				| "id"
				| "assetId"
				| "status"
				| "multipartUploadId"
				| "stagingObjectKey"
				| "finalizationToken"
				| "finalizationLeaseExpiresAt"
				| "promotionToken"
				| "promotionMultipartUploadId"
				| "expectedBytes"
				| "expiresAt"
				| "finalizationParts"
				| "guestCompletionConsumedAt"
				| "guestCapabilityVersion"
				| "guestExpectedSha256"
			> &
				UploadLeaseAsset & {
					assetStatus: MediaAsset["status"];
					now: Date;
				}
		>
	>`
		WITH owned AS MATERIALIZED (
			SELECT s.id, s."assetId", s.status, s."multipartUploadId", s."stagingObjectKey", s."finalizationToken",
				s."finalizationLeaseExpiresAt", s."promotionToken", s."promotionMultipartUploadId", s."expectedBytes",
				s."expiresAt", s."finalizationParts", s."guestCompletionConsumedAt", s."guestCapabilityVersion", s."guestExpectedSha256",
				a."ownerId", a."mimeType", a."objectKey", a.kind, a."retentionClass",
				a."verificationEngine", a."deleteAfter", a."deletedAt", a."byteSize",
				a.checksum,a."storageEtag",a."storageVersionId",a."finalizedAt",a.status AS "assetStatus"
			FROM media_upload_session s JOIN media_asset a ON a.id = s."assetId"
			WHERE s.id = ${sessionId} AND a."ownerType" = 'USER' AND a."ownerId" = ${ownerId}
			${lock ? Prisma.sql`FOR UPDATE OF s,a` : Prisma.empty}
		)
		SELECT owned.*,clock_timestamp() AS "now" FROM owned`;
	if (!row) return null;
	const {
		ownerId: assetOwnerId,
		mimeType,
		objectKey,
		kind,
		retentionClass,
		verificationEngine,
		deleteAfter,
		deletedAt,
		byteSize,
		checksum,
		storageEtag,
		storageVersionId,
		finalizedAt,
		assetStatus,
		...session
	} = row;
	return {
		...session,
		asset: {
			id: row.assetId,
			status: assetStatus,
			ownerType: "USER" as const,
			ownerId: assetOwnerId,
			mimeType,
			objectKey,
			kind,
			retentionClass,
			verificationEngine,
			deleteAfter,
			deletedAt,
			byteSize,
			checksum,
			storageEtag,
			storageVersionId,
			finalizedAt,
		},
	};
}

/** A failed direct writer has stopped. Keep the same quota, content binding,
 * session and conditional destination. A later attempt must take a new lease.
 * A concurrent success or a different writer can never be changed here. */
export async function releaseInterruptedGuestUpload(
	input: { sessionId: string; ownerId: string; finalizationToken: string },
	client: Pick<SqlExecutor, "$executeRaw">,
) {
	await client.$executeRaw`
		UPDATE media_upload_session s SET "finalizationLeaseExpiresAt" =
			least(s."finalizationLeaseExpiresAt", clock_timestamp() + interval '2 seconds')
		FROM media_asset a
		WHERE s.id = ${input.sessionId} AND s.status = 'FINALIZING'
			AND s."finalizationToken" = ${input.finalizationToken} AND s."guestExpectedSha256" IS NOT NULL
			AND s."multipartUploadId" IS NULL AND s."promotionMultipartUploadId" IS NULL
			AND a.id = s."assetId" AND a."ownerId" = ${input.ownerId}
			AND a."retentionClass" = 'GUEST_TRIAL' AND a.kind = 'INPUT' AND a.status = 'UPLOADING'`;
}

export async function claimMediaUploadSessionFinalizationTransaction(
	input: {
		sessionId: string;
		ownerId: string;
		guestUpload?: GuestUploadBinding;
		now?: Date;
		leaseDurationMs?: number;
	},
	client: SqlDatabase,
): Promise<MediaUploadFinalizationClaim> {
	const result = await runUploadTransaction<MediaUploadFinalizationClaimResult>(
		client,
		async (tx) => {
			const session = await getOwnedMediaUploadSession(input.sessionId, input.ownerId, tx, true);
			if (!session) throw new Error("Upload session not found for owner");
			const now = input.now ?? session.now;
			// The guest route has already authorized the token, origin and digest. Bind
			// that exact single-part input to this lease before any storage mutation.
			const guest = input.guestUpload;
			if (!guest && (session.guestExpectedSha256 || session.asset.retentionClass === "GUEST_TRIAL"))
				throw new Error("GUEST_UPLOAD_UNAVAILABLE");
			if (
				guest &&
				(session.multipartUploadId !== null ||
					session.guestCompletionConsumedAt !== null ||
					session.guestCapabilityVersion !== guest.capabilityVersion ||
					session.guestExpectedSha256 !== guest.expectedSha256 ||
					session.stagingObjectKey !== guest.stagingObjectKey ||
					session.expectedBytes !== BigInt(guest.expectedBytes) ||
					session.assetId !== guest.assetId ||
					session.asset.ownerId !== guest.ownerId ||
					session.asset.retentionClass !== "GUEST_TRIAL" ||
					session.asset.kind !== "INPUT" ||
					session.asset.verificationEngine !== "legacy" ||
					session.asset.deletedAt !== null ||
					(session.asset.deleteAfter && session.asset.deleteAfter <= now) ||
					session.asset.mimeType !== guest.contentType ||
					session.asset.byteSize !== session.expectedBytes)
			)
				throw new Error("GUEST_UPLOAD_UNAVAILABLE");
			if (guest && session.status === "EXPIRED") throw new MediaUploadSessionExpiredError();
			if (session.status === "COMPLETED") return { outcome: "COMPLETED", asset: session.asset };
			if (session.asset.deletedAt || session.asset.status !== "UPLOADING") {
				throw new Error("Upload session asset is not active");
			}
			if (session.status !== "PENDING" && session.status !== "FINALIZING")
				throw new Error("Upload session is not pending");
			if (
				session.status === "FINALIZING" &&
				(!session.finalizationLeaseExpiresAt || session.finalizationLeaseExpiresAt > now)
			)
				return { outcome: "IN_PROGRESS", asset: session.asset };
			if (!session.stagingObjectKey) throw new Error("Upload session is missing a staging key");
			if (session.expiresAt <= now) {
				const expired = await expirePendingMediaUploadSessions(
					{ sessionId: session.id, ownerId: input.ownerId, now },
					tx,
				);
				if (expired !== 1) throw new Error("Upload session changed concurrently before expiration");
				return { outcome: "EXPIRED", asset: session.asset };
			}
			// The row lock protects the observed multipart tuple. Keep the original
			// parts and retire the previous promotion only if this writer won.
			assertPromotionMultipartPair(session);
			if (session.status === "PENDING" && session.promotionToken)
				throw new Error("Unexpected pending upload promotion");
			const finalizationToken = randomUUID();
			const finalizationLeaseExpiresAt = new Date(
				now.getTime() + normalizeMediaTransferLease(input.leaseDurationMs),
			);
			const changed = await tx.$executeRaw`
			UPDATE media_upload_session SET status='FINALIZING', "finalizationToken"=${finalizationToken},
				"finalizationLeaseExpiresAt"=${finalizationLeaseExpiresAt}, "legacyFinalizationToken"=NULL,
				"promotionMultipartUploadId"=NULL, "promotionToken"=NULL
			WHERE id=${session.id} AND status=${session.status}::"UploadSessionStatus" AND "expiresAt">${now}
				AND (status='PENDING' OR "finalizationLeaseExpiresAt"<=${now})`;
			if (changed !== 1) return { outcome: "IN_PROGRESS", asset: session.asset };
			if (session.promotionMultipartUploadId && session.promotionToken) {
				await tx.$executeRaw`
				INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
				VALUES (gen_random_uuid()::text,'MEDIA_UPLOAD_CLEANUP','MEDIA_ASSET',${session.assetId},
					${`media-upload-promotion-abort:${session.id}:${session.promotionToken}`},
					${JSON.stringify({
						assetId: session.assetId,
						objectKey: session.asset.objectKey,
						multipartUploadId: session.promotionMultipartUploadId,
						promotionAbortOnly: true,
					})}::jsonb)`;
			}
			return {
				outcome: "CLAIMED",
				asset: session.asset,
				finalizationToken,
				finalizationParts: session.finalizationParts,
				multipartUploadId: session.multipartUploadId,
				promotionMultipartUploadId: null,
				promotionToken: null,
				stagingObjectKey: session.stagingObjectKey,
			};
		},
	);
	if (result.outcome === "EXPIRED") throw new MediaUploadSessionExpiredError();
	return result;
}

export async function recordMediaUploadPromotionMultipartTransaction(
	input: {
		sessionId: string;
		ownerId: string;
		finalizationToken: string;
		multipartUploadId: string;
		promotionToken: string;
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<{ multipartUploadId: string; promotionToken: string }> {
	if (!input.multipartUploadId || !input.promotionToken) {
		throw new Error("Promotion multipart upload ID and token are required");
	}
	return runSerializable(client, async (tx) => {
		const session = await tx.mediaUploadSession.findFirst({
			where: { id: input.sessionId, asset: { ownerType: "USER", ownerId: input.ownerId } },
		});
		if (!session) throw new Error("Upload session not found for owner");
		const now = input.now ?? (await getDatabaseNow(tx));
		if (
			session.status !== "FINALIZING" ||
			session.finalizationToken !== input.finalizationToken ||
			!session.finalizationLeaseExpiresAt ||
			session.finalizationLeaseExpiresAt <= now
		) {
			throw new Error("Upload session finalization is not owned by this token");
		}
		assertPromotionMultipartPair(session);
		if (session.promotionMultipartUploadId && session.promotionToken) {
			if (
				session.promotionMultipartUploadId === input.multipartUploadId &&
				session.promotionToken === input.promotionToken
			) {
				return {
					multipartUploadId: session.promotionMultipartUploadId,
					promotionToken: session.promotionToken,
				};
			}
			throw new Error("Upload session already has a durable promotion multipart");
		}
		const recorded = await tx.mediaUploadSession.updateMany({
			where: {
				id: session.id,
				status: "FINALIZING",
				finalizationToken: input.finalizationToken,
				finalizationLeaseExpiresAt: { gt: now },
				promotionMultipartUploadId: null,
				promotionToken: null,
			},
			data: {
				promotionMultipartUploadId: input.multipartUploadId,
				promotionToken: input.promotionToken,
			},
		});
		if (recorded.count !== 1) {
			throw new Error("Upload session changed concurrently before promotion registration");
		}
		return { multipartUploadId: input.multipartUploadId, promotionToken: input.promotionToken };
	});
}

/**
 * Extends the active finalization lease before a caller performs destructive
 * storage recovery. The token CAS is a fencing point: callers must snapshot
 * candidate multipart IDs before this operation and never list again after it.
 */
export async function renewMediaUploadSessionFinalizationLeaseTransaction(
	input: {
		sessionId: string;
		ownerId: string;
		finalizationToken: string;
		now?: Date;
		leaseDurationMs?: number;
	},
	client: MediaTransactionClient,
): Promise<{ finalizationLeaseExpiresAt: Date }> {
	return runSerializable(client, async (tx) => {
		const now = input.now ?? (await getDatabaseNow(tx));
		const finalizationLeaseExpiresAt = new Date(
			now.getTime() + normalizeMediaTransferLease(input.leaseDurationMs),
		);
		const renewed = await tx.mediaUploadSession.updateMany({
			where: {
				id: input.sessionId,
				asset: { ownerType: "USER", ownerId: input.ownerId },
				status: "FINALIZING",
				finalizationToken: input.finalizationToken,
				finalizationLeaseExpiresAt: { gt: now },
				promotionMultipartUploadId: null,
				promotionToken: null,
			},
			data: { finalizationLeaseExpiresAt },
		});
		if (renewed.count !== 1) {
			throw new Error("Upload session finalization is not owned by this token");
		}
		return { finalizationLeaseExpiresAt };
	});
}

export async function clearMediaUploadPromotionMultipartTransaction(
	input: {
		sessionId: string;
		ownerId: string;
		finalizationToken: string;
		multipartUploadId: string;
		promotionToken: string;
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<void> {
	return runSerializable(client, async (tx) => {
		const now = input.now ?? (await getDatabaseNow(tx));
		const cleared = await tx.mediaUploadSession.updateMany({
			where: {
				id: input.sessionId,
				asset: { ownerType: "USER", ownerId: input.ownerId },
				status: "FINALIZING",
				finalizationToken: input.finalizationToken,
				finalizationLeaseExpiresAt: { gt: now },
				promotionMultipartUploadId: input.multipartUploadId,
				promotionToken: input.promotionToken,
			},
			data: { promotionMultipartUploadId: null, promotionToken: null },
		});
		if (cleared.count !== 1) {
			throw new Error("Upload session final promotion multipart is not owned by this token");
		}
	});
}

export function normalizeMediaTransferLease(value: number | undefined): number {
	if (!Number.isSafeInteger(value) || !value || value <= 0) return FINALIZATION_LEASE_MS;
	return value;
}

// Both expiry and deterministic rejection schedule the same physical cleanup.
// A delayed, fenced worker owns deletion and quota release.
function uploadCleanup(outcome: "EXPIRED" | "ABORTED") {
	const expired = outcome === "EXPIRED";
	const prefix = expired
		? "media-upload-staging-expire-cleanup:"
		: "media-upload-finalization-failure-cleanup:";
	return Prisma.sql`INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey","availableAt",payload)
		SELECT gen_random_uuid()::text,'MEDIA_UPLOAD_CLEANUP','MEDIA_ASSET',"assetId",
			${prefix} || id, at + ${STAGING_WRITE_URL_GRACE_MS} * interval '1 millisecond',
			jsonb_strip_nulls(jsonb_build_object('assetId',"assetId",'objectKey',"stagingObjectKey",
				'cleanupObjectKeys',jsonb_build_array("objectKey"),'uploadSessionId',id,
				'reservationStatus',${expired ? "EXPIRED" : "RELEASED"}::text,'promotionObjectKey',"objectKey",
				'multipartUploadId',"multipartUploadId",'promotionMultipartUploadId',"promotionMultipartUploadId",
				'promotionToken',"promotionToken"))
		FROM changed WHERE status=${outcome}::"UploadSessionStatus"`;
}

export async function failMediaUploadSessionFinalizationTransaction(
	input: {
		sessionId: string;
		ownerId: string;
		finalizationToken: string;
		reason: string;
		now?: Date;
	},
	client: SqlExecutor,
) {
	const [asset] = await client.$queryRaw<Array<{ id: string; status: "DELETED" }>>`
		WITH locked AS MATERIALIZED (
			SELECT s.id,a."objectKey",s."promotionMultipartUploadId",s."promotionToken"
			FROM media_upload_session s JOIN media_asset a ON a.id=s."assetId"
			WHERE s.id=${input.sessionId} AND s.status='FINALIZING' AND s."finalizationToken"=${input.finalizationToken}
				AND a."ownerType"='USER' AND a."ownerId"=${input.ownerId} AND a."deletedAt" IS NULL AND a.status='UPLOADING'
			FOR UPDATE OF s,a
		), tick AS MATERIALIZED (
			SELECT locked.*,COALESCE(${input.now ?? null}::timestamptz,clock_timestamp()) AS at FROM locked
		), changed AS (
			UPDATE media_upload_session s SET status='ABORTED',"finalizationToken"=NULL,"finalizationLeaseExpiresAt"=NULL,
				"stagedTerminalizationToken"=NULL,"promotionMultipartUploadId"=NULL,"promotionToken"=NULL
			FROM tick t WHERE s.id=t.id AND s."finalizationLeaseExpiresAt">t.at
			RETURNING s.id,s."assetId",s.status,s."stagingObjectKey",s."multipartUploadId",
				t."objectKey",t."promotionMultipartUploadId",t."promotionToken",t.at
		), cleanup AS (${uploadCleanup("ABORTED")}), audited AS (
			INSERT INTO audit_log (id,"actorUserId",action,"targetType","targetId","before","after",metadata)
			SELECT gen_random_uuid()::text,${input.ownerId},'MEDIA_UPLOAD_REJECTED','MEDIA_UPLOAD_SESSION',id,
				'{"status":"FINALIZING"}'::jsonb,'{"status":"ABORTED"}'::jsonb,
				jsonb_build_object('assetId',"assetId",'reason',${input.reason}::text) FROM changed
		)
		UPDATE media_asset a SET status='DELETED',"deletedAt"=c.at,"updatedAt"=c.at
		FROM changed c WHERE a.id=c."assetId" RETURNING a.id,a.status`;
	if (!asset) throw new Error("Upload session finalization is not owned by this token");
	return asset;
}

type SealedUpload = Pick<
	MediaAsset,
	| "id"
	| "status"
	| "mimeType"
	| "byteSize"
	| "verificationEngine"
	| "checksum"
	| "storageEtag"
	| "storageVersionId"
	| "finalizedAt"
> & { reviewEventId: string | null };

export async function completeMediaUploadSessionTransaction(
	input: {
		sessionId: string;
		ownerId: string;
		/** Server-derived identity of a direct guest upload. */
		guestAssetId?: string;
		checksum: string;
		storageEtag?: string | null;
		storageVersionId?: string | null;
		finalizationToken: string;
		promotion?: { multipartUploadId: string; promotionToken: string };
		now?: Date;
	},
	client: SqlDatabase,
) {
	const seal = async (tx: SqlExecutor) => {
		// Only the owner of the current unexpired lease may seal this exact object.
		// Lock the session, asset and guest reservation before sampling the clock.
		// All writes depend on the same guarded transition.
		const [sealed] = await tx.$queryRaw<
			(SealedUpload & { reservationId: string | null; guest: boolean })[]
		>`
			WITH locked AS MATERIALIZED (
				SELECT s.id,s."expiresAt",a."deleteAfter",s."expectedBytes",s."guestExpectedSha256" IS NOT NULL AS guest
				FROM media_upload_session s JOIN media_asset a ON a.id = s."assetId"
				WHERE s.id = ${input.sessionId} AND s.status = 'FINALIZING'
					AND s."finalizationToken" = ${input.finalizationToken}
					AND s."promotionMultipartUploadId" IS NOT DISTINCT FROM ${input.promotion?.multipartUploadId ?? null}::text
					AND s."promotionToken" IS NOT DISTINCT FROM ${input.promotion?.promotionToken ?? null}::text
					AND a."ownerType" = 'USER' AND a."ownerId" = ${input.ownerId}
					${input.guestAssetId === undefined ? Prisma.empty : Prisma.sql`AND a.id=${input.guestAssetId} AND s."guestExpectedSha256" IS NOT NULL`}
					AND a.status = 'UPLOADING' AND a."deletedAt" IS NULL
					AND (s."guestExpectedSha256" IS NULL OR s."guestExpectedSha256" = ${input.checksum})
					AND ((a."retentionClass" = 'ACCOUNT' AND s."guestExpectedSha256" IS NULL) OR (
						s."guestExpectedSha256" IS NOT NULL AND s."guestCompletionConsumedAt" IS NULL
						AND s."multipartUploadId" IS NULL AND s."promotionToken" IS NULL
						AND a."retentionClass" = 'GUEST_TRIAL' AND a.kind = 'INPUT'
						AND a."verificationEngine" = 'legacy' AND s."expectedBytes" = a."byteSize"))
					AND (s."promotionMultipartUploadId" IS NULL) = (s."promotionToken" IS NULL)
				FOR UPDATE OF s, a
			), quota AS MATERIALIZED (
				SELECT r."expiresAt" FROM locked l JOIN storage_usage_reservation r
					ON l.guest AND r."referenceKey"='media-upload:' || l.id
				WHERE r.status='ACTIVE' AND r."ownerType"='USER' AND r."ownerId"=${input.ownerId}
					AND r.bytes>=l."expectedBytes" AND r."releasedAt" IS NULL
				FOR UPDATE OF r
			), tick AS MATERIALIZED (
				SELECT l.id,l."expiresAt",l."deleteAfter",q."expiresAt" AS "quotaExpiresAt",
					COALESCE(${input.now ?? null}::timestamptz, clock_timestamp()) AS at
				FROM locked l LEFT JOIN quota q ON true
			), completed AS (
				UPDATE media_upload_session s SET status = 'COMPLETED', "completedAt" = tick.at,
					"finalizationToken" = NULL, "finalizationLeaseExpiresAt" = NULL,
					"stagedTerminalizationToken" = NULL, "promotionMultipartUploadId" = NULL, "promotionToken" = NULL
				FROM tick WHERE s.id = tick.id AND s."finalizationLeaseExpiresAt" > tick.at
					AND (s."guestExpectedSha256" IS NULL OR (tick."expiresAt" > tick.at
						AND tick."deleteAfter" > tick.at AND tick."quotaExpiresAt" > tick.at))
				RETURNING s.id, s."assetId", s."stagingObjectKey", s."completedAt", s."guestExpectedSha256" IS NOT NULL AS guest
			), sealed AS (
				UPDATE media_asset a SET status = 'VERIFYING', checksum = ${input.checksum},
					"storageEtag" = ${input.storageEtag ?? null}, "storageVersionId" = ${input.storageVersionId ?? null},
					"finalizedAt" = c."completedAt", "updatedAt" = c."completedAt"
				FROM completed c WHERE a.id = c."assetId" RETURNING a.id,a.status,a."mimeType",a."byteSize",a."verificationEngine",
				a."ownerType",a.kind,a."objectKey",a."retentionClass",
				a.checksum,a."storageEtag",a."storageVersionId",a."finalizedAt",a."ownerId",a."verificationGeneration"
			), metered AS (
				UPDATE storage_usage_reservation r SET status = 'COMMITTED' FROM completed c
				WHERE r."referenceKey" = 'media-upload:' || c.id AND r.status = 'ACTIVE'
					AND r."ownerType" = 'USER' AND r."ownerId" = ${input.ownerId} RETURNING r.id
			), review AS (
				INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
				SELECT gen_random_uuid()::text,'MEDIA_ASSET_VERIFY','MEDIA_ASSET',id,'media-asset-verify:' || id || ':g' || greatest(1, "verificationGeneration") || ':poll',
					jsonb_build_object('assetId',id,'ownerType','USER','ownerId',"ownerId")
				FROM sealed WHERE "verificationEngine" = 'legacy' RETURNING id
			), cleanup AS (
				INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey","availableAt",payload)
				SELECT gen_random_uuid()::text,'MEDIA_UPLOAD_CLEANUP','MEDIA_ASSET',"assetId",
					'media-upload-staging-expire-cleanup:' || id, "completedAt" + ${STAGING_WRITE_URL_GRACE_MS} * interval '1 millisecond',
					jsonb_build_object('assetId',"assetId",'objectKey',"stagingObjectKey")
				FROM completed WHERE "stagingObjectKey" IS NOT NULL AND NOT guest
			), audited AS (
				-- A completion requires a non-null audit target. Any missing dependent
				-- write invalidates the statement, even when running without a wrapper.
				INSERT INTO audit_log (id,"actorUserId",action,"targetType","targetId","before","after",metadata)
				SELECT gen_random_uuid()::text,asset."ownerId",'MEDIA_UPLOAD_COMPLETED','MEDIA_ASSET',asset.id,
					'{"status":"UPLOADING"}'::jsonb, '{"status":"VERIFYING"}'::jsonb,
					jsonb_build_object('sessionId',${input.sessionId}::text)
					|| CASE WHEN ${canSealImage} THEN jsonb_build_object('sealedImage',${sealedImageDigest})
						ELSE '{}'::jsonb END
				FROM completed c LEFT JOIN sealed asset ON asset.id=c."assetId"
					AND (NOT c.guest OR (EXISTS (SELECT 1 FROM metered) AND EXISTS (SELECT 1 FROM review)))
			)
			SELECT a.id, a.status, a."mimeType", a."byteSize", a."verificationEngine",
				a.checksum, a."storageEtag", a."storageVersionId", a."finalizedAt",
				c.guest, (SELECT id FROM review) AS "reviewEventId", (SELECT id FROM metered) AS "reservationId"
			FROM completed c LEFT JOIN sealed a ON a.id = c."assetId"`;
		if (sealed) {
			if (!sealed.id) throw new Error("Upload asset changed concurrently before completion");
			if (sealed.guest && (!sealed.reservationId || !sealed.reviewEventId))
				throw new Error("GUEST_UPLOAD_UNAVAILABLE");
			return sealed;
		}

		// No reversal or second write on a miss. A replay must return the original
		// sealed bytes. Other states keep the existing actionable errors.
		const session = await getOwnedMediaUploadSession(input.sessionId, input.ownerId, tx);
		if (!session) throw new Error("Upload session not found for owner");
		if (
			input.guestAssetId !== undefined &&
			(session.asset.id !== input.guestAssetId || !session.guestExpectedSha256)
		)
			throw new Error("GUEST_UPLOAD_UNAVAILABLE");
		if (session.status === "COMPLETED") return session.asset;
		const now = input.now ?? session.now;
		// A lost lease may recover. The original guest upload deadline cannot.
		if (input.guestAssetId !== undefined && session.expiresAt <= now)
			throw new MediaUploadSessionExpiredError();
		if (session.asset.deletedAt || session.asset.status !== "UPLOADING") {
			throw new Error("Upload session asset is not active");
		}
		if (session.status !== "FINALIZING" || session.finalizationToken !== input.finalizationToken) {
			throw new Error("Upload session is not finalizing with this token");
		}
		if (!session.finalizationLeaseExpiresAt || session.finalizationLeaseExpiresAt <= now) {
			throw new Error("Upload session finalization lease expired");
		}
		assertPromotionMultipartPair(session);
		if (session.promotionMultipartUploadId && session.promotionToken) {
			if (
				input.promotion?.multipartUploadId !== session.promotionMultipartUploadId ||
				input.promotion?.promotionToken !== session.promotionToken
			) {
				throw new Error("Upload session final promotion multipart is not owned by this token");
			}
		} else if (input.promotion) {
			throw new Error("Upload session has no durable final promotion multipart");
		}
		if (session.guestExpectedSha256 && session.guestExpectedSha256 !== input.checksum)
			throw new Error("GUEST_UPLOAD_METADATA_MISMATCH");
		if (session.guestExpectedSha256) throw new Error("GUEST_UPLOAD_UNAVAILABLE");
		throw new Error("Upload session changed concurrently before completion");
	};
	// Direct uploads consume an existing reservation, without admitting any bytes.
	// One PostgreSQL statement commits the seal. A miss only reads the prior state.
	return input.guestAssetId === undefined ? runUploadTransaction(client, seal) : seal(client);
}

export class MediaUploadSessionExpiredError extends Error {
	constructor() {
		super("Upload session expired");
		this.name = "MediaUploadSessionExpiredError";
	}
}

/** A sweep locks one bounded batch. An interrupted writer is reopened only
 * while its original URL is valid. Expiration schedules private cleanup, never
 * frees quota or deletes bytes. A claimed upload uses the same transition. */
export async function expirePendingMediaUploadSessions(
	input: { now: Date } & ({ limit: number } | { sessionId: string; ownerId: string }),
	client: SqlExecutor,
): Promise<number> {
	const target = "sessionId" in input ? input : undefined;
	const selection =
		"limit" in input
			? Prisma.sql`ORDER BY session."finalizationLeaseExpiresAt" NULLS LAST, session."expiresAt", session.id
			LIMIT ${Math.min(Math.max(input.limit, 1), 500)} FOR UPDATE OF session, asset SKIP LOCKED`
			: Prisma.sql`FOR UPDATE OF session, asset`;
	const [row] = await client.$queryRaw<Array<{ count: number }>>`
		WITH due AS MATERIALIZED (
			${dueUploads(input.now, target)} ${selection}
		), changed AS (
			UPDATE media_upload_session s SET
				status = CASE WHEN s."expiresAt" <= ${input.now}
					THEN 'EXPIRED' ELSE 'PENDING' END::"UploadSessionStatus",
				"stagedTerminalizationToken" = CASE WHEN s."expiresAt" > ${input.now}
					THEN COALESCE(s."stagedTerminalizationToken",gen_random_uuid()::text) END,
				"finalizationToken" = NULL, "finalizationLeaseExpiresAt" = NULL,
				"legacyFinalizationToken" = NULL, "promotionMultipartUploadId" = NULL, "promotionToken" = NULL
			FROM due d WHERE s.id = d.id AND s."stagedTerminalizationToken" IS NOT DISTINCT FROM d."stagedTerminalizationToken"
			RETURNING s.id, s."assetId", s.status, s."stagingObjectKey", s."multipartUploadId",
				d."objectKey", d."promotionMultipartUploadId", d."promotionToken", d.status AS prior, ${input.now}::timestamptz AS at
		), aborted AS (
			INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
			SELECT gen_random_uuid()::text,'MEDIA_UPLOAD_CLEANUP','MEDIA_ASSET',"assetId",
				'media-upload-promotion-abort:' || id || ':' || "promotionToken",
				jsonb_build_object('assetId',"assetId",'objectKey',"objectKey",
					'multipartUploadId',"promotionMultipartUploadId",'promotionAbortOnly',true)
			FROM changed WHERE "promotionMultipartUploadId" IS NOT NULL
		), cleanup AS (${uploadCleanup("EXPIRED")}), audited AS (
			INSERT INTO audit_log (id,action,"targetType","targetId","before","after",metadata)
			SELECT gen_random_uuid()::text,'MEDIA_UPLOAD_EXPIRED','MEDIA_UPLOAD_SESSION',id,
				jsonb_build_object('status',prior),'{"status":"EXPIRED"}'::jsonb,jsonb_build_object('assetId',"assetId")
			FROM changed WHERE status='EXPIRED'
		)
		SELECT count(*)::integer AS count FROM changed`;
	if (!row) throw new Error("Upload sweep did not return a count");
	return row.count;
}

async function getDatabaseNow(client: Prisma.TransactionClient): Promise<Date> {
	const [row] = await client.$queryRaw<Array<{ now: Date }>>`SELECT CURRENT_TIMESTAMP AS "now"`;
	if (!row) throw new Error("Database did not return its current time");
	return row.now;
}

function assertPromotionMultipartPair(session: {
	promotionMultipartUploadId?: string | null;
	promotionToken?: string | null;
}): void {
	const hasMultipartUploadId = session.promotionMultipartUploadId != null;
	const hasPromotionToken = session.promotionToken != null;
	if (hasMultipartUploadId !== hasPromotionToken) {
		throw new Error("Upload session promotion multipart state is incomplete");
	}
}

export async function markMediaAssetDeletedTransaction(
	input: { assetId: string; ownerId: string; now?: Date },
	client: MediaTransactionClient,
) {
	return runSerializable(client, async (tx) => {
		await lockMediaAssetGenerationBindings([input.assetId], tx);
		const existing = await tx.mediaAsset.findFirst({
			where: {
				id: input.assetId,
				ownerType: "USER",
				ownerId: input.ownerId,
				deletedAt: null,
				status: { not: "UPLOADING" },
			},
		});
		if (!existing) throw new Error("Media asset not found for owner");
		const liveBinding = await tx.generationJobAsset.findFirst({
			where: {
				assetId: existing.id,
				job: { status: { in: [...LIVE_GENERATION_JOB_STATUSES] } },
			},
			select: { jobId: true },
		});
		if (liveBinding) throw new Error("MEDIA_ASSET_BOUND_TO_ACTIVE_GENERATION_JOB");
		const now = input.now ?? new Date();
		const asset = await tx.mediaAsset.update({
			where: { id: existing.id },
			data: { status: "DELETED", deletedAt: now },
		});
		const uploadSession = await tx.mediaUploadSession.findFirst({
			where: { assetId: existing.id },
			select: { id: true },
		});
		await tx.outboxEvent.create({
			data: {
				eventType: "MEDIA_OBJECT_DELETE",
				aggregateType: "MEDIA_ASSET",
				aggregateId: existing.id,
				dedupeKey: `media-object-delete:${existing.id}`,
				availableAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
				payload: {
					assetId: existing.id,
					objectKey: existing.objectKey,
					deleteBy: new Date(now.getTime() + 24 * 60 * 60 * 1_000).toISOString(),
					...(uploadSession
						? { uploadSessionId: uploadSession.id, reservationStatus: "RELEASED" }
						: existing.kind === "OUTPUT"
							? { storageReservationReferenceKey: `generation-output:${existing.id}` }
							: {
									storageReservationReferenceKey: existing.objectKey.startsWith(
										TEMPORARY_REFERENCE_PREFIX,
									)
										? `${TEMPORARY_REFERENCE_RESERVATION_PREFIX}${existing.id}`
										: `media-draft:${existing.id}`,
								}),
				},
			},
		});
		await tx.auditLog.create({
			data: {
				actorUserId: input.ownerId,
				action: "MEDIA_ASSET_DELETED",
				targetType: "MEDIA_ASSET",
				targetId: existing.id,
				before: { status: existing.status },
				after: { status: "DELETED" },
				metadata: {},
			},
		});
		return asset;
	});
}

export async function getOwnedMediaAsset(
	assetId: string,
	ownerId: string,
	client?: MediaDatabaseClient,
) {
	return getMediaDatabaseClient(client).mediaAsset.findFirst({
		where: { id: assetId, ownerType: "USER", ownerId },
	});
}

export async function getOwnedMediaAssetReadState(
	input: {
		assetId: string;
		ownerId: string;
		verification: MediaAssetVerificationBoundary;
	},
	client: SnapshotReader = getSnapshotReader(),
) {
	type Access = Pick<
		MediaAsset,
		| "id"
		| "objectKey"
		| "ownerType"
		| "ownerId"
		| "deletedAt"
		| "deleteAfter"
		| "status"
		| "verificationValidUntil"
	>;
	const [row] = await client.$queryRaw<
		Array<
			Access & {
				readable: boolean;
				evidence: Pick<AssetModerationResult, "status" | "reasonCode"> | null;
			}
		>
	>`
		SELECT asset.id, asset."objectKey", asset."ownerType", asset."ownerId", asset."deletedAt",
			asset."deleteAfter", asset.status, asset."verificationValidUntil",
			COALESCE(${approvedAssetSql(input.verification, Prisma.sql`${input.verification.now}::timestamptz`)} AND ${assetPromptAllowedSql}, false) AS readable,
			CASE WHEN evidence.status IS NOT NULL THEN
				jsonb_build_object('status',evidence.status,'reasonCode',evidence."reasonCode") END AS evidence
		FROM media_asset asset ${latestAccessEvidence}
		WHERE asset.id=${input.assetId} AND asset."ownerType"='USER' AND asset."ownerId"=${input.ownerId}`;
	if (!row) return null;
	const { readable, evidence, ...asset } = row;
	return { readable, asset: { ...asset, moderationResults: evidence ? [evidence] : [] } };
}
