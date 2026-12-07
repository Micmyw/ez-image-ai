import { isEditorProductKey } from "@media/lib/editor-recovery";
import type { PublicCatalogEntry } from "@repo/ai";
import type { ImageAspectRatio, ImageSkuKey } from "@repo/config/client";
import { DEFAULT_IMAGE_MODEL, isGuestTrialModel } from "@repo/config/guest-trial";

import type { GuestCapabilityProduct, GuestProductKey } from "./guest-draft-client";

export type LandingGeneratorStage =
	| "checking"
	| "ready"
	| "preparing"
	| "uploading"
	| "verifying"
	| "claiming"
	| "handoff"
	| "failed";

export type LandingDisabledReason =
	| "checking"
	| "unavailable"
	| "product"
	| "source"
	| "prompt"
	| "verification"
	| "busy";

export function landingCatalogProducts(
	products: readonly PublicCatalogEntry[],
	inputKind: "text-to-image" | "image-to-image",
): GuestCapabilityProduct[] {
	return products.flatMap((product) => {
		if (
			!isEditorProductKey(product.key) ||
			!product.inputKinds.includes(inputKind) ||
			!product.skuMatrix
		) {
			return [];
		}
		const skuMatrix = product.skuMatrix;
		const defaultCell = skuMatrix.cells.find((cell) => cell.skuKey === skuMatrix.defaultSkuKey);
		if (!defaultCell) return [];
		const hasSource = inputKind === "image-to-image";
		return [
			{
				key: product.key,
				label: product.label,
				description: product.description,
				credits: `${product.credits}` as `${number}`,
				accessHint:
					hasSource && isGuestTrialModel(product.key, defaultCell.skuKey)
						? "guest-trial"
						: "paid-account",
				aspectRatios: hasSource
					? defaultCell.aspectRatios
					: skuMatrix.cells.flatMap((cell) => cell.aspectRatios),
				skuMatrix,
			},
		];
	});
}

export function localizeLandingProducts(
	products: readonly GuestCapabilityProduct[],
	labels: {
		productLabel: (productKey: GuestProductKey) => string;
		productDescription: (productKey: GuestProductKey) => string;
		skuLabel: (skuKey: ImageSkuKey) => string;
	},
): GuestCapabilityProduct[] {
	return products.map((product) => ({
		...product,
		label: labels.productLabel(product.key),
		description: labels.productDescription(product.key),
		skuMatrix: {
			...product.skuMatrix,
			cells: product.skuMatrix.cells.map((cell) => ({
				...cell,
				label: labels.skuLabel(cell.skuKey),
			})),
		},
	}));
}

export function resolveLandingProductSelection(
	products: readonly GuestCapabilityProduct[],
	selectedProductKey: GuestProductKey | null,
	preserveRequestedSelection = false,
	context?: { hasSource: boolean; selectionSource: "implicit" | "explicit" },
): GuestProductKey | null {
	if (
		!products.length ||
		((preserveRequestedSelection || context?.selectionSource === "explicit") && selectedProductKey)
	)
		return selectedProductKey;
	// An automatically chosen text model is not a user's selection. Re-evaluate
	// that default when a reference arrives, using only an actual trial SKU.
	if (context?.hasSource && context.selectionSource === "implicit") {
		const trialProducts = products.filter(
			(product) =>
				product.accessHint === "guest-trial" &&
				product.skuMatrix.cells.some((cell) => isGuestTrialModel(product.key, cell.skuKey)),
		);
		const trial =
			trialProducts.find((product) => product.key === DEFAULT_IMAGE_MODEL.productKey) ??
			trialProducts[0];
		if (trial) return trial.key;
	}
	if (selectedProductKey && products.some((product) => product.key === selectedProductKey)) {
		return selectedProductKey;
	}

	return (
		products.find((product) => product.key === DEFAULT_IMAGE_MODEL.productKey)?.key ??
		products.find((product) => product.accessHint === "guest-trial")?.key ??
		products.at(0)?.key ??
		null
	);
}

export function resolveLandingAspectRatioSelection(
	product: GuestCapabilityProduct | null,
	selectedAspectRatio: ImageAspectRatio,
): ImageAspectRatio | null {
	if (!product) return null;
	if (product.aspectRatios.includes(selectedAspectRatio)) return selectedAspectRatio;
	return product.aspectRatios.includes("auto") ? "auto" : (product.aspectRatios[0] ?? null);
}

export function resolveLandingSkuSelection(
	product: GuestCapabilityProduct | null,
	selectedSkuKey: ImageSkuKey | null,
): ImageSkuKey | null {
	if (!product) return null;
	if (selectedSkuKey && product.skuMatrix.cells.some((cell) => cell.skuKey === selectedSkuKey)) {
		return selectedSkuKey;
	}
	return (
		product.skuMatrix.cells.find((cell) => cell.skuKey === product.skuMatrix.defaultSkuKey)
			?.skuKey ??
		product.skuMatrix.cells[0]?.skuKey ??
		null
	);
}

export function landingDisabledReason(input: {
	stage: LandingGeneratorStage;
	capabilityEnabled: boolean;
	productSelected: boolean;
	hasSource: boolean;
	requiresSource?: boolean;
	prompt: string;
	turnstileReady: boolean;
}): LandingDisabledReason | null {
	if (input.stage === "checking") return "checking";
	if (["preparing", "uploading", "verifying", "claiming", "handoff"].includes(input.stage))
		return "busy";
	if (!input.capabilityEnabled) return "unavailable";
	if (!input.productSelected) return "product";
	if ((input.requiresSource ?? true) && !input.hasSource) return "source";
	if (!input.prompt.trim()) return "prompt";
	if (!input.turnstileReady) return "verification";
	return null;
}
