import {
	createExecutableRouteGraph,
	executableRouteGraphOptionsFromEnvironment,
	type ExecutableRouteGraphOptions,
	type MediaModelInput,
} from "@repo/ai";
import {
	DEFAULT_PRODUCT_CONFIG,
	acceptsNanoBanana3Reference,
	assertTemporaryReferenceUsable,
	type TemporaryReference,
	getImageProductSelectionContract,
	PLAN_ENTITLEMENTS,
	planIncludesImageSelection,
	type PlanId,
	type ProductModelKey,
} from "@repo/config";
import { unexpiredStorageReservations } from "@repo/database";
import { db } from "@repo/database/client";
import { loadImageAdminTestSkuKeys } from "@repo/database/media-image-admin-test-access";
import { hasSpendablePurchasedImageCredits } from "@repo/database/media-image-credit-access";
import {
	assertImagePassAvailable,
	assertImagePassSelection,
	assertImagePassBenefitSelection,
	generationFundingSource,
	type GenerationFundingSource,
} from "@repo/database/media-image-passes";

import { ensureFreePlanCreditsForGeneration } from "./free-plan-credits";
import { generationEligibilityRejection } from "./generation-eligibility-reason";
import { loadUserPlanAccess } from "./plan-entitlement";
import { publicToolPrompt } from "./public-tool-prompt";
import { enforceMediaRateLimit } from "./rate-limit";
import { maximumMediaStorageBytes } from "./storage-limits";

const rateLimitReceiptBrand: unique symbol = Symbol("generation-rate-limit-receipt");
export interface GenerationRateLimitReceipt {
	readonly [rateLimitReceiptBrand]: true;
}
const rateLimitReceiptOwners = new WeakMap<
	GenerationRateLimitReceipt,
	{ userId: string; action: string }
>();

/** Issued only after this incoming request passes the real flood guard. Never serialized. */
export async function createGenerationRateLimitReceipt(
	userId: string,
	enforceRateLimit: typeof enforceMediaRateLimit = enforceMediaRateLimit,
	action: "media:generation" | "media:quote" = "media:generation",
): Promise<GenerationRateLimitReceipt> {
	await enforceRateLimit(userId, action);
	const receipt = Object.freeze({ [rateLimitReceiptBrand]: true as const });
	rateLimitReceiptOwners.set(receipt, { userId, action });
	return receipt;
}

export interface GenerationAccessSnapshot {
	/** Effective subscription or remaining purchased credits; never inferred from a bonus balance. */
	hasPaidImageAccess?: boolean;
	/** Current server-owned grant for this exact image SKU; credits are still charged. */
	adminTestIncludesSelection?: boolean;
	imagePassAvailable?: boolean;
	/** Server-verified available new paid pass covering this exact selection. */
	imagePassIncludesModelAccess?: boolean;
	generationEnabled: boolean;
	modelDisabled: boolean;
	spendableCredits: bigint;
	creditDebt: bigint;
	dailyCostMicros: bigint;
	storageUsageBytes: bigint;
	maximumStorageBytes: bigint | null;
	planId: PlanId;
	sourceAssetReady: boolean;
	sourceAssetBytes: bigint | null;
	sourceAssetMimeType?: string;
}

export interface GenerationAuthorizationInput {
	fundingSource?: GenerationFundingSource;
	/** Restrictive paid-template context frozen in the server quote. */
	requiresPaidImageAccess?: boolean;
	/** Frozen server quote benefit policy; never read directly from the request. */
	imagePassBenefitPolicy?: unknown;
	/** Server-selected HTTP flood bucket; never a customer credit or trial counter. */
	rateLimitAction?: "media:quote" | "media:generation";
	/** Request-local capability; a client object or another owner cannot satisfy it. */
	rateLimitReceipt?: GenerationRateLimitReceipt;
	/** Server-verified receipt; never populated from unvalidated request metadata. */
	temporaryReference?: TemporaryReference;
	userId: string;
	productKey: ProductModelKey;
	credits: bigint;
	costMicros: bigint;
	input: MediaModelInput;
	catalogVersion?: string;
	pricingVersion?: string;
	enforceProspectiveDailyBudget?: boolean;
	routeGraphOptions?: ExecutableRouteGraphOptions;
}

