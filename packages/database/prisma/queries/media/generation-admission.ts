import {
	DEFAULT_PRODUCT_CONFIG,
	EZPIC_PRODUCT_KEYS,
	getImageProductSelectionContract,
	resolvePlanEntitlement,
	planIncludesImageSelection,
} from "@repo/config";

import type { SnapshotReader } from "../../client";
import { readCurrentGenerationPolicy } from "./generation-preflight";
import { loadImageAdminTestSkuKeys } from "./image-admin-test-access";
import { hasSpendablePurchasedImageCredits } from "./image-credit-access";
import { assertImagePassAvailable, type GenerationFundingSource } from "./image-passes";

/** Transaction-current policy facts. Never accepts a cached plan from before a paid audit. */
export async function loadCurrentGenerationAdmission(
	input: {
		ownerId: string;
		ownerType?: "USER" | "ORGANIZATION";
		checkDailyCost?: boolean;
		productKey: string;
		costMicros: bigint;
		now: Date;
		fundingSource?: GenerationFundingSource;
		skuKey?: unknown;
		imagePassBenefitPolicy?: unknown;
		outputFormat?: unknown;
		requiresPaidImageAccess?: boolean;
	},
	tx: SnapshotReader,
) {
	const productKey = EZPIC_PRODUCT_KEYS.find((key) => key === input.productKey);
	if (!productKey) throw new Error("MODEL_DISABLED");
	const policy = await readCurrentGenerationPolicy(
		{
			ownerId: input.ownerId,
			ownerType: input.ownerType ?? "USER",
			checkProduct: productKey,
			now: input.now,
			checkDailyCost: input.checkDailyCost ?? false,
		},
		tx,
	);
	if (policy.disabled) throw new Error("MODEL_DISABLED");
	const plan = policy.paidPlan;
	const entitlement = resolvePlanEntitlement(plan?.metadata, plan?.name);
	const planIncludesProduct = planIncludesImageSelection(entitlement, productKey, input.skuKey);
	const needsPurchasedCreditAccess =
		!plan &&
		input.fundingSource !== "IMAGE_PASS" &&
		(!planIncludesProduct || input.requiresPaidImageAccess);
	if (needsPurchasedCreditAccess) {
		// Serialize qualification with spending and refund projections, then read fresh eligibility.
		await tx.$queryRaw`SELECT "id" FROM "credit_account" WHERE "ownerType" = 'USER' AND "ownerId" = ${input.ownerId} FOR UPDATE`;
	}
	const hasPaidImageAccess =
		Boolean(plan) ||
		(needsPurchasedCreditAccess && (await hasSpendablePurchasedImageCredits(input.ownerId, tx)));
	if (input.requiresPaidImageAccess && !hasPaidImageAccess && input.fundingSource !== "IMAGE_PASS")
		throw new Error("ENTITLEMENT_REQUIRED");
	if (!hasPaidImageAccess && !planIncludesProduct && input.fundingSource !== "IMAGE_PASS") {
		const testSkus = await loadImageAdminTestSkuKeys(input.ownerId, tx);
		if (!testSkus.some((sku) => sku === input.skuKey)) throw new Error("ENTITLEMENT_REQUIRED");
	}
	if (input.fundingSource === "IMAGE_PASS")
		await assertImagePassAvailable(
			{
				ownerId: input.ownerId,
				productKey,
				skuKey: input.skuKey,
				imagePassBenefitPolicy: input.imagePassBenefitPolicy,
				outputFormat: input.outputFormat,
				requireModelAccess:
					!planIncludesProduct || Boolean(input.requiresPaidImageAccess && !hasPaidImageAccess),
			},
			tx,
		);
	if (input.costMicros > BigInt(DEFAULT_PRODUCT_CONFIG.budgets.maximumJobCostMicros))
		throw new Error("BUDGET_EXCEEDED");
	return {
		...policy,
		maximumInputBytes: Math.min(
			entitlement.maximumInputBytes,
			getImageProductSelectionContract(productKey)?.maximumInputBytes ??
				entitlement.maximumInputBytes,
		),
	};
}
