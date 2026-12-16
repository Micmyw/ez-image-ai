import type { z } from "zod";

import { Prisma as Sql } from "#prisma-runtime-client";

import { db, type SnapshotReader } from "../client";
import type { Prisma, Purchase, Subscription } from "../generated/client";
import type { PurchaseSchema } from "../zod";
import { effectiveSubscriptionSql } from "./media/effective-subscription";

export type CustomerPurchase = Omit<Purchase, "attribution"> & {
	mediaSubscription:
		| (Pick<Subscription, "ownerType" | "ownerId" | "status" | "provider" | "cancelAtPeriodEnd"> & {
				effective: boolean;
				currentPeriodEnd: string | null;
				cancellationRequested: boolean;
				renewalDisabled: boolean;
				cancellationFailed: boolean;
				refundTerminationRequested: boolean;
				refundTerminated: boolean;
				refundTerminationFailed: boolean;
				plan: { provider: string; priceMicros: string; currency: string; metadata: unknown };
		  })
		| null;
};

/** The editor's plan badge and billing panel need a consistent snapshot. Never
 * read attribution, internal error messages or the provider's raw payload. */
export function readPurchasesForOwner(
	owner: { ownerId: string; ownerType: "USER" | "ORGANIZATION" },
	reader: SnapshotReader,
) {
	const scope =
		owner.ownerType === "USER"
			? Sql.sql`p."userId"=${owner.ownerId} AND p."organizationId" IS NULL`
			: Sql.sql`p."organizationId"=${owner.ownerId} AND p."userId" IS NULL`;
	return reader.$queryRaw<CustomerPurchase[]>`
		SELECT p.id, p."organizationId", p."userId", p.type::text, p."productKind"::text,
			p.provider, p."customerId", p."subscriptionId", p."priceId", p.status, p."createdAt", p."updatedAt",
			CASE WHEN plan.id IS NOT NULL THEN json_build_object(
				'ownerType', s."ownerType", 'ownerId', s."ownerId", 'provider', s.provider, 'status', s.status,
				'effective', COALESCE(s.id=(SELECT id FROM (${effectiveSubscriptionSql(owner)}) effective),false),
				'cancelAtPeriodEnd', s."cancelAtPeriodEnd", 'currentPeriodEnd', s."currentPeriodEnd",
				'cancellationRequested', s."cancellationRequestedAt" IS NOT NULL,
				'renewalDisabled', s."renewalDisabledAt" IS NOT NULL,
				'cancellationFailed', COALESCE(s."cancellationError"<>'',false),
				'refundTerminationRequested', s."refundTerminationRequestedAt" IS NOT NULL,
				'refundTerminated', s."refundTerminatedAt" IS NOT NULL,
				'refundTerminationFailed', COALESCE(s."refundTerminationError"<>'',false),
				'plan',json_build_object('provider',plan.provider,'priceMicros',plan."priceMicros"::text,
					'currency',plan.currency,'metadata',json_build_object(
						'planId',plan.metadata->'planId','interval',plan.metadata->'interval'))
			) END AS "mediaSubscription"
		FROM purchase p
		LEFT JOIN subscription s ON p."productKind"='PLAN' AND p.type='SUBSCRIPTION'
			AND s."purchaseId"=p.id AND s."ownerType"=${owner.ownerType}::"OwnerType"
			AND s."ownerId"=${owner.ownerId} AND s.provider=p.provider
		LEFT JOIN billing_plan plan ON plan.id=s."planId" AND plan.provider=p.provider
		WHERE ${scope}`;
}

export async function getPurchaseById(id: string) {
	return db.purchase.findUnique({
		where: { id },
	});
}

// Deletion hooks need only the provider subscription references.
const subscriptionReference = { type: true, provider: true, subscriptionId: true } as const;

export async function getPurchasesByOrganizationId(organizationId: string) {
	return db.purchase.findMany({ where: { organizationId }, select: subscriptionReference });
}

export async function getPurchasesByUserId(userId: string) {
	return db.purchase.findMany({ where: { userId }, select: subscriptionReference });
}

export async function getPurchaseBySubscriptionId(subscriptionId: string, provider = "stripe") {
	return db.purchase.findFirst({
		where: {
			provider,
			subscriptionId,
		},
	});
}

export async function createPurchase(
	purchase: Omit<
		z.infer<typeof PurchaseSchema>,
		"id" | "createdAt" | "updatedAt" | "provider" | "productKind" | "attribution"
	> & {
		provider?: string;
		productKind?: "PLAN" | "CREDIT_PACK";
		attribution?: Prisma.InputJsonValue;
	},
) {
	const created = await db.purchase.create({
		data: {
			...purchase,
			provider: purchase.provider ?? "stripe",
			productKind: purchase.productKind ?? "PLAN",
		},
	});

	return getPurchaseById(created.id);
}

export async function updatePurchase(
	purchase: Partial<Omit<z.infer<typeof PurchaseSchema>, "createdAt" | "updatedAt">> & {
		id: string;
	},
) {
	// Only trusted fulfillment creates attribution; subsequent status edits retain it.
	const { attribution: _attribution, ...mutablePurchase } = purchase;
	const updated = await db.purchase.update({
		where: {
			id: purchase.id,
		},
		data: mutablePurchase,
	});

	return getPurchaseById(updated.id);
}

export async function deletePurchaseBySubscriptionId(subscriptionId: string, provider = "stripe") {
	await db.purchase.delete({
		where: { provider_subscriptionId: { provider, subscriptionId } },
	});
}
