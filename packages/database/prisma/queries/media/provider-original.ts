import { Prisma } from "#prisma-runtime-client";

import { getRequestSqlDatabase, getSnapshotReader, type SqlExecutor } from "../../client";
import type { MediaAsset, MediaOutputOrigin, PrismaClient } from "../../generated/client";
import { lockMediaAssetGenerationBindings } from "./asset-binding-locks";
import { imageJobSelection } from "./job-history";
import {
	fenceGenerationOutputBindingJob,
	outputGuestExpiry,
	reserveGenerationOutputStorage,
	GenerationOutputStorageError,
} from "./output-transfer";
import { archiveRecoverySql } from "./recovery-sql";
import { generationOutputStorageReferenceKey } from "./storage-quota";
import { lockUserStorageAndBinding } from "./storage-usage-locks";
import { runMediaMutation, type MediaDatabaseClient } from "./types";

/** The authenticated provider envelope, asset binding and both durable intents commit together. */
export async function createProviderOriginal(
	input: {
		jobId: string;
		ownerId: string;
		assetId: string;
		objectKey: string;
		mimeType: string;
		candidateKey: string;
		url: string;
		guest?: { deleteAfter: Date };
	},
	database: PrismaClient,
) {
	const position = Number(input.candidateKey.split(":").at(-1));
	if (!Number.isSafeInteger(position) || position < 0 || position > 3)
		throw new Error("GENERATION_OUTPUT_POSITION_INVALID");
	return runMediaMutation(
		database,
		async (tx) => {
			const job = await fenceGenerationOutputBindingJob(input, tx);
			if (!job) throw new Error("GENERATION_JOB_NOT_FINALIZING_FOR_OUTPUT");
			await lockMediaAssetGenerationBindings([input.assetId], tx);
			const { assetId, ownerId, jobId, objectKey, mimeType, guest } = input;
			if ((job.serviceClass === "GUEST_SLOW") !== Boolean(guest))
				throw new Error("GENERATION_OUTPUT_GUEST_RETENTION_INVALID");
			const retention = guest ? "GUEST_TRIAL" : "ACCOUNT";
			const expires = guest?.deleteAfter ?? null;
			const source = `provider-output:${input.candidateKey}`;
			const [current] = await tx.$queryRaw<
				Array<{
					now: Date;
					guestDeleteAfter: Date | null;
					status: MediaAsset["status"] | null;
					matches: boolean;
					url: string | null;
					checksum: string | null;
					position: number | null;
				}>
			>`
			SELECT clock_timestamp() AS "now",
				${outputGuestExpiry(job, ownerId)} AS "guestDeleteAfter",a.status, a.checksum, o.url, b.position,
				(a."ownerType"='USER' AND a."ownerId"=${ownerId} AND a.kind='OUTPUT'
				AND a."verificationEngine"='legacy' AND a."mimeType"=${mimeType}
				AND a."objectKey"=${objectKey} AND a."sourceUrl"=${source}
				AND a."deletedAt" IS NULL AND a.status<>'DELETED'
				AND a."retentionClass"=${retention}::"MediaRetentionClass"
				AND a."deleteAfter" IS NOT DISTINCT FROM ${expires}::timestamptz) IS TRUE AS matches
			FROM (SELECT ${assetId}::text AS id) target
			LEFT JOIN media_asset a ON a.id=target.id
			LEFT JOIN media_output_origin o ON o."assetId"=target.id
			LEFT JOIN generation_job_asset b ON b."jobId"=${jobId} AND b."assetId"=target.id AND b.role='OUTPUT'`;
			if (
				!current ||
				(current.status && !current.matches) ||
				(current.position !== null && current.position !== position)
			)
				throw new Error("GENERATION_OUTPUT_ASSET_CONFLICT");
			if (expires && current.guestDeleteAfter?.getTime() !== expires.getTime())
				throw new Error("GENERATION_OUTPUT_GUEST_RETENTION_INVALID");
			if (expires && expires <= current.now) throw new Error("GUEST_RETENTION_EXPIRED");
			if (current.url !== null && current.url !== input.url)
				throw new Error("GENERATION_OUTPUT_ORIGIN_CONFLICT");

			// Keep replays read-only for existing rows, including live leases and receipts.
			const intents = await tx.$queryRaw<Array<{ id: string; eventType: string }>>`
			WITH inserted AS (
				INSERT INTO media_asset (id,"ownerType","ownerId",kind,status,"objectKey","mimeType","byteSize","sourceUrl","retentionClass","deleteAfter","updatedAt")
				SELECT ${assetId},'USER',${ownerId},'OUTPUT','VERIFYING',${objectKey},${mimeType},0,${source},
					${retention}::"MediaRetentionClass",${expires}::timestamptz,clock_timestamp() WHERE ${!current.status} RETURNING id
			), asset AS (
				SELECT id FROM inserted UNION ALL SELECT ${assetId}::text WHERE ${Boolean(current.status)}
			), origin AS (
				INSERT INTO media_output_origin ("assetId", url) SELECT id, ${input.url} FROM asset WHERE ${current.url === null}
			), binding AS (
				INSERT INTO generation_job_asset (id,"jobId","assetId","assetChecksum",role,position)
				SELECT gen_random_uuid()::text,${jobId},id,${current.checksum ?? ""},'OUTPUT',${position}::int
				FROM asset WHERE ${current.position === null}
			), wanted(kind, key) AS (VALUES
				('MEDIA_ASSET_VERIFY', ${`provider-original-review:${assetId}`}::text),
				('MEDIA_OUTPUT_ARCHIVE', ${`provider-original-archive:${assetId}:0`}::text)
			), queued AS (
				INSERT INTO outbox_event (id,"dedupeKey","eventType","aggregateType","aggregateId",payload)
				SELECT gen_random_uuid()::text, key, kind,'MEDIA_ASSET',id,jsonb_build_object('assetId',id) FROM asset, wanted
				ON CONFLICT ("dedupeKey") DO NOTHING RETURNING id,"eventType"
			)
			SELECT id,"eventType" FROM queued UNION ALL
			SELECT e.id,e."eventType" FROM outbox_event e JOIN wanted w ON w.key=e."dedupeKey" AND w.kind=e."eventType"
			WHERE e."aggregateType"='MEDIA_ASSET' AND e."aggregateId"=${assetId} AND e.payload->>'assetId'=${assetId}`;
			const review = intents.find((e) => e.eventType === "MEDIA_ASSET_VERIFY");
			const archive = intents.find((e) => e.eventType === "MEDIA_OUTPUT_ARCHIVE");
			if (!review || !archive) throw new Error("GENERATION_OUTPUT_EVENT_CONFLICT");
			return {
				status: current.status ?? "VERIFYING",
				reviewEventId: review.id,
				archiveEventId: archive.id,
			};
		},
		"Serializable",
	);
}

