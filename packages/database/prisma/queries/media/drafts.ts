import { randomUUID } from "node:crypto";

import {
	isImageAutomaticDeletionEnabled,
	IMAGE_CATALOG_SWITCH_KEYS,
	applyImageProductSwitches,
	isEzPicProductKey,
	parseImageSelection,
	TEMPORARY_REFERENCE_RESERVATION_PREFIX,
	type EzPicProductKey,
	type ImageAspectRatio,
	type ImageBackground,
	type ImageOutputFormat,
	type ImageSkuKey,
} from "@repo/config";
import { maximumMediaStorageBytes } from "@repo/config/server";

import type { SnapshotReader } from "../../client";
import type { Prisma } from "../../generated/client";
import type { SqlDatabase, SqlExecutor } from "../../request-sql";
import {
	prepareDraftAssetTransfer,
	getAccountInputCopyStatus,
	type AccountInputCopyStatus,
} from "./account-input-copy";
import { MEDIA_ASSET_BINDING_LOCK_NAMESPACE } from "./asset-binding-locks";
import {
	hasCurrentApprovedMediaAssetEvidence,
	type MediaAssetVerificationBoundary,
} from "./assets";
import { isConfirmedAdultReference } from "./confirmed-adult-reference";
import { lockGuestBootstrapCapacity } from "./guest-capacity";
import type { GuestUploadReviewBinding } from "./guest-runtime";
import { disabledCatalogKeysSql } from "./model-switches";
import { dueDraft } from "./recovery-sql";
import {
	latestEvidence,
	latestUploadEvidence,
	reviewedAssetFields,
	withLatestDecision,
	type ReviewedAsset,
} from "./reviewed-asset";
import { effectiveMediaStorageLimit } from "./storage-quota";
import { unexpiredStorageReservations } from "./temporary-references";
import type { MediaTransactionClient } from "./types";

interface GuestUploadDraftSettings {
	productKey: EzPicProductKey;
	skuKey: ImageSkuKey;
	prompt: string;
	aspectRatio?: ImageAspectRatio;
	outputFormat?: ImageOutputFormat;
	background?: ImageBackground;
	frameCount?: number;
	frameDurationMs?: number;
}

function normalizeGuestUploadDraft(input: GuestUploadDraftSettings) {
	return normalizeImageDraft(input.productKey, {
		kind: "image-to-image",
		prompt: input.prompt,
		skuKey: input.skuKey,
		aspectRatio: input.aspectRatio ?? "auto",
		...(input.outputFormat === undefined ? {} : { outputFormat: input.outputFormat }),
		...(input.background === undefined ? {} : { background: input.background }),
		...(input.frameCount === undefined ? {} : { frameCount: input.frameCount }),
		...(input.frameDurationMs === undefined ? {} : { frameDurationMs: input.frameDurationMs }),
	});
}

/** A completion may recover only its original browser, settings and authenticated owner. */
export async function canRecoverGuestDraftClaim(
	input: GuestUploadDraftSettings & {
		sessionId: string;
		assetId: string;
		ownerId: string;
		expectedSha256: string;
		originHash: string;
		capabilityVersion: string;
		promotionPeriod: string;
		claimTokenHash: string;
		anonymousOwnerId?: string;
		verification: MediaAssetVerificationBoundary;
	},
	client: Pick<SqlExecutor, "$queryRaw">,
): Promise<boolean> {
	const draft = normalizeGuestUploadDraft(input);
	if (!draft) return false;
	// Use one statement snapshot. A bound identity is recoverable only by the
	// same authenticated guest before any trial has started.
	const [asset] = await client.$queryRaw<Array<ReviewedAsset & { now: Date }>>`
		WITH tick AS MATERIALIZED (SELECT clock_timestamp() AS now)
		SELECT ${reviewedAssetFields},tick.now
		FROM media_asset asset CROSS JOIN tick
		JOIN media_upload_session s ON s."assetId"=asset.id
		JOIN guest_session_bootstrap b ON b."sourceAssetId"=asset.id
		JOIN generation_draft d ON d.id=b."claimedDraftId" AND d."assetId"=asset.id
		${latestEvidence}
		WHERE asset.id=${input.assetId} AND asset."ownerType"='USER'
			AND asset.kind='INPUT' AND asset."retentionClass"='GUEST_TRIAL'
			AND asset.checksum=${input.expectedSha256} AND asset."deletedAt" IS NULL
			AND (asset."deleteAfter" IS NULL OR asset."deleteAfter">tick.now)
			AND s.id=${input.sessionId} AND s.status='COMPLETED' AND s."guestCompletionConsumedAt" IS NOT NULL
			AND s."guestExpectedSha256"=asset.checksum AND s."guestOriginHash"=${input.originHash}
			AND s."guestCapabilityVersion"=${input.capabilityVersion} AND s."expiresAt">tick.now
			AND b."claimHash"=${input.claimTokenHash} AND b."idempotencyKey"=${"guest-bootstrap:" + input.sessionId}
			AND b."promotionPeriod"=${input.promotionPeriod} AND b."expiresAt">tick.now
			AND b."principalLeaseToken" IS NULL AND b."principalLeaseExpiresAt" IS NULL
			AND ((b."ownerId" IS NULL AND b."completedAt" IS NULL)
				OR (b."ownerId"=${input.anonymousOwnerId ?? null}::text AND b."completedAt" IS NOT NULL))
			AND ((d.status='ACTIVE' AND asset."ownerId"=${input.ownerId})
				OR (d.status='SUBMITTED' AND asset."ownerId"=b."ownerId" AND b."ownerId"=${input.anonymousOwnerId ?? null}::text
					AND NOT EXISTS(SELECT 1 FROM guest_media_trial WHERE "sourceBootstrapId"=b.id)))
			AND d."claimTokenHash"=b."claimHash" AND d."ownerType"='USER'
			AND d."ownerId"=asset."ownerId" AND d."submittedByUserId"=asset."ownerId" AND d."expiresAt">tick.now
			AND d."productKey"=${draft.productKey} AND d."inputSnapshot"=${JSON.stringify(draft.inputSnapshot)}::jsonb`;
	return (
		!!asset &&
		hasCurrentApprovedMediaAssetEvidence(withLatestDecision(asset), {
			...input.verification,
			now: asset.now,
		})
	);
}

