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

/** Request-local, monotonic timings. Never log payloads or exception details. */
export function createFlowTiming(ids: FlowIds = {}, now = () => performance.now()): FlowTiming {
	const started = now();
	let bound = pickIds(ids);
	function record(
		stage: string,
		stageMs: number,
		outcome: "ok" | "error",
		extra?: FlowIds,
		eligibilityReason?: GenerationEligibilityReason | "unknown",
		textPolicyReason?: TextPolicyReason,
	) {
		try {
			logger.info("media.flow.timing", {
				...bound,
				...pickIds(extra ?? {}),
				stage,
				stageMs: Math.max(0, stageMs),
				elapsedMs: Math.max(0, now() - started),
				outcome,
				...(eligibilityReason === undefined ? {} : { eligibilityReason }),
				...(textPolicyReason === undefined ? {} : { textPolicyReason }),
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
			bound = { ...bound, ...pickIds(extra) };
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
				if (stage === TEXT_POLICY_RESULT_STAGE)
					textPolicyReason = error instanceof TextModerationError ? error.publicCode : "unknown";
				throw error;
			} finally {
				record(stage, now() - start, outcome, extra, eligibilityReason, textPolicyReason);
			}
		},
	};
}

function pickIds(ids: FlowIds): FlowIds {
	return Object.fromEntries(
		(["requestId", "jobId", "attemptId", "assetId", "outboxEventId"] as const)
			.filter((key) => typeof ids[key] === "string")
			.map((key) => [key, ids[key]]),
	);
}