/** The review identity is independent of the archive and cannot change after submission. */
export async function commitProviderOriginalIdentity(
	input: {
		assetId: string;
		leaseToken: string;
		generation: number;
		checksum: string;
		bytes: number;
		guest: boolean;
	},
	database: PrismaClient,
) {
	if (
		!/^[a-f0-9]{64}$/.test(input.checksum) ||
		!Number.isSafeInteger(input.bytes) ||
		input.bytes < 1 ||
		input.bytes > 25 * 1024 * 1024
	)
		throw new Error("ORIGINAL_IDENTITY_INVALID");
	return runMediaMutation(database, async (tx) => {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${input.assetId}`}, 0))`;
		await tx.$queryRaw`SELECT "id" FROM "media_asset" WHERE "id" = ${input.assetId} FOR UPDATE`;
		const { assetId, checksum, guest } = input;
		const bytes = BigInt(input.bytes);
		// The clock must be sampled after both lock waits. All writes depend on
		// the same still-live lease. A divergent archive never becomes deliverable.
		const [changed] = await tx.$queryRaw<Array<{ id: string }>>`
			WITH tick AS MATERIALIZED (SELECT clock_timestamp() AS at), changed AS (
				UPDATE media_asset a SET checksum=${checksum},"byteSize"=${bytes},"finalizedAt"=tick.at,"updatedAt"=tick.at,
					"watermarkVersion"=CASE WHEN ${guest} THEN 'ezpic-guest-origin-v1' ELSE a."watermarkVersion" END,
					"watermarkedAt"=CASE WHEN ${guest} THEN tick.at ELSE a."watermarkedAt" END
				FROM tick WHERE a.id=${assetId} AND a.kind='OUTPUT' AND a.status='VERIFYING' AND a."deletedAt" IS NULL
					AND a."verificationEngine"='legacy' AND (a."retentionClass"='GUEST_TRIAL')=${guest}
					AND a."verificationLeaseToken"=${input.leaseToken} AND a."verificationGeneration"=${input.generation}
					AND a."verificationLeasedUntil">tick.at AND (a.checksum IS NULL OR a.checksum=${checksum})
					AND (a."deleteAfter" IS NULL OR a."deleteAfter">tick.at) RETURNING a.id
			), bound AS (
				UPDATE generation_job_asset b SET "assetChecksum"=${checksum}
				FROM changed WHERE b."assetId"=changed.id AND b.role='OUTPUT'
			), mismatch AS (
				UPDATE media_output_origin o SET "archiveState"='FAILED',"lastErrorCode"='ORIGINAL_ARCHIVE_IDENTITY_CHANGED'
				FROM changed WHERE o."assetId"=changed.id AND o."archiveState"='ARCHIVED'
				AND (o."archiveChecksum" IS DISTINCT FROM ${checksum} OR o."archiveBytes" IS DISTINCT FROM ${bytes})
			) SELECT id FROM changed`;
		return Boolean(changed);
	});
}

