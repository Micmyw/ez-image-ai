import {
	configuredRouteGraphOptionsFromEnvironment,
	type ExecutableRouteGraphOptions,
} from "@repo/ai/media/catalog/routing";
import type { MediaModelInput } from "@repo/ai/media/catalog/schemas";
import type { ModerationDecision } from "@repo/ai/media/moderation/types";
import { EZPIC_PRODUCT_KEYS } from "@repo/config";
import { db, getSnapshotReader } from "@repo/database/client";
import {
	findEligibleImageEditParentForOwner,
	recordBlockedPromptAttempt,
	type BlockedPromptContext,
} from "@repo/database/media-editor";
import { type GenerationFundingSource } from "@repo/database/media-image-passes";
import {
	createModeratedGenerationQuoteTransaction,
	type CreateModeratedGenerationQuoteInput,
} from "@repo/database/media-quotes";
import { isDatabaseUniqueConflict } from "@repo/database/transaction-errors";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";
import { toMediaOrpcError } from "../lib/errors";
import { createFlowTiming, type FlowTiming, TEXT_POLICY_RESULT_STAGE } from "../lib/flow-timing";
import {
	assertGenerationAllowed,
	type GenerationRateLimitReceipt,
} from "../lib/generation-authorization";
import { openSubmission, readSubmissionQuote } from "../lib/generation-submission-identity";
import { isReferencePair } from "../lib/public-generation-input";
import { TextModerationError } from "../lib/public-moderation-reason";
import { buildMediaQuote } from "../lib/quote";
import { verifyTemporaryReference } from "../lib/temporary-reference-token";
import {
	createTextModerationAdapter,
	moderateQuoteInput,
	type TextModerationEvidence,
} from "../lib/text-moderation";
import { createGenerationInputSchema, createQuoteInputSchema } from "../types";
import type { PreparedGenerationAdmission } from "./create-generation";

interface CreatedGenerationQuote {
	pricingSnapshot: unknown;
	id: string;
	productKey: string;
	credits: bigint;
	expiresAt: Date;
	admission?: PreparedGenerationAdmission;
}

interface CreateQuoteDependencies {
	now(): Date;
	assertAllowed: typeof assertGenerationAllowed;
	findEligibleEditParent?(
		userId: string,
		parentJobId: string,
		sourceAssetId: string,
	): Promise<{
		editSessionId: string;
		parentJobId: string;
		sourceAssetId: string;
	} | null>;
	getRouteGraphOptions?(): Promise<ExecutableRouteGraphOptions>;
	createAdapter(): {
		provider: TextModerationEvidence["provider"];
		adapter: {
			moderateText(input: {
				text: string;
				ruleVersion: string;
				idempotencyKey?: string;
			}): Promise<ModerationDecision>;
		};
	};
	persistApproved(
		input: CreateModeratedGenerationQuoteInput,
	): Promise<{ id: string; expiresAt: Date }>;
	recordDenied(
		evidence: TextModerationEvidence,
		context: BlockedPromptContext,
	): Promise<void> | void;
}

type CurrentEzPicProductKey = (typeof EZPIC_PRODUCT_KEYS)[number];

const defaultDependencies: CreateQuoteDependencies = {
	now: () => new Date(),
	assertAllowed: (input) => assertGenerationAllowed(input),
	findEligibleEditParent: (userId, parentJobId, sourceAssetId) =>
		findEligibleImageEditParentForOwner(
			{
				ownerType: "USER",
				ownerId: userId,
				parentJobId,
				sourceAssetId,
			},
			getSnapshotReader(),
		),
	getRouteGraphOptions: async () => configuredRouteGraphOptionsFromEnvironment(),
	createAdapter: () => createTextModerationAdapter(process.env),
	persistApproved: (input) => createModeratedGenerationQuoteTransaction(input, db),
	recordDenied: (evidence, context) => recordBlockedPromptAttempt(evidence, context, db),
};

