import React, { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as guestDraft from "../../effects/lib/editor-guest-draft";

const harness = vi.hoisted(() => {
	process.env.NEXT_PUBLIC_GUEST_TURNSTILE_SITE_KEY = "test-turnstile-site-key";
	return {
		example: "Preserve this guest edit",
		path: "/",
		locale: "en",
		cursor: 0,
		deferGuestUpload: false,
		states: [] as unknown[],
		initialized: [] as boolean[],
		refCursor: 0,
		refs: [] as Array<{ current: unknown }>,
		preparationEffect: undefined as (() => unknown) | undefined,
		authRestoreEffect: undefined as (() => unknown) | undefined,
		initialFileEffect: undefined as (() => unknown) | undefined,
		queryClient: { fetchQuery: vi.fn() },
		getCapability: vi.fn(),
		loadUploadClient: vi.fn(() => import("../lib/guest-upload-client")),
		prepare: vi.fn(),
		saveAuthDraft: vi.fn(),
		readAuthDraft: vi.fn(),
		upload: vi.fn(),
		turnstile: vi.fn(() => null),
		modelSelector: vi.fn(() => null),
		toolBinding: vi.fn(),
		toolSignIn: vi.fn(),
		toolComposer: null as null | {
			beforeReference: ReactNode;
			afterReference: ReactNode;
			summary: ReactNode;
		},
		effectEditor: null as
			| import("../../effects/lib/editor-context").EffectEditorContextValue
			| null,
		handoff: vi.fn(),
		rememberInline: vi.fn(),
		journey: vi.fn(),
		toolPrompt: null as null | {
			requireReference?: boolean;
			suspendReference?: boolean;
			allowReference?: boolean;
			lockAspectRatio?: boolean;
			initialAspectRatio?: "1:1";
			presetOnly?: boolean;
			initialPrompt?: string;
			returnLook?: "camera" | "guitar";
			returnPath?: "/gta-6-wallpaper" | "/photo-to-figurine";
			generationAccess?: "paid";
		},
	};
});

vi.mock("@shared/hooks/cookie-consent", () => ({
	useCookieConsent: () => ({ deferGuestUpload: harness.deferGuestUpload }),
}));
vi.mock("@media/lib/tool-composer-context", () => ({
	useToolComposer: () => harness.toolComposer,
}));
vi.mock("react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react")>();
	return {
		...actual,
		// Run file and preparation effects explicitly, without unrelated browser observers.
		useEffect: (effect: () => unknown, dependencies?: unknown[]) => {
			const first = dependencies?.[0];
			if (first instanceof File && dependencies?.length === 2) harness.initialFileEffect = effect;
			if (first && typeof first === "object" && "ensure" in first && "read" in first)
				harness.preparationEffect = effect;
			if (effect.toString().includes("authDraftRestored.current"))
				harness.authRestoreEffect = effect;
		},
		useEffectEvent: <T,>(callback: T) => callback,
		useMemo: <T,>(factory: () => T) => factory(),
		useCallback: <T,>(callback: T) => callback,
		useRef: <T,>(initial: T) => {
			const index = harness.refCursor++;
			harness.refs[index] ??= { current: initial };
			return harness.refs[index] as { current: T };
		},
		useState: <T,>(initial: T | (() => T)) => {
			const index = harness.cursor++;
			if (!harness.initialized[index]) {
				harness.states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
				harness.initialized[index] = true;
			}
			return [
				harness.states[index] as T,
				(next: T | ((current: T) => T)) => {
					harness.states[index] =
						typeof next === "function"
							? (next as (current: T) => T)(harness.states[index] as T)
							: next;
				},
			] as const;
		},
	};
});
vi.mock("next-intl", () => ({
	useLocale: () => harness.locale,
	useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({ usePathname: () => harness.path }));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-query")>()),
	useQueryClient: () => harness.queryClient,
}));
vi.mock("@repo/ui/components/turnstile", () => ({ Turnstile: harness.turnstile }));
vi.mock("@repo/ui/components/alert", () => ({ Alert: () => null, AlertDescription: () => null }));
vi.mock("@repo/ui/components/button", () => ({ Button: () => null }));
vi.mock("@repo/ui/components/textarea", () => ({ Textarea: () => null }));
vi.mock("@repo/utils/lib/growth-analytics-browser", () => ({ trackBrowserGrowthEvent: vi.fn() }));
vi.mock("@shared/lib/generation-journey", async (importOriginal) => ({
	...(await importOriginal<typeof import("@shared/lib/generation-journey")>()),
	createJourneyReference: () => crypto.randomUUID(),
	trackGenerationJourney: harness.journey,
}));
vi.mock("@media/components/editor/ComposerHeader", () => ({ ComposerHeader: () => null }));
vi.mock("@media/components/editor/PromptIdeas", () => ({ PromptIdeas: () => null }));
vi.mock("@media/components/guest/GuestTrialWorkspace", () => ({ GuestTrialWorkspace: () => null }));
vi.mock("../lib/inline-guest-trial", () => ({
	rememberInlineGuestTrial: harness.rememberInline,
	shouldRestoreInlineGuestTrial: () => false,
}));
vi.mock("@media/components/ImageModelSelector", () => ({
	ImageModelSelector: harness.modelSelector,
}));
vi.mock("@auth/lib/auth-draft-storage", () => ({
	saveAuthDraft: harness.saveAuthDraft,
	readAuthDraft: harness.readAuthDraft,
	applyAuthDraftToDestination: (destination: URL, id: string) =>
		destination.searchParams.set("authDraft", id),
}));
vi.mock("@media/components/ImageOutputSettings", () => ({ ImageOutputSettings: () => null }));
vi.mock("@media/hooks/use-model-navigation", () => ({
	useRequestedImageModel: () => "image-nano-banana-2-lite",
	useRequestedImageOutputFormat: () => undefined,
	useModelNavigation: () => ({ unavailable: false }),
	replaceImageModelInUrl: vi.fn(),
}));
vi.mock("@media/lib/tool-prompt-context", () => ({
	useToolPrompt: () => harness.toolPrompt,
	useToolPromptBinding: harness.toolBinding,
}));
vi.mock("../../effects/lib/editor-context", () => ({
	useEffectEditor: () => harness.effectEditor,
	useEffectEditorBinding: vi.fn(),
}));
vi.mock("../../media/lib/generation-mode-context", () => ({
	useGenerationMode: () => null,
	useGeneratorSignInDraft: vi.fn(),
	useToolDraftSignIn: harness.toolSignIn,
}));
vi.mock("../lib/use-showcase-prompt", () => ({
	useShowcasePrompt: () => harness.example,
}));
vi.mock("../lib/guest-draft-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/guest-draft-client")>()),
	getGuestCapability: harness.getCapability,
	loadGuestUploadClient: harness.loadUploadClient,
	prepareGuestDraftUpload: harness.prepare,
	submitPreparedGuestDraft: harness.upload,
	submitGuestDraftHandoff: harness.handoff,
}));

import { ImageOutputSettings } from "@media/components/ImageOutputSettings";
import { imageCatalog } from "@media/lib/image-catalog";
import { photoStarters } from "@media/lib/photo-starters";
import { PaidTemplateDialog } from "@payments/components/PaidTemplateDialog";
import { readPaidTemplatePurchase } from "@payments/lib/paid-template-purchase";
import { Button } from "@repo/ui/components/button";
import { Textarea } from "@repo/ui/components/textarea";
import { Turnstile } from "@repo/ui/components/turnstile";

import { LandingGenerator } from "./LandingGenerator";

