import React, { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as guestDraft from "../../effects/lib/editor-guest-draft";
import type { ReferencePair } from "../../landing/components/ReferencePair";

const state = vi.hoisted(() => ({
	ownerId: "owner-a",
	locale: "en",
	examplePrompt: "A paper landscape",
	mode: "image" as "image" | "video",
	loaded: true,
	passAvailable: 3 as number | undefined,
	passReserved: 0,
	passSkuKeys: ["nano-banana-2-lite-1k", "gpt-image-2-5-sunburst-1k", "nano-banana-pro-4k"] as
		| string[]
		| undefined,
	subscriptionFreeSkuKeys: undefined as string[] | undefined,
	creditFailed: false,
	hasPaidImageAccess: undefined as boolean | undefined,
	spendableCredits: "100",
	adminTestSkuKeys: [] as string[],
	generationPending: false,
	cursor: 0,
	slots: [] as {
		current?: unknown;
		value?: unknown;
		deps?: unknown[];
		cleanup?: (() => void) | void;
	}[],
	values: {
		productKey: "image-nano-banana-2-lite",
		skuKey: "nano-banana-2-lite-1k",
		prompt: "A paper landscape",
		aspectRatio: "auto",
		sourceAssetId: "",
	} as {
		productKey: string;
		skuKey: string;
		prompt: string;
		aspectRatio: string;
		sourceAssetId: string;
		referenceAssetId?: string;
		outputFormat?: "png" | "svg" | "gif";
		frameCount?: number;
		frameDurationMs?: number;
	},
	mutateAsync: vi.fn(),
	trackAction: vi.fn(),
	pageVisible: true,
	prepareGeneration: vi.fn(),
	beginNewAction: vi.fn(),
	visibility: vi.fn(),
	toolBinding: vi.fn(),
	toolComposer: null as null | {
		beforeReference: React.ReactNode;
		afterReference: React.ReactNode;
		summary: React.ReactNode;
	},
	toolPrompt: null as null | {
		requireReference?: boolean;
		suspendReference?: boolean;
		allowReference?: boolean;
		lockAspectRatio?: boolean;
		presetOnly?: boolean;
		initialPrompt?: string;
		initialAspectRatio?: "1:1";
		returnPath?:
			| "/gta-6-wallpaper"
			| "/gta-loading-screen-generator"
			| "/photo-to-figurine"
			| "/reference-image-editor";
		generationAccess?: "paid";
	},
	requestedOutputFormat: undefined as "svg" | "gif" | undefined,
	effectEditor: null as import("../../effects/lib/editor-context").EffectEditorContextValue | null,
	push: vi.fn(),
}));
vi.mock("@media/lib/tool-composer-context", () => ({ useToolComposer: () => state.toolComposer }));
vi.mock("@payments/components/upgrade-context", () => ({ useUpgrade: () => null }));
vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useRef: (value: unknown) => (state.slots[state.cursor++] ??= { current: value }),
	useState: (value: unknown) => {
		const slot = (state.slots[state.cursor++] ??= { value });
		return [
			slot.value,
			(next: unknown) => {
				slot.value = typeof next === "function" ? next(slot.value) : next;
			},
		];
	},
	useEffect: (effect: () => (() => void) | void, deps: unknown[]) => {
		const index = state.cursor++,
			previous = state.slots[index];
		if (previous?.deps && deps.every((value, index) => value === previous.deps![index])) return;
		previous?.cleanup?.();
		state.slots[index] = { deps, cleanup: effect() };
	},
	useMemo: (fn: () => unknown) => fn(),
	useCallback: (fn: unknown) => fn,
	useEffectEvent: (fn: unknown) => fn,
	useImperativeHandle: <T,>(ref: { current: T } | undefined, create: () => T) => {
		if (ref) ref.current = create();
	},
}));
vi.mock("@auth/hooks/use-session", () => ({
	useSession: () => ({ loaded: state.loaded, user: { id: state.ownerId } }),
}));
vi.mock("next-intl", () => ({
	useLocale: () => state.locale,
	useTranslations: () => (key: string) => key,
}));
vi.mock("@shared/hooks/router", () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock("@shared/lib/purchase-attribution", () => ({ captureCheckoutTrigger: vi.fn() }));
vi.mock("@shared/hooks/generation-analytics", () => ({
	useGenerationAnalytics: vi.fn(),
	trackGenerationAction: state.trackAction,
}));
vi.mock("../../effects/lib/editor-context", () => ({
	useEffectEditor: () => state.effectEditor,
	useEffectEditorBinding: () => {},
}));
vi.mock("../lib/tool-prompt-context", () => ({
	useToolPrompt: () => state.toolPrompt,
	useToolPromptBinding: state.toolBinding,
}));
vi.mock("../../landing/lib/use-showcase-prompt", () => ({
	useShowcasePrompt: () => state.examplePrompt,
}));
vi.mock("../hooks/use-page-visible", () => ({ usePageVisible: () => state.pageVisible }));
vi.mock("../lib/generation-mode-context", () => ({
	useGenerationMode: () => ({ mode: state.mode }),
}));
vi.mock("../lib/preview-timing", () => ({ observeGenerationJobVisibility: state.visibility }));
vi.mock("../hooks/use-model-navigation", () => ({
	useModelNavigation: () => ({ unavailable: false }),
	useRequestedImageModel: () => null,
	useRequestedImageOutputFormat: () => state.requestedOutputFormat,
	replaceImageModelInUrl: vi.fn(),
}));
vi.mock("../hooks/use-generation", () => ({
	useGeneration: () => ({
		prepareGeneration: state.prepareGeneration,
		creditAccount: {
			data: {
				spendableCredits: state.spendableCredits,
				adminTestSkuKeys: state.adminTestSkuKeys,
				hasPaidImageAccess: state.hasPaidImageAccess,
				imagePass: {
					available: state.passAvailable,
					reserved: state.passReserved,
					availableSkuKeys: state.passSkuKeys,
					subscriptionFreeSkuKeys: state.subscriptionFreeSkuKeys,
				},
			},
			isError: state.creditFailed,
		},
		createGeneration: {
			mutateAsync: state.mutateAsync,
			isPending: state.generationPending,
			error: null,
		},
		beginNewAction: state.beginNewAction,
	}),
}));

import { PaidTemplateDialog } from "@payments/components/PaidTemplateDialog";
import { SelectedImagePassOffer } from "@payments/components/SelectedImagePassOffer";
import { readEditorUpgradeDraft } from "@payments/lib/editor-upgrade";
import {
	savePaidTemplatePurchase,
	readPaidTemplatePurchase,
} from "@payments/lib/paid-template-purchase";

import { resolveEditorAllowedProductKeys } from "../lib/editor-recovery";
import { photoStarters } from "../lib/photo-starters";
import { temporaryReferenceReviewPresentation } from "../lib/temporary-reference-review";
import { loadWorkspaceDraft } from "../lib/workspace-draft";
import type { ImageSourcePanel } from "./editor/ImageSourcePanel";
import { PhotoStarters } from "./editor/PhotoStarters";
import { PromptPanel } from "./editor/PromptPanel";
import { GenerationForm } from "./GenerationForm";
import { ImageFundingSelector, type ImageFundingSource } from "./ImageFundingSelector";
import { ImageModelSelector } from "./ImageModelSelector";
import { ImageOutputSettings } from "./ImageOutputSettings";

const accepted = { job: { id: "accepted-job" }, replayed: false };
function render(
	onCreated = vi.fn(),
	jobId: string | null = null,
	allowedProductKeys?: Parameters<typeof GenerationForm>[0]["allowedProductKeys"],
	options: Partial<Parameters<typeof GenerationForm>[0]> = {},
) {
	state.cursor = 0;
	return GenerationForm({ onCreated, jobId, allowedProductKeys, ...options });
}
function unmount() {
	for (const slot of state.slots) slot.cleanup?.();
}
async function flush() {
	for (let count = 0; count < 20; count++) await Promise.resolve();
}
function find(
	root: ReactElement,
	type: unknown,
): ReactElement<Record<string, (...args: never[]) => void>> {
	if (root.type === type) return root as ReactElement<Record<string, (...args: never[]) => void>>;
	for (const child of React.Children.toArray(
		(root.props as { children?: React.ReactNode }).children,
	)) {
		if (!React.isValidElement(child)) continue;
		try {
			return find(child, type);
		} catch {
			/* Continue siblings. */
		}
	}
	throw new Error("element missing");
}
function submit(element: ReturnType<typeof render>) {
	(element.props.onSubmit as () => void)();
}
function referencePair(element: ReturnType<typeof render>) {
	return (
		find(element, PromptPanel).props.referencePanel as unknown as ReactElement<
			React.ComponentProps<typeof ReferencePair>
		>
	).props;
}
function referenceEditor(options: Partial<Parameters<typeof GenerationForm>[0]> = {}) {
	state.toolPrompt = {
		returnPath: "/reference-image-editor",
		requireReference: true,
		initialPrompt: "",
	};
	return render(vi.fn(), null, undefined, {
		workspaceDraftPath: "/reference-image-editor",
		initialSourceReady: Boolean(state.values.sourceAssetId),
		...options,
	});
}
function referencePanels(options: Partial<Parameters<typeof GenerationForm>[0]> = {}) {
	const pair = referencePair(referenceEditor(options));
	type Panel = ReactElement<React.ComponentProps<typeof ImageSourcePanel>>;
	return {
		main: (pair.primary as Panel).props,
		look: (pair.secondary as Panel).props,
		pair,
	};
}
function generationAction(node: React.ReactNode): ReactElement<Record<string, any>> | undefined {
	if (!React.isValidElement<Record<string, any>>(node)) return;
	if (node.props["data-test"] === "generation-submit") return node;
	return React.Children.toArray(node.props.children).map(generationAction).find(Boolean);
}
function findTestId(root: ReactElement, testId: string): ReactElement<{ onClick: () => void }> {
	if ((root.props as Record<string, unknown>)["data-testid"] === testId)
		return root as ReactElement<{ onClick: () => void }>;
	for (const child of React.Children.toArray(
		(root.props as { children?: React.ReactNode }).children,
	)) {
		if (!React.isValidElement(child)) continue;
		try {
			return findTestId(child, testId);
		} catch {
			/* Continue siblings. */
		}
	}
	throw new Error("element missing");
}
function fundingMarkup(element: ReturnType<typeof render>) {
	return renderToStaticMarkup(find(element, ImageFundingSelector));
}
function paidTemplate() {
	state.effectEditor = {
		effect: { id: "sheru-bhai-ai-photo", generationAccess: "paid" },
		selectedPreset: {
			id: "with-sheru",
			productKey: "image-nano-banana-2",
			inputRequirement: "required",
			parameters: { skuKey: "nano-banana-2-1k", aspectRatio: "4:5" },
		},
		getReturnPath: () => "/blog/sheru-bhai-ai-photo?preset=with-sheru&upgrade=complete",
		getAnalyticsContext: () => undefined,
		guestDraft,
	} as unknown as NonNullable<typeof state.effectEditor>;
	state.passAvailable = 0;
	state.values = {
		productKey: "image-nano-banana-2",
		skuKey: "nano-banana-2-1k",
		aspectRatio: "4:5",
		prompt: "My custom lion selfie",
		sourceAssetId: "owned-photo",
	};
	const entries = new Map<string, string>();
	vi.stubGlobal("window", {
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		sessionStorage: {
			getItem: (key: string) => entries.get(key) ?? null,
			setItem: (key: string, value: string) => entries.set(key, value),
			removeItem: (key: string) => entries.delete(key),
		},
	});
}
function renderPaid() {
	return render(vi.fn(), null, ["image-nano-banana-2-lite"], {
		initialSourceReady: true,
		workspaceDraftPath: "/blog/sheru-bhai-ai-photo?preset=with-sheru",
	});
}
beforeEach(() => {
	state.ownerId = "owner-a";
	state.locale = "en";
	state.examplePrompt = "A paper landscape";
	state.mode = "image";
	state.pageVisible = true;
	state.loaded = true;
	state.passAvailable = 3;
	state.passReserved = 0;
	state.passSkuKeys = ["nano-banana-2-lite-1k", "gpt-image-2-5-sunburst-1k", "nano-banana-pro-4k"];
	state.subscriptionFreeSkuKeys = undefined;
	state.creditFailed = false;
	state.hasPaidImageAccess = undefined;
	state.spendableCredits = "100";
	state.adminTestSkuKeys = [];
	state.generationPending = false;
	state.slots = [];
	state.cursor = 0;
	state.values = {
		productKey: "image-nano-banana-2-lite",
		skuKey: "nano-banana-2-lite-1k",
		prompt: "A paper landscape",
		aspectRatio: "auto",
		sourceAssetId: "",
	};
	state.mutateAsync.mockReset().mockResolvedValue(accepted);
	state.trackAction.mockClear();
	state.prepareGeneration.mockReset().mockResolvedValue(undefined);
	state.beginNewAction.mockClear();
	state.visibility.mockReset();
	state.toolBinding.mockReset();
	state.toolPrompt = null;
	state.toolComposer = null;
	state.requestedOutputFormat = undefined;
	state.effectEditor = null;
	state.push.mockReset();
	vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
	vi.stubGlobal("document", {
		getElementById: vi.fn().mockReturnValue({ id: "current-editor-result" }),
	});
});
vi.mock("react-hook-form", () => ({
	useForm: () => ({
		watch: () => state.values,
		getValues: () => state.values,
		handleSubmit: (fn: (value: unknown) => void) => () => fn(state.values),
		setValue: (key: string, value: string) => {
			Object.assign(state.values, { [key]: value });
		},
		unregister: vi.fn(),
	}),
}));
afterEach(() => {
	unmount();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
describe("signed-in photo starters", () => {
	beforeEach(() => {
		state.examplePrompt = "";
		state.values.prompt = "";
	});
	function editor(options: Partial<React.ComponentProps<typeof GenerationForm>> = {}) {
		const view = render(vi.fn(), null, undefined, options);
		const prompt = find(view, PromptPanel) as unknown as ReactElement<
			React.ComponentProps<typeof PromptPanel>
		>;
		const source = prompt.props.referencePanel as ReactElement<
			React.ComponentProps<typeof ImageSourcePanel>
		>;
		return { view, prompt: prompt.props, source: source.props };
	}
	it.each(["/", "/create", "/image-to-image"])(
		"offers an editable prompt immediately on %s and waits for Generate",
		(workspaceDraftPath) => {
			const onDraftChange = vi.fn();
			const options = { workspaceDraftPath, onDraftChange };
			const { source, view } = editor(options);
			expect(() => find(view, PhotoStarters)).toThrow("element missing");
			onDraftChange.mockClear();
			source.onPendingChange?.("blocked");
			source.onPhotoSelected?.();
			expect(state.values.prompt).toBe(photoStarters[0].prompt);
			expect(state.values.sourceAssetId).toBe("");
			const upload = new AbortController();
			source.onPendingChange?.(upload.signal);
			const choices = find(editor(options).view, PhotoStarters) as unknown as ReactElement<
				React.ComponentProps<typeof PhotoStarters>
			>;
			expect(choices.props.disabled).toBe(false);
			expect(choices.props.value).toBe(photoStarters[0].prompt);
			expect(onDraftChange.mock.lastCall?.[0]).toEqual({ ...state.values, prompt: "" });
			choices.props.onChange(photoStarters[1].prompt);
			source.onChange("photo");
			source.onPendingChange?.(null);
			source.onReadyChange(true);
			expect(editor(options).prompt.value).toBe(photoStarters[1].prompt);
			expect(state.mutateAsync).not.toHaveBeenCalled();
			source.onChange("");
			expect(state.values.prompt).toBe(photoStarters[1].prompt);
		},
	);
	it.each([true, false])("clears only automatic text on removal (uploaded=%s)", (uploaded) => {
		const { source } = editor();
		source.onPendingChange?.("blocked");
		source.onPhotoSelected?.();
		if (uploaded) source.onChange("photo");
		source.onPendingChange?.(null);
		source.onChange("");
		expect(editor().prompt.value).toBe("");
		source.onPhotoSelected?.();
		expect(state.values.prompt).toBe(photoStarters[0].prompt);
	});
	it("unlinks a restored single upload discarded before it has an asset ID", () => {
		const onSourceChanged = vi.fn();
		const onDraftChange = vi.fn();
		state.values.prompt = photoStarters[0].prompt;
		const { source } = editor({
			initialReferenceFile: new File(["photo"], "restored.jpg", { type: "image/jpeg" }),
			initialDraft: {
				productKey: "image-nano-banana-2-lite",
				automaticPhotoPrompt: true,
				input: {
					kind: "text-to-image",
					skuKey: "nano-banana-2-lite-1k",
					prompt: state.values.prompt,
				},
			},
			onSourceChanged,
			onDraftChange,
		});
		expect(onDraftChange.mock.lastCall?.[5]).toBe(true);
		source.onPendingChange?.(new AbortController().signal);
		source.onPendingChange?.(null);
		expect(onSourceChanged).not.toHaveBeenCalled();
		source.onChange("");
		expect(onSourceChanged).toHaveBeenCalledExactlyOnceWith("primary");
		editor({ onDraftChange });
		expect(state.values.prompt).toBe("");
		expect(onDraftChange.mock.lastCall?.[5]).toBeUndefined();
	});
	it.each([true, false])(
		"remembers who supplied identical restored text (automatic=%s)",
		(automatic) => {
			const onDraftChange = vi.fn();
			const { source, prompt } = editor({ onDraftChange });
			source.onPhotoSelected?.();
			source.onChange("photo");
			editor({ onDraftChange });
			expect(onDraftChange.mock.lastCall?.[5]).toBe(true);
			if (!automatic) {
				prompt.onChange("Handwritten");
				prompt.onChange(photoStarters[0].prompt);
				editor({ onDraftChange });
			}
			const saved = onDraftChange.mock.lastCall!;
			expect(saved[5]).toBe(automatic ? true : undefined);
			unmount();
			state.slots = [];
			const restored = editor({
				initialDraft: {
					productKey: saved[0].productKey,
					automaticPhotoPrompt: saved[5],
					input: { ...saved[0], kind: "image-to-image" },
				},
			});
			restored.source.onChange("");
			expect(state.values.prompt).toBe(automatic ? "" : photoStarters[0].prompt);
		},
	);
	it.each(["", "My custom edit", photoStarters[0].prompt])(
		"respects the user's latest edit %j through removal and replacement",
		(text) => {
			const { source, prompt } = editor();
			source.onPhotoSelected?.();
			prompt.onChange("An edit");
			prompt.onChange(text);
			source.onChange("photo");
			source.onChange("");
			editor().source.onPhotoSelected?.();
			expect(state.values.prompt).toBe(text);
		},
	);
	it("preserves a blank restored draft, including a subsequent manual photo selection", () => {
		const { source } = editor({
			initialDraft: {
				productKey: "image-nano-banana-2-lite",
				input: {
					kind: "text-to-image",
					skuKey: "nano-banana-2-lite-1k",
					aspectRatio: "auto",
					prompt: "",
				},
			},
		});
		source.onPhotoSelected?.();
		expect(state.values.prompt).toBe("");
	});
	it("does not overwrite an existing instruction or expose quick edits for other pages and locales", () => {
		state.values.prompt = "Leave my edit alone";
		editor().source.onPhotoSelected?.();
		expect(state.values.prompt).toBe("Leave my edit alone");
		state.values.sourceAssetId = "photo";
		expect(
			editor({ workspaceDraftPath: "/photo-to-figurine" }).source.onPhotoSelected,
		).toBeUndefined();
		state.toolPrompt = { initialPrompt: "Preset" };
		expect(editor().source.onPhotoSelected).toBeUndefined();
		state.toolPrompt = null;
		state.locale = "fr";
		const { view, source } = editor();
		expect(source.onPhotoSelected).toBeUndefined();
		expect(() => find(view, PhotoStarters)).toThrow("element missing");
	});
});
describe("GenerationForm submission callbacks", () => {
	it("uses the main picker for a sample and never overwrites an existing or pending photo", () => {
		const file = new File(["sample"], "sample.webp", { type: "image/webp" });
		const selectFile = vi.fn();
		const { main, pair } = referencePanels();
		main.pickerRef!.current = { open: () => true, selectFile };
		pair.onMainSample(file);
		expect(selectFile).toHaveBeenCalledWith(file);
		main.onPendingChange?.("blocked");
		pair.onMainSample(file);
		main.onPendingChange?.(null);
		state.values.sourceAssetId = "mine";
		pair.onMainSample(file);
		expect(selectFile).toHaveBeenCalledOnce();
	});
	it("forgets each pending login photo even when neither has received an asset ID", () => {
		const onSourceChanged = vi.fn();
		state.values.referenceAssetId = "";
		const { main, look } = referencePanels({ onSourceChanged });
		main.onChange("");
		look.onChange("");
		expect(onSourceChanged.mock.calls).toEqual([["primary"], ["secondary"]]);
	});
	it.each(["primary", "secondary"] as const)(
		"opens only the missing %s picker and never submits one image",
		async (slot) => {
			vi.useFakeTimers();
			if (slot === "primary") state.values.referenceAssetId = "reference";
			else state.values.sourceAssetId = "subject";
			const { main, look, pair } = referencePanels();
			expect(pair.hasSource).toBe(slot === "secondary");
			expect(pair.hasReference).toBe(slot === "primary");
			const openMain = vi.fn(() => true);
			const openLook = vi.fn(() => true);
			main.pickerRef!.current = { open: openMain };
			look.pickerRef!.current = { open: openLook };
			const view = referenceEditor();
			const button = generationAction(view)!;
			expect(button.props.type).toBe("button");
			expect(button.props.disabled).toBe(false);
			button.props.onClick();
			expect(openMain).toHaveBeenCalledTimes(slot === "primary" ? 1 : 0);
			expect(openLook).toHaveBeenCalledTimes(slot === "secondary" ? 1 : 0);
			submit(view);
			await vi.advanceTimersByTimeAsync(1_200);
			expect(state.prepareGeneration).not.toHaveBeenCalled();
			expect(state.mutateAsync).not.toHaveBeenCalled();
		},
	);
	it("waits for both images and binds their separate receipts to one preparation and submission", async () => {
		vi.useFakeTimers();
		const { main, look, pair } = referencePanels();
		const expiresAt = new Date(Date.now() + 60_000).toISOString();
		const subject = { assetId: "subject", token: "main-receipt", expiresAt };
		const style = { assetId: "style", token: "style-receipt", expiresAt };
		const prompt = pair.prompt + "\nUse the second image for its soft light.";
		pair.onPromptChange(prompt);
		main.onChange(subject.assetId, subject);
		look.onChange(style.assetId, style);
		main.onReadyChange(true);
		submit(referenceEditor());
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		expect(state.mutateAsync).not.toHaveBeenCalled();
		look.onReadyChange(true);
		const ready = referenceEditor();
		await vi.advanceTimersByTimeAsync(1_200);
		const expected = expect.objectContaining({
			input: {
				kind: "image-to-image",
				sourceAssetId: subject.assetId,
				referenceAssetId: style.assetId,
				skuKey: "nano-banana-2-lite-1k",
				aspectRatio: "auto",
				prompt,
			},
			temporaryReferenceToken: subject.token,
			referenceTemporaryToken: style.token,
		});
		expect(state.prepareGeneration).toHaveBeenCalledExactlyOnceWith(expected);
		expect(state.mutateAsync).not.toHaveBeenCalled();
		submit(ready);
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledExactlyOnceWith(expected);
	});
	it("forwards a two-file drop to the second uploader and blocks a stale preparation during replacement", async () => {
		vi.useFakeTimers();
		state.values.sourceAssetId = "subject";
		state.values.referenceAssetId = "old-style";
		const { main, look } = referencePanels();
		main.onReadyChange(true);
		look.onReadyChange(true);
		const previous = referenceEditor();
		const second = new File(["photo"], "reference.jpg", { type: "image/jpeg" });
		main.onSecondFile!(second);
		submit(previous);
		const replacement = referencePanels();
		expect(replacement.main.sourceAssetId).toBe("subject");
		expect(replacement.look.sourceAssetId).toBe("");
		expect(replacement.look.initialReferenceFile).toBe(second);
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("ignores outdated or oversized reference text and locks it during submission", () => {
		const original = referencePair(referenceEditor());
		original.onPromptChange("x".repeat(original.maximumLength + 1));
		expect(state.values.prompt).toBe(original.prompt);
		state.values.prompt = "A newer handwritten edit";
		original.onPromptChange("Outdated suggestion");
		expect(state.values.prompt).toBe("A newer handwritten edit");
		state.generationPending = true;
		const pending = referencePair(referenceEditor());
		expect(pending.disabled).toBe(true);
		pending.onPromptChange("Change the queued edit");
		expect(state.values.prompt).toBe("A newer handwritten edit");
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("waits for a new reference before applying a result's settings and leaves Generate to the customer", () => {
		const photoActionRef = {
			current: null as
				| ((
						detail: import("../../landing/lib/prompt-selection").LandingPromptSelectedDetail,
				  ) => boolean)
				| null,
		};
		const tree = render(vi.fn(), "previous-job", undefined, { photoActionRef });
		const source = find(tree, PromptPanel).props.referencePanel as unknown as ReactElement<
			React.ComponentProps<typeof ImageSourcePanel>
		>;
		const picker = source.props.pickerRef as React.RefObject<import("./MediaUploader").PhotoPicker>;
		let selected: (() => void) | undefined;
		picker.current = {
			open(callback) {
				selected = callback;
				return true;
			},
		};
		const previous = state.values.prompt;
		expect(photoActionRef.current?.({ prompt: "An editorial portrait", photo: "replace" })).toBe(
			true,
		);
		expect(state.values.prompt).toBe(previous);
		selected?.();
		expect(state.values.prompt).toBe("An editorial portrait");
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("prepares and submits the current figurine preset with the same owned photo, never the recovered prompt", async () => {
		vi.useFakeTimers();
		state.toolPrompt = {
			presetOnly: true,
			initialPrompt: "Camera figurine",
			initialAspectRatio: "1:1",
			lockAspectRatio: true,
			requireReference: true,
			returnPath: "/photo-to-figurine",
		};
		state.values.prompt = "Unrelated recovered instruction";
		const empty = render(vi.fn(), null, undefined, { initialSourceReady: true });
		submit(empty);
		await flush();
		expect(state.mutateAsync).not.toHaveBeenCalled();
		state.values.sourceAssetId = "owned-personal-photo";
		render();
		await vi.advanceTimersByTimeAsync(900);
		state.toolPrompt.initialPrompt = "Guitar figurine";
		let changed = render();
		expect(find(changed, PromptPanel).props.hidePrompt).toBe(true);
		expect(
			state.toolBinding.mock.calls.at(-1)![0].applyPrompt("Free text", { clearReference: true }),
		).toBe(false);
		await vi.advanceTimersByTimeAsync(1_200);
		const expected = expect.objectContaining({
			fundingSource: "CREDITS",
			input: expect.objectContaining({
				kind: "image-to-image",
				sourceAssetId: "owned-personal-photo",
				prompt: "Guitar figurine",
				aspectRatio: "1:1",
			}),
		});
		expect(state.prepareGeneration).toHaveBeenCalledExactlyOnceWith(expected);
		submit(changed);
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledExactlyOnceWith(expected);
		state.passAvailable = 0;
		state.hasPaidImageAccess = false;
		state.values.productKey = "image-nano-banana-pro";
		state.values.skuKey = "nano-banana-pro-4k";
		changed = render(vi.fn(), null, ["image-nano-banana-2-lite"]);
		submit(changed);
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledTimes(1);
	});
	it("retains the original preset and request when a submission response is uncertain", async () => {
		state.toolPrompt = {
			presetOnly: true,
			initialPrompt: "Camera figurine",
			requireReference: true,
		};
		state.values.sourceAssetId = "personal-photo";
		state.mutateAsync.mockRejectedValueOnce(new Error("Failed to fetch"));
		submit(render(vi.fn(), null, undefined, { initialSourceReady: true }));
		await flush();
		state.toolPrompt.initialPrompt = "A different look";
		submit(render());
		await flush();
		expect(state.mutateAsync.mock.calls.map(([request]) => request.input.prompt)).toEqual([
			"Camera figurine",
			"Camera figurine",
		]);
		expect(state.beginNewAction).toHaveBeenCalledTimes(1);
	});
	it("hides raw preset editing while preserving the complete submission prompt", async () => {
		state.toolComposer = {
			beforeReference: "Upload first",
			afterReference: "Choose scene",
			summary: "Current composition",
		};
		state.values.prompt = "Coastal preset with fixed composition and optional details";
		const tree = render();
		expect(find(tree, PromptPanel).props.hidePrompt).toBe(true);
		expect(find(tree, PromptPanel).props.value).toBe(state.values.prompt);
		submit(tree);
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({ input: expect.objectContaining({ prompt: state.values.prompt }) }),
		);
	});
	it("retains a locked GTA ratio during draft recovery and validates further edits against local settings", async () => {
		vi.useFakeTimers();
		state.toolPrompt = { lockAspectRatio: true, returnPath: "/gta-6-wallpaper" };
		const recovering = () => render(vi.fn(), null, undefined, { ready: false });
		recovering();
		const binding = state.toolBinding.mock.calls.at(-1)![0];
		expect(binding.busy).toBe(true);
		expect(binding.applyPrompt("Restored coastal scene", { aspectRatio: "16:9" })).toBe(true);
		expect(state.values).toMatchObject({ prompt: "Restored coastal scene", aspectRatio: "16:9" });
		const tree = recovering();
		await vi.advanceTimersByTimeAsync(1_200);
		submit(tree);
		await flush();
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		expect(state.mutateAsync).not.toHaveBeenCalled();
		render();
		const restored = state.toolBinding.mock.calls.at(-1)![0];
		expect(restored.busy).toBe(false);
		expect(restored.applyPrompt("Unsupported new scene", { aspectRatio: "3:1" })).toBe(false);
		expect(state.values).toMatchObject({ prompt: "Restored coastal scene", aspectRatio: "16:9" });
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				input: expect.objectContaining({ prompt: "Restored coastal scene", aspectRatio: "16:9" }),
			}),
		);
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("rejects unlocked tool ratios until the draft has been restored", () => {
		render(vi.fn(), null, undefined, { ready: false });
		expect(
			state.toolBinding.mock.calls.at(-1)![0].applyPrompt("Other tool", { aspectRatio: "16:9" }),
		).toBe(false);
		expect(state.values.prompt).toBe("A paper landscape");
		render();
		expect(
			state.toolBinding.mock.calls.at(-1)![0].applyPrompt("Other tool", { aspectRatio: "16:9" }),
		).toBe(true);
		expect(state.values).toMatchObject({ prompt: "Other tool", aspectRatio: "16:9" });
	});
	it("keeps the GTA screen ratio when the model changes and blocks an unsupported ratio", async () => {
		vi.useFakeTimers();
		state.toolPrompt = { lockAspectRatio: true, returnPath: "/gta-6-wallpaper" };
		state.values.aspectRatio = "4:5";
		let tree = render();
		expect(find(tree, ImageOutputSettings).props.lockAspectRatio).toBe(true);
		(find(tree, ImageModelSelector).props.onChange as (key: string) => void)("image-seedream-5-5");
		expect(state.values).toMatchObject({ productKey: "image-seedream-5-5", aspectRatio: "4:5" });
		tree = render();
		expect(renderToStaticMarkup(find(tree, "output"))).toContain("unsupportedRatio");
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		submit(tree);
		await flush();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("requires an uploaded reference for a GTA photo draft and never submits on restoration", async () => {
		vi.useFakeTimers();
		state.toolPrompt = { requireReference: true, returnPath: "/gta-loading-screen-generator" };
		const tree = render();
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		expect(state.mutateAsync).not.toHaveBeenCalled();
		submit(tree);
		await flush();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("suspends the retained photo and receipt for a scene, then reuses them only on a manual photo generation", async () => {
		vi.useFakeTimers();
		const assetId = "10000000-0000-4000-8000-000000000001";
		state.values.sourceAssetId = assetId;
		state.toolPrompt = {
			suspendReference: true,
			allowReference: false,
			returnPath: "/gta-6-wallpaper",
		};
		const options = {
			initialSourceReady: true,
			initialDraft: {
				productKey: "image-nano-banana-2-lite" as const,
				input: {
					kind: "image-to-image" as const,
					prompt: state.values.prompt,
					sourceAssetId: assetId,
					skuKey: "nano-banana-2-lite-1k" as const,
					aspectRatio: "auto" as const,
				},
			},
			initialTemporaryReference: {
				assetId,
				token: "private-receipt",
				expiresAt: "2035-01-01T00:00:00.000Z",
			},
		};
		let tree = render(vi.fn(), null, undefined, options);
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).toHaveBeenCalledWith(
			expect.objectContaining({
				input: expect.objectContaining({ kind: "text-to-image" }),
				temporaryReferenceToken: undefined,
			}),
		);
		expect(state.prepareGeneration.mock.calls[0]![0].input).not.toHaveProperty("sourceAssetId");
		expect(state.values.sourceAssetId).toBe(assetId);
		expect(state.mutateAsync).not.toHaveBeenCalled();
		submit(tree);
		await flush();
		expect(state.mutateAsync.mock.calls[0]![0].input).not.toHaveProperty("sourceAssetId");
		expect(state.mutateAsync.mock.calls[0]![0].temporaryReferenceToken).toBeUndefined();
		state.toolPrompt = { requireReference: true, returnPath: "/gta-6-wallpaper" };
		tree = render(vi.fn(), null, undefined, options);
		expect(state.mutateAsync).toHaveBeenCalledTimes(1);
		submit(tree);
		await flush();
		expect(state.mutateAsync.mock.calls[1]![0]).toMatchObject({
			input: { kind: "image-to-image", sourceAssetId: assetId },
			temporaryReferenceToken: "private-receipt",
		});
	});
	it("prepares a complete draft after a quiet period without creating a job", async () => {
		vi.useFakeTimers();
		render();
		await vi.advanceTimersByTimeAsync(1_199);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(state.prepareGeneration).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				productKey: "image-nano-banana-2-lite",
				input: expect.objectContaining({ prompt: "A paper landscape" }),
				fundingSource: "CREDITS",
			}),
		);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(state.prepareGeneration).toHaveBeenCalledTimes(1);
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("cancels preparation in a hidden tab and resumes once the draft is visible", async () => {
		vi.useFakeTimers();
		render();
		await vi.advanceTimersByTimeAsync(1_000);
		state.pageVisible = false;
		render();
		await vi.advanceTimersByTimeAsync(3_000);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		state.pageVisible = true;
		render();
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).toHaveBeenCalledOnce();
	});
	it("cancels the old timer when the draft changes", async () => {
		vi.useFakeTimers();
		render();
		await vi.advanceTimersByTimeAsync(1_000);
		state.values.prompt = "A different landscape";
		render();
		await vi.advanceTimersByTimeAsync(200);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(state.prepareGeneration).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				input: expect.objectContaining({ prompt: "A different landscape" }),
			}),
		);
	});
	it("cancels a pending 1K quote when a free account selects a paid size or model", async () => {
		vi.useFakeTimers();
		state.hasPaidImageAccess = false;
		state.passAvailable = 0;
		const renderFree = () =>
			render(vi.fn(), null, ["image-gpt-image-2"], { allowedImageSkuKeys: ["gpt-image-2-1k"] });
		state.values.productKey = "image-gpt-image-2";
		state.values.skuKey = "gpt-image-2-1k";
		renderFree();
		await vi.advanceTimersByTimeAsync(1_199);
		state.values.skuKey = "gpt-image-2-2k";
		renderFree();
		await vi.advanceTimersByTimeAsync(1_200);
		state.values.productKey = "image-nano-banana-pro";
		state.values.skuKey = "nano-banana-pro-4k";
		renderFree();
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		state.values.productKey = "image-gpt-image-2";
		state.values.skuKey = "gpt-image-2-1k";
		renderFree();
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ productKey: "image-gpt-image-2", expectedCredits: "5" }),
		);
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("prepares a changed draft after an accepted job, without re-preparing that job's draft", async () => {
		vi.useFakeTimers();
		submit(render());
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledTimes(1);
		render(vi.fn(), accepted.job.id);
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		state.values.prompt = "My next landscape";
		render(vi.fn(), accepted.job.id);
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				input: expect.objectContaining({ prompt: "My next landscape" }),
			}),
		);
	});
	it("keeps an accepted draft idle on return, still submits explicitly, and prepares edits", async () => {
		vi.useFakeTimers();
		const onDraftChange = vi.fn();
		const options = {
			onDraftChange,
			initialDraft: {
				submitted: true,
				productKey: "image-nano-banana-2-lite",
				input: {
					kind: "text-to-image",
					prompt: state.values.prompt,
					skuKey: "nano-banana-2-lite-1k",
				},
			},
		} as const;
		const form = render(vi.fn(), null, undefined, options);
		await vi.advanceTimersByTimeAsync(3_000);
		expect(onDraftChange).toHaveBeenLastCalledWith(state.values, undefined, "CREDITS", true);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
		expect(state.mutateAsync).not.toHaveBeenCalled();
		submit(form);
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledOnce();
		state.values.prompt = "The next edit";
		render(vi.fn(), accepted.job.id, undefined, options);
		expect(onDraftChange).toHaveBeenLastCalledWith(state.values, undefined, "CREDITS", undefined);
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).toHaveBeenCalledOnce();
	});
	it.each(["hidden", "upload"])("does not prepare a %s draft", async (boundary) => {
		vi.useFakeTimers();
		if (boundary === "hidden") state.mode = "video";
		else state.values.sourceAssetId = "not-ready-photo";
		render();
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).not.toHaveBeenCalled();
	});
	it("keeps the prompt and owned reference when choosing a model from the menu", () => {
		state.values.sourceAssetId = "owned-photo";
		const before = state.values.prompt;
		(find(render(), ImageModelSelector).props.onChange as (key: string) => void)(
			"image-gpt-image-2-6-flare",
		);
		expect(state.values).toMatchObject({
			productKey: "image-gpt-image-2-6-flare",
			skuKey: "gpt-image-2-6-flare-1k",
			sourceAssetId: "owned-photo",
			prompt: before,
		});
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("saves the current draft before a contextual Image Pass purchase", () => {
		const entries = new Map<string, string>();
		vi.stubGlobal("window", {
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			sessionStorage: {
				getItem: (key: string) => entries.get(key) ?? null,
				setItem: (key: string, value: string) => entries.set(key, value),
				removeItem: (key: string) => entries.delete(key),
			},
		});
		state.passAvailable = 0;
		state.values = {
			productKey: "image-nano-banana-pro",
			skuKey: "nano-banana-pro-4k",
			prompt: "Keep this custom instruction",
			sourceAssetId: "owned-photo",
			aspectRatio: "1:1",
		};
		const element = render(vi.fn(), null, ["image-nano-banana-2-lite"], {
			initialSourceReady: true,
		});
		find(element, SelectedImagePassOffer).props.onContinue();
		expect(state.push).toHaveBeenCalledWith("/image-pass");
		expect(loadWorkspaceDraft(window.sessionStorage, "owner-a")?.values).toEqual(state.values);
		expect(loadWorkspaceDraft(window.sessionStorage, "owner-a")?.fundingSource).toBe("IMAGE_PASS");
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("keeps an in-flight reference in the editor instead of navigating to purchase before it can be saved", () => {
		state.passAvailable = 0;
		state.values = {
			productKey: "image-nano-banana-pro",
			skuKey: "nano-banana-pro-4k",
			prompt: "Keep this image",
			sourceAssetId: "",
			aspectRatio: "1:1",
		};
		const allowed = ["image-nano-banana-2-lite"] as const;
		const source = find(render(vi.fn(), null, [...allowed]), PromptPanel).props
			.referencePanel as unknown as ReactElement<React.ComponentProps<typeof ImageSourcePanel>>;
		source.props.onPendingChange?.(new AbortController().signal);
		const offer = find(render(vi.fn(), null, [...allowed]), SelectedImagePassOffer);
		expect(offer.props.disabled).toBe(true);
		offer.props.onContinue();
		expect(state.push).not.toHaveBeenCalled();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("allows Sheru prompt editing and submits the customer's changed prompt", async () => {
		paidTemplate();
		const panel = find(renderPaid(), PromptPanel) as unknown as ReactElement<
			React.ComponentProps<typeof PromptPanel>
		>;
		const markup = renderToStaticMarkup(
			React.cloneElement(panel, {
				referencePanel: <span>Photo upload</span>,
			}),
		);
		expect(markup).toContain("Photo upload");
		expect(markup).toContain("textarea");
		expect(markup).toContain("My custom lion selfie");
		panel.props.onChange("My edited lion portrait");
		state.passAvailable = 1;
		state.passSkuKeys = ["nano-banana-2-1k"];
		state.subscriptionFreeSkuKeys = ["nano-banana-2-1k"];
		renderPaid();
		submit(renderPaid());
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({
				generationAccess: "paid",
				input: expect.objectContaining({ prompt: "My edited lion portrait" }),
			}),
		);
	});
	it("keeps paid template access in quiet-period preparation", async () => {
		vi.useFakeTimers();
		paidTemplate();
		state.hasPaidImageAccess = true;
		renderPaid();
		await vi.advanceTimersByTimeAsync(1_200);
		expect(state.prepareGeneration).toHaveBeenCalledWith(
			expect.objectContaining({ generationAccess: "paid" }),
		);
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it.each(["png", "svg", "gif"] as const)(
		"defaults an owned subscription-free pass for GPT 2.6 %s without credits or a subscription",
		async (outputFormat) => {
			state.values = {
				...state.values,
				productKey: "image-gpt-image-2-6-sunburst",
				skuKey: "gpt-image-2-6-sunburst-1k",
				aspectRatio: "1:1",
				outputFormat,
				...(outputFormat === "gif" ? { frameCount: 9, frameDurationMs: 200 } : {}),
			};
			state.requestedOutputFormat = outputFormat === "png" ? undefined : outputFormat;
			state.passSkuKeys = [state.values.skuKey];
			state.subscriptionFreeSkuKeys = [state.values.skuKey];
			state.spendableCredits = "0";
			const allowed = resolveEditorAllowedProductKeys(undefined, undefined);
			render(vi.fn(), null, allowed);
			const tree = render(vi.fn(), null, allowed);
			expect(find(tree, ImageFundingSelector).props.value).toBe("IMAGE_PASS");
			expect(find(tree, ImageOutputSettings).props.fundingCostLabel).toBe("onePass");
			submit(tree);
			await flush();
			expect(state.mutateAsync).toHaveBeenCalledWith(
				expect.objectContaining({
					fundingSource: "IMAGE_PASS",
					input: expect.objectContaining({ outputFormat }),
				}),
			);
		},
	);
	it("lets an explicitly selected pass reach server validation after a balance refresh failure", async () => {
		state.values = {
			...state.values,
			productKey: "image-gpt-image-2-6-sunburst",
			skuKey: "gpt-image-2-6-sunburst-1k",
			aspectRatio: "1:1",
			outputFormat: "gif",
			frameCount: 9,
			frameDurationMs: 200,
		};
		state.creditFailed = true;
		state.passAvailable = undefined;
		state.passSkuKeys = undefined;
		const allowed = resolveEditorAllowedProductKeys(undefined, undefined);
		(
			find(render(vi.fn(), null, allowed), ImageFundingSelector).props.onChange as (
				source: ImageFundingSource,
			) => void
		)("IMAGE_PASS");
		submit(render(vi.fn(), null, allowed));
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({ fundingSource: "IMAGE_PASS" }),
		);
	});
	it("uses an account-scoped administrator test grant with the normal credit funding", async () => {
		state.values = {
			...state.values,
			productKey: "image-gpt-image-2-6-sunburst",
			skuKey: "gpt-image-2-6-sunburst-1k",
			aspectRatio: "1:1",
			outputFormat: "gif",
			frameCount: 9,
			frameDurationMs: 200,
		};
		state.adminTestSkuKeys = [state.values.skuKey];
		submit(render(vi.fn(), null, resolveEditorAllowedProductKeys(undefined, undefined)));
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({ fundingSource: "CREDITS", expectedCredits: "57" }),
		);
	});
	it("opens the paid template pack offer after Generate without using free credits", () => {
		paidTemplate();
		submit(renderPaid());
		expect(find(renderPaid(), PaidTemplateDialog).props.open).toBe(true);
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it.each([false, true])(
		"GTA basic model uses purchased access instead of gifted credit balance (%s)",
		async (hasPaidImageAccess) => {
			state.toolPrompt = { generationAccess: "paid", returnPath: "/gta-6-wallpaper" };
			state.hasPaidImageAccess = hasPaidImageAccess;
			state.passAvailable = 0;
			submit(render(vi.fn(), null, ["image-nano-banana-2-lite"]));
			await flush();
			if (hasPaidImageAccess)
				expect(state.mutateAsync).toHaveBeenCalledWith(
					expect.objectContaining({ fundingSource: "CREDITS" }),
				);
			else {
				expect(state.mutateAsync).not.toHaveBeenCalled();
				expect(
					find(render(vi.fn(), null, ["image-nano-banana-2-lite"]), PaidTemplateDialog).props.open,
				).toBe(true);
			}
		},
	);
	it("lets the main action open the photo picker when Sheru has no reference", () => {
		paidTemplate();
		state.values.sourceAssetId = "";
		const tree = renderPaid();
		const button = generationAction(tree)!;
		expect(button.props.disabled).toBe(false);
		expect(button.props.type).toBe("button");
		const click = vi.fn();
		button.props.onClick({ currentTarget: { form: { querySelector: () => ({ click }) } } });
		expect(click).toHaveBeenCalledOnce();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("uses a qualifying existing pass for the paid template without another purchase", async () => {
		paidTemplate();
		state.passAvailable = 3;
		state.passSkuKeys = ["nano-banana-2-1k"];
		state.subscriptionFreeSkuKeys = ["nano-banana-2-1k"];
		renderPaid();
		const tree = renderPaid();
		expect(find(tree, ImageFundingSelector).props.value).toBe("IMAGE_PASS");
		submit(tree);
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({
				fundingSource: "IMAGE_PASS",
				productKey: "image-nano-banana-2",
				input: expect.objectContaining({
					sourceAssetId: "owned-photo",
					skuKey: "nano-banana-2-1k",
				}),
			}),
		);
	});
	it("allows an eligible subscriber to generate using credits", async () => {
		paidTemplate();
		submit(render(vi.fn(), null, ["image-nano-banana-2"], { initialSourceReady: true }));
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({ fundingSource: "CREDITS", productKey: "image-nano-banana-2" }),
		);
	});
	it("checks a subscriber's current credits on submission instead of blocking on a cached balance", async () => {
		paidTemplate();
		state.spendableCredits = "8";
		submit(render(vi.fn(), null, ["image-nano-banana-2"], { initialSourceReady: true }));
		await flush();
		expect(
			find(
				render(vi.fn(), null, ["image-nano-banana-2"], { initialSourceReady: true }),
				PaidTemplateDialog,
			).props.open,
		).toBe(false);
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({ fundingSource: "CREDITS", expectedCredits: "9" }),
		);
	});
	it("keeps other plans available and preserves the photo without charging or generating", () => {
		paidTemplate();
		(find(renderPaid(), PaidTemplateDialog).props.onPlans as () => void)();
		expect(state.push).toHaveBeenCalledWith(
			"/pricing?returnTo=%2Fblog%2Fsheru-bhai-ai-photo%3Fpreset%3Dwith-sheru%26upgrade%3Dcomplete",
		);
		expect(
			readEditorUpgradeDraft(window.sessionStorage, Date.now(), { ownerId: state.ownerId }),
		).toMatchObject({
			draft: {
				productKey: "image-nano-banana-2",
				input: { sourceAssetId: "owned-photo", prompt: "My custom lion selfie" },
			},
			sourceReady: true,
		});
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("opens the pack offer for a subscriber who selected an exhausted pass", () => {
		paidTemplate();
		const options = { initialSourceReady: true, initialFundingSource: "IMAGE_PASS" as const };
		submit(render(vi.fn(), null, ["image-nano-banana-2"], options));
		expect(
			find(render(vi.fn(), null, ["image-nano-banana-2"], options), PaidTemplateDialog).props.open,
		).toBe(true);
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("allows every valid model and tier but still requires paid access", () => {
		paidTemplate();
		const tree = renderPaid();
		const selector = find(tree, ImageModelSelector);
		expect(selector.props.disabled).toBe(false);
		(selector.props.onChange as (key: string, sku: string) => void)(
			"image-nano-banana-2-lite",
			"nano-banana-2-lite-1k",
		);
		expect(state.values.productKey).toBe("image-nano-banana-2-lite");
		state.values.productKey = "image-nano-banana-2";
		(find(tree, ImageOutputSettings).props.onSkuChange as (sku: string) => void)(
			"nano-banana-2-2k",
		);
		expect(state.values.skuKey).toBe("nano-banana-2-2k");
		(selector.props.onChange as (key: string, sku: string) => void)(
			"image-gpt-image-2-6-sunburst",
			"gpt-image-2-6-sunburst-1k",
		);
		expect(state.values.productKey).toBe("image-gpt-image-2-6-sunburst");
		state.values.productKey = "image-nano-banana-2-lite";
		state.values.skuKey = "nano-banana-2-lite-1k";
		submit(renderPaid());
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("preserves the owned photo, prompt and pack funding before checkout", () => {
		paidTemplate();
		(find(renderPaid(), PaidTemplateDialog).props.onImagePass as () => void)();
		expect(state.push).toHaveBeenCalledWith("/image-pass");
		expect(
			loadWorkspaceDraft(
				window.sessionStorage,
				"owner-a",
				Date.now(),
				"/blog/sheru-bhai-ai-photo?preset=with-sheru",
			),
		).toMatchObject({ fundingSource: "IMAGE_PASS", values: { ...state.values } });
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("continues a guest purchase only after the claimed photo is ready", () => {
		paidTemplate();
		savePaidTemplatePurchase(window.sessionStorage, {
			effectId: "sheru-bhai-ai-photo",
			presetId: "with-sheru",
			purchase: "image-pass",
		});
		render(vi.fn(), null, ["image-nano-banana-2-lite"], { initialSourceReady: false });
		expect(state.push).not.toHaveBeenCalled();
		const source = find(renderPaid(), PromptPanel).props.referencePanel as unknown as ReactElement<
			React.ComponentProps<typeof ImageSourcePanel>
		>;
		source.props.onReadyChange(true);
		renderPaid();
		expect(state.push).toHaveBeenCalledWith("/image-pass");
		expect(
			readPaidTemplatePurchase(window.sessionStorage, {
				effectId: "sheru-bhai-ai-photo",
				presetId: "with-sheru",
			}),
		).toBeNull();
	});
	it("checks existing passes after sign-in before continuing to a new purchase", () => {
		paidTemplate();
		savePaidTemplatePurchase(window.sessionStorage, {
			effectId: "sheru-bhai-ai-photo",
			presetId: "with-sheru",
			purchase: "image-pass",
		});
		state.passAvailable = undefined;
		renderPaid();
		expect(state.push).not.toHaveBeenCalled();
		state.passAvailable = 2;
		state.passSkuKeys = ["nano-banana-2-1k"];
		state.subscriptionFreeSkuKeys = ["nano-banana-2-1k"];
		renderPaid();
		expect(state.push).not.toHaveBeenCalled();
		expect(find(renderPaid(), ImageFundingSelector).props.value).toBe("IMAGE_PASS");
		expect(
			readPaidTemplatePurchase(window.sessionStorage, {
				effectId: "sheru-bhai-ai-photo",
				presetId: "with-sheru",
			}),
		).toBeNull();
	});
	it("uses an existing qualifying pass when a subscriber's credits cannot cover the template", () => {
		paidTemplate();
		state.spendableCredits = "8";
		state.passAvailable = 2;
		state.passSkuKeys = ["nano-banana-2-1k"];
		state.subscriptionFreeSkuKeys = ["nano-banana-2-1k"];
		render(vi.fn(), null, ["image-nano-banana-2"], { initialSourceReady: true });
		expect(
			find(
				render(vi.fn(), null, ["image-nano-banana-2"], { initialSourceReady: true }),
				ImageFundingSelector,
			).props.value,
		).toBe("IMAGE_PASS");
		expect(state.push).not.toHaveBeenCalled();
	});
	it("preserves a supported aspect ratio when selecting a tier in the same model", () => {
		state.values.aspectRatio = "1:1";
		const element = render();
		(find(element, ImageModelSelector).props.onChange as (key: string, sku: string) => void)(
			"image-nano-banana-2-lite",
			"nano-banana-2-lite-1k",
		);
		expect(state.values.aspectRatio).toBe("1:1");
		expect(state.beginNewAction).toHaveBeenCalled();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("accepts a homepage idea without removing the uploaded photo or starting generation", () => {
		vi.stubGlobal("window", new EventTarget());
		state.values.sourceAssetId = "owned-photo";
		render();
		const previous = { ...state.values };
		const selection = new CustomEvent("ezpic:landing-prompt-selected", {
			cancelable: true,
			detail: { prompt: "Restore this old photograph." },
		});
		expect(window.dispatchEvent(selection)).toBe(false);
		expect(state.values).toEqual({ ...previous, prompt: "Restore this old photograph." });
		expect(state.beginNewAction).toHaveBeenCalled();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("applies a Seedream example's model and transparent PNG settings while keeping the owned reference", () => {
		vi.stubGlobal("window", new EventTarget());
		state.values.sourceAssetId = "owned-photo";
		render();
		window.dispatchEvent(
			new CustomEvent("ezpic:landing-prompt-selected", {
				detail: {
					prompt: "Keep the backpack and remove the background.",
					selection: {
						productKey: "image-seedream-5-5",
						skuKey: "seedream-5-5-1k",
						aspectRatio: "1:1",
						outputFormat: "png",
						background: "transparent",
					},
				},
			}),
		);
		expect(state.values).toMatchObject({
			productKey: "image-seedream-5-5",
			skuKey: "seedream-5-5-1k",
			aspectRatio: "1:1",
			outputFormat: "png",
			background: "transparent",
			sourceAssetId: "owned-photo",
			prompt: "Keep the backpack and remove the background.",
		});
		expect(state.beginNewAction).toHaveBeenCalled();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it.each(["flare", "sunburst"] as const)(
		"funds every supported GPT 2.6 %s result with one explicitly selected pass",
		async (model) => {
			for (const selection of [
				{ size: "1k", outputFormat: "png" },
				{ size: "2k", outputFormat: "png" },
				{ size: "4k", outputFormat: "png" },
				{ size: "1k", outputFormat: "svg" },
				{ size: "1k", outputFormat: "gif" },
			] as const) {
				const productKey = `image-gpt-image-2-6-${model}`;
				const skuKey = `gpt-image-2-6-${model}-${selection.size}`;
				state.values = {
					...state.values,
					productKey,
					skuKey,
					aspectRatio: "1:1",
					outputFormat: selection.outputFormat,
					...(selection.outputFormat === "gif" ? { frameCount: 16, frameDurationMs: 120 } : {}),
				};
				state.passSkuKeys = [skuKey];
				state.subscriptionFreeSkuKeys = [skuKey];
				state.requestedOutputFormat =
					selection.outputFormat === "png" ? undefined : selection.outputFormat;
				state.mutateAsync.mockClear();
				const allowed = resolveEditorAllowedProductKeys(undefined, undefined);
				(
					find(render(vi.fn(), null, allowed), ImageFundingSelector).props.onChange as (
						source: ImageFundingSource,
					) => void
				)("IMAGE_PASS");
				const element = render(vi.fn(), null, allowed);
				expect(find(element, ImageFundingSelector).props.value).toBe("IMAGE_PASS");
				expect(find(element, ImageOutputSettings).props.fundingCostLabel).toBe("onePass");
				submit(element);
				await flush();
				expect(state.mutateAsync).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						fundingSource: "IMAGE_PASS",
						productKey,
						input: expect.objectContaining({
							skuKey,
							outputFormat: selection.outputFormat,
							...(selection.outputFormat === "gif" ? { frameCount: 16, frameDurationMs: 120 } : {}),
						}),
					}),
				);
			}
		},
	);
	it("does not infer GPT 2.6 entitlement from historical passes without expanded server coverage", async () => {
		state.values = {
			...state.values,
			productKey: "image-gpt-image-2-6-flare",
			skuKey: "gpt-image-2-6-flare-1k",
			aspectRatio: "1:1",
			outputFormat: "svg",
		};
		state.subscriptionFreeSkuKeys = ["nano-banana-2-1k"];
		const allowed = resolveEditorAllowedProductKeys(undefined, undefined);
		(
			find(render(vi.fn(), null, allowed), ImageFundingSelector).props.onChange as (
				source: ImageFundingSource,
			) => void
		)("IMAGE_PASS");
		submit(render(vi.fn(), null, allowed));
		await flush();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("applies a supported tool ratio without losing the photo and rejects an unsupported ratio atomically", () => {
		state.values.sourceAssetId = "owned-photo";
		render();
		const binding = state.toolBinding.mock.calls.at(-1)![0];
		expect(binding.applyPrompt("A Christmas scene", { aspectRatio: "1:1" })).toBe(true);
		expect(state.values).toMatchObject({
			prompt: "A Christmas scene",
			aspectRatio: "1:1",
			sourceAssetId: "owned-photo",
		});
		expect(binding.applyPrompt("Do not apply", { aspectRatio: "3:1", clearReference: true })).toBe(
			false,
		);
		expect(state.values).toMatchObject({
			prompt: "A Christmas scene",
			aspectRatio: "1:1",
			sourceAssetId: "owned-photo",
		});
		expect(
			binding.applyPrompt("Scene without a photo", { aspectRatio: "1:1", clearReference: true }),
		).toBe(true);
		expect(state.values.sourceAssetId).toBe("");
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("restores the explicit pass funding choice only for the current mounted owner", () => {
		const form = GenerationForm({ onCreated: vi.fn(), initialFundingSource: "IMAGE_PASS" });
		expect(find(form, ImageFundingSelector).props.value).toBe("IMAGE_PASS");
		state.ownerId = "owner-b";
		expect(find(render(), ImageFundingSelector).props.value).toBe("CREDITS");
	});
	it.each([
		"same",
		"automatic",
		"replace",
		"abort",
		"retry",
		"deny",
		"expire",
		"prompt",
		"owner",
		"mode",
		"funding",
	] as const)("resumes only a matching click during upload (%s)", async (change) => {
		const onCreated = vi.fn();
		const onGenerationStart = vi.fn();
		const view = () => render(onCreated, null, undefined, { onGenerationStart });
		const source = () =>
			(
				find(view(), PromptPanel).props.referencePanel as unknown as ReactElement<
					React.ComponentProps<typeof ImageSourcePanel>
				>
			).props;
		const upload = new AbortController();
		const next = new AbortController();
		const receipt = {
			assetId: "83c3d232-19aa-4be3-9eed-c88a73456789",
			token: "current-reference",
			expiresAt: new Date(Date.now() + (change === "expire" ? -1 : 60_000)).toISOString(),
		};
		if (change === "automatic") {
			state.examplePrompt = "";
			state.values.prompt = "";
			source().onPendingChange?.("blocked");
			source().onPhotoSelected?.();
			expect(state.values.prompt).toBe(photoStarters[0].prompt);
		}
		source().onPendingChange?.(upload.signal);
		submit(view());
		submit(view());
		expect(onGenerationStart).toHaveBeenCalledOnce();
		expect(state.mutateAsync).not.toHaveBeenCalled();
		if (change === "owner") state.ownerId = "owner-b";
		if (change === "mode") state.mode = "video";
		if (change === "abort") upload.abort();
		if (change === "prompt") state.values.prompt = "A new edit";
		if (change === "retry") {
			source().onPendingChange?.("blocked");
			source().onPendingChange?.(next.signal);
		}
		if (change === "funding") {
			const funding = find(view(), ImageFundingSelector) as unknown as ReactElement<
				React.ComponentProps<typeof ImageFundingSelector>
			>;
			funding.props.onChange("IMAGE_PASS");
		}
		const panel = source();
		panel.onChange(
			receipt.assetId,
			receipt,
			change === "replace" || change === "retry" ? next.signal : upload.signal,
		);
		panel.onPendingChange?.(null);
		expect(state.mutateAsync).not.toHaveBeenCalled();
		source().onReadyChange(change !== "deny");
		view();
		await flush();
		view();
		if (change !== "same" && change !== "automatic") {
			expect(state.mutateAsync).not.toHaveBeenCalled();
			expect(onCreated).not.toHaveBeenCalled();
			return;
		}
		expect(onGenerationStart).toHaveBeenCalledOnce();
		expect(state.mutateAsync).toHaveBeenCalledOnce();
		expect(state.mutateAsync.mock.calls[0]?.[0]).toMatchObject({
			input: {
				kind: "image-to-image",
				sourceAssetId: receipt.assetId,
				prompt: state.values.prompt,
			},
			temporaryReferenceToken: receipt.token,
			fundingSource: "CREDITS",
		});
		expect(onCreated).toHaveBeenCalledWith(accepted.job.id);
	});
	it.each(["PENDING", "NOT_STARTED", "REJECTED", "UNAVAILABLE"] as const)(
		"uses the upload pre-review %s result to admit or block a new Generate submission",
		async (status) => {
			const reference = {
				assetId: "83c3d232-19aa-4be3-9eed-c88a73456789",
				token: "signed-upload-reference",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			};
			const source = find(render(), PromptPanel).props.referencePanel as unknown as ReactElement<
				React.ComponentProps<typeof ImageSourcePanel>
			>;
			expect(source.props.ownerId).toBe(state.ownerId);
			source.props.onChange(reference.assetId, reference);
			source.props.onReadyChange(true);
			render();
			const presentation = temporaryReferenceReviewPresentation(
				{ status, moderationReason: status === "REJECTED" ? "restrictedContent" : null },
				null,
			);
			source.props.onReadyChange(presentation.canSubmit);
			submit(render());
			await flush();
			if (status === "REJECTED" || status === "UNAVAILABLE") {
				expect(state.mutateAsync).not.toHaveBeenCalled();
			} else {
				expect(state.mutateAsync).toHaveBeenCalledOnce();
				expect(state.mutateAsync).toHaveBeenCalledWith(
					expect.objectContaining({
						temporaryReferenceToken: reference.token,
						input: expect.objectContaining({
							kind: "image-to-image",
							sourceAssetId: reference.assetId,
						}),
					}),
				);
			}
		},
	);
	it("blocks Sunburst 1K with shared credits for a funded owner without a subscription", async () => {
		state.spendableCredits = "377";
		state.values.productKey = "image-gpt-image-2-5-sunburst";
		state.values.skuKey = "gpt-image-2-5-sunburst-1k";
		state.values.aspectRatio = "1:1";
		const onCreated = vi.fn();
		submit(render(onCreated, null, resolveEditorAllowedProductKeys(undefined, undefined)));
		await flush();
		expect(state.mutateAsync).not.toHaveBeenCalled();
		expect(onCreated).not.toHaveBeenCalled();
	});
	it("does not automatically spend image passes when credits are the selected source", async () => {
		submit(render());
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({ fundingSource: "CREDITS" }),
		);
	});
	it("preserves subscription requirements for historical image passes", async () => {
		state.values.productKey = "image-gpt-image-2-5-sunburst";
		state.values.skuKey = "gpt-image-2-5-sunburst-1k";
		const allowedProductKeys = resolveEditorAllowedProductKeys(undefined, undefined);
		const element = render(vi.fn(), null, allowedProductKeys);
		(find(element, ImageFundingSelector).props.onChange as (source: ImageFundingSource) => void)(
			"IMAGE_PASS",
		);
		submit(render(vi.fn(), null, allowedProductKeys));
		await flush();
		expect(state.mutateAsync).not.toHaveBeenCalled();
		expect(state.beginNewAction).toHaveBeenCalled();
	});
	it.each([
		["image-gpt-image-2-5-sunburst", "gpt-image-2-5-sunburst-1k"],
		["image-nano-banana-pro", "nano-banana-pro-4k"],
	])(
		"allows an explicit new pass to fund %s without a subscription",
		async (productKey, skuKey) => {
			state.values = { ...state.values, productKey, skuKey, aspectRatio: "1:1" };
			state.subscriptionFreeSkuKeys = [skuKey];
			const allowedProductKeys = resolveEditorAllowedProductKeys(undefined, undefined);
			(
				find(render(vi.fn(), null, allowedProductKeys), ImageFundingSelector).props.onChange as (
					source: ImageFundingSource,
				) => void
			)("IMAGE_PASS");
			submit(render(vi.fn(), null, allowedProductKeys));
			await flush();
			expect(state.mutateAsync).toHaveBeenCalledWith(
				expect.objectContaining({
					fundingSource: "IMAGE_PASS",
					productKey,
					input: expect.objectContaining({ skuKey }),
				}),
			);
		},
	);
	it.each(["credits", "empty", "missing-coverage", "empty-coverage", "wrong-sku"])(
		"does not use independent passes to bypass admission when %s",
		async (reason) => {
			state.values = {
				...state.values,
				productKey: "image-nano-banana-pro",
				skuKey: "nano-banana-pro-4k",
				aspectRatio: "1:1",
			};
			state.subscriptionFreeSkuKeys = ["nano-banana-pro-4k"];
			const allowedProductKeys = resolveEditorAllowedProductKeys(undefined, undefined);
			if (reason === "credits")
				(
					find(render(vi.fn(), null, allowedProductKeys), ImageFundingSelector).props.onChange as (
						source: ImageFundingSource,
					) => void
				)("CREDITS");
			else
				(
					find(render(vi.fn(), null, allowedProductKeys), ImageFundingSelector).props.onChange as (
						source: ImageFundingSource,
					) => void
				)("IMAGE_PASS");
			if (reason === "empty") state.passAvailable = 0;
			if (reason === "missing-coverage") state.passSkuKeys = undefined;
			if (reason === "empty-coverage") state.passSkuKeys = [];
			if (reason === "wrong-sku") state.subscriptionFreeSkuKeys = ["nano-banana-2-lite-1k"];
			submit(render(vi.fn(), null, allowedProductKeys));
			await flush();
			expect(state.mutateAsync).not.toHaveBeenCalled();
		},
	);
	it("accepts an explicit image pass choice for an entitled model", async () => {
		const allowedProductKeys = resolveEditorAllowedProductKeys(undefined, undefined);
		const element = render(vi.fn(), null, allowedProductKeys);
		(find(element, ImageFundingSelector).props.onChange as (source: ImageFundingSource) => void)(
			"IMAGE_PASS",
		);
		submit(render(vi.fn(), null, allowedProductKeys));
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({ fundingSource: "IMAGE_PASS", expectedCredits: "5" }),
		);
	});
	it("keeps an exhausted pass choice and blocks submission rather than falling back to credits", async () => {
		(find(render(), ImageFundingSelector).props.onChange as (source: ImageFundingSource) => void)(
			"IMAGE_PASS",
		);
		state.passAvailable = 0;
		const element = render();
		expect(find(element, ImageFundingSelector).props.value).toBe("IMAGE_PASS");
		submit(element);
		await flush();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
	it("shows only a successfully read credit balance in the funding choice", () => {
		expect(find(render(), ImageFundingSelector).props.creditsAvailable).toBe("100");
		state.creditFailed = true;
		expect(find(render(), ImageFundingSelector).props.creditsAvailable).toBeUndefined();
	});
	it("passes reserved balances through and preserves the draft as the selector hides and reappears", () => {
		state.passAvailable = 0;
		let element = render();
		expect(fundingMarkup(element)).toBe("");
		(find(element, PromptPanel).props.onChange as (prompt: string) => void)("My unsent draft");
		(find(element, ImageOutputSettings).props.onChange as (ratio: string) => void)("1:1");
		state.passReserved = 1;
		element = render();
		expect(find(element, ImageFundingSelector).props.reserved).toBe(1);
		expect(fundingMarkup(element)).toContain("fundingReserved");
		expect(find(element, PromptPanel).props.value).toBe("My unsent draft");
		expect(state.values.aspectRatio).toBe("1:1");
		state.passReserved = 0;
		element = render();
		expect(fundingMarkup(element)).toBe("");
		expect(find(element, PromptPanel).props.value).toBe("My unsent draft");
		expect(state.values.aspectRatio).toBe("1:1");
		expect(find(element, ImageFundingSelector).props.value).toBe("CREDITS");
	});
	it("preserves the selected funding and prompt when the balance refresh fails", async () => {
		let element = render();
		(find(element, PromptPanel).props.onChange as (prompt: string) => void)("Keep this draft");
		(find(element, ImageFundingSelector).props.onChange as (source: ImageFundingSource) => void)(
			"IMAGE_PASS",
		);
		state.creditFailed = true;
		element = render();
		expect(find(element, ImageFundingSelector).props.value).toBe("IMAGE_PASS");
		expect(fundingMarkup(element)).toContain("balanceError");
		submit(element);
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({ fundingSource: "IMAGE_PASS" }),
		);
		(find(element, ImageFundingSelector).props.onChange as (source: ImageFundingSource) => void)(
			"CREDITS",
		);
		element = render();
		expect(find(element, PromptPanel).props.value).toBe("Keep this draft");
		submit(element);
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({
				fundingSource: "CREDITS",
				input: expect.objectContaining({ prompt: "Keep this draft" }),
			}),
		);
	});
	it("disables funding controls while generation is pending", () => {
		state.generationPending = true;
		expect(find(render(), ImageFundingSelector).props.disabled).toBe(true);
	});
	it("resets the funding choice when the signed-in account changes", () => {
		(find(render(), ImageFundingSelector).props.onChange as (source: ImageFundingSource) => void)(
			"IMAGE_PASS",
		);
		state.ownerId = "owner-b";
		state.passAvailable = 0;
		state.passReserved = 0;
		expect(find(render(), ImageFundingSelector).props.value).toBe("CREDITS");
		expect(fundingMarkup(render())).toBe("");
	});
	it("selects the accepted job and observes only that job's committed task region", async () => {
		const onCreated = vi.fn();
		submit(render(onCreated));
		await flush();
		expect(onCreated).toHaveBeenCalledWith("accepted-job");
		expect(state.mutateAsync).toHaveBeenCalledWith(
			expect.objectContaining({
				expectedCredits: "5",
				input: expect.objectContaining({ prompt: "A paper landscape" }),
			}),
		);
		expect(state.visibility).not.toHaveBeenCalled();
		render(onCreated, "accepted-job");
		expect(state.visibility).toHaveBeenCalledWith(
			"accepted-job",
			expect.objectContaining({ id: "current-editor-result" }),
			expect.any(Function),
		);
	});
	it("keeps a refusal bound to the same draft through the local mutation", async () => {
		state.mutateAsync.mockRejectedValueOnce(new Error("CONTENT_NOT_ALLOWED"));
		const onCreated = vi.fn();
		submit(render(onCreated));
		await flush();
		expect(state.mutateAsync.mock.calls[0]![0].input.prompt).toBe("A paper landscape");
		expect(onCreated).not.toHaveBeenCalled();
	});
	it.each(["previous-job", null])(
		"requires explicit confirmation for a duplicate or unavailable history (%s)",
		async (jobId) => {
			state.mutateAsync.mockResolvedValueOnce({ confirmation: { jobId } });
			const onCreated = vi.fn();
			submit(render(onCreated));
			await flush();
			expect(onCreated).not.toHaveBeenCalled();
			expect(state.mutateAsync).toHaveBeenCalledOnce();
			const element = render(onCreated);
			if (jobId) expect(find(element, "a").props.href).toBe("/create?job=previous-job");
			findTestId(element, "duplicate-prompt-confirm").props.onClick();
			await flush();
			expect(state.mutateAsync).toHaveBeenCalledTimes(2);
			expect(state.mutateAsync).toHaveBeenLastCalledWith(state.mutateAsync.mock.calls[0]![0], true);
			expect(onCreated).toHaveBeenCalledOnce();
		},
	);
	it("dismisses the warning for revision without resetting submission identity", async () => {
		state.mutateAsync.mockResolvedValueOnce({ confirmation: { jobId: "previous-job" } });
		const focus = vi.fn();
		vi.stubGlobal("document", { getElementById: vi.fn(() => ({ focus })) });
		submit(render());
		await flush();
		const element = render();
		const staleConfirm = findTestId(element, "duplicate-prompt-confirm").props.onClick;
		state.beginNewAction.mockClear();
		findTestId(element, "duplicate-prompt-revise").props.onClick();
		staleConfirm();
		await flush();
		expect(focus).toHaveBeenCalledOnce();
		expect(state.beginNewAction).not.toHaveBeenCalled();
		expect(state.mutateAsync).toHaveBeenCalledOnce();
	});
	it("blocks a stale confirmation after switching to video", async () => {
		state.mutateAsync.mockResolvedValueOnce({ confirmation: { jobId: "previous-job" } });
		submit(render());
		await flush();
		const confirm = findTestId(render(), "duplicate-prompt-confirm").props.onClick;
		state.mode = "video";
		render();
		confirm();
		await flush();
		expect(state.mutateAsync).toHaveBeenCalledOnce();
	});
	it.each(["prompt", "owner"])(
		"rejects a stale duplicate confirmation after %s changes",
		async (boundary) => {
			state.mutateAsync.mockResolvedValueOnce({ confirmation: { jobId: "previous-job" } });
			submit(render());
			await flush();
			const element = render();
			const confirm = findTestId(element, "duplicate-prompt-confirm").props.onClick;
			if (boundary === "prompt")
				(find(element, PromptPanel).props.onChange as (prompt: string) => void)("Different prompt");
			else {
				state.ownerId = "owner-b";
				render();
			}
			confirm();
			await flush();
			expect(state.mutateAsync).toHaveBeenCalledOnce();
		},
	);
	it("discards a warning after the prompt changes in flight", async () => {
		const result = Promise.withResolvers<{ confirmation: { jobId: string } }>();
		state.mutateAsync.mockReturnValueOnce(result.promise);
		const element = render();
		submit(element);
		submit(element);
		expect(state.mutateAsync).toHaveBeenCalledOnce();
		(find(element, PromptPanel).props.onChange as (prompt: string) => void)("Different prompt");
		result.resolve({ confirmation: { jobId: "previous" } });
		await flush();
		expect(() => findTestId(render(), "duplicate-prompt-warning")).toThrow();
	});
	it("counts and submits a double click once and ignores null results", async () => {
		let resolve!: (value: typeof accepted | null) => void;
		state.mutateAsync.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done;
			}),
		);
		const onCreated = vi.fn(),
			element = render(onCreated);
		submit(element);
		submit(element);
		await flush();
		expect(state.trackAction).toHaveBeenCalledOnce();
		expect(state.mutateAsync).toHaveBeenCalledTimes(1);
		resolve(null);
		await flush();
		expect(onCreated).not.toHaveBeenCalled();
	});
	it.each(["job", "owner", "unmount"])(
		"invalidates a pending visibility callback after %s changes",
		async (boundary) => {
			const onCreated = vi.fn();
			submit(render(onCreated));
			await flush();
			render(onCreated, "accepted-job");
			const isCurrent = state.visibility.mock.calls[0][2] as () => boolean;
			expect(isCurrent()).toBe(true);
			if (boundary === "unmount") unmount();
			else {
				if (boundary === "owner") state.ownerId = "owner-b";
				render(onCreated, boundary === "job" ? "another-job" : "accepted-job");
			}
			expect(isCurrent()).toBe(false);
		},
	);
	it.each(["prompt", "ratio", "owner", "a-b-a", "unmount"])(
		"does not select an old accepted response after %s",
		async (boundary) => {
			let resolve!: (value: typeof accepted) => void;
			state.mutateAsync.mockReturnValueOnce(
				new Promise((done) => {
					resolve = done;
				}),
			);
			const onCreated = vi.fn(),
				element = render(onCreated);
			submit(element);
			await flush();
			if (boundary === "prompt")
				(find(element, PromptPanel).props.onChange as (prompt: string) => void)("New prompt");
			else if (boundary === "ratio")
				(find(element, ImageOutputSettings).props.onChange as (ratio: string) => void)("1:1");
			else if (boundary === "unmount") unmount();
			else {
				state.ownerId = "owner-b";
				render(onCreated);
				if (boundary === "a-b-a") {
					state.ownerId = "owner-a";
					render(onCreated);
				}
			}
			resolve(accepted);
			await flush();
			expect(onCreated).not.toHaveBeenCalled();
		},
	);
	it("rejects a response even if the account changes in the promise-to-form continuation gap", async () => {
		const onCreated = vi.fn();
		state.mutateAsync.mockImplementationOnce(() => {
			const result = Promise.resolve(accepted);
			queueMicrotask(() => {
				state.ownerId = "owner-b";
				render(onCreated);
			});
			return result;
		});
		submit(render(onCreated));
		await flush();
		expect(onCreated).not.toHaveBeenCalled();
	});
	it("does not submit while identity is unresolved", async () => {
		state.loaded = false;
		submit(render());
		await flush();
		expect(state.mutateAsync).not.toHaveBeenCalled();
	});
});