export async function createQuoteForUser(
	userId: string,
	input: {
		productKey: CurrentEzPicProductKey;
		fundingSource?: GenerationFundingSource;
		generationAccess?: "paid";
		input: MediaModelInput;
		parentJobId?: string;
		temporaryReferenceToken?: string;
		referenceTemporaryToken?: string;
	},
	dependencies: CreateQuoteDependencies = defaultDependencies,
	submission: {
		quoteId: string;
		fingerprint: string;
		expectedCredits: string;
		rateLimitReceipt: GenerationRateLimitReceipt;
		mode: "prepare" | "submit";
	},
	timing: FlowTiming = createFlowTiming(),
): Promise<CreatedGenerationQuote> {
	const referenceAssetId =
		input.input.kind === "image-to-image" ? input.input.referenceAssetId : undefined;
	if (referenceAssetId !== undefined && !isReferencePair(input.productKey, input.input))
		throw new Error("MODEL_DISABLED");
	const referenceTemporary = input.referenceTemporaryToken
		? verifyTemporaryReference(
				input.referenceTemporaryToken,
				userId,
				referenceAssetId ?? "",
				dependencies.now(),
			)
		: undefined;
	const temporaryReference = input.temporaryReferenceToken
		? verifyTemporaryReference(
				input.temporaryReferenceToken,
				userId,
				input.input.kind === "image-to-image" ? input.input.sourceAssetId : "",
				dependencies.now(),
			)
		: undefined;
	if (temporaryReference && input.parentJobId) throw new Error("TEMPORARY_REFERENCE_INVALID");
	const editContext = await timing.measure("admission.edit-context", () =>
		freezeImageEditContext(userId, input, dependencies),
	);
	const routeGraphOptions = await timing.measure("admission.config", async () =>
		dependencies.getRouteGraphOptions?.(),
	);
	const quote = buildMediaQuote(input, routeGraphOptions);
	if (quote.credits.toString() !== submission.expectedCredits) throw new Error("PRICE_CHANGED");
	const selection = dependencies.createAdapter();
	const eligibility = timing.measure("admission.eligibility", () =>
		dependencies.assertAllowed({
			rateLimitAction: submission.mode === "prepare" ? "media:quote" : "media:generation",
			rateLimitReceipt: submission.rateLimitReceipt,
			userId,
			fundingSource: input.fundingSource,
			imagePassBenefitPolicy: quote.pricingSnapshot.imagePassBenefitPolicy,
			requiresPaidImageAccess: quote.pricingSnapshot.requiresPaidImageAccess === true,
			productKey: input.productKey,
			credits: quote.credits,
			costMicros: quote.costMicros,
			input: input.input,
			temporaryReference,
			...(referenceTemporary ? { referenceTemporary } : {}),
			routeGraphOptions,
		}),
	);
	// Both entry points already passed their request's flood guard.
	const quoteInput = {
		quoteId: submission.quoteId,
		ownerType: "USER" as const,
		ownerId: userId,
		submittedByUserId: userId,
		productKey: input.productKey,
		catalogVersion: quote.catalogVersion,
		pricingVersion: quote.pricingVersion,
		credits: quote.credits,
		costMicros: quote.costMicros,
		inputSnapshot: {
			...input.input,
			submissionFingerprint: submission.fingerprint,
			...(editContext ? { editContext } : {}),
			...(temporaryReference ? { temporaryReference } : {}),
			...(referenceTemporary ? { referenceTemporary } : {}),
		},
		pricingSnapshot: quote.pricingSnapshot,
		expiresAt: new Date(dependencies.now().getTime() + 10 * 60_000),
	};
	let admission: PreparedGenerationAdmission | undefined;
	const moderated = timing.measure(TEXT_POLICY_RESULT_STAGE, () =>
		moderateQuoteInput(quoteInput, {
			provider: selection.provider,
			moderateText: (moderationInput) =>
				timing.measure("admission.prompt-moderation", () =>
					selection.adapter.moderateText(moderationInput),
				),
			persistApproved: async (moderation) => {
				await eligibility;
				if (submission.mode === "submit") {
					if (!routeGraphOptions) throw new Error("MODEL_DISABLED");
					admission = { routeGraphOptions, preparedQuote: { ...quoteInput, moderation } };
					return { id: submission.quoteId, expiresAt: quoteInput.expiresAt };
				}
				return timing.measure("admission.quote.transaction", () =>
					dependencies.persistApproved({ ...quoteInput, moderation }),
				);
			},
			recordDenied: (evidence) =>
				dependencies.recordDenied(evidence, {
					userId,
					prompt: input.input.prompt,
					productKey: input.productKey,
					sourceAssetId: imageEditSourceAssetId(input.input),
				}),
		}),
	);
	// Drain all reads before releasing the request-owned database client.
	const [eligibilityResult, moderationResult] = await Promise.allSettled([eligibility, moderated]);
	if (eligibilityResult.status === "rejected") throw eligibilityResult.reason;
	if (moderationResult.status === "rejected") throw moderationResult.reason;
	return {
		id: moderationResult.value.id,
		expiresAt: moderationResult.value.expiresAt,
		productKey: input.productKey,
		credits: quote.credits,
		pricingSnapshot: quote.pricingSnapshot,
		admission,
	};
}

