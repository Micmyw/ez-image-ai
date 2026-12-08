import { createHash, randomUUID } from "node:crypto";

import type { Prisma } from "../../generated/client";
import {
	createMediaUploadSessionTransaction,
	type CreateMediaUploadSessionTransactionInput,
} from "./assets";
import { resolveGuestPrincipalCapacity } from "./guest-capacity";
import type { MediaTransactionClient } from "./types";
import { isDatabaseUniqueConflict } from "./types";

export const GUEST_RUNTIME_CONFIG_KEY = "media.guestGeneration.enabled";

export interface GuestRuntimeConfigOverride {
	enabled: true;
	version: number;
	createdAt: Date;
	abuseHmacKeyVersion: string | null;
	abuseHmacKeyIdentity: string | null;
	abuseHmacInitialActivation?: boolean;
}

export async function resolveGuestRuntimeConfigOverride(
	client: Pick<MediaTransactionClient, "runtimeConfigOverride">,
): Promise<GuestRuntimeConfigOverride | null> {
	const override = await client.runtimeConfigOverride.findFirst({
		where: {
			configKey: GUEST_RUNTIME_CONFIG_KEY,
			active: true,
			revertedAt: null,
		},
		orderBy: { version: "desc" },
		select: { value: true, version: true, createdAt: true },
	});
	if (!override || !isGuestRuntimeConfigEnabledValue(override.value)) return null;
	const metadata = guestRuntimeConfigAbuseMetadata(override.value);
	// Only the first persisted override can carry the initialization exception.
	// A copied marker on a later rotation must still drain old-key evidence.
	const initial = metadata?.abuseHmacInitialActivation
		? await client.runtimeConfigOverride.findFirst({
				where: { configKey: GUEST_RUNTIME_CONFIG_KEY },
				orderBy: { version: "asc" },
				select: { version: true },
			})
		: null;
	return {
		enabled: true,
		version: override.version,
		createdAt: override.createdAt,
		abuseHmacKeyVersion: metadata?.abuseHmacKeyVersion ?? null,
		abuseHmacKeyIdentity: metadata?.abuseHmacKeyIdentity ?? null,
		...(metadata?.abuseHmacInitialActivation
			? { abuseHmacInitialActivation: initial?.version === override.version }
			: {}),
	};
}

export function isGuestRuntimeConfigEnabledValue(value: Prisma.JsonValue): boolean {
	return value === true || guestRuntimeConfigAbuseMetadata(value) !== null;
}

function guestRuntimeConfigAbuseMetadata(value: Prisma.JsonValue): {
	abuseHmacKeyVersion: string;
	abuseHmacKeyIdentity: string;
	abuseHmacInitialActivation: boolean;
} | null {
	if (!value || Array.isArray(value) || typeof value !== "object") return null;
	const candidate = value as Prisma.JsonObject;
	return candidate.enabled === true &&
		typeof candidate.abuseHmacKeyVersion === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(candidate.abuseHmacKeyVersion) &&
		typeof candidate.abuseHmacKeyIdentity === "string" &&
		/^[a-f0-9]{64}$/.test(candidate.abuseHmacKeyIdentity)
		? {
				abuseHmacKeyVersion: candidate.abuseHmacKeyVersion,
				abuseHmacKeyIdentity: candidate.abuseHmacKeyIdentity,
				abuseHmacInitialActivation: candidate.abuseHmacInitialActivation === true,
			}
		: null;
}

export async function consumeGuestTurnstileTokenHash(
	input: { tokenHash: string; challengeTimestamp: Date; expiresAt: Date },
	client: MediaTransactionClient | Prisma.TransactionClient,
): Promise<boolean> {
	try {
		await client.guestAbuseBucket.create({
			data: {
				scope: "guest-turnstile-token",
				subjectHash: input.tokenHash,
				windowStart: new Date(0),
				windowEnd: input.expiresAt,
				expiresAt: input.expiresAt,
				requestCount: 1n,
				rejectionCount: 0n,
				updatedAt: input.challengeTimestamp,
			},
		});
		return true;
	} catch (error) {
		if (isDatabaseUniqueConflict(error)) return false;
		throw error;
	}
}

