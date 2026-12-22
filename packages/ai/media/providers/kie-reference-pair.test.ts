import { describe, expect, it, vi } from "vitest";

import type { ProviderSubmitInput } from "../types";
import { KieProviderAdapter } from "./kie";

const sourceAsset = {
	assetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
	transferUrl: "https://transfer.test/subject.jpg",
	mimeType: "image/jpeg",
	byteSize: 20_000_000,
	width: 8000,
	height: 8000,
};
const referenceAsset = {
	...sourceAsset,
	assetId: "asset_01J5ABCD1234EFGH5678JKLMNQ",
	transferUrl: "https://transfer.test/background.webp",
	mimeType: "image/webp",
};
const edit = {
	kind: "image-to-image",
	prompt: "Keep the bottle in the first photo. Use the second photo as a background.",
	skuKey: "minimax-h3-1k",
	aspectRatio: "1:1",
	sourceAsset,
	referenceAsset,
} as const;

describe("ordered Kie reference pairs", () => {
	it.each([
		["minimax-h3-1k", "minimax-h3/image-edit", "image_urls"],
		["gpt-image-2-1k", "gpt-image-2-image-to-image", "input_urls"],
		["nano-banana-2-lite-1k", "nano-banana-2-lite", "image_urls"],
		["gpt-image-2-6-flare-1k", "gpt-image-2-6/flare-image-to-image", "input_urls"],
		["gpt-image-2-6-sunburst-1k", "gpt-image-2-6/sunburst-image-to-image", "input_urls"],
	] as const)(
		"sends both images once in role order for %s",
		async (skuKey, providerModelId, field) => {
			const fetch = vi.fn<typeof globalThis.fetch>(async () =>
				Response.json({ code: 200, data: { taskId: "pair-task" } }),
			);
			await new KieProviderAdapter({ apiKey: "test", fetch }).submit({
				attemptId: "pair-attempt",
				providerModelId,
				input: { ...edit, skuKey },
			});
			expect(fetch).toHaveBeenCalledOnce();
			const body = fetch.mock.calls[0]![1]!.body as string;
			expect(JSON.parse(body)).toMatchObject({
				model: providerModelId,
				input: {
					prompt: edit.prompt,
					[field]: [sourceAsset.transferUrl, referenceAsset.transferUrl],
				},
			});
			expect(body).not.toContain(sourceAsset.assetId);
			expect(body).not.toContain(referenceAsset.assetId);
		},
	);

	async function expectRejected(
		changes: Record<string, unknown>,
		providerModelId = "minimax-h3/image-edit",
	) {
		const fetch = vi.fn<typeof globalThis.fetch>();
		await expect(
			new KieProviderAdapter({ apiKey: "test", fetch }).submit({
				attemptId: "invalid-pair",
				providerModelId,
				input: { ...edit, ...changes },
			} as ProviderSubmitInput),
		).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT", retryable: false });
		expect(fetch).not.toHaveBeenCalled();
	}

	it.each(["sourceAsset", "referenceAsset"] as const)(
		"checks both roles before sending (%s)",
		async (role) => {
			for (const invalid of [
				{ byteSize: 20_000_001 },
				{ byteSize: 0 },
				{ byteSize: undefined },
				{ mimeType: "image/svg+xml" },
				{ mimeType: undefined },
				{ width: 8001 },
				{ width: 0 },
				{ height: null },
				{ width: null, height: null },
				{ transferUrl: "" },
			])
				await expectRejected({ [role]: { ...edit[role], ...invalid } });
		},
	);

	it("never falls back to a single image or a text request for an unusable pair", async () => {
		await expectRejected({ referenceAsset: { ...referenceAsset, assetId: sourceAsset.assetId } });
		await expectRejected({
			referenceAsset: { ...referenceAsset, transferUrl: sourceAsset.transferUrl },
		});
		await expectRejected({ referenceAssetId: referenceAsset.assetId, referenceAsset: undefined });
		await expectRejected({ sourceAsset: undefined });
		await expectRejected({ kind: "text-to-image" }, "minimax-h3/text-to-image");
		await expectRejected({ skuKey: "nano-banana-2-1k" }, "nano-banana-2");
	});
});