const source = new File(["source"], "private-source.png", { type: "image/png" });
const product = { key: "image-nano-banana-2-lite" };
const compactCapability = {
	version: "capability-v1",
	enabled: true,
	reason: null,
	disabledProducts: [],
};
function withProducts(...keys: string[]) {
	return {
		...compactCapability,
		disabledProducts: imageCatalog.products.map((p) => p.key).filter((key) => !keys.includes(key)),
	};
}
describe("LandingGenerator verification feedback", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});
	beforeEach(() => {
		vi.clearAllMocks();
		harness.example = "Preserve this guest edit";
		harness.path = "/";
		harness.locale = "en";
		harness.upload.mockReset();
		harness.deferGuestUpload = false;
		harness.queryClient.fetchQuery.mockImplementation(
			(options: { queryKey: readonly unknown[] }) => {
				expect(options.queryKey[0]).toBe("guest-capability");
				return harness.getCapability();
			},
		);
		harness.saveAuthDraft.mockResolvedValue({
			id: "10000000-0000-4000-8000-000000000001",
			returnPath: "/create",
		});
		harness.readAuthDraft.mockResolvedValue(null);
		harness.prepare.mockImplementation(
			async (input: import("../lib/guest-draft-client").GuestUploadPreparationInput) => {
				const checkpoint = input.checkpoint ?? {
					preparedFile: input.file,
					sha256: "a".repeat(64),
					requestId: "10000000-0000-4000-8000-000000000002",
					capabilityVersion: input.capabilityVersion,
					intentProductKey: input.productKey,
					receipt: { assetId: "same-asset", expiresAt: "2035-01-01T00:00:00.000Z" },
				};
				input.onCheckpoint?.(checkpoint);
				return checkpoint;
			},
		);
		harness.cursor = 0;
		harness.states = [];
		harness.initialized = [];
		harness.refCursor = 0;
		harness.refs = [];
		harness.preparationEffect = undefined;
		harness.authRestoreEffect = undefined;
		harness.initialFileEffect = undefined;
		harness.effectEditor = null;
		harness.toolPrompt = null;
		harness.toolComposer = null;
		harness.getCapability.mockResolvedValue(withProducts(product.key));
	});
	it.each(["/", "/create", "/image-to-image"])(
		"prefills only a new photo on %s and never submits on its own",
		async (path) => {
			harness.example = "";
			harness.path = path;
			const value = () => findElement(renderWorkspace(false), Textarea)?.props.value;
			expect(value()).toBe("");
			choosePhoto(renderWorkspace(false), source);
			expect(value()).toBe(photoStarters[0].prompt);
			await waitForPickedPhoto();
			expect(harness.upload).not.toHaveBeenCalled();
			removePhoto(renderWorkspace(false));
			expect(value()).toBe("");
		},
	);
	it("clears the automatic prompt if photo preparation fails", async () => {
		harness.example = "";
		harness.loadUploadClient.mockRejectedValueOnce(new Error("offline"));
		const value = () => findElement(renderWorkspace(false), Textarea)?.props.value;
		choosePhoto(renderWorkspace(false), source);
		expect(value()).toBe(photoStarters[0].prompt);
		await vi.waitFor(() => expect(value()).toBe(""));
		expect(harness.upload).not.toHaveBeenCalled();
	});
	it("submits the untouched edit with its prepared photo only after Generate", async () => {
		harness.example = "";
		choosePhoto(renderWorkspace(false), source);
		await waitForPickedPhoto();
		expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe(
			photoStarters[0].prompt,
		);
		callback<(key: string) => void>(
			renderWorkspace(false),
			harness.modelSelector,
			"onChange",
		)(product.key);
		callback<(token: string) => void>(renderWorkspace(false), Turnstile, "onToken")("photo-token");
		harness.upload.mockResolvedValueOnce({ handoff: "SESSION_READY", sourceAssetId: "asset" });
		expect(harness.upload).not.toHaveBeenCalled();
		callback<(event: { preventDefault: () => void }) => void>(
			renderWorkspace(false),
			"form",
			"onSubmit",
		)({ preventDefault: vi.fn() });
		await vi.waitFor(() => expect(harness.rememberInline).toHaveBeenCalledOnce());
		expect(harness.upload).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				checkpoint: expect.objectContaining({ preparedFile: source }),
				prompt: photoStarters[0].prompt,
			}),
		);
	});
	it.each(["", "My instruction"])(
		"keeps an intentional edit of %j during file preparation",
		async (value) => {
			harness.example = "";
			const tree = renderWorkspace(false);
			choosePhoto(tree, source);
			callback<(event: { target: { value: string } }) => void>(
				tree,
				Textarea,
				"onChange",
			)({ target: { value } });
			await waitForPickedPhoto();
			expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe(value);
			removePhoto(renderWorkspace(false));
			expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe(value);
		},
	);
	it("does not add an English instruction to a translated editor", async () => {
		harness.locale = "de";
		harness.example = "";
		choosePhoto(renderWorkspace(false), source);
		await waitForPickedPhoto();
		expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe("");
	});
	it("loads only the photo code on a picker click and retries a failed import on selection", async () => {
		const tree = renderWorkspace(false);
		expect(harness.loadUploadClient).not.toHaveBeenCalled();
		harness.loadUploadClient.mockRejectedValueOnce(new Error("offline"));
		callback<() => void>(tree, "input", "onClick")();
		choosePhoto(tree);
		expect(harness.loadUploadClient).toHaveBeenCalledOnce();
		expect(harness.getCapability).not.toHaveBeenCalled();
		expect(harness.prepare).not.toHaveBeenCalled();
		expect(harness.journey).not.toHaveBeenCalled();
		choosePhoto(tree, source);
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), "section")?.props["data-source-selected"]).toBe(
				true,
			),
		);
		expect(harness.loadUploadClient).toHaveBeenCalledTimes(2);
		expect(harness.getCapability).toHaveBeenCalledOnce();
	});
	it("loads photo code only for files dragged into the upload area", () => {
		const zone = findElement(renderWorkspace(false), "button", (props) =>
			Object.hasOwn(props, "data-reference-upload"),
		);
		const enter = callback<
			(event: {
				preventDefault(): void;
				dataTransfer: { types: string[]; dropEffect?: string };
			}) => void
		>(zone, "button", "onDragEnter");
		enter({ preventDefault: vi.fn(), dataTransfer: { types: ["text/plain"] } });
		expect(harness.loadUploadClient).not.toHaveBeenCalled();
		enter({ preventDefault: vi.fn(), dataTransfer: { types: ["Files"] } });
		expect(harness.loadUploadClient).toHaveBeenCalledOnce();
		expect(harness.getCapability).not.toHaveBeenCalled();
		expect(harness.prepare).not.toHaveBeenCalled();
	});
	it("keeps the guest preset out of generic prompt suggestions without changing its binding", () => {
		harness.toolComposer = {
			beforeReference: "Upload first",
			afterReference: "Choose scene",
			summary: "Current composition",
		};
		const tree = renderWorkspace(false);
		expect(findElement(tree, Textarea)).toBeUndefined();
		expect(harness.toolBinding.mock.calls.at(-1)![0].prompt).toBe("Preserve this guest edit");
	});
	it("submits only the selected figurine preset with the restored personal file and square canvas", async () => {
		harness.toolPrompt = {
			presetOnly: true,
			initialPrompt: "Camera figurine preset",
			returnLook: "camera",
			returnPath: "/photo-to-figurine",
			requireReference: true,
			initialAspectRatio: "1:1",
			lockAspectRatio: true,
		};
		vi.stubGlobal("window", {
			location: {
				href: "https://app.ezpic.test/photo-to-figurine?look=camera&authDraft=10000000-0000-4000-8000-000000000001",
			},
			sessionStorage: { getItem: () => null },
		});
		harness.readAuthDraft.mockResolvedValue({
			file: source,
			values: {
				productKey: product.key,
				skuKey: "nano-banana-2-lite-1k",
				sourceAssetId: "",
				prompt: "An unrelated saved instruction",
				aspectRatio: "auto",
			},
		});
		const empty = renderWorkspace(false);
		callback<(event: { preventDefault(): void }) => void>(
			empty,
			"form",
			"onSubmit",
		)({ preventDefault() {} });
		expect(harness.upload).not.toHaveBeenCalled();
		expect(harness.queryClient.fetchQuery).not.toHaveBeenCalled();
		harness.authRestoreEffect?.();
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), "section")?.props["data-source-selected"]).toBe(
				true,
			),
		);
		expect(harness.queryClient.fetchQuery).toHaveBeenCalledOnce();
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("ready"),
		);
		harness.toolPrompt = {
			...harness.toolPrompt,
			initialPrompt: "Guitar figurine preset",
			returnLook: "guitar",
		};
		const changed = renderWorkspace(false);
		expect(findElement(changed, Textarea)).toBeUndefined();
		expect(
			harness.toolBinding.mock.calls
				.at(-1)![0]
				.applyPrompt("An arbitrary edit", { clearReference: true }),
		).toBe(false);
		callback<(token: string) => void>(changed, Turnstile, "onToken")("photo-proof");
		harness.upload.mockResolvedValueOnce({ handoff: "SESSION_READY", sourceAssetId: "asset" });
		callback<(event: { preventDefault(): void }) => void>(
			renderWorkspace(false),
			"form",
			"onSubmit",
		)({ preventDefault() {} });
		await vi.waitFor(() =>
			expect(harness.upload).toHaveBeenCalledWith(
				expect.objectContaining({
					checkpoint: expect.objectContaining({ preparedFile: source }),
					prompt: "Guitar figurine preset",
					returnTo: "/photo-to-figurine?look=guitar",
					aspectRatio: "1:1",
					productKey: product.key,
					skuKey: "nano-banana-2-lite-1k",
				}),
			),
		);
		await vi.waitFor(() => expect(harness.rememberInline).toHaveBeenCalledOnce());
	});
	it("saves the current photo and look before the visitor follows the header sign-in link", async () => {
		harness.toolPrompt = {
			presetOnly: true,
			initialPrompt: "Guitar figurine",
			requireReference: true,
			returnLook: "guitar",
			returnPath: "/photo-to-figurine",
		};
		const assign = vi.fn();
		vi.stubGlobal("window", {
			location: {
				assign,
				origin: "https://app.ezpic.test",
				href: "https://app.ezpic.test/photo-to-figurine?look=guitar",
				pathname: "/photo-to-figurine",
				search: "?look=guitar",
			},
			history: { state: null, replaceState: vi.fn() },
		});
		await readyWorkspace();
		harness.toolSignIn.mock.calls.at(-1)![0]();
		await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
		expect(harness.saveAuthDraft).toHaveBeenCalledWith(
			expect.objectContaining({
				file: source,
				values: expect.objectContaining({ prompt: "Guitar figurine" }),
			}),
		);
		const login = new URL(assign.mock.calls[0]![0], "https://app.ezpic.test");
		const afterLogin = new URL(login.searchParams.get("redirectTo")!, login.origin);
		expect(afterLogin.pathname).toBe("/photo-to-figurine");
		expect(afterLogin.searchParams.get("look")).toBe("guitar");
		expect(afterLogin.searchParams.get("authDraft")).toBeTruthy();
		expect(harness.upload).not.toHaveBeenCalled();
	});
	it("applies supported GTA preset choices immediately without a private request", () => {
		harness.toolPrompt = { lockAspectRatio: true, returnPath: "/gta-6-wallpaper" };
		let tree = renderWorkspace(false);
		callback<(key: string) => void>(tree, harness.modelSelector, "onChange")("image-gpt-image-2");
		renderWorkspace(false);
		const binding = harness.toolBinding.mock.calls.at(-1)![0];
		expect(binding.busy).toBe(false);
		expect(binding.applyPrompt("Restored coastal scene", { aspectRatio: "16:9" })).toBe(true);
		tree = renderWorkspace(false);
		expect(findElement(tree, Textarea)?.props.value).toBe("Restored coastal scene");
		expect(findElement(tree, ImageOutputSettings)?.props.value).toBe("16:9");
		expect(harness.queryClient.fetchQuery).not.toHaveBeenCalled();
		expect(harness.upload).not.toHaveBeenCalled();
		expect(harness.saveAuthDraft).not.toHaveBeenCalled();
		expect(harness.rememberInline).not.toHaveBeenCalled();
		expect(
			harness.toolBinding.mock.calls
				.at(-1)![0]
				.applyPrompt("Unsupported", { aspectRatio: "unsupported" }),
		).toBe(false);
		expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe(
			"Restored coastal scene",
		);
	});
	it("rejects invalid ratios when the active tool has no selected SKU", () => {
		void renderWorkspace(false);
		expect(
			harness.toolBinding.mock.calls
				.at(-1)![0]
				.applyPrompt("Other tool", { aspectRatio: "unsupported" }),
		).toBe(false);
		expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe(
			"Preserve this guest edit",
		);
	});
	it("retains the same photo upload while a GTA scene draft excludes references", async () => {
		harness.toolPrompt = { requireReference: true, returnPath: "/gta-6-wallpaper" };
		let tree = await readyWorkspace();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("token");
		renderWorkspace();
		harness.preparationEffect?.();
		await vi.waitFor(() => expect(harness.prepare).toHaveBeenCalledOnce());
		harness.toolPrompt = {
			suspendReference: true,
			allowReference: false,
			returnPath: "/gta-6-wallpaper",
		};
		tree = renderWorkspace();
		harness.preparationEffect?.();
		expect(findElement(tree, "div")?.props["data-composer-kind"]).toBe("text-to-image");
		harness.toolPrompt = { requireReference: true, returnPath: "/gta-6-wallpaper" };
		tree = renderWorkspace();
		harness.preparationEffect?.();
		expect(findElement(tree, "section")?.props["data-source-selected"]).toBe(true);
		expect(harness.prepare).toHaveBeenCalledOnce();
		expect(harness.upload).not.toHaveBeenCalled();
		expect(harness.rememberInline).not.toHaveBeenCalled();
	});
	it.each(["REGION_EXCLUDED", "REGION_UNVERIFIED"])(
		"preserves the photo and prompt for sign-in instead of starting a free trial when %s",
		async (reason) => {
			const capability = await harness.getCapability();
			harness.getCapability.mockResolvedValue({ ...capability, reason });
			const assign = vi.fn();
			vi.stubGlobal("window", {
				location: {
					assign,
					origin: "https://app.ezpic.test",
					href: "https://app.ezpic.test/",
					pathname: "/",
					search: "",
				},
				history: { state: null, replaceState: vi.fn() },
				sessionStorage: { getItem: () => null },
			});
			const tree = await readyWorkspace();
			harness.preparationEffect?.();
			expect(visibleText(tree)).toContain("actions.signInPhoto");
			expect(visibleText(tree)).not.toContain("actions.standard");
			await callback<(event: { preventDefault: () => void }) => Promise<void>>(
				tree,
				"form",
				"onSubmit",
			)({ preventDefault() {} });
			expect(harness.prepare).not.toHaveBeenCalled();
			expect(harness.upload).not.toHaveBeenCalled();
			await vi.waitFor(() =>
				expect(harness.saveAuthDraft).toHaveBeenCalledWith(
					expect.objectContaining({
						file: source,
						values: expect.objectContaining({
							prompt: "Preserve this guest edit",
							productKey: product.key,
						}),
					}),
				),
			);
			await vi.waitFor(() =>
				expect(assign).toHaveBeenCalledWith(expect.stringMatching(/^\/login\?.*authDraft/)),
			);
		},
	);

	it("keeps completion busy and distinguishes a retryable claim from image review", async () => {
		const tree = await readyWorkspace();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("guest-token");
		let rejectCompletion: (error: Error) => void = () => {};
		harness.upload.mockImplementationOnce(
			() =>
				new Promise<undefined>((_resolve, reject) => {
					rejectCompletion = reject;
				}),
		);
		callback<(event: { preventDefault: () => void }) => void>(
			renderWorkspace(),
			"form",
			"onSubmit",
		)({ preventDefault() {} });
		await vi.waitFor(() => expect(harness.upload).toHaveBeenCalledOnce());
		const pending = renderWorkspace();
		expect(visibleText(pending)).toContain("states.verifying");
		expect(
			findElement(pending, Button, (props) => props["data-test"] === "landing-generate")?.props,
		).toMatchObject({ disabled: true, loading: true });

		rejectCompletion(new Error("DRAFT_RETRY_REQUIRED"));
		await vi.waitFor(() => {
			const retry = renderWorkspace();
			const trigger = findElement(
				retry,
				Button,
				(props) => props["data-test"] === "landing-generate",
			);
			expect(visibleText(trigger)).toContain("actions.retrySubmission");
			expect(visibleText(retry)).toContain("errors.claimPending");
			expect(trigger?.props["aria-describedby"]).toContain("landing-submit-error");
			expect(trigger?.props.disabled).toBe(false);
		});
	});

	it("prepares an empty-prompt reference before Generate and shares it with the changed prompt", async () => {
		vi.stubGlobal("document", {});
		vi.stubGlobal("requestAnimationFrame", (callback: () => void) => callback());
		let tree = await readyWorkspace();
		callback<(event: { target: { value: string } }) => void>(
			tree,
			Textarea,
			"onChange",
		)({ target: { value: "" } });
		expect(findElement(tree, Turnstile)?.props.action).toBe("guest_upload");
		callback<(token: string) => void>(tree, Turnstile, "onToken")("early-token");
		tree = renderWorkspace();
		harness.preparationEffect?.();
		await vi.waitFor(() => expect(harness.prepare).toHaveBeenCalledOnce());
		expect(harness.prepare.mock.calls[0]?.[0]).not.toHaveProperty("prompt");
		expect(harness.journey).not.toHaveBeenCalledWith(
			expect.objectContaining({ stage: "guest_draft_submit_started" }),
		);
		expect(harness.upload).not.toHaveBeenCalled();
		tree = renderWorkspace();
		expect(visibleText(tree)).not.toContain("states.verifying");
		expect(findElement(tree, Turnstile)?.props.action).toBe("guest_generate");
		callback<(token: string) => void>(tree, Turnstile, "onToken")("generate-token");
		callback<(event: { target: { value: string } }) => void>(
			renderWorkspace(),
			Textarea,
			"onChange",
		)({ target: { value: "New prompt after upload" } });
		tree = renderWorkspace();
		harness.preparationEffect?.();
		expect(harness.prepare).toHaveBeenCalledOnce();
		harness.upload.mockResolvedValueOnce({ handoff: "SESSION_READY", sourceAssetId: "asset" });
		callback<(event: { preventDefault: () => void }) => void>(
			tree,
			"form",
			"onSubmit",
		)({ preventDefault() {} });
		await vi.waitFor(() => expect(harness.rememberInline).toHaveBeenCalledOnce());
		expect(findElement(renderWorkspace(), Turnstile)).toBeUndefined();
		const click = harness.journey.mock.calls.find(
			([event]) => event.stage === "generate_clicked",
		)?.[0];
		expect(click?.actionRef).toEqual(expect.any(String));
		expect(harness.journey).toHaveBeenCalledWith({
			stage: "guest_draft_submit_started",
			actionRef: click?.actionRef,
			draftRef: click?.draftRef,
		});
		expect(harness.handoff).not.toHaveBeenCalled();
		expect(harness.upload).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: "New prompt after upload",
				checkpoint: expect.objectContaining({
					receipt: expect.objectContaining({ assetId: "same-asset" }),
				}),
			}),
		);
	});
	it.each(["url", "pointer"])(
		"restores the original file and parameters from the %s after login",
		async (sourceKind) => {
			vi.stubGlobal("window", {
				location: {
					href:
						sourceKind === "url"
							? "https://app.ezpic.test/?authDraft=10000000-0000-4000-8000-000000000001"
							: "https://app.ezpic.test/",
				},
				sessionStorage: { getItem: () => "10000000-0000-4000-8000-000000000001" },
			});
			harness.readAuthDraft.mockResolvedValue({
				file: source,
				values: {
					productKey: product.key,
					skuKey: "nano-banana-2-lite-1k",
					prompt: "Recovered original edit",
					sourceAssetId: "",
					aspectRatio: "auto",
				},
			});
			renderWorkspace(false);
			harness.authRestoreEffect?.();
			await vi.waitFor(() =>
				expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe(
					"Recovered original edit",
				),
			);
			expect(harness.queryClient.fetchQuery).toHaveBeenCalledOnce();
			callback<(token: string) => void>(
				renderWorkspace(false),
				Turnstile,
				"onToken",
			)("restored-token");
			await vi.waitFor(() => {
				renderWorkspace(false);
				harness.preparationEffect?.();
				expect(harness.prepare).toHaveBeenCalledWith(
					expect.objectContaining({ file: source, productKey: product.key }),
				);
			});
			expect(harness.upload).not.toHaveBeenCalled();
		},
	);
	it("does not read authentication drafts for a new visitor without a pointer", () => {
		vi.stubGlobal("window", {
			location: { href: "https://app.ezpic.test/" },
			sessionStorage: { getItem: () => null },
		});
		renderWorkspace(false);
		harness.authRestoreEffect?.();
		expect(harness.readAuthDraft).not.toHaveBeenCalled();
	});
	it("retries the same explicit draft when a cancelled login returns before storage is available", async () => {
		const id = "10000000-0000-4000-8000-000000000001";
		vi.stubGlobal("window", { location: { href: `https://app.ezpic.test/?authDraft=${id}` } });
		harness.readAuthDraft.mockResolvedValueOnce(null).mockResolvedValueOnce({
			id,
			file: null,
			values: {
				productKey: product.key,
				skuKey: "nano-banana-2-lite-1k",
				prompt: "Restored after retry",
				sourceAssetId: "",
				aspectRatio: "auto",
			},
		});
		renderWorkspace(false);
		harness.authRestoreEffect?.();
		await vi.waitFor(() =>
			expect(visibleText(renderWorkspace(false))).toContain("draftRecovery.missing"),
		);
		const retry = findTextElement(renderWorkspace(false), "draftRecovery.retry");
		if (typeof retry?.props.onClick !== "function") throw new Error("Missing restore action");
		retry.props.onClick();
		renderWorkspace(false);
		harness.authRestoreEffect?.();
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe(
				"Restored after retry",
			),
		);
		expect(harness.readAuthDraft.mock.calls.map(([input]) => input.id)).toEqual([id, id]);
		expect(visibleText(renderWorkspace(false))).not.toContain("draftRecovery.missing");
	});
	it("does not overwrite a new edit with a late authentication draft", async () => {
		vi.stubGlobal("window", {
			location: { href: "https://app.ezpic.test/?authDraft=10000000-0000-4000-8000-000000000001" },
		});
		let resolve!: (value: unknown) => void;
		harness.readAuthDraft.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done;
			}),
		);
		renderWorkspace(false);
		harness.authRestoreEffect?.();
		await vi.waitFor(() => expect(harness.readAuthDraft).toHaveBeenCalledOnce());
		callback<(event: { target: { value: string } }) => void>(
			renderWorkspace(false),
			Textarea,
			"onChange",
		)({ target: { value: "My newer edit" } });
		resolve({
			file: source,
			values: {
				productKey: product.key,
				skuKey: "nano-banana-2-lite-1k",
				prompt: "Older saved edit",
				sourceAssetId: "",
				aspectRatio: "auto",
			},
		});
		await Promise.resolve();
		expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe("My newer edit");
	});
	it("restores after StrictMode replays an unfinished authentication effect", async () => {
		vi.stubGlobal("window", {
			location: { href: "https://app.ezpic.test/?authDraft=10000000-0000-4000-8000-000000000001" },
		});
		let resolveOld!: (value: unknown) => void;
		harness.readAuthDraft
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveOld = resolve;
				}),
			)
			.mockResolvedValueOnce({
				file: null,
				values: {
					productKey: product.key,
					skuKey: "nano-banana-2-lite-1k",
					prompt: "Restored after effect replay",
					sourceAssetId: "",
					aspectRatio: "auto",
				},
			});
		renderWorkspace(false);
		const cleanup = harness.authRestoreEffect?.();
		await vi.waitFor(() => expect(harness.readAuthDraft).toHaveBeenCalledOnce());
		if (typeof cleanup === "function") cleanup();
		renderWorkspace(false);
		harness.authRestoreEffect?.();
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe(
				"Restored after effect replay",
			),
		);
		resolveOld(null);
		await Promise.resolve();
		expect(findElement(renderWorkspace(false), Textarea)?.props.value).toBe(
			"Restored after effect replay",
		);
	});
	it("shows the paid offer after Generate and creates a handoff only after a purchase choice", async () => {
		const premium = setupPaidTemplate();
		let tree = await readyWorkspace();
		expect(harness.queryClient.fetchQuery).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ queryKey: ["guest-capability", false], staleTime: 30_000 }),
		);
		callback<(token: string) => void>(tree, Turnstile, "onToken")("paid-token");
		tree = renderWorkspace();
		expect(findElement(tree, harness.modelSelector)?.props.disabled).toBe(false);
		callback<(event: { preventDefault: () => void }) => void>(
			tree,
			"form",
			"onSubmit",
		)({ preventDefault() {} });
		expect(findElement(renderWorkspace(), PaidTemplateDialog)?.props.open).toBe(true);
		expect(harness.upload).not.toHaveBeenCalled();
		const handoff = { handoff: "LOGIN_REQUIRED", sourceAssetId: "asset" };
		harness.upload.mockResolvedValueOnce(handoff);
		callback<() => void>(renderWorkspace(), PaidTemplateDialog, "onImagePass")();
		await vi.waitFor(() => expect(harness.handoff).toHaveBeenCalledOnce());
		expect(harness.upload).toHaveBeenCalledWith(
			expect.objectContaining({
				checkpoint: expect.objectContaining({ preparedFile: source }),
				productKey: premium.key,
				prompt: "Preserve this guest edit",
				skuKey: "nano-banana-2-1k",
			}),
		);
		expect(
			readPaidTemplatePurchase(window.sessionStorage, {
				effectId: "sheru-bhai-ai-photo",
				presetId: "with-sheru",
			}),
		).toBe("image-pass");
		expect(harness.handoff).toHaveBeenCalledWith("LOGIN_REQUIRED");
		expect(harness.upload).toHaveBeenCalledWith(
			expect.objectContaining({
				accountOnly: true,
				returnTo: "/blog/sheru-bhai-ai-photo?preset=with-sheru",
			}),
		);
	});
	it("never hands a paid template to sponsored guest generation", async () => {
		setupPaidTemplate();
		let tree = await readyWorkspace();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("paid-token");
		tree = renderWorkspace();
		harness.upload.mockResolvedValueOnce({ handoff: "SESSION_READY", sourceAssetId: "asset" });
		callback<() => void>(tree, PaidTemplateDialog, "onPlans")();
		await vi.waitFor(() =>
			expect(harness.upload).toHaveBeenCalledWith(
				expect.objectContaining({
					accountOnly: true,
					returnTo: "/blog/sheru-bhai-ai-photo?preset=with-sheru",
				}),
			),
		);
		expect(harness.handoff).not.toHaveBeenCalled();
		expect(harness.rememberInline).not.toHaveBeenCalled();
		expect(
			readPaidTemplatePurchase(window.sessionStorage, {
				effectId: "sheru-bhai-ai-photo",
				presetId: "with-sheru",
			}),
		).toBe("plans");
	});

	it.each([true, false])(
		"shows local models without querying until a file is selected (required %s)",
		async (required) => {
			harness.toolPrompt = { requireReference: required };
			harness.getCapability.mockResolvedValueOnce(compactCapability);
			const first = renderWorkspace(false);
			expect(findElement(first, harness.modelSelector)?.props.products).toHaveLength(
				imageCatalog.products.length,
			);
			choosePhoto(first);
			expect(harness.queryClient.fetchQuery).not.toHaveBeenCalled();
			choosePhoto(renderWorkspace(false), source);
			expect(harness.queryClient.fetchQuery).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ queryKey: ["guest-capability", true], staleTime: 0 }),
			);
			await vi.waitFor(() => {
				const current = renderWorkspace(false);
				expect(findElement(current, "section")?.props["data-source-selected"]).toBe(true);
				expect(findElement(current, "output")?.props["data-stage"]).toBe("ready");
				expect(findElement(current, harness.modelSelector)?.props.products).toContainEqual(
					expect.objectContaining({ key: product.key, accessHint: "guest-trial" }),
				);
			});
			expect(harness.getCapability).toHaveBeenCalledOnce();
		},
	);
	it.each(["REGION_EXCLUDED", "TRIAL_AVAILABLE"])(
		"defers only speculative verification until a fresh %s decision",
		async (reason) => {
			harness.deferGuestUpload = true;
			let finish!: (value: unknown) => void;
			harness.getCapability.mockReturnValueOnce(
				new Promise((resolve) => {
					finish = resolve;
				}),
			);
			choosePhoto(renderWorkspace(false), source);
			await vi.waitFor(() =>
				expect(findElement(renderWorkspace(false), "section")?.props["data-source-selected"]).toBe(
					true,
				),
			);
			expect(findElement(renderWorkspace(false), Turnstile)).toBeUndefined();
			expect(harness.getCapability).toHaveBeenCalledOnce();
			expect(harness.prepare).not.toHaveBeenCalled();
			finish({ ...withProducts(product.key), reason });
			await vi.waitFor(() =>
				expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("ready"),
			);
			const tree = renderWorkspace(false);
			if (reason === "REGION_EXCLUDED") {
				expect(findElement(tree, Turnstile)).toBeUndefined();
				expect(visibleText(tree)).toContain("actions.signInPhoto");
			} else {
				expect(findElement(tree, Turnstile)?.props.action).toBe("guest_upload");
			}
			harness.preparationEffect?.();
			expect(harness.prepare).not.toHaveBeenCalled();
		},
	);

	it("keeps paid handoff verification parallel even with a region hint", async () => {
		harness.deferGuestUpload = true;
		setupPaidTemplate();
		harness.getCapability.mockReturnValueOnce(new Promise(() => {}));
		choosePhoto(renderWorkspace(false), source);
		expect(findElement(renderWorkspace(false), Turnstile)?.props.action).toBe("guest_upload");
		expect(harness.prepare).not.toHaveBeenCalled();
	});

	it("starts verification while reading the photo without allowing a text-only submission", async () => {
		const file = new File(["slow"], "slow.png", { type: "image/png" });
		const bytes = await file.arrayBuffer();
		let finish!: (buffer: ArrayBuffer) => void;
		const read = vi.spyOn(file, "arrayBuffer").mockReturnValueOnce(
			new Promise<ArrayBuffer>((resolve) => {
				finish = resolve;
			}),
		);
		choosePhoto(renderWorkspace(false), file);
		await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
		const pending = renderWorkspace(false);
		expect(findElement(pending, Turnstile)?.props.action).toBe("guest_upload");
		expect(
			findElement(pending, Button, (props) => props["data-test"] === "landing-generate")?.props
				.disabled,
		).toBe(true);
		callback<(token: string) => void>(pending, Turnstile, "onToken")("early-token");
		callback<(event: { preventDefault: () => void }) => void>(
			renderWorkspace(false),
			"form",
			"onSubmit",
		)({ preventDefault: vi.fn() });
		expect(harness.journey.mock.calls.some(([event]) => event.stage === "generate_clicked")).toBe(
			false,
		);
		expect(harness.prepare).not.toHaveBeenCalled();
		finish(bytes);
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("ready"),
		);
		expect(harness.getCapability).toHaveBeenCalledOnce();
		expect(harness.upload).not.toHaveBeenCalled();
	});

	it("waits for the replacement's fresh trial check before preparing its upload", async () => {
		harness.getCapability.mockResolvedValueOnce({
			...compactCapability,
			reason: "TRIAL_AVAILABLE",
		});
		choosePhoto(renderWorkspace(false), source);
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("ready"),
		);
		callback<(key: string) => void>(
			renderWorkspace(false),
			harness.modelSelector,
			"onChange",
		)(product.key);
		expect(visibleText(renderWorkspace(false))).toContain("actions.standard");
		let resolve!: (value: unknown) => void;
		harness.getCapability.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done;
			}),
		);
		choosePhoto(renderWorkspace(false), new File(["next"], "next.png", { type: "image/png" }));
		expect(harness.queryClient.fetchQuery).toHaveBeenCalledTimes(2);
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("checking"),
		);
		callback<(token: string) => void>(renderWorkspace(false), Turnstile, "onToken")("next-token");
		renderWorkspace(false);
		harness.preparationEffect?.();
		expect(harness.prepare).not.toHaveBeenCalled();
		resolve({ ...compactCapability, reason: "TRIAL_USED" });
		await vi.waitFor(() =>
			expect(visibleText(renderWorkspace(false))).toContain("actions.signInPhoto"),
		);
		harness.preparationEffect?.();
		expect(harness.prepare).not.toHaveBeenCalled();
		expect(harness.upload).not.toHaveBeenCalled();
	});
	it("ignores a late response for a removed photo after the next photo is ready", async () => {
		let resolve!: (value: unknown) => void;
		harness.getCapability.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done;
			}),
		);
		choosePhoto(renderWorkspace(false), source);
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("checking"),
		);
		removePhoto(renderWorkspace(false));
		harness.getCapability.mockResolvedValueOnce({ ...compactCapability, reason: "TRIAL_USED" });
		choosePhoto(renderWorkspace(false), new File(["new"], "new.png", { type: "image/png" }));
		await vi.waitFor(() =>
			expect(visibleText(renderWorkspace(false))).toContain("actions.signInPhoto"),
		);
		resolve({ ...compactCapability, reason: "TRIAL_AVAILABLE" });
		await Promise.resolve();
		expect(visibleText(renderWorkspace(false))).toContain("actions.signInPhoto");
		expect(harness.queryClient.fetchQuery).toHaveBeenCalledTimes(2);
	});
	it.each(["pending", "failed"] as const)(
		"makes text editing ready after removing a photo while the upload capability is %s",
		async (capabilityStatus) => {
			if (capabilityStatus === "pending")
				harness.getCapability.mockReturnValueOnce(new Promise(() => {}));
			else harness.getCapability.mockRejectedValueOnce(new Error("capability unavailable"));
			choosePhoto(renderWorkspace(false), source);
			expect(harness.getCapability).toHaveBeenCalledOnce();
			await vi.waitFor(() =>
				expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe(
					capabilityStatus === "pending" ? "checking" : "failed",
				),
			);
			removePhoto(renderWorkspace(false));
			await vi.waitFor(() =>
				expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("ready"),
			);
		},
	);

	it("does not overwrite an active handoff when a late upload capability arrives", async () => {
		let resolveCapability!: (value: unknown) => void;
		harness.getCapability.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveCapability = resolve;
			}),
		);
		choosePhoto(renderWorkspace(false), source);
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("checking"),
		);
		removePhoto(renderWorkspace(false));
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("ready"),
		);
		// Model/SKU selection is made by the same control used by the real form.
		callback<(key: string) => void>(
			renderWorkspace(false),
			harness.modelSelector,
			"onChange",
		)(product.key);
		const assign = vi.fn();
		vi.stubGlobal("window", {
			sessionStorage: { setItem: vi.fn(), getItem: () => null, removeItem: vi.fn() },
			location: {
				assign,
				origin: "https://app.ezpic.test",
				href: "https://app.ezpic.test/",
				pathname: "/",
				search: "",
			},
			history: { state: null, replaceState: vi.fn() },
		});
		callback<(event: { preventDefault: () => void }) => void>(
			renderWorkspace(false),
			"form",
			"onSubmit",
		)({ preventDefault: vi.fn() });
		expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("handoff");
		resolveCapability(withProducts(product.key));
		await Promise.resolve();
		expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("handoff");
		// The form starts the sign-in handoff asynchronously. Keep the browser and
		// this workspace alive until draft persistence and navigation have finished.
		await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
		expect(assign).toHaveBeenCalledWith(expect.stringMatching(/^\/login\?redirectTo=/));
		expect(findElement(renderWorkspace(false), "output")?.props["data-stage"]).toBe("handoff");
	});

	it.each([
		["GUEST_UPLOAD_REVIEW_REQUIRED", "reviewRequired", "actions.retry"],
		["GUEST_UPLOAD_SAFETY_UNAVAILABLE", "safetyUnavailable", "actions.retry"],
		["GUEST_UPLOAD_COMPLETION_TIMEOUT", "reviewPending", "actions.retrySubmission"],
		["GUEST_UPLOAD_SESSION_EXPIRED", "referenceExpired", "replaceImage"],
	])("shows %s without calling it an upload or content failure", async (failure, key, label) => {
		let tree = await readyWorkspace();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("token-one");
		tree = renderWorkspace();
		harness.upload.mockRejectedValueOnce(new Error(failure));
		callback<(event: { preventDefault: () => void }) => void>(
			tree,
			"form",
			"onSubmit",
		)({ preventDefault: vi.fn() });
		await vi.waitFor(() => expect(visibleText(renderWorkspace())).toContain(`errors.${key}`));
		expect(visibleText(renderWorkspace())).not.toContain("errors.upload");
		const action = findElement(
			renderWorkspace(),
			Button,
			(props) => props["data-test"] === "landing-generate",
		);
		expect(visibleText(action)).toBe(label);
	});
	it("requires a different reference after a confirmed rejection, including form submits after editing the prompt", async () => {
		let tree = await readyWorkspace();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("token-one");
		const submit = () =>
			callback<(event: { preventDefault: () => void }) => void>(
				renderWorkspace(),
				"form",
				"onSubmit",
			)({ preventDefault: vi.fn() });
		harness.upload.mockRejectedValueOnce(new Error("GUEST_UPLOAD_CONTENT_REJECTED"));
		submit();
		await vi.waitFor(() =>
			expect(visibleText(renderWorkspace())).toContain("errors.contentRejected"),
		);
		callback<(e: { target: { value: string } }) => void>(
			renderWorkspace(),
			Textarea,
			"onChange",
		)({ target: { value: "Keep the new studio background" } });
		tree = renderWorkspace();
		expect(visibleText(tree)).toContain("replaceImage");
		expect(findElement(tree, Turnstile)).toBeFalsy();
		expect(visibleText(tree)).not.toContain("actions.retry");
		submit();
		expect(harness.upload).toHaveBeenCalledTimes(1);
		expect(harness.rememberInline).not.toHaveBeenCalled();
		const replacement = new File(["different image"], "replacement.png", { type: "image/png" });
		choosePhoto(tree, replacement);
		await vi.waitFor(() =>
			expect(findElement(renderWorkspace(), "output")?.props["data-stage"]).toBe("ready"),
		);
		expect(visibleText(renderWorkspace())).not.toContain("errors.contentRejected");
		callback<(token: string) => void>(renderWorkspace(), Turnstile, "onToken")("token-two");
		harness.upload.mockRejectedValueOnce(new Error("GUEST_UPLOAD_COMPLETION_TIMEOUT"));
		submit();
		await vi.waitFor(() => expect(harness.upload).toHaveBeenCalledTimes(2));
		expect(harness.upload.mock.calls[1]![0]).toMatchObject({
			checkpoint: { preparedFile: replacement },
			prompt: "Keep the new studio background",
		});
	});
	it("announces source verification distinctly while the completed upload awaits handoff", async () => {
		const tree = await readyWorkspace();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("token-one");
		let finish!: () => void;
		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});
		harness.upload.mockImplementationOnce(async () => {
			await pending;
			throw new Error("GUEST_UPLOAD_COMPLETION_TIMEOUT");
		});
		callback<(event: { preventDefault: () => void }) => void>(
			renderWorkspace(),
			"form",
			"onSubmit",
		)({ preventDefault: vi.fn() });
		try {
			await vi.waitFor(() => expect(harness.upload).toHaveBeenCalledTimes(1));
			const status = findElement(
				renderWorkspace(),
				"output",
				(props) => props.id === "landing-stage-status",
			);
			expect(status?.props["aria-live"]).toBe("polite");
			expect(status?.props.className).not.toContain("sr-only");
			expect(visibleText(status)).toBe("states.verifying");
			expect(status?.props["data-stage"]).toBe("verifying");
			expect(harness.handoff).not.toHaveBeenCalled();
		} finally {
			finish();
			await vi.waitFor(() =>
				expect(visibleText(renderWorkspace())).toContain("errors.reviewPending"),
			);
		}
	});

	it("retains the acknowledged upload checkpoint for the next explicit retry", async () => {
		let tree = await readyWorkspace();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("token-one");
		tree = renderWorkspace();
		const checkpoint = {
			requestFingerprint: "opaque-fingerprint",
			receipt: { assetId: "same-asset", expiresAt: "2035-01-01T00:00:00.000Z" },
		};
		harness.upload.mockImplementationOnce(
			async (input: { onCheckpoint: (value: unknown) => void }) => {
				input.onCheckpoint(checkpoint);
				throw new Error("GUEST_UPLOAD_COMPLETION_FAILED");
			},
		);
		callback<(event: { preventDefault: () => void }) => void>(
			tree,
			"form",
			"onSubmit",
		)({ preventDefault: vi.fn() });
		await vi.waitFor(() =>
			expect(visibleText(renderWorkspace())).toContain("errors.reviewUnknown"),
		);
		expect(visibleText(renderWorkspace())).toContain("actions.retrySubmission");
		expect(harness.upload).toHaveBeenCalledOnce();
		callback<(token: string) => void>(renderWorkspace(), Turnstile, "onToken")("token-two");
		tree = renderWorkspace();
		harness.upload.mockRejectedValueOnce(new Error("GUEST_UPLOAD_COMPLETION_TIMEOUT"));
		callback<(event: { preventDefault: () => void }) => void>(
			tree,
			"form",
			"onSubmit",
		)({ preventDefault: vi.fn() });
		await vi.waitFor(() => expect(harness.upload).toHaveBeenCalledTimes(2));
		expect(harness.upload.mock.calls[1]![0]).toMatchObject({ checkpoint });
	});

	it.each(["GUEST_UPLOAD_RATE_LIMITED", "GUEST_UPLOAD_PREPARATION_FAILED"])(
		"keeps %s visible when verification supplies the next token",
		async (failure) => {
			let tree = await readyWorkspace();
			callback<(token: string) => void>(tree, Turnstile, "onToken")("token-one");
			tree = renderWorkspace();
			harness.prepare.mockRejectedValueOnce(new Error(failure));
			callback<(event: { preventDefault: () => void }) => void>(
				tree,
				"form",
				"onSubmit",
			)({
				preventDefault: vi.fn(),
			});
			const errorKey =
				failure === "GUEST_UPLOAD_RATE_LIMITED" ? "errors.rateLimit" : "errors.upload";
			await vi.waitFor(() => expect(visibleText(renderWorkspace())).toContain(errorKey));
			expect(visibleText(renderWorkspace()).includes("actions.signInBonus")).toBe(
				failure === "GUEST_UPLOAD_RATE_LIMITED",
			);

			tree = renderWorkspace();
			callback<(token: string) => void>(tree, Turnstile, "onToken")("token-two");
			expect(visibleText(renderWorkspace())).toContain(errorKey);
			expect(harness.upload).not.toHaveBeenCalled();
			expect(harness.prepare).toHaveBeenCalledWith(
				expect.objectContaining({
					file: source,
					productKey: product.key,
					turnstileToken: "token-one",
				}),
			);
		},
	);

	it.each([
		["GUEST_UPLOAD_RATE_LIMITED", "capacity"],
		["GUEST_UPLOAD_PREPARATION_FAILED", "unavailable"],
		["GUEST_UPLOAD_SESSION_EXPIRED", "expired"],
		["unclassified exception", "unknown"],
	])("reports background upload %s as %s without recording the error", async (code, reason) => {
		const tree = await readyWorkspace();
		harness.prepare.mockRejectedValueOnce(new Error(code));
		callback<(token: string) => void>(tree, Turnstile, "onToken")("token-one");
		renderWorkspace();
		harness.preparationEffect?.();

		await vi.waitFor(() => {
			const failures = harness.journey.mock.calls
				.map(([event]) => event)
				.filter((event) => event.stage === "upload_failed");
			expect(failures).toEqual([{ stage: "upload_failed", reason, draftRef: expect.any(String) }]);
		});
		expect(harness.upload).not.toHaveBeenCalled();
	});

	it.each([
		[false, "GUEST_UPLOAD_INVALID_IMAGE"],
		[true, "GUEST_UPLOAD_INVALID_IMAGE"],
		[false, "GUEST_UPLOAD_SESSION_EXPIRED"],
		[true, "GUEST_UPLOAD_SESSION_EXPIRED"],
		[false, "GUEST_UPLOAD_REQUEST_CONFLICT"],
		[true, "GUEST_UPLOAD_REQUEST_CONFLICT"],
	] as const)(
		"offers a new selection without resubmitting (background: %s, error: %s)",
		async (background, code) => {
			const ready = await readyWorkspace();
			callback<(token: string) => void>(ready, Turnstile, "onToken")("token-one");
			callback<(event: { target: { value: string } }) => void>(
				renderWorkspace(),
				Textarea,
				"onChange",
			)({ target: { value: "Keep the edit instruction" } });
			renderWorkspace();
			const press = () =>
				callback<(event: { preventDefault: () => void }) => void>(
					renderWorkspace(),
					"form",
					"onSubmit",
				)({ preventDefault: vi.fn() });
			harness.prepare.mockRejectedValueOnce(new Error(code));
			if (background) harness.preparationEffect?.();
			else press();
			await vi.waitFor(() =>
				expect(visibleText(renderWorkspace())).toContain("errors.referenceExpired"),
			);
			const action = findElement(
				renderWorkspace(),
				Button,
				(props) => props["data-test"] === "landing-generate",
			);
			expect(action?.props).toMatchObject({ type: "button", disabled: false });
			expect(visibleText(action)).toBe("replaceImage");
			expect(visibleText(renderWorkspace())).not.toContain("errors.contentRejected");
			expect(findElement(renderWorkspace(), Textarea)?.props.value).toBe(
				"Keep the edit instruction",
			);
			press();
			expect(harness.prepare).toHaveBeenCalledOnce();
			expect(harness.upload).not.toHaveBeenCalled();
		},
	);
	it("keeps the upload limit explanation when the refreshed widget fails", async () => {
		let tree = await readyWorkspace();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("token-one");
		tree = renderWorkspace();
		harness.prepare.mockRejectedValueOnce(new Error("GUEST_UPLOAD_RATE_LIMITED"));
		callback<(event: { preventDefault: () => void }) => void>(
			tree,
			"form",
			"onSubmit",
		)({
			preventDefault: vi.fn(),
		});
		await vi.waitFor(() => expect(visibleText(renderWorkspace())).toContain("errors.rateLimit"));
		callback<() => void>(renderWorkspace(), Turnstile, "onError")();
		tree = renderWorkspace();
		expect(visibleText(tree)).toContain("errors.rateLimit");
		callback<(token: string) => void>(tree, Turnstile, "onToken")("token-two");
		expect(visibleText(renderWorkspace())).toContain("errors.rateLimit");
	});
	it("saves the prompt for ordinary header sign-in and leaves empty edits alone", async () => {
		const assign = vi.fn();
		vi.stubGlobal("window", {
			location: {
				assign,
				origin: "https://app.ezpic.test",
				href: "https://app.ezpic.test/",
				pathname: "/",
				search: "",
			},
			history: { replaceState: vi.fn() },
		});
		callback<(key: string) => void>(
			renderWorkspace(false),
			harness.modelSelector,
			"onChange",
		)(product.key);
		const edit = callback<(event: { target: { value: string } }) => void>(
			renderWorkspace(false),
			Textarea,
			"onChange",
		);
		edit({ target: { value: "" } });
		renderWorkspace(false);
		expect(harness.toolSignIn.mock.calls.at(-1)![0]).toBeNull();
		edit({ target: { value: "Keep my new prompt" } });
		renderWorkspace(false);
		harness.toolSignIn.mock.calls.at(-1)![0]();
		await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
		expect(harness.saveAuthDraft).toHaveBeenCalledWith(
			expect.objectContaining({
				values: expect.objectContaining({ prompt: "Keep my new prompt" }),
			}),
		);
		expect(assign.mock.calls[0]![0]).not.toContain("prompt");
	});
	it("lets text sign-in continue with a saved draft when session storage and history are blocked", async () => {
		const assign = vi.fn();
		vi.stubGlobal("window", {
			location: {
				assign,
				origin: "https://app.ezpic.test",
				href: "https://app.ezpic.test/",
				pathname: "/",
				search: "",
			},
			get sessionStorage() {
				throw new Error("blocked storage");
			},
			history: {
				replaceState: () => {
					throw new Error("blocked history");
				},
			},
		});
		submitText();
		await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
		const destination = new URL(assign.mock.calls[0]![0], "https://app.ezpic.test");
		expect(destination.pathname).toBe("/login");
		expect(destination.searchParams.get("redirectTo")).toBe(
			"/create?resume=text&model=image-nano-banana-2-lite&authDraft=10000000-0000-4000-8000-000000000001",
		);
		expect(harness.saveAuthDraft).toHaveBeenCalledWith(
			expect.objectContaining({
				file: null,
				values: expect.objectContaining({ prompt: "Preserve this guest edit" }),
			}),
		);
	});
	it("keeps an unsaved edit open and offers copy, safe new-tab sign-in and retry", async () => {
		const assign = vi.fn();
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		vi.stubGlobal("window", {
			location: {
				assign,
				origin: "https://app.ezpic.test",
				href: "https://app.ezpic.test/",
				pathname: "/",
				search: "",
			},
			history: { replaceState: vi.fn() },
		});
		harness.saveAuthDraft.mockResolvedValueOnce(null);
		submitText();
		await vi.waitFor(() =>
			expect(visibleText(renderWorkspace(false))).toContain("draftRecovery.unsaved"),
		);
		const failure = renderWorkspace(false);
		expect(assign).not.toHaveBeenCalled();
		expect(findElement(failure, Textarea)?.props.value).toBe("Preserve this guest edit");
		expect(findTextElement(failure, "draftRecovery.newTab")?.props).toMatchObject({
			href: "/login?redirectTo=%2Fcreate",
			target: "_blank",
			rel: "noopener noreferrer",
		});
		const copy = findTextElement(failure, "draftRecovery.copy");
		if (typeof copy?.props.onClick !== "function") throw new Error("Missing copy prompt action");
		await copy.props.onClick();
		expect(writeText).toHaveBeenCalledWith("Preserve this guest edit");
		expect(visibleText(renderWorkspace(false))).toContain("draftRecovery.copied");
		const retry = findTextElement(failure, "draftRecovery.retry");
		if (typeof retry?.props.onClick !== "function") throw new Error("Missing draft retry action");
		retry.props.onClick();
		await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
		expect(harness.saveAuthDraft).toHaveBeenCalledTimes(2);
		expect(visibleText(renderWorkspace(false))).not.toContain("draftRecovery.unsaved");
	});
	it("saves the guest prompt and model before the upload-limit sign-in action redirects", async () => {
		const values = new Map<string, string>();
		const storage = {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
			removeItem: (key: string) => values.delete(key),
		};
		const assign = vi.fn();
		vi.stubGlobal("window", {
			location: {
				origin: "https://app.ezpic.test",
				href: "https://app.ezpic.test/",
				pathname: "/",
				search: "",
				assign,
			},
			history: { state: null, replaceState: vi.fn() },
		});
		vi.stubGlobal("sessionStorage", storage);
		let tree = await readyWorkspace();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("token-one");
		tree = renderWorkspace();
		harness.prepare.mockRejectedValueOnce(new Error("GUEST_UPLOAD_RATE_LIMITED"));
		callback<(event: { preventDefault: () => void }) => void>(
			tree,
			"form",
			"onSubmit",
		)({ preventDefault: vi.fn() });
		await vi.waitFor(() => expect(visibleText(renderWorkspace())).toContain("actions.signInBonus"));
		const action = findTextElement(renderWorkspace(), "actions.signInBonus");
		if (!action) throw new Error("Sign-in action was not rendered");
		expect(action.props.onClick).toBeTypeOf("function");
		(action.props.onClick as () => void)();
		await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
		const destination = new URL(assign.mock.calls[0]![0], "https://app.ezpic.test");
		expect(destination.pathname).toBe("/login");
		expect(destination.searchParams.get("redirectTo")).toContain(
			"authDraft=10000000-0000-4000-8000-000000000001",
		);
		expect(harness.saveAuthDraft).toHaveBeenCalledWith(
			expect.objectContaining({
				file: source,
				values: {
					productKey: product.key,
					prompt: "Preserve this guest edit",
					sourceAssetId: "",
					skuKey: "nano-banana-2-lite-1k",
					aspectRatio: "auto",
				},
			}),
		);
		expect(harness.upload).not.toHaveBeenCalled();
	});

	it("clears a verification error when a fresh token arrives", async () => {
		let tree = await readyWorkspace();
		callback<() => void>(tree, Turnstile, "onError")();
		tree = renderWorkspace();
		expect(visibleText(tree)).toContain("errors.turnstile");
		const retryKey = findElement(tree, Turnstile)?.props.resetKey;
		callback<() => void>(tree, Turnstile, "onError")();
		tree = renderWorkspace();
		expect(findElement(tree, Turnstile)?.props.resetKey).toBe(retryKey);
		const retry = findElement(tree, Button, (props) => props["data-test"] === "landing-generate");
		expect(retry?.props).toMatchObject({ type: "button", disabled: false });
		callback<() => void>(retry, Button, "onClick")();
		tree = renderWorkspace();
		expect(findElement(tree, Turnstile)?.props.resetKey).not.toBe(retryKey);
		expect(harness.prepare).not.toHaveBeenCalled();
		callback<(token: string) => void>(tree, Turnstile, "onToken")("fresh-token");
		expect(visibleText(renderWorkspace())).not.toContain("errors.turnstile");
	});
});