export async function finalizeGuestDraftFromReadyUploadTransaction(
	input: GuestUploadDraftSettings &
		GuestUploadReviewBinding & {
			blocked?: boolean;
			consumedTokenHash: string;
			claimTokenHash: string;
			promotionPeriod: string;
			maximumOutstandingBootstraps: number;
			expiresAt: Date;
			verification: MediaAssetVerificationBoundary;
		},
	client: SqlDatabase,
): Promise<{ id: string; expiresAt: Date }> {
	const normalized = normalizeGuestUploadDraft(input);
	if (!normalized) {
		throw new Error("GUEST_PRODUCT_UNAVAILABLE");
	}
	const cap = input.maximumOutstandingBootstraps;
	if (!Number.isSafeInteger(cap) || cap < 1)
		throw new Error("GUEST_OUTSTANDING_BOOTSTRAP_CAP_INVALID");
	async function readVerifiedUpload(reader: SnapshotReader) {
		const [row] = await reader.$queryRaw<
			Array<
				ReviewedAsset & {
					expiresAt: Date;
					now: Date;
					evidence: { rawEnvelope?: unknown } | null;
				}
			>
		>`
			SELECT s."expiresAt", clock_timestamp() AS now, ${reviewedAssetFields}
			FROM media_upload_session s JOIN media_asset asset ON asset.id=s."assetId"
			${latestUploadEvidence}
			WHERE s.id = ${input.sessionId} AND s."assetId" = ${input.assetId} AND s.status = 'COMPLETED'
				AND s."tokenHash" = ${input.completionTokenHash} AND s."guestCompletionConsumedAt" IS NULL
				AND s."guestCapabilityVersion" = ${input.capabilityVersion}
				AND s."guestOriginHash"=${input.originHash} AND s."guestExpectedSha256"=${input.expectedSha256}
				AND asset."ownerId"=${input.ownerId} AND asset.checksum=s."guestExpectedSha256"
				AND asset."retentionClass"='GUEST_TRIAL' AND asset.kind='INPUT' AND asset."ownerType"='USER'`;
		if (!row) throw new Error("GUEST_UPLOAD_UNAVAILABLE");
		const asset = withLatestDecision(row);
		const assertAvailable = (now: Date) => {
			if (
				row.expiresAt <= now ||
				input.expiresAt <= now ||
				asset.status === "DELETED" ||
				asset.deletedAt ||
				(asset.deleteAfter && asset.deleteAfter <= now)
			)
				throw new Error("GUEST_UPLOAD_UNAVAILABLE");
			const verification = { ...input.verification, now };
			if (!hasCurrentApprovedMediaAssetEvidence(asset, verification)) {
				const code = guestUploadVerificationError(asset, verification);
				const evidence = asset.moderationResults[0];
				const adult =
					code === "GUEST_UPLOAD_CONTENT_REJECTED" &&
					evidence &&
					(evidence.reasonCode === "SEXUAL_CONTENT" ||
						(evidence.reasonCode === "SEEAPI_CONTENT_NOT_ALLOWED" &&
							evidence.provider === "seeapi" &&
							isConfirmedAdultReference(row.evidence?.rawEnvelope, evidence.providerTaskId)));
				throw Object.assign(new Error(code), adult ? { moderationReason: "sexualContent" } : {});
			}
		};
		assertAvailable(row.now);
		return { asset, assertAvailable };
	}
	// The hint can save a transaction on denial. If the decision changed,
	// discard this read and authorize only after taking the normal locks.
	if (input.blocked) await readVerifiedUpload(client);
	const draftId = randomUUID();
	const bootstrapId = randomUUID();
	return withGuestDraftCommitRetry(
		client,
		async (tx) => {
			// Each materialized dependency forces the same lock order as cleanup. Only
			// use this statement to locate and lock rows, never to authorize a claim.
			const [identity] = await tx.$queryRaw<Array<{ assetId: string }>>`
				WITH token AS MATERIALIZED (
					SELECT pg_advisory_xact_lock(hashtextextended(${input.completionTokenHash}, 0))
				), binding AS MATERIALIZED (
					SELECT s."assetId", pg_advisory_xact_lock(hashtextextended(
						${MEDIA_ASSET_BINDING_LOCK_NAMESPACE} || ':' || s."assetId", 0))
					FROM media_upload_session s CROSS JOIN token
					WHERE s.id = ${input.sessionId} AND s."tokenHash" = ${input.completionTokenHash}
						AND s."guestCompletionConsumedAt" IS NULL
						AND s."guestCapabilityVersion" = ${input.capabilityVersion} AND s.status = 'COMPLETED'
				), verification AS MATERIALIZED (
					SELECT "assetId", pg_advisory_xact_lock(hashtextextended('media-verification:' || "assetId", 0))
					FROM binding
				), asset AS MATERIALIZED (
					SELECT id FROM media_asset WHERE id = (SELECT "assetId" FROM verification) FOR UPDATE
				)
				SELECT "assetId" FROM media_upload_session
				WHERE id = ${input.sessionId} AND "assetId" = (SELECT id FROM asset) FOR UPDATE`;
			if (!identity || identity.assetId !== input.assetId)
				throw new Error("GUEST_UPLOAD_UNAVAILABLE");

			// A new READ COMMITTED snapshot is required after any lock wait. Fetch
			// just the current evidence, never the full history or an approved payload.
			const { asset, assertAvailable } = await readVerifiedUpload(tx);

			// Only approved drafts contend for capacity. Take the claim lock first,
			// then count in a fresh snapshot so a concurrent winner is visible.
			await lockGuestBootstrapCapacity(input.claimTokenHash, tx);
			const [draft] = await tx.$queryRaw<
				Array<{ id: string; expiresAt: Date; checkedAt: Date | null }>
			>`
				WITH consumed AS (
					UPDATE media_upload_session SET "tokenHash"=${input.consumedTokenHash},
						"guestCompletionConsumedAt"=clock_timestamp()
					WHERE id=${input.sessionId} AND "tokenHash"=${input.completionTokenHash}
						AND "guestCompletionConsumedAt" IS NULL
					RETURNING "assetId"
				), draft AS (
					INSERT INTO generation_draft
						(id,"ownerType","ownerId","submittedByUserId","claimTokenHash","assetId","productKey","inputSnapshot","expiresAt","updatedAt")
					SELECT ${draftId},'USER',${asset.ownerId},${asset.ownerId},${input.claimTokenHash},"assetId",
						${normalized.productKey},${JSON.stringify(normalized.inputSnapshot)}::jsonb,${input.expiresAt},clock_timestamp()
					FROM consumed RETURNING id,"assetId","claimTokenHash","expiresAt"
				), bootstrap AS (
					INSERT INTO guest_session_bootstrap
						(id,"promotionPeriod","claimHash","idempotencyKey","claimedDraftId","sourceAssetId","expiresAt")
					SELECT ${bootstrapId},${input.promotionPeriod},"claimTokenHash",${"guest-bootstrap:" + input.sessionId},
						id,"assetId","expiresAt" FROM draft
					WHERE NOT EXISTS (
						SELECT FROM guest_session_bootstrap WHERE "ownerId" IS NULL AND "completedAt" IS NULL
							AND "expiresAt">statement_timestamp()
						OFFSET ${BigInt(cap - 1)} LIMIT 1
					)
					RETURNING clock_timestamp() AS "checkedAt"
				)
				SELECT id,"expiresAt",(SELECT "checkedAt" FROM bootstrap) AS "checkedAt" FROM draft`;
			if (!draft) throw new Error("GUEST_COMPLETION_REPLAYED");
			if (!draft.checkedAt) throw new Error("GUEST_OUTSTANDING_BOOTSTRAP_CAP_EXCEEDED");
			// A deadline crossed during either wait rolls all three writes back.
			assertAvailable(draft.checkedAt);
			return { id: draft.id, expiresAt: draft.expiresAt };
		},
		// Bound the approved-upload transaction separately from other Prisma work.
		// It has several locked reads/writes; the default five seconds can expire
		// just before commit. Keep the original connection wait and one retry.
		{ isolationLevel: "ReadCommitted", timeout: 8_000, maxWait: 2_000 },
	);
}

