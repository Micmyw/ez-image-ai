import type { ImageSkuKey } from "@repo/config";
import { db, getSnapshotReader } from "@repo/database/client";
import { loadImageAdminTestSkuKeys } from "@repo/database/media-image-admin-test-access";
import { getImageFundingBalance } from "@repo/database/media-image-passes";
import { canReceiveNewFreeAllowance } from "@repo/utils/free-eligibility";

import { grantMissingLoginBonus } from "./free-plan-credits";
import { resolvePlanAccess } from "./plan-entitlement";

// The editor can hydrate a complete account without a second authenticated
// request. Rendering a document must never issue credits, even on prefetch.
export async function readCreditAccount(
	user: { id: string; role?: string | null },
	source: "editor" | "api",
	videoKeys?: readonly string[],
) {
	const reader = getSnapshotReader();
	let balance = await getImageFundingBalance(user.id, reader, {
		checkLoginBonus: canReceiveNewFreeAllowance(),
		editor: source === "editor",
		...(source === "editor" && videoKeys?.length && { videoKeys }),
	});
	if (balance.needsLoginBonus && source === "api") {
		await grantMissingLoginBonus(user.id);
		balance = await getImageFundingBalance(user.id, reader);
	}
	const planAccess = resolvePlanAccess(balance.paidPlan);
	const adminTestSkuKeys: ImageSkuKey[] =
		user.role === "admin" ? await loadImageAdminTestSkuKeys(user.id, db) : [];
	return {
		needsLoginBonus: balance.needsLoginBonus,
		navigation: balance.navigation,
		video: balance.video,
		account: {
			hasPaidImageAccess: planAccess.hasEffectivePaidSubscription || balance.hasPaidCredits,
			adminTestSkuKeys,
			spendableCredits: balance.spendableCredits.toString(),
			reservedCredits: balance.reservedCredits.toString(),
			creditDebt: balance.creditDebt.toString(),
			version: balance.version,
			imagePass: balance.imagePass,
			maximumInputBytes: planAccess.entitlement.maximumInputBytes,
		},
	};
}
