import {
	assertTemporaryReferenceUsable,
	isImageAutomaticDeletionEnabled,
	TEMPORARY_REFERENCE_RESERVATION_PREFIX,
	temporaryReferenceObjectKey,
	temporaryReferenceSchema,
	type TemporaryReference,
} from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import type { MediaAsset } from "../../generated/client";
import type { SqlDatabase, SqlExecutor } from "../../request-sql";
import { uploadReservationSql } from "./storage-quota";
import {
	isStorageFreshReadEnabled,
	lockOwnerStorageUsage,
	lockUserStorageAndBinding,
} from "./storage-usage-locks";
import { runUploadTransaction } from "./types";

// An unknown PUT/commit can leave a complete object behind an ACTIVE reservation.
// Without automatic physical deletion, neither ACTIVE nor COMMITTED bytes may
// disappear from quota merely because the private access receipt expired.
export function unexpiredStorageReservations(
	now = new Date(),
): Prisma.StorageUsageReservationWhereInput {
	return {
		OR: [
			{ NOT: { referenceKey: { startsWith: TEMPORARY_REFERENCE_RESERVATION_PREFIX } } },
			{ expiresAt: { gt: now } },
			...(!isImageAutomaticDeletionEnabled()
				? [{ status: { in: ["ACTIVE", "COMMITTED"] as Array<"ACTIVE" | "COMMITTED"> } }]
				: []),
		],
	};
}

export async function reserveTemporaryReference(
	input: {
		ownerId: string;
		assetId: string;
		bytes: number;
		expiresAt: Date;
		maximumBytes: bigint;
	},
	client: SqlDatabase,
) {
	return runUploadTransaction(
		client,
		async (tx) => {
			await lockOwnerStorageUsage({ ownerType: "USER", ownerId: input.ownerId }, tx);
			const [row] = await tx.$queryRaw<
				Array<{ id: string | null; bytes: bigint; denial: string | null }>
			>`
				WITH ${uploadReservationSql({ ...input, bytes: BigInt(input.bytes) })}
				SELECT denial,id,bytes FROM admission LEFT JOIN reserved ON true`;
			if (row?.denial) throw new Error(row.denial);
			if (!row?.id) throw new Error("TEMPORARY_REFERENCE_INVALID");
			return { id: row.id, bytes: row.bytes };
		},
		isStorageFreshReadEnabled(),
	);
}

/** Disconnects only. The reservation identifies the original, immutable upload.
 * Never extend its deadline or use a captured request to resurrect a deleted asset. */
export async function readTemporaryUpload(
	input: Pick<TemporaryReference, "ownerId" | "assetId" | "contentType" | "checksum" | "bytes">,
	client: SnapshotReader,
) {
	const [row] = await client.$queryRaw<
		Array<{
			id: string;
			expiresAt: Date;
			committed: boolean;
			checksum: string | null;
			writable: boolean;
			valid: boolean;
		}>
	>`
		SELECT r.id, r."expiresAt", r.status='COMMITTED' AS committed, a.checksum,
            r.status='ACTIVE' AND r."createdAt">clock_timestamp()-interval '15 minutes' AS writable,
			r.bytes=${BigInt(input.bytes)} AND r."expiresAt">clock_timestamp()
			AND r.status IN ('ACTIVE','COMMITTED') AND r."releasedAt" IS NULL
			AND (a.id IS NULL OR (r.status='COMMITTED' AND a."ownerType"='USER' AND a."ownerId"=r."ownerId"
				AND a.kind='INPUT' AND a."verificationEngine"='legacy' AND a."retentionClass"='ACCOUNT'
				AND a."objectKey"=${temporaryReferenceObjectKey(input)} AND a."mimeType"=${input.contentType}
				AND a."byteSize"=r.bytes AND a.checksum=${input.checksum} AND a."finalizedAt" IS NOT NULL
				AND a."deletedAt" IS NULL AND a.status IN ('VERIFYING','READY','QUARANTINED','VERIFICATION_FAILED') AND a."deleteAfter"=r."expiresAt")) AS valid
		FROM storage_usage_reservation r LEFT JOIN media_asset a ON a.id=${input.assetId}
		WHERE r."referenceKey"=${TEMPORARY_REFERENCE_RESERVATION_PREFIX + input.assetId}
			AND r."ownerType"='USER' AND r."ownerId"=${input.ownerId}`;
	if (row && !row.valid) throw new Error("TEMPORARY_REFERENCE_INVALID");
	return row;
}

