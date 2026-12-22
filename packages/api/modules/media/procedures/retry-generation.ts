import { mediaModelInputSchema } from "@repo/ai/media/catalog/schemas";
import {
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
	type ModerationDecision,
} from "@repo/ai/media/moderation/types";
import {
	assertTemporaryReferenceUsable,
	DEFAULT_PRODUCT_CONFIG,
	EZPIC_PRODUCT_KEYS,
	imageModerationProviderForEnvironment,
	productModelKeySchema,
	isEzPicProductKey,
	temporaryReferenceSchema,
	type TemporaryReference,
} from "@repo/config";
import { db } from "@repo/database/client";
import { quoteEditContext } from "@repo/database/image-edit-context";
import { recordTextModerationOutcome } from "@repo/database/media-editor";
import {
	claimGenerationRetryRequest,
	completeGenerationRetryRequest,
	createGenerationRetryQuoteCheckpoint,
	createGenerationJobTransaction,
	failGenerationRetryRequest,
	resumeGenerationRetryRequest,
	type ClaimGenerationRetryRequestInput,
	type CreateGenerationJobInput,
	type CreateGenerationJobResult,
	type GenerationRetryEditContext,
	type GenerationRetryOperation,
	type GenerationRetryRequestClaim,
} from "@repo/database/media-editor";
import {
	generationFundingSource,
	type GenerationFundingSource,
} from "@repo/database/media-image-passes";
import type { CreateModeratedGenerationQuoteInput } from "@repo/database/media-quotes";
import type { RequestDefer } from "@repo/utils/request-lifecycle";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";
import {
	dispatchCreatedGeneration,
	startCreatedGenerationDispatch,
} from "../lib/dispatch-created-job";
import { stableMediaErrorCode, toMediaOrpcError } from "../lib/errors";
import { createFlowTiming } from "../lib/flow-timing";
import { assertGenerationAllowed } from "../lib/generation-authorization";
import { isReferencePair } from "../lib/public-generation-input";
import { buildMediaQuote } from "../lib/quote";
import { maximumMediaStorageBytes } from "../lib/storage-limits";
import {
	createTextModerationAdapter,
	moderateQuoteInput,
	TEXT_MODERATION_RULE_VERSION,
	textModerationProviderForEnvironment,
	type TextModerationEvidence,
} from "../lib/text-moderation";

interface RetryGenerationSource {
	fundingSource?: string;
	imagePassReservation?: { status: string } | null;
	id: string;
	productKey: string;
	serviceClass: "STANDARD" | "GUEST_SLOW";
	quote: { credits: bigint; inputSnapshot: unknown; pricingSnapshot: unknown };
	assets: Array<{ assetId: string; assetChecksum: string }>;
	editSessionId: string | null;
	parentJobId: string | null;
	editSession: {
		ownerType: string;
		ownerId: string;
		rootAssetId: string;
	} | null;
}

export interface RetryGenerationDependencies {
	now(): Date;
	resumeRequest(input: {
		ownerType: "USER";
		ownerId: string;
		submittedByUserId: string;
		sourceJobId: string;
		idempotencyKey: string;
		expectedFundingSource?: GenerationFundingSource;
		now?: Date;
	}): Promise<GenerationRetryRequestClaim | null>;
	findSource(input: { userId: string; jobId: string }): Promise<RetryGenerationSource | null>;
	assertAllowed: typeof assertGenerationAllowed;
	claimRequest(input: ClaimGenerationRetryRequestInput): Promise<GenerationRetryRequestClaim>;
	createAdapter(): {
		provider: TextModerationEvidence["provider"];
		adapter: {
			moderateText(input: { text: string; ruleVersion: string }): Promise<ModerationDecision>;
		};
	};
	persistApproved(input: {
		requestId: string;
		leaseToken: string;
		quote: CreateModeratedGenerationQuoteInput;
		now?: Date;
	}): Promise<{ id: string }>;
	findCheckpointQuote(quoteId: string): Promise<{ id: string } | null>;
	recordDenied?(evidence: TextModerationEvidence): Promise<void> | void;
	createJob(input: CreateGenerationJobInput): Promise<CreateGenerationJobResult>;
	completeRequest(input: {
		requestId: string;
		leaseToken: string;
		quoteId: string;
		resultJobId: string;
	}): Promise<boolean>;
	failRequest(input: {
		requestId: string;
		leaseToken: string;
		errorCode: string;
	}): Promise<boolean>;
	getJob(jobId: string): Promise<{ id: string; status: string } | null>;
	dispatch: typeof dispatchCreatedGeneration;
}