async function withGuestDraftCommitRetry<T>(
	client: SqlDatabase,
	operation: (tx: SqlExecutor) => Promise<T>,
	options: { isolationLevel: "ReadCommitted"; timeout: number; maxWait: number },
): Promise<T> {
	const complete = () => client.$transaction(operation, options);
	try {
		return await complete();
	} catch (error) {
		// This exact Prisma error means commit was refused after the transaction expired.
		// Start one fresh, identically guarded transaction; never replay unknown commit outcomes.
		if (
			!(error instanceof Error) ||
			!("code" in error) ||
			error.code !== "P2028" ||
			!error.message.startsWith(
				"Transaction API error: A commit cannot be executed on an expired transaction.",
			)
		)
			throw error;
		return complete();
	}
}

/** Presentation only: no failure path can create a draft or authorize an asset. */
function guestUploadVerificationError(
	asset: Parameters<typeof hasCurrentApprovedMediaAssetEvidence>[0],
	verification: Parameters<typeof hasCurrentApprovedMediaAssetEvidence>[1],
): string {
	if (["UPLOADING", "VERIFYING"].includes(asset.status)) return "GUEST_UPLOAD_NOT_READY";
	const evidence = asset.moderationResults[0];
	if (!evidence) return "GUEST_UPLOAD_SAFETY_UNAVAILABLE";
	// Terminal REJECT/REVIEW decisions are stored without approval lifetimes.
	// Historical timed decisions may be displayed only while both deadlines match.
	const matchingTerminalValidity =
		(asset.verificationValidUntil === null && evidence.validUntil === null) ||
		(asset.verificationValidUntil &&
			evidence.validUntil &&
			evidence.validUntil.getTime() === asset.verificationValidUntil.getTime() &&
			evidence.validUntil > verification.now);
	const matching =
		(asset.verificationEngine ?? "legacy") === "legacy" &&
		asset.kind === "INPUT" &&
		Boolean(asset.checksum) &&
		asset.verificationAttemptCount > 0 &&
		asset.verificationProvider === verification.provider &&
		asset.verificationRuleVersion === verification.ruleVersion &&
		asset.verificationPolicyVersion === verification.policyVersion &&
		evidence?.assetChecksum === asset.checksum &&
		evidence.verificationGeneration === asset.verificationGeneration &&
		evidence.attemptNumber === asset.verificationAttemptCount &&
		evidence.evidenceKind === asset.kind &&
		evidence.provider === asset.verificationProvider &&
		evidence.providerTaskId === asset.verificationProviderTaskId &&
		evidence.ruleVersion === verification.ruleVersion &&
		evidence.policyVersion === verification.policyVersion &&
		matchingTerminalValidity;
	if (asset.status === "QUARANTINED" && matching) {
		if (
			evidence.status === "REJECTED" &&
			[
				"SEEAPI_CONTENT_NOT_ALLOWED",
				"ADMIN_CONTENT_REJECTED",
				"SEXUAL_CONTENT",
				"GRAPHIC_CONTENT",
				"VIOLENT_CONTENT",
				"WEAPON_THREAT",
				"SELF_HARM_CONTENT",
			].includes(evidence.reasonCode)
		)
			return "GUEST_UPLOAD_CONTENT_REJECTED";
		if (evidence.status === "REVIEW") return "GUEST_UPLOAD_REVIEW_REQUIRED";
	}
	return "GUEST_UPLOAD_SAFETY_UNAVAILABLE";
}

