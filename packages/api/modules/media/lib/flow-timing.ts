import { logger } from "@repo/logs";

import {
	generationEligibilityReason,
	type GenerationEligibilityReason,
} from "./generation-eligibility-reason";
import { TextModerationError } from "./public-moderation-reason";

export const TEXT_POLICY_RESULT_STAGE = "admission.text-policy-result";
type TextPolicyReason = TextModerationError["publicCode"] | "unknown";

export interface FlowIds {
	requestId?: string;
	jobId?: string;
	attemptId?: string;
	assetId?: string;
	outboxEventId?: string;
}

export interface FlowTiming {
	bind(ids: FlowIds): void;
	mark(stage: string, stageMs: number, ids?: FlowIds, outcome?: "ok" | "error"): void;
	measure<T>(stage: string, operation: () => Promise<T>, ids?: FlowIds): Promise<T>;
}

/** Request-local, monotonic, log-only timings. No payloads, errors or persistence. */
export function createFlowTiming(
	ids: FlowIds & { groupUntil?: "request.http" | "callback.ingress.total" } = {},
	now = () => performance.now(),
): FlowTiming {
	// Group work through the response. Dispatch may finish later under waitUntil.
	let stages: object[] | undefined = ids.groupUntil ? [] : undefined;
	const started = now();
	const bound = pickIds(ids);
	function record(
		stage: string,
		stageMs: number,
		outcome: "ok" | "error",
		extra?: FlowIds,
		eligibilityReason?: GenerationEligibilityReason | "unknown",
		textPolicyReason?: TextPolicyReason,
	) {
		try {
			const span = {
				...(extra && pickIds(extra)),
				stage,
				stageMs: Math.max(0, stageMs),
				elapsedMs: Math.max(0, now() - started),
				outcome,
				...(eligibilityReason === undefined ? {} : { eligibilityReason }),
				...(textPolicyReason === undefined ? {} : { textPolicyReason }),
			};
			if (stages && stage !== ids.groupUntil) {
				stages.push(span);
				return;
			}
			const completed = stages;
			stages = undefined;
			logger.info("media.flow.timing", {
				...bound,
				...span,
				...(completed && { stages: completed }),
				// Wall time includes I/O. These cannot be inferred from a client-side timer.
				connectionWaitMs: null,
				sqlExecutionMs: null,
			});
		} catch {
			/* Diagnostics cannot change a committed business result or trigger a retry. */
		}
	}
	return {
		bind(extra) {
			pickIds(extra, bound);
		},
		mark(stage, stageMs, extra, outcome = "ok") {
			record(stage, stageMs, outcome, extra);
		},
		async measure(stage, operation, extra) {
			const start = now();
			let outcome: "ok" | "error" = "ok";
			let eligibilityReason: GenerationEligibilityReason | "unknown" | undefined;
			let textPolicyReason: TextPolicyReason | undefined;
			try {
				return await operation();
			} catch (error) {
				outcome = "error";
				if (stage === "admission.eligibility")
					eligibilityReason = generationEligibilityReason(error);
				// A matching past refusal ends this request in the guarded lookup.
				// Record the decision once, with no new scan or duplicated lookup time.
				if (stage === "admission.lookup" && error instanceof TextModerationError)
					record(TEXT_POLICY_RESULT_STAGE, 0, "error", extra, undefined, error.publicCode);
				if (stage === TEXT_POLICY_RESULT_STAGE)
					textPolicyReason = error instanceof TextModerationError ? error.publicCode : "unknown";
				throw error;
			} finally {
				record(stage, now() - start, outcome, extra, eligibilityReason, textPolicyReason);
			}
		},
	};
}

const idKeys = ["requestId", "jobId", "attemptId", "assetId", "outboxEventId"] as const;
function pickIds(ids: FlowIds, target: FlowIds = {}): FlowIds {
	for (const key of idKeys) if (typeof ids[key] === "string") target[key] = ids[key];
	return target;
}
