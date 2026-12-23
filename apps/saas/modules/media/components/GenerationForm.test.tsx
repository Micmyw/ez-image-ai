import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { EffectEditorContext } from "../../effects/lib/editor-context";
import * as guestDraft from "../../effects/lib/editor-guest-draft";
import type { EffectPageContent, PublicEffectPreset } from "../../effects/lib/types";
import {
	resolveEditorAllowedProductKeys,
	resolveEditorAllowedImageSkuKeys,
} from "../lib/editor-recovery";
import { photoStarters } from "../lib/photo-starters";
import { ToolPromptProvider } from "../lib/tool-prompt-context";

const mocks = vi.hoisted(() => ({
	useGeneration: vi.fn(),
	modelOptions: vi.fn(),
	openStarter: vi.fn<(input: { onSelect: () => boolean }) => void>(),
	upgrade: vi.fn(),
	push: vi.fn(),
	missingModel: null as string | null,
}));
const navigation = vi.hoisted(() => ({ pathname: "/create", search: "", locale: "en" }));
vi.mock("@auth/hooks/use-session", () => ({
	useSession: () => ({ loaded: true, user: { id: "form-owner" } }),
}));
vi.mock("./editor/RegisteredEditorDock", () => ({ RegisteredEditorDock: () => null }));
vi.mock("./ImageModelSelector", async (importOriginal) => {
	const { ImageModelSelector } = await importOriginal<typeof import("./ImageModelSelector")>();
	return {
		ImageModelSelector: (props: React.ComponentProps<typeof ImageModelSelector>) => {
			mocks.modelOptions(props);
			return <ImageModelSelector {...props} />;
		},
	};
});

vi.mock("@shared/hooks/router", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@payments/components/upgrade-context", () => ({ useUpgrade: () => mocks.upgrade }));
vi.mock("@shared/lib/purchase-attribution", () => ({ captureCheckoutTrigger: vi.fn() }));
vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(navigation.search),
	usePathname: () => navigation.pathname,
}));
vi.mock("@payments/components/EditorUpgradeDialog", () => ({
	EditorUpgradeDialog: ({ open }: { open: boolean }) =>
		open ? <span>Localized upgrade dialog</span> : null,
}));
vi.mock("@payments/components/SelectedImagePassOffer", () => ({
	SelectedImagePassOffer: () => <span data-test="available-image-pass" />,
}));
vi.mock("@payments/components/StarterOfferLink", () => ({
	StarterOfferLink: ({
		requiredCredits,
		onSelect,
	}: {
		requiredCredits: number;
		onSelect: () => boolean;
	}) => {
		mocks.openStarter({ onSelect });
		return <button type="button">Starter monthly at {requiredCredits} credits per edit</button>;
	},
}));

vi.mock("@repo/ui/components/alert", () => ({
	Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@repo/ui/components/button", () => ({
	Button: ({
		children,
		disabled,
		type,
		render,
		"data-test": dataTest,
	}: {
		children: React.ReactNode;
		disabled?: boolean;
		type?: "button" | "submit" | "reset";
		render?: (props: Record<string, unknown>) => React.ReactNode;
		"data-test"?: string;
	}) => {
		const props = { children, disabled, type, "data-test": dataTest };
		return render ? render(props) : <button {...props}>{children}</button>;
	},
}));
vi.mock("@repo/ui/components/select", () => {
	const Container = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
	return {
		Select: Container,
		SelectContent: Container,
		SelectItem: Container,
		SelectTrigger: Container,
		SelectValue: () => null,
	};
});
vi.mock("@repo/ui/components/popover", () => ({
	Popover: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	PopoverTrigger: ({ render }: { render: React.ReactNode }) => render,
}));
vi.mock("next-intl", () => ({
	useLocale: () => navigation.locale,
	useTranslations: () => (key: string, values?: Record<string, unknown>) =>
		({
			product: "Localized image model",
			edit: "Start edit",
			generate: "Generate image",
			creditAmount: `${typeof values?.credits === "number" || typeof values?.credits === "string" ? values.credits : "—"} credits`,
			"products.image-nano-banana-2-lite.label": "Localized Nano Banana 2 Lite",
			"products.image-minimax-h3.label": "MiniMax H3 Image",
			"products.image-minimax-h3.description": "Create and edit images",
			"skus.minimax-h3-1k.label": "H3 1K",
			"skus.minimax-h3-2k.label": "H3 2K",
			"skus.minimax-h3-4k.label": "H3 4K",
			"products.image-nano-banana-2-lite.description": "Localized fast 1K edits",
			"products.image-gpt-image-2.label": "Localized GPT Image 2",
			"products.image-gpt-image-2.description": "Localized detailed 1K, 2K, and 4K edits",
			"products.image-gpt-image-2-5-sunburst.label": "GPT Image 2.5 Sunburst",
			"products.image-gpt-image-2-5-sunburst.description": "Detailed 1K, 2K, and 4K images",
			"products.image-seedream-5-pro.label": "Localized Seedream 5 Pro",
			"products.image-seedream-5-pro.description": "Localized Basic and High edits",
			"skus.nano-banana-2-lite-1k.label": "Localized 1K",
			"skus.gpt-image-2-1k.label": "Localized GPT 1K",
			"skus.gpt-image-2-2k.label": "Localized 2K",
			"skus.gpt-image-2-4k.label": "Localized 4K",
			"skus.gpt-image-2-5-sunburst-1k.label": "Sunburst 1K",
			"modelMenu.viewPlans": "View plans",
			paidPlan: "Paid plan",
			"skus.seedream-5-pro-basic-1k.label": "Localized 1K Basic",
			"skus.seedream-5-pro-high-2k.label": "Localized 2K High",
			"fields.prompt": "Localized edit instruction",
			"generation.promptLabel": "Localized image prompt",
			"fields.sourceAssetId": "Localized source image",
			"outputSettings.resolution": "Localized resolution",
			"outputSettings.quality": "Localized quality",
			"outputSettings.outputFormat": "Localized output format",
			"outputSettings.background": "Localized background",
			"outputSettings.credits": "EzImageAI Credits",
			"outputSettings.optionLabels.1k": "Localized 1K",
			"outputSettings.optionLabels.2k": "Localized 2K",
			"outputSettings.optionLabels.4k": "Localized 4K",
			"outputSettings.optionLabels.basic": "Localized Basic",
			"outputSettings.optionLabels.high": "Localized High",
			"outputSettings.optionLabels.png": "PNG",
			"outputSettings.optionLabels.jpeg": "JPEG",
			"outputSettings.optionLabels.auto": "Localized automatic",
			"outputSettings.optionLabels.opaque": "Localized opaque",
			"outputSettings.optionLabels.transparent": "Localized transparent",
			credits:
				typeof values?.credits === "number" || typeof values?.credits === "string"
					? `${values.credits} localized credits`
					: "localized credits",
			"errors.insufficientCredits": "Not enough credits",
			"errors.concurrentLimit": "Concurrent edit limit reached",
			"errors.providerBusy": "The image service is temporarily at capacity",
			requiredCredits:
				typeof values?.credits === "number" || typeof values?.credits === "string"
					? `${values.credits} credits needed`
					: "credits needed",
			availableCredits:
				typeof values?.credits === "number" || typeof values?.credits === "string"
					? `${values.credits} credits available`
					: "credits available",
			upgrade: "Upgrade",
			concurrentJobs:
				typeof values?.count === "number" || typeof values?.count === "string"
					? `${values.count} running edits`
					: "running edits",
			history: "View History",
		})[key] ?? key,
}));
vi.mock("../hooks/use-generation", () => ({ useGeneration: mocks.useGeneration }));

