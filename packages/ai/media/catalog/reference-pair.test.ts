import {
	DEFAULT_REFERENCE_IMAGE_PRODUCT,
	REFERENCE_IMAGE_PRODUCTS,
	referencePairInputError,
	supportsReferencePair,
} from "@repo/config/reference-image-editor";
import { describe, expect, it } from "vitest";

import {
	getCatalogEntry,
	isCatalogInputSupported,
	listCatalogEntries,
	quoteCatalogInput,
} from "./catalog";

const pair = {
	kind: "image-to-image",
	prompt: "Keep the bottle and use the lighting of the second photo.",
	sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
	referenceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNQ",
	aspectRatio: "1:1",
} as const;

describe("reference pair capability", () => {
	it("accepts ordered private image pairs on the same five products at quote and dispatch", () => {
		expect(DEFAULT_REFERENCE_IMAGE_PRODUCT).toBe("image-minimax-h3");
		expect(REFERENCE_IMAGE_PRODUCTS).toEqual([
			"image-minimax-h3",
			"image-gpt-image-2",
			"image-nano-banana-2-lite",
			"image-gpt-image-2-6-flare",
			"image-gpt-image-2-6-sunburst",
		]);
		for (const entry of listCatalogEntries()) {
			const input = { ...pair, skuKey: entry.imageSpecMatrix?.defaultSkuKey };
			const supported = supportsReferencePair(entry.key);
			expect(isCatalogInputSupported(entry, input)).toBe(supported);
			const quote = () => quoteCatalogInput({ productKey: entry.key, input });
			if (supported) expect(quote()).toMatchObject({ productKey: entry.key, skuKey: input.skuKey });
			else expect(quote).toThrow();
		}
		expect(supportsReferencePair("unknown")).toBe(false);
	});

	it("rejects duplicate or invalid bindings before dispatch and quoting", () => {
		const productKey = DEFAULT_REFERENCE_IMAGE_PRODUCT;
		for (const referenceAssetId of [pair.sourceAssetId, "", "not-an-asset"]) {
			const input = { ...pair, skuKey: "minimax-h3-1k", referenceAssetId };
			expect(isCatalogInputSupported(getCatalogEntry(productKey), input)).toBe(false);
			expect(() => quoteCatalogInput({ productKey, input })).toThrow();
		}
	});

	it("checks plan-independent per-file limits with persisted bigint sizes and legacy metadata", () => {
		const asset = {
			byteSize: BigInt(20_000_000),
			mimeType: "image/jpeg",
			width: 8000,
			height: 8000,
		};
		const h3 = DEFAULT_REFERENCE_IMAGE_PRODUCT;
		expect(referencePairInputError(h3, asset)).toBeNull();
		expect(referencePairInputError(h3, { ...asset, byteSize: BigInt(20_000_001) })).toBe(
			"INPUT_TOO_LARGE",
		);
		expect(referencePairInputError(h3, { ...asset, width: 8001 })).toBe(
			"IMAGE_INPUT_DIMENSIONS_INVALID",
		);
		expect(referencePairInputError(h3, { ...asset, width: null, height: null })).toBeNull();
		expect(
			referencePairInputError("image-gpt-image-2", { ...asset, byteSize: 25 * 1024 * 1024 }),
		).toBeNull();
		expect(
			referencePairInputError("image-gpt-image-2", { ...asset, byteSize: 25 * 1024 * 1024 + 1 }),
		).toBe("INPUT_TOO_LARGE");
		expect(referencePairInputError("image-nano-banana-3", asset)).toBe(
			"REFERENCE_PAIR_UNSUPPORTED",
		);
	});
});