export interface TemporaryReferenceVerificationProfile {
	provider: string;
	ruleVersion: string;
	policyVersion: string;
}

/** The immutable write has completed; commit its quota and optional review intent together. */
export async function commitTemporaryReferenceVerificationTransaction(
	input: {
		ownerId: string;
		reservationId: string;
		reference: TemporaryReference;
		verification: TemporaryReferenceVerificationProfile | null;
	},
	client: SqlDatabase,
): Promise<{ reference: TemporaryReference; continuationEventIds: string[] }> {
	const reference = temporaryReferenceSchema.parse(input.reference);
	const freshRead = isStorageFreshReadEnabled();
	return runUploadTransaction(
		client,
		async (tx) => {
			await lockUserStorageAndBinding(reference.assetId, [input.ownerId], tx);
			// Wait out a concurrent finalization before sampling expiry and the live switch.
			if (freshRead)
				await tx.$queryRaw`SELECT id FROM storage_usage_reservation
				WHERE id = ${input.reservationId} FOR UPDATE`;
			// Only the winner can start a review. A replay must match the same immutable tuple.
			const [reservation] = await tx.$queryRaw<
				Array<{ fresh: boolean; now: Date; disabled: boolean }>
			>`
            WITH matched AS MATERIALIZED (
                SELECT id,status FROM storage_usage_reservation
                WHERE id=${input.reservationId} AND "ownerType"='USER' AND "ownerId"=${input.ownerId}
                    AND "referenceKey"=${TEMPORARY_REFERENCE_RESERVATION_PREFIX + reference.assetId}
                    AND bytes=${BigInt(reference.bytes)} AND "expiresAt"=${new Date(reference.expiresAt)}
            ), committed AS (
                UPDATE storage_usage_reservation r SET status='COMMITTED'
                FROM matched m WHERE r.id=m.id AND m.status='ACTIVE' AND r.status='ACTIVE'
                RETURNING r.id
            )
            SELECT status='ACTIVE' AS fresh, clock_timestamp() AS now, ${input.verification !== null} AND EXISTS (
                SELECT 1 FROM runtime_config_override
                WHERE active AND "configKey"='media.generation.enabled' AND value='false'::jsonb
            ) AS disabled
            FROM matched WHERE status='COMMITTED' OR EXISTS (SELECT FROM committed)`;
			if (!reservation) throw new Error("TEMPORARY_REFERENCE_INVALID");
			assertTemporaryReferenceUsable(reference, input.ownerId, reference.assetId, reservation.now);
			if (!input.verification || reservation.disabled)
				return { reference, continuationEventIds: [] };
			const prepared = await prepareTemporaryReferenceAsset(
				{
					reference,
					now: reservation.now,
					freshUpload: reservation.fresh,
					verification: input.verification,
				},
				tx,
			);
			return {
				reference,
				continuationEventIds: prepared.createdVerificationEventId
					? [prepared.createdVerificationEventId]
					: [],
			};
		},
		freshRead,
	);
}

export type AdmissionAsset = Pick<
	MediaAsset,
	| "id"
	| "kind"
	| "status"
	| "deleteAfter"
	| "mimeType"
	| "byteSize"
	| "checksum"
	| "finalizedAt"
	| "deletedAt"
	| "verificationGeneration"
	| "verificationAttemptCount"
	| "verificationProvider"
	| "verificationRuleVersion"
	| "verificationPolicyVersion"
	| "verificationProviderTaskId"
	| "verificationLeaseToken"
	| "verificationLeasedUntil"
	| "verificationNextAttemptAt"
	| "verificationDeadlineAt"
	| "verificationExhaustedAt"
	| "verificationValidUntil"
	| "verificationSubmissionToken"
	| "verificationSubmissionUncertain"
	| "verificationSubmittedAt"
	| "verificationLastErrorCode"
>;

const admissionFields = Prisma.sql`id,kind::text,status::text,"deleteAfter","mimeType","byteSize",checksum,"finalizedAt","deletedAt",
			"verificationGeneration","verificationAttemptCount","verificationProvider",
			"verificationRuleVersion","verificationPolicyVersion","verificationProviderTaskId",
			"verificationLeaseToken","verificationLeasedUntil","verificationNextAttemptAt",
			"verificationDeadlineAt","verificationExhaustedAt","verificationValidUntil",
			"verificationSubmissionToken","verificationSubmissionUncertain","verificationSubmittedAt",
			"verificationLastErrorCode"`;