const defaultDependencies: RetryGenerationDependencies = {
	now: () => new Date(),
	resumeRequest: (input) => resumeGenerationRetryRequest(input, db),
	findSource: ({ userId, jobId }) =>
		db.generationJob.findFirst({
			where: {
				executionEngine: "legacy",
				id: jobId,
				ownerType: "USER",
				ownerId: userId,
				status: "FAILED",
				serviceClass: "STANDARD",
			},
			select: {
				id: true,
				productKey: true,
				serviceClass: true,
				fundingSource: true,
				editSessionId: true,
				parentJobId: true,
				imagePassReservation: { select: { status: true } },
				assets: {
					where: { role: "INPUT" },
					orderBy: [{ position: "asc" }, { id: "asc" }],
					select: { assetId: true, assetChecksum: true },
				},
				quote: { select: { credits: true, inputSnapshot: true, pricingSnapshot: true } },
				editSession: { select: { ownerType: true, ownerId: true, rootAssetId: true } },
			},
		}),
	assertAllowed: (input) => assertGenerationAllowed(input),
	claimRequest: (input) => claimGenerationRetryRequest(input, db),
	createAdapter: () => createTextModerationAdapter(process.env),
	persistApproved: (input) => createGenerationRetryQuoteCheckpoint(input, db),
	findCheckpointQuote: (quoteId) =>
		db.generationQuote.findUnique({ where: { id: quoteId }, select: { id: true } }),
	recordDenied: async (evidence) => {
		await db.$transaction((tx) =>
			recordTextModerationOutcome(
				{ targetType: "TEXT_ATTEMPT", targetId: evidence.inputFingerprint, moderation: evidence },
				tx,
			),
		);
		await db.auditLog.create({
			data: {
				action: "MEDIA_TEXT_MODERATION_BLOCKED",
				targetType: "GENERATION_RETRY_REQUEST",
				targetId: evidence.inputFingerprint,
				after: { ...evidence },
				metadata: {},
			},
		});
	},
	createJob: (input) => createGenerationJobTransaction(input, db),
	completeRequest: (input) => completeGenerationRetryRequest(input, db),
	failRequest: (input) => failGenerationRetryRequest(input, db),
	getJob: (jobId) =>
		db.generationJob.findUnique({ where: { id: jobId }, select: { id: true, status: true } }),
	dispatch: dispatchCreatedGeneration,
};

