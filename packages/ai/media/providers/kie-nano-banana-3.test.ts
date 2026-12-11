import { describe, expect, it, vi } from "vitest";

import { quoteCatalogInput } from "../catalog/catalog";
import { staticDispatchRouteFor } from "../catalog/dispatch-manifest";
import { KieProviderAdapter } from "./kie";

const model = "nano-banana-3";
const productKey = "image-nano-banana-3";
const sourceAsset = {
	assetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
	transferUrl: "https://transfer.test/cup",
	mimeType: "image/png",
};
const prompt = "Draw a single pale green ceramic cup.";
const webhookUrl = "https://callback.test/image";

describe("Kie Nano Banana 3 generation and editing", () => {
	it.each(["1k", "2k", "4k", "8k"] as const)(
		"sends the documented single-output %s requests",
		async (size) => {
			const fetch = vi.fn<typeof globalThis.fetch>(async () =>
				Response.json({ code: 200, data: { taskId: "banana-task" } }),
			);
			const adapter = new KieProviderAdapter({ apiKey: "fixture", fetch });
			const selection = {
				skuKey: `nano-banana-3-${size}`,
				aspectRatio: "auto",
				outputFormat: "png",
				background: "transparent",
			} as const;
			for (const kind of ["text-to-image", "image-to-image"] as const) {
				const task = await adapter.submit({
					attemptId: "attempt",
					providerModelId: model,
					webhookUrl,
					input:
						kind === "text-to-image"
							? { kind, prompt, ...selection }
							: { kind, prompt, ...selection, sourceAsset },
				});
				const [url, options] = fetch.mock.lastCall!;
				expect(url).toBe("https://api.kie.ai/api/v1/jobs/createTask");
				expect(await new Response(options?.body).json()).toEqual({
					model,
					callBackUrl: webhookUrl,
					input: {
						prompt,
						resolution: size.toUpperCase(),
						aspect_ratio: "auto",
						background: "transparent",
						output_format: "png",
						...(kind === "image-to-image" ? { image_input: [sourceAsset.transferUrl] } : {}),
					},
				});
				expect(task.providerTaskId).toBe("banana-task");
				expect(task.reconciliation.statusUrl).toContain("recordInfo?taskId=banana-task");
			}
			expect(staticDispatchRouteFor("image", "kie", model)?.providerModelId).toBe(model);
		},
	);

	it("rejects unsupported transparency and input before any provider call", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>();
		const adapter = new KieProviderAdapter({ apiKey: "fixture", fetch });
		const input = {
			kind: "text-to-image",
			prompt,
			skuKey: "nano-banana-3-1k",
			aspectRatio: "1:1",
			background: "transparent",
			outputFormat: "jpeg",
		} as const;
		expect(() => quoteCatalogInput({ productKey, input })).toThrow();
		await expect(
			adapter.submit({ attemptId: "attempt", providerModelId: model, input }),
		).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });
		await expect(
			adapter.submit({
				attemptId: "attempt",
				providerModelId: model,
				input: {
					...input,
					kind: "image-to-image",
					outputFormat: "png",
					sourceAsset: { ...sourceAsset, mimeType: "image/webp" },
				},
			}),
		).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });
		expect(fetch).not.toHaveBeenCalled();
	});
});
