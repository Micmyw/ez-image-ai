import {
	IMAGE_PRODUCT_SELECTION_CONTRACTS,
	IMAGE_SKU_CREDIT_COSTS,
	type ImageSkuKey,
} from "@repo/config";

import type { ImageSpecMatrix } from "./image-spec-matrices";

// Kie's ordinary single-output image tariff, in USD micros per image.
const tiers = [
	{ resolution: "1k", costMicros: 20_000 },
	{ resolution: "2k", costMicros: 30_000 },
	{ resolution: "4k", costMicros: 45_000 },
	{ resolution: "8k", costMicros: 90_000 },
] as const;

const contract = IMAGE_PRODUCT_SELECTION_CONTRACTS["image-nano-banana-3"];

export const NANO_BANANA_3_MATRIX: ImageSpecMatrix = {
	defaultSkuKey: contract.defaultSkuKey,
	dimensions: [
		{
			key: "resolution",
			label: "Resolution",
			options: tiers.map(({ resolution }) => ({
				key: resolution,
				label: resolution.toUpperCase(),
			})),
		},
	],
	cells: tiers.map(({ resolution, costMicros }) => {
		const skuKey = `nano-banana-3-${resolution}` satisfies ImageSkuKey;
		const cell = contract.cells.find((candidate) => candidate.skuKey === skuKey)!;
		return {
			skuKey,
			label: resolution.toUpperCase(),
			parameterValues: { resolution },
			aspectRatios: cell.aspectRatios,
			credits: IMAGE_SKU_CREDIT_COSTS[skuKey],
			controls: cell.controls.map((control) => ({
				...control,
				label: control.key === "background" ? "Background" : "Output format",
				options: control.options.map((key) => ({
					key,
					label:
						control.key === "outputFormat"
							? key.toUpperCase()
							: key[0]!.toUpperCase() + key.slice(1),
				})),
			})),
			routes: [
				{
					provider: "kie",
					providerModelId: "nano-banana-3",
					providerCostMicros: costMicros,
					weight: 100,
				},
			],
		};
	}),
};
