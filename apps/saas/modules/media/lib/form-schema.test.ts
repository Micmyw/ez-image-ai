import { describe, expect, it } from "vitest";

import { buildGenerationInput, generationFormValuesSchema } from "./form-schema";

describe("generation form schema", () => {
	it("preserves ordered image IDs only on an edit and never embeds upload credentials", () => {
		const pair = {
			kind: "image-to-image",
			skuKey: "minimax-h3-1k",
			aspectRatio: "auto",
			prompt: "Match the second image's lighting.",
			sourceAssetId: "subject",
			referenceAssetId: "lighting",
		};
		expect(buildGenerationInput(pair)).toEqual(pair);
		expect(() => buildGenerationInput({ ...pair, referenceAssetId: pair.sourceAssetId })).toThrow();
		expect(() => buildGenerationInput({ ...pair, referenceTemporaryToken: "private" })).toThrow();
		const { sourceAssetId: _, ...withoutMain } = pair;
		expect(() => buildGenerationInput({ ...withoutMain, kind: "text-to-image" })).toThrow();
	});
	it("preserves GIF controls and rejects unsupported frame counts and mixed formats", () => {
		const gif = {
			kind: "text-to-image",
			prompt: "A gently waving leaf",
			skuKey: "gpt-image-2-6-flare-1k",
			aspectRatio: "1:1",
			outputFormat: "gif",
			frameCount: 16,
			frameDurationMs: 120,
		};
		expect(buildGenerationInput(gif)).toEqual(gif);
		for (const changed of [
			{ frameCount: 64 },
			{ frameCount: 1 },
			{ frameDurationMs: 25 },
			{ aspectRatio: "16:9" },
			{ outputFormat: "svg" },
		]) {
			expect(() => buildGenerationInput({ ...gif, ...changed })).toThrow();
		}
	});
	it("builds only an image-to-image edit input", () => {
		expect(
			buildGenerationInput({
				kind: "image-to-image",
				prompt: "  Replace the background  ",
				sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
				skuKey: "nano-banana-2-2k",
				aspectRatio: "16:9",
				outputFormat: "png",
				strength: 0.7,
			}),
		).toEqual({
			kind: "image-to-image",
			prompt: "Replace the background",
			sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
			skuKey: "nano-banana-2-2k",
			aspectRatio: "16:9",
			outputFormat: "png",
			strength: 0.7,
		});
	});

	it("preserves legal cell controls and rejects private routing fields", () => {
		expect(
			buildGenerationInput({
				kind: "image-to-image",
				prompt: "Make the background transparent",
				sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
				skuKey: "gpt-image-2-1k",
				aspectRatio: "1:1",
				background: "transparent",
			}),
		).toMatchObject({
			skuKey: "gpt-image-2-1k",
			background: "transparent",
		});

		expect(() =>
			buildGenerationInput({
				kind: "image-to-image",
				prompt: "Do not accept browser routing",
				sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
				skuKey: "gpt-image-2-1k",
				aspectRatio: "1:1",
				provider: "kie",
				providerModelId: "private-model-id",
			}),
		).toThrow();
	});

	it("accepts the expanded ratio union and leaves per-SKU validation to the server", () => {
		expect(
			buildGenerationInput({
				kind: "image-to-image",
				prompt: "Use a tall crop",
				sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
				skuKey: "nano-banana-2-lite-1k",
				aspectRatio: "4:5",
			}),
		).toMatchObject({ skuKey: "nano-banana-2-lite-1k", aspectRatio: "4:5" });
	});

	it.each(["text-to-image", "text-to-video", "image-to-video"] as const)(
		"rejects the non-editor %s input kind",
		(kind) => {
			expect(() =>
				buildGenerationInput({
					kind,
					prompt: "Do not expose this workflow",
					sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
				}),
			).toThrow();
		},
	);

	it("requires a source image and stable SKU for every public image model", () => {
		for (const [productKey, skuKey, aspectRatio] of [
			["image-nano-banana-2-lite", "nano-banana-2-lite-1k", "auto"],
			["image-gpt-image-2", "gpt-image-2-2k", "1:1"],
			["image-seedream-5-pro", "seedream-5-pro-basic-1k", "1:1"],
		] as const) {
			expect(
				generationFormValuesSchema.parse({
					productKey,
					skuKey,
					prompt: "  Studio portrait  ",
					sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
					aspectRatio,
				}),
			).toMatchObject({ productKey, skuKey, prompt: "Studio portrait", aspectRatio });
		}

		expect(() =>
			generationFormValuesSchema.parse({
				productKey: "image-nano-banana-2-lite",
				skuKey: "nano-banana-2-lite-1k",
				prompt: "Missing source image",
			}),
		).toThrow();
	});

	it("rejects video products before quote creation", () => {
		expect(() =>
			generationFormValuesSchema.parse({
				productKey: "video-fast",
				prompt: "Animate this image",
				aspectRatio: "1:1",
				durationSeconds: 5,
				sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
			}),
		).toThrow();
	});

	it("enforces the same required and maximum prompt boundary used by the server", () => {
		expect(() =>
			generationFormValuesSchema.parse({
				productKey: "image-nano-banana-2-lite",
				skuKey: "nano-banana-2-lite-1k",
				prompt: " ",
				sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
			}),
		).toThrow();
		expect(() =>
			generationFormValuesSchema.parse({
				productKey: "image-nano-banana-2-lite",
				skuKey: "nano-banana-2-lite-1k",
				prompt: "x".repeat(10_001),
				sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
			}),
		).toThrow();
	});
});
