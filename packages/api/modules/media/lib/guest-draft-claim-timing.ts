import type { GuestClaimDatabaseTiming, GuestDraftClaimPhase } from "@repo/database";
import { logger } from "@repo/logs";

import { getDraftClaimFailure } from "./draft-claim-recovery";

export async function withGuestDraftClaimTiming<T>(
	run: (
		mark: (phase: GuestDraftClaimPhase) => void,
		record: (timing: GuestClaimDatabaseTiming) => void,
	) => Promise<T>,
	now = () => performance.now(),
): Promise<T> {
	const start = now();
	let phase: GuestDraftClaimPhase = "acquire";
	let phaseStart = start;
	let attempts = 0;
	const databaseMs: GuestClaimDatabaseTiming = {};
	const record = (timing: GuestClaimDatabaseTiming) => {
		for (const key of ["claimLockMs", "assetLocksMs", "assetTransferMs"] as const) {
			const value = timing[key];
			if (typeof value === "number") databaseMs[key] = (databaseMs[key] ?? 0) + Math.round(value);
		}
	};
	const phaseMs: Partial<Record<GuestDraftClaimPhase, number>> = {};
	const finishPhase = () => {
		const at = now();
		phaseMs[phase] = (phaseMs[phase] ?? 0) + Math.round(at - phaseStart);
		phaseStart = at;
	};
	const mark = (next: GuestDraftClaimPhase) => {
		finishPhase();
		phase = next;
		if (next === "acquire") attempts++;
	};
	const report = (outcome: "success" | "error", code?: string) => {
		const elapsedMs = Math.round(now() - start);
		if (elapsedMs < 3_000 && code !== "P2028") return;
		finishPhase();
		// Fixed phase names, durations and a reason code only. The Worker adds its
		// own request correlation; no user, draft, claim or SQL data is needed.
		logger.warn("media.guest_draft.claim.timing", {
			outcome,
			code,
			elapsedMs,
			phase,
			phaseMs,
			...(Object.keys(databaseMs).length > 0 && { databaseMs }),
			...(attempts > 1 && { attempts }),
		});
	};
	let result: T;
	try {
		result = await run(mark, record);
	} catch (error) {
		report("error", getDraftClaimFailure(error).code);
		throw error;
	}
	report("success");
	return result;
}