/** One immutable binding and its current attempt. No signed envelope or prompt. */
export async function readProviderOriginalReview(assetId: string, database: MediaDatabaseClient) {
	const [row, other] = await getSnapshotReader(database).$queryRaw<
		Array<
			Pick<MediaOutputOrigin, "url" | "archiveState" | "archiveChecksum" | "archiveBytes"> & {
				jobId: string;
				ownerId: string;
				productKey: string;
				inputSnapshot: unknown;
				guestExpiresAt: Date | null;
				attemptId: string | null;
				providerTaskId: string | null;
				providerModelId: string | null;
				direct: boolean;
			}
		>
	>(Prisma.sql`
		SELECT o.url, o."archiveState", o."archiveChecksum", o."archiveBytes",
			job.id AS "jobId", job."ownerId", job."productKey", ${imageJobSelection} AS "inputSnapshot",
			trial."expiresAt" AS "guestExpiresAt", a.id AS "attemptId", a."providerTaskId", a."providerModelId",
			(a.provider='kie' AND a."requestSnapshot"->'directOutputReview'='true'::jsonb) IS TRUE AS direct
		FROM media_output_origin o JOIN generation_job_asset b ON b."assetId"=o."assetId" AND b.role='OUTPUT'
		JOIN generation_job job ON job.id=b."jobId" AND job."executionEngine"='legacy'
		LEFT JOIN guest_media_trial trial ON trial.id=job."guestTrialId"
		LEFT JOIN LATERAL (
			SELECT id,provider,"providerTaskId","providerModelId","requestSnapshot"
			FROM generation_attempt WHERE "jobId"=job.id ORDER BY "attemptNumber" DESC LIMIT 1
		) a ON TRUE WHERE o."assetId"=${assetId} LIMIT 2
	`);
	if (!row || other) throw new Error("IMAGE_RESULT_IDENTITY_CONFLICT");
	return row;
}

type ArchiveSource = Pick<MediaAsset, "mimeType" | "retentionClass"> &
	Pick<MediaOutputOrigin, "url" | "attempts">;

/** Header inspection only. Never use a preflight read as a lease or a quota decision. */
export async function getProviderOriginalArchiveSource(assetId: string, database: PrismaClient) {
	const [source] = await getSnapshotReader(database).$queryRaw<
		Array<ArchiveSource & { ownerId: string }>
	>`
		SELECT o."url", o."attempts", a."ownerId", a."mimeType", a."retentionClass"::text AS "retentionClass"
		FROM "media_asset" a JOIN "media_output_origin" o ON o."assetId" = a."id"
		WHERE a."id" = ${assetId} AND a."verificationEngine" = 'legacy'
			AND a."deletedAt" IS NULL AND a."status" <> 'DELETED'
			AND (a."deleteAfter" IS NULL OR a."deleteAfter" > clock_timestamp())
			AND o."archiveState" = 'PENDING'`;
	return source ?? null;
}