interface GenerationAuthorizationDependencies {
	enforceRateLimit(userId: string, action: string): Promise<void>;
	isEnvironmentGenerationEnabled?(): boolean;
	ensureFreeCredits?(userId: string): Promise<unknown>;
	loadAccess(input: GenerationAuthorizationInput): Promise<GenerationAccessSnapshot>;
}

const productionDependencies: GenerationAuthorizationDependencies = {
	enforceRateLimit: enforceMediaRateLimit,
	ensureFreeCredits: ensureFreePlanCreditsForGeneration,
	async loadAccess(input) {
		const now = new Date();
		const startOfDay = new Date(now);
		startOfDay.setUTCHours(0, 0, 0, 0);
		const sourceAssetId = "sourceAssetId" in input.input ? input.input.sourceAssetId : undefined;
		if (input.temporaryReference)
			assertTemporaryReferenceUsable(input.temporaryReference, input.userId, sourceAssetId ?? "");
		const [
			blocked,
			modelDisabled,
			account,
			spendableLots,
			dailyCost,
			storageUsage,
			planAccess,
			sourceAsset,
		] = await Promise.all([
			// The request's route graph already includes these runtime overrides.
			input.routeGraphOptions
				? Promise.resolve(
						input.routeGraphOptions.generationEnabled === false ? { blocked: true } : null,
					)
				: db.runtimeConfigOverride.findFirst({
						where: {
							active: true,
							configKey: "media.generation.enabled",
							value: { equals: false },
						},
					}),
			input.routeGraphOptions
				? Promise.resolve(
						input.routeGraphOptions.disabledProductKeys?.has(input.productKey)
							? { blocked: true }
							: null,
					)
				: db.runtimeConfigOverride.findFirst({
						where: {
							active: true,
							configKey: `media.model.${input.productKey}.enabled`,
							value: { equals: false },
						},
					}),
			db.creditAccount.findUnique({
				where: { ownerType_ownerId: { ownerType: "USER", ownerId: input.userId } },
			}),
			db.creditLot.aggregate({
				where: {
					account: { ownerType: "USER", ownerId: input.userId },
					remainingAmount: { gt: 0n },
					OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
				},
				_sum: { remainingAmount: true },
			}),
			db.generationQuote.aggregate({
				where: {
					ownerType: "USER",
					ownerId: input.userId,
					job: { isNot: null },
					createdAt: { gte: startOfDay },
				},
				_sum: { costMicros: true },
			}),
			db.storageUsageReservation.aggregate({
				where: {
					ownerType: "USER",
					ownerId: input.userId,
					status: { in: ["ACTIVE", "COMMITTED"] },
					...unexpiredStorageReservations(now),
				},
				_sum: { bytes: true },
			}),
			loadUserPlanAccess(input.userId, { now }),
			input.temporaryReference
				? Promise.resolve({
						mimeType: input.temporaryReference.contentType,
						byteSize: BigInt(input.temporaryReference.bytes),
					})
				: sourceAssetId
					? db.mediaAsset.findFirst({
							where: {
								id: sourceAssetId,
								ownerType: "USER",
								ownerId: input.userId,
								status: "READY",
								deletedAt: null,
								OR: [{ deleteAfter: null }, { deleteAfter: { gt: now } }],
							},
							select: { mimeType: true, byteSize: true },
						})
					: Promise.resolve(null),
		]);
		const skuKey = "skuKey" in input.input ? input.input.skuKey : undefined;
		const planIncludesSelection = planIncludesImageSelection(
			planAccess.entitlement,
			input.productKey,
			skuKey,
		);
		const hasPaidImageAccess =
			planAccess.hasEffectivePaidSubscription ||
			(input.fundingSource !== "IMAGE_PASS" &&
				(!planIncludesSelection ||
					input.requiresPaidImageAccess ||
					Boolean(publicToolPrompt(input.input.prompt))) &&
				(await hasSpendablePurchasedImageCredits(input.userId, db)));
		const requiresIndependentPassAccess =
			(input.requiresPaidImageAccess || Boolean(publicToolPrompt(input.input.prompt))) &&
			!hasPaidImageAccess;
		const adminTestIncludesSelection =
			input.fundingSource !== "IMAGE_PASS" &&
			!hasPaidImageAccess &&
			!planIncludesSelection &&
			(await loadImageAdminTestSkuKeys(input.userId, db)).some((sku) => sku === skuKey);
		return {
			hasPaidImageAccess,
			adminTestIncludesSelection,
			...(input.fundingSource === "IMAGE_PASS"
				? {
						imagePassAvailable: await assertImagePassAvailable(
							{
								ownerId: input.userId,
								productKey: input.productKey,
								skuKey: "skuKey" in input.input ? input.input.skuKey : undefined,
								imagePassBenefitPolicy: input.imagePassBenefitPolicy,
								outputFormat: "outputFormat" in input.input ? input.input.outputFormat : undefined,
								requestedOutputCount: 1,
								requireModelAccess: !planIncludesSelection || requiresIndependentPassAccess,
							},
							db,
						).then(() => true),
						imagePassIncludesModelAccess: !planIncludesSelection || requiresIndependentPassAccess,
					}
				: {}),
			generationEnabled: !blocked,
			modelDisabled: Boolean(modelDisabled),
			spendableCredits: spendableLots._sum.remainingAmount ?? 0n,
			creditDebt: account?.creditDebt ?? 0n,
			dailyCostMicros: dailyCost._sum.costMicros ?? 0n,
			storageUsageBytes: storageUsage._sum.bytes ?? 0n,
			maximumStorageBytes: planAccess.hasEffectivePaidSubscription
				? null
				: maximumMediaStorageBytes(),
			planId: planAccess.entitlement.id,
			sourceAssetReady: isUsableGenerationSourceAsset(input.input, sourceAsset),
			sourceAssetMimeType: sourceAsset?.mimeType,
			sourceAssetBytes: sourceAsset?.byteSize ?? null,
		};
	},
};