export async function retryGenerationForUser(
	userId: string,
	input: { jobId: string; idempotencyKey: string; fundingSource?: GenerationFundingSource },
	dependencies: RetryGenerationDependencies = defaultDependencies,
	defer?: RequestDefer,
): Promise<{ jobId: string; status: string; replayed: boolean }> {
	let claim = await dependencies.resumeRequest({
		ownerType: "USER",
		ownerId: userId,
		submittedByUserId: userId,
		sourceJobId: input.jobId,
		idempotencyKey: input.idempotencyKey,
		expectedFundingSource: input.fundingSource ?? "CREDITS",
		now: dependencies.now(),
	});
	let selection: ReturnType<RetryGenerationDependencies["createAdapter"]> | undefined;
	if (!claim) {
		const source = await dependencies.findSource({ userId, jobId: input.jobId });
		if (!source || source.serviceClass !== "STANDARD") throw new Error("NOT_FOUND");
		if (source.fundingSource === "IMAGE_PASS" && source.imagePassReservation?.status !== "RELEASED")
			throw new Error("IMAGE_PASS_UNAVAILABLE");
		const productKey = source.productKey;
		if (!isEzPicProductKey(productKey)) throw new Error("MODEL_DISABLED");
		const normalizedInput = mediaModelInputSchema.parse(
			retrySourceInputSnapshot(source.quote.inputSnapshot),
		);
		const editContext = retryEditContextForSource(userId, source, normalizedInput);
		const receipts = retryPairReceipts(
			userId,
			productKey,
			normalizedInput,
			source.assets,
			editContext,
			source.quote.inputSnapshot,
			dependencies.now(),
		);
		const currentQuote = buildMediaQuote({
			productKey,
			input: normalizedInput,
			fundingSource: input.fundingSource,
			...(quoteRequiresPaidImageAccess(source.quote.pricingSnapshot)
				? { generationAccess: "paid" as const }
				: {}),
			// Rebuilding prices must not silently upgrade an older pass quote's coverage.
			...(source.fundingSource === "IMAGE_PASS"
				? {
						imagePassBenefitPolicy: quoteImagePassBenefitPolicy(source.quote.pricingSnapshot),
					}
				: {}),
		});
		// Retry has no new price confirmation. A different credit amount requires a new draft.
		if (input.fundingSource !== "IMAGE_PASS" && currentQuote.credits !== source.quote.credits)
			throw new Error("PRICE_CHANGED");
		selection = dependencies.createAdapter();
		const operation: GenerationRetryOperation = {
			sourceJobId: source.id,
			productKey,
			normalizedInput,
			...receipts,
			inputAssets: source.assets.map(({ assetId, assetChecksum }) => ({
				assetId,
				assetChecksum,
			})),
			catalogVersion: currentQuote.catalogVersion,
			pricingVersion: currentQuote.pricingVersion,
			credits: currentQuote.credits.toString(),
			costMicros: currentQuote.costMicros.toString(),
			pricingSnapshot: currentQuote.pricingSnapshot,
			moderationProvider: selection.provider,
			moderationRuleVersion: TEXT_MODERATION_RULE_VERSION,
			assetModerationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			assetModerationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			...(editContext ? { editContext } : {}),
		};
		claim = await dependencies.claimRequest({
			ownerType: "USER",
			ownerId: userId,
			submittedByUserId: userId,
			idempotencyKey: input.idempotencyKey,
			operation,
			now: dependencies.now(),
		});
	}

	if (claim.outcome === "SUCCEEDED") {
		const resultJob = await dependencies.getJob(claim.resultJobId);
		if (!resultJob) throw new Error("GENERATION_RETRY_RESULT_MISSING");
		return { jobId: resultJob.id, status: resultJob.status, replayed: true };
	}
	if (claim.outcome === "IN_PROGRESS") throw new Error("GENERATION_RETRY_IN_PROGRESS");
	if (claim.outcome === "FAILED") throw new Error(claim.errorCode);
	const operation = claim.operation;
	const fundingSource = generationFundingSource(operation.pricingSnapshot);
	if (fundingSource !== (input.fundingSource ?? "CREDITS"))
		throw new Error("GENERATION_FUNDING_CONFLICT");
	const productKey = productModelKeySchema.parse(operation.productKey);
	const normalizedInput = mediaModelInputSchema.parse(operation.normalizedInput);

	let jobCreated = false;
	let jobCreationStarted = false;
	try {
		if (!EZPIC_PRODUCT_KEYS.some((candidate) => candidate === productKey)) {
			throw new Error("PRICE_CHANGED");
		}
		const receipts = retryPairReceipts(
			userId,
			productKey,
			normalizedInput,
			operation.inputAssets,
			operation.editContext,
			operation,
			dependencies.now(),
		);
		await dependencies.assertAllowed({
			userId,
			fundingSource,
			imagePassBenefitPolicy: quoteImagePassBenefitPolicy(operation.pricingSnapshot),
			requiresPaidImageAccess: quoteRequiresPaidImageAccess(operation.pricingSnapshot),
			productKey,
			credits: BigInt(operation.credits),
			costMicros: BigInt(operation.costMicros),
			input: normalizedInput,
			...receipts,
			catalogVersion: operation.catalogVersion,
			pricingVersion: operation.pricingVersion,
			enforceProspectiveDailyBudget: false,
		});

		const quoteInput = {
			ownerType: "USER" as const,
			ownerId: userId,
			submittedByUserId: userId,
			productKey,
			catalogVersion: operation.catalogVersion,
			pricingVersion: operation.pricingVersion,
			credits: BigInt(operation.credits),
			costMicros: BigInt(operation.costMicros),
			inputSnapshot: {
				...normalizedInput,
				...receipts,
				...(operation.editContext ? { editContext: operation.editContext } : {}),
			},
			pricingSnapshot: operation.pricingSnapshot,
			expiresAt: new Date(dependencies.now().getTime() + 10 * 60_000),
		};
		if (
			operation.moderationRuleVersion !== TEXT_MODERATION_RULE_VERSION ||
			operation.assetModerationRuleVersion !== MEDIA_VERIFICATION_RULE_VERSION ||
			operation.assetModerationPolicyVersion !== MEDIA_VERIFICATION_POLICY_VERSION
		) {
			throw new Error("GENERATION_RETRY_POLICY_CHANGED");
		}
		if (!claim.quoteId) selection ??= dependencies.createAdapter();
		if (
			(selection?.provider ?? textModerationProviderForEnvironment(process.env)) !==
			operation.moderationProvider
		) {
			throw new Error("GENERATION_RETRY_MODERATION_PROVIDER_CHANGED");
		}
		const quote = claim.quoteId
			? await dependencies.findCheckpointQuote(claim.quoteId)
			: await moderateQuoteInput(quoteInput, {
					provider: selection!.provider,
					moderateText: (moderationInput) => selection!.adapter.moderateText(moderationInput),
					persistApproved: (moderation) =>
						dependencies.persistApproved({
							requestId: claim.requestId,
							leaseToken: claim.leaseToken,
							quote: { ...quoteInput, moderation },
							now: dependencies.now(),
						}),
					recordDenied: (evidence) => dependencies.recordDenied?.(evidence),
				});
		if (!quote) throw new Error("GENERATION_RETRY_QUOTE_CHECKPOINT_MISSING");
		jobCreationStarted = true;
		const created = await dependencies.createJob({
			ownerType: "USER",
			ownerId: userId,
			submittedByUserId: userId,
			quoteId: quote.id,
			idempotencyKey: input.idempotencyKey,
			inputAssetIds: operation.inputAssets.map((binding) => binding.assetId),
			expectedInputAssets: operation.inputAssets.map(({ assetId, assetChecksum }) => ({
				assetId,
				assetChecksum,
			})),
			expectedModerationRuleVersion: operation.moderationRuleVersion,
			expectedModerationProvider: operation.moderationProvider,
			...(operation.inputAssets.length
				? { expectedAssetModerationProvider: imageModerationProviderForEnvironment(process.env) }
				: {}),
			expectedAssetModerationRuleVersion: operation.assetModerationRuleVersion,
			expectedAssetModerationPolicyVersion: operation.assetModerationPolicyVersion,
			maximumDailyCostMicros: BigInt(DEFAULT_PRODUCT_CONFIG.budgets.maximumDailyUserCostMicros),
			maximumStorageBytes: maximumMediaStorageBytes(),
			validateCurrentEligibility: true,
			...(operation.editContext ? { edit: operation.editContext } : {}),
		});
		jobCreated = true;
		await dependencies.completeRequest({
			requestId: claim.requestId,
			leaseToken: claim.leaseToken,
			quoteId: quote.id,
			resultJobId: created.job.id,
		});
		await startCreatedGenerationDispatch(created, createFlowTiming(), defer, dependencies.dispatch);
		return { jobId: created.job.id, status: created.job.status, replayed: created.replayed };
	} catch (error) {
		const errorCode = stableMediaErrorCode(error);
		// Once createJob starts, an exception cannot prove that PostgreSQL did not
		// commit and only the acknowledgement was lost. Resolve the durable job by
		// the same idempotency key before deciding that this request failed.
		const mayHaveCommitted = jobCreationStarted || errorCode === "IDEMPOTENCY_CONFLICT";
		if (!jobCreated && mayHaveCommitted) {
			const recovered = await dependencies
				.resumeRequest({
					ownerType: "USER",
					ownerId: userId,
					submittedByUserId: userId,
					sourceJobId: input.jobId,
					expectedFundingSource: input.fundingSource ?? "CREDITS",
					idempotencyKey: input.idempotencyKey,
					now: dependencies.now(),
				})
				.catch(() => null);
			if (recovered?.outcome === "SUCCEEDED") {
				const resultJob = await dependencies.getJob(recovered.resultJobId);
				if (!resultJob) throw new Error("GENERATION_RETRY_RESULT_MISSING");
				return { jobId: resultJob.id, status: resultJob.status, replayed: true };
			}
			if (recovered?.outcome === "FAILED") throw new Error(recovered.errorCode);
		}
		if (!jobCreated && !mayHaveCommitted) {
			await dependencies
				.failRequest({
					requestId: claim.requestId,
					leaseToken: claim.leaseToken,
					errorCode,
				})
				.catch(() => undefined);
		}
		throw error;
	}
}

