import { VIDEO_EFFECT_RETAIL_PRICE_VERSION } from "@repo/config/video-effects";
import {
	HAPPYWAN_RETAIL_PRICE_VERSION,
	SEEDANCE_26_RETAIL_PRICE_VERSION,
	MAGI_RETAIL_PRICE_VERSION,
	VIDEO_ANNUAL_ELIGIBILITY_VERSION,
	VIDEO_RETAIL_PRICE_VERSION,
	type VideoRetailEligibility,
} from "@repo/config/video-pricing.server";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import {
	effectiveSubscriptionSql,
	findEffectivePaidSubscription,
	type PaidSubscription,
} from "./effective-subscription";
import { disabledCatalogKeysSql } from "./model-switches";
import type { MediaDatabaseClient } from "./types";

/** Public tools and uploads only need the matching stop keys, never private override rows. */
export async function readDisabledVideoKeys(keys: readonly string[], client: SnapshotReader) {
	const [row] = await client.$queryRaw<{ disabled: string[] }[]>`
		SELECT ${disabledCatalogKeysSql(keys)} AS disabled`;
	if (!row) throw new Error("VIDEO_CATALOG_UNAVAILABLE");
	return new Set(row.disabled);
}

/** Only the link and catalog share this read. Admission still checks eligibility under lock. */
export async function readVideoCatalogEligibility(
	{
		ownerId,
		catalogKeys,
		checkEligibility,
	}: { ownerId: string; catalogKeys: readonly string[]; checkEligibility: boolean },
	client: SnapshotReader,
	now = new Date(),
) {
	if (!checkEligibility && !catalogKeys.length)
		return { disabledKeys: new Set<string>(), eligibility: undefined };
	const subscription = checkEligibility
		? Prisma.sql`LEFT JOIN (${effectiveSubscriptionSql({ ownerId, ownerType: "USER", now })}) paid ON true`
		: Prisma.empty;
	const [row] = await client.$queryRaw<
		({ disabledKeys: string[] } & (PaidSubscription | { id: null }))[]
	>`
		SELECT ${disabledCatalogKeysSql(catalogKeys)} AS "disabledKeys", ${checkEligibility ? Prisma.sql`paid.*` : Prisma.sql`NULL::text AS id`}
		FROM (VALUES (1)) anchor(n) ${subscription}`;
	if (!row) throw new Error("VIDEO_CATALOG_UNAVAILABLE");
	return {
		disabledKeys: new Set(row.disabledKeys),
		eligibility: checkEligibility
			? videoEligibility(ownerId, row.id === null ? null : row, now)
			: undefined,
	};
}

export async function resolveVideoRetailEligibility(
	ownerId: string,
	client: SnapshotReader,
	now = new Date(),
): Promise<VideoRetailEligibility> {
	const subscription = await findEffectivePaidSubscription(
		{ ownerType: "USER", ownerId, now },
		client,
	);
	return videoEligibility(ownerId, subscription, now);
}

/** Cadence comes only from the effective, paid server subscription, never a checkout or UI plan. */
export function videoEligibility(
	ownerId: string,
	subscription: PaidSubscription | null,
	now: Date,
): VideoRetailEligibility {
	const standard: VideoRetailEligibility = {
		version: VIDEO_ANNUAL_ELIGIBILITY_VERSION,
		ownerId,
		audience: "standard",
		subscriptionId: null,
		planKey: null,
		validUntil: null,
	};
	if (
		!subscription ||
		subscription.ownerType !== "USER" ||
		subscription.ownerId !== ownerId ||
		subscription.plan.productKind !== "PLAN"
	)
		return standard;
	const metadata = subscription.plan.metadata;
	if (
		!metadata ||
		typeof metadata !== "object" ||
		Array.isArray(metadata) ||
		metadata.interval !== "year"
	)
		return standard;
	const planKey = metadata.planId;
	if (planKey !== "creator" && planKey !== "ultimate" && planKey !== "studio") return standard;
	const end =
		subscription.status === "PAST_DUE" ? subscription.graceEndsAt : subscription.currentPeriodEnd;
	if (!end || end <= now) return standard;
	return {
		...standard,
		audience: "annual",
		subscriptionId: subscription.id,
		planKey,
		validUntil: end.toISOString(),
	};
}

/** Run again at admission after the credit-account lock, sharing the refund serialization boundary. */
export async function assertVideoRetailEligibility(
	ownerId: string,
	details: unknown,
	client: MediaDatabaseClient,
	now: Date,
): Promise<void> {
	if (!details || typeof details !== "object" || !("retail" in details)) return;
	const retail = details.retail;
	if (
		!retail ||
		typeof retail !== "object" ||
		!("version" in retail) ||
		(retail.version !== VIDEO_RETAIL_PRICE_VERSION &&
			retail.version !== SEEDANCE_26_RETAIL_PRICE_VERSION &&
			retail.version !== HAPPYWAN_RETAIL_PRICE_VERSION &&
			retail.version !== MAGI_RETAIL_PRICE_VERSION &&
			retail.version !== VIDEO_EFFECT_RETAIL_PRICE_VERSION) ||
		!("eligibility" in retail)
	)
		throw new Error("PRICE_CHANGED");
	const proof = retail.eligibility;
	if (!proof || typeof proof !== "object") throw new Error("PRICE_CHANGED");
	const current = await resolveVideoRetailEligibility(ownerId, client, now);
	if (
		Object.entries(current).some(
			([key, value]) => (proof as Record<string, unknown>)[key] !== value,
		)
	)
		throw new Error("PRICE_CHANGED");
	if (
		!("display" in retail) ||
		!retail.display ||
		typeof retail.display !== "object" ||
		!("audience" in retail.display) ||
		retail.display.audience !== current.audience
	)
		throw new Error("PRICE_CHANGED");
}
