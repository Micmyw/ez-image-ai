import { Prisma } from "#prisma-runtime-client";

import type { SqlExecutor } from "../../client";
import type {
	CreditReservation,
	GenerationJob,
	GenerationJobAsset,
	MediaAsset,
} from "../../generated/client";
import {
	latestAccessEvidence,
	reviewedAssetFields,
	withLatestDecision,
	type ReviewedAsset,
} from "./reviewed-asset";

type Binding = Pick<GenerationJobAsset, "assetId" | "assetChecksum">;
type Credit = Pick<CreditReservation, "accountId" | "amount">;
type Reservation<T = unknown> = { reservationId: null } | ({ reservationId: string } & Credit & T);
type Terms = Pick<
	GenerationJob,
	| "id"
	| "ownerId"
	| "ownerType"
	| "version"
	| "status"
	| "fundingSource"
	| "serviceClass"
	| "guestTrialId"
	| "failureCode"
	| "finalizationErrorCode"
	| "creditsReserved"
	| "pricingSnapshot"
>;

// Only identities. Never use this pre-lock snapshot to authorize a charge.
export async function discoverImageSettlement(jobId: string, tx: SqlExecutor) {
	const [row] = await tx.$queryRaw<
		Array<Reservation & { fundingSource: string; assets: Binding[] }>
	>`
		SELECT job."fundingSource", c."id" AS "reservationId", c."accountId", c."amount",
			COALESCE((SELECT jsonb_agg(jsonb_build_object('assetId', b."assetId", 'assetChecksum', b."assetChecksum"))
				FROM "generation_job_asset" b WHERE b."jobId" = job."id" AND b."role" = 'OUTPUT'), '[]') AS "assets"
		FROM "generation_job" job LEFT JOIN "credit_reservation" c ON c."jobId" = job."id"
		WHERE job."id" = ${jobId} AND job."executionEngine" = 'legacy'
			AND job."status" IN ('FINALIZING','CANCELED')
	`;
	return row;
}

export function readSettlementBindings(jobId: string, tx: SqlExecutor) {
	return tx.$queryRaw<Binding[]>`
		SELECT "assetId","assetChecksum" FROM "generation_job_asset"
		WHERE "jobId"=${jobId} AND role='OUTPUT'`;
}

// The same compare-and-swap closes both funding types. A repair of an
// already finalized reservation under SSI keeps the original job version.
export function writeImageSettlement(
	input: Pick<Terms, "id" | "version" | "fundingSource"> & {
		status: "SUCCEEDED" | "FAILED";
		failureCode: string | null;
		terminalAt: Date;
		advanceVersion: boolean;
	},
	tx: SqlExecutor,
) {
	return tx.$executeRaw`
		UPDATE "generation_job" SET status=${input.status}::"GenerationJobStatus",
			"failureCode"=${input.failureCode},"terminalAt"=${input.terminalAt},
			version=version+${input.advanceVersion ? 1 : 0},"updatedAt"=clock_timestamp()
		WHERE id=${input.id} AND "executionEngine"='legacy' AND status='FINALIZING'
			AND "fundingSource"=${input.fundingSource} AND version=${input.version}`;
}

// Read the frozen price once, even for many outputs. The second statement
// shares delivery's latest-decision projection and also includes rejections.
export async function readImageSettlement(jobId: string, tx: SqlExecutor) {
	const [row] = await tx.$queryRaw<
		Array<Terms & Reservation<{ reservationStatus: CreditReservation["status"] }>>
	>`
		SELECT job."id", job."ownerId", job."ownerType", job."version", job."status", job."fundingSource",
			job."serviceClass", job."guestTrialId", job."failureCode", job."finalizationErrorCode",
			job."creditsReserved", job."pricingSnapshot", c."id" AS "reservationId",
			c."accountId", c."amount", c."status" AS "reservationStatus"
		FROM "generation_job" job LEFT JOIN "credit_reservation" c ON c."jobId" = job."id"
		WHERE job."id" = ${jobId} AND job."executionEngine" = 'legacy'
			AND job."status" IN ('FINALIZING','CANCELED')
	`;
	if (!row) return null;
	const outputs = await tx.$queryRaw<
		Array<
			ReviewedAsset &
				Binding & { position: number } & Pick<
					MediaAsset,
					"width" | "height" | "verificationLastErrorCode"
				>
		>
	>(Prisma.sql`
		SELECT b."assetId", b."assetChecksum", b."position", asset."width", asset."height",
			asset."verificationLastErrorCode", ${reviewedAssetFields}
		FROM "generation_job_asset" b JOIN "media_asset" asset ON asset."id" = b."assetId"
		${latestAccessEvidence}
		WHERE b."jobId" = ${jobId} AND b."role" = 'OUTPUT'
	`);
	return {
		...row,
		reservation:
			row.reservationId === null
				? null
				: {
						id: row.reservationId,
						accountId: row.accountId,
						amount: row.amount,
						status: row.reservationStatus,
					},
		assets: outputs.map(({ assetId, assetChecksum, position, ...asset }) => ({
			assetId,
			assetChecksum,
			position,
			asset: withLatestDecision(asset),
		})),
	};
}