async function lockArchiveRows(assetId: string, tx: SqlExecutor, ownerId?: string) {
	if (ownerId !== undefined) await lockUserStorageAndBinding(assetId, [ownerId], tx);
	else await lockMediaAssetGenerationBindings([assetId], tx);
	// Take the asset row first, then fence recovery on the origin. The following
	// statement gets a fresh ReadCommitted snapshot and clock after both waits.
	const [locked] = await tx.$queryRaw<Array<{ assetId: string }>>`
		WITH asset AS MATERIALIZED (
			SELECT "id" FROM "media_asset" WHERE "id" = ${assetId} FOR UPDATE
		)
		SELECT o."assetId" FROM "media_output_origin" o JOIN asset ON asset."id" = o."assetId"
		FOR UPDATE OF o`;
	return Boolean(locked);
}

export type InspectedArchiveSource = Pick<MediaAsset, "ownerId" | "mimeType"> & {
	url: string;
	bytes: number;
	maximumStorageBytes: bigint;
	captured?: { checksum: string; guest: boolean; taskId: string };
};

export async function claimProviderOriginalArchive(
	assetId: string,
	database: PrismaClient,
	inspected?: InspectedArchiveSource,
) {
	return runMediaMutation(database, async (tx) => {
		if (!(await lockArchiveRows(assetId, tx, inspected?.ownerId))) return null;
		const captured = inspected?.captured;
		const matches =
			captured && inspected
				? Prisma.sql`a.status='READY' AND a."byteSize"=${BigInt(inspected.bytes)}
				AND a.checksum=${captured.checksum} AND a."verificationProviderTaskId"=${captured.taskId}
				AND a."verificationGeneration"=1 AND a."verificationValidUntil">clock_timestamp()
				AND a."retentionClass"::text=${captured.guest ? "GUEST_TRIAL" : "ACCOUNT"}
				AND (${!captured.guest} OR a."watermarkVersion"='ezpic-guest-origin-v1')`
				: Prisma.sql`a."retentionClass"<>'GUEST_TRIAL'`;
		const [row] = await tx.$queryRaw<
			Array<
				ArchiveSource &
					Pick<MediaAsset, "id" | "ownerId" | "objectKey"> & {
						matches: boolean;
						token: string | null;
						leasedUntil: Date | null;
					}
			>
		>`
			WITH source AS MATERIALIZED (
				SELECT a."id",a."ownerId",a."objectKey",a."mimeType",a."retentionClass"::text,
					a."deleteAfter",o."url",o."attempts",o."leasedUntil",clock_timestamp() AS "now",
					(${matches}) IS TRUE AS matches
				FROM "media_asset" a JOIN "media_output_origin" o ON o."assetId"=a.id
				WHERE a.id=${assetId} AND a."verificationEngine"='legacy' AND a."ownerType"='USER'
					AND a."deletedAt" IS NULL AND a.status<>'DELETED' AND o."archiveState"='PENDING'
			), active AS (
				SELECT * FROM source WHERE "deleteAfter" IS NULL OR "deleteAfter">"now"
			), leased AS (
				UPDATE media_output_origin o SET "leaseToken"=gen_random_uuid()::text,
					"leasedUntil"=a."now"+interval '15 minutes', attempts=a.attempts+1
				FROM active a WHERE o."assetId"=a.id AND (a."leasedUntil" IS NULL OR a."leasedUntil"<=a."now")
				RETURNING o."leaseToken" AS token,o."leasedUntil"
			)
			SELECT a.id,a."ownerId",a."objectKey",a."mimeType",a."retentionClass",a.url,a.attempts,a.matches,l.token,l."leasedUntil"
			FROM active a LEFT JOIN leased l ON true`;
		if (!row) return null;
		const { id, ownerId, objectKey, mimeType, retentionClass, url, attempts, token, leasedUntil } =
			row;
		if (!token || !leasedUntil) throw new Error("ORIGINAL_ARCHIVE_LEASE_HELD");
		const claim = {
			asset: { id, ownerId, objectKey, mimeType, retentionClass },
			origin: { url, attempts },
			token,
			leasedUntil,
		};

		// Only the inspected stream or the exact approved bytes can reserve. Keep a
		// mismatched or denied lease so the normal bounded retry can release it.
		let reservedBytes: number | undefined;
		if (
			inspected &&
			inspected.ownerId === ownerId &&
			inspected.url === url &&
			inspected.mimeType === mimeType &&
			attempts === 0 &&
			row.matches
		) {
			try {
				await reserveGenerationOutputStorage(
					{ bytes: BigInt(inspected.bytes), maximumStorageBytes: inspected.maximumStorageBytes },
					{ id, ownerId, ownerType: "USER", outputTransferLeaseExpiresAt: leasedUntil },
					tx,
				);
				reservedBytes = inspected.bytes;
			} catch (error) {
				if (!(error instanceof GenerationOutputStorageError)) throw error;
			}
		}
		return { ...claim, reservedBytes };
	});
}