export async function loadAdmissionAssets(ids: string[], ownerId: string, tx: SqlExecutor) {
	if (!ids.length) return [];
	return tx.$queryRaw<AdmissionAsset[]>`
        SELECT ${admissionFields} FROM media_asset
        WHERE id=ANY(${ids}::text[]) AND "ownerType"='USER' AND "ownerId"=${ownerId}`;
}

async function fenceInitialTemporaryInput(
	reference: TemporaryReference,
	verification: Partial<TemporaryReferenceVerificationProfile>,
	tx: SqlExecutor,
): Promise<AdmissionAsset | undefined> {
	// Owner storage and binding locks precede verification ownership. The write
	// also makes an older SSI deletion snapshot retry before it can miss the new
	// job binding; SELECT FOR UPDATE alone would not provide that MVCC fence.
	if (!verification.provider || !verification.ruleVersion || !verification.policyVersion)
		throw new Error("ASSET_MODERATION_EVIDENCE_STALE");
	const [fenced] = await tx.$queryRaw<AdmissionAsset[]>`
		UPDATE "media_asset" SET "updatedAt" = "updatedAt"
		WHERE "id" = ${reference.assetId} AND "ownerType" = 'USER' AND "ownerId" = ${reference.ownerId}
		  AND "kind" = 'INPUT' AND "retentionClass" = 'ACCOUNT'
		  AND "objectKey" = ${temporaryReferenceObjectKey(reference)}
		  AND "checksum" = ${reference.checksum} AND "byteSize" = ${BigInt(reference.bytes)}
		  AND "mimeType" = ${reference.contentType} AND "deleteAfter" = ${new Date(reference.expiresAt)}
		  AND "verificationEngine" = 'legacy' AND "deletedAt" IS NULL
		  AND "verificationProvider" = ${verification.provider}
		  AND "verificationRuleVersion" = ${verification.ruleVersion}
		  AND "verificationPolicyVersion" = ${verification.policyVersion}
		  AND EXISTS (
			SELECT 1 FROM storage_usage_reservation
			WHERE "referenceKey" = ${`${TEMPORARY_REFERENCE_RESERVATION_PREFIX}${reference.assetId}`}
				AND "ownerType" = 'USER' AND "ownerId" = ${reference.ownerId} AND status = 'COMMITTED'
				AND bytes = ${BigInt(reference.bytes)} AND "expiresAt" = ${new Date(reference.expiresAt)}
		  )
		  AND "verificationGeneration" = 1 AND "verificationExhaustedAt" IS NULL
		  AND (
			("status" = 'READY' AND "verificationAttemptCount" > 0
			 AND "verificationSubmissionUncertain" = false
			 AND "verificationLeaseToken" IS NULL AND "verificationLeasedUntil" IS NULL
			 AND "verificationNextAttemptAt" IS NULL AND "verificationLastErrorCode" IS NULL)
			OR ("status" = 'VERIFYING' AND "finalizedAt" IS NOT NULL AND "verificationValidUntil" IS NULL)
		  )
		RETURNING ${admissionFields}
	`;
	return fenced;
}

/** Called inside admission after owner and binding locks. A first-review
 * admission takes the verification lock in the same ordered binding statement. */
export async function adoptTemporaryReference(
	input: {
		value: unknown;
		fenceInitialReview: boolean;
		ownerId: string;
		assetIds: string[];
		now: Date;
		verification: Partial<TemporaryReferenceVerificationProfile>;
	},
	tx: SqlExecutor,
): Promise<{
	reference: TemporaryReference;
	createdVerificationEventId?: string;
	fencedInput?: AdmissionAsset;
	asset?: AdmissionAsset;
}> {
	const reference = temporaryReferenceSchema.parse(input.value);
	if (input.assetIds.length !== 1) throw new Error("TEMPORARY_REFERENCE_INVALID");
	assertTemporaryReferenceUsable(reference, input.ownerId, input.assetIds[0]!, input.now);
	if (input.fenceInitialReview) {
		// The guarded update validates the committed quota, immutable bytes and review
		// profile in one fresh snapshot. Read moderation evidence after acquiring it.
		const fencedInput = await fenceInitialTemporaryInput(reference, input.verification, tx);
		if (fencedInput) return { reference, fencedInput };
	}
	return prepareTemporaryReferenceAsset({ ...input, reference }, tx);
}

