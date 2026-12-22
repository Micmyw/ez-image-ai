import { TEMPORARY_REFERENCE_TTL_MS } from "@repo/config";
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
	sign: vi.fn(({ assetId }: { assetId: string }) => "signed-" + assetId),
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
vi.mock("@repo/api/modules/media/lib/temporary-reference-token", () => ({
	signTemporaryReference: mocks.sign,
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
	it("starts a selected primary photo on H3 only in the reference editor", async () => {
		renderToStaticMarkup(
			await RegisteredEditor({
				searchParams: Promise.resolve({ asset: asset.id }),
				referencePair: true,
				requireReference: true,
			}),
		);
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({
				requireReference: true,
				restoreState: "ready",
				initialDraft: {
					productKey: "image-minimax-h3",
					input: expect.objectContaining({ sourceAssetId: asset.id, skuKey: "minimax-h3-1k" }),
				},
			}),
		);
		expect(mocks.sign).not.toHaveBeenCalled();
	});
	it.each(["valid", "other owner", "expired", "swapped", "other editor", "claim"] as const)(
		"restores only an authorized job pair with its original receipt lifetimes (%s)",
		async (scenario) => {
			const primary = { ...asset, id: "10000000-0000-4000-8000-000000000001" };
			const secondary = { ...asset, id: "10000000-0000-4000-8000-000000000002" };
			const input = {
				kind: "image-to-image",
				prompt: "Keep the subject and use the reference style.",
				skuKey: "minimax-h3-1k",
				aspectRatio: "auto",
				sourceAssetId: primary.id,
				referenceAssetId: secondary.id,
			};
			const now = Date.now();
			function receipt(assetId: string, expired = false) {
				const start = expired ? now - TEMPORARY_REFERENCE_TTL_MS - 1000 : now;
				return {
					v: 1,
					ownerId: "owner",
					assetId,
					contentType: "image/png",
					bytes: 1024,
					checksum: "a".repeat(64),
					createdAt: new Date(start).toISOString(),
					expiresAt: new Date(start + TEMPORARY_REFERENCE_TTL_MS).toISOString(),
				};
			}
			const temporaryReference = receipt(primary.id);
			const referenceTemporary = receipt(
				scenario === "swapped" ? primary.id : secondary.id,
				scenario === "expired",
			);
			if (scenario === "other owner") referenceTemporary.ownerId = "different-owner";
			const productKey = "image-minimax-h3";
			mocks.input.mockResolvedValue({
				asset: primary,
				referenceAsset: secondary,
				productKey,
				inputSnapshot: input,
				temporaryReference,
				referenceTemporary,
			});
			if (scenario === "claim") {
				mocks.cookies.mockResolvedValue({ get: () => ({ value: "claimed" }) });
				mocks.asset.mockResolvedValue(primary);
				mocks.draft.mockResolvedValue({ productKey, input });
			}
			renderToStaticMarkup(
				await RegisteredEditor({
					searchParams: Promise.resolve(scenario === "claim" ? {} : { reuseJob: "pair-job" }),
					referencePair: scenario !== "other editor",
				}),
			);
			const props = mocks.workspace.mock.calls[0]![0];
			if (scenario !== "valid") {
				expect(props).toMatchObject({ initialDraft: null, restoreState: "error" });
				expect(props.temporaryReference).toBeUndefined();
				expect(props.secondaryReference).toBeUndefined();
				return;
			}
			expect(mocks.input).toHaveBeenCalledExactlyOnceWith(
				{ ownerId: "owner", jobId: "pair-job", verification: { provider: "test" } },
				{},
			);
			expect(mocks.asset).not.toHaveBeenCalled();
			expect(props).toMatchObject({ initialDraft: { productKey, input }, restoreState: "ready" });
			expect(props.temporaryReference).toEqual({
				assetId: primary.id,
				token: "signed-" + primary.id,
				expiresAt: temporaryReference.expiresAt,
			});
			expect(props.secondaryReference).toEqual({
				assetId: secondary.id,
				token: "signed-" + secondary.id,
				expiresAt: referenceTemporary.expiresAt,
			});
		},
	);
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
	it.each(["malformed", "10000000-0000-4000-8000-000000000001"])(
		"keeps the ordinary editor free of stale claims on an explicit sign-in return %s",
		async (authDraft) => {
			mocks.cookies.mockResolvedValue({ get: () => ({ value: "unrelated-claimed-draft" }) });
			renderToStaticMarkup(
				await RegisteredEditor({ searchParams: Promise.resolve({ authDraft, resume: "text" }) }),
			);
			expect(mocks.draft).not.toHaveBeenCalled();
			expect(mocks.workspace).toHaveBeenCalledWith(
				expect.objectContaining({ initialDraft: null, restoreState: "idle" }),
			);
		},
	);
	it("never uses an unrelated server claim when a reference editor login link is malformed", async () => {
		mocks.cookies.mockResolvedValue({ get: () => ({ value: "unrelated-claimed-draft" }) });
		renderToStaticMarkup(
			await RegisteredEditor({
				referencePair: true,
				preferExplicitBrowserDraft: true,
				searchParams: Promise.resolve({ authDraft: "malformed" }),
			}),
		);
		expect(mocks.draft).not.toHaveBeenCalled();
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({ initialDraft: null, restoreState: "idle" }),
		);
	});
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