type ArchiveFence = Pick<MediaAsset, "id" | "ownerType" | "ownerId"> &
	Pick<MediaOutputOrigin, "leasedUntil" | "leaseToken"> & { now: Date };

async function lockArchiveStorage(input: { assetId: string; ownerId: string }, tx: SqlExecutor) {
	if (!(await lockArchiveRows(input.assetId, tx, input.ownerId)))
		throw new Error("ORIGINAL_ARCHIVE_FENCE_LOST");
}

export async function reserveProviderOriginalArchive(
	input: {
		assetId: string;
		ownerId: string;
		token: string;
		bytes: number;
		maximumStorageBytes: bigint;
	},
	database: PrismaClient,
) {
	return runMediaMutation(database, async (tx) => {
		await lockArchiveStorage(input, tx);
		const [asset] = await tx.$queryRaw<Array<ArchiveFence & Pick<MediaAsset, "deleteAfter">>>`
			SELECT a."id", a."ownerType"::text AS "ownerType", a."ownerId", a."deleteAfter",
				o."leaseToken", o."leasedUntil", clock_timestamp() AS "now"
			FROM "media_asset" a JOIN "media_output_origin" o ON o."assetId" = a."id"
			WHERE a."id" = ${input.assetId} AND a."ownerId" = ${input.ownerId}
				AND a."deletedAt" IS NULL AND a."status" <> 'DELETED' AND o."archiveState" = 'PENDING'`;
		if (
			!asset ||
			(asset.deleteAfter && asset.deleteAfter <= asset.now) ||
			asset.leaseToken !== input.token ||
			!asset.leasedUntil ||
			asset.leasedUntil <= asset.now
		)
			throw new Error("ORIGINAL_ARCHIVE_FENCE_LOST");
		return reserveGenerationOutputStorage(
			{ bytes: BigInt(input.bytes), maximumStorageBytes: input.maximumStorageBytes },
			{ ...asset, outputTransferLeaseExpiresAt: asset.leasedUntil },
			tx,
		);
	});
}

