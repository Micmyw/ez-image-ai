import type { GuestDraftClaimPhase } from "@repo/database";
import { logger } from "@repo/logs";

import { getDraftClaimFailure } from "./draft-claim-recovery";

export async function withGuestDraftClaimTiming<T>(
	run: (mark: (phase: GuestDraftClaimPhase) => void) => Promise<T>,
	now = () => performance.now(),
): Promise<T> {
	const start = now();
	let phase: GuestDraftClaimPhase = "acquire";
	let phaseStart = start;
	const phaseMs: Partial<Record<GuestDraftClaimPhase, number>> = {};
	const mark = (next: GuestDraftClaimPhase) => {
		const at = now();
		phaseMs[phase] = (phaseMs[phase] ?? 0) + Math.round(at - phaseStart);
		phase = next;
		phaseStart = at;
	};
	const report = (outcome: "success" | "error", code?: string) => {
		const elapsedMs = Math.round(now() - start);
		if (elapsedMs < 3_000 && code !== "P2028") return;
		mark(phase);
		// Fixed phase names, durations and a reason code only. The Worker adds its
		// own request correlation; no user, draft, claim or SQL data is needed.
		logger.warn("media.guest_draft.claim.timing", { outcome, code, elapsedMs, phase, phaseMs });
	};
	let result: T;
	try {
		result = await run(mark);
	} catch (error) {
		report("error", getDraftClaimFailure(error).code);
		throw error;
	}
	report("success");
	return result;
}
