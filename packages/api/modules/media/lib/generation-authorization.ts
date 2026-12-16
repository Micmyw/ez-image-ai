import { getExecutableCatalogEntry } from "@repo/ai/media/catalog/catalog";
import {
	configuredRouteGraphOptionsFromEnvironment,
	type ExecutableRouteGraphOptions,
} from "@repo/ai/media/catalog/routing";
import type { MediaModelInput } from "@repo/ai/media/catalog/schemas";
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
import { getSnapshotReader } from "@repo/database/client";
import { readGenerationPreflight } from "@repo/database/media-generation-preflight";
import { loadImageAdminTestSkuKeys } from "@repo/database/media-image-admin-test-access";
import {
	assertImagePassAvailable,
	assertImagePassSelection,
	assertImagePassBenefitSelection,
	generationFundingSource,
	type GenerationFundingSource,
} from "@repo/database/media-image-passes";
import { canReceiveNewFreeAllowance } from "@repo/utils/free-eligibility";

import { grantMissingLoginBonus } from "./free-plan-credits";
import { generationEligibilityRejection } from "./generation-eligibility-reason";
import { resolvePlanAccess } from "./plan-entitlement";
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
export async function guardGenerationRequest<T>(
	userId: string,
	read: (userId: string, action: "media:generation" | "media:quote") => Promise<T>,
	action: "media:generation" | "media:quote" = "media:generation",
): Promise<{ receipt: GenerationRateLimitReceipt; value: T }> {
	const value = await read(userId, action);
	const receipt = Object.freeze({ [rateLimitReceiptBrand]: true as const });
	rateLimitReceiptOwners.set(receipt, { userId, action });
	return { receipt, value };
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
	needsLoginBonus?: boolean;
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
	loadAccess(
		input: GenerationAuthorizationInput,
		paidTool: boolean,
	): Promise<GenerationAccessSnapshot>;
}

const productionDependencies: GenerationAuthorizationDependencies = {
	enforceRateLimit: enforceMediaRateLimit,
	ensureFreeCredits: grantMissingLoginBonus,
	async loadAccess(input, paidTool) {
		const reader = getSnapshotReader();
		const now = new Date();
		const sourceAssetId = "sourceAssetId" in input.input ? input.input.sourceAssetId : undefined;
		if (input.temporaryReference)
			assertTemporaryReferenceUsable(input.temporaryReference, input.userId, sourceAssetId ?? "");
		const graph = input.routeGraphOptions;
		const access = await readGenerationPreflight(
			{
				ownerId: input.userId,
				now,
				checkDailyCost: input.enforceProspectiveDailyBudget !== false,
				imagePass: input.fundingSource === "IMAGE_PASS",
				...(!paidTool && input.fundingSource !== "IMAGE_PASS" && canReceiveNewFreeAllowance()
					? { loginBonusBelow: input.credits }
					: {}),
				checkProduct: graph ? undefined : input.productKey,
				sourceAssetId: input.temporaryReference ? undefined : sourceAssetId,
			},
			reader,
		);
		const planAccess = resolvePlanAccess(access.paidPlan);
		const sourceAsset = input.temporaryReference
			? {
					mimeType: input.temporaryReference.contentType,
					byteSize: BigInt(input.temporaryReference.bytes),
				}
			: access.mimeType
				? { mimeType: access.mimeType, byteSize: access.byteSize }
				: null;
		const skuKey = "skuKey" in input.input ? input.input.skuKey : undefined;
		const planIncludesSelection = planIncludesImageSelection(
			planAccess.entitlement,
			input.productKey,
			skuKey,
		);
		const hasPaidImageAccess = planAccess.hasEffectivePaidSubscription || access.hasPaidCredits;
		const requiresIndependentPassAccess = paidTool && !hasPaidImageAccess;
		const adminTestIncludesSelection =
			input.fundingSource !== "IMAGE_PASS" &&
			!hasPaidImageAccess &&
			!planIncludesSelection &&
			(await loadImageAdminTestSkuKeys(input.userId, reader)).some((sku) => sku === skuKey);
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
							reader,
						).then(() => true),
						imagePassIncludesModelAccess: !planIncludesSelection || requiresIndependentPassAccess,
					}
				: {}),
			generationEnabled: graph?.generationEnabled !== false,
			modelDisabled: access.disabled || Boolean(graph?.disabledProductKeys?.has(input.productKey)),
			spendableCredits: access.spendableCredits,
			needsLoginBonus: access.needsLoginBonus,
			creditDebt: access.creditDebt,
			dailyCostMicros: access.dailyCostMicros,
			storageUsageBytes: access.storageUsageBytes,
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
	let access = await dependencies.loadAccess(input, paidTool);
	// Only a missing lifetime receipt can change a short balance. The locked
	// grant rechecks ownership and the receipt before writing.
	if (
		fundingSource === "CREDITS" &&
		!paidTool &&
		access.needsLoginBonus &&
		access.spendableCredits < input.credits &&
		dependencies.ensureFreeCredits
	) {
		await dependencies.ensureFreeCredits(input.userId);
		access = await dependencies.loadAccess(input, paidTool);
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
	routeGraphOptions: ExecutableRouteGraphOptions = configuredRouteGraphOptionsFromEnvironment(),
): boolean {
	return !modelDisabled && Boolean(getExecutableCatalogEntry(productKey, routeGraphOptions));
}

export function isUsableGenerationSourceAsset(
	input: MediaModelInput,
	asset: { mimeType: string } | null,
): boolean {
	if (!("sourceAssetId" in input)) return true;
	return Boolean(asset && ["image/jpeg", "image/png", "image/webp"].includes(asset.mimeType));
}