export async function completeProviderOriginalArchive(
	input: {
		assetId: string;
		ownerId: string;
		token: string;
		bytes: number;
		checksum: string;
		etag: string | null;
		versionId: string | null;
	},
	database: PrismaClient,
) {
	return runMediaMutation(database, async (tx) => {
		await lockArchiveStorage(input, tx);
		const referenceKey = generationOutputStorageReferenceKey(input.assetId);
		const bytes = BigInt(input.bytes);
		if (bytes <= 0n) throw new Error("ORIGINAL_ARCHIVE_RESERVATION_LOST");
		// Storage records its own digest, never the moderation verdict. The
		// post-lock clock fences the lease and committed bytes in the same write.
		const [asset] = await tx.$queryRaw<
			Array<{
				id: string;
				objectKey: string;
				now: Date;
				deleted: boolean;
				committed: boolean;
			}>
		>`
			WITH observed AS MATERIALIZED (
				SELECT a.id,a."objectKey",a."deletedAt" IS NOT NULL OR a.status='DELETED' AS deleted,
					a.checksum IS NOT NULL AND a.checksum<>${input.checksum} AS mismatch,
					o."leaseToken",o."leasedUntil",clock_timestamp() AS "now"
				FROM "media_asset" a JOIN "media_output_origin" o ON o."assetId"=a.id
				WHERE a.id=${input.assetId} AND a."ownerType"='USER' AND a."ownerId"=${input.ownerId}
					AND a."verificationEngine"='legacy'
			), eligible AS (
				SELECT * FROM observed WHERE deleted OR ("leaseToken"=${input.token} AND "leasedUntil">"now")
			), metered AS (
				UPDATE storage_usage_reservation r SET bytes=${bytes},status='COMMITTED',"expiresAt"=a."now"
				FROM eligible a WHERE NOT a.deleted AND r."referenceKey"=${referenceKey}
					AND r."ownerType"='USER' AND r."ownerId"=${input.ownerId} AND r.status='ACTIVE' AND r.bytes>=${bytes}
				RETURNING r.id
			), stored AS (
				UPDATE media_output_origin o SET
					"archiveState"=CASE WHEN a.mismatch THEN 'FAILED' ELSE 'ARCHIVED' END,
					"lastErrorCode"=CASE WHEN a.mismatch THEN 'ORIGINAL_ARCHIVE_IDENTITY_CHANGED' END,
					"archiveChecksum"=${input.checksum},"archiveBytes"=${bytes},"archivedAt"=a."now",
					"leaseToken"=NULL,"leasedUntil"=NULL
				FROM eligible a WHERE o."assetId"=a.id AND (a.deleted OR EXISTS (SELECT FROM metered))
				RETURNING o."assetId"
			)
			SELECT id,"objectKey","now",deleted,EXISTS(SELECT FROM stored) AS committed FROM eligible`;
		if (!asset) throw new Error("ORIGINAL_ARCHIVE_FENCE_LOST");
		if (!asset.committed) throw new Error("ORIGINAL_ARCHIVE_RESERVATION_LOST");
		if (asset.deleted) {
			// An irreversible tombstone can precede a late successful PUT. Keep
			// metering the physical bytes until this cleanup receipt succeeds.
			const [late] = await tx.$queryRaw<Array<{ id: string }>>`
				WITH physical AS (
					INSERT INTO storage_usage_reservation (id,"referenceKey","ownerType","ownerId",bytes,status,"expiresAt")
					VALUES(gen_random_uuid()::text,${referenceKey},'USER',${input.ownerId},${bytes},'COMMITTED',${asset.now})
					ON CONFLICT ("referenceKey") DO UPDATE SET bytes=EXCLUDED.bytes,status='COMMITTED',
						"expiresAt"=EXCLUDED."expiresAt","releasedAt"=NULL
					WHERE storage_usage_reservation."ownerType"='USER' AND storage_usage_reservation."ownerId"=EXCLUDED."ownerId"
					RETURNING id
				), cleanup AS (
					INSERT INTO outbox_event (id,"dedupeKey","eventType","aggregateType","aggregateId",payload)
					SELECT gen_random_uuid()::text,${`provider-original-late-delete:${asset.id}:${input.token}`},
						'MEDIA_OBJECT_DELETE','MEDIA_ASSET',${asset.id},${JSON.stringify({ assetId: asset.id, objectKey: asset.objectKey, storageReservationReferenceKey: referenceKey })}::jsonb
					FROM physical ON CONFLICT ("dedupeKey") DO NOTHING
				) SELECT id FROM physical`;
			if (!late) throw new Error("ORIGINAL_ARCHIVE_RESERVATION_LOST");
		}
	});
}

const dueArchives = archiveRecoverySql(Prisma.sql`statement_timestamp()`);

// The caller selects and locks the exact transfers. Releasing the lease and
// publishing the delayed retry must succeed or roll back together.
function releaseArchives(candidates: Prisma.Sql) {
	return Prisma.sql`
		WITH due AS (${candidates}), released AS (
			UPDATE media_output_origin o SET "leaseToken"=NULL, "leasedUntil"=NULL,
				"archiveState"=CASE WHEN o.attempts>=8 THEN 'FAILED' ELSE 'PENDING' END,
				"lastErrorCode"='ORIGINAL_ARCHIVE_RETRYABLE'
			FROM due d WHERE o."assetId"=d."assetId"
			RETURNING o."assetId", o.attempts,
				'provider-original-archive:'||o."assetId"||':'||o.attempts AS key
		), queued AS (
			INSERT INTO outbox_event (id,"dedupeKey","eventType","aggregateType","aggregateId",payload,"availableAt")
			SELECT gen_random_uuid()::text,key,'MEDIA_OUTPUT_ARCHIVE','MEDIA_ASSET',"assetId",
				jsonb_build_object('assetId',"assetId"),clock_timestamp()+interval '1 second'*power(2,attempts)
			FROM released WHERE attempts<8
			ON CONFLICT ("dedupeKey") DO NOTHING
			RETURNING id,"availableAt"
		)`;
}

