import {
	getExecutableCatalogEntry,
	getCatalogImageSpecCell,
	quoteCatalogInput,
} from "@repo/ai/media/catalog/catalog";
import {
	imageFormatCostAllowance,
	GPT_IMAGE_26_COST_BASIS,
} from "@repo/ai/media/catalog/gpt-image-26";
import { textImageRoutes } from "@repo/ai/media/catalog/image-input-routes";
import {
	createRouteGraphSnapshot,
	configuredRouteGraphOptionsFromEnvironment,
	parseRouteGraphSnapshot,
	type ExecutableRouteGraphOptions,
} from "@repo/ai/media/catalog/routing";
import type { MediaModelInput } from "@repo/ai/media/catalog/schemas";
import {
	DEFAULT_PRODUCT_CONFIG,
	MOTION_LAYERS,
	KIE_POLICY_REJECTION_BILLING_POLICY,
	OUTPUT_MODERATION_BILLING_POLICY,
	isGptImage26Sku,
	type ProductModelKey,
} from "@repo/config";
import { IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY } from "@repo/config/image-pass";
import type { Prisma } from "@repo/database";
import {
	assertImagePassSelection,
	assertImagePassBenefitSelection,
	generationFundingSource,
	type GenerationFundingSource,
} from "@repo/database/media-image-passes";

import { publicToolPrompt } from "./public-tool-prompt";

