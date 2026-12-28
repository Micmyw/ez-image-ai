import {
	EZPIC_PRODUCT_KEYS,
	getPlanEntitlement,
	PUBLIC_CREDIT_PACKS,
	type PaidPlanId,
} from "@repo/config/client";
import type { VideoModelDefinition } from "@repo/config/video-models";

export type PlanVideoGroup = {
	family: VideoModelDefinition["family"];
	models: readonly string[];
};

const packBonus = PUBLIC_CREDIT_PACKS[0]?.subscriberBonusPercent;
export const sharedPackBonus =
	packBonus && PUBLIC_CREDIT_PACKS.every((pack) => pack.subscriberBonusPercent === packBonus)
		? packBonus
		: null;

const imageFamilies = [
	["GPT Image", "image-gpt-image"],
	["Nano Banana", "image-nano-banana"],
	["MiniMax", "image-minimax"],
	["Seedream", "image-seedream"],
] as const;

export function planImageAccess(planId: PaidPlanId) {
	const plan = getPlanEntitlement(planId);
	const allowed = EZPIC_PRODUCT_KEYS.filter((key) => plan.allowedProducts.includes(key));
	const groups = imageFamilies.flatMap(([family, prefix]) => {
		const keys = allowed.filter((key) => key.startsWith(prefix));
		return keys.length ? [{ family, keys }] : [];
	});
	return { groups, includesAll: allowed.length === EZPIC_PRODUCT_KEYS.length };
}