export async function retryProviderOriginalArchive(
	assetId: string,
	token: string,
	database: MediaDatabaseClient,
) {
	const release = releaseArchives(Prisma.sql`
		SELECT "assetId" FROM media_output_origin
		WHERE "assetId"=${assetId} AND "leaseToken"=${token} AND "archiveState"='PENDING'
		FOR UPDATE`);
	const [retry] = await getRequestSqlDatabase(database).$queryRaw<
		Array<{ id: string; availableAt: Date }>
	>`
		${release}
		SELECT * FROM queued
		UNION ALL
		SELECT e.id,e."availableAt" FROM released r JOIN outbox_event e ON e."dedupeKey"=r.key
		WHERE r.attempts<8 AND e."eventType"='MEDIA_OUTPUT_ARCHIVE' AND e."aggregateType"='MEDIA_ASSET'
			AND e."aggregateId"=r."assetId" AND e.payload->>'assetId'=r."assetId"
			AND e.status IN ('PENDING','LEASED')`;
	return retry ?? null;
}

/** Scanned delivery can ACK an enqueue before its Workflow has claimed storage. */
function recoverLostArchives(database: PrismaClient) {
	return runMediaMutation(database, async (tx) => {
		const rows = await tx.$queryRaw<Array<{ assetId: string }>>`
			${dueArchives.stranded} ORDER BY latest."createdAt",o."assetId"
			LIMIT 50 FOR UPDATE OF o SKIP LOCKED`;
		if (!rows.length) return 0;
		// Recheck the latest receipt and any live retry in a fresh post-lock snapshot.
		return tx.$executeRaw`
			WITH lost AS (
				${dueArchives.stranded} AND o."assetId"=ANY(${rows.map((row) => row.assetId)}::text[])
			), changed AS (
				UPDATE media_output_origin o SET attempts=o.attempts+1,
					"archiveState"=CASE WHEN o.attempts>=8 THEN 'FAILED' ELSE 'PENDING' END,
					"lastErrorCode"='ORIGINAL_ARCHIVE_EXECUTION_LOST'
				FROM lost WHERE o."assetId"=lost."assetId"
				RETURNING o."assetId",o."archiveState",lost."eventId"
			)
			INSERT INTO outbox_event (id,"dedupeKey","eventType","aggregateType","aggregateId",payload)
			SELECT gen_random_uuid()::text,'provider-original-recovery:'||"assetId"||':'||"eventId",
				'MEDIA_OUTPUT_ARCHIVE','MEDIA_ASSET',"assetId",jsonb_build_object('assetId',"assetId")
			FROM changed WHERE "archiveState"='PENDING'
			ON CONFLICT ("dedupeKey") DO NOTHING`;
	});
}

/** Independent of job success. Never reopen provider submission or moderation. */
export async function recoverProviderOriginalArchives(database: PrismaClient) {
	const [due] = await getSnapshotReader(database).$queryRaw<
		Array<{ expired: boolean; guards: boolean; stranded: boolean }>
	>`
		SELECT EXISTS (${dueArchives.expired}) AS expired, EXISTS (${dueArchives.guards}) AS guards,
			EXISTS (${dueArchives.stranded}) AS stranded`;
	let recovered = 0;
	if (due?.expired) {
		const release = releaseArchives(Prisma.sql`
			${dueArchives.expired} ORDER BY o."leasedUntil",o."assetId" LIMIT 50 FOR UPDATE OF o SKIP LOCKED`);
		const [batch] = await getRequestSqlDatabase(database).$queryRaw<Array<{ count: number }>>`
			${release} SELECT count(*)::int AS count FROM released`;
		recovered += batch!.count;
	}
	if (due?.guards) {
		// The receiver may die between beginning the Outbox event and claiming storage.
		recovered += await getRequestSqlDatabase(database).$executeRaw`
			WITH stale AS (
				${dueArchives.guards} ORDER BY e."createdAt",e.id LIMIT 50 FOR UPDATE OF e SKIP LOCKED
			)
			UPDATE outbox_event e SET status='PENDING',"leaseOwner"=NULL,
				"leaseToken"=NULL,"leasedUntil"=NULL,"lastError"=NULL
			FROM stale WHERE e.id=stale.id`;
	}
	if (due?.stranded) recovered += await recoverLostArchives(database);
	return recovered;
}
