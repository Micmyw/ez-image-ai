import { GUEST_TRIAL_MODELS, isGuestTrialModel } from "@repo/config/guest-trial";

import type { GuestProductAccessHint, GuestProductKey } from "./guest-draft-client";

export function isProductAccessHintForKey(
	value: unknown,
	productKey: GuestProductKey,
	skuKey?: string,
): value is GuestProductAccessHint {
	return (
		skuKey !== undefined
			? isGuestTrialModel(productKey, skuKey)
			: GUEST_TRIAL_MODELS.some((model) => model.productKey === productKey)
	)
		? value === "guest-trial"
		: value === "paid-account";
}
