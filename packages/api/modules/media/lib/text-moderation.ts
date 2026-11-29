import { createHash } from "node:crypto";

import {
	createMediaSafetyAdapter,
	createSeeapiTextScanner,
	type MediaSafetyAdapter,
	type ModerationDecision,
} from "@repo/ai";
import {
	moderationConfiguration,
	assertTestModerationConfiguration,
	isRetryableModerationError,
	MODERATION_MAX_FAILURES,
	SEEAPI_TEXT_SAFETY_RULE_VERSION,
} from "@repo/config";
import {
	fingerprintGenerationQuoteSecurityPayload,
	type CreateModeratedGenerationQuoteInput,
} from "@repo/database/media-quotes";
import { createWaffoPromptScanner } from "@repo/payments/waffo-content-safety";

import { TextModerationError } from "./public-moderation-reason";

export const TEXT_MODERATION_RULE_VERSION = SEEAPI_TEXT_SAFETY_RULE_VERSION;

export interface TextModerationEvidence extends Omit<ModerationDecision, "decision"> {
	decision: ModerationDecision["decision"];
	retry?: { failures: number; lastErrorCode: string; startedAt: string; lastFailureAt: string };
	provider: "seeapi" | "waffo" | "test";
	inputFingerprint: string;
}

interface ModerateQuoteDependencies<T> {
	provider: TextModerationEvidence["provider"];
	findRecentRejection?(input: {
		userId: string;
		prompt: string;
		provider: string;
		ruleVersion: string;
	}): Promise<unknown>;
	moderateText(input: {
		text: string;
		ruleVersion: string;
		idempotencyKey?: string;
	}): Promise<ModerationDecision>;
	persistApproved(evidence: TextModerationEvidence): Promise<T> | T;
	recordDenied(evidence: TextModerationEvidence): Promise<void> | void;
	retryWait?: (milliseconds: number) => Promise<void>;
}

export async function moderateTextWithRetry(
	input: { text: string; ruleVersion: string; idempotencyKey?: string },
	scan: (input: {
		text: string;
		ruleVersion: string;
		idempotencyKey?: string;
	}) => Promise<ModerationDecision>,
	wait = (milliseconds: number) =>
		new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
): Promise<Omit<TextModerationEvidence, "provider" | "inputFingerprint">> {
	const startedAt = new Date().toISOString();
	let failures = 0;
	let lastErrorCode = "";
	let lastFailureAt = startedAt;
	while (true) {
		// Adapters classify network failures. Programming/configuration exceptions do not grant access.
		const result = await scan(input);
		if (result.decision !== "ERROR") {
			return { ...result, retry: { failures, lastErrorCode, startedAt, lastFailureAt } };
		}
		failures += 1;
		lastErrorCode = result.reasonCode;
		lastFailureAt = new Date().toISOString();
		if (!isRetryableModerationError(result.reasonCode))
			return { ...result, retry: { failures, lastErrorCode, startedAt, lastFailureAt } };
		if (failures >= MODERATION_MAX_FAILURES)
			return {
				...result,
				retry: { failures, lastErrorCode, startedAt, lastFailureAt },
			};
		await wait(250 * 2 ** (failures - 1));
	}
}

export async function moderateQuoteInput<T>(
	input: Omit<CreateModeratedGenerationQuoteInput, "moderation">,
	dependencies: ModerateQuoteDependencies<T>,
): Promise<T> {
	const text = (input.inputSnapshot as { prompt: string }).prompt;
	if (dependencies.findRecentRejection) {
		const previous = await dependencies.findRecentRejection({
			userId: input.ownerId,
			prompt: text,
			provider: dependencies.provider,
			ruleVersion: TEXT_MODERATION_RULE_VERSION,
		});
		const rejection = previous ? TextModerationError.fromRecordedRejection(previous) : null;
		if (rejection) throw rejection;
	}
	// Competing first requests may reuse a quote key with different text before
	// either quote is stored. Bind the provider identity to the reviewed content.
	const reviewKey = input.quoteId
		? `quote-text:${input.quoteId}:${createHash("sha256")
				.update(
					JSON.stringify([input.ownerType, input.ownerId, TEXT_MODERATION_RULE_VERSION, text]),
				)
				.digest("hex")}`
		: undefined;
	const result = await moderateTextWithRetry(
		{
			text,
			ruleVersion: TEXT_MODERATION_RULE_VERSION,
			...(reviewKey ? { idempotencyKey: reviewKey } : {}),
		},
		(value) => dependencies.moderateText(value),
		dependencies.retryWait,
	);
	const evidence: TextModerationEvidence = {
		...result,
		provider: dependencies.provider,
		inputFingerprint: fingerprintGenerationQuoteSecurityPayload(input),
	};
	if (result.decision !== "ALLOW") {
		await dependencies.recordDenied(evidence);
		throw new TextModerationError({ ...result, decision: result.decision });
	}
	return dependencies.persistApproved(evidence);
}

export function createTextModerationAdapter(environment: Record<string, string | undefined>): {
	provider: TextModerationEvidence["provider"];
	adapter: Pick<MediaSafetyAdapter, "moderateText">;
} {
	if (environment.MEDIA_SAFETY_ADAPTER === "test") {
		assertTestModerationConfiguration(environment);
		return {
			provider: "test",
			adapter: createMediaSafetyAdapter({
				kind: "test",
				// The complete environment was validated above, including isolated production-build E2E.
				nodeEnv: environment.NODE_ENV === "development" ? "development" : "test",
				allowTestAdapter: true,
			}),
		};
	}
	const provider = textModerationProviderForEnvironment(environment);
	const scanWaffo = createWaffoPromptScanner(environment);
	return {
		provider,
		adapter: {
			moderateText: createSeeapiTextScanner({
				apiKey: environment.SEEAPI_API_KEY ?? "",
				fallbackScan: scanWaffo,
			}),
		},
	};
}

export function textModerationProviderForEnvironment(
	environment: Record<string, string | undefined>,
): TextModerationEvidence["provider"] {
	if (environment.MEDIA_SAFETY_ADAPTER === "test") {
		assertTestModerationConfiguration(environment);
		return "test";
	}
	if (!moderationConfiguration(environment).textWaffo)
		throw new Error("TEXT_MODERATION_CONFIGURATION_ERROR");
	return "seeapi";
}
