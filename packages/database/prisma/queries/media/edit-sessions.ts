import {
	EZPIC_PRODUCT_KEYS,
	LEGACY_EZPIC_PRODUCT_KEYS,
	isPermittedModerationEvidence,
} from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader, SqlExecutor } from "../../client";
import type { GenerationJob, ImageEditSession } from "../../generated/client";
import {
	approvedAssetSql,
	assetPromptAllowedSql,
	type MediaAssetVerificationBoundary,
} from "./assets";
import { imageEditSelection } from "./job-history";
import { latestEvidence } from "./reviewed-asset";

const IMAGE_EDIT_PRODUCT_KEYS = [...EZPIC_PRODUCT_KEYS, ...LEGACY_EZPIC_PRODUCT_KEYS];

interface EditSessionOwnerInput {
	ownerType: "USER" | "ORGANIZATION";
	ownerId: string;
}

type Session = Pick<ImageEditSession, "id" | "rootAssetId" | "title" | "createdAt" | "updatedAt">;
type EditVersion = Pick<
	GenerationJob,
	"id" | "parentJobId" | "status" | "inputSnapshot" | "fundingSource"
> & {
	productKey: (typeof IMAGE_EDIT_PRODUCT_KEYS)[number];
	createdAt: string;
	credits: string;
	outputId: string | null;
	mimeType: string | null;
	deleted: boolean;
};

const editSessionFields = Prisma.sql`s.id, s."rootAssetId", s.title, s."createdAt", s."updatedAt"`;
const sessionEdit = Prisma.sql`job."editSessionId"=s.id AND job."ownerId"=s."ownerId" AND job."ownerType"=s."ownerType"
	AND job."executionEngine"='legacy' AND job."productKey"=ANY(${IMAGE_EDIT_PRODUCT_KEYS}::text[])
	AND job."inputSnapshot"->>'kind'='image-to-image'`;

export async function listImageEditSessionsForOwner(
	input: EditSessionOwnerInput & { take?: number; cursor?: { updatedAt: Date; id: string } },
	client: SnapshotReader,
) {
	const take = Math.min(Math.max(input.take ?? 20, 1), 100);
	const { cursor } = input;
	const rows = await client.$queryRaw<(Session & { versionCount: number })[]>`
		SELECT ${editSessionFields},
			(SELECT count(*)::int FROM generation_job job WHERE ${sessionEdit}) AS "versionCount"
		FROM image_edit_session s
		WHERE s."ownerType"=${input.ownerType}::"OwnerType" AND s."ownerId"=${input.ownerId}
			${cursor ? Prisma.sql`AND (s."updatedAt",s.id)<(${cursor.updatedAt},${cursor.id})` : Prisma.empty}
		ORDER BY s."updatedAt" DESC, s.id DESC LIMIT ${take + 1}`;
	return { items: rows.slice(0, take), hasMore: rows.length > take };
}