interface GuestBoundaryAbuseLimits {
	maximumRequestsPerIpPerTenMinutes?: number;
	maximumRequestsPerIpPerDay?: number;
	maximumRequestsPerSubnetPerDay?: number;
	maximumGlobalRequestsPerMinute: number;
	maximumGlobalRequestsPerHour: number;
}

export interface CreateGuestMediaUploadIntentTransactionInput extends Omit<
	CreateMediaUploadSessionTransactionInput,
	"guest" | "tokenHash"
> {
	capabilityVersion: string;
	promotionPeriod: string;
	originHash: string;
	expectedSha256: string;
	deleteAfter: Date;
	ipHash: string;
	subnetHash: string;
	abuseLimits: GuestBoundaryAbuseLimits & {
		maximumRequestsPerMinute: number;
		maximumRequestsPerIpPerHour?: number;
		/** @deprecated Queue depth does not reject guest work. */
		maximumGlobalQueueDepth?: number;
	};
	abuseEvidenceTtlMs?: number;
	completionTokenHash: string;
	browserSubjectHash?: string;
}

export async function getGuestUploadIntentReplay(
	input: {
		sessionId: string;
		assetId: string;
		completionTokenHash: string;
		sha256: string;
		originHash: string;
		capabilityVersion: string;
		bytes: bigint;
		mimeType: string;
		now: Date;
	},
	client: Pick<MediaTransactionClient, "mediaUploadSession">,
) {
	const session = await client.mediaUploadSession.findUnique({
		where: { id: input.sessionId },
		include: { asset: true },
	});
	if (!session) return null;
	if (
		session.assetId !== input.assetId ||
		session.tokenHash !== input.completionTokenHash ||
		session.guestExpectedSha256 !== input.sha256 ||
		session.guestOriginHash !== input.originHash ||
		session.guestCapabilityVersion !== input.capabilityVersion ||
		session.expectedBytes !== input.bytes ||
		session.asset.mimeType !== input.mimeType ||
		session.expiresAt <= input.now ||
		session.status !== "PENDING" ||
		!session.stagingObjectKey
	)
		throw new Error("GUEST_UPLOAD_REQUEST_CONFLICT");
	return {
		sessionId: session.id,
		assetId: session.assetId,
		stagingObjectKey: session.stagingObjectKey,
		expiresAt: session.expiresAt,
	};
}