export interface GuestClaimDatabaseTiming {
	claimLockMs?: number;
	assetLocksMs?: number;
	assetTransferMs?: number;
}

export async function claimGuestGenerationDraftTransaction(
	input: {
		claimTokenHash: string;
		userId: string;
		allowedProductKeys: readonly EzPicProductKey[];
		now?: Date;
		expectedAssetId: string;
		selection: { productKey: string; input: Prisma.InputJsonObject };
	},
	client: Pick<SqlExecutor, "$queryRaw">,
	recordDatabaseTiming?: (timing: GuestClaimDatabaseTiming) => void,
): Promise<ClaimedGenerationDraft> {
	if (!input.allowedProductKeys.length) throw new Error("DRAFT_UNAVAILABLE");
	const expected = normalizeImageDraft(input.selection.productKey, input.selection.input);
	if (
		!expected ||
		!input.expectedAssetId ||
		!input.allowedProductKeys.includes(expected.productKey)
	)
		throw new Error("DRAFT_UNAVAILABLE");
	// The completion supplied this exact normalized snapshot. Neither the prompt
	// nor a second copy of the input needs to travel back from PostgreSQL.
	type Reply = GuestClaimDatabaseTiming &
		({ state: "claimed"; draftId: string } | { state: "quota" | "unavailable" });
	const [row] = await client.$queryRaw<Array<{ reply: Reply }>>`
		SELECT claim_reviewed_guest_draft_v1(
			${input.claimTokenHash},${input.userId},${JSON.stringify(input.allowedProductKeys)}::jsonb,
			${input.expectedAssetId}::text,${expected.productKey}::text,${JSON.stringify(expected.inputSnapshot)}::jsonb,
			${maximumMediaStorageBytes()}::bigint,${isImageAutomaticDeletionEnabled()},
			${TEMPORARY_REFERENCE_RESERVATION_PREFIX},${input.now ?? null}::timestamptz
		) AS reply`;
	const reply = row?.reply;
	if (reply?.state === "quota") throw new Error("STORAGE_QUOTA_EXCEEDED");
	if (reply?.state === "unavailable") throw new Error("DRAFT_UNAVAILABLE");
	if (reply?.state !== "claimed" || !reply.draftId) throw new Error("DRAFT_SERVICE_UNAVAILABLE");
	const { claimLockMs, assetLocksMs, assetTransferMs } = reply;
	recordDatabaseTiming?.({ claimLockMs, assetLocksMs, assetTransferMs });
	return toClaimedNormalizedGenerationDraft(
		{ id: reply.draftId, assetId: input.expectedAssetId },
		expected,
	);
}