function retrySourceInputSnapshot(inputSnapshot: unknown): unknown {
	if (!isRecord(inputSnapshot)) return inputSnapshot;
	const { editContext: _editContext, ...modelInput } = inputSnapshot;
	// A pair's private receipts are revalidated separately, never sent as model input.
	if (modelInput.referenceAssetId !== undefined) {
		delete modelInput.temporaryReference;
		delete modelInput.referenceTemporary;
	}
	if (
		typeof modelInput.submissionFingerprint === "string" &&
		/^[a-f0-9]{64}$/.test(modelInput.submissionFingerprint)
	)
		delete modelInput.submissionFingerprint;
	return modelInput;
}

function retryEditContextForSource(
	userId: string,
	source: RetryGenerationSource,
	normalizedInput: ReturnType<typeof mediaModelInputSchema.parse>,
): GenerationRetryEditContext | undefined {
	const originalContext = quoteEditContext(source.quote.inputSnapshot);
	if (!source.editSessionId && !source.parentJobId && !source.editSession && !originalContext) {
		return undefined;
	}
	if (
		normalizedInput.kind !== "image-to-image" ||
		!source.editSessionId ||
		source.editSession?.ownerType !== "USER" ||
		source.editSession.ownerId !== userId ||
		!originalContext
	) {
		throw new Error("NOT_FOUND");
	}
	if (!source.parentJobId) {
		const rootAssetId = source.editSession.rootAssetId;
		if (
			(originalContext.kind !== "ROOT" && originalContext.kind !== "ROOT_RETRY") ||
			originalContext.rootAssetId !== rootAssetId ||
			normalizedInput.sourceAssetId !== rootAssetId ||
			(originalContext.kind === "ROOT_RETRY" &&
				originalContext.editSessionId !== source.editSessionId)
		) {
			throw new Error("NOT_FOUND");
		}
		return { kind: "ROOT_RETRY", editSessionId: source.editSessionId, rootAssetId };
	}
	if (
		originalContext.kind !== "CHILD" ||
		originalContext.parentJobId !== source.parentJobId ||
		originalContext.editSessionId !== source.editSessionId ||
		originalContext.sourceAssetId !== normalizedInput.sourceAssetId
	) {
		throw new Error("NOT_FOUND");
	}
	return {
		kind: "CHILD",
		parentJobId: source.parentJobId,
		editSessionId: source.editSessionId,
		sourceAssetId: normalizedInput.sourceAssetId,
	};
}