export async function createGuestMediaUploadIntentTransaction(
	input: CreateGuestMediaUploadIntentTransactionInput,
	client: MediaTransactionClient,
) {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.promotionPeriod)) {
		throw new Error("GUEST_UPLOAD_CONFIGURATION_INVALID");
	}
	const now = new Date();
	const requestScope = `guest-upload-request:${createHash("sha256")
		.update(
			JSON.stringify([
				input.capabilityVersion,
				input.promotionPeriod,
				input.originHash,
				input.expectedSha256,
				input.expectedBytes.toString(),
				input.mimeType,
			]),
		)
		.digest("hex")}`;
	await client.$transaction(async (tx) => {
		if (input.browserSubjectHash) {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`guest-upload:${input.browserSubjectHash}`}, 0))`;
			const replay = await tx.guestAbuseBucket.findFirst({
				where: {
					scope: { startsWith: "guest-upload-request:" },
					subjectHash: input.sessionId,
					windowStart: new Date(0),
				},
			});
			if (replay) {
				if (replay.scope !== requestScope) throw new Error("GUEST_UPLOAD_REQUEST_CONFLICT");
				return;
			}
			const active = await tx.guestAbuseBucket.findMany({
				where: { scope: `guest-upload-active:${input.browserSubjectHash}`, windowEnd: { gt: now } },
				orderBy: { updatedAt: "desc" },
				select: { subjectHash: true },
				take: 17,
			});
			if (active.length >= 17) throw new Error("GUEST_UPLOAD_PREVIOUS_PENDING");
			const sessions = active.length
				? await tx.mediaUploadSession.findMany({
						where: { id: { in: active.map((entry) => entry.subjectHash) } },
						select: { id: true, status: true },
					})
				: [];
			// An unknown creation/PUT keeps its original slot. A sealed upload can
			// yield the network slot while retaining its own immutable bytes/quota.
			const unfinished = active.filter((entry) => {
				const session = sessions.find((candidate) => candidate.id === entry.subjectHash);
				return !session || session.status === "PENDING" || session.status === "FINALIZING";
			}).length;
			// Current selection plus one superseded uncertain upload. Neither may
			// be deleted or automatically retransmitted merely to admit a third.
			if (unfinished >= 2) throw new Error("GUEST_UPLOAD_PREVIOUS_PENDING");
			if (
				!(await incrementGuestBucket(
					tx,
					"guest-upload:browser:hour",
					input.browserSubjectHash,
					new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000),
					3_600_000,
					8,
					input.abuseEvidenceTtlMs,
				))
			) {
				throw new Error("GUEST_UPLOAD_RATE_LIMITED");
			}
		}
		if (
			!(await enforceGuestBoundaryRateLimits(
				{
					scopePrefix: "guest-upload",
					promotionPeriod: input.promotionPeriod,
					ipHash: input.ipHash,
					subnetHash: input.subnetHash,
					limits: input.abuseLimits,
					now,
					evidenceTtlMs: input.abuseEvidenceTtlMs,
				},
				tx,
			))
		) {
			throw new Error("GUEST_UPLOAD_RATE_LIMITED");
		}
		if (input.browserSubjectHash)
			await tx.guestAbuseBucket.create({
				data: {
					scope: requestScope,
					subjectHash: input.sessionId,
					windowStart: new Date(0),
					windowEnd: input.expiresAt,
					expiresAt: new Date(now.getTime() + (input.abuseEvidenceTtlMs ?? 30 * 86_400_000)),
					requestCount: 1n,
				},
			});
		if (input.browserSubjectHash)
			await tx.guestAbuseBucket.create({
				data: {
					scope: `guest-upload-active:${input.browserSubjectHash}`,
					subjectHash: input.sessionId,
					windowStart: new Date(0),
					windowEnd: input.expiresAt,
					expiresAt: input.expiresAt,
					requestCount: 1n,
				},
			});
	});
	return createMediaUploadSessionTransaction(
		{
			assetId: input.assetId,
			sessionId: input.sessionId,
			ownerType: input.ownerType,
			ownerId: input.ownerId,
			kind: input.kind,
			objectKey: input.objectKey,
			stagingObjectKey: input.stagingObjectKey,
			mimeType: input.mimeType,
			expectedBytes: input.expectedBytes,
			tokenHash: input.completionTokenHash,
			expiresAt: input.expiresAt,
			multipartUploadId: input.multipartUploadId,
			limits: input.limits,
			guest: {
				browserSubjectHash: input.browserSubjectHash,
				capabilityVersion: input.capabilityVersion,
				originHash: input.originHash,
				expectedSha256: input.expectedSha256,
				deleteAfter: input.deleteAfter,
			},
		},
		client,
	);
}

export interface CreateGuestSessionBootstrapInput {
	id?: string;
	promotionPeriod: string;
	claimHash: string;
	idempotencyKey: string;
	claimedDraftId: string;
	sourceAssetId?: string;
	expiresAt: Date;
	maximumOutstandingBootstraps: number;
	now?: Date;
}

export async function createGuestSessionBootstrapWithClaimFence(
	input: CreateGuestSessionBootstrapInput,
	tx: Prisma.TransactionClient,
) {
	if (
		!Number.isSafeInteger(input.maximumOutstandingBootstraps) ||
		input.maximumOutstandingBootstraps < 1
	) {
		throw new Error("GUEST_OUTSTANDING_BOOTSTRAP_CAP_INVALID");
	}
	await lockGuestBootstrapClaim(input.claimHash, tx);
	await lockGuestBootstrapGlobalCap(tx);
	const outstandingBootstraps = await tx.guestSessionBootstrap.count({
		where: {
			ownerId: null,
			completedAt: null,
			expiresAt: { gt: input.now ?? new Date() },
		},
	});
	if (outstandingBootstraps >= input.maximumOutstandingBootstraps) {
		throw new Error("GUEST_OUTSTANDING_BOOTSTRAP_CAP_EXCEEDED");
	}
	return tx.guestSessionBootstrap.create({
		data: {
			id: input.id,
			ownerId: null,
			promotionPeriod: input.promotionPeriod,
			claimHash: input.claimHash,
			idempotencyKey: input.idempotencyKey,
			claimedDraftId: input.claimedDraftId,
			sourceAssetId: input.sourceAssetId,
			expiresAt: input.expiresAt,
		},
		select: { id: true, expiresAt: true },
	});
}

export async function hasDurableGuestBootstrapProof(
	input: { claimHash: string; promotionPeriod: string; now?: Date },
	client: MediaTransactionClient,
): Promise<boolean> {
	const now = input.now ?? new Date();
	return Boolean(
		await client.guestSessionBootstrap.findFirst({
			where: {
				claimHash: input.claimHash,
				promotionPeriod: input.promotionPeriod,
				expiresAt: { gt: now },
				claimedDraft: { status: "ACTIVE", expiresAt: { gt: now } },
			},
			select: { id: true },
		}),
	);
}

/** Only raised before any bind or ownership write has been attempted. */
export class GuestBootstrapClaimReadExpired extends Error {}

/** Bind a new upload to an existing guest without creating another anonymous principal. */
export async function bindGuestBootstrapToExistingOwner(
	input: { claimHash: string; ownerId: string; now?: Date },
	tx: Prisma.TransactionClient,
	onLockAcquired?: () => void,
): Promise<void> {
	type Binding = {
		id: string;
		ownerId: string | null;
		completedAt: Date | null;
		principalLeaseToken: string | null;
	};
	let bootstrap: Binding | undefined;
	let now: Date;
	try {
		await lockGuestBootstrapClaim(input.claimHash, tx);
		onLockAcquired?.();
		now = input.now ?? new Date();
		// A separate statement sees the previous lock holder's committed binding.
		[bootstrap] = await tx.$queryRaw<Binding[]>`
			SELECT b.id, b."ownerId", b."completedAt", b."principalLeaseToken"
			FROM guest_session_bootstrap b
			JOIN "user" u ON u.id = ${input.ownerId} AND u."isAnonymous" IS TRUE
			WHERE b."claimHash" = ${input.claimHash} AND b."expiresAt" > ${now}`;
	} catch (error) {
		// A long lock wait can expire the transaction. Prisma can report that on
		// the following read. The caller may start one fresh claim after rollback.
		if (error instanceof Error && "code" in error && error.code === "P2028") {
			throw new GuestBootstrapClaimReadExpired("Guest bootstrap read expired", { cause: error });
		}
		throw error;
	}
	if (!bootstrap) throw new Error("DRAFT_UNAVAILABLE");
	if (bootstrap.ownerId === input.ownerId && bootstrap.completedAt) return;
	// A principal creation lease must finish through its original, fenced path.
	if (bootstrap.ownerId || bootstrap.completedAt || bootstrap.principalLeaseToken) {
		throw new Error("DRAFT_UNAVAILABLE");
	}
	await tx.guestSessionBootstrap.update({
		where: { id: bootstrap.id },
		data: { ownerId: input.ownerId, completedAt: now, version: { increment: 1 } },
	});
}

export async function loadGuestUploadCompletion(
	input: {
		sessionId: string;
		completionTokenHash: string;
		capabilityVersion: string;
		originHash: string;
		expectedSha256: string;
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<{
	ownerId: string;
	assetId: string;
	status: "PENDING" | "FINALIZING" | "COMPLETED";
	reviewPending: boolean;
	stagingObjectKey: string;
	contentType: string;
	expectedBytes: number;
	expectedSha256: string;
	capabilityVersion: string;
}> {
	const now = input.now ?? new Date();
	// A poll reads the authorized session and its current asset in one round trip.
	const [session] = await client.$queryRaw<
		Array<{
			assetId: string;
			status: "PENDING" | "FINALIZING" | "COMPLETED";
			expectedBytes: bigint;
			stagingObjectKey: string | null;
			guestCapabilityVersion: string | null;
			guestExpectedSha256: string | null;
			ownerId: string;
			mimeType: string;
			assetStatus: string;
			deleteAfter: Date | null;
		}>
	>`
		SELECT s."assetId", s."status"::text, s."expectedBytes", s."stagingObjectKey",
			s."guestCapabilityVersion", s."guestExpectedSha256",
			a."ownerId", a."mimeType", a."status"::text AS "assetStatus", a."deleteAfter"
		FROM "media_upload_session" s JOIN "media_asset" a ON a."id" = s."assetId"
		WHERE s."id" = ${input.sessionId} AND s."tokenHash" = ${input.completionTokenHash}
			AND s."guestCompletionConsumedAt" IS NULL
			AND s."guestCapabilityVersion" = ${input.capabilityVersion}
			AND s."guestOriginHash" = ${input.originHash}
			AND s."guestExpectedSha256" = ${input.expectedSha256}
			AND s."expiresAt" > ${now} AND s."status" IN ('PENDING', 'FINALIZING', 'COMPLETED')
			AND a."retentionClass" = 'GUEST_TRIAL' AND a."deletedAt" IS NULL`;
	if (
		!session ||
		!session.stagingObjectKey ||
		!session.guestCapabilityVersion ||
		!session.guestExpectedSha256 ||
		!Number.isSafeInteger(Number(session.expectedBytes))
	) {
		throw new Error("GUEST_UPLOAD_UNAVAILABLE");
	}
	return {
		ownerId: session.ownerId,
		assetId: session.assetId,
		status: session.status,
		reviewPending:
			session.status === "COMPLETED" &&
			session.assetStatus === "VERIFYING" &&
			(session.deleteAfter === null || session.deleteAfter > now),
		stagingObjectKey: session.stagingObjectKey,
		contentType: session.mimeType,
		expectedBytes: Number(session.expectedBytes),
		expectedSha256: session.guestExpectedSha256,
		capabilityVersion: session.guestCapabilityVersion,
	};
}

export interface ConsumeGuestBootstrapInput {
	claimHash: string;
	expectedOrigin: string;
	origin: string | null;
	principalEmail: string;
	promotionPeriod: string;
	ipHash: string;
	subnetHash: string;
	limits: GuestBoundaryAbuseLimits & {
		maximumRequestsPerMinute: number;
		maximumRequestsPerIpPerHour?: number;
		/** @deprecated Queue depth does not reject guest work. */
		maximumGlobalQueueDepth?: number;
		maximumOutstandingBootstraps?: number;
		maximumTemporaryPrincipals?: number | null;
	};
	abuseEvidenceTtlMs?: number;
	now?: Date;
}

export type ConsumeGuestBootstrapResult<T> =
	| { outcome: "CREATED"; userId: string; value: T }
	| { outcome: "REPLAY"; userId: string };

export type AcquireGuestBootstrapPrincipalLeaseResult =
	| { outcome: "ACQUIRED"; leaseToken: string; leaseVersion: number }
	| { outcome: "REPLAY"; userId: string }
	| { outcome: "WAIT" };

export interface GuestBootstrapPrincipalLeaseOptions {
	leaseDurationMs?: number;
	waitTimeoutMs?: number;
	pollIntervalMs?: number;
	createLeaseToken?: () => string;
	wait?: (milliseconds: number) => Promise<void>;
}

const DEFAULT_GUEST_PRINCIPAL_LEASE_DURATION_MS = 30_000;
const DEFAULT_GUEST_PRINCIPAL_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_GUEST_PRINCIPAL_POLL_INTERVAL_MS = 100;

export async function acquireGuestBootstrapPrincipalLease(
	input: ConsumeGuestBootstrapInput,
	client: MediaTransactionClient,
	options: GuestBootstrapPrincipalLeaseOptions = {},
): Promise<AcquireGuestBootstrapPrincipalLeaseResult> {
	assertExactOrigin(input.origin, input.expectedOrigin);
	return client.$transaction(
		async (tx): Promise<AcquireGuestBootstrapPrincipalLeaseResult> => {
			await lockGuestBootstrapClaim(input.claimHash, tx);
			const now = input.now ?? new Date();
			const bootstrap = await tx.guestSessionBootstrap.findFirst({
				where: {
					claimHash: input.claimHash,
					promotionPeriod: input.promotionPeriod,
					expiresAt: { gt: now },
					claimedDraft: { status: "ACTIVE", expiresAt: { gt: now } },
				},
				select: {
					id: true,
					ownerId: true,
					completedAt: true,
					principalLeaseToken: true,
					principalLeaseExpiresAt: true,
					version: true,
				},
			});
			if (!bootstrap) throw new Error("GUEST_BOOTSTRAP_UNAVAILABLE");
			if (bootstrap.ownerId && bootstrap.completedAt) {
				const replayed = await tx.guestSessionBootstrap.updateMany({
					where: {
						id: bootstrap.id,
						ownerId: bootstrap.ownerId,
						completedAt: bootstrap.completedAt,
						version: bootstrap.version,
					},
					data: { version: { increment: 1 } },
				});
				if (replayed.count !== 1) throw new Error("GUEST_BOOTSTRAP_REPLAY_RACE");
				return { outcome: "REPLAY", userId: bootstrap.ownerId };
			}
			if (bootstrap.ownerId || bootstrap.completedAt) {
				throw new Error("GUEST_BOOTSTRAP_INVALID_STATE");
			}
			if (Boolean(bootstrap.principalLeaseToken) !== Boolean(bootstrap.principalLeaseExpiresAt)) {
				throw new Error("GUEST_BOOTSTRAP_INVALID_STATE");
			}
			if (
				bootstrap.principalLeaseToken &&
				bootstrap.principalLeaseExpiresAt &&
				bootstrap.principalLeaseExpiresAt > now
			) {
				return { outcome: "WAIT" };
			}

			await enforceGuestBootstrapCaps(input, now, tx);
			const leaseToken = options.createLeaseToken?.() ?? randomUUID();
			const principalLeaseExpiresAt = new Date(
				now.getTime() + (options.leaseDurationMs ?? DEFAULT_GUEST_PRINCIPAL_LEASE_DURATION_MS),
			);
			const acquired = await tx.guestSessionBootstrap.updateMany({
				where: {
					id: bootstrap.id,
					ownerId: null,
					completedAt: null,
					version: bootstrap.version,
					...(bootstrap.principalLeaseToken
						? {
								principalLeaseToken: bootstrap.principalLeaseToken,
								principalLeaseExpiresAt: { lte: now },
							}
						: { principalLeaseToken: null, principalLeaseExpiresAt: null }),
				},
				data: {
					principalLeaseToken: leaseToken,
					principalLeaseExpiresAt,
					version: { increment: 1 },
				},
			});
			if (acquired.count !== 1) throw new Error("GUEST_BOOTSTRAP_LEASE_RACE");
			if (bootstrap.principalLeaseToken) {
				await deleteUnboundPrincipalByEmail(input.principalEmail, tx);
			}
			return {
				outcome: "ACQUIRED",
				leaseToken,
				leaseVersion: bootstrap.version + 1,
			};
		},
		{ maxWait: 10_000, timeout: 30_000 },
	);
}

export async function bindGuestBootstrapPrincipalLease(
	input: {
		claimHash: string;
		leaseToken: string;
		leaseVersion: number;
		userId: string;
		now?: Date;
	},
	client: MediaTransactionClient,
): Promise<void> {
	await client.$transaction(async (tx) => {
		await lockGuestBootstrapClaim(input.claimHash, tx);
		const now = input.now ?? new Date();
		const bound = await tx.guestSessionBootstrap.updateMany({
			where: {
				claimHash: input.claimHash,
				ownerId: null,
				completedAt: null,
				principalLeaseToken: input.leaseToken,
				principalLeaseExpiresAt: { gt: now },
				version: input.leaseVersion,
				expiresAt: { gt: now },
			},
			data: {
				ownerId: input.userId,
				completedAt: now,
				principalLeaseToken: null,
				principalLeaseExpiresAt: null,
				version: { increment: 1 },
			},
		});
		if (bound.count !== 1) throw new Error("GUEST_BOOTSTRAP_LEASE_LOST");
	});
}

export async function cleanupGuestBootstrapPrincipalLease(
	input: {
		claimHash: string;
		leaseToken: string;
		leaseVersion: number;
		principalEmail: string;
	},
	client: MediaTransactionClient,
): Promise<void> {
	await client.$transaction(async (tx) => {
		await lockGuestBootstrapClaim(input.claimHash, tx);
		const released = await tx.guestSessionBootstrap.updateMany({
			where: {
				claimHash: input.claimHash,
				ownerId: null,
				completedAt: null,
				principalLeaseToken: input.leaseToken,
				version: input.leaseVersion,
			},
			data: {
				principalLeaseToken: null,
				principalLeaseExpiresAt: null,
				version: { increment: 1 },
			},
		});
		if (released.count !== 1) throw new Error("GUEST_BOOTSTRAP_LEASE_LOST");
		await deleteUnboundPrincipalByEmail(input.principalEmail, tx);
	});
}

export async function consumeGuestBootstrap<T>(
	input: ConsumeGuestBootstrapInput,
	createPrincipal: (input: { email: string }) => Promise<{ userId: string; value: T }>,
	client: MediaTransactionClient,
	options: GuestBootstrapPrincipalLeaseOptions = {},
): Promise<ConsumeGuestBootstrapResult<T>> {
	assertExactOrigin(input.origin, input.expectedOrigin);
	const wait = options.wait ?? delay;
	const startedAt = Date.now();
	let lease: Extract<AcquireGuestBootstrapPrincipalLeaseResult, { outcome: "ACQUIRED" }>;
	for (;;) {
		const acquired = await acquireGuestBootstrapPrincipalLease(input, client, options);
		if (acquired.outcome === "REPLAY") return acquired;
		if (acquired.outcome === "ACQUIRED") {
			lease = acquired;
			break;
		}
		const timeout = options.waitTimeoutMs ?? DEFAULT_GUEST_PRINCIPAL_WAIT_TIMEOUT_MS;
		if (Date.now() - startedAt >= timeout) throw new Error("GUEST_BOOTSTRAP_IN_PROGRESS");
		await wait(options.pollIntervalMs ?? DEFAULT_GUEST_PRINCIPAL_POLL_INTERVAL_MS);
	}

	try {
		const principal = await createPrincipal({ email: input.principalEmail });
		await bindGuestBootstrapPrincipalLease(
			{
				claimHash: input.claimHash,
				leaseToken: lease.leaseToken,
				leaseVersion: lease.leaseVersion,
				userId: principal.userId,
				...(input.now ? { now: input.now } : {}),
			},
			client,
		);
		return { outcome: "CREATED", userId: principal.userId, value: principal.value };
	} catch (error) {
		await cleanupGuestBootstrapPrincipalLease(
			{
				claimHash: input.claimHash,
				leaseToken: lease.leaseToken,
				leaseVersion: lease.leaseVersion,
				principalEmail: input.principalEmail,
			},
			client,
		);
		throw error;
	}
}

async function deleteUnboundPrincipalByEmail(
	email: string,
	tx: Prisma.TransactionClient,
): Promise<void> {
	await tx.user.deleteMany({ where: { email, isAnonymous: true } });
}

async function lockGuestBootstrapClaim(
	claimHash: string,
	tx: Prisma.TransactionClient,
): Promise<void> {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${claimHash}, 0))`;
}