vi.mock("../lib/image-catalog", async (importOriginal) => {
	const { imageCatalog } = await importOriginal<typeof import("../lib/image-catalog")>();
	return {
		imageCatalog: {
			...imageCatalog,
			get products() {
				return imageCatalog.products.filter(({ key }) => key !== mocks.missingModel);
			},
		},
	};
});

function generationState(imagePass?: {
	available: number;
	availableSkuKeys: string[];
	subscriptionFreeSkuKeys: string[];
}) {
	return {
		createGeneration: {
			error: null as Error | null,
			isPending: false,
			mutateAsync: vi.fn(),
		},
		creditAccount: {
			data: {
				spendableCredits: "0",
				reservedCredits: "0",
				creditDebt: "0",
				version: 0,
				imagePass,
			},
		},
		beginNewAction: vi.fn(),
	};
}
vi.mock("./editor/ImageSourcePanel", () => ({
	ImageSourcePanel: () => <span>Localized source image</span>,
}));

import { GenerationForm } from "./GenerationForm";

const effectPreset: PublicEffectPreset = {
	id: "studio-portrait",
	version: 1,
	name: "Studio portrait",
	prompt: "Keep the face and create a retro portrait.",
	inputRequirement: "required",
	inputHint: "Use a clear photo",
	productKey: "image-nano-banana-2-lite",
	parameters: { skuKey: "nano-banana-2-lite-1k", aspectRatio: "auto" },
	exampleIds: [],
};
const testEffect: EffectPageContent = {
	id: "retro-portrait",
	slug: "retro-portrait",
	title: "Retro portrait",
	summary: "A retro portrait",
	seoTitle: "Retro portrait",
	seoDescription: "A retro portrait",
	primaryCategoryId: "portraits",
	tags: [],
	status: "draft",
	trendStage: "none",
	defaultPresetId: effectPreset.id,
	presets: [effectPreset],
	examples: [],
	instructions: [],
	limitations: [],
	faq: [],
	relatedEffectIds: [],
	updatedAt: "2026-09-29",
};
function withEffectEditor(child: React.ReactNode) {
	return (
		<EffectEditorContext.Provider
			value={{
				effect: testEffect,
				preview: true,
				selectedPreset: effectPreset,
				prompt: effectPreset.prompt,
				isBusy: false,
				requestPreset: vi.fn(),
				focusEditor: vi.fn(),
				bindEditor: () => () => undefined,
				updateEditor: vi.fn(),
				getReturnPath: () => "/create",
				getAnalyticsContext: () => undefined,
				guestDraft,
				resultContainer: null,
				setResultContainer: vi.fn(),
				hasResult: false,
				setResultActive: vi.fn(),
			}}
		>
			{child}
		</EffectEditorContext.Provider>
	);
}

