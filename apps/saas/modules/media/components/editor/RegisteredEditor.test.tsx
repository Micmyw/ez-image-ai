import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	asset: vi.fn(),
	draft: vi.fn(),
	job: vi.fn(),
	input: vi.fn(),
	cookies: vi.fn(),
	workspace: vi.fn(),
	preparation: vi.fn(),
	materialize: vi.fn(async () => false),
	paidImageAccess: vi.fn(async () => false),
}));
vi.mock("@auth/lib/server", () => ({ getSession: async () => ({ user: { id: "owner" } }) }));
vi.mock("@media/components/CreatorWorkspace", () => ({
	CreatorWorkspace: (props: unknown) => {
		mocks.workspace(props);
		return <div>Editor</div>;
	},
	AccountInputPreparation: (props: unknown) => {
		mocks.preparation(props);
		return <div>Preparing private image</div>;
	},
}));
vi.mock("@repo/database/media-editor", () => ({
	getEditorJobInput: mocks.input,
	getEditorJobOutput: mocks.job,
	getEditorReference: mocks.asset,
	getClaimedGenerationDraft: mocks.draft,
}));
vi.mock("@repo/database/client", () => ({
	getSnapshotReader: () => ({}),
}));
vi.mock("@repo/api/modules/media/lib/asset-authorization", () => ({
	currentMediaAssetVerificationBoundary: () => ({ provider: "test" }),
}));
vi.mock("@media/lib/editor-account.server", () => ({
	getEditorAccount: async () => ({
		account: { hasPaidImageAccess: await mocks.paidImageAccess() },
	}),
}));
vi.mock("@repo/api/modules/media/lib/image-result", () => ({
	materializeImageResultForEdit: mocks.materialize,
}));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));

import { buildColoringPrompt } from "../../../coloring/lib/coloring-prompt";
import { RegisteredEditor } from "./RegisteredEditor";

