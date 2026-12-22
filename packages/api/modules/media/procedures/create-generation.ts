import {
	configuredRouteGraphOptionsFromEnvironment,
	type ExecutableRouteGraphOptions,
} from "@repo/ai/media/catalog/routing";
import {
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
} from "@repo/ai/media/moderation/types";
import {
	assertTemporaryReferenceUsable,
	DEFAULT_PRODUCT_CONFIG,
	EZPIC_PRODUCT_KEYS,
	imageModerationProviderForEnvironment,
	temporaryReferenceSchema,
} from "@repo/config";
import { db } from "@repo/database/client";
import { quoteEditContext } from "@repo/database/image-edit-context";
import {
	createGenerationJobTransaction,
	type CreateGenerationJobInput,
	type CreateGenerationJobResult,
} from "@repo/database/media-editor";
import {
	generationFundingSource,
	type GenerationFundingSource,
} from "@repo/database/media-image-passes";
import type { CreateModeratedGenerationQuoteInput } from "@repo/database/media-quotes";

import type { CommittedDispatch } from "../lib/dispatch-created-job";
import { createFlowTiming, type FlowTiming } from "../lib/flow-timing";
import {
	assertGenerationAllowed,
	type GenerationRateLimitReceipt,
} from "../lib/generation-authorization";
import { isReferencePair } from "../lib/public-generation-input";
import { assertFrozenQuoteRouteGraphIsCurrent } from "../lib/quote";
import { maximumMediaStorageBytes } from "../lib/storage-limits";
import {
	TEXT_MODERATION_RULE_VERSION,
	textModerationProviderForEnvironment,
} from "../lib/text-moderation";

export interface GenerationQuoteForCreation {
	id: string;
	productKey: string;
	catalogVersion: string;
	pricingVersion: string;
	expiresAt: Date;
	credits: bigint;
	costMicros: bigint;
	inputSnapshot: unknown;
	pricingSnapshot: unknown;
}

/** Only produced in server memory after qualification and text moderation; never a request DTO. */
export interface PreparedGenerationAdmission {
	routeGraphOptions: ExecutableRouteGraphOptions;
	preparedQuote: CreateModeratedGenerationQuoteInput & { quoteId: string; costMicros: bigint };
}

interface CreatedGenerationJob extends CommittedDispatch {
	creditUpdate?: CreateGenerationJobResult["creditUpdate"];
	verificationAssetId?: string;
	committedQuote?: Pick<
		GenerationQuoteForCreation,
		"id" | "productKey" | "credits" | "pricingSnapshot" | "expiresAt"
	>;
	job: {
		id: string;
		createdAt: Date;
		status: string;
		version: number;
		creditsReserved: bigint;
		fundingSource?: GenerationFundingSource;
		imagePassUnits?: 0 | 1;
	};
}

interface CreateGenerationDependencies {
	now(): Date;
	getRouteGraphOptions(): Promise<ExecutableRouteGraphOptions>;
	assertAllowed: typeof assertGenerationAllowed;
	createGenerationJob(input: CreateGenerationJobInput): Promise<CreatedGenerationJob>;
}

const defaultDependencies: CreateGenerationDependencies = {
	now: () => new Date(),
	getRouteGraphOptions: async () => configuredRouteGraphOptionsFromEnvironment(),
	assertAllowed: (input) => assertGenerationAllowed(input),
	createGenerationJob: (input) => createGenerationJobTransaction(input, db),
};

