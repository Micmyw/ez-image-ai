import {
	DEFAULT_PRODUCT_CONFIG,
	MOTION_LAYERS,
	getImageProductSelectionContract,
	parseImageSelection,
	getImageGenerationCredits,
	isGptImage26Sku,
	PRODUCT_CREDIT_COSTS,
	productModelKeySchema,
	type ImageSkuKey,
	type ProductModelKey,
} from "@repo/config";
import { supportsReferencePair } from "@repo/config/reference-image-editor";
import { z } from "zod";

import {
	GPT_IMAGE_2_5_FLARE_MATRIX,
	GPT_IMAGE_2_5_SUNBURST_MATRIX,
	SEEDREAM_4_MATRIX,
} from "./expanded-image-spec-matrices";
import { gptImage26Matrix } from "./gpt-image-26";
import { withTextImageRoutes } from "./image-input-routes";
import {
	getImageSpecCell,
	GPT_IMAGE_1_5_MATRIX,
	GPT_IMAGE_2_MATRIX,
	type ImageSpecCell,
	type ImageSpecMatrix,
	NANO_BANANA_2_MATRIX,
	NANO_BANANA_2_LITE_MATRIX,
	NANO_BANANA_MATRIX,
	NANO_BANANA_PRO_MATRIX,
	SEEDREAM_4_5_MATRIX,
	SEEDREAM_5_LITE_MATRIX,
	SEEDREAM_5_PRO_MATRIX,
} from "./image-spec-matrices";
import { MINIMAX_H3_IMAGE_MATRIX } from "./minimax-h3-image";
import { MOTION_LAYER_CELL, NANO_BANANA_3_MATRIX } from "./nano-banana-3";
import {
	isStaticDispatchRoute,
	type CatalogRoute,
	type ExecutableRouteGraphOptions,
} from "./routing";
import { mediaModelInputSchema, type MediaModelInput } from "./schemas";
import { SEEDREAM_5_5_IMAGE_MATRIX } from "./seedream-5-5";

export { getPublicProductCatalog } from "./public";

export interface CatalogEntry {
	key: ProductModelKey;
	label: string;
	description: string;
	mediaKind: "image" | "video";
	inputKinds: MediaModelInput["kind"][];
	credits: number;
	routes: readonly CatalogRoute[];
	imageSpecMatrix?: ImageSpecMatrix;
}

function imageSpecs(imageSpecMatrix: ImageSpecMatrix) {
	return { routes: imageSpecMatrix.cells.flatMap((cell) => cell.routes), imageSpecMatrix };
}

