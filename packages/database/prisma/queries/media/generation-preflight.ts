import type { TemporaryReference } from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import { effectivePlanSql, type PaidPlan } from "./effective-subscription";
import type { LedgerReplayRow } from "./idempotency";
import { imageCreditBalanceSql } from "./image-credit-access";
import { loginBonusReceiptJoin, matchesLoginBonusReceipt } from "./login-bonus";
import { approvedReferencePairSql } from "./reference-pair";
import { reservedStorageBytesSql } from "./storage-quota";
import type { TemporaryReferenceVerificationProfile } from "./temporary-references";

interface GenerationPreflight extends GenerationPolicy {
	spendableCredits: bigint;
	hasPaidCredits: boolean;
	creditDebt: bigint;
	mimeType: string | null;
	byteSize: bigint | null;
	width: number | null;
	height: number | null;
	referenceMimeType: string | null;
	referenceByteSize: bigint | null;
	referenceWidth: number | null;
	referenceHeight: number | null;
}

interface GenerationPolicy {
	dailyCostMicros: bigint;
	storageUsageBytes: bigint;
	paidPlan: PaidPlan | null;
	disabled: boolean;
}

interface PolicyRequest {
	ownerType: "USER" | "ORGANIZATION";
	ownerId: string;
	now: Date;
	checkDailyCost: boolean;
	checkProduct?: string;
}

/** Select just the two switches that can disable this request. */
export function generationDisabledSql(productKey: string) {
	return Prisma.sql`EXISTS (SELECT 1 FROM runtime_config_override
		WHERE active AND value='false'::jsonb AND "configKey" IN ('media.generation.enabled',${`media.model.${productKey}.enabled`}))`;
}

// Scope the daily budget to accepted jobs, including a quote prepared before
// midnight and accepted after it. Unmetered accounts do not scan reservations.
function policySql(input: PolicyRequest, at: Prisma.Sql) {
	const { ownerId, ownerType, checkProduct } = input;
	const day = new Date(input.now);
	day.setUTCHours(0, 0, 0, 0);
	return Prisma.sql`
		WITH selected AS MATERIALIZED (SELECT ${effectivePlanSql({ ownerType, ownerId, now: at })} AS "paidPlan")
		SELECT "paidPlan",
			CASE WHEN "paidPlan" IS NULL THEN (
				SELECT ${reservedStorageBytesSql(at)} FROM storage_usage_reservation r
				WHERE r."ownerType"=${ownerType}::"OwnerType" AND r."ownerId"=${ownerId}
					AND r.status IN ('ACTIVE','COMMITTED')
			) ELSE 0::bigint END AS "storageUsageBytes",
			${
				input.checkDailyCost
					? Prisma.sql`(SELECT COALESCE(SUM(q."costMicros"),0)::bigint
				FROM generation_job j JOIN generation_quote q ON j."quoteId"=q.id
				WHERE j."ownerType"=${ownerType}::"OwnerType" AND j."ownerId"=${ownerId} AND j."createdAt">=${day})`
					: Prisma.sql`0::bigint`
			} AS "dailyCostMicros",
			${checkProduct ? generationDisabledSql(checkProduct) : Prisma.sql`false`} AS disabled
		FROM selected`;
}

// Always a new statement after the storage and (when configured) budget locks.
// statement_timestamp is constant across the query but never predates a lock wait.
export async function readCurrentGenerationPolicy(input: PolicyRequest, tx: SnapshotReader) {
	const [policy] = await tx.$queryRaw<
		GenerationPolicy[]
	>`${policySql(input, Prisma.sql`statement_timestamp()`)}`;
	if (!policy) throw new Error("GENERATION_POLICY_UNAVAILABLE");
	return policy;
}

/** Read-only owner facts for prompt review. No access grant, quote or reservation
 * is created here. The admission transaction rechecks the live policy and funds. */
export async function readGenerationPreflight(
	input: {
		ownerId: string;
		now: Date;
		checkDailyCost: boolean;
		imagePass: boolean;
		loginBonusBelow?: bigint;
		checkProduct?: string;
		sourceAssetId?: string;
		referenceAssetId?: string;
		temporaryReference?: TemporaryReference;
		referenceTemporary?: TemporaryReference;
		verification?: TemporaryReferenceVerificationProfile;
	},
	client: SnapshotReader,
) {
	const { ownerId, now, sourceAssetId } = input;
	const pair =
		input.referenceAssetId === undefined
			? null
			: approvedReferencePairSql({ ...input, referenceAssetId: input.referenceAssetId });
	// Never join owner totals to one another. A second lot, asset or prior job
	// must not multiply the amount of another aggregate.
	const funds = input.imagePass
		? Prisma.sql`SELECT 0::bigint AS "spendableCredits", false AS "hasPaidCredits",
				COALESCE(MAX("creditDebt"),0) AS "creditDebt" FROM credit_account
				WHERE "ownerType"='USER' AND "ownerId"=${ownerId}`
		: imageCreditBalanceSql(ownerId, now);
	const below = input.imagePass ? undefined : input.loginBonusBelow;
	const [row] = await client.$queryRaw<
		(GenerationPreflight & (LedgerReplayRow | { id: null }))[]
	>(Prisma.sql`
		SELECT credits."spendableCredits", credits."creditDebt", credits."hasPaidCredits",
			${below === undefined ? Prisma.sql`NULL::text AS id` : Prisma.sql`receipt.*`},
			policy.*,
			${sourceAssetId ? Prisma.sql`asset."mimeType", asset."byteSize"` : Prisma.sql`NULL AS "mimeType", NULL::bigint AS "byteSize"`}
			${
				pair
					? Prisma.sql`, asset.width, asset.height, guide."mimeType" AS "referenceMimeType",
				guide."byteSize" AS "referenceByteSize", guide.width AS "referenceWidth",
				guide.height AS "referenceHeight"`
					: Prisma.empty
			}
		FROM (${funds}) credits
		${below === undefined ? Prisma.empty : loginBonusReceiptJoin(ownerId, below)}
		CROSS JOIN (${policySql({ ...input, ownerType: "USER" }, Prisma.sql`${now}`)}) policy
		${
			pair
				? Prisma.sql`LEFT JOIN (${pair.source}) asset ON true LEFT JOIN (${pair.reference}) guide ON true`
				: sourceAssetId
					? Prisma.sql`LEFT JOIN media_asset asset ON asset.id=${sourceAssetId}
			AND asset."ownerType"='USER' AND asset."ownerId"=${ownerId} AND asset.status='READY'
			AND asset."deletedAt" IS NULL AND (asset."deleteAfter" IS NULL OR asset."deleteAfter" > ${now})`
					: Prisma.empty
		}`);
	if (!row) throw new Error("GENERATION_PREFLIGHT_UNAVAILABLE");
	return {
		spendableCredits: row.spendableCredits,
		hasPaidCredits: row.hasPaidCredits,
		creditDebt: row.creditDebt,
		needsLoginBonus:
			below !== undefined &&
			row.spendableCredits < below &&
			(!row.id || !matchesLoginBonusReceipt(row, ownerId)),
		disabled: row.disabled,
		paidPlan: row.paidPlan,
		storageUsageBytes: row.storageUsageBytes,
		dailyCostMicros: row.dailyCostMicros,
		mimeType: row.mimeType,
		byteSize: row.byteSize,
		width: row.width ?? null,
		height: row.height ?? null,
		referenceMimeType: row.referenceMimeType ?? null,
		referenceByteSize: row.referenceByteSize ?? null,
		referenceWidth: row.referenceWidth ?? null,
		referenceHeight: row.referenceHeight ?? null,
	};
}
