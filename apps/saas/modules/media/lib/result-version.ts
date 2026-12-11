import { parseImageSelection } from "@repo/config/client";

import { resolveImageSpecControlValues } from "./image-sku-selection";
import type { PublicMediaCatalog } from "./public-catalog-query";

export type ResultVersion = "variation" | "print";

/** Only offer a new raster version if the live catalog supports its model, size and framing. */
export function resultVersionSelection(
	products: PublicMediaCatalog["products"],
	productKey: string,
	input: Record<string, unknown>,
	version: ResultVersion,
) {
	const product = products.find(
		(item) => item.key === productKey && item.inputKinds.includes("image-to-image"),
	);
	const cells = product?.skuMatrix?.cells;
	const source = cells?.find((cell) => cell.skuKey === input.skuKey);
	if (!source || (version === "print" && source.parameterValues.resolution === "4k")) return null;
	const cell =
		version === "variation"
			? source
			: cells?.find(
					(item) =>
						item.parameterValues.resolution === "4k" &&
						item.parameterValues.quality === source.parameterValues.quality &&
						item.aspectRatios.some((ratio) => ratio === input.aspectRatio),
				);
	if (!cell || !cell.aspectRatios.some((ratio) => ratio === input.aspectRatio)) return null;
	const controls = resolveImageSpecControlValues(cell, {
		outputFormat: input.outputFormat === "jpeg" ? "jpeg" : "png",
		background: input.background === "transparent" ? "transparent" : undefined,
	});
	return parseImageSelection(productKey, {
		skuKey: cell.skuKey,
		aspectRatio: input.aspectRatio,
		...controls,
	});
}