export async function getImageEditSessionForOwner(
	input: EditSessionOwnerInput & {
		sessionId: string;
		verification: MediaAssetVerificationBoundary;
	},
	client: SnapshotReader,
) {
	// Select the first output before checking ownership and evidence. An invalid
	// binding must never shift a later output into the first result's place.
	const [session] = await client.$queryRaw<(Session & { jobs: EditVersion[] })[]>`
		SELECT ${editSessionFields}, COALESCE((
			SELECT json_agg(json_build_object(
				'id',job.id, 'parentJobId',job."parentJobId", 'productKey',job."productKey",
				'status',job.status, 'credits',job."creditsReserved"::text, 'fundingSource',job."fundingSource",
				'createdAt',job."createdAt", 'inputSnapshot',${imageEditSelection},
				'deleted',asset."deletedAt" IS NOT NULL OR asset.status IS NOT DISTINCT FROM 'DELETED',
				'mimeType',asset."mimeType",
				'outputId',CASE WHEN asset."mimeType" LIKE 'image/%' AND binding."assetChecksum"=asset.checksum
					AND ${approvedAssetSql(input.verification, Prisma.sql`statement_timestamp()`)} AND ${assetPromptAllowedSql}
					THEN asset.id END
			) ORDER BY job."createdAt", job.id)
			FROM generation_job job
			LEFT JOIN LATERAL (
				SELECT b."assetId", b."assetChecksum" FROM generation_job_asset b
				WHERE b."jobId"=job.id AND b.role='OUTPUT' ORDER BY b.position, b.id LIMIT 1
			) binding ON TRUE
			LEFT JOIN media_asset asset ON asset.id=binding."assetId" AND asset.kind='OUTPUT'
				AND asset."ownerType"=s."ownerType" AND asset."ownerId"=s."ownerId" AND asset."verificationEngine"='legacy'
			${latestEvidence}
			WHERE ${sessionEdit}
		),'[]'::json) AS jobs
		FROM image_edit_session s WHERE s.id=${input.sessionId}
			AND s."ownerType"=${input.ownerType}::"OwnerType" AND s."ownerId"=${input.ownerId}`;
	return session ?? null;
}

export async function renameImageEditSessionForOwner(
	input: EditSessionOwnerInput & { sessionId: string; title: string },
	client: SqlExecutor,
) {
	const [session] = await client.$queryRaw<Pick<Session, "id" | "title" | "updatedAt">[]>`
		UPDATE image_edit_session SET title=${input.title}, "updatedAt"=clock_timestamp()
		WHERE id=${input.sessionId} AND "ownerType"=${input.ownerType}::"OwnerType" AND "ownerId"=${input.ownerId}
		RETURNING id,title,"updatedAt"`;
	return session ?? null;
}

export async function findEligibleImageEditParentForOwner(
	input: EditSessionOwnerInput & { parentJobId: string; sourceAssetId: string },
	client: SnapshotReader,
) {
	// Both preparation and the locked admission use this owner-scoped projection.
	const [parent] = await client.$queryRaw<
		Array<{
			editSessionId: string;
			mimeType: string;
			status: string;
		}>
	>`
        SELECT j."editSessionId",a."mimeType",r.status::text
        FROM generation_job j
        JOIN image_edit_session s ON s.id=j."editSessionId" AND s."ownerType"=j."ownerType" AND s."ownerId"=j."ownerId"
        JOIN generation_job_asset b ON b."jobId"=j.id AND b.role='OUTPUT' AND b."assetId"=${input.sourceAssetId}
        JOIN media_asset a ON a.id=b."assetId" AND a."ownerType"=j."ownerType" AND a."ownerId"=j."ownerId"
        JOIN LATERAL (
            SELECT status FROM asset_moderation_result WHERE "assetId"=a.id
                AND "verificationGeneration"=a."verificationGeneration"
            ORDER BY "attemptNumber" DESC, "createdAt" DESC LIMIT 1
        ) r ON true
        WHERE j.id=${input.parentJobId} AND j."ownerType"=${input.ownerType}::"OwnerType" AND j."ownerId"=${input.ownerId}
            AND j.status IN ('SUCCEEDED','FINALIZING','PROVIDER_PENDING','PROVIDER_RUNNING')
            AND j."executionEngine"='legacy' AND j."productKey"=ANY(${IMAGE_EDIT_PRODUCT_KEYS}::text[])
            AND a.kind='OUTPUT' AND a."verificationEngine"='legacy' AND b."assetChecksum"=a.checksum
            AND a.status='READY' AND a."deletedAt" IS NULL AND (a."deleteAfter" IS NULL OR a."deleteAfter">clock_timestamp())`;
	if (
		!parent?.editSessionId ||
		!["image/jpeg", "image/png", "image/webp"].includes(parent.mimeType) ||
		!isPermittedModerationEvidence(parent)
	)
		return null;
	return {
		editSessionId: parent.editSessionId,
		parentJobId: input.parentJobId,
		sourceAssetId: input.sourceAssetId,
	};
}
