import { getPublicProductCatalog } from "@repo/ai";
import { describe, expect, it } from "vitest";

import { resultVersionSelection } from "./result-version";

const { products } = getPublicProductCatalog({
	enabledProviders: new Set(["kie"]),
	generationEnabled: true,
});
const model = "image-gpt-image-2";
const input = { skuKey: "gpt-image-2-1k", aspectRatio: "3:2" };
describe("result version draft", () => {
	it("uses the runtime model and the same framing, and only offers a supported larger print version", () => {
		expect(resultVersionSelection(products, model, input, "variation")).toMatchObject(input);
		expect(resultVersionSelection(products, model, input, "print")).toMatchObject({
			skuKey: "gpt-image-2-4k",
			aspectRatio: "3:2",
		});
		expect(
			resultVersionSelection(products, model, { ...input, aspectRatio: "1:1" }, "print"),
		).toBeNull();
		expect(
			resultVersionSelection(products, model, { ...input, skuKey: "gpt-image-2-4k" }, "print"),
		).toBeNull();
		expect(resultVersionSelection([], model, input, "print")).toBeNull();
	});
});
