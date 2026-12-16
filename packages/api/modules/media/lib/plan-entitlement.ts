import { resolvePlanEntitlement } from "@repo/config";
import { db } from "@repo/database/client";
import { findEffectivePaidSubscription } from "@repo/database/media-effective-subscription";

interface LoadUserPlanEntitlementOptions {
	now?: Date;
	client?: Parameters<typeof findEffectivePaidSubscription>[1];
}

export async function loadUserPlanEntitlement(
	userId: string,
	options: LoadUserPlanEntitlementOptions = {},
) {
	const subscription = await findEffectivePaidSubscription(
		{ ownerType: "USER", ownerId: userId, now: options.now },
		options.client ?? db,
	);
	return resolvePlanEntitlement(subscription?.plan.metadata, subscription?.plan.name);
}

export function resolvePlanAccess(plan: { metadata: unknown; name: string } | null) {
	return {
		entitlement: resolvePlanEntitlement(plan?.metadata, plan?.name),
		hasEffectivePaidSubscription: Boolean(plan),
	};
}