const CATALOG: Record<ProductModelKey, CatalogEntry> = {
	"image-seedream-5-5": {
		key: "image-seedream-5-5",
		label: "Seedream 5.5",
		description:
			"Precise image editing, realistic textures, clear text and transparent PNGs up to 2K",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-seedream-5-5"],
		...imageSpecs(SEEDREAM_5_5_IMAGE_MATRIX),
	},
	"image-minimax-h3": {
		key: "image-minimax-h3",
		label: "MiniMax H3 Image",
		description: "Create images and edit a reference with 1K, 2K, and 4K outputs",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-minimax-h3"],
		...imageSpecs(MINIMAX_H3_IMAGE_MATRIX),
	},
	"image-fast": {
		key: "image-fast",
		label: "Standard Edit",
		description: "Private prompt-based image editing at the Standard tier",
		mediaKind: "image",
		inputKinds: ["image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-fast"],
		routes: [
			{
				provider: "openrouter",
				providerModelId: "sourceful/riverflow-v2.5-fast",
				providerCostMicros: 23_000,
				weight: 100,
			},
		],
	},
	"image-quality": {
		key: "image-quality",
		label: "Quality Edit",
		description: "Private prompt-based image editing at the Quality tier",
		mediaKind: "image",
		inputKinds: ["image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-quality"],
		routes: [
			{
				provider: "openrouter",
				providerModelId: "sourceful/riverflow-v2.5-pro",
				providerCostMicros: 180_000,
				weight: 100,
			},
		],
	},
	"image-nano-banana-3": {
		key: "image-nano-banana-3",
		label: "Nano Banana 3",
		description:
			"Generate images and edit a photo at 1K to 8K, with native transparent PNG output.",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-nano-banana-3"],
		...imageSpecs(NANO_BANANA_3_MATRIX),
	},
	"image-nano-banana-2-lite": {
		key: "image-nano-banana-2-lite",
		label: "Nano Banana 2 Lite",
		description: "Image creation and reference editing with a fixed 1K output",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-nano-banana-2-lite"],
		...imageSpecs(NANO_BANANA_2_LITE_MATRIX),
	},
	"image-nano-banana": {
		key: "image-nano-banana",
		label: "Nano Banana",
		description: "Image creation and reference editing with a focused standard output",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-nano-banana"],
		...imageSpecs(NANO_BANANA_MATRIX),
	},
	"image-nano-banana-2": {
		key: "image-nano-banana-2",
		label: "Nano Banana 2",
		description: "Image creation and reference editing with 1K, 2K, and 4K output options",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-nano-banana-2"],
		...imageSpecs(NANO_BANANA_2_MATRIX),
	},
	"image-nano-banana-pro": {
		key: "image-nano-banana-pro",
		label: "Nano Banana Pro",
		description: "Product and image concepts with reference editing and 1K, 2K, and 4K outputs",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-nano-banana-pro"],
		...imageSpecs(NANO_BANANA_PRO_MATRIX),
	},
	"image-gpt-image-1-5": {
		key: "image-gpt-image-1-5",
		label: "GPT Image 1.5",
		description: "Image creation and reference editing with Medium and High quality options",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-gpt-image-1-5"],
		...imageSpecs(GPT_IMAGE_1_5_MATRIX),
	},
	"image-gpt-image-2": {
		key: "image-gpt-image-2",
		label: "GPT Image 2",
		description: "Detailed image briefs and reference edits with 1K, 2K, and 4K output options",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-gpt-image-2"],
		...imageSpecs(GPT_IMAGE_2_MATRIX),
	},
	"image-gpt-image-2-5-flare": {
		key: "image-gpt-image-2-5-flare",
		label: "GPT Image 2.5 Flare",
		description: "Image creation and reference edits for everyday visuals and natural detail.",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-gpt-image-2-5-flare"],
		...imageSpecs(GPT_IMAGE_2_5_FLARE_MATRIX),
	},
	"image-gpt-image-2-5-sunburst": {
		key: "image-gpt-image-2-5-sunburst",
		label: "GPT Image 2.5 Sunburst",
		description: "Image creation and reference edits for campaign visuals and creative control.",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-gpt-image-2-5-sunburst"],
		...imageSpecs(GPT_IMAGE_2_5_SUNBURST_MATRIX),
	},
	"image-gpt-image-2-6-flare": {
		key: "image-gpt-image-2-6-flare",
		label: "GPT Image 2.6 Flare",
		description:
			"Speed-focused image creation and editing at medium quality, with SVG and GIF output.",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-gpt-image-2-6-flare"],
		...imageSpecs(gptImage26Matrix("flare")),
	},
	"image-gpt-image-2-6-sunburst": {
		key: "image-gpt-image-2-6-sunburst",
		label: "GPT Image 2.6 Sunburst",
		description:
			"Detail-focused image creation and consistent reference edits at high quality, with SVG and GIF output.",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-gpt-image-2-6-sunburst"],
		...imageSpecs(gptImage26Matrix("sunburst")),
	},
	"image-seedream-4": {
		key: "image-seedream-4",
		label: "Seedream 4.0",
		description: "Scene creation and reference edits with 1K, 2K, and 4K output options.",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-seedream-4"],
		...imageSpecs(SEEDREAM_4_MATRIX),
	},
	"image-seedream-4-5": {
		key: "image-seedream-4-5",
		label: "Seedream 4.5",
		description: "Image creation and reference editing with Basic 2K and High 4K options",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-seedream-4-5"],
		...imageSpecs(SEEDREAM_4_5_MATRIX),
	},
	"image-seedream-5-lite": {
		key: "image-seedream-5-lite",
		label: "Seedream 5 Lite",
		description: "Scene creation and reference edits with Basic 2K, High 3K, and Ultra 4K options",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-seedream-5-lite"],
		...imageSpecs(SEEDREAM_5_LITE_MATRIX),
	},
	"image-seedream-5-pro": {
		key: "image-seedream-5-pro",
		label: "Seedream 5 Pro",
		description: "Image creation and reference editing with Basic 1K and High 2K options",
		mediaKind: "image",
		inputKinds: ["text-to-image", "image-to-image"],
		credits: PRODUCT_CREDIT_COSTS["image-seedream-5-pro"],
		...imageSpecs(SEEDREAM_5_PRO_MATRIX),
	},
	"video-fast": {
		key: "video-fast",
		label: "Fast Video",
		description: "Short video generation",
		mediaKind: "video",
		inputKinds: ["text-to-video", "image-to-video"],
		credits: PRODUCT_CREDIT_COSTS["video-fast"],
		routes: [
			{
				provider: "fal",
				providerModelId: "fal-ai/fast-video",
				providerCostMicros: 100_000,
				weight: 100,
			},
		],
	},
	"video-quality": {
		key: "video-quality",
		label: "Quality Video",
		description: "High fidelity video generation",
		mediaKind: "video",
		inputKinds: ["text-to-video", "image-to-video"],
		credits: PRODUCT_CREDIT_COSTS["video-quality"],
		routes: [
			{
				provider: "kie",
				providerModelId: "veo3",
				providerCostMicros: 300_000,
				weight: 100,
			},
		],
	},
};