export function buildMediaQuote(
	input: {
		productKey: ProductModelKey;
		input: MediaModelInput;
		fundingSource?: GenerationFundingSource;
		generationAccess?: "paid";
		/** Server-only retry input; an explicit undefined preserves an unmarked historical policy. */
		imagePassBenefitPolicy?: unknown;
	},
	routeGraphOptions: ExecutableRouteGraphOptions = configuredRouteGraphOptionsFromEnvironment(),
) {
	if (!DEFAULT_PRODUCT_CONFIG.features.mediaGeneration) throw new Error("MODEL_DISABLED");
	const quote = quoteCatalogInput(input);
	const layered = quote.skuKey === MOTION_LAYERS.skuKey;
	const count = layered ? MOTION_LAYERS.count : 1;
	const fundingSource = generationFundingSource({ fundingSource: input.fundingSource });
	const imagePassBenefitPolicy = Object.hasOwn(input, "imagePassBenefitPolicy")
		? input.imagePassBenefitPolicy
		: IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY;
	if (fundingSource === "IMAGE_PASS") {
		assertImagePassBenefitSelection({
			skuKey: quote.skuKey,
			imagePassBenefitPolicy,
			outputFormat: "outputFormat" in input.input ? input.input.outputFormat : undefined,
		});
		assertImagePassSelection({
			productKey: input.productKey,
			skuKey: quote.skuKey,
			requestedOutputCount: count,
		});
	}
	const entry = getExecutableCatalogEntry(input.productKey, routeGraphOptions);
	if (!entry) throw new Error("PROVIDER_UNAVAILABLE");
	const selectedCell = getCatalogImageSpecCell(entry, quote.skuKey);
	if (quote.skuKey && !selectedCell) throw new Error("PROVIDER_UNAVAILABLE");
	if (
		layered &&
		!selectedCell?.routes.some((route) =>
			entry.routes.some(
				(allowed) =>
					allowed.provider === route.provider && allowed.providerModelId === route.providerModelId,
			),
		)
	)
		throw new Error("PROVIDER_UNAVAILABLE");
	const selectedRoutes = (selectedCell?.routes ?? entry.routes).map((route) => ({
		...route,
		providerCostMicros: imageFormatCostAllowance(route.providerCostMicros, input.input),
	}));
	const routes =
		input.input.kind === "text-to-image"
			? textImageRoutes(selectedRoutes).filter((route) =>
					entry.routes.some(
						(current) =>
							current.provider === route.provider &&
							current.providerModelId === route.providerModelId,
					),
				)
			: selectedRoutes;
	if (!routes.length) throw new Error("PROVIDER_UNAVAILABLE");
	const routeGraph = createRouteGraphSnapshot({
		productKey: quote.productKey,
		catalogVersion: quote.catalogVersion,
		pricingVersion: quote.pricingVersion,
		routes,
	});
	if (routeGraph.maximumRouteCostMicros > DEFAULT_PRODUCT_CONFIG.budgets.maximumJobCostMicros)
		throw new Error("PROVIDER_UNAVAILABLE");
	const routeGraphSnapshot: Prisma.InputJsonObject = {
		allowedRoutes: routeGraph.allowedRoutes.map((route) => ({
			provider: route.provider,
			providerModelId: route.providerModelId,
			providerCostMicros: route.providerCostMicros,
			weight: route.weight,
		})),
		graphFingerprint: routeGraph.graphFingerprint,
		maximumRouteCostMicros: routeGraph.maximumRouteCostMicros,
	};
	const pricingSnapshot: Prisma.InputJsonObject = {
		...(layered || input.generationAccess === "paid" || publicToolPrompt(input.input.prompt)
			? { requiresPaidImageAccess: true }
			: {}),
		...(quote.skuKey && isGptImage26Sku(quote.skuKey)
			? {
					providerCostBasis: GPT_IMAGE_26_COST_BASIS,
					retailPolicy: "fixed-image-format-credits-v1",
				}
			: {}),
		...(fundingSource === "IMAGE_PASS"
			? {
					fundingSource,
					imagePassUnits: 1,
					...(imagePassBenefitPolicy === undefined
						? {}
						: { imagePassBenefitPolicy: imagePassBenefitPolicy as Prisma.InputJsonObject }),
				}
			: {}),
		...(fundingSource === "CREDITS"
			? { kiePolicyRejectionBillingPolicy: KIE_POLICY_REJECTION_BILLING_POLICY }
			: {}),
		outputModerationBillingPolicy: OUTPUT_MODERATION_BILLING_POLICY,
		...(quote.skuKey ? { skuKey: quote.skuKey } : {}),
		credits: quote.credits,
		maximumJobCostMicros: DEFAULT_PRODUCT_CONFIG.budgets.maximumJobCostMicros,
		routeGraph: routeGraphSnapshot,
		settlementPolicy: {
			unitCredits: (layered ? MOTION_LAYERS.unitCredits : quote.credits).toString(),
			requestedOutputCount: count,
			maxCharge: quote.credits.toString(),
		},
	};
	return {
		...quote,
		credits: BigInt(quote.credits),
		costMicros: BigInt(routeGraph.maximumRouteCostMicros),
		pricingSnapshot,
	};
}

/**
 * A quote freezes its provider/model routes. If configuration removes every frozen route,
 * the user must requote rather than reserve credits for a later manual-recovery job.
 */
export function assertFrozenQuoteRouteGraphIsCurrent(
	quote: {
		productKey: ProductModelKey;
		catalogVersion: string;
		pricingVersion: string;
		pricingSnapshot: unknown;
	},
	routeGraphOptions: ExecutableRouteGraphOptions,
): void {
	const pricingSnapshot = objectRecord(quote.pricingSnapshot);
	const routeGraph = parseRouteGraphSnapshot({
		productKey: quote.productKey,
		catalogVersion: quote.catalogVersion,
		pricingVersion: quote.pricingVersion,
		routeGraph: pricingSnapshot?.routeGraph,
	});
	const currentEntry = getExecutableCatalogEntry(quote.productKey, routeGraphOptions);
	if (!routeGraph || !currentEntry) throw new Error("PRICE_CHANGED");
	const hasCurrentFrozenRoute = routeGraph.allowedRoutes.some((frozenRoute) =>
		currentEntry.routes.some(
			(currentRoute) =>
				currentRoute.provider === frozenRoute.provider &&
				currentRoute.providerModelId === frozenRoute.providerModelId,
		),
	);
	if (!hasCurrentFrozenRoute) throw new Error("PRICE_CHANGED");
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
