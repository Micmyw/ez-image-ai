import type { GuestClaimDatabaseTiming } from "@repo/database";
import { logger } from "@repo/logs";

import { getDraftClaimFailure } from "./draft-claim-recovery";

export async function withGuestDraftClaimTiming<T>(
	run: (record: (timing: GuestClaimDatabaseTiming) => void) => Promise<T>,
	now = () => performance.now(),
): Promise<T> {
	const start = now();
	const databaseMs: GuestClaimDatabaseTiming = {};
	const record = (timing: GuestClaimDatabaseTiming) => {
		for (const key of ["claimLockMs", "assetLocksMs", "assetTransferMs"] as const) {
			const value = timing[key];
			if (typeof value === "number") databaseMs[key] = (databaseMs[key] ?? 0) + Math.round(value);
		}
	};
	const report = (outcome: "success" | "error", code?: string) => {
		const elapsedMs = Math.round(now() - start);
		if (elapsedMs < 3_000 && code !== "P2028") return;
		// Fixed phase names, durations and a reason code only. The Worker adds its
		// own request correlation; no user, draft, claim or SQL data is needed.
		logger.warn("media.guest_draft.claim.timing", {
			outcome,
			code,
			elapsedMs,
			phase: "database_claim",
			...(Object.keys(databaseMs).length > 0 && { databaseMs }),
		});
	};
	let result: T;
	try {
		result = await run(record);
	} catch (error) {
		report("error", getDraftClaimFailure(error).code);
		throw error;
	}
	report("success");
	return result;
}
