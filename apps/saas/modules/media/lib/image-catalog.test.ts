import { getPublicProductCatalog } from "@repo/ai";
import { EZPIC_PRODUCT_KEYS, MOTION_LAYERS } from "@repo/config/client";
import { expect, it } from "vitest";

import { imageCatalog } from "./image-catalog";

it("ships the public image selection contract without private routes or customer state", () => {
	const expected = getPublicProductCatalog({
		enabledProviders: new Set(["kie"]),
		generationEnabled: true,
	});
	const display = imageCatalog;
	expect(display, "Run pnpm exec tsx tooling/scripts/generate-image-catalog.ts").toEqual(expected);
	expect(new Set(display.products.map(({ key }) => key))).toEqual(new Set(EZPIC_PRODUCT_KEYS));
	expect(JSON.stringify(display)).not.toMatch(
		/provider|modelId|costMicros|secret|credential|https?:\/\/|ownerId|userId/i,
	);
	expect(
		display.products.flatMap((product) => product.skuMatrix?.cells.map((cell) => cell.skuKey)),
	).not.toContain(MOTION_LAYERS.skuKey);
});