function supportsImageReferences(productKey: string, input: MediaModelInput): boolean {
	return (
		input.kind !== "image-to-image" || !input.referenceAssetId || supportsReferencePair(productKey)
	);
}

const quoteInputSchema = z
	.object({
		productKey: productModelKeySchema,
		input: mediaModelInputSchema,
	})
	.refine(({ productKey, input }) => supportsImageReferences(productKey, input), {
		path: ["input", "referenceAssetId"],
		message: "This model does not support two input images.",
	});

export function getCatalogEntry(key: ProductModelKey): CatalogEntry {
	return CATALOG[key];
}
export function listCatalogEntries(): CatalogEntry[] {
	return Object.values(CATALOG);
}

export function isCatalogInputSupported(
	entry: Pick<CatalogEntry, "key" | "inputKinds">,
	input: unknown,
): boolean {
	const parsed = mediaModelInputSchema.safeParse(input);
	return (
		parsed.success &&
		hasNoStrippedInputProperties(input, parsed.data) &&
		supportsImageReferences(entry.key, parsed.data) &&
		entry.inputKinds.includes(parsed.data.kind)
	);
}

function hasNoStrippedInputProperties(input: unknown, parsed: MediaModelInput): boolean {
	if (!input || typeof input !== "object" || Array.isArray(input)) return false;
	const rawKeys = Object.keys(input);
	const parsedKeys = Object.keys(parsed);
	return (
		rawKeys.length === parsedKeys.length &&
		rawKeys.every((key) => Object.prototype.hasOwnProperty.call(parsed, key))
	);
}

// Compile only static catalog data, once per model actually requested. Provider
// availability, certification and product switches are checked on every call.
const dispatchCatalog = new Map<ProductModelKey, CatalogEntry>();

function freezeCatalogData(value: unknown) {
	if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
	Object.freeze(value);
	for (const part of Object.values(value)) freezeCatalogData(part);
}

export function getExecutableCatalogEntry(
	key: ProductModelKey,
	options: ExecutableRouteGraphOptions,
) {
	if (
		!Object.prototype.hasOwnProperty.call(CATALOG, key) ||
		options.generationEnabled === false ||
		options.disabledProductKeys?.has(key) ||
		!options.enabledProviders.size
	)
		return;
	let entry = dispatchCatalog.get(key);
	if (!entry) {
		const base = CATALOG[key];
		const routes =
			base.imageSpecMatrix && base.inputKinds.includes("text-to-image")
				? [
						...withTextImageRoutes(base.routes),
						...(key === MOTION_LAYERS.productKey ? MOTION_LAYER_CELL.routes : []),
					]
				: base.routes;
		entry = withRoutes(
			base,
			routes.filter((route) =>
				isStaticDispatchRoute(base.mediaKind, route.provider, route.providerModelId),
			),
		);
		if (!entry) return;
		freezeCatalogData(entry);
		dispatchCatalog.set(key, entry);
	}
	const enabled = (route: CatalogRoute) =>
		options.enabledProviders.has(route.provider) &&
		(route.provider !== "openrouter" || options.openRouterImageRoutesCertified === true);
	return entry.routes.every(enabled) ? entry : withRoutes(entry, entry.routes.filter(enabled));
}

function withRoutes(
	entry: CatalogEntry,
	routes: readonly CatalogRoute[],
): CatalogEntry | undefined {
	if (!routes.length) return;
	const matrix = entry.imageSpecMatrix;
	if (!matrix) return { ...entry, routes };
	// imageSpecs keeps the matrix and the product's routes on the same objects.
	const cells = matrix.cells.flatMap((cell) => {
		const selected = cell.routes.filter((route) => routes.includes(route));
		return selected.length ? [{ ...cell, routes: selected }] : [];
	});
	if (!cells.length) return;
	return { ...entry, routes, imageSpecMatrix: { ...matrix, cells } };
}

export function createExecutableRouteGraph(options: ExecutableRouteGraphOptions) {
	const entries = listCatalogEntries().flatMap(
		({ key }) => getExecutableCatalogEntry(key, options) ?? [],
	);
	return {
		entries,
		getEntry: (key: ProductModelKey) => entries.find((entry) => entry.key === key),
	};
}

