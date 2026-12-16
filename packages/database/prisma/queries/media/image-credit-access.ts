import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";

// Unique grant references make these joins at most one row per lot. The same
// ownership, expiry and refund rules drive the display and locked admission.
const paidEvidence = Prisma.sql`
	LEFT JOIN "credit_pack_fulfillment" pack ON pack."grantReferenceKey" = lot."grantReferenceKey"
	LEFT JOIN "billing_period" period ON period."grantReferenceKey" = lot."grantReferenceKey"
	LEFT JOIN "subscription" subscription ON subscription."id" = period."subscriptionId"`;
const spendable = (now?: Date) => Prisma.sql`
	lot."remainingAmount" > 0 AND (lot."expiresAt" IS NULL OR lot."expiresAt" > ${now ?? Prisma.sql`clock_timestamp()`})`;
const paid = Prisma.sql`
	((pack."ownerType" = 'USER' AND pack."ownerId" = account."ownerId"
		AND pack."status" IN ('FULFILLED', 'PARTIALLY_REFUNDED')
		AND pack."expiresAt" > clock_timestamp()
		AND pack."paidAmountMicros" > pack."refundedAmountMicros"
		AND pack."refundedAmountMicros" >= 0)
	OR (subscription."ownerType" = 'USER' AND subscription."ownerId" = account."ownerId"
		AND period."status" NOT IN ('PENDING', 'VOID', 'REFUNDED')
		AND period."paidAmount" > period."refundedAmount" AND period."refundedAmount" >= 0))`;

/** Model access only. Admission checks this again under the credit-account lock. */
export async function hasSpendablePurchasedImageCredits(
	ownerId: string,
	tx: SnapshotReader,
): Promise<boolean> {
	const [row] = await tx.$queryRaw<Array<{ hasPaidCredits: boolean }>>`
		SELECT EXISTS (
			SELECT 1 FROM "credit_account" account
			JOIN "credit_lot" lot ON lot."accountId" = account.id
			${paidEvidence}
			WHERE account."ownerType" = 'USER' AND account."ownerId" = ${ownerId}
				AND ${spendable()} AND ${paid}
		) AS "hasPaidCredits"`;
	return row?.hasPaidCredits === true;
}

export interface ImageCreditBalance {
	hasPaidCredits: boolean;
	spendableCredits: bigint;
	reservedCredits: bigint;
	creditDebt: bigint;
	version: number;
}

/** One row even before the first credit account exists. Never use this read to reserve funds. */
export function imageCreditBalanceSql(ownerId: string, now?: Date) {
	return Prisma.sql`
		SELECT MAX(account.id) AS "ownerAccountId",
			COALESCE(SUM(lot."remainingAmount"),0)::bigint AS "spendableCredits",
			COALESCE(BOOL_OR(${paid}),false) AS "hasPaidCredits",
			COALESCE(MAX(account."reservedCredits"),0) AS "reservedCredits",
			COALESCE(MAX(account."creditDebt"),0) AS "creditDebt",
			COALESCE(MAX(account.version),0) AS version
		FROM credit_account account
		LEFT JOIN credit_lot lot ON lot."accountId"=account.id AND ${spendable(now)}
		${paidEvidence}
		WHERE account."ownerType"='USER' AND account."ownerId"=${ownerId}`;
}