function choosePhoto(tree: ReactNode, file?: File) {
	callback<(event: { target: { files: File[]; value: string } }) => void>(
		tree,
		"input",
		"onChange",
	)({ target: { files: file ? [file] : [], value: "" } });
}

async function waitForPickedPhoto() {
	await vi.waitFor(() =>
		expect(findElement(renderWorkspace(false), "section")?.props["data-source-selected"]).toBe(
			true,
		),
	);
}

function submitText() {
	callback<(key: string) => void>(
		renderWorkspace(false),
		harness.modelSelector,
		"onChange",
	)(product.key);
	callback<(event: { preventDefault: () => void }) => void>(
		renderWorkspace(false),
		"form",
		"onSubmit",
	)({
		preventDefault: vi.fn(),
	});
}

function removePhoto(tree: ReactNode) {
	const button = findElement(tree, "button", (props) => props["aria-label"] === "removeImage");
	if (typeof button?.props.onClick !== "function") throw new Error("Missing remove-photo control");
	button.props.onClick();
}

async function readyWorkspace() {
	void renderWorkspace();
	harness.initialFileEffect?.();
	await vi.waitFor(() =>
		expect(findElement(renderWorkspace(), harness.modelSelector)?.props.products).toHaveLength(
			harness.effectEditor ? 2 : 1,
		),
	);
	await vi.waitFor(() =>
		expect(findElement(renderWorkspace(), "section")?.props["data-source-selected"]).toBe(true),
	);
	const tree = renderWorkspace();
	if (!harness.effectEditor)
		callback<(key: string) => void>(tree, harness.modelSelector, "onChange")(product.key);
	return renderWorkspace();
}