async function lockGuestBootstrapGlobalCap(tx: Prisma.TransactionClient): Promise<void> {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('guest-bootstrap-cap:global', 0))`;
}

async function delay(milliseconds: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function enforceGuestBootstrapCaps(
	input: ConsumeGuestBootstrapInput,
	now: Date,
	tx: Prisma.TransactionClient,
): Promise<void> {
	if (input.limits.maximumTemporaryPrincipals !== undefined) {
		await lockGuestBootstrapGlobalCap(tx);
		const capacity = await resolveGuestPrincipalCapacity(
			input.limits.maximumTemporaryPrincipals,
			tx,
		);
		if (capacity.maximumTemporaryPrincipals !== null) {
			const [anonymousPrincipals, activePrincipalLeases] = await Promise.all([
				tx.user.count({ where: { isAnonymous: true } }),
				tx.guestSessionBootstrap.count({
					where: {
						ownerId: null,
						principalLeaseToken: { not: null },
						principalLeaseExpiresAt: { gt: now },
					},
				}),
			]);
			if (anonymousPrincipals + activePrincipalLeases >= capacity.maximumTemporaryPrincipals) {
				throw new Error("GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED");
			}
		}
	}
	if (
		!(await enforceGuestBoundaryRateLimits(
			{
				scopePrefix: "guest-bootstrap",
				promotionPeriod: input.promotionPeriod,
				ipHash: input.ipHash,
				subnetHash: input.subnetHash,
				limits: input.limits,
				now,
				evidenceTtlMs: input.abuseEvidenceTtlMs,
			},
			tx,
		))
	) {
		throw new Error("GUEST_TEMPORARY_USER_CAP_EXCEEDED");
	}
}

async function enforceGuestBoundaryRateLimits(
	input: {
		scopePrefix: "guest-upload" | "guest-bootstrap";
		promotionPeriod: string;
		ipHash: string;
		subnetHash: string;
		limits: GuestBoundaryAbuseLimits;
		now: Date;
		evidenceTtlMs?: number;
	},
	tx: Prisma.TransactionClient,
): Promise<boolean> {
	const windows = [
		{
			scope: `${input.scopePrefix}:global:minute`,
			subjectHash: "global",
			windowMs: 60_000,
			maximum: input.limits.maximumGlobalRequestsPerMinute,
		},
		{
			scope: `${input.scopePrefix}:global:hour`,
			subjectHash: "global",
			windowMs: 60 * 60_000,
			maximum: input.limits.maximumGlobalRequestsPerHour,
		},
	] as const;
	for (const window of windows) {
		const windowStart = new Date(
			Math.floor(input.now.getTime() / window.windowMs) * window.windowMs,
		);
		if (
			!(await incrementGuestBucket(
				tx,
				window.scope,
				window.subjectHash,
				windowStart,
				window.windowMs,
				window.maximum,
				input.evidenceTtlMs,
			))
		) {
			return false;
		}
	}
	return true;
}

export async function incrementGuestBucket(
	tx: Prisma.TransactionClient,
	scope: string,
	subjectHash: string,
	windowStart: Date,
	windowMs: number,
	maximum: number,
	evidenceTtlMs = 24 * 60 * 60_000,
): Promise<boolean> {
	const windowEnd = new Date(windowStart.getTime() + windowMs);
	const expiresAt = new Date(windowEnd.getTime() + evidenceTtlMs);
	const [result] = await tx.$queryRaw<Array<{ allowed: boolean }>>`
		INSERT INTO "guest_abuse_bucket"
			("id", "scope", "subjectHash", "windowStart", "windowEnd", "requestCount", "rejectionCount", "expiresAt", "version", "updatedAt")
		VALUES
			(gen_random_uuid()::text, ${scope}, ${subjectHash}, ${windowStart}, ${windowEnd}, 1, 0, ${expiresAt}, 0, now())
		ON CONFLICT ("scope", "subjectHash", "windowStart") DO UPDATE
		SET "requestCount" = "guest_abuse_bucket"."requestCount" + 1,
			"version" = "guest_abuse_bucket"."version" + 1,
			"updatedAt" = now()
		RETURNING ("requestCount" <= ${BigInt(maximum)}) AS "allowed"`;
	return result?.allowed === true;
}

function assertExactOrigin(actualValue: string | null, expectedValue: string): void {
	let actual: URL;
	let expected: URL;
	try {
		if (!actualValue) throw new Error("missing");
		actual = new URL(actualValue);
		expected = new URL(expectedValue);
	} catch {
		throw new Error("FORBIDDEN_ORIGIN");
	}
	if (actualValue !== actual.origin || actual.origin !== expected.origin) {
		throw new Error("FORBIDDEN_ORIGIN");
	}
}
