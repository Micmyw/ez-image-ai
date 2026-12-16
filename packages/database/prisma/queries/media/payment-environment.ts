import { IMAGE_PASS_PAYPAL_SKU, type ImagePassBillingPlan } from "@repo/config/image-pass.server";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import type { BillingPlan } from "../../generated/client";
import type { MediaDatabaseClient } from "./types";

// Both entry points use a fresh snapshot. MIN(provider) reads the first entry
// in the partial index of non-live events. With few distinct plans, EXISTS
// can scan every payment for each unused plan. Seek the first key >= p.id
// and accept only an exact match. A higher key or no key cannot match.
const contaminated = Prisma.sql`(
			(SELECT min(e."provider") FROM "payment_event" e WHERE
				(e."provider" = 'paypal' AND e."providerEnvironment" IS DISTINCT FROM 'live') OR
				(e."provider" = 'waffo' AND e."providerEnvironment" IS DISTINCT FROM 'prod')) IS NOT NULL
			OR EXISTS (SELECT 1 FROM "billing_plan" p WHERE
				((p."provider" = 'paypal' AND p."metadata"->>'providerEnvironment' IS DISTINCT FROM 'live') OR
				 (p."provider" = 'waffo' AND p."metadata"->>'providerEnvironment' IS DISTINCT FROM 'prod'))
				AND (p.id = (SELECT min(s."planId") FROM "subscription" s WHERE s."planId" >= p.id) OR
					 p.id = (SELECT min(c."billingPlanId") FROM "payment_checkout_intent" c WHERE c."billingPlanId" >= p.id)))
		)`;

export async function assertLiveBillingDataIsolation(client: MediaDatabaseClient) {
	const rows = await client.$queryRaw<Array<{ contaminated: boolean }>>`
		SELECT ${contaminated} AS "contaminated"`;
	if (rows[0]?.contaminated !== false) throw new Error("BILLING_TEST_DATA_ISOLATION_REQUIRED");
}

// Read only the configured provider/price pairs for the visible selection.
export async function readCheckoutPlans(
	reader: SnapshotReader,
	pairs: { provider: string; priceId: string }[],
) {
	if (!pairs.length) return [];
	return reader.$queryRaw<Omit<BillingPlan, "createdAt" | "updatedAt">[]>`
		SELECT id, provider, "providerPriceId", "productKind", active, version, name,
			"creditsPerPeriod", "priceMicros", currency, metadata
		FROM billing_plan
		WHERE active AND (provider, "providerPriceId") IN (
			SELECT * FROM unnest(${pairs.map((p) => p.provider)}::text[], ${pairs.map((p) => p.priceId)}::text[])
		)`;
}

/** Public display only. Return the active offer and enforce live isolation in one snapshot. */
export async function readImagePassOfferPlan(reader: SnapshotReader, requireIsolation: boolean) {
	const [plan] = await reader.$queryRaw<
		Array<
			Omit<ImagePassBillingPlan, "priceMicros" | "creditsPerPeriod"> & {
				priceMicros: string;
				creditsPerPeriod: string;
			}
		>
	>(Prisma.sql`
		SELECT provider, "providerPriceId", "productKind", name, currency,
			"creditsPerPeriod"::text, "priceMicros"::text,
			jsonb_build_object('imagePassOfferSnapshot',metadata->'imagePassOfferSnapshot',
				'providerEnvironment',metadata->'providerEnvironment') AS metadata
		FROM billing_plan
		WHERE provider='paypal' AND "providerPriceId"=${IMAGE_PASS_PAYPAL_SKU} AND active
		${requireIsolation ? Prisma.sql`AND ${contaminated} IS FALSE` : Prisma.empty}`);
	return plan
		? {
				...plan,
				priceMicros: BigInt(plan.priceMicros),
				creditsPerPeriod: BigInt(plan.creditsPerPeriod),
			}
		: null;
}
