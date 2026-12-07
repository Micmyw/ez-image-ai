import {
	getImageProductSelectionContract,
	getImageSkuSelectionContract,
	isImageAutomaticDeletionPaused,
	isEzPicProductKey,
	LEGACY_EZPIC_PRODUCT_KEYS,
	parseImageSelection,
	type EzPicProductKey,
	type ImageAspectRatio,
	type ImageBackground,
	type ImageOutputFormat,
	type ImageSkuKey,
} from "@repo/config";
import { maximumMediaStorageBytes } from "@repo/config/server";

import type { Prisma } from "../../generated/client";
import {
	createAccountInputCopyInTransaction,
	getAccountInputCopyStatus,
	type AccountInputCopyStatus,
} from "./account-input-copy";
import { accountInputRetentionPatch } from "./account-input-promotion";
import { lockMediaAssetGenerationBindings } from "./asset-binding-locks";
import {
	hasCurrentApprovedMediaAssetEvidence,
	type MediaAssetVerificationBoundary,
} from "./assets";
import {
	bindGuestBootstrapToExistingOwner,
	createGuestSessionBootstrapWithClaimFence,
} from "./guest-bootstrap";
import { effectiveMediaStorageLimit } from "./storage-quota";
import { lockOwnerStorageUsage } from "./storage-usage-locks";
import { unexpiredStorageReservations } from "./temporary-references";
import type { MediaTransactionClient } from "./types";

type LegacyEzPicProductKey = (typeof LEGACY_EZPIC_PRODUCT_KEYS)[number];
type StoredEzPicProductKey = EzPicProductKey | LegacyEzPicProductKey;

const LEGACY_IMAGE_DRAFT_TARGETS = {
	"image-fast": "image-nano-banana-2-lite",
	"image-quality": "image-gpt-image-2",
} as const satisfies Record<LegacyEzPicProductKey, EzPicProductKey>;

interface CreateGenerationDraftInput {
	claimTokenHash: string;
	productKey: string;
	input: Prisma.InputJsonValue;
	expiresAt: Date;
	asset?: {
		id: string;
		objectKey: string;
		mimeType: string;
		byteSize: bigint;
		checksum: string;
		finalizedAt: Date;
	};
	abuseLimits?: {
		subjectHash: string;
		/** Retired network aggregation settings accepted from older callers, never enforced. */
		maximumActiveDrafts?: number;
		maximumActiveBytes?: bigint;
		maximumGlobalDraftsPerMinute: number;
	};
}

