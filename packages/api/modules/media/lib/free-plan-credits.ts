import { db } from "@repo/database/client";
import { ensureOneTimeLoginCreditGrant } from "@repo/database/media-login-bonus";
import { logger } from "@repo/logs";
import { canReceiveNewFreeAllowance } from "@repo/utils/free-eligibility";

/** Called only after a balance or preflight read did not find a matching receipt. */
export async function grantMissingLoginBonus(userId: string) {
	if (!canReceiveNewFreeAllowance()) return;
	try {
		await ensureOneTimeLoginCreditGrant({ ownerId: userId, receiptChecked: true }, db);
	} catch (error) {
		// A promotional retry must not block an already funded account. Existing
		// generation eligibility and spendable-balance checks still run unchanged.
		logger.warn("Login credit bonus could not be granted", {
			ctx: "loginCreditBonus",
			userId,
			errorType: error instanceof Error ? error.name : "UnknownError",
		});
	}
}
