import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	asset: vi.fn(),
	draft: vi.fn(),
	job: vi.fn(),
	parent: vi.fn(),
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
vi.mock("@repo/database", () => ({
	findEffectivePaidSubscription: async () => null,
	findEligibleImageEditParentForOwner: mocks.parent,
	getClaimedGenerationDraft: mocks.draft,
}));
vi.mock("@repo/database/client", () => ({
	db: { mediaAsset: { findFirst: mocks.asset }, generationJob: { findFirst: mocks.job } },
}));
vi.mock("@repo/database/media-image-credit-access", () => ({
	hasSpendablePurchasedImageCredits: mocks.paidImageAccess,
}));
vi.mock("@repo/api/modules/media/lib/executable-route-graph", () => ({
	getCurrentExecutableRouteGraphOptions: async () => ({}),
}));
vi.mock("@repo/api/modules/media/lib/image-result", () => ({
	materializeImageResultForEdit: mocks.materialize,
}));
vi.mock("@shared/lib/server", () => ({
	getServerQueryClient: () => ({ prefetchQuery: async () => undefined }),
}));
vi.mock("@tanstack/react-query", () => ({
	dehydrate: () => ({}),
	HydrationBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));

import { buildColoringPrompt } from "../../../coloring/lib/coloring-prompt";
import { RegisteredEditor } from "./RegisteredEditor";

describe("selected-image tool recovery", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.paidImageAccess.mockResolvedValue(false);
		mocks.asset.mockResolvedValue({
			id: "output",
			status: "READY",
			mimeType: "image/png",
			deletedAt: null,
		});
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
	it("continues a text result with its original model, size and controls from the owned output job", async () => {
		mocks.job.mockResolvedValue({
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
		expect(mocks.job).toHaveBeenCalledWith({
			where: {
				id: "text-job",
				ownerType: "USER",
				ownerId: "owner",
				status: { in: ["SUCCEEDED", "FINALIZING", "PROVIDER_PENDING", "PROVIDER_RUNNING"] },
				assets: { some: { role: "OUTPUT", assetId: "output" } },
			},
			select: { productKey: true, inputSnapshot: true },
		});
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
	it.each([
		null,
		{
			productKey: "image-gpt-image-2",
			inputSnapshot: { kind: "image-to-image", skuKey: "gpt-image-2-4k", aspectRatio: "16:9" },
		},
	])("does not fall back to a different model for an invalid output origin", async (job) => {
		mocks.job.mockResolvedValue(job);
		renderToStaticMarkup(
			await RegisteredEditor({
				searchParams: Promise.resolve({ asset: "output", reuseJob: "unavailable-job" }),
			}),
		);
		expect(mocks.workspace).toHaveBeenCalledWith(
			expect.objectContaining({ restoreState: "error", initialDraft: null }),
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
				where: { id: "output", ownerType: "USER", ownerId: "owner" },
			}),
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
		expect(mocks.parent).not.toHaveBeenCalled();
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
