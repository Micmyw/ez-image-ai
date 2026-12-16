import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import type { BillingPlan, Subscription } from "../../generated/client";

export interface FindEffectivePaidSubscriptionInput {
	ownerType: "USER" | "ORGANIZATION";
	ownerId: string;
	now?: Date;
}

export type PaidPlan = Pick<BillingPlan, "metadata" | "name" | "productKind">;
export type PaidSubscription = Pick<
	Subscription,
	"id" | "ownerType" | "ownerId" | "status" | "graceEndsAt" | "currentPeriodEnd"
> & { plan: PaidPlan };

// One statement and one instant for the subscription, its plan and its payments.
// Grace follows the latest paid period, never an older one after a full refund.
// A Stripe annual invoice repeats the amount across monthly grants. Only the
// first projection may carry a refund. Compare money across the entire invoice,
// including voided projections, even when the current grant looks unrefunded.
type PlanQuery = Omit<FindEffectivePaidSubscriptionInput, "now"> & { now?: Date | Prisma.Sql };

export function effectiveSubscriptionSql({ ownerId, ownerType, now = new Date() }: PlanQuery) {
	return Prisma.sql`
		SELECT s.id, s."ownerType"::text, s."ownerId", s.status::text, s."graceEndsAt", s."currentPeriodEnd",
			jsonb_build_object('metadata',p.metadata,'name',p.name,'productKind',p."productKind") AS plan
		FROM subscription s JOIN billing_plan p ON p.id=s."planId"
		CROSS JOIN LATERAL (
			SELECT "paidAmount","refundedAmount","providerInvoiceId" FROM billing_period
			WHERE "subscriptionId"=s.id AND "startsAt"<=${now} AND "paidAmount">0 AND status<>'VOID'
			ORDER BY "startsAt" DESC LIMIT 1
		) latest
		WHERE s."ownerType"=${ownerType}::"OwnerType" AND s."ownerId"=${ownerId}
			AND s."refundTerminationRequestedAt" IS NULL
			AND (
				(s.status IN ('ACTIVE','CANCELED') AND s."currentPeriodStart"<=${now} AND s."currentPeriodEnd">${now}
					AND EXISTS (SELECT 1 FROM billing_period b WHERE b."subscriptionId"=s.id
						AND b."startsAt"<=${now} AND b."endsAt">${now}
						AND b."paidAmount">0 AND b."refundedAmount"<b."paidAmount" AND b.status<>'VOID'))
				OR (s.status='PAST_DUE' AND s."graceEndsAt">${now})
			)
			AND CASE
				WHEN s.provider='stripe' AND NULLIF(latest."providerInvoiceId",'') IS NOT NULL THEN (
					SELECT MIN("paidAmount")>MAX("refundedAmount") FROM billing_period
					WHERE "subscriptionId"=s.id AND "providerInvoiceId"=latest."providerInvoiceId"
				)
				WHEN s.provider='stripe' OR s.status='PAST_DUE' THEN latest."paidAmount">latest."refundedAmount"
				ELSE true
			END
		ORDER BY s."updatedAt" DESC, s.id DESC LIMIT 1`;
}

export function effectivePlanSql(input: PlanQuery) {
	return Prisma.sql`(SELECT plan FROM (${effectiveSubscriptionSql(input)}) effective)`;
}

export async function findEffectivePaidSubscription(
	input: FindEffectivePaidSubscriptionInput,
	client: SnapshotReader,
): Promise<PaidSubscription | null> {
	const [subscription] = await client.$queryRaw<
		PaidSubscription[]
	>`${effectiveSubscriptionSql(input)}`;
	return subscription ?? null;
}
