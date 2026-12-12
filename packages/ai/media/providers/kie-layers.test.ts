import { MOTION_LAYERS as layers } from "@repo/config";
import { expect, it, vi } from "vitest";

import { quoteCatalogInput } from "../catalog/catalog";
import { KIE_LAYER_MODEL } from "../catalog/nano-banana-3";
import { getPublicProductCatalog } from "../catalog/public";
import { KieProviderAdapter } from "./kie";

const sourceAsset = {
	assetId: "asset_0123456789abcdef",
	transferUrl: "https://storage.test/photo",
	mimeType: "image/jpeg",
};
const input = {
	kind: "image-to-image",
	prompt: layers.prompt,
	aspectRatio: "auto",
	skuKey: layers.skuKey,
	sourceAssetId: sourceAsset.assetId,
} as const;
const task = {
	providerModelId: KIE_LAYER_MODEL,
	providerTaskId: "layers",
	statusUrl: "https://api.kie.ai/api/v1/jobs/recordInfo?taskId=layers",
};
const urls = ["bg", "far", "near", "front"].map((name) => "https://cdn.test/" + name + ".png");

it("exposes the total only when the model is enabled and keeps the single-image options unchanged", () => {
	const options = { enabledProviders: new Set(["kie" as const]), generationEnabled: true };
	const read = (disabled: boolean) =>
		getPublicProductCatalog({
			...options,
			disabledProductKeys: new Set(disabled ? [layers.productKey] : []),
		}).products.find((item) => item.key === layers.productKey);
	const product = read(false);
	expect(product?.motionLayerCredits).toBe(36);
	expect(product?.skuMatrix?.cells.map((cell) => cell.skuKey)).not.toContain(layers.skuKey);
	expect(JSON.stringify(product)).not.toContain(KIE_LAYER_MODEL);
	expect(read(true)).toBeUndefined();
});

it("uses one signed reference and never routes a text or ordinary request to decomposition", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		Response.json({ code: 200, data: { taskId: "layers" } }),
	);
	const adapter = new KieProviderAdapter({ apiKey: "fixture", fetch });
	const request = {
		attemptId: "a",
		providerModelId: KIE_LAYER_MODEL,
		input: { ...input, sourceAsset },
	};
	await adapter.submit(request);
	const body = fetch.mock.calls[0]![1]?.body;
	expect(typeof body === "string" && JSON.parse(body)).toEqual({
		model: KIE_LAYER_MODEL,
		input: {
			image_url: sourceAsset.transferUrl,
			prompt: layers.prompt,
			num_layers: 4,
			aspect_ratio: "auto",
			resolution: "1K",
		},
	});
	for (const invalid of [
		{ ...request, providerModelId: "nano-banana-3" },
		{
			...request,
			input: { ...request.input, sourceAsset: { ...sourceAsset, mimeType: "image/webp" } },
		},
	]) {
		await expect(adapter.submit(invalid)).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });
	}
	expect(fetch).toHaveBeenCalledTimes(1);
	const { sourceAssetId: _, ...withoutSource } = input;
	for (const invalid of [
		{ ...withoutSource, kind: "text-to-image" },
		{ ...input, prompt: "changed" },
		{ ...input, outputFormat: "png" },
		{ ...input, aspectRatio: "1:1" },
	]) {
		expect(() => quoteCatalogInput({ productKey: layers.productKey, input: invalid })).toThrow();
	}
});

function provider(resultUrls: string[], model = KIE_LAYER_MODEL) {
	return new KieProviderAdapter({
		apiKey: "fixture",
		fetch: async () =>
			Response.json({
				code: 200,
				data: {
					taskId: "layers",
					model,
					state: "success",
					resultJson: JSON.stringify({ resultUrls }),
					creditsConsumed: 4 * resultUrls.length,
				},
			}),
	});
}
it.each([3, 4])("keeps %i ordered output URLs and the actual provider charge", async (count) => {
	const adapter = provider(urls.slice(0, count));
	const result = await adapter.normalizeResult(await adapter.retrieve(task));
	expect(result.outputs.map((o) => "url" in o && o.url)).toEqual(urls.slice(0, count));
	expect(result.providerCostMicros).toBe(count * 20000);
	await expect(
		adapter.normalizeResult(await adapter.retrieve({ ...task, providerModelId: "nano-banana-3" })),
	).rejects.toMatchObject({ code: "MALFORMED_PROVIDER_RESPONSE" });
});

it("holds incomplete, repeated, excess or mismatched results instead of treating them as complete", async () => {
	for (const adapter of [
		provider(urls.slice(0, 1)),
		provider(urls.slice(0, 2)),
		provider([...urls, urls[0]!]),
		provider([urls[0]!, urls[1]!, urls[1]!]),
		provider(urls, "nano-banana-3"),
		provider(["http://unsafe.test", ...urls.slice(1)]),
		provider(["https://user:secret@cdn.test/bg.png", ...urls.slice(1)]),
		provider(["https://cdn.test:8080/bg.png", ...urls.slice(1)]),
		provider(["https://cdn.test/bg.png#foo", ...urls.slice(1)]),
		provider(["https://cdn.test:443/far.png", ...urls.slice(1)]),
	]) {
		await expect(adapter.normalizeResult(await adapter.retrieve(task))).rejects.toMatchObject({
			code: "MALFORMED_PROVIDER_RESPONSE",
		});
	}
});

it("recognizes a confirmed busy task with zero usage as a technical failure", async () => {
	const adapter = new KieProviderAdapter({
		apiKey: "fixture",
		fetch: async () =>
			Response.json({
				code: 200,
				data: {
					taskId: "layers",
					model: KIE_LAYER_MODEL,
					state: "fail",
					failCode: "500",
					failMsg: "The service is busy. Please try again later.",
					creditsConsumed: 0,
					resultJson: null,
				},
			}),
	});
	expect(await adapter.normalizeResult(await adapter.retrieve(task))).toMatchObject({
		outputs: [],
		providerCostMicros: 0,
		confirmedTechnicalFailure: "GENERATION_SERVICE_UNAVAILABLE",
	});
});