async function prepareTemporaryReferenceAsset(
	input: {
		reference: TemporaryReference;
		now: Date;
		freshUpload?: boolean;
		verification: Partial<TemporaryReferenceVerificationProfile>;
	},
	tx: SqlExecutor,
): Promise<{
	reference: TemporaryReference;
	createdVerificationEventId?: string;
	asset?: AdmissionAsset;
}> {
	const { reference, verification } = input;
	if (!verification.provider || !verification.ruleVersion || !verification.policyVersion)
		throw new Error("ASSET_MODERATION_EVIDENCE_STALE");
	const objectKey = temporaryReferenceObjectKey(reference);
	// A first commit owns a newly allocated id. The unique insert rejects any collision.
	if (!input.freshUpload) {
		// The reservation may exist without an asset when generation was
		// paused during upload. Read both once under the owner/binding locks.
		type Existing = AdmissionAsset &
			Pick<MediaAsset, "ownerId" | "ownerType" | "objectKey" | "verificationEngine">;
		const [existing] = await tx.$queryRaw<Existing[]>`
            SELECT a.* FROM storage_usage_reservation r
            LEFT JOIN (
                SELECT ${admissionFields}, "ownerId","ownerType"::text,"objectKey","verificationEngine"
                FROM media_asset WHERE id=${reference.assetId}
            ) a ON true
            WHERE r."referenceKey"=${TEMPORARY_REFERENCE_RESERVATION_PREFIX + reference.assetId}
                AND r."ownerType"='USER' AND r."ownerId"=${reference.ownerId} AND r.status='COMMITTED'
                AND r.bytes=${BigInt(reference.bytes)} AND r."expiresAt"=${new Date(reference.expiresAt)}`;
		if (!existing) throw new Error("TEMPORARY_REFERENCE_INVALID");
		if (existing.id !== null) {
			if (
				existing.ownerId !== reference.ownerId ||
				existing.ownerType !== "USER" ||
				existing.kind !== "INPUT" ||
				existing.objectKey !== objectKey ||
				existing.checksum !== reference.checksum ||
				existing.byteSize !== BigInt(reference.bytes) ||
				existing.mimeType !== reference.contentType ||
				existing.verificationEngine !== "legacy" ||
				existing.verificationGeneration < 1 ||
				existing.deleteAfter?.getTime() !== Date.parse(reference.expiresAt) ||
				existing.deletedAt ||
				!["READY", "VERIFYING"].includes(existing.status)
			)
				throw new Error("ASSET_NOT_READY");
			if (
				existing.verificationRuleVersion !== verification.ruleVersion ||
				existing.verificationPolicyVersion !== verification.policyVersion ||
				existing.verificationProvider !== verification.provider
			)
				throw new Error("ASSET_MODERATION_EVIDENCE_STALE");
			return { reference, asset: existing };
		}
	}
	// The signed receipt starts at reservation. Only the database can date the
	// first finalized asset after storage has confirmed the immutable upload.
	const [event] = await tx.$queryRaw<Array<{ id: string }>>`
        WITH asset AS (
            INSERT INTO media_asset (id,"ownerType","ownerId",kind,status,"objectKey","mimeType","byteSize",checksum,
                "finalizedAt","deleteAfter","verificationGeneration","verificationProvider","verificationRuleVersion",
                "verificationPolicyVersion","verificationDeadlineAt","updatedAt")
            VALUES (${reference.assetId},'USER',${reference.ownerId},'INPUT','VERIFYING',${objectKey},
                ${reference.contentType},${BigInt(reference.bytes)},${reference.checksum},clock_timestamp(),
                ${new Date(reference.expiresAt)},1,${verification.provider},${verification.ruleVersion},
                ${verification.policyVersion},${new Date(input.now.getTime() + 2 * 60_000)},clock_timestamp())
            RETURNING id
        )
        INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
        SELECT gen_random_uuid()::text,'MEDIA_ASSET_VERIFY','MEDIA_ASSET',id,
            'media-asset-verify:'||id||':g1:poll',jsonb_build_object('assetId',id)
        FROM asset RETURNING id`;
	if (!event) throw new Error("TEMPORARY_REFERENCE_INVALID");
	return { reference, createdVerificationEventId: event.id };
}