export async function assertGenerationAllowed(
	input: GenerationAuthorizationInput,
	dependencies: GenerationAuthorizationDependencies = productionDependencies,
): Promise<void> {
	const generationEnabled =
		dependencies.isEnvironmentGenerationEnabled?.() ??
		process.env.MEDIA_GENERATION_ENABLED === "true";
	if (!generationEnabled) {
		throw generationEligibilityRejection("MODEL_DISABLED");
	}
	const fundingSource = generationFundingSource({ fundingSource: input.fundingSource });
	if (fundingSource === "IMAGE_PASS") {
		assertImagePassBenefitSelection({
			skuKey: "skuKey" in input.input ? input.input.skuKey : undefined,
			imagePassBenefitPolicy: input.imagePassBenefitPolicy,
			outputFormat: "outputFormat" in input.input ? input.input.outputFormat : undefined,
		});
		assertImagePassSelection({
			productKey: input.productKey,
			skuKey: "skuKey" in input.input ? input.input.skuKey : undefined,
			requestedOutputCount: 1,
		});
	}
	if (input.rateLimitReceipt !== undefined) {
		const receipt = rateLimitReceiptOwners.get(input.rateLimitReceipt);
		if (
			receipt?.userId !== input.userId ||
			receipt.action !== (input.rateLimitAction ?? "media:generation")
		)
			throw generationEligibilityRejection("NOT_FOUND");
	} else {
		await dependencies.enforceRateLimit(input.userId, input.rateLimitAction ?? "media:generation");
	}
	if (
		(input.catalogVersion && input.catalogVersion !== DEFAULT_PRODUCT_CONFIG.catalogVersion) ||
		(input.pricingVersion && input.pricingVersion !== DEFAULT_PRODUCT_CONFIG.pricingVersion)
	) {
		throw generationEligibilityRejection("PRICE_CHANGED");
	}
	const paidTool = input.requiresPaidImageAccess || Boolean(publicToolPrompt(input.input.prompt));
	let access = await dependencies.loadAccess(input);
	// Login and the editor's balance read already issue the lifetime allowance.
	// Only an unfunded credit request needs the existing issuance-recovery path.
	if (
		fundingSource === "CREDITS" &&
		!paidTool &&
		access.spendableCredits < input.credits &&
		dependencies.ensureFreeCredits
	) {
		await dependencies.ensureFreeCredits(input.userId);
		access = await dependencies.loadAccess(input);
	}
	if (
		!access.generationEnabled ||
		access.modelDisabled ||
		!isCatalogModelEnabled(input.productKey, false, input.routeGraphOptions)
	) {
		throw generationEligibilityRejection("MODEL_DISABLED");
	}
	const entitlement = PLAN_ENTITLEMENTS.find((plan) => plan.id === access.planId);
	const hasPaidImageAccess = access.hasPaidImageAccess ?? access.planId !== "free";
	if (
		paidTool &&
		!hasPaidImageAccess &&
		!(fundingSource === "IMAGE_PASS" && access.imagePassIncludesModelAccess)
	)
		throw generationEligibilityRejection("ENTITLEMENT_REQUIRED");
	if (fundingSource === "IMAGE_PASS" && !access.imagePassAvailable)
		throw generationEligibilityRejection("IMAGE_PASS_INSUFFICIENT");
	// Only a verified new offer grants model access; historical passes retain
	// their original subscription requirement. Transactional reservation repeats it.
	if (
		!entitlement ||
		(!planIncludesImageSelection(
			entitlement,
			input.productKey,
			"skuKey" in input.input ? input.input.skuKey : undefined,
		) &&
			!(fundingSource === "IMAGE_PASS" && access.imagePassIncludesModelAccess) &&
			!(fundingSource === "CREDITS" && (hasPaidImageAccess || access.adminTestIncludesSelection)))
	) {
		throw generationEligibilityRejection("ENTITLEMENT_REQUIRED");
	}
	if (!access.sourceAssetReady) throw generationEligibilityRejection("ASSET_NOT_READY");
	if (
		input.productKey === "image-nano-banana-3" &&
		input.input.kind === "image-to-image" &&
		!acceptsNanoBanana3Reference(access.sourceAssetMimeType, input.input)
	)
		throw generationEligibilityRejection("IMAGE_INPUT_TYPE_UNSUPPORTED");
	const maximumInputBytes = Math.min(
		entitlement.maximumInputBytes,
		getImageProductSelectionContract(input.productKey)?.maximumInputBytes ??
			entitlement.maximumInputBytes,
	);
	if (
		"sourceAssetId" in input.input &&
		(access.sourceAssetBytes === null || access.sourceAssetBytes > BigInt(maximumInputBytes))
	) {
		throw generationEligibilityRejection("INPUT_TOO_LARGE");
	}
	if (access.creditDebt > 0n) throw generationEligibilityRejection("CREDIT_DEBT_OUTSTANDING");
	if (fundingSource === "CREDITS" && access.spendableCredits < input.credits)
		throw generationEligibilityRejection("INSUFFICIENT_CREDITS");
	if (
		access.maximumStorageBytes !== null &&
		access.storageUsageBytes >= access.maximumStorageBytes
	) {
		throw generationEligibilityRejection("STORAGE_QUOTA_EXCEEDED");
	}
	if (
		input.costMicros > BigInt(DEFAULT_PRODUCT_CONFIG.budgets.maximumJobCostMicros) ||
		((input.enforceProspectiveDailyBudget ?? true) &&
			access.dailyCostMicros + input.costMicros >
				BigInt(DEFAULT_PRODUCT_CONFIG.budgets.maximumDailyUserCostMicros))
	) {
		throw generationEligibilityRejection("BUDGET_EXCEEDED");
	}
}

export function isCatalogModelEnabled(
	productKey: ProductModelKey,
	modelDisabled: boolean,
	routeGraphOptions: ExecutableRouteGraphOptions = executableRouteGraphOptionsFromEnvironment(),
): boolean {
	return (
		!modelDisabled && Boolean(createExecutableRouteGraph(routeGraphOptions).getEntry(productKey))
	);
}

export function isUsableGenerationSourceAsset(
	input: MediaModelInput,
	asset: { mimeType: string } | null,
): boolean {
	if (!("sourceAssetId" in input)) return true;
	return Boolean(asset && ["image/jpeg", "image/png", "image/webp"].includes(asset.mimeType));
}