function setupPaidTemplate() {
	const premium = { key: "image-nano-banana-2" };
	harness.effectEditor = {
		effect: { id: "sheru-bhai-ai-photo", generationAccess: "paid" },
		selectedPreset: {
			id: "with-sheru",
			productKey: "image-nano-banana-2",
			parameters: { skuKey: "nano-banana-2-1k", aspectRatio: "4:5" },
			inputRequirement: "required",
		},
		getReturnPath: () => "/blog/sheru-bhai-ai-photo?preset=with-sheru",
		getAnalyticsContext: () => undefined,
		guestDraft,
	} as unknown as NonNullable<typeof harness.effectEditor>;
	harness.getCapability.mockResolvedValue(withProducts(product.key, premium.key));
	const entries = new Map<string, string>();
	vi.stubGlobal("window", {
		sessionStorage: {
			getItem: (key: string) => entries.get(key) ?? null,
			setItem: (key: string, value: string) => entries.set(key, value),
			removeItem: (key: string) => entries.delete(key),
		},
		requestAnimationFrame: (callback: () => void) => callback(),
	});
	vi.stubGlobal("document", {});
	vi.stubGlobal("requestAnimationFrame", (callback: () => void) => callback());
	return premium;
}

function renderWorkspace(withSource = true): ReactElement {
	harness.cursor = 0;
	harness.refCursor = 0;
	const wrapper = LandingGenerator({ initialFile: withSource ? source : undefined });
	const Workspace = wrapper.type as (props: typeof wrapper.props) => ReactElement;
	return Workspace(wrapper.props);
}