export async function createGenerationDraftTransaction(
	input: CreateGenerationDraftInput,
	client: MediaTransactionClient,
): Promise<{ id: string; expiresAt: Date }> {
	const normalized = normalizeNewGenerationDraft(input.productKey, input.input);
	if (!normalized) throw new Error("DRAFT_UNAVAILABLE");
	return client.$transaction(async (tx) => {
		if (input.abuseLimits) {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('marketing-draft-global'))`;
			const now = new Date();
			const windowStart = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
			const [globalRate] = await tx.$queryRaw<Array<{ allowed: boolean }>>`
				INSERT INTO "rate_limit_bucket" ("id", "action", "subjectHash", "windowStart", "windowEnd", "count", "updatedAt")
				VALUES (gen_random_uuid()::text, 'marketing-draft-global', 'global', ${windowStart}, ${new Date(windowStart.getTime() + 60_000)}, 1, now())
				ON CONFLICT ("action", "subjectHash", "windowStart") DO UPDATE
				SET "count" = "rate_limit_bucket"."count" + 1, "updatedAt" = now()
				RETURNING ("count" <= ${input.abuseLimits.maximumGlobalDraftsPerMinute}) AS "allowed"`;
			if (!globalRate?.allowed) throw new Error("GLOBAL_DRAFT_LIMITED");
		}
		const draftId = crypto.randomUUID();
		const ownerId = input.abuseLimits
			? `anonymous:${input.abuseLimits.subjectHash}`
			: `draft:${draftId}`;
		if (input.asset) {
			await tx.mediaAsset.create({
				data: {
					...input.asset,
					ownerType: "USER",
					ownerId,
					kind: "INPUT",
					status: "VERIFYING",
				},
			});
		}
		const draft = await tx.generationDraft.create({
			data: {
				id: draftId,
				ownerType: "USER",
				ownerId,
				submittedByUserId: ownerId,
				claimTokenHash: input.claimTokenHash,
				assetId: input.asset?.id,
				productKey: normalized.productKey,
				inputSnapshot: normalized.inputSnapshot,
				expiresAt: input.expiresAt,
			},
		});
		return { id: draft.id, expiresAt: draft.expiresAt };
	});
}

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
	return normalizeNewGenerationDraft(input.productKey, {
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

/** Read an untouched claim after a lost response. The normal issuance path never reads it back. */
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
		verification: MediaAssetVerificationBoundary;
	},
	client: MediaTransactionClient,
): Promise<boolean> {
	const draft = normalizeGuestUploadDraft(input);
	if (!draft) return false;
	return client.$transaction(
		async (tx) => {
			const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
			if (!clock) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
			const unexpired = { gt: clock.now };
			const asset = await tx.mediaAsset.findFirst({
				where: {
					id: input.assetId,
					ownerType: "USER",
					ownerId: input.ownerId,
					kind: "INPUT",
					retentionClass: "GUEST_TRIAL",
					checksum: input.expectedSha256,
					deletedAt: null,
					OR: [{ deleteAfter: null }, { deleteAfter: unexpired }],
					uploadSessions: {
						some: {
							id: input.sessionId,
							status: "COMPLETED",
							guestCompletionConsumedAt: { not: null },
							guestExpectedSha256: input.expectedSha256,
							guestOriginHash: input.originHash,
							guestCapabilityVersion: input.capabilityVersion,
							expiresAt: unexpired,
						},
					},
					guestBootstrapSources: {
						some: {
							claimHash: input.claimTokenHash,
							idempotencyKey: `guest-bootstrap:${input.sessionId}`,
							promotionPeriod: input.promotionPeriod,
							expiresAt: unexpired,
							ownerId: null,
							completedAt: null,
							principalLeaseToken: null,
							principalLeaseExpiresAt: null,
							claimedDraft: {
								status: "ACTIVE",
								assetId: input.assetId,
								claimTokenHash: input.claimTokenHash,
								ownerType: "USER",
								ownerId: input.ownerId,
								submittedByUserId: input.ownerId,
								expiresAt: unexpired,
								productKey: draft.productKey,
								inputSnapshot: { equals: draft.inputSnapshot },
							},
						},
					},
				},
				include: {
					moderationResults: {
						orderBy: [
							{ verificationGeneration: "desc" },
							{ attemptNumber: "desc" },
							{ createdAt: "desc" },
							{ id: "desc" },
						],
						take: 1,
					},
				},
			});
			return (
				!!asset &&
				hasCurrentApprovedMediaAssetEvidence(asset, { ...input.verification, now: clock.now })
			);
		},
		{ isolationLevel: "RepeatableRead" },
	);
}

export async function finalizeGuestDraftFromReadyUploadTransaction(
	input: GuestUploadDraftSettings & {
		sessionId: string;
		completionTokenHash: string;
		consumedTokenHash: string;
		claimTokenHash: string;
		capabilityVersion: string;
		promotionPeriod: string;
		maximumOutstandingBootstraps: number;
		expiresAt: Date;
		verification: MediaAssetVerificationBoundary;
	},
	client: MediaTransactionClient,
): Promise<{ id: string; expiresAt: Date }> {
	const normalized = normalizeGuestUploadDraft(input);
	if (!normalized) {
		throw new Error("GUEST_PRODUCT_UNAVAILABLE");
	}
	return withGuestDraftCommitRetry(
		client,
		async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.completionTokenHash}, 0))`;
			// This first read locates locks only; it cannot authorize a claim.
			const identity = await tx.mediaUploadSession.findFirst({
				where: {
					id: input.sessionId,
					tokenHash: input.completionTokenHash,
					guestCompletionConsumedAt: null,
					guestCapabilityVersion: input.capabilityVersion,
					status: "COMPLETED",
				},
				select: { assetId: true },
			});
			if (!identity) throw new Error("GUEST_UPLOAD_UNAVAILABLE");
			// Share cleanup's binding -> verification -> asset row order. No quota mutation
			// occurs here, so an owner-storage lock is unnecessary.
			await lockMediaAssetGenerationBindings([identity.assetId], tx);
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${identity.assetId}`}, 0))`;
			await tx.$executeRaw`SELECT "id" FROM "media_asset" WHERE "id" = ${identity.assetId} FOR UPDATE`;
			await tx.$executeRaw`SELECT "id" FROM "media_upload_session" WHERE "id" = ${input.sessionId} FOR UPDATE`;
			const session = await tx.mediaUploadSession.findFirst({
				where: {
					id: input.sessionId,
					assetId: identity.assetId,
					tokenHash: input.completionTokenHash,
					guestCompletionConsumedAt: null,
					guestCapabilityVersion: input.capabilityVersion,
					status: "COMPLETED",
				},
				include: {
					asset: {
						include: {
							moderationResults: {
								orderBy: [
									{ verificationGeneration: "desc" },
									{ attemptNumber: "desc" },
									{ createdAt: "desc" },
									{ id: "desc" },
								],
								take: 1,
							},
							jobBindings: { where: { role: "OUTPUT" }, take: 1, select: { jobId: true } },
						},
					},
				},
			});
			if (!session) throw new Error("GUEST_UPLOAD_UNAVAILABLE");
			const readDatabaseTime = async () => {
				const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
				if (!clock) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
				return clock.now;
			};
			const assertAvailable = (now: Date) => {
				if (
					session.expiresAt <= now ||
					input.expiresAt <= now ||
					session.asset.status === "DELETED" ||
					session.asset.deletedAt ||
					(session.asset.deleteAfter && session.asset.deleteAfter <= now)
				)
					throw new Error("GUEST_UPLOAD_UNAVAILABLE");
				const verification = { ...input.verification, now };
				if (!hasCurrentApprovedMediaAssetEvidence(session.asset, verification)) {
					throw new Error(guestUploadVerificationError(session.asset, verification));
				}
			};
			const now = await readDatabaseTime();
			assertAvailable(now);
			const consumed = await tx.mediaUploadSession.updateMany({
				where: {
					id: session.id,
					tokenHash: input.completionTokenHash,
					guestCompletionConsumedAt: null,
				},
				data: {
					tokenHash: input.consumedTokenHash,
					guestCompletionConsumedAt: now,
				},
			});
			if (consumed.count !== 1) throw new Error("GUEST_COMPLETION_REPLAYED");
			const draft = await tx.generationDraft.create({
				data: {
					ownerType: "USER",
					ownerId: session.asset.ownerId,
					submittedByUserId: session.asset.ownerId,
					claimTokenHash: input.claimTokenHash,
					assetId: session.assetId,
					productKey: normalized.productKey,
					inputSnapshot: normalized.inputSnapshot,
					expiresAt: input.expiresAt,
				},
			});
			await createGuestSessionBootstrapWithClaimFence(
				{
					promotionPeriod: input.promotionPeriod,
					claimHash: input.claimTokenHash,
					idempotencyKey: `guest-bootstrap:${input.sessionId}`,
					claimedDraftId: draft.id,
					sourceAssetId: session.assetId,
					expiresAt: input.expiresAt,
					maximumOutstandingBootstraps: input.maximumOutstandingBootstraps,
					now,
				},
				tx,
			);
			// The bootstrap capacity fence can also wait. Expiry rolls back the token,
			// draft and bootstrap together instead of returning an already stale claim.
			assertAvailable(await readDatabaseTime());
			return { id: draft.id, expiresAt: draft.expiresAt };
		},
		// Bound the approved-upload transaction separately from other Prisma work.
		// It has several locked reads/writes; the default five seconds can expire
		// just before commit. Keep the original connection wait and one retry.
		{ isolationLevel: "ReadCommitted", timeout: 8_000 },
	);
}

