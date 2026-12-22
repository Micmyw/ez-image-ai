import { createHash } from "node:crypto";

import { getRequestSqlDatabase } from "@repo/database/client";
import {
	findGenerationSubmissionQuote,
	type GenerationSubmissionRead,
} from "@repo/database/media-editor";
import { PromptConfirmationRequired } from "@repo/database/media-quotes";
import { logger } from "@repo/logs";

import type { FlowTiming } from "./flow-timing";
import { guardGenerationRequest } from "./generation-authorization";
import { TextModerationError } from "./public-moderation-reason";
import { imagePromptProvider, TEXT_MODERATION_RULE_VERSION } from "./text-moderation";

export async function readSubmissionQuote(
	owner: string,
	id: string,
	productKey: string,
	request: GenerationSubmissionRead,
) {
	const read = (request: GenerationSubmissionRead) =>
		findGenerationSubmissionQuote(owner, id, getRequestSqlDatabase(), productKey, request).catch(
			(error: unknown) => {
				if (
					request.action === "recover" ||
					!request.checkDuplicate ||
					error instanceof PromptConfirmationRequired ||
					(error instanceof Error && ["MODEL_DISABLED", "RATE_LIMITED"].includes(error.message))
				)
					throw error;
				// Unavailable history requires confirmation. A confirmed click still goes
				// through a new guarded read and never treats an error as authorization.
				logger.warn("media.prompt_check.unavailable");
				throw new PromptConfirmationRequired(null);
			},
		);
	let result = await read(request);
	if (request.action !== "recover") {
		// The owner of the review may be preparing a quote or submitting it directly.
		// Only contenders wait. A follow-up may use a committed quote, never run a new review.
		for (const delay of [500, 1_000]) {
			if (!result.busy) break;
			await new Promise((resolve) => setTimeout(resolve, delay));
			result = await read({ ...request, afterWait: true });
		}
		if (result.busy) throw new Error("GENERATION_RETRY_IN_PROGRESS");
	}
	const { quote, recentRejection } = result;
	if (recentRejection) {
		const rejection = TextModerationError.fromRecordedRejection(recentRejection);
		if (rejection) throw rejection;
	}
	return quote;
}

export async function openSubmission(
	userId: string,
	input: Parameters<typeof generationSubmissionIdentity>[1] & {
		input: { prompt: string };
		confirmDuplicate?: boolean;
	},
	action: "media:quote" | "media:generation",
	findQuote: typeof readSubmissionQuote,
	timing: FlowTiming,
) {
	const { quoteId, fingerprint } = generationSubmissionIdentity(userId, input);
	const leaseId = crypto.randomUUID();
	const { value: existing, receipt: rateLimitReceipt } = await timing.measure(
		"admission.lookup",
		() =>
			guardGenerationRequest(
				userId,
				(owner, action) =>
					findQuote(owner, quoteId, input.productKey, {
						action,
						leaseId,
						fingerprint,
						prompt: input.input.prompt,
						provider: imagePromptProvider(process.env),
						ruleVersion: TEXT_MODERATION_RULE_VERSION,
						checkDuplicate: action === "media:generation" && !input.confirmDuplicate,
					}),
				action,
			),
	);
	const matching = (quote: typeof existing) => {
		if (!quote) return null;
		if (quote.ownerId !== userId || quote.id !== quoteId) throw new Error("NOT_FOUND");
		assertMatchingSubmission(quote, fingerprint, input.idempotencyKey);
		return quote;
	};
	return {
		quoteId,
		fingerprint,
		rateLimitReceipt,
		existing: matching(existing),
		recover: async () =>
			matching(await findQuote(userId, quoteId, input.productKey, { action: "recover", leaseId })),
	};
}

/** Preparation and submission share the same owner-bound, immutable request identity. */
export function generationSubmissionIdentity(
	userId: string,
	input: {
		idempotencyKey: string;
		productKey: string;
		fundingSource?: string;
		generationAccess?: "paid";
		input: unknown;
		expectedCredits: string;
		parentJobId?: string;
		temporaryReferenceToken?: string;
		referenceTemporaryToken?: string;
	},
) {
	return {
		quoteId: `submit_${hash([userId, input.idempotencyKey])}`,
		fingerprint: hash({
			productKey: input.productKey,
			...(input.fundingSource === "IMAGE_PASS" ? { fundingSource: "IMAGE_PASS" } : {}),
			...(input.generationAccess === "paid" ? { generationAccess: "paid" } : {}),
			input: input.input,
			expectedCredits: input.expectedCredits,
			parentJobId: input.parentJobId ?? null,
			temporaryReferenceToken: input.temporaryReferenceToken ?? null,
			// Preserve existing single-image submission identities.
			...(input.referenceTemporaryToken
				? { referenceTemporaryToken: input.referenceTemporaryToken }
				: {}),
		}),
	};
}

function assertMatchingSubmission(
	quote: { inputSnapshot: unknown; job: { idempotencyKey: string } | null },
	fingerprint: string,
	idempotencyKey: string,
) {
	const snapshot = quote.inputSnapshot as { submissionFingerprint?: unknown } | null;
	if (
		snapshot?.submissionFingerprint !== fingerprint ||
		(quote.job && quote.job.idempotencyKey !== idempotencyKey)
	)
		throw new Error("IDEMPOTENCY_CONFLICT");
}

function hash(value: unknown): string {
	return createHash("sha256")
		.update(
			JSON.stringify(value, (_key, item) =>
				item && typeof item === "object" && !Array.isArray(item)
					? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
					: item,
			),
		)
		.digest("hex");
}