export async function createGenerationForUser(
	userId: string,
	input: {
		quoteId: string;
		idempotencyKey: string;
		parentJobId?: string;
		fundingSource?: GenerationFundingSource;
	},
	context:
		| PreparedGenerationAdmission
		| {
				ownerId: string;
				quote: GenerationQuoteForCreation;
				rateLimitReceipt: GenerationRateLimitReceipt;
		  },
	dependencies: CreateGenerationDependencies = defaultDependencies,
	timing: FlowTiming = createFlowTiming(),
): Promise<CreatedGenerationJob> {
	// Submission owns replay and race recovery. Never query a second time
	// for the same quote or treat a persisted preparation as current approval.
	const fresh = "preparedQuote" in context;
	const quote = fresh ? context.preparedQuote : context.quote;
	if (
		(fresh ? context.preparedQuote.ownerId : context.ownerId) !== userId ||
		(fresh ? context.preparedQuote.quoteId : context.quote.id) !== input.quoteId
	)
		throw new Error("NOT_FOUND");
	if (fresh && process.env.MEDIA_GENERATION_ENABLED !== "true") throw new Error("MODEL_DISABLED");
	const fundingSource = generationFundingSource(quote.pricingSnapshot);
	if ((input.fundingSource ?? "CREDITS") !== fundingSource)
		throw new Error("GENERATION_FUNDING_CONFLICT");
	if (quote.expiresAt <= dependencies.now()) throw new Error("QUOTE_EXPIRED");
	if (
		quote.catalogVersion !== DEFAULT_PRODUCT_CONFIG.catalogVersion ||
		quote.pricingVersion !== DEFAULT_PRODUCT_CONFIG.pricingVersion
	) {
		throw new Error("PRICE_CHANGED");
	}
	if (!EZPIC_PRODUCT_KEYS.includes(quote.productKey as (typeof EZPIC_PRODUCT_KEYS)[number])) {
		throw new Error("PRICE_CHANGED");
	}
	const routeGraphOptions = fresh
		? context.routeGraphOptions
		: await timing.measure("admission.config", () => dependencies.getRouteGraphOptions());
	assertFrozenQuoteRouteGraphIsCurrent(
		{
			productKey: quote.productKey as Parameters<typeof assertGenerationAllowed>[0]["productKey"],
			catalogVersion: quote.catalogVersion,
			pricingVersion: quote.pricingVersion,
			pricingSnapshot: quote.pricingSnapshot,
		},
		routeGraphOptions,
	);
	const inputSnapshot = objectRecord(quote.inputSnapshot);
	const sourceAssetId =
		typeof inputSnapshot.sourceAssetId === "string" ? inputSnapshot.sourceAssetId : undefined;
	const inputAssetIds = sourceAssetId ? [sourceAssetId] : [];
	if (inputSnapshot.referenceAssetId !== undefined) {
		if (!isReferencePair(quote.productKey, inputSnapshot)) throw new Error("NOT_FOUND");
		inputAssetIds.push(inputSnapshot.referenceAssetId);
	}
	const edit = quoteEditContext(inputSnapshot);
	if (
		(inputSnapshot.kind === "image-to-image" ? !edit : sourceAssetId !== undefined) ||
		edit?.kind === "ROOT_RETRY" ||
		(edit?.kind === "CHILD" ? edit.parentJobId : undefined) !== input.parentJobId
	)
		throw new Error("NOT_FOUND");
	const temporaryReference =
		inputSnapshot.temporaryReference === undefined
			? undefined
			: temporaryReferenceSchema.parse(inputSnapshot.temporaryReference);
	const referenceTemporary =
		inputSnapshot.referenceTemporary === undefined
			? undefined
			: temporaryReferenceSchema.parse(inputSnapshot.referenceTemporary);
	if (referenceTemporary)
		assertTemporaryReferenceUsable(
			referenceTemporary,
			userId,
			inputAssetIds[1] ?? "",
			dependencies.now(),
		);
	if (temporaryReference && inputAssetIds.length === 2) {
		if (edit?.kind !== "ROOT") throw new Error("TEMPORARY_REFERENCE_INVALID");
		assertTemporaryReferenceUsable(
			temporaryReference,
			userId,
			inputAssetIds[0]!,
			dependencies.now(),
		);
	}
	if (!fresh)
		await timing.measure("admission.eligibility", () =>
			dependencies.assertAllowed({
				rateLimitReceipt: context.rateLimitReceipt,
				userId,
				fundingSource,
				imagePassBenefitPolicy: objectRecord(quote.pricingSnapshot).imagePassBenefitPolicy,
				requiresPaidImageAccess:
					objectRecord(quote.pricingSnapshot).requiresPaidImageAccess === true,
				productKey: quote.productKey as Parameters<typeof assertGenerationAllowed>[0]["productKey"],
				credits: quote.credits,
				costMicros: quote.costMicros,
				input: quote.inputSnapshot as Parameters<typeof assertGenerationAllowed>[0]["input"],
				temporaryReference,
				...(referenceTemporary ? { referenceTemporary } : {}),
				catalogVersion: quote.catalogVersion,
				pricingVersion: quote.pricingVersion,
				enforceProspectiveDailyBudget: false,
				routeGraphOptions,
			}),
		);

	const created = await timing.measure("admission.job.transaction", () =>
		dependencies.createGenerationJob({
			ownerType: "USER",
			ownerId: userId,
			submittedByUserId: userId,
			quoteId: input.quoteId,
			idempotencyKey: input.idempotencyKey,
			...(fresh
				? { preparedQuote: context.preparedQuote }
				: temporaryReference && inputAssetIds.length === 1 && fundingSource === "CREDITS"
					? { storedTemporaryRoot: true as const }
					: {}),
			inputAssetIds,
			expectedModerationRuleVersion: TEXT_MODERATION_RULE_VERSION,
			expectedModerationProvider: textModerationProviderForEnvironment(process.env),
			...(sourceAssetId
				? { expectedAssetModerationProvider: imageModerationProviderForEnvironment(process.env) }
				: {}),
			expectedAssetModerationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			expectedAssetModerationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			maximumDailyCostMicros: BigInt(DEFAULT_PRODUCT_CONFIG.budgets.maximumDailyUserCostMicros),

			maximumStorageBytes: maximumMediaStorageBytes(),
			validateCurrentEligibility: true,
			...(edit && { edit }),
		}),
	);
	timing.bind({ jobId: created.job.id, assetId: created.verificationAssetId });
	timing.mark("admission.committed", 0);
	return {
		...created,
		job: { ...created.job, fundingSource, imagePassUnits: fundingSource === "IMAGE_PASS" ? 1 : 0 },
	};
}

function objectRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