describe("GenerationForm product copy", () => {
	it.each([
		{ path: "/gpt-image-2-6", outputFormat: "png" as const, size: "4k" as const },
		{ path: "/ai-svg-generator", outputFormat: "svg" as const, size: "1k" as const },
		{ path: "/ai-gif-generator", outputFormat: "gif" as const, size: "1k" as const },
	])(
		"shows one-pass funding without a subscription gate at $path",
		({ path, outputFormat, size }) => {
			navigation.pathname = path;
			navigation.search = "model=image-gpt-image-2-6-sunburst";
			const skuKey = `gpt-image-2-6-sunburst-${size}` as const;
			mocks.useGeneration.mockReturnValue(
				generationState({
					available: 2,
					availableSkuKeys: [skuKey],
					subscriptionFreeSkuKeys: [skuKey],
				}),
			);
			const markup = renderToStaticMarkup(
				<GenerationForm
					onCreated={vi.fn()}
					initialFundingSource="IMAGE_PASS"
					allowedProductKeys={resolveEditorAllowedProductKeys(undefined, undefined)}
					initialDraft={{
						productKey: "image-gpt-image-2-6-sunburst",
						input: {
							kind: "text-to-image",
							prompt: "A paper forest",
							skuKey,
							aspectRatio: "1:1",
							outputFormat,
							...(outputFormat === "gif" ? { frameCount: 16, frameDurationMs: 120 } : {}),
						},
					}}
				/>,
			);
			expect(markup).toContain("onePass");
			expect(markup).not.toContain("View plans");
			expect(markup).not.toContain("fundingSizeNotEligible");
			expect(markup.match(/<button(?=[^>]*type="submit")[^>]*>/)?.[0]).not.toContain("disabled");
		},
	);
	it.each(["new-pass", "legacy-pass", "credits"])(
		"keeps premium controls and the submit action aligned for %s funding",
		(funding) => {
			mocks.useGeneration.mockReturnValue(
				generationState({
					available: 3,
					availableSkuKeys: ["gpt-image-2-2k", "gpt-image-2-4k"],
					subscriptionFreeSkuKeys:
						funding === "legacy-pass" ? [] : ["gpt-image-2-2k", "gpt-image-2-4k"],
				}),
			);
			const markup = renderToStaticMarkup(
				<GenerationForm
					onCreated={vi.fn()}
					initialFundingSource={funding === "credits" ? "CREDITS" : "IMAGE_PASS"}
					allowedProductKeys={resolveEditorAllowedProductKeys(undefined, undefined)}
					allowedImageSkuKeys={resolveEditorAllowedImageSkuKeys(undefined, undefined)}
					initialDraft={{
						productKey: "image-gpt-image-2",
						input: {
							kind: "text-to-image",
							prompt: "A precise 4K product photo",
							skuKey: "gpt-image-2-4k",
							aspectRatio: "4:3",
						},
					}}
				/>,
			);
			const options = mocks.modelOptions.mock.calls.at(-1)?.[0].products;
			expect(
				options.find((product: { key: string }) => product.key === "image-gpt-image-2")
					.requiresUpgrade,
			).toBe(funding !== "new-pass");
			if (funding === "new-pass") {
				expect(markup).not.toContain("View plans");
				expect(markup).toContain("onePass");
				expect(markup.match(/<button(?=[^>]*type="submit")[^>]*>/)?.[0]).not.toContain("disabled");
			} else {
				expect(markup).toContain("View plans");
				expect(markup).not.toContain('type="submit"');
			}
		},
	);
	it("unlocks a premium model's default SKU from a selected Lite model only with explicit new-pass funding", () => {
		mocks.useGeneration.mockReturnValue(
			generationState({
				available: 3,
				availableSkuKeys: ["nano-banana-2-lite-1k", "gpt-image-2-1k"],
				subscriptionFreeSkuKeys: ["nano-banana-2-lite-1k", "gpt-image-2-1k"],
			}),
		);
		renderToStaticMarkup(
			<GenerationForm
				onCreated={vi.fn()}
				initialFundingSource="IMAGE_PASS"
				allowedProductKeys={resolveEditorAllowedProductKeys(undefined, undefined)}
			/>,
		);
		const options = mocks.modelOptions.mock.calls.at(-1)?.[0].products;
		expect(
			options.find((product: { key: string }) => product.key === "image-gpt-image-2")
				.requiresUpgrade,
		).toBe(false);
	});
	it("hides the reference uploader for a tool's scene mode", () => {
		const markup = renderToStaticMarkup(
			<ToolPromptProvider initialPrompt="A Christmas scene" allowReference={false}>
				<GenerationForm onCreated={vi.fn()} />
			</ToolPromptProvider>,
		);
		expect(markup).not.toContain("Localized source image");
		expect(markup).toContain("A Christmas scene");
	});
	it("uses a tool instruction but does not replace a recovered user's prompt", () => {
		mocks.useGeneration.mockReturnValue(generationState());
		const fresh = renderToStaticMarkup(
			<ToolPromptProvider initialPrompt="Turn my uploaded photo into coloring outlines">
				<GenerationForm onCreated={vi.fn()} requireReference />
			</ToolPromptProvider>,
		);
		expect(fresh).toContain("Turn my uploaded photo into coloring outlines");
		const recovered = renderToStaticMarkup(
			<ToolPromptProvider initialPrompt="Turn my uploaded photo into coloring outlines">
				<GenerationForm
					onCreated={vi.fn()}
					requireReference
					initialDraft={{
						productKey: "image-nano-banana-2-lite",
						input: {
							kind: "image-to-image",
							prompt: "Keep my own customized instruction",
							sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
							skuKey: "nano-banana-2-lite-1k",
							aspectRatio: "auto",
						},
					}}
				/>
			</ToolPromptProvider>,
		);
		expect(recovered).toContain("Keep my own customized instruction");
		expect(recovered).not.toContain("Turn my uploaded photo into coloring outlines");
	});
	it("keeps only the source uploader and existing controls for a preset-only edit", () => {
		const html = renderToStaticMarkup(
			<ToolPromptProvider initialPrompt="Camera figurine preset" presetOnly requireReference>
				<GenerationForm
					onCreated={vi.fn()}
					initialDraft={{
						productKey: "image-nano-banana-2-lite",
						input: {
							kind: "image-to-image",
							prompt: "Previous free-form text",
							sourceAssetId: "owned-source",
							skuKey: "nano-banana-2-lite-1k",
						},
					}}
				/>
			</ToolPromptProvider>,
		);
		expect(html).not.toMatch(
			/<textarea|generation-prompt|Previous free-form text|Camera figurine preset|registered-editor-dock|data-generator-mode/,
		);
		expect(html).toContain('data-composer-kind="image-to-image"');
		expect(html).toContain('data-test="generation-submit"');
	});
	it("never restores an automatic edit as text when the login photo is missing", () => {
		const html = renderToStaticMarkup(
			<GenerationForm
				onCreated={vi.fn()}
				initialDraft={{
					productKey: "image-nano-banana-2-lite",
					automaticPhotoPrompt: true,
					input: {
						kind: "text-to-image",
						prompt: photoStarters[0].prompt,
						skuKey: "nano-banana-2-lite-1k",
					},
				}}
			/>,
		);
		expect(html).not.toContain(photoStarters[0].prompt);
		expect(html.match(/<button(?=[^>]*type="submit")[^>]*>/)?.[0]).toContain("disabled");
	});
	it("keeps a deliberately empty recovered prompt instead of inserting the tool starter", () => {
		const html = renderToStaticMarkup(
			<ToolPromptProvider initialPrompt="A starter image that must not replace a draft">
				<GenerationForm
					onCreated={vi.fn()}
					initialDraft={{
						productKey: "image-nano-banana-2-lite",
						input: {
							kind: "text-to-image",
							prompt: "",
							skuKey: "nano-banana-2-lite-1k",
							aspectRatio: "1:1",
						},
					}}
				/>
			</ToolPromptProvider>,
		);
		expect(html).not.toContain("A starter image that must not replace a draft");
	});
	beforeEach(() => {
		navigation.pathname = "/create";
		navigation.search = "";
		navigation.locale = "en";
		mocks.openStarter.mockClear();
		mocks.upgrade.mockClear();
		mocks.push.mockClear();
		mocks.missingModel = null;
		mocks.useGeneration.mockReturnValue(generationState());
	});

	it("starts a fresh free workspace on GPT Image 2 1K at five credits", () => {
		const html = renderToStaticMarkup(
			<GenerationForm
				onCreated={vi.fn()}
				allowedProductKeys={resolveEditorAllowedProductKeys(undefined, undefined)}
				allowedImageSkuKeys={resolveEditorAllowedImageSkuKeys(undefined, undefined)}
			/>,
		);
		expect(html).toContain("Localized GPT Image 2");
		expect(html).not.toContain('data-test="image-purpose-shortcuts"');
		expect(
			mocks.modelOptions.mock.lastCall?.[0].products.map((product: { key: string }) => product.key),
		).toContain("image-minimax-h3");
		expect(mocks.modelOptions.mock.lastCall?.[0].skuKey).toBe("gpt-image-2-1k");
		expect(mocks.modelOptions.mock.lastCall?.[0].value).toBe("image-gpt-image-2");
		expect(html).toContain("5 credits");
	});

	it.each(["minimax-h3-2k", "minimax-h3-4k"] as const)(
		"requires an upgrade for recovered free-account %s",
		(skuKey) => {
			const html = renderToStaticMarkup(
				<GenerationForm
					onCreated={vi.fn()}
					initialDraft={{
						productKey: "image-minimax-h3",
						input: { kind: "text-to-image", prompt: "A ceramic vase", skuKey, aspectRatio: "1:1" },
					}}
					allowedProductKeys={resolveEditorAllowedProductKeys(undefined, undefined)}
					allowedImageSkuKeys={resolveEditorAllowedImageSkuKeys(undefined, undefined)}
				/>,
			);
			const h3 = mocks.modelOptions.mock.lastCall?.[0].products.find(
				(product: { key: string }) => product.key === "image-minimax-h3",
			);
			expect(h3.requiresUpgrade).toBe(true);
			expect(h3.requiresUpgradeSkuKeys).toEqual(["minimax-h3-2k", "minimax-h3-4k"]);
			expect(html).toContain(
				`<span>View plans</span><span class="composer-submit-cost">${skuKey === "minimax-h3-2k" ? 10 : 20} credits</span>`,
			);
		},
	);

	it("fills the article preset without accepting a conflicting model query or creating a task", () => {
		navigation.pathname = "/blog/1980s-ai-photo";
		navigation.search = "model=image-gpt-image-2";
		const state = generationState();
		mocks.useGeneration.mockReturnValue(state);
		const markup = renderToStaticMarkup(withEffectEditor(<GenerationForm onCreated={vi.fn()} />));
		expect(markup).toContain(effectPreset.prompt);
		const trigger = markup.match(
			/<button[^>]*data-test="editor-model-trigger"[\s\S]*?<\/button>/,
		)?.[0];
		expect(trigger).toContain("Localized Nano Banana 2 Lite");
		expect(trigger).not.toContain("Localized GPT Image 2");
		expect(state.createGeneration.mutateAsync).not.toHaveBeenCalled();
	});

	it("keeps the editor inert until private draft recovery completes", () => {
		const pending = renderToStaticMarkup(
			withEffectEditor(<GenerationForm ready={false} onCreated={vi.fn()} />),
		);
		expect(pending).toMatch(
			/<form[^>]*data-editor-ready="false"[^>]*aria-busy="true"[^>]*inert=""/,
		);
		const ready = renderToStaticMarkup(
			withEffectEditor(<GenerationForm ready onCreated={vi.fn()} />),
		);
		expect(ready).toMatch(/<form[^>]*data-editor-ready="true"[^>]*aria-busy="false"/);
		expect(ready).not.toMatch(/<form[^>]*inert=/);
	});

	it.each([false, true])(
		"keeps draft recovery stable when the requested model is missing (effect editor: %s)",
		(effectEditor) => {
			navigation.pathname = "/models/gpt-image-2";
			const renderPending = () => {
				const form = <GenerationForm ready={false} onCreated={vi.fn()} />;
				return renderToStaticMarkup(effectEditor ? withEffectEditor(form) : form);
			};
			const pending = renderPending();
			mocks.missingModel = effectEditor ? effectPreset.productKey : "image-gpt-image-2";
			expect(renderPending()).toBe(pending);
		},
	);

	it("keeps a recovered private prompt instead of replacing it with the preset default", () => {
		const markup = renderToStaticMarkup(
			withEffectEditor(
				<GenerationForm
					onCreated={vi.fn()}
					initialDraft={{
						productKey: "image-nano-banana-2-lite",
						input: {
							kind: "image-to-image",
							prompt: "My saved private portrait changes",
							sourceAssetId: "owned-reference",
							skuKey: "nano-banana-2-lite-1k",
							aspectRatio: "auto",
						},
					}}
				/>,
			),
		);
		expect(markup).toContain("My saved private portrait changes");
		expect(markup).not.toContain(effectPreset.prompt);
	});

	it("keeps an unavailable effect model selected and explains why it cannot submit", () => {
		mocks.missingModel = effectPreset.productKey;
		const markup = renderToStaticMarkup(
			withEffectEditor(
				<GenerationForm
					onCreated={vi.fn()}
					initialSourceReady
					initialDraft={{
						productKey: effectPreset.productKey,
						input: {
							kind: "image-to-image",
							prompt: effectPreset.prompt,
							sourceAssetId: "owned-reference",
							skuKey: "nano-banana-2-lite-1k",
							aspectRatio: "auto",
						},
					}}
				/>,
			),
		);
		expect(markup).toContain("modelUnavailable");
		expect(markup).toContain(effectPreset.prompt);
		expect(markup).toMatch(/<button(?=[^>]*data-test="generation-submit")[^>]*disabled/);
		const trigger = markup.match(
			/<button[^>]*data-test="editor-model-trigger"[\s\S]*?<\/button>/,
		)?.[0];
		expect(trigger).toContain("Localized Nano Banana 2 Lite");
	});

	it.each([
		["/models/gpt-image-2", ""],
		["/create", "model=image-gpt-image-2"],
	])("renders the requested model on the first frame at %s?%s", (pathname, search) => {
		navigation.pathname = pathname;
		navigation.search = search;
		const markup = renderToStaticMarkup(<GenerationForm onCreated={vi.fn()} />);
		const trigger = markup.match(
			/<button[^>]*data-test="editor-model-trigger"[\s\S]*?<\/button>/,
		)?.[0];
		expect(trigger).toContain("Localized GPT Image 2");
		expect(trigger).not.toContain("Localized Nano Banana 2 Lite");
	});

	it("keeps the requested model label while the private draft is loading", () => {
		navigation.pathname = "/models/gpt-image-2";
		const markup = renderToStaticMarkup(<GenerationForm ready={false} onCreated={vi.fn()} />);
		const trigger = markup.match(
			/<button[^>]*data-test="editor-model-trigger"[\s\S]*?<\/button>/,
		)?.[0];
		expect(trigger).toContain("Localized GPT Image 2");
		expect(trigger).not.toContain("Choose a model");
	});

	it("lets an explicit fresh-workspace model override a stale query on the first frame", () => {
		navigation.pathname = "/models/nano-banana-2-lite";
		navigation.search = "model=image-gpt-image-2";
		const markup = renderToStaticMarkup(
			<GenerationForm onCreated={vi.fn()} initialProductKey="image-nano-banana-2-lite" />,
		);
		const trigger = markup.match(
			/<button[^>]*data-test="editor-model-trigger"[\s\S]*?<\/button>/,
		)?.[0];
		expect(trigger).toContain("Localized Nano Banana 2 Lite");
		expect(trigger).not.toContain("Localized GPT Image 2");
	});

	it("opens the selected public example as editable prompt text", () => {
		navigation.search = "example=mediterranean";
		const markup = renderToStaticMarkup(<GenerationForm onCreated={vi.fn()} />);
		const prompt = markup.match(/<textarea[^>]*id="generation-prompt"[\s\S]*?<\/textarea>/)?.[0];
		expect(prompt).toContain("items.mediterranean.prompt");
	});

	it("defaults to MiniMax H3 and lists only two-image models in the reference editor", () => {
		const markup = renderToStaticMarkup(
			<ToolPromptProvider
				initialPrompt="Use the second image for colors only."
				returnPath="/reference-image-editor"
				requireReference
			>
				<GenerationForm
					onCreated={vi.fn()}
					layout="minimal"
					workspaceDraftPath="/reference-image-editor"
				/>
			</ToolPromptProvider>,
		);
		const options = mocks.modelOptions.mock.lastCall?.[0];
		expect(options.value).toBe("image-minimax-h3");
		expect(options.skuKey).toBe("minimax-h3-1k");
		expect(options.products.map((product: { key: string }) => product.key).sort()).toEqual([
			"image-gpt-image-2",
			"image-gpt-image-2-6-flare",
			"image-gpt-image-2-6-sunburst",
			"image-minimax-h3",
			"image-nano-banana-2-lite",
		]);
		expect(markup).toContain("Use the second image for colors only.</textarea>");
	});
	it.each([
		{ path: "/reference-image-editor", locale: "en", pair: true },
		{ path: "/reference-image-editor", locale: "de", pair: true },
		{ path: "/image-to-image", locale: "en", pair: false },
		{ path: "/photo-to-coloring-page", locale: "en", pair: false },
	])(
		"scopes the second required image to the English reference editor ($path, $locale)",
		({ path, locale, pair }) => {
			navigation.locale = locale;
			const editor = (
				<GenerationForm
					onCreated={vi.fn()}
					layout="minimal"
					workspaceDraftPath={path}
					initialDraft={{
						productKey: "image-nano-banana-2-lite",
						input: {
							kind: "text-to-image",
							prompt: "Keep my hand-written description",
							skuKey: "nano-banana-2-lite-1k",
							aspectRatio: "auto",
						},
					}}
				/>
			);
			const markup = renderToStaticMarkup(
				path === "/reference-image-editor" ? (
					<ToolPromptProvider
						initialPrompt=""
						returnPath="/reference-image-editor"
						requireReference
					>
						{editor}
					</ToolPromptProvider>
				) : (
					editor
				),
			);
			expect(markup.includes("data-reference-pair")).toBe(pair);
			expect(markup.match(/Localized source image/g)).toHaveLength(pair ? 2 : 1);
			expect(markup).toContain(
				path === "/reference-image-editor"
					? 'data-composer-kind="image-to-image"'
					: 'data-composer-kind="text-to-image"',
			);
			if (pair) expect(markup).toContain("Add main photo");
			expect(markup).toContain("Keep my hand-written description</textarea>");
		},
	);

	it.each([false, true])(
		"offers upload before submission only in reference mode (%s)",
		(requireReference) => {
			const markup = renderToStaticMarkup(
				<GenerationForm
					onCreated={vi.fn()}
					requireReference={requireReference}
					initialDraft={{
						productKey: "image-nano-banana-2-lite",
						input: {
							kind: "text-to-image",
							prompt: "A product on a neutral background",
							skuKey: "nano-banana-2-lite-1k",
							aspectRatio: "1:1",
						},
					}}
				/>,
			);
			const action = markup.match(
				/<button[^>]*data-test="generation-submit"[^>]*>[\s\S]*?<\/button>/,
			)?.[0];
			expect(action).toBeDefined();
			expect(action).not.toContain("disabled");
			expect(action).toContain(requireReference ? 'type="button"' : 'type="submit"');
			if (requireReference) expect(action).toContain("addReference");
		},
	);

	it("requires reselecting a guest reference after sign-in instead of silently making a text image", () => {
		const markup = renderToStaticMarkup(
			<GenerationForm
				onCreated={vi.fn()}
				initialDraft={{
					productKey: "image-nano-banana-2-lite",
					input: {
						kind: "image-to-image",
						sourceAssetId: "",
						prompt: "Keep this subject",
						skuKey: "nano-banana-2-lite-1k",
						aspectRatio: "1:1",
					},
				}}
			/>,
		);
		const action = markup.match(
			/<button[^>]*data-test="generation-submit"[^>]*>[\s\S]*?<\/button>/,
		)?.[0];
		expect(action).toContain('type="button"');
		expect(action).toContain("addReference");
		expect(action).not.toContain("disabled");
		expect(markup.match(/<button(?=[^>]*type="submit")[^>]*>/)).toBeNull();
		expect(markup).toContain("Keep this subject");
	});

	it("renders localized product and field copy instead of catalog English", () => {
		const markup = renderToStaticMarkup(
			<GenerationForm onCreated={vi.fn()} initialProductKey="image-nano-banana-2-lite" />,
		);

		for (const copy of [
			"Localized Nano Banana 2 Lite",
			"Localized fast 1K edits",
			"Localized image prompt",
			"Localized source image",
		]) {
			expect(markup).toContain(copy);
		}
		expect(mocks.modelOptions.mock.calls.at(-1)?.[0].products).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ label: "Localized GPT Image 2" }),
				expect.objectContaining({ label: "Localized Seedream 5 Pro" }),
			]),
		);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");
		expect(visibleText).not.toContain("Catalog");
		expect(visibleText).not.toMatch(
			/image-nano-banana-2-lite|image-gpt-image-2|image-seedream-5-pro|provider|gpt-image-2-image-to-image|kie/i,
		);
	});

	it.each([false, true])(
		"enables generation with a valid restored source in reference mode %s",
		(requireReference) => {
			const markup = renderToStaticMarkup(
				<GenerationForm
					onCreated={vi.fn()}
					requireReference={requireReference}
					initialSourceReady
					initialDraft={{
						productKey: "image-nano-banana-2-lite",
						input: {
							kind: "image-to-image",
							prompt: "Replace the background with a quiet studio",
							sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
							skuKey: "nano-banana-2-lite-1k",
							aspectRatio: "auto",
						},
					}}
				/>,
			);

			expect(markup).toContain('data-composer-kind="image-to-image"');
			expect(markup).toMatch(
				/<button(?=[^>]*type="submit")[^>]*><span>Start edit<\/span><span[^>]*>5 credits<\/span><\/button>/,
			);
			expect(markup).toContain("promptSuggestions.object");
			expect(markup).not.toContain("ideas.portrait.label");
			expect(markup).not.toContain("quoteReady");
		},
	);

	it("keeps the selected parent attached to both quote and confirmation requests", () => {
		renderToStaticMarkup(
			<GenerationForm
				onCreated={vi.fn()}
				parentJobId="job-parent"
				initialSourceReady
				initialDraft={{
					productKey: "image-nano-banana-2-lite",
					input: {
						kind: "image-to-image",
						prompt: "Continue from this version",
						sourceAssetId: "asset-output",
						skuKey: "nano-banana-2-lite-1k",
						aspectRatio: "auto",
					},
				}}
			/>,
		);

		expect(mocks.useGeneration).toHaveBeenCalledWith({
			parentJobId: "job-parent",
			ownerId: "form-owner",
		});
	});

	it("does not offer adjustable count or resolution for a fixed-output model", () => {
		const markup = renderToStaticMarkup(
			<GenerationForm onCreated={vi.fn()} initialProductKey="image-nano-banana-2-lite" />,
		);
		expect(markup).not.toContain('data-output-count="1"');
		expect(markup).toContain('data-test="editor-output-settings-trigger"');
		expect(markup).toContain('data-fixed-setting="resolution"');
		expect(markup).not.toMatch(/<select[^>]*-resolution/);
		expect(markup).not.toMatch(/<select[^>]*-quality/);
		expect(markup).not.toMatch(/<select[^>]*-background/);
		expect(markup).toContain('type="radio"');
	});

	it("shows quality and format only for the selected model and preserves linked SKU choices", () => {
		const markup = renderToStaticMarkup(
			<GenerationForm
				onCreated={vi.fn()}
				initialDraft={{
					productKey: "image-seedream-5-pro",
					input: {
						kind: "text-to-image",
						prompt: "A mountain lake at sunrise",
						skuKey: "seedream-5-pro-basic-1k",
						aspectRatio: "1:1",
					},
				}}
			/>,
		);
		expect(markup).toContain("Localized quality");
		expect(markup).toContain("Localized output format");
		expect(markup).toMatch(
			/<button[^>]*aria-label="Localized High"[^>]*data-sku-key="seedream-5-pro-high-2k"/,
		);
		expect(markup).not.toMatch(/<select[^>]*-background/);
		expect(markup).toContain('class="composer-submit-cost">8 credits');
	});

	it("keeps prompt ideas behind a compact button without repeating the placeholder", () => {
		navigation.pathname = "/";
		const markup = renderToStaticMarkup(<GenerationForm onCreated={vi.fn()} />);
		expect(markup).toContain('class="studio-composer-heading"');
		expect(markup).toContain('aria-label="mediaType"');
		expect(markup).toContain('aria-pressed="true"');
		expect(markup).toContain('href="/create?mode=video"');
		expect(markup).not.toContain("comingSoon");
		expect(markup).not.toContain("generation.textMode");
		expect(markup).toContain("Localized image prompt");
		expect(markup).not.toContain('id="generation-prompt-hint"');
		expect(markup).toContain('placeholder="createHint"');
		expect(markup).toContain('data-composer-kind="text-to-image"');
		expect(markup).toContain("promptIdeas");
		for (const key of ["portrait", "product", "landscape", "illustration"])
			expect(markup).toContain(`ideas.${key}.label`);
		expect(markup).not.toContain("promptSuggestions.object");
		expect(markup).toContain('class="composer-ideas-trigger"');
		expect(markup).not.toMatch(/<details[^>]*class="image-edit-prompt-ideas/);
		expect(markup).not.toMatch(/<details[^>]*open=/);
	});

	it.each(["/", "/create"])("offers video navigation in the composer at %s", (pathname) => {
		navigation.pathname = pathname;
		const markup = renderToStaticMarkup(<GenerationForm onCreated={vi.fn()} />);
		const videoLink = markup.match(/<a[^>]*href="\/create\?mode=video"[^>]*>[\s\S]*?<\/a>/)?.[0];
		expect(videoLink).toBeDefined();
		expect(videoLink).toContain('class="composer-category"');
		expect(videoLink).toContain("video");
		expect(videoLink).not.toContain("disabled");
		expect(videoLink).not.toContain("comingSoon");
		expect(videoLink).not.toContain("aria-pressed");
	});

	it.each([false, true])(
		"enables configured models when draft recovery completes (reference: %s)",
		(requireReference) => {
			navigation.pathname = "/models/gpt-image-2";
			const pending = renderToStaticMarkup(
				<GenerationForm ready={false} requireReference={requireReference} onCreated={vi.fn()} />,
			);
			expect(pending).toMatch(
				/<form[^>]*data-editor-ready="false"[^>]*aria-busy="true"[^>]*inert=""/,
			);
			expect(mocks.modelOptions.mock.lastCall?.[0].products).toEqual([]);
			const ready = renderToStaticMarkup(
				<GenerationForm ready requireReference={requireReference} onCreated={vi.fn()} />,
			);
			expect(ready).toMatch(/<form[^>]*data-editor-ready="true"[^>]*aria-busy="false"/);
			expect(ready).not.toMatch(/<form[^>]*inert=/);
			expect(mocks.modelOptions.mock.lastCall?.[0].products).toContainEqual(
				expect.objectContaining({ key: "image-gpt-image-2" }),
			);
		},
	);

	describe("Starter on a registered credit shortfall", () => {
		const draft = {
			productKey: "image-gpt-image-2",
			input: {
				kind: "text-to-image",
				prompt: "A blue porcelain bowl",
				skuKey: "gpt-image-2-1k",
				aspectRatio: "1:1",
			},
		} as const;
		const renderDraft = (props: Partial<React.ComponentProps<typeof GenerationForm>> = {}) =>
			renderToStaticMarkup(
				<GenerationForm
					onCreated={vi.fn()}
					allowedProductKeys={resolveEditorAllowedProductKeys(undefined, undefined)}
					allowedImageSkuKeys={resolveEditorAllowedImageSkuKeys(undefined, undefined)}
					initialDraft={draft}
					{...props}
				/>,
			);
		const shortfall = () => {
			const state = generationState({
				available: 0,
				availableSkuKeys: [],
				subscriptionFreeSkuKeys: [],
			});
			state.creditAccount.data.spendableCredits = "3";
			mocks.useGeneration.mockReturnValue(state);
			return state;
		};

		it.each([false, true])(
			"opens one inline review after saving the draft without leaving the editor (server error: %s)",
			(error) => {
				const state = shortfall();
				if (error) state.createGeneration.error = new Error("INSUFFICIENT_CREDITS");
				const markup = renderDraft();
				expect(markup).toContain("5 credits needed");
				expect(markup).toContain("3 credits available");
				expect(markup).toContain("Starter monthly at 5 credits per edit");
				expect(markup).toContain('data-test="available-image-pass"');
				expect(mocks.openStarter).toHaveBeenCalledTimes(1);
				expect(mocks.push).not.toHaveBeenCalled();
				const select = mocks.openStarter.mock.lastCall![0].onSelect;
				const snapshots = new Map<string, string>();
				const setItem = vi.fn((key: string, value: string) => snapshots.set(key, value));
				vi.stubGlobal("window", {
					sessionStorage: {
						setItem,
						getItem: (key: string) => snapshots.get(key) ?? null,
						removeItem: (key: string) => snapshots.delete(key),
					},
				});
				try {
					expect(select()).toBe(true);
					expect(setItem).toHaveBeenCalledWith(
						"ezpic.editor-upgrade.v1",
						expect.stringContaining(draft.input.prompt),
					);
					expect(mocks.push).not.toHaveBeenCalled();
					expect(mocks.upgrade).toHaveBeenCalledExactlyOnceWith({
						planId: "starter",
						interval: "month",
						creditsPerEdit: 5,
						onDismiss: expect.any(Function),
					});
					expect(setItem.mock.invocationCallOrder[0]).toBeLessThan(
						mocks.upgrade.mock.invocationCallOrder[0]!,
					);
					expect(state.createGeneration.mutateAsync).not.toHaveBeenCalled();
					expect(JSON.parse(snapshots.get("ezpic.editor-upgrade.v1")!).ownerId).toBe("form-owner");
					mocks.upgrade.mock.lastCall![0].onDismiss();
					expect(snapshots.size).toBe(0);
				} finally {
					vi.unstubAllGlobals();
				}
			},
		);

		it.each(["access", "write"])("stays in the editor on storage %s failure", (failure) => {
			shortfall();
			renderDraft();
			vi.stubGlobal("window", {
				get sessionStorage() {
					if (failure === "access") throw new Error("access denied");
					return {
						setItem() {
							throw new Error("storage full");
						},
					};
				},
			});
			try {
				expect(mocks.openStarter.mock.lastCall![0].onSelect()).toBe(false);
				expect(mocks.upgrade).not.toHaveBeenCalled();
				expect(mocks.push).not.toHaveBeenCalled();
			} finally {
				vi.unstubAllGlobals();
			}
		});

		it("does not sell when the owner can already pay, the balance is uncertain, or the action is blocked", () => {
			const funded = shortfall();
			funded.creditAccount.data.spendableCredits = "5";
			renderDraft();
			const owned = shortfall();
			owned.creditAccount.data.imagePass = {
				available: 1,
				availableSkuKeys: ["gpt-image-2-1k"],
				subscriptionFreeSkuKeys: ["gpt-image-2-1k"],
			};
			renderDraft();
			Object.assign(shortfall().creditAccount, { isError: true });
			renderDraft();
			Object.assign(shortfall().creditAccount, { isFetching: true });
			renderDraft();
			shortfall().creditAccount.data.creditDebt = "1";
			renderDraft();
			shortfall().createGeneration.isPending = true;
			renderDraft();
			shortfall().createGeneration.error = new Error("PROVIDER_UNAVAILABLE");
			renderDraft();
			shortfall();
			renderDraft({ initialDraft: undefined });
			renderDraft({ initialDraft: { ...draft, submitted: true } });
			renderDraft({ requireReference: true });
			renderDraft({ workspaceDraftPath: "/photo-to-figurine" });
			expect(mocks.openStarter).not.toHaveBeenCalled();
		});
	});

	it("shows the credit shortfall and a funding action for a subscribed owner", () => {
		const state = generationState();
		state.createGeneration.error = new Error("INSUFFICIENT_CREDITS");
		mocks.useGeneration.mockReturnValue(state);

		const markup = renderToStaticMarkup(
			<GenerationForm
				onCreated={vi.fn()}
				allowedProductKeys={resolveEditorAllowedProductKeys({ planId: "creator" }, "creator")}
				initialSourceReady
				initialDraft={{
					productKey: "image-gpt-image-2",
					input: {
						kind: "image-to-image",
						prompt: "Keep every editor field",
						sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
						skuKey: "gpt-image-2-4k",
						aspectRatio: "16:9",
					},
				}}
			/>,
		);

		expect(markup).toContain("17 credits needed");
		expect(markup).toContain("0 credits available");
		expect(markup).toContain("Upgrade");
		expect(markup).not.toContain('href="/settings/billing"');
		expect(markup).toMatch(/<button[^>]*>Upgrade<\/button>/);
		expect(markup).not.toContain("View plans");
		expect(markup).not.toContain('data-test="editor-model-access-notice"');
	});

	it.each(["not loaded", "refresh failed"])(
		"does not show zero available when the balance is %s",
		(balanceState) => {
			const state = generationState();
			state.createGeneration.error = new Error("INSUFFICIENT_CREDITS");
			if (balanceState === "not loaded") Object.assign(state.creditAccount, { data: undefined });
			else Object.assign(state.creditAccount, { isError: true });
			mocks.useGeneration.mockReturnValue(state);

			const markup = renderToStaticMarkup(<GenerationForm onCreated={vi.fn()} />);

			expect(markup).toContain("Not enough credits");
			expect(markup).toContain("credits needed");
			expect(markup).toContain("Upgrade");
			expect(markup).not.toContain("credits available");
		},
	);

	it.each(["CONTENT_REVIEW_REQUIRED", "TEXT_LANGUAGE_UNSUPPORTED", "SAFETY_CHECK_UNAVAILABLE"])(
		"makes the safety heading a focus target after %s without resubmitting",
		(code) => {
			const state = generationState();
			state.createGeneration.error = new Error(code);
			mocks.useGeneration.mockReturnValue(state);
			const html = renderToStaticMarkup(
				<GenerationForm onCreated={vi.fn()} onSubmissionNotice={vi.fn()} />,
			);
			expect(html).toMatch(/<h3[^>]*tabindex="-1"/i);
			expect(html).toContain("billing.beforeGeneration");
			expect(html).not.toContain(code);
			expect(state.createGeneration.mutateAsync).not.toHaveBeenCalled();
		},
	);
	it("keeps a legacy concurrency error readable without presenting an account task quota", () => {
		const state = generationState();
		state.createGeneration.error = new Error("CONCURRENT_JOB_LIMIT_REACHED");
		mocks.useGeneration.mockReturnValue(state);

		const markup = renderToStaticMarkup(<GenerationForm onCreated={vi.fn()} />);

		expect(markup).not.toContain("3 running edits");
		expect(markup).not.toContain('href="/history"');
	});
	it.each([
		["MODEL_DISABLED", "errors.modelUnavailable"],
		["PROVIDER_UNAVAILABLE", "errors.serviceUnavailable"],
		["PRICE_CHANGED", "errors.priceChanged"],
	])("keeps the selected model and shows safe feedback for %s", (code, key) => {
		const state = generationState();
		state.createGeneration.error = new Error(code);
		mocks.useGeneration.mockReturnValue(state);
		const markup = renderToStaticMarkup(<GenerationForm onCreated={vi.fn()} />);
		expect(markup).toContain(key);
		expect(markup).not.toContain(code);
	});
	it("shows service capacity without blaming an account with zero active jobs", () => {
		const state = generationState();
		state.createGeneration.error = new Error("PROVIDER_CONCURRENT_JOB_LIMIT_REACHED");
		mocks.useGeneration.mockReturnValue(state);

		const markup = renderToStaticMarkup(<GenerationForm onCreated={vi.fn()} />);

		expect(markup).toContain("The image service is temporarily at capacity");
		expect(markup).not.toContain("Concurrent edit limit reached");
		expect(markup).not.toContain("0 running edits");
		expect(markup).not.toContain('href="/history"');
	});

	it("preserves a premium draft and shows upgrade access despite 377 valid credits", () => {
		const state = generationState();
		state.creditAccount.data.spendableCredits = "377";
		mocks.useGeneration.mockReturnValue(state);
		const markup = renderToStaticMarkup(
			<GenerationForm
				onCreated={vi.fn()}
				allowedProductKeys={resolveEditorAllowedProductKeys(undefined, undefined)}
				initialDraft={{
					productKey: "image-gpt-image-2-5-sunburst",
					input: {
						kind: "text-to-image",
						prompt: "Keep this exact instruction",
						skuKey: "gpt-image-2-5-sunburst-1k",
						aspectRatio: "1:1",
					},
				}}
			/>,
		);

		expect(markup).not.toContain("Localized upgrade dialog");
		expect(markup).toContain('data-test="editor-model-access-notice"');
		expect(markup).toContain("View plans");
		expect(markup).toContain("Keep this exact instruction");
		const submit = markup.match(/<button\b[^>]*type="submit"[^>]*>/)?.[0];
		expect(submit).toBeUndefined();
		const selected = markup.match(
			/<button[^>]*data-test="editor-model-image-gpt-image-2-5-sunburst"[^>]*>/,
		)?.[0];
		expect(selected).toContain('aria-pressed="true"');
		expect(mocks.modelOptions.mock.lastCall?.[0].products).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ key: "image-gpt-image-2-5-sunburst", requiresUpgrade: true }),
			]),
		);
	});

	it("restores a legal cell control while keeping the SKU credit price unchanged", () => {
		const markup = renderToStaticMarkup(
			<GenerationForm
				onCreated={vi.fn()}
				initialSourceReady
				initialDraft={{
					productKey: "image-gpt-image-2",
					input: {
						kind: "image-to-image",
						prompt: "Make the background transparent",
						sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
						skuKey: "gpt-image-2-1k",
						aspectRatio: "1:1",
						background: "transparent",
					},
				}}
			/>,
		);

		expect(markup).toContain("Localized background");
		expect(markup).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Localized transparent<\/button>/);
		expect(markup).toContain('class="composer-submit-cost">5 credits');
	});
});