export async function claimGenerationDraftTransaction(
	input: {
		claimTokenHash: string;
		userId: string;
		allowedProductKeys: readonly EzPicProductKey[];
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<ClaimedGenerationDraft> {
	const { allowedProductKeys, claimTokenHash, userId } = input;
	if (!allowedProductKeys.length) throw new Error("DRAFT_SERVICE_UNAVAILABLE");
	return client.$transaction(async (tx) => {
		const now = input.now ?? new Date();
		// The unique claim token serializes competing owners. A waiter sees the
		// submitted row only for the original account, without a second lookup.
		type Claim = Parameters<typeof toClaimedGenerationDraft>[0] & {
			status: "ACTIVE" | "SUBMITTED";
			ownerId: string;
		};
		const [draft] = await tx.$queryRaw<Array<{ disabledKeys: string[] } & (Claim | { id: null })>>`
			SELECT ${disabledCatalogKeysSql(IMAGE_CATALOG_SWITCH_KEYS)} AS "disabledKeys", d.*
			FROM (SELECT 1) policy LEFT JOIN LATERAL (
				SELECT id, "assetId", "ownerId", "productKey", "inputSnapshot", status::text
				FROM generation_draft
				WHERE "claimTokenHash"=${claimTokenHash} AND "expiresAt">${now}
					AND "productKey"=ANY(${allowedProductKeys}::text[])
					AND (status='ACTIVE' OR (status='SUBMITTED' AND "ownerType"='USER'
						AND "ownerId"=${userId} AND "submittedByUserId"=${userId}))
				FOR UPDATE
			) d ON true`;
		if (!draft) throw new Error("DRAFT_SERVICE_UNAVAILABLE");
		const available = applyImageProductSwitches(allowedProductKeys, draft.disabledKeys);
		if (!available.length) throw new Error("DRAFT_SERVICE_UNAVAILABLE");
		if (
			!draft.id ||
			!draft.productKey ||
			!isEzPicProductKey(draft.productKey) ||
			!available.includes(draft.productKey)
		)
			throw new Error("DRAFT_UNAVAILABLE");
		if (draft.status === "SUBMITTED") return claimedDraftWithPreparation(draft, input.userId, tx);
		if (draft.status !== "ACTIVE") throw new Error("DRAFT_UNAVAILABLE");
		const normalized = normalizeImageDraft(draft.productKey, draft.inputSnapshot);
		if (!normalized) throw new Error("DRAFT_UNAVAILABLE");
		const changed = await tx.generationDraft.updateMany({
			where: {
				id: draft.id,
				productKey: normalized.productKey,
				status: "ACTIVE",
				expiresAt: { gt: now },
			},
			data: {
				ownerType: "USER",
				ownerId: input.userId,
				submittedByUserId: input.userId,
				status: "SUBMITTED",
				productKey: normalized.productKey,
				inputSnapshot: normalized.inputSnapshot,
			},
		});
		if (changed.count !== 1) throw new Error("DRAFT_UNAVAILABLE");
		return transferGenerationDraftAssetOwnership(draft, normalized, input.userId, tx);
	});
}

export async function transferGuestGenerationDraftToRegisteredUserInTransaction(
	input: {
		draftId: string;
		anonymousOwnerId: string;
		registeredUserId: string;
		now: Date;
	},
	tx: Prisma.TransactionClient,
): Promise<ClaimedGenerationDraft> {
	const registeredUser = await tx.user.findUnique({
		where: { id: input.registeredUserId },
		select: { isAnonymous: true },
	});
	if (!registeredUser || registeredUser.isAnonymous) throw new Error("DRAFT_UNAVAILABLE");
	const draft = await tx.generationDraft.findFirst({
		where: {
			id: input.draftId,
			ownerType: "USER",
			ownerId: input.anonymousOwnerId,
			submittedByUserId: input.anonymousOwnerId,
			status: "SUBMITTED",
			expiresAt: { gt: input.now },
		},
	});
	if (!draft) throw new Error("DRAFT_UNAVAILABLE");
	const normalized = normalizeImageDraft(draft.productKey, draft.inputSnapshot);
	if (!normalized) throw new Error("DRAFT_UNAVAILABLE");
	const transferred = await tx.generationDraft.updateMany({
		where: {
			id: draft.id,
			ownerType: "USER",
			ownerId: input.anonymousOwnerId,
			submittedByUserId: input.anonymousOwnerId,
			status: "SUBMITTED",
			expiresAt: { gt: input.now },
		},
		data: {
			ownerId: input.registeredUserId,
			submittedByUserId: input.registeredUserId,
			productKey: normalized.productKey,
			inputSnapshot: normalized.inputSnapshot,
		},
	});
	if (transferred.count !== 1) throw new Error("DRAFT_UNAVAILABLE");
	return transferGenerationDraftAssetOwnership(draft, normalized, input.registeredUserId, tx);
}

async function transferGenerationDraftAssetOwnership(
	draft: { id: string; assetId: string | null; ownerId: string },
	normalized: NonNullable<ReturnType<typeof normalizeImageDraft>>,
	nextOwnerId: string,
	tx: Prisma.TransactionClient,
): Promise<ClaimedGenerationDraft> {
	const result = toClaimedNormalizedGenerationDraft(draft, normalized);
	if (!draft.assetId) return result;
	const asset = await prepareDraftAssetTransfer(
		{
			assetId: draft.assetId,
			previousOwnerId: draft.ownerId,
			nextOwnerId,
			draftId: draft.id,
		},
		tx,
	);
	if ("promotionId" in asset) return attachPreparation(result, asset);
	// Read session and quota identity in a fresh snapshot after all locks.
	const [reservation] = await tx.$queryRaw<
		Array<{
			referenceKey: string;
			id: string | null;
			ownerType: string | null;
			ownerId: string | null;
			status: string | null;
			bytes: bigint | null;
		}>
	>`
		SELECT ref.key AS "referenceKey", r.id, r."ownerType"::text, r."ownerId", r.status::text, r.bytes
		FROM (SELECT COALESCE(
			(SELECT 'media-upload:' || id FROM media_upload_session WHERE "assetId" = ${asset.id}
			 ORDER BY "createdAt" LIMIT 1), ${`media-draft:${asset.id}`}::text) AS key) ref
		LEFT JOIN storage_usage_reservation r ON r."referenceKey" = ref.key`;
	if (!reservation) throw new Error("DRAFT_UNAVAILABLE");
	if (
		reservation.id !== null &&
		(reservation.ownerType !== "USER" ||
			reservation.ownerId !== draft.ownerId ||
			(reservation.status !== "ACTIVE" && reservation.status !== "COMMITTED") ||
			reservation.bytes === null ||
			reservation.bytes < asset.byteSize)
	)
		throw new Error("DRAFT_UNAVAILABLE");
	const reserved = await tx.storageUsageReservation.aggregate({
		where: {
			ownerType: "USER",
			ownerId: nextOwnerId,
			status: { in: ["ACTIVE", "COMMITTED"] },
			...unexpiredStorageReservations(),
		},
		_sum: { bytes: true },
	});
	const additionalBytes =
		reservation.ownerId === nextOwnerId ? 0n : (reservation.bytes ?? asset.byteSize);
	const projectedBytes = (reserved._sum.bytes ?? 0n) + additionalBytes;
	const freeLimit = maximumMediaStorageBytes();
	// A subscription can only lift this limit. Resolve it only if it can change admission.
	const maximumBytes =
		projectedBytes <= freeLimit
			? freeLimit
			: await effectiveMediaStorageLimit(
					{ ownerType: "USER", ownerId: nextOwnerId },
					freeLimit,
					tx,
				);
	if (maximumBytes !== null && projectedBytes > maximumBytes) {
		throw new Error("STORAGE_QUOTA_EXCEEDED");
	}
	if (reservation.id !== null) {
		await tx.storageUsageReservation.update({
			where: { id: reservation.id },
			data: { ownerId: nextOwnerId },
		});
	} else {
		await tx.storageUsageReservation.create({
			data: {
				ownerType: "USER",
				ownerId: nextOwnerId,
				bytes: asset.byteSize,
				referenceKey: reservation.referenceKey,
				// Draft bytes already exist; only confirmed physical cleanup releases them.
				status: "COMMITTED",
				expiresAt: new Date(),
			},
		});
	}
	if (asset.status === "VERIFYING") {
		const transferredVerifying = await tx.mediaAsset.updateMany({
			where: {
				id: asset.id,
				ownerId: draft.ownerId,
				status: "VERIFYING",
				deletedAt: null,
			},
			data: { ownerType: "USER", ownerId: nextOwnerId },
		});
		if (transferredVerifying.count !== 1) throw new Error("DRAFT_UNAVAILABLE");
		await tx.outboxEvent.create({
			data: {
				eventType: "MEDIA_ASSET_VERIFY",
				aggregateType: "MEDIA_ASSET",
				aggregateId: asset.id,
				dedupeKey: `media-asset-verify:${asset.id}:g${Math.max(1, asset.verificationGeneration)}:poll`,
				payload: { assetId: asset.id },
			},
		});
		return result;
	}
	const startedReadyTransfer = await tx.mediaAsset.updateMany({
		where: { id: asset.id, ownerId: draft.ownerId, status: "READY" },
		data: { status: "VERIFYING" },
	});
	if (startedReadyTransfer.count !== 1) throw new Error("DRAFT_UNAVAILABLE");
	const transferredReady = await tx.mediaAsset.updateMany({
		where: { id: asset.id, ownerId: draft.ownerId, status: "VERIFYING" },
		data: { ownerType: "USER", ownerId: nextOwnerId, status: "READY" },
	});
	if (transferredReady.count !== 1) throw new Error("DRAFT_UNAVAILABLE");
	return result;
}

function toClaimedGenerationDraft(draft: {
	id: string;
	productKey: string | null;
	inputSnapshot: Prisma.JsonValue;
	assetId: string | null;
}): { id: string; productKey: string | null; input: Record<string, unknown> } {
	const normalized = normalizeImageDraft(draft.productKey, draft.inputSnapshot);
	if (!normalized) throw new Error("DRAFT_UNAVAILABLE");
	return toClaimedNormalizedGenerationDraft(draft, normalized);
}

function toClaimedNormalizedGenerationDraft(
	draft: { id: string; assetId: string | null },
	normalized: { productKey: EzPicProductKey; inputSnapshot: Prisma.InputJsonObject },
): { id: string; productKey: string | null; input: Record<string, unknown> } {
	return {
		id: draft.id,
		productKey: normalized.productKey,
		input: {
			...(normalized.inputSnapshot as Record<string, unknown>),
			...(draft.assetId ? { sourceAssetId: draft.assetId } : {}),
		},
	};
}

const CURRENT_DRAFT_INPUT_KEYS = new Set([
	"kind",
	"prompt",
	"skuKey",
	"aspectRatio",
	"outputFormat",
	"background",
	"frameCount",
	"frameDurationMs",
]);

export function normalizeImageDraft(
	productKey: string | null,
	value: unknown,
): { productKey: EzPicProductKey; inputSnapshot: Prisma.InputJsonObject } | null {
	if (!productKey || !isEzPicProductKey(productKey)) return null;
	if (!isJsonRecord(value) || value.kind !== "image-to-image") return null;
	if (Object.keys(value).some((key) => !CURRENT_DRAFT_INPUT_KEYS.has(key))) return null;
	if (typeof value.prompt !== "string") return null;
	const prompt = value.prompt.trim();
	if (prompt.length === 0 || prompt.length > 10_000) return null;
	const selection = parseImageSelection(productKey, value);
	if (!selection) return null;
	return {
		productKey,
		inputSnapshot: {
			kind: "image-to-image",
			prompt,
			skuKey: selection.skuKey,
			aspectRatio: selection.aspectRatio,
			...(selection.outputFormat === undefined ? {} : { outputFormat: selection.outputFormat }),
			...(selection.background === undefined ? {} : { background: selection.background }),
			...(selection.frameCount === undefined ? {} : { frameCount: selection.frameCount }),
			...(selection.frameDurationMs === undefined
				? {}
				: { frameDurationMs: selection.frameDurationMs }),
		},
	};
}

function isJsonRecord(value: unknown): value is Prisma.JsonObject {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export async function getClaimedGenerationDraft(
	input: { draftId: string; userId: string },
	client: SnapshotReader,
): Promise<ClaimedGenerationDraft | null> {
	const [draft] = await client.$queryRaw<Parameters<typeof toClaimedGenerationDraft>[0][]>`
		SELECT id,"productKey","inputSnapshot","assetId" FROM generation_draft
		WHERE id=${input.draftId} AND "ownerType"='USER' AND "ownerId"=${input.userId} AND status='SUBMITTED'`;
	if (!draft) return null;
	return claimedDraftWithPreparation(draft, input.userId, client);
}

export interface ClaimedGenerationDraft {
	id: string;
	productKey: string | null;
	input: Record<string, unknown>;
	preparation?: AccountInputCopyStatus;
}
async function claimedDraftWithPreparation(
	draft: Parameters<typeof toClaimedGenerationDraft>[0],
	ownerId: string,
	client: SnapshotReader,
): Promise<ClaimedGenerationDraft> {
	const result = toClaimedGenerationDraft(draft);
	if (!draft.assetId) return result;
	return attachPreparation(
		result,
		await getAccountInputCopyStatus({ ownerId, draftId: draft.id }, client),
	);
}

function attachPreparation(
	result: ClaimedGenerationDraft,
	preparation: AccountInputCopyStatus | null,
): ClaimedGenerationDraft {
	if (!preparation || preparation.status === "READY") return result;
	const { sourceAssetId: _sourceAssetId, ...input } = result.input;
	return { ...result, input, preparation };
}

export interface DraftExpiryResult {
	expiredDrafts: number;
	cleanupDue: boolean;
}

export async function expireGenerationDrafts(
	now: Date,
	client: SqlExecutor,
	candidateDraftIds?: string[],
): Promise<DraftExpiryResult> {
	if (candidateDraftIds?.length === 0) return { expiredDrafts: 0, cleanupDue: false };
	// UPDATE rechecks status and expiry after a competing claim. Only its
	// winners may lock an input and enqueue a cleanup for that exact owner/key.
	const [result] = await client.$queryRaw<DraftExpiryResult[]>`
		WITH expired AS (
			UPDATE generation_draft SET status='EXPIRED',"updatedAt"=clock_timestamp()
			WHERE ${dueDraft(now)}
				AND (${candidateDraftIds === undefined} OR id=ANY(${candidateDraftIds ?? []}::text[]))
			RETURNING id,"assetId","ownerId","ownerType"
		), inputs AS MATERIALIZED (
			SELECT d.id AS draft, a.id, a."objectKey",
				${!isImageAutomaticDeletionEnabled()} AND a."verificationEngine"='legacy'
					AND a."mimeType" LIKE 'image/%' AS paused,
				CASE WHEN a."retentionClass"='GUEST_TRIAL' THEN a."deleteAfter" END AS deadline
			FROM expired d
			JOIN media_asset a ON a.id=d."assetId" AND a."ownerType"=d."ownerType" AND a."ownerId"=d."ownerId"
			WHERE a.kind='INPUT' AND a."deletedAt" IS NULL
				AND NOT EXISTS (SELECT 1 FROM generation_job_asset WHERE "assetId"=a.id)
			ORDER BY a.id FOR UPDATE OF a
		), tombstones AS (
			UPDATE media_asset SET status='DELETED',"deletedAt"=${now},"updatedAt"=clock_timestamp()
			WHERE id IN (SELECT id FROM inputs WHERE NOT paused)
		), cleanup AS (
			-- The draft can expire hours before its guest image. Reuse only a
			-- live deadline for the identical object. A missing or invalid event
			-- still needs a durable intent, due when the consumer can handle it.
			INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload,"availableAt")
			SELECT gen_random_uuid()::text,'MEDIA_OBJECT_DELETE','MEDIA_ASSET',id,
				'media-draft-expire-cleanup:' || draft,jsonb_build_object('assetId',id,'objectKey',"objectKey"),
				-- TIMESTAMPTZ(3) would otherwise round some immediate intents into
				-- the future before the same statement checks cleanupDue.
				greatest(date_trunc('milliseconds',clock_timestamp()), CASE WHEN paused THEN deadline END)
			FROM inputs i
			WHERE NOT (i.paused AND i.deadline IS NOT NULL AND EXISTS (
				SELECT FROM outbox_event e
				WHERE e."dedupeKey"='guest-media-deadline-cleanup:' || i.id
					AND e."eventType"='MEDIA_OBJECT_DELETE' AND e."aggregateType"='MEDIA_ASSET'
					AND e."aggregateId"=i.id AND e.payload->>'assetId'=i.id AND e.payload->>'objectKey'=i."objectKey"
					AND e.status IN ('PENDING','LEASED')
					AND (e."availableAt"=i.deadline OR e."lastError"='MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED')
			))
			RETURNING "availableAt"
		)
		SELECT (SELECT count(*)::int FROM expired) AS "expiredDrafts",
			EXISTS (SELECT FROM cleanup WHERE "availableAt" <= clock_timestamp()) AS "cleanupDue"`;
	return result!;
}