async function withGuestDraftCommitRetry<T>(
	client: MediaTransactionClient,
	operation: (tx: Prisma.TransactionClient) => Promise<T>,
	options: { isolationLevel: "ReadCommitted"; timeout: number },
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

export async function claimGenerationDraftTransaction(
	input: {
		claimTokenHash: string;
		userId: string;
		allowedProductKeys: readonly EzPicProductKey[];
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<ClaimedGenerationDraft> {
	return claimGenerationDraftWithPolicy(input, client, false);
}

export type GuestDraftClaimPhase =
	| "acquire"
	| "bootstrap_lock"
	| "bootstrap_owner"
	| "draft_read"
	| "draft_write"
	| "asset_transfer"
	| "preparation"
	| "commit";

type MarkGuestDraftClaimPhase = (phase: GuestDraftClaimPhase) => void;

export async function claimGuestGenerationDraftTransaction(
	input: {
		claimTokenHash: string;
		userId: string;
		allowedProductKeys: readonly EzPicProductKey[];
		now?: Date;
	},
	client: MediaTransactionClient,
	markPhase?: MarkGuestDraftClaimPhase,
): Promise<ClaimedGenerationDraft> {
	return claimGenerationDraftWithPolicy(input, client, true, markPhase);
}

async function claimGenerationDraftWithPolicy(
	input: {
		claimTokenHash: string;
		userId: string;
		allowedProductKeys: readonly EzPicProductKey[];
		now?: Date;
	},
	client: MediaTransactionClient,
	requireGuestBootstrap: boolean,
	markPhase?: MarkGuestDraftClaimPhase,
): Promise<ClaimedGenerationDraft> {
	const allowedProductKeys = [...new Set(input.allowedProductKeys)];
	if (allowedProductKeys.length === 0) throw new Error("DRAFT_UNAVAILABLE");
	const storedProductKeys = expandStoredDraftProductKeys(allowedProductKeys);
	markPhase?.("acquire");
	return client.$transaction(async (tx) => {
		const now = input.now ?? new Date();
		if (requireGuestBootstrap) {
			markPhase?.("bootstrap_lock");
			await bindGuestBootstrapToExistingOwner(
				{ claimHash: input.claimTokenHash, ownerId: input.userId, now },
				tx,
				markPhase && (() => markPhase("bootstrap_owner")),
			);
		}
		const prepare = async (draft: Parameters<typeof claimedDraftWithPreparation>[0]) => {
			markPhase?.("preparation");
			const result = await claimedDraftWithPreparation(draft, input.userId, tx);
			markPhase?.("commit");
			return result;
		};
		markPhase?.("draft_read");
		const draft = await tx.generationDraft.findFirst({
			where: {
				claimTokenHash: input.claimTokenHash,
				productKey: { in: storedProductKeys },
				expiresAt: { gt: now },
				...(requireGuestBootstrap
					? {
							guestBootstrap: {
								is: { ownerId: input.userId, completedAt: { not: null } },
							},
						}
					: {}),
				OR: [
					{ status: "ACTIVE" },
					{
						status: "SUBMITTED",
						ownerType: "USER",
						ownerId: input.userId,
						submittedByUserId: input.userId,
					},
				],
			},
		});
		if (!draft) throw new Error("DRAFT_UNAVAILABLE");
		if (draft.status === "SUBMITTED") return prepare(draft);
		if (draft.status !== "ACTIVE") throw new Error("DRAFT_UNAVAILABLE");
		const normalized = normalizeStoredGenerationDraft(draft);
		if (!normalized) throw new Error("DRAFT_UNAVAILABLE");
		markPhase?.("draft_write");
		const changed = await tx.generationDraft.updateMany({
			where: {
				id: draft.id,
				productKey: { in: storedProductKeys },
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
		if (changed.count !== 1) {
			markPhase?.("draft_read");
			const claimed = await tx.generationDraft.findFirst({
				where: {
					id: draft.id,
					claimTokenHash: input.claimTokenHash,
					productKey: normalized.productKey,
					status: "SUBMITTED",
					ownerType: "USER",
					ownerId: input.userId,
					submittedByUserId: input.userId,
					expiresAt: { gt: now },
				},
			});
			if (!claimed) throw new Error("DRAFT_UNAVAILABLE");
			return prepare(claimed);
		}
		markPhase?.("asset_transfer");
		await transferGenerationDraftAssetOwnership(
			{
				assetId: draft.assetId,
				previousOwnerId: draft.ownerId,
				nextOwnerId: input.userId,
				...(!requireGuestBootstrap ? { accountPromotionDraftId: draft.id } : {}),
			},
			tx,
		);
		return prepare(draft);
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
	const normalized = normalizeStoredGenerationDraft(draft);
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
	await transferGenerationDraftAssetOwnership(
		{
			assetId: draft.assetId,
			previousOwnerId: input.anonymousOwnerId,
			nextOwnerId: input.registeredUserId,
			accountPromotionDraftId: draft.id,
		},
		tx,
	);
	return claimedDraftWithPreparation(draft, input.registeredUserId, tx);
}

async function transferGenerationDraftAssetOwnership(
	input: {
		assetId: string | null;
		previousOwnerId: string;
		nextOwnerId: string;
		accountPromotionDraftId?: string;
	},
	tx: Prisma.TransactionClient,
): Promise<void> {
	if (!input.assetId) return;
	// Use the same owner locks as upload and generation admission. Keep lock order
	// stable when guest linking moves an existing reservation between owners.
	for (const ownerId of [...new Set([input.previousOwnerId, input.nextOwnerId])].sort()) {
		await lockOwnerStorageUsage({ ownerType: "USER", ownerId }, tx);
	}
	await lockMediaAssetGenerationBindings([input.assetId], tx);
	await tx.$executeRaw`SELECT "id" FROM "media_asset" WHERE "id" = ${input.assetId} FOR UPDATE`;
	const asset = await tx.mediaAsset.findFirst({
		where: {
			id: input.assetId,
			ownerType: "USER",
			ownerId: input.previousOwnerId,
			kind: "INPUT",
			status: { in: ["VERIFYING", "READY"] },
			deletedAt: null,
		},
		include: { uploadSessions: { select: { id: true }, orderBy: { createdAt: "asc" }, take: 1 } },
	});
	if (
		!asset ||
		asset.byteSize <= 0n ||
		asset.deletedAt ||
		!["VERIFYING", "READY"].includes(asset.status)
	)
		throw new Error("DRAFT_UNAVAILABLE");
	if (
		input.accountPromotionDraftId &&
		(await createAccountInputCopyInTransaction(
			{
				draftId: input.accountPromotionDraftId,
				previousOwnerId: input.previousOwnerId,
				nextOwnerId: input.nextOwnerId,
				assetId: asset.id,
			},
			tx,
		))
	)
		return;
	const retentionPatch = input.accountPromotionDraftId
		? await accountInputRetentionPatch(
				{ draftId: input.accountPromotionDraftId, nextOwnerId: input.nextOwnerId, asset },
				tx,
			)
		: {};
	const uploadSession = asset.uploadSessions[0];
	const referenceKey = uploadSession
		? `media-upload:${uploadSession.id}`
		: `media-draft:${asset.id}`;
	const reservation = await tx.storageUsageReservation.findUnique({ where: { referenceKey } });
	if (
		reservation &&
		(reservation.ownerType !== "USER" ||
			reservation.ownerId !== input.previousOwnerId ||
			!["ACTIVE", "COMMITTED"].includes(reservation.status) ||
			reservation.bytes < asset.byteSize)
	)
		throw new Error("DRAFT_UNAVAILABLE");
	const reserved = await tx.storageUsageReservation.aggregate({
		where: {
			ownerType: "USER",
			ownerId: input.nextOwnerId,
			status: { in: ["ACTIVE", "COMMITTED"] },
			...unexpiredStorageReservations(),
		},
		_sum: { bytes: true },
	});
	const additionalBytes =
		reservation?.ownerId === input.nextOwnerId ? 0n : (reservation?.bytes ?? asset.byteSize);
	const maximumBytes = await effectiveMediaStorageLimit(
		{ ownerType: "USER", ownerId: input.nextOwnerId },
		maximumMediaStorageBytes(),
		tx,
	);
	if (maximumBytes !== null && (reserved._sum.bytes ?? 0n) + additionalBytes > maximumBytes) {
		throw new Error("STORAGE_QUOTA_EXCEEDED");
	}
	if (reservation) {
		await tx.storageUsageReservation.update({
			where: { id: reservation.id },
			data: { ownerId: input.nextOwnerId },
		});
	} else {
		await tx.storageUsageReservation.create({
			data: {
				ownerType: "USER",
				ownerId: input.nextOwnerId,
				bytes: asset.byteSize,
				referenceKey,
				// Draft bytes already exist; only confirmed physical cleanup releases them.
				status: "COMMITTED",
				expiresAt: new Date(),
			},
		});
	}
	const transferredVerifying = await tx.mediaAsset.updateMany({
		where: {
			id: input.assetId,
			ownerId: input.previousOwnerId,
			status: "VERIFYING",
			deletedAt: null,
		},
		data: { ownerType: "USER", ownerId: input.nextOwnerId, ...retentionPatch },
	});
	if (transferredVerifying.count === 1) {
		await tx.outboxEvent.create({
			data: {
				eventType: "MEDIA_ASSET_VERIFY",
				aggregateType: "MEDIA_ASSET",
				aggregateId: input.assetId,
				dedupeKey: `media-asset-verify:${input.assetId}`,
				payload: { assetId: input.assetId },
			},
		});
		return;
	}
	const startedReadyTransfer = await tx.mediaAsset.updateMany({
		where: { id: input.assetId, ownerId: input.previousOwnerId, status: "READY" },
		data: { status: "VERIFYING" },
	});
	if (startedReadyTransfer.count !== 1) throw new Error("DRAFT_UNAVAILABLE");
	const transferredReady = await tx.mediaAsset.updateMany({
		where: { id: input.assetId, ownerId: input.previousOwnerId, status: "VERIFYING" },
		data: { ownerType: "USER", ownerId: input.nextOwnerId, status: "READY", ...retentionPatch },
	});
	if (transferredReady.count !== 1) throw new Error("DRAFT_UNAVAILABLE");
}

function toClaimedGenerationDraft(draft: {
	id: string;
	productKey: string | null;
	inputSnapshot: Prisma.JsonValue;
	assetId: string | null;
}): { id: string; productKey: string | null; input: Record<string, unknown> } {
	const normalized = normalizeStoredGenerationDraft(draft);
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

function expandStoredDraftProductKeys(
	allowedProductKeys: readonly EzPicProductKey[],
): StoredEzPicProductKey[] {
	const stored = new Set<StoredEzPicProductKey>(allowedProductKeys);
	for (const legacyKey of LEGACY_EZPIC_PRODUCT_KEYS) {
		if (allowedProductKeys.includes(LEGACY_IMAGE_DRAFT_TARGETS[legacyKey])) stored.add(legacyKey);
	}
	return [...stored];
}

const CURRENT_DRAFT_INPUT_KEYS = new Set([
	"kind",
	"prompt",
	"skuKey",
	"aspectRatio",
	"outputFormat",
	"background",
	"fr…11737 tokens truncated…n {
		assetId: `asset-${suffix}`,
		sessionId: `session-${suffix}`,
		ownerType: "USER" as const,
		ownerId: `guest-${suffix}`,
		kind: "INPUT" as const,
		objectKey: `users/guest-${suffix}/assets/asset-${suffix}/original.png`,
		stagingObjectKey: `users/guest-${suffix}/staging/session-${suffix}/upload.png`,
		mimeType: "image/png",
		expectedBytes: 8n,
		completionTokenHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
		expiresAt: new Date(now.getTime() + 10 * 60_000),
		multipartUploadId: null,
		limits: { maximumActiveSessions: 1, maximumReservedBytes: 10n * 1024n * 1024n },
		capabilityVersion: "guest-v17",
		promotionPeriod,
		originHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
		expectedSha256: randomUUID().replaceAll("-", "").padEnd(64, "0"),
		deleteAfter: new Date(now.getTime() + 24 * 60 * 60_000),
		ipHash,
		subnetHash,
		abuseLimits,
		abuseEvidenceTtlMs: 30 * 24 * 60 * 60_000,
	};
}

async function createReadyGuestUploadFixture(promotionPeriod: string) {
	const input = guestUploadIntentInput(
		`ready-${promotionPeriod}`,
		promotionPeriod,
		`ready-ip-${randomUUID()}`,
		`ready-subnet-${randomUUID()}`,
	);
	await createGuestMediaUploadIntentTransaction(input, client);
	const now = new Date();
	const validUntil = new Date(now.getTime() + 60 * 60_000);
	const verification = {
		provider: "test",
		ruleVersion: "media-safety-rule-v1",
		policyVersion: "media-safety-policy-v1",
		now,
	};
	const providerTaskId = `moderation-${randomUUID()}`;
	await client.mediaAsset.update({
		where: { id: input.assetId },
		data: {
			status: "VERIFYING",
			checksum: input.expectedSha256,
			finalizedAt: now,
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: verification.provider,
			verificationProviderTaskId: providerTaskId,
			verificationRuleVersion: verification.ruleVersion,
			verificationPolicyVersion: verification.policyVersion,
			verificationValidUntil: validUntil,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId: input.assetId,
			assetChecksum: input.expectedSha256,
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "INPUT",
			provider: verification.provider,
			providerTaskId,
			ruleVersion: verification.ruleVersion,
			policyVersion: verification.policyVersion,
			status: "APPROVED",
			reasonCode: "ALLOW",
			categories: {},
			rawEnvelope: {},
			validUntil,
			createdAt: now,
		},
	});
	await client.mediaAsset.update({
		where: { id: input.assetId },
		data: { status: "READY" },
	});
	await client.mediaUploadSession.update({
		where: { id: input.sessionId },
		data: {
			status: "COMPLETED",
			completedAt: now,
			stagedTerminalizationToken: null,
		},
	});
	return {
		assetId: input.assetId,
		sessionId: input.sessionId,
		completionTokenHash: input.completionTokenHash,
		ownerId: input.ownerId,
		expectedSha256: input.expectedSha256,
		originHash: input.originHash,
		capabilityVersion: input.capabilityVersion,
		promotionPeriod,
		now,
		verification,
	};
}

async function countOutstandingBootstraps(now: Date) {
	return client.guestSessionBootstrap.count({
		where: { ownerId: null, completedAt: null, expiresAt: { gt: now } },
	});
}

async function concurrentSettledBarrier<T>(operations: Array<() => Promise<T>>) {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const contenders = operations.map(async (operation) => {
		await gate;
		return operation();
	});
	release();
	return Promise.allSettled(contenders);
}

async function createPrincipalFixture(email: string): Promise<string> {
	const userId = `guest_${randomUUID().replaceAll("-", "")}`;
	createdUserIds.push(userId);
	await principalClient.user.create({
		data: {
			id: userId,
			name: "Anonymous",
			email,
			emailVerified: false,
			isAnonymous: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
	await principalClient.session.create({
		data: {
			id: randomUUID(),
			token: randomUUID(),
			userId,
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
	return userId;
}

function safeTestDatabaseUrl(): string {
	if (!TEST_DATABASE_URL) throw new Error("BLOCKED_BY_ENVIRONMENT: TEST_DATABASE_URL is required");
	if (DATABASE_URL && TEST_DATABASE_URL === DATABASE_URL) {
		throw new Error("UNSAFE_TEST_DATABASE: TEST_DATABASE_URL must not equal DATABASE_URL");
	}
	const parsed = new URL(TEST_DATABASE_URL);
	const databaseName = parsed.pathname.slice(1).toLowerCase();
	if (
		!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname) ||
		!/(^|[_-])(test|testing)([_-]|$)/.test(databaseName)
	) {
		throw new Error("UNSAFE_TEST_DATABASE: expected a disposable loopback test database");
	}
	return TEST_DATABASE_URL;
}