function findElement(
	node: ReactNode,
	type: unknown,
	match: (props: Record<string, unknown>) => boolean = () => true,
): ReactElement<Record<string, unknown>> | undefined {
	if (!isValidElement<Record<string, unknown>>(node)) return undefined;
	if (node.type === type && match(node.props)) return node;
	return React.Children.toArray(node.props.children as ReactNode)
		.map((child) => findElement(child, type, match))
		.find(Boolean);
}

function callback<T extends (...arguments_: never[]) => unknown>(
	tree: ReactNode,
	type: unknown,
	name: string,
): T {
	const handler = findElement(tree, type)?.props[name];
	expect(handler).toBeTypeOf("function");
	return handler as T;
}

function visibleText(node: ReactNode): string {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (!isValidElement<Record<string, unknown>>(node)) return "";
	return React.Children.toArray(node.props.children as ReactNode)
		.map(visibleText)
		.join(" ");
}

function findTextElement(
	node: ReactNode,
	text: string,
): ReactElement<Record<string, unknown>> | undefined {
	if (!isValidElement<Record<string, unknown>>(node)) return undefined;
	if (node.props.children === text) return node;
	return React.Children.toArray(node.props.children as ReactNode)
		.map((child) => findTextElement(child, text))
		.find(Boolean);
}