async function freezeImageEditContext(
	userId: string,
	input: { productKey: CurrentEzPicProductKey; input: MediaModelInput; parentJobId?: string },
	dependencies: CreateQuoteDependencies,
) {
	const sourceAssetId = imageEditSourceAssetId(input.input);
	if (!sourceAssetId || !isImageEditProduct(input.productKey)) {
		if (input.parentJobId) throw new Error("NOT_FOUND");
		return null;
	}
	if (!input.parentJobId) {
		return { kind: "ROOT" as const, rootAssetId: sourceAssetId };
	}
	const eligible = await dependencies.findEligibleEditParent?.(
		userId,
		input.parentJobId,
		sourceAssetId,
	);
	if (!eligible) throw new Error("NOT_FOUND");
	return {
		kind: "CHILD" as const,
		parentJobId: eligible.parentJobId,
		editSessionId: eligible.editSessionId,
		sourceAssetId: eligible.sourceAssetId,
	};
}

function imageEditSourceAssetId(input: MediaModelInput): string | null {
	return input.kind === "image-to-image" ? input.sourceAssetId : null;
}

function isImageEditProduct(productKey: CurrentEzPicProductKey): boolean {
	return EZPIC_PRODUCT_KEYS.includes(productKey);
}

export const preparableQuoteInputSchema = createQuoteInputSchema.safeExtend({
	preparation: createGenerationInputSchema,
});

/** Reuse the ordinary persisted quote; preparation never creates a job or reserves credits. */
export async function prepareGenerationQuoteForUser(
	userId: string,
	input: z.infer<typeof preparableQuoteInputSchema>,
	dependencies = {
		findQuote: readSubmissionQuote,
		createQuote: createQuoteForUser,
	},
	timing: FlowTiming = createFlowTiming(),
) {
	const { quoteId, fingerprint, rateLimitReceipt, existing, recover } = await openSubmission(
		userId,
		{ ...input, ...input.preparation },
		"media:quote",
		dependencies.findQuote,
		timing,
	);
	const reuse = (quote: NonNullable<Awaited<ReturnType<typeof dependencies.findQuote>>>) => {
		if (!quote.job && quote.expiresAt <= new Date()) throw new Error("QUOTE_EXPIRED");
		return { id: quote.id, expiresAt: quote.expiresAt };
	};
	if (existing) return reuse(existing);
	try {
		return await dependencies.createQuote(
			userId,
			input,
			undefined,
			{
				quoteId,
				fingerprint,
				expectedCredits: input.preparation.expectedCredits,
				mode: "prepare",
				rateLimitReceipt,
			},
			timing,
		);
	} catch (error) {
		// A recorded refusal outlives the short claim. No quote was created or needs recovery.
		if (error instanceof TextModerationError && error.publicCode === "CONTENT_NOT_ALLOWED")
			throw error;
		// The recovery statement also releases this request's review claim.
		const winner = await recover();
		if (winner && isDatabaseUniqueConflict(error)) return reuse(winner);
		throw error;
	}
}

export const createQuote = protectedProcedure
	.route({ method: "POST", path: "/media/quotes", tags: ["Media"] })
	.input(preparableQuoteInputSchema)
	.handler(async ({ context: { user, requestId, responseHeaders, mediaTiming }, input }) => {
		try {
			responseHeaders?.set("Cache-Control", "private, no-store");
			const timing = mediaTiming ?? createFlowTiming({ requestId });
			const created = await prepareGenerationQuoteForUser(user.id, input, undefined, timing);
			return { expiresAt: created.expiresAt.toISOString() };
		} catch (error) {
			throw toMediaOrpcError(error);
		}
	});