const asset = { id: "output", status: "READY", mimeType: "image/png", deletedAt: null };
describe("selected-image tool recovery", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.paidImageAccess.mockResolvedValue(false);
		mocks.asset.mockResolvedValue(asset);
		mocks.cookies.mockResolvedValue({ get: () => undefined });
		mocks.job.mockResolvedValue(null);
	});
	it("restores all models and tiers for an owner with purchased credits and no subscription", async () => {
		mocks.paidImageAccess.mockResolvedValue(true);
		renderToStaticMarkup(await RegisteredEditor({ searchParams: Promise.resolve({}) }));
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({
				allowedProductKeys: expect.arrayContaining([
					"image-minimax-h3",
					"image-seedream-5-5",
					"image-gpt-image-2-6-sunburst",
				]),
				allowedImageSkuKeys: expect.arrayContaining([
					"minimax-h3-4k",
					"seedream-5-5-2k",
					"gpt-image-2-6-sunburst-4k",
				]),
			}),
		);
	});
	it.each([
		["variation", "gpt-image-2-1k", null],
		["print", "gpt-image-2-4k", "quality-upgrade-required"],
	] as const)(
		"restores an owned %s draft from configured sizes and checks access",
		async (resultVersion, skuKey, restoreNotice) => {
			mocks.job.mockResolvedValue({
				asset,
				productKey: "image-gpt-image-2",
				inputSnapshot: { kind: "text-to-image", skuKey: "gpt-image-2-1k", aspectRatio: "3:2" },
			});
			renderToStaticMarkup(
				await RegisteredEditor({
					searchParams: Promise.resolve({ asset: "output", reuseJob: "source-job", resultVersion }),
				}),
			);
			expect(mocks.workspace).toHaveBeenCalledWith(
				expect.objectContaining({
					restoreState: "ready",
					restoreNotice,
					initialDraft: {
						productKey: "image-gpt-image-2",
						input: expect.objectContaining({
							kind: "image-to-image",
							sourceAssetId: "output",
							aspectRatio: "3:2",
							prompt: `${resultVersion}Prompt`,
							skuKey,
						}),
					},
				}),
			);
		},
	);
	it("continues a text result with its original model, size and controls from the owned output job", async () => {
		mocks.job.mockResolvedValue({
			asset,
			productKey: "image-gpt-image-2-6-sunburst",
			inputSnapshot: {
				kind: "text-to-image",
				prompt: "Original prompt",
				skuKey: "gpt-image-2-6-sunburst-4k",
				aspectRatio: "16:9",
				outputFormat: "jpeg",
			},
		});
		renderToStaticMarkup(
			await RegisteredEditor({
				searchParams: Promise.resolve({
					asset: "output",
					reuseJob: "text-job",
					model: "image-minimax-h3",
				}),
			}),
		);
		expect(mocks.job).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				jobId: "text-job",
				assetId: "output",
				ownerId: "owner",
				parent: false,
			}),
			{},
		);
		expect(mocks.materialize).not.toHaveBeenCalled();
		expect(mocks.asset).not.toHaveBeenCalled();
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({
				parentJobId: null,
				restoreState: "ready",
				restoreNotice: "quality-upgrade-required",
				initialDraft: {
					productKey: "image-gpt-image-2-6-sunburst",
					input: {
						kind: "image-to-image",
						prompt: "",
						sourceAssetId: "output",
						skuKey: "gpt-image-2-6-sunburst-4k",
						aspectRatio: "16:9",
						outputFormat: "jpeg",
					},
				},
			}),
		);
	});
	it("keeps an invalid origin unavailable without asking for an import", async () => {
		mocks.job.mockResolvedValue(null);
		renderToStaticMarkup(
			await RegisteredEditor({
				searchParams: Promise.resolve({ asset: "output", reuseJob: "unavailable-job" }),
			}),
		);
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({ restoreState: "error", initialDraft: null }),
		);
	});
	it.each([true, false])(
		"only an in-flight direct approval requests materialization and requires a fresh binding (%s)",
		async (ready) => {
			const output = {
				asset,
				productKey: "image-gpt-image-2",
				inputSnapshot: { kind: "image-to-image", skuKey: "gpt-image-2-1k", aspectRatio: "1:1" },
			};
			mocks.job
				.mockResolvedValueOnce({ pending: true, asset: null })
				.mockResolvedValueOnce(ready ? output : null);
			renderToStaticMarkup(
				await RegisteredEditor({
					searchParams: Promise.resolve({ asset: "output", parentJob: "edit" }),
				}),
			);
			expect(mocks.job).toHaveBeenCalledTimes(2);
			expect(mocks.job).toHaveBeenCalledWith(
				expect.objectContaining({
					ownerId: "owner",
					parent: true,
					jobId: "edit",
					assetId: "output",
				}),
				{},
			);
			expect(mocks.materialize).toHaveBeenCalledExactlyOnceWith("edit", "owner", "output");
			expect(mocks.workspace).toHaveBeenCalledWith(
				expect.objectContaining({
					parentJobId: ready ? "edit" : null,
					restoreState: ready ? "ready" : "error",
				}),
			);
		},
	);
	it("reuses the original input with its checked reference from the same snapshot", async () => {
		mocks.input.mockResolvedValue({
			asset,
			productKey: "image-gpt-image-2",
			inputSnapshot: {
				kind: "image-to-image",
				prompt: "original",
				sourceAssetId: asset.id,
				skuKey: "gpt-image-2-1k",
				aspectRatio: "1:1",
			},
		});
		renderToStaticMarkup(
			await RegisteredEditor({ searchParams: Promise.resolve({ reuseJob: "old-job" }) }),
		);
		expect(mocks.input).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ ownerId: "owner", jobId: "old-job" }),
			{},
		);
		expect(mocks.asset).not.toHaveBeenCalled();
		expect(mocks.materialize).not.toHaveBeenCalled();
		expect(mocks.job).not.toHaveBeenCalled();
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({
				restoreState: "ready",
				initialDraft: expect.objectContaining({
					input: expect.objectContaining({ prompt: "original", sourceAssetId: asset.id }),
				}),
			}),
		);
	});
	it("offers the three approved 1K tiers to an owner without a subscription", async () => {
		renderToStaticMarkup(await RegisteredEditor({ searchParams: Promise.resolve({}) }));
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({
				allowedProductKeys: ["image-minimax-h3", "image-nano-banana-2-lite", "image-gpt-image-2"],
				allowedImageSkuKeys: ["minimax-h3-1k", "nano-banana-2-lite-1k", "gpt-image-2-1k"],
			}),
		);
	});
	it("restores the selected output and tool instruction without claiming an old draft or submitting", async () => {
		const html = renderToStaticMarkup(
			await RegisteredEditor({
				searchParams: Promise.resolve({ asset: "output" }),
				sourceOnlyPrompt: buildColoringPrompt(),
				sourceActions: <span>Print selected image</span>,
			}),
		);
		expect(mocks.asset).toHaveBeenCalledWith(
			expect.objectContaining({
				assetId: "output",
				ownerId: "owner",
			}),
			{},
		);
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({
				restoreState: "ready",
				parentJobId: null,
				initialDraft: expect.objectContaining({
					productKey: "image-nano-banana-2-lite",
					input: expect.objectContaining({
						skuKey: "nano-banana-2-lite-1k",
						kind: "image-to-image",
						sourceAssetId: "output",
						prompt: buildColoringPrompt(),
					}),
				}),
			}),
		);
		expect(mocks.draft).not.toHaveBeenCalled();
		expect(mocks.job).not.toHaveBeenCalled();
		expect(html).toContain("Print selected image");
	});
	it.each([
		null,
		{ id: "output", status: "DELETED", mimeType: "image/png", deletedAt: new Date() },
	])("keeps inaccessible images unavailable and hides their source actions", async (asset) => {
		mocks.asset.mockResolvedValue(asset);
		const html = renderToStaticMarkup(
			await RegisteredEditor({
				searchParams: Promise.resolve({ asset: "output" }),
				sourceOnlyPrompt: buildColoringPrompt(),
				sourceActions: <span>Print selected image</span>,
			}),
		);
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({ restoreState: "error", initialDraft: null }),
		);
		expect(html).not.toContain("Print selected image");
	});
	it("preserves a claimed user's instruction instead of replacing it with tool defaults", async () => {
		mocks.cookies.mockResolvedValue({ get: () => ({ value: "draft-1" }) });
		mocks.draft.mockResolvedValue({
			productKey: "image-nano-banana-2-lite",
			input: {
				kind: "image-to-image",
				sourceAssetId: "output",
				prompt: "My custom lines",
				skuKey: "nano-banana-2-lite-1k",
				aspectRatio: "auto",
			},
		});
		renderToStaticMarkup(
			await RegisteredEditor({
				searchParams: Promise.resolve({}),
				sourceOnlyPrompt: buildColoringPrompt(),
			}),
		);
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({
				initialDraft: expect.objectContaining({
					input: expect.objectContaining({ prompt: "My custom lines" }),
				}),
			}),
		);
	});
	it.each([
		{ authDraft: "10000000-0000-4000-8000-000000000001" },
		{ resume: "workspace" },
		{ upgrade: "complete" },
	])(
		"allows an explicit figurine return %j to restore its photo before a stale claim",
		async (filters) => {
			mocks.cookies.mockResolvedValue({ get: () => ({ value: "unrelated-claimed-draft" }) });
			renderToStaticMarkup(
				await RegisteredEditor({
					preferExplicitBrowserDraft: true,
					searchParams: Promise.resolve(filters),
				}),
			);
			expect(mocks.draft).not.toHaveBeenCalled();
			expect(mocks.workspace).toHaveBeenCalledWith(
				expect.objectContaining({ initialDraft: null, restoreState: "idle" }),
			);
		},
	);
	it.each(["COPYING", "VERIFYING", "FAILED", "EXPIRED"])(
		"keeps a %s claimed image outside the generator across page refreshes",
		async (status) => {
			mocks.cookies.mockResolvedValue({ get: () => ({ value: "draft-pending" }) });
			mocks.draft.mockResolvedValue({
				id: "draft-pending",
				productKey: "image-nano-banana-2-lite",
				input: { kind: "image-to-image", prompt: "Saved instruction" },
				preparation: { promotionId: "copy-1", status },
			});

			for (let refresh = 0; refresh < 2; refresh++) {
				const html = renderToStaticMarkup(
					await RegisteredEditor({ searchParams: Promise.resolve({}) }),
				);
				expect(html).toContain("Preparing private image");
			}
			expect(mocks.preparation).toHaveBeenCalledWith(
				expect.objectContaining({
					draftId: "draft-pending",
					initialStatus: { promotionId: "copy-1", status },
				}),
			);
			expect(mocks.workspace).not.toHaveBeenCalled();
			expect(mocks.asset).not.toHaveBeenCalled();
		},
	);
});