function retryPairReceipts(
	userId: string,
	productKey: string,
	normalizedInput: ReturnType<typeof mediaModelInputSchema.parse>,
	assets: { assetId: string; assetChecksum: string }[],
	editContext: GenerationRetryEditContext | undefined,
	snapshot: unknown,
	now: Date,
): { temporaryReference?: TemporaryReference; referenceTemporary?: TemporaryReference } {
	if (!isRecord(snapshot)) throw new Error("NOT_FOUND");
	if (normalizedInput.kind !== "image-to-image" || normalizedInput.referenceAssetId === undefined) {
		if (
			assets.length > 1 ||
			snapshot.temporaryReference !== undefined ||
			snapshot.referenceTemporary !== undefined
		)
			throw new Error("NOT_FOUND");
		return {};
	}
	if (
		!isReferencePair(productKey, normalizedInput) ||
		!editContext ||
		(editContext.kind === "CHILD" ? editContext.sourceAssetId : editContext.rootAssetId) !==
			normalizedInput.sourceAssetId ||
		assets.length !== 2 ||
		assets[0]?.assetId !== normalizedInput.sourceAssetId ||
		assets[1]?.assetId !== normalizedInput.referenceAssetId
	)
		throw new Error("NOT_FOUND");
	const read = (value: unknown, index: number) => {
		const receipt = temporaryReferenceSchema.parse(value);
		const asset = assets[index]!;
		assertTemporaryReferenceUsable(receipt, userId, asset.assetId, now);
		if (receipt.checksum !== asset.assetChecksum) throw new Error("ASSET_NOT_READY");
		return receipt;
	};
	if (editContext.kind === "CHILD" && snapshot.temporaryReference !== undefined)
		throw new Error("TEMPORARY_REFERENCE_INVALID");
	return {
		...(snapshot.temporaryReference === undefined
			? {}
			: { temporaryReference: read(snapshot.temporaryReference, 0) }),
		...(snapshot.referenceTemporary === undefined
			? {}
			: { referenceTemporary: read(snapshot.referenceTemporary, 1) }),
	};
}

function quoteImagePassBenefitPolicy(snapshot: unknown): unknown {
	return isRecord(snapshot) ? snapshot.imagePassBenefitPolicy : undefined;
}

function quoteRequiresPaidImageAccess(snapshot: unknown): boolean {
	return isRecord(snapshot) && snapshot.requiresPaidImageAccess === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export const retryGeneration = protectedProcedure
	.route({ method: "POST", path: "/media/jobs/{jobId}/retry", tags: ["Media"] })
	.input(
		z.object({
			fundingSource: z.enum(["CREDITS", "IMAGE_PASS"]).optional(),
			jobId: z.string().min(1).max(128),
			idempotencyKey: z.string().trim().min(8).max(128),
		}),
	)
	.handler(async ({ context: { user, defer }, input }) => {
		try {
			return await retryGenerationForUser(user.id, input, defaultDependencies, defer);
		} catch (error) {
			throw toMediaOrpcError(error);
		}
	});