export function quoteCatalogInput(input: unknown): {
	productKey: ProductModelKey;
	skuKey?: ImageSkuKey;
	credits: number;
	catalogVersion: string;
	pricingVersion: string;
} {
	const parsed = quoteInputSchema.parse(input);
	const entry = getCatalogEntry(parsed.productKey);
	const promptContract = getImageProductSelectionContract(parsed.productKey);
	const maximumPromptLength = promptContract?.maximumPromptLength;
	if (maximumPromptLength && parsed.input.prompt.length > maximumPromptLength)
		throw new Error(`Prompt exceeds ${maximumPromptLength} characters`);
	const minimumPromptLength = promptContract?.minimumPromptLength;
	if (minimumPromptLength && parsed.input.prompt.length < minimumPromptLength)
		throw new Error(`Prompt requires at least ${minimumPromptLength} characters`);
	if (!entry.inputKinds.includes(parsed.input.kind))
		throw new Error(`Input ${parsed.input.kind} is not supported by ${parsed.productKey}`);
	const cell = selectedImageSpecCell(entry, parsed.input);
	if (entry.imageSpecMatrix && !cell) {
		throw new Error(`Invalid SKU for ${parsed.productKey}`);
	}
	if (cell) {
		assertImageSpecAspectRatio(cell, parsed.input);
		assertImageSpecControls(cell, parsed.input);
		if (
			(isGptImage26Sku(cell.skuKey) || parsed.productKey === "image-nano-banana-3") &&
			!parseImageSelection(parsed.productKey, parsed.input)
		)
			throw new Error(`Invalid image selection for ${parsed.productKey}`);
	}
	if (
		parsed.productKey === "video-quality" &&
		"durationSeconds" in parsed.input &&
		parsed.input.durationSeconds !== undefined &&
		![4, 6, 8].includes(parsed.input.durationSeconds)
	) {
		throw new Error("Quality video duration must be 4, 6, or 8 seconds");
	}
	return {
		productKey: parsed.productKey,
		...(cell ? { skuKey: cell.skuKey } : {}),
		credits:
			cell && (parsed.input.kind === "text-to-image" || parsed.input.kind === "image-to-image")
				? getImageGenerationCredits({ ...parsed.input, skuKey: cell.skuKey })
				: entry.credits,
		catalogVersion: DEFAULT_PRODUCT_CONFIG.catalogVersion,
		pricingVersion: DEFAULT_PRODUCT_CONFIG.pricingVersion,
	};
}

export function getCatalogImageSpecCell(
	entry: Pick<CatalogEntry, "imageSpecMatrix" | "key">,
	skuKey: string | undefined,
): ImageSpecCell | undefined {
	if (entry.key === MOTION_LAYERS.productKey && skuKey === MOTION_LAYERS.skuKey)
		return MOTION_LAYER_CELL;
	return entry.imageSpecMatrix ? getImageSpecCell(entry.imageSpecMatrix, skuKey) : undefined;
}

function selectedImageSpecCell(
	entry: CatalogEntry,
	input: MediaModelInput,
): ImageSpecCell | undefined {
	if (!entry.imageSpecMatrix || (input.kind !== "image-to-image" && input.kind !== "text-to-image"))
		return undefined;
	return getCatalogImageSpecCell(entry, input.skuKey);
}

function assertImageSpecAspectRatio(cell: ImageSpecCell, input: MediaModelInput): void {
	if (
		(input.kind !== "image-to-image" && input.kind !== "text-to-image") ||
		!input.aspectRatio ||
		!cell.aspectRatios.includes(input.aspectRatio)
	) {
		throw new Error(`Invalid aspect ratio for SKU ${cell.skuKey}`);
	}
}

function assertImageSpecControls(cell: ImageSpecCell, input: MediaModelInput): void {
	if (input.kind !== "image-to-image" && input.kind !== "text-to-image") return;
	if (
		!isGptImage26Sku(cell.skuKey) &&
		(input.frameCount !== undefined || input.frameDurationMs !== undefined)
	)
		throw new Error(`GIF settings are not supported by SKU ${cell.skuKey}`);
	if ("strength" in input && input.strength !== undefined) {
		throw new Error(`Invalid strength for SKU ${cell.skuKey}`);
	}
	for (const [key, value, label] of [
		["outputFormat", input.outputFormat, "output format"],
		["background", input.background, "background"],
	] as const) {
		if (value === undefined) continue;
		const control = cell.controls?.find((candidate) => candidate.key === key);
		if (!control?.options.some((option) => option.key === value)) {
			throw new Error(`Invalid ${label} for SKU ${cell.skuKey}`);
		}
	}
}
