import { EZPIC_PRODUCT_KEYS, resolvePlanEntitlement } from "@repo/config/client";
import { describe, expect, it } from "vitest";

import {
	DEFAULT_EDITOR_PRODUCT_KEY,
	hasEditorRecoveryRequest,
	resolveEditorAllowedProductKeys,
	resolveEditorAllowedImageSkuKeys,
} from "./editor-recovery";
import { buildEditAgainRecoveryCandidate, resolveEditorRecovery } from "./editor-recovery.server";

const SOURCE_ASSET_ID = "asset_01J5ABCD1234EFGH5678JKLMNP";
const sourceAsset = {
	id: SOURCE_ASSET_ID,
	status: "READY",
	mimeType: "image/png",
	deletedAt: null,
};

describe("resolveEditorRecovery", () => {
	it.each([
		"ready",
		"duplicate",
		"mismatch",
		"missing",
		"invalid type",
		"deleted",
		"verifying",
		"unsupported",
	] as const)("checks each private input before restoring an existing pair (%s)", (scenario) => {
		const secondary = {
			...sourceAsset,
			id: scenario === "duplicate" ? sourceAsset.id : "asset_01J5ABCD1234EFGH5678JKLMNQ",
			status: scenario === "verifying" ? "VERIFYING" : "READY",
			mimeType: scenario === "invalid type" ? "image/svg+xml" : "image/webp",
			deletedAt: scenario === "deleted" ? new Date() : null,
		};
		const candidate = {
			productKey: scenario === "unsupported" ? "image-nano-banana" : "image-minimax-h3",
			input: {
				kind: "image-to-image",
				prompt: "Transfer only the lighting.",
				sourceAssetId: sourceAsset.id,
				referenceAssetId: secondary.id,
				skuKey: scenario === "unsupported" ? "nano-banana-default" : "minimax-h3-1k",
				aspectRatio: "1:1",
			},
		};
		const result = resolveEditorRecovery({
			requested: true,
			candidate,
			sourceAsset,
			referencePair: {
				ownerId: "owner",
				referenceAsset:
					scenario === "missing" ? null : scenario === "mismatch" ? sourceAsset : secondary,
			},
			allowedProductKeys: ["image-minimax-h3", "image-nano-banana"],
		});
		expect(result).toEqual(
			scenario === "ready"
				? { initialDraft: candidate, restoreState: "ready", notice: null }
				: { initialDraft: null, restoreState: "error", notice: "unavailable" },
		);
	});
	it("restores exact GIF options and rejects invalid persisted GIF input", () => {
		const candidate = {
			productKey: "image-gpt-image-2-6-flare",
			input: {
				kind: "text-to-image",
				prompt: "A waving leaf",
				skuKey: "gpt-image-2-6-flare-1k",
				aspectRatio: "1:1",
				outputFormat: "gif",
				frameCount: 16,
				frameDurationMs: 120,
			},
		};
		expect(
			resolveEditorRecovery({
				requested: true,
				candidate,
				sourceAsset: null,
				allowedProductKeys: ["image-gpt-image-2-6-flare"],
			}).initialDraft,
		).toEqual(candidate);
		expect(
			resolveEditorRecovery({
				requested: true,
				candidate: { ...candidate, input: { ...candidate.input, frameCount: 64 } },
				sourceAsset: null,
				allowedProductKeys: ["image-gpt-image-2-6-flare"],
			}).restoreState,
		).toBe("error");
	});
	it("treats a parent-only branch URL as a recovery request that must fail closed", () => {
		expect(hasEditorRecoveryRequest({ parentJob: "job-parent" }, null)).toBe(true);
		expect(hasEditorRecoveryRequest({}, null)).toBe(false);
	});

	it("defaults to GPT Image 2 1K and retains the existing free 1K choices", () => {
		expect(DEFAULT_EDITOR_PRODUCT_KEY).toBe("image-gpt-image-2");
		expect(resolveEditorAllowedImageSkuKeys(undefined, undefined)).toEqual([
			"minimax-h3-1k",
			"nano-banana-2-lite-1k",
			"gpt-image-2-1k",
		]);
		expect(resolveEditorAllowedProductKeys({ planId: "creator" }, "ignored")).toEqual([
			...EZPIC_PRODUCT_KEYS,
		]);
		expect(resolveEditorAllowedProductKeys(undefined, undefined)).toEqual([
			"image-minimax-h3",
			"image-nano-banana-2-lite",
			"image-gpt-image-2",
		]);
		expect(resolveEditorAllowedProductKeys({}, "unknown-plan")).toEqual([
			"image-minimax-h3",
			"image-nano-banana-2-lite",
			"image-gpt-image-2",
		]);
		expect(resolvePlanEntitlement(undefined, undefined)).toMatchObject({
			id: "free",
			monthlyCredits: 0,
			maximumInputBytes: 10 * 1024 * 1024,
		});
	});

	it("preserves a matrix-valid paid selection for upgrade", () => {
		expect(
			resolveEditorRecovery({
				requested: true,
				candidate: {
					productKey: "image-gpt-image-2",
					input: {
						kind: "image-to-image",
						prompt: "  Replace the sky with a soft sunset  ",
						sourceAssetId: SOURCE_ASSET_ID,
						skuKey: "gpt-image-2-4k",
						aspectRatio: "16:9",
					},
				},
				sourceAsset,
				allowedProductKeys: ["image-nano-banana-2-lite"],
			}),
		).toEqual({
			initialDraft: {
				productKey: "image-gpt-image-2",
				input: {
					kind: "image-to-image",
					prompt: "Replace the sky with a soft sunset",
					sourceAssetId: SOURCE_ASSET_ID,
					skuKey: "gpt-image-2-4k",
					aspectRatio: "16:9",
				},
			},
			restoreState: "ready",
			notice: "quality-upgrade-required",
		});
	});

	it("preserves Nano Banana JPEG when recovering a claimed or reused draft", () => {
		expect(
			resolveEditorRecovery({
				requested: true,
				candidate: {
					productKey: "image-nano-banana",
					input: {
						kind: "image-to-image",
						prompt: "  Keep the composition  ",
						sourceAssetId: SOURCE_ASSET_ID,
						skuKey: "nano-banana-default",
						aspectRatio: "4:3",
						outputFormat: "jpeg",
						background: "transparent",
						provider: "kie",
						providerModelId: "must-not-copy",
						providerCostMicros: 20_000,
						credentials: "must-not-copy",
						unknownSetting: "must-not-copy",
					},
				},
				sourceAsset,
				allowedProductKeys: ["image-nano-banana"],
			}),
		).toEqual({
			initialDraft: {
				productKey: "image-nano-banana",
				input: {
					kind: "image-to-image",
					prompt: "Keep the composition",
					sourceAssetId: SOURCE_ASSET_ID,
					skuKey: "nano-banana-default",
					aspectRatio: "4:3",
					outputFormat: "jpeg",
				},
			},
			restoreState: "ready",
			notice: null,
		});
	});

	it("preserves GPT Image 2 1K transparent background through Edit again recovery", () => {
		const candidate = buildEditAgainRecoveryCandidate(
			{
				productKey: "image-gpt-image-2",
				inputSnapshot: {
					kind: "image-to-image",
					prompt: "Previous prompt",
					sourceAssetId: "asset-previous",
					skuKey: "gpt-image-2-1k",
					aspectRatio: "1:1",
					background: "transparent",
					provider: "kie",
					providerModelId: "must-not-copy",
					providerCostMicros: 30_000,
					credentials: "must-not-copy",
					unknownSetting: "must-not-copy",
				},
			},
			SOURCE_ASSET_ID,
		);

		expect(candidate).toEqual({
			productKey: "image-gpt-image-2",
			input: {
				kind: "image-to-image",
				prompt: "",
				sourceAssetId: SOURCE_ASSET_ID,
				skuKey: "gpt-image-2-1k",
				aspectRatio: "1:1",
				background: "transparent",
			},
		});
		expect(
			resolveEditorRecovery({
				requested: true,
				candidate,
				sourceAsset,
				allowedProductKeys: ["image-gpt-image-2"],
			}),
		).toMatchObject({
			initialDraft: {
				productKey: "image-gpt-image-2",
				input: {
					prompt: "",
					skuKey: "gpt-image-2-1k",
					aspectRatio: "1:1",
					background: "transparent",
				},
			},
			notice: null,
		});
	});

	it("keeps a matrix-valid source while private verification is finishing", () => {
		expect(
			resolveEditorRecovery({
				requested: true,
				candidate: {
					productKey: "image-nano-banana-2-lite",
					input: {
						kind: "image-to-image",
						prompt: "Keep the subject and change the background",
						sourceAssetId: SOURCE_ASSET_ID,
						skuKey: "nano-banana-2-lite-1k",
						aspectRatio: "auto",
					},
				},
				sourceAsset: { ...sourceAsset, status: "VERIFYING", mimeType: "image/webp" },
				allowedProductKeys: ["image-nano-banana-2-lite"],
			}),
		).toMatchObject({
			restoreState: "verifying",
			initialDraft: {
				productKey: "image-nano-banana-2-lite",
				input: { sourceAssetId: SOURCE_ASSET_ID, skuKey: "nano-banana-2-lite-1k" },
			},
		});
	});

	it("restores an empty-prompt edit-again candidate without losing its SKU", () => {
		const candidate = buildEditAgainRecoveryCandidate(
			{
				productKey: "image-seedream-5-pro",
				inputSnapshot: {
					kind: "image-to-image",
					prompt: "Previous prompt",
					sourceAssetId: "asset-previous",
					skuKey: "seedream-5-pro-high-2k",
					aspectRatio: "9:16",
					providerModelId: "must-not-copy",
				},
			},
			SOURCE_ASSET_ID,
		);

		expect(candidate).toEqual({
			productKey: "image-seedream-5-pro",
			input: {
				kind: "image-to-image",
				prompt: "",
				sourceAssetId: SOURCE_ASSET_ID,
				skuKey: "seedream-5-pro-high-2k",
				aspectRatio: "9:16",
			},
		});
		expect(
			resolveEditorRecovery({
				requested: true,
				candidate,
				sourceAsset,
				allowedProductKeys: ["image-seedream-5-pro"],
			}),
		).toMatchObject({
			initialDraft: {
				productKey: "image-seedream-5-pro",
				input: {
					prompt: "",
					skuKey: "seedream-5-pro-high-2k",
					aspectRatio: "9:16",
				},
			},
			notice: null,
		});
	});

	it.each([
		[
			"a SKU from another product",
			{
				productKey: "image-nano-banana-2-lite",
				input: {
					kind: "image-to-image",
					prompt: "x",
					sourceAssetId: SOURCE_ASSET_ID,
					skuKey: "gpt-image-2-2k",
					aspectRatio: "1:1",
				},
			},
		],
		[
			"an aspect ratio outside the selected SKU matrix",
			{
				productKey: "image-gpt-image-2",
				input: {
					kind: "image-to-image",
					prompt: "x",
					sourceAssetId: SOURCE_ASSET_ID,
					skuKey: "gpt-image-2-4k",
					aspectRatio: "1:1",
				},
			},
		],
	] as const)("rejects %s", (_label, candidate) => {
		expect(
			resolveEditorRecovery({
				requested: true,
				candidate,
				sourceAsset,
				allowedProductKeys: [
					"image-nano-banana-2-lite",
					"image-gpt-image-2",
					"image-seedream-5-pro",
				],
			}),
		).toEqual({ initialDraft: null, restoreState: "error", notice: "unavailable" });
	});

	it.each(["image-fast", "image-quality"])(
		"does not translate a retired %s draft into another paid selection",
		(productKey) => {
			expect(
				resolveEditorRecovery({
					requested: true,
					candidate: {
						productKey,
						input: {
							kind: "image-to-image",
							sourceAssetId: SOURCE_ASSET_ID,
							prompt: "Previous draft",
							aspectRatio: "auto",
						},
					},
					sourceAsset,
					allowedProductKeys: ["image-nano-banana-2-lite"],
				}),
			).toEqual({ initialDraft: null, restoreState: "error", notice: "unavailable" });
		},
	);

	it.each([
		["missing draft", null, null],
		[
			"deleted image",
			{
				productKey: "image-nano-banana-2-lite",
				input: {
					kind: "image-to-image",
					prompt: "Change the light",
					sourceAssetId: SOURCE_ASSET_ID,
					skuKey: "nano-banana-2-lite-1k",
					aspectRatio: "auto",
				},
			},
			{ ...sourceAsset, status: "DELETED", deletedAt: new Date("2026-08-25") },
		],
		[
			"non-editor input",
			{
				productKey: "video-fast",
				input: { kind: "image-to-video", prompt: "Animate it", sourceAssetId: SOURCE_ASSET_ID },
			},
			sourceAsset,
		],
	] as const)("reports an explicit error for %s", (_case, candidate, asset) => {
		expect(
			resolveEditorRecovery({
				requested: true,
				candidate,
				sourceAsset: asset,
				allowedProductKeys: ["image-nano-banana-2-lite"],
			}),
		).toEqual({ initialDraft: null, restoreState: "error", notice: "unavailable" });
	});

	it("keeps an ordinary visit empty without showing a recovery error", () => {
		expect(
			resolveEditorRecovery({
				requested: false,
				candidate: null,
				sourceAsset: null,
				allowedProductKeys: ["image-nano-banana-2-lite"],
			}),
		).toEqual({ initialDraft: null, restoreState: "idle", notice: null });
	});
});
