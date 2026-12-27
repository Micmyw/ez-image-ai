"use client";

import { hasAuthDraftPointer } from "@auth/lib/auth-draft-pointer";
import { config } from "@config";
import { ComposerHeader } from "@media/components/editor/ComposerHeader";
import { PhotoStarters } from "@media/components/editor/PhotoStarters";
import { PromptIdeas } from "@media/components/editor/PromptIdeas";
import { ImageModelSelector } from "@media/components/ImageModelSelector";
import {
	ImageOutputSettings,
	type ImageOutputSettingsLabels,
} from "@media/components/ImageOutputSettings";
import type { InlineGuestDraft } from "@media/hooks/use-guest-trial";
import {
	replaceImageModelInUrl,
	useModelNavigation,
	useRequestedImageModel,
	useRequestedImageOutputFormat,
} from "@media/hooks/use-model-navigation";
import { isEditorProductKey } from "@media/lib/editor-recovery";
import { observeGenerationNsfwRejection } from "@media/lib/generation-nsfw-observation";
import { imageCatalog } from "@media/lib/image-catalog";

import "@media/components/editor/generation-composer.css";
import {
	constrainImageSpecMatrixToOutputFormat,
	constrainImageSpecMatrixToRaster,
	type ImageSpecControlChangeKey,
	type ImageSpecControlValues,
	resolveImageSpecControlValues,
} from "@media/lib/image-sku-selection";
import { IMAGE_FILE_ACCEPT, imageSelectionError } from "@media/lib/image-upload-formats";
import {
	isPaidTemplateSelection,
	paidTemplateSpecMatrix,
} from "@media/lib/paid-template-selection";
import { photoStarters, supportsPhotoStarters } from "@media/lib/photo-starters";
import { useToolComposer } from "@media/lib/tool-composer-context";
import { useToolPrompt, useToolPromptBinding } from "@media/lib/tool-prompt-context";
import { imageToolReturnHref, REFERENCE_EDITOR_PATH } from "@media/lib/tool-return-path";
import { PaidTemplateDialog } from "@payments/components/PaidTemplateDialog";
import {
	savePaidTemplatePurchase,
	type PaidTemplatePurchase,
} from "@payments/lib/paid-template-purchase";
import {
	getImageGenerationCredits,
	getImageProductSelectionContract,
	getPlanEntitlement,
	planIncludesImageSelection,
	parseImageSelection,
} from "@repo/config/client";
import type { ImageAspectRatio, ImageSkuKey } from "@repo/config/client";
import {
	GUEST_TRIAL_MODELS,
	GUEST_UPLOAD_MAX_BYTES,
	isGuestTrialModel,
} from "@repo/config/guest-trial";
import {
	DEFAULT_REFERENCE_IMAGE_PRODUCT,
	supportsReferencePair,
} from "@repo/config/reference-image-editor";
import { Alert, AlertDescription } from "@repo/ui/components/alert";
import { Button } from "@repo/ui/components/button";
import { Textarea } from "@repo/ui/components/textarea";
import { Turnstile } from "@repo/ui/components/turnstile";
import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { FeedbackButton } from "@shared/components/FeedbackButton";
import {
	STUDIO_WORKSPACE_RESET_EVENT,
	type StudioWorkspaceResetDetail,
} from "@shared/components/studio/studio-context";
import { useCookieConsent } from "@shared/hooks/cookie-consent";
import { createJourneyReference, trackGenerationJourney } from "@shared/lib/generation-journey";
import { useQueryClient } from "@tanstack/react-query";
import {
	CoinsIcon,
	ArrowUpIcon,
	ChevronDownIcon,
	ImagePlusIcon,
	LockKeyholeIcon,
	PlusIcon,
	SparklesIcon,
	XIcon,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import dynamic from "next/dynamic";
import Image from "next/image";
import { usePathname } from "next/navigation";
import {
	type ChangeEvent,
	type DragEvent,
	type FormEvent,
	useCallback,
	useEffect,
	useEffectEvent,
	useMemo,
	useRef,
	useState,
} from "react";

import { useEffectEditor, useEffectEditorBinding } from "../../effects/lib/editor-context";
import {
	hasEffectPresetChanges,
	isEffectSelectionAvailable,
} from "../../effects/lib/editor-selection";
import { useResultReveal } from "../../media/hooks/use-result-reveal";
import {
	useGenerationMode,
	useGeneratorSignInDraft,
	useToolDraftSignIn,
} from "../../media/lib/generation-mode-context";
import { startPortraitSelection, trackPortraitAction } from "../../portrait-trends/lib/analytics";
import { ANIMAL_PATH } from "../../portrait-trends/lib/paths";
import { guestCapabilityQueryOptions, refreshGuestCapability } from "../lib/guest-capability-query";
import {
	type GuestCapabilityPresentation,
	type GuestProductKey,
	loadGuestUploadClient,
	submitGuestDraftHandoff,
	submitPreparedGuestDraft,
} from "../lib/guest-draft-client";
import { rememberInlineGuestTrial, shouldRestoreInlineGuestTrial } from "../lib/inline-guest-trial";
import {
	landingCatalogProducts,
	localizeLandingProducts,
	landingDisabledReason,
	type LandingGeneratorStage,
	resolveLandingAspectRatioSelection,
	resolveLandingProductSelection,
	resolveLandingSkuSelection,
} from "../lib/landing-generator-workflow";
import {
	LANDING_PROMPT_SELECTED_EVENT,
	listenForLandingPrompt,
	type LandingPromptSelectedDetail,
} from "../lib/prompt-selection";
import { useGuestUploadPreparation } from "../lib/use-guest-upload-preparation";
import { useShowcasePrompt } from "../lib/use-showcase-prompt";
import { ReferencePair, appendReferenceExample } from "./ReferencePair";

import dockStyles from "@media/components/editor/EditorDock.module.css";

const GUEST_TURNSTILE_SITE_KEY = process.env.NEXT_PUBLIC_GUEST_TURNSTILE_SITE_KEY ?? null;
const LOCAL_TURNSTILE_EVIDENCE = "local-guest-upload";
const textProducts = landingCatalogProducts(imageCatalog.products, "text-to-image");
const referenceProducts = landingCatalogProducts(imageCatalog.products, "image-to-image");

// Load only the static code while the picker is open. A failed import can retry on selection.
function preloadPhotoTools() {
	void loadGuestUploadClient().catch(() => undefined);
}

const loadGuestTrialWorkspace = () => import("@media/components/guest/GuestTrialWorkspace");
const GuestTrialWorkspace = dynamic(() =>
	loadGuestTrialWorkspace().then((module) => module.GuestTrialWorkspace),
);

export function LandingGenerator(
	props: {
		requireReference?: boolean;
		initialFile?: File;
	} = {},
) {
	const [reset, setReset] = useState<{ key: number; productKey?: GuestProductKey }>({ key: 0 });
	useEffect(() => {
		function resetWorkspace(event: Event) {
			const productKey = (event as CustomEvent<StudioWorkspaceResetDetail>).detail?.productKey;
			if (!isEditorProductKey(productKey)) return;
			setReset((current) => ({ key: current.key + 1, productKey }));
		}
		window.addEventListener(STUDIO_WORKSPACE_RESET_EVENT, resetWorkspace);
		return () => window.removeEventListener(STUDIO_WORKSPACE_RESET_EVENT, resetWorkspace);
	}, []);
	return (
		<LandingGeneratorWorkspace
			key={reset.key}
			{...props}
			initialProductKey={reset.productKey}
			startEmpty={reset.key > 0}
		/>
	);
}

function LandingGeneratorWorkspace({
	requireReference: referenceRequired = false,
	initialFile,
	initialProductKey,
	startEmpty = false,
}: {
	requireReference?: boolean;
	initialFile?: File;
	initialProductKey?: GuestProductKey;
	startEmpty?: boolean;
}) {
	const effectEditor = useEffectEditor();
	const workspace = useGenerationMode();
	const resultReveal = useResultReveal(workspace?.mode !== "video");
	const toolPrompt = useToolPrompt();
	const referencePair = toolPrompt?.returnPath === REFERENCE_EDITOR_PATH;
	const animalTwin = toolPrompt?.returnPath === ANIMAL_PATH;
	const [inlineGuestTrial, setInlineGuestTrial] = useState<"start" | "resume" | null>(null);
	const [inlineDraft, setInlineDraft] = useState<InlineGuestDraft>();
	useEffect(() => {
		if (
			!startEmpty &&
			!referencePair &&
			!new URLSearchParams(window.location.search).has("authDraft") &&
			shouldRestoreInlineGuestTrial()
		) {
			// Resuming the editor must preserve an existing Generate click.
			setInlineGuestTrial((current) => current ?? "resume");
		}
	}, [startEmpty, referencePair]);
	async function saveSignInDraft(destination: URL) {
		if (!selectedProduct || !selectedSku || (!prompt.trim() && !file && !referenceFile)) return;
		const automaticPhotoPrompt =
			file && promptOwner.current === "automatic" && prompt === photoStarters[0].prompt;
		const original = sourceFileRef.current ?? file;
		destination.searchParams.set("model", selectedProduct.key);
		const { saveAuthDraft, applyAuthDraftToDestination } =
			await import("@auth/lib/auth-draft-storage");
		const saved = await saveAuthDraft({
			file: original,
			...(automaticPhotoPrompt ? { automaticPhotoPrompt: true as const } : {}),
			...(referencePair ? { referenceFile } : {}),
			values: {
				productKey: selectedProduct.key,
				prompt,
				sourceAssetId: "",
				skuKey: selectedSku.skuKey,
				aspectRatio,
				...controlValues,
			},
			returnPath: `${destination.pathname}${destination.search}`,
			originPath: `${window.location.pathname}${window.location.search}`,
			sourceOwnerId: null,
			parentJobId: null,
		});
		if (!saved) throw new Error("IMAGE_DRAFT_STORAGE_UNAVAILABLE");
		void trackGenerationJourney({
			stage: "draft_saved",
			draftRef: saved.id,
			actionRef: journeyAction.current?.id,
		});
		applyAuthDraftToDestination(destination, saved.id);
		try {
			const origin = new URL(window.location.href);
			applyAuthDraftToDestination(origin, saved.id);
			window.history.replaceState(window.history.state, "", `${origin.pathname}${origin.search}`);
		} catch {
			// The saved ID is already in the login destination. Browser history is optional.
		}
	}
	useGeneratorSignInDraft(saveSignInDraft);
	const isEffectEditor = Boolean(effectEditor);
	const effectPreset = effectEditor?.selectedPreset;
	const effect = effectEditor?.effect;
	const guestDraft = effectEditor?.guestDraft;

	const [reviewLook, setReviewLook] = useState(false);
	const presetOnly = toolPrompt?.presetOnly === true;
	const paidTemplate =
		effect?.generationAccess === "paid" || toolPrompt?.generationAccess === "paid";
	// Only delay speculative work. A fresh capability still controls every
	// ordinary selection, and paid handoffs always prepare the upload.
	const { deferGuestUpload } = useCookieConsent();
	const deferPreparation = deferGuestUpload && !paidTemplate;
	const purchaseEffectId = effect?.id ?? toolPrompt?.returnPath;
	const purchasePresetId = effectPreset?.id ?? "paid-tool-v1";
	const [paidDialogOpen, setPaidDialogOpen] = useState(false);
	useEffect(() => {
		if (workspace?.mode === "video") setPaidDialogOpen(false);
	}, [workspace?.mode]);
	const effects = useTranslations("effects.editor");
	const toolComposer = useToolComposer();
	const isToolComposer = Boolean(toolComposer);
	const supportsStarters =
		supportsPhotoStarters(usePathname(), useLocale()) &&
		!isToolComposer &&
		!toolPrompt &&
		!isEffectEditor;
	const referenceSuspended = toolPrompt?.suspendReference === true;
	const rasterOnly = toolPrompt?.rasterOnly === true;
	const lockAspectRatio = toolPrompt?.lockAspectRatio === true;
	const screenCopy = useTranslations("christmas");
	const requireReference =
		!referenceSuspended &&
		(referenceRequired ||
			toolPrompt?.requireReference === true ||
			effectPreset?.inputRequirement === "required");
	const queryClient = useQueryClient();
	const examplePrompt = useShowcasePrompt();
	const photoPrompts = useTranslations("home.quickStartPrompts");
	const photoStyles = useTranslations("studio.photoStyles");
	const t = useTranslations("home.generator");
	const tCreate = useTranslations("media.create");
	const studio = useTranslations("studio");
	const composer = useTranslations("studio.composer");
	const imageToImage = useTranslations("imageToImage");
	const referenceLabel = referencePair
		? "Main photo · required"
		: requireReference
			? (toolPrompt?.photoLabel ?? imageToImage("referenceLabel"))
			: t("reference");
	const uploadLabel = requireReference ? referenceLabel : `${referenceLabel}: ${t("uploadLabel")}`;
	const generatorRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const promptRef = useRef<HTMLTextAreaElement>(null);
	const floatingPromptRef = useRef<HTMLTextAreaElement>(null);
	const floatingExpandRef = useRef<HTMLButtonElement>(null);
	const floatingDockRef = useRef<HTMLElement>(null);
	const [guestAvailability, setGuestAvailability] = useState<
		GuestCapabilityPresentation | "checking" | "failed"
	>("checking");
	const [textDraftError, setTextDraftError] = useState(false);
	const [draftFailure, setDraftFailure] = useState<"signIn" | "restore" | null>(null);
	const [copyStatus, setCopyStatus] = useState<"copied" | "manual" | null>(null);
	const [restoreAttempt, setRestoreAttempt] = useState(0);
	const requestedModel = useRequestedImageModel();
	const outputFormatFromUrl = useRequestedImageOutputFormat();
	const requestedOutputFormat = rasterOnly ? undefined : outputFormatFromUrl;
	const [selectedProductKey, setSelectedProductKey] = useState<GuestProductKey | null>(
		effectPreset?.productKey ??
			initialProductKey ??
			(requestedModel &&
			isEditorProductKey(requestedModel) &&
			(!referencePair || supportsReferencePair(requestedModel))
				? requestedModel
				: referencePair
					? DEFAULT_REFERENCE_IMAGE_PRODUCT
					: null),
	);
	const selectionSource = useRef<"implicit" | "explicit">(
		effectPreset || initialProductKey || requestedModel || requestedOutputFormat
			? "explicit"
			: "implicit",
	);
	const [selectedSkuKey, setSelectedSkuKey] = useState<ImageSkuKey | null>(
		effectPreset?.parameters.skuKey ?? null,
	);
	const secondInput = useRef<HTMLInputElement>(null);
	const [referenceFile, setReferenceFile] = useState<File | null>(null);
	const [referenceError, setReferenceError] = useState<string>();
	const [referencePreview, setReferencePreview] = useState<string>();
	const [resumeSignIn, setResumeSignIn] = useState(false);
	const [referencePreparing, setReferencePreparing] = useState(false);
	const referenceRevision = useRef(0);
	const chooseReferenceRef = useRef<(file: File | null) => void>(() => {});
	useEffect(() => {
		if (!referenceFile) return;
		const preview = URL.createObjectURL(referenceFile);
		setReferencePreview(preview);
		return () => URL.revokeObjectURL(preview);
	}, [referenceFile]);
	const [retainedFile, setFile] = useState<File | null>(null);
	const [preparingFile, setPreparingFile] = useState(false);
	const file = referenceSuspended ? null : retainedFile;
	const hasSelection = Boolean(file) || (preparingFile && !referenceSuspended);
	const [rejectedReference, setRejectedReference] = useState<{
		file: File;
		reason: "adult" | "policy" | "invalidUpload";
	} | null>(null);
	const mustReplaceReference = file !== null && file === rejectedReference?.file;
	const portraitOnPick = useRef(false);
	const openReferencePicker = useCallback((portrait = false) => {
		const input = inputRef.current;
		if (!input) return;
		portraitOnPick.current = portrait;
		input.oncancel = () => {
			portraitOnPick.current = false;
		};
		input.click();
	}, []);
	const sourceFileRef = useRef<File | null>(startEmpty ? null : (initialFile ?? null));
	const draftInteractionRevision = useRef(0);
	const authDraftRestored = useRef(false);
	const [fileError, setFileError] = useState<string>();
	const [previewUrl, setPreviewUrl] = useState<string>();
	useEffect(() => {
		if (!initialFile || startEmpty || fileSelectionRevision.current) return;
		void chooseFileRef.current(initialFile, false);
	}, [initialFile, startEmpty]);
	const [editablePrompt, writePrompt] = useState(
		effectPreset?.prompt ?? toolPrompt?.initialPrompt ?? (startEmpty ? "" : examplePrompt),
	);
	// A cleared or restored instruction is intentional, even while a photo is decoding.
	const promptOwner = useRef<"empty" | "automatic" | "user">(editablePrompt ? "user" : "empty");
	const setPrompt = useCallback((value: string) => {
		promptOwner.current = "user";
		writePrompt(value);
	}, []);
	function removeAutomaticPrompt() {
		if (promptOwner.current !== "automatic") return;
		promptOwner.current = "empty";
		writePrompt("");
	}
	const prompt = presetOnly ? toolPrompt.initialPrompt : editablePrompt;
	useEffect(() => setCopyStatus(null), [prompt]);
	const [editableRatio, setAspectRatio] = useState<ImageAspectRatio>(
		effectPreset?.parameters.aspectRatio ??
			toolPrompt?.initialAspectRatio ??
			(requestedOutputFormat === "gif" ? "1:1" : "auto"),
	);
	const aspectRatio =
		presetOnly && lockAspectRatio
			? (toolPrompt.initialAspectRatio ?? editableRatio)
			: editableRatio;
	const [controlValues, setControlValues] = useState<ImageSpecControlValues>({
		outputFormat: effectPreset?.parameters.outputFormat ?? requestedOutputFormat,
		background: effectPreset?.parameters.background,
	});
	const [effectDraftReady, setEffectDraftReady] = useState(false);
	const [reselectReference, setReselectReference] = useState(false);
	const effectDraftInitialized = useRef(false);
	const [submissionIssue, setSubmitError] = useState<
		| "turnstile"
		| "upload"
		| "rateLimit"
		| "reviewRequired"
		| "safetyUnavailable"
		| "reviewPending"
		| "reviewUnknown"
		| "claimPending"
		| "referenceExpired"
		| "previousUploadPending"
		| "browserCookie"
	>();
	const [operationStage, setStage] = useState<LandingGeneratorStage>("ready");
	const usesUpload = hasSelection || requireReference;
	const capability = typeof guestAvailability === "string" ? null : guestAvailability;
	const disabledProducts = capability?.disabledProducts;
	const uploadProducts = useMemo(
		() =>
			disabledProducts?.length
				? referenceProducts.filter((product) => !disabledProducts.includes(product.key))
				: referenceProducts,
		[disabledProducts],
	);
	const availabilityStatus =
		(preparingFile || referencePreparing) && !referenceSuspended
			? "checking"
			: !referencePair && file && typeof guestAvailability === "string"
				? guestAvailability
				: "ready";
	const stage =
		(operationStage === "ready" || operationStage === "failed") && availabilityStatus !== "ready"
			? availabilityStatus
			: operationStage;
	const [isDragging, setIsDragging] = useState(false);
	const [isDockVisible, setIsDockVisible] = useState(false);
	const [isDockExpanded, setIsDockExpanded] = useState(false);
	const [turnstileToken, setTurnstileToken] = useState<string | null>(
		GUEST_TURNSTILE_SITE_KEY ? "" : LOCAL_TURNSTILE_EVIDENCE,
	);
	const [turnstileResetKey, setTurnstileResetKey] = useState(0);
	const [generationProof, setGenerationProof] = useState<{ file: File; token: string }>();
	const uploadAttemptKey = useRef<string | null>(null);
	const submissionInFlight = useRef(false);
	const fileSelectionRevision = useRef(0);
	const chooseFileRef = useRef<(file: File, suggest?: boolean) => Promise<boolean>>(
		async () => false,
	);
	const attachSourceInput = useCallback((input: HTMLInputElement | null) => {
		inputRef.current = input;
		if (!input) return;
		// Before hydration the native picker covers the upload button. Consume its
		// selection once, through the same checks as a later change event.
		input.dataset.ready = "";
		const picked = input.files?.[0];
		if (input.multiple && input.files?.[1]) chooseReferenceRef.current(input.files[1]);
		if (picked) {
			input.value = "";
			void chooseFileRef.current(picked);
		}
	}, []);
	const journeyDraftRef = useRef<string | undefined>(undefined);
	const journeyAction = useRef<{ fingerprint: string; id?: string; startedAt: number } | null>(
		null,
	);
	const uploadStartedAt = useRef<number | null>(null);
	useEffect(() => {
		if (startEmpty || authDraftRestored.current || draftInteractionRevision.current) return;
		authDraftRestored.current = true;
		const destination = new URL(window.location.href);
		const ids = destination.searchParams.getAll("authDraft");
		if (ids.length > 1) {
			setDraftFailure("restore");
			return;
		}
		const id = ids[0] ?? null;
		if (!id && !hasAuthDraftPointer()) return;
		const revision = draftInteractionRevision.current;
		let active = true;
		let finished = false;
		void import("@auth/lib/auth-draft-storage")
			.then(async ({ readAuthDraft }) => {
				const saved = await readAuthDraft({
					id,
					ownerId: null,
					returnPath: `${destination.pathname}${destination.search}`,
				});
				if (!active) return;
				finished = true;
				if (revision !== draftInteractionRevision.current) return;
				if (!saved) {
					if (id) {
						setDraftFailure("restore");
						void trackGenerationJourney({ stage: "draft_restore_failed", reason: "unavailable" });
					}
					return;
				}
				const values = saved.values;
				if (
					paidTemplate &&
					!isPaidTemplateSelection({ productKey: values.productKey, skuKey: values.skuKey })
				) {
					setPrompt(values.prompt);
					setAspectRatio(values.aspectRatio);
					if (saved.file) await chooseFileRef.current(saved.file, false);
					return;
				}
				selectionSource.current = "explicit";
				setSelectedProductKey(values.productKey);
				setSelectedSkuKey(values.skuKey);
				setPrompt(values.prompt);
				if (saved.file && saved.automaticPhotoPrompt && values.prompt === photoStarters[0].prompt)
					promptOwner.current = "automatic";
				setAspectRatio(values.aspectRatio);
				setControlValues({
					outputFormat: values.outputFormat,
					background: values.background,
					frameCount: values.frameCount,
					frameDurationMs: values.frameDurationMs,
				});
				if (referencePair && saved.referenceFile) chooseReferenceRef.current(saved.referenceFile);
				const restored = !saved.file || (await chooseFileRef.current(saved.file, false));
				if (restored) void trackGenerationJourney({ stage: "draft_restored", draftRef: saved.id });
			})
			.catch(() => {
				if (active && revision === draftInteractionRevision.current) {
					finished = true;
					if (id) setDraftFailure("restore");
				}
			});
		return () => {
			active = false;
			if (!finished) authDraftRestored.current = false;
		};
	}, [startEmpty, paidTemplate, referencePair, restoreAttempt, setPrompt]);

	useEffect(() => {
		if (!isEffectEditor)
			void trackBrowserGrowthEvent(
				{ name: "landing_viewed", properties: { status: "viewed" } },
				{ dedupeKey: "landing" },
			);
	}, [isEffectEditor]);

	useEffect(() => {
		if (!guestDraft || !effect || !effectPreset || effectDraftInitialized.current) return;
		effectDraftInitialized.current = true;
		try {
			const saved = guestDraft.readEffectGuestDraft(window.sessionStorage, effect, effectPreset);
			if (saved) {
				selectionSource.current = "explicit";
				setPrompt(saved.values.prompt);
				const valid = !paidTemplate || isPaidTemplateSelection(saved.values);
				setSelectedProductKey(valid ? saved.values.productKey : effectPreset.productKey);
				setSelectedSkuKey(valid ? saved.values.skuKey : effectPreset.parameters.skuKey);
				setAspectRatio(saved.values.aspectRatio);
				setControlValues({
					outputFormat: saved.values.outputFormat,
					background: saved.values.background,
					frameCount: saved.values.frameCount,
					frameDurationMs: saved.values.frameDurationMs,
				});
				setReselectReference(saved.hadReference);
			}
		} catch {
			setTextDraftError(true);
		}
		setEffectDraftReady(true);
	}, [guestDraft, effect, effectPreset, paidTemplate, setPrompt]);
	useEffect(() => {
		if (
			!guestDraft ||
			!effect ||
			!effectPreset ||
			!effectDraftReady ||
			!selectedProductKey ||
			!selectedSkuKey
		)
			return;
		try {
			const saved = guestDraft.saveEffectGuestDraft(
				window.sessionStorage,
				effect,
				effectPreset,
				{
					productKey: selectedProductKey,
					skuKey: selectedSkuKey,
					prompt,
					aspectRatio,
					...controlValues,
				},
				Boolean(file) || reselectReference,
			);
			if (!saved) setTextDraftError(true);
		} catch {
			setTextDraftError(true);
		}
	}, [
		effect,
		effectPreset,
		guestDraft,
		effectDraftReady,
		selectedProductKey,
		selectedSkuKey,
		prompt,
		aspectRatio,
		controlValues,
		file,
		reselectReference,
	]);

	useEffect(() => {
		if (isEffectEditor || isToolComposer || presetOnly || referencePair) return;
		const generator = generatorRef.current;
		if (!generator) return;
		const page = generator.closest(".studio-home, [data-image-to-image-page]");
		const pageEnd = page?.querySelector("[data-editor-end]");
		const examples = [...(page?.querySelectorAll("[data-editor-dock-clear]") ?? [])];

		const observer = new IntersectionObserver(
			() => {
				const hasPassedEditor = generator.getBoundingClientRect().bottom <= 72;
				const beforePageEnd = !pageEnd || pageEnd.getBoundingClientRect().top >= window.innerHeight;
				const dockContainsFocus =
					floatingDockRef.current?.contains(document.activeElement) ?? false;
				const readingExamples = examples.some((example) => {
					const rect = example.getBoundingClientRect();
					return rect.bottom > 72 && rect.top < window.innerHeight;
				});
				setIsDockVisible(
					hasPassedEditor && beforePageEnd && (!readingExamples || dockContainsFocus),
				);
				if (!hasPassedEditor || !beforePageEnd) {
					setIsDockExpanded(false);
					if (dockContainsFocus && !hasPassedEditor) {
						requestAnimationFrame(() => promptRef.current?.focus({ preventScroll: true }));
					}
				}
			},
			{ rootMargin: "-72px 0px 0px", threshold: 0 },
		);
		observer.observe(generator);
		if (pageEnd) observer.observe(pageEnd);
		for (const example of examples) observer.observe(example);

		return () => observer.disconnect();
	}, [isEffectEditor, isToolComposer, presetOnly, referencePair]);

	useEffect(() => {
		if (!isDockExpanded) return;

		const frame = requestAnimationFrame(() => {
			floatingPromptRef.current?.focus();
		});
		function collapseOnEscape(event: KeyboardEvent) {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			setIsDockExpanded(false);
			requestAnimationFrame(() => floatingExpandRef.current?.focus());
		}
		document.addEventListener("keydown", collapseOnEscape);

		return () => {
			cancelAnimationFrame(frame);
			document.removeEventListener("keydown", collapseOnEscape);
		};
	}, [isDockExpanded]);

	useEffect(() => {
		if (presetOnly) return;
		function selectExamplePrompt(event: Event) {
			const detail = (event as CustomEvent<LandingPromptSelectedDetail>).detail;
			if (!detail?.prompt.trim()) return;
			if (
				detail.photo &&
				(submissionInFlight.current || inlineGuestTrial || inputRef.current?.disabled)
			) {
				event.preventDefault();
				return;
			}
			if (detail.photo && !inputRef.current) return;
			const next = referencePair
				? appendReferenceExample(
						promptRef.current?.value ?? "",
						detail.prompt,
						promptRef.current?.maxLength ?? 10000,
					)
				: detail.prompt;
			if (next === null) return;
			event.preventDefault();
			draftInteractionRevision.current += 1;
			setPrompt(next);
			if (detail.photo && (!file || mustReplaceReference || detail.photo === "replace"))
				openReferencePicker();
			const selection = detail.selection;
			const parsed = selection && parseImageSelection(selection.productKey, selection);
			if (
				selection &&
				parsed &&
				isEditorProductKey(selection.productKey) &&
				!paidTemplate &&
				(!referencePair || supportsReferencePair(selection.productKey))
			) {
				selectionSource.current = "explicit";
				setSelectedProductKey(selection.productKey);
				setSelectedSkuKey(parsed.skuKey);
				setAspectRatio(parsed.aspectRatio);
				setControlValues({
					outputFormat: parsed.outputFormat,
					background: parsed.background,
					frameCount: parsed.frameCount,
					frameDurationMs: parsed.frameDurationMs,
				});
				replaceImageModelInUrl(selection.productKey);
			}
			setSubmitError(undefined);
			requestAnimationFrame(() => {
				if (detail.photo !== "if-empty" || !window.matchMedia("(max-width: 600px)").matches)
					promptRef.current?.focus({ preventScroll: true });
				const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
				document.getElementById("image-editor")?.scrollIntoView({
					behavior: prefersReducedMotion ? "auto" : "smooth",
					block: "start",
				});
			});
			void trackBrowserGrowthEvent(
				{ name: "example_prompt_selected", properties: { status: "selected" } },
				{ dedupeKey: "showcase-prompt" },
			);
		}

		const stop = listenForLandingPrompt(selectExamplePrompt, !inlineGuestTrial && !paidTemplate);
		const input = inputRef.current;
		const initialPrompt = input?.dataset?.showcasePrompt;
		if (input && initialPrompt) {
			delete input.dataset.showcasePrompt;
			selectExamplePrompt(
				new CustomEvent(LANDING_PROMPT_SELECTED_EVENT, { detail: { prompt: initialPrompt } }),
			);
		}
		return stop;
	}, [
		paidTemplate,
		presetOnly,
		file,
		mustReplaceReference,
		inlineGuestTrial,
		openReferencePicker,
		referencePair,
		setPrompt,
	]);

	useEffect(() => {
		const field = promptRef.current;
		if (field && field.value !== field.defaultValue) {
			draftInteractionRevision.current += 1;
			setPrompt(field.value);
		}
	}, [setPrompt]);

	useEffect(
		() => () => {
			if (previewUrl) URL.revokeObjectURL(previewUrl);
		},
		[previewUrl],
	);

	const selectedContract = getImageProductSelectionContract(selectedProductKey ?? "");
	const maximumBytes = Math.min(
		referencePair ? 25 * 1024 * 1024 : GUEST_UPLOAD_MAX_BYTES,
		selectedContract?.maximumInputBytes ?? Number.MAX_SAFE_INTEGER,
	);
	const maximumMegabytes = Math.round(maximumBytes / 1024 / 1024);

	const availableProducts = useMemo(
		() =>
			(usesUpload ? uploadProducts : textProducts)
				.filter((product) => !referencePair || supportsReferencePair(product.key))
				.map((product) =>
					rasterOnly
						? { ...product, skuMatrix: constrainImageSpecMatrixToRaster(product.skuMatrix) }
						: product,
				)
				.filter((product) => !rasterOnly || product.skuMatrix.cells.length > 0)
				.map((product) =>
					paidTemplate
						? {
								...product,
								skuMatrix: paidTemplateSpecMatrix(product.skuMatrix, product.key),
							}
						: product,
				)
				.filter((product) => !paidTemplate || product.skuMatrix.cells.length > 0),
		[usesUpload, uploadProducts, paidTemplate, rasterOnly, referencePair],
	);
	useEffect(() => {
		if (isEffectEditor || referencePair) return;
		setSelectedProductKey((current) =>
			resolveLandingProductSelection(availableProducts, current, current === requestedModel, {
				hasSource: hasSelection,
				selectionSource: selectionSource.current,
			}),
		);
	}, [availableProducts, isEffectEditor, requestedModel, hasSelection, referencePair]);
	const localizedProducts = useMemo(
		() =>
			localizeLandingProducts(
				availableProducts
					.map((product) =>
						requestedOutputFormat
							? {
									...product,
									skuMatrix: constrainImageSpecMatrixToOutputFormat(
										product.skuMatrix,
										requestedOutputFormat,
									),
								}
							: product,
					)
					.filter(
						(product) =>
							!requestedOutputFormat ||
							product.skuMatrix.cells.some((cell) =>
								cell.controls.some(
									(control) =>
										control.key === "outputFormat" &&
										control.options.some((option) => option.key === requestedOutputFormat),
								),
							),
					),
				{
					productLabel: (productKey) => tCreate(`products.${productKey}.label`),
					productDescription: (productKey) => tCreate(`products.${productKey}.description`),
					skuLabel: (skuKey) => tCreate(`skus.${skuKey}.label`),
				},
			),
		[availableProducts, tCreate, requestedOutputFormat],
	);
	const selectedProduct =
		localizedProducts.find((product) => product.key === selectedProductKey) ?? null;
	const modelOptions = localizedProducts.map((product) => ({
		...product,
		requiresUpgrade: !planIncludesImageSelection(
			getPlanEntitlement("free"),
			product.key,
			product.key === selectedProductKey
				? (selectedSkuKey ?? product.skuMatrix.defaultSkuKey)
				: product.skuMatrix.defaultSkuKey,
		),
	}));
	const selectedSku =
		selectedProduct?.skuMatrix.cells.find((cell) => cell.skuKey === selectedSkuKey) ?? null;
	const regionRequiresAccount =
		capability?.reason === "REGION_EXCLUDED" || capability?.reason === "REGION_UNVERIFIED";
	const allowanceReason = hasSelection && !paidTemplate ? capability?.reason : null;
	const accountRequired =
		referencePair ||
		regionRequiresAccount ||
		allowanceReason === "TRIAL_USED" ||
		allowanceReason === "ACCOUNT_REQUIRED";
	const selectedGuestTrial = Boolean(
		!accountRequired &&
		selectedProduct &&
		selectedSku &&
		isGuestTrialModel(selectedProduct.key, selectedSku.skuKey),
	);
	const freeAccountSelection = Boolean(
		selectedProduct &&
		planIncludesImageSelection(
			getPlanEntitlement("free"),
			selectedProduct.key,
			selectedSkuKey ?? selectedProduct.skuMatrix.defaultSkuKey,
		),
	);
	const displayedCredits = selectedSku
		? getImageGenerationCredits({ skuKey: selectedSku.skuKey, ...controlValues })
		: undefined;
	const capabilityUsable = referencePair
		? availableProducts.length > 0
		: file
			? Boolean(capability?.enabled && uploadProducts.length)
			: (usesUpload ? uploadProducts : textProducts).length > 0;
	const guestPreparation = useGuestUploadPreparation({
		file: retainedFile,
		enabled: Boolean(
			!referenceSuspended &&
			!mustReplaceReference &&
			capabilityUsable &&
			capability?.enabled &&
			(!accountRequired || paidTemplate),
		),
		capabilityVersion: capability?.version,
		uploadRetryAt: capability?.uploadRetryAt,
		productKey: selectedProduct?.key,
		maximumBytes,
		turnstileToken: turnstileToken ?? "",
		journey: { draftRef: journeyDraftRef.current },
		consumeTurnstileToken: () => {
			if (!GUEST_TURNSTILE_SITE_KEY) return `${LOCAL_TURNSTILE_EVIDENCE}-${crypto.randomUUID()}`;
			const token = turnstileToken ?? "";
			if (token) resetChallenge();
			return token;
		},
		onUploadStarted: () => {
			uploadStartedAt.current ??= performance.now();
			void trackGenerationJourney({
				stage: "upload_started",
				draftRef: journeyDraftRef.current,
				publicModel: selectedProductKey ?? undefined,
			});
			const attemptKey = uploadAttemptKey.current ?? createAttemptKey();
			uploadAttemptKey.current = attemptKey;
			if (!selectedProductKey) return;
			void trackBrowserGrowthEvent(
				{
					name: "source_upload_started",
					properties: { productKey: selectedProductKey, status: "started" },
				},
				{ dedupeKey: `source-upload-started:${attemptKey}` },
			);
		},
		onSealed: () => {
			void trackGenerationJourney({
				stage: "upload_completed",
				draftRef: journeyDraftRef.current,
				publicModel: selectedProductKey ?? undefined,
				elapsedMs:
					uploadStartedAt.current === null
						? undefined
						: Math.round(performance.now() - uploadStartedAt.current),
				latencyBoundary: "upload",
			});
			const attemptKey = uploadAttemptKey.current ?? createAttemptKey();
			uploadAttemptKey.current = attemptKey;
			if (!selectedProductKey) return;
			void trackBrowserGrowthEvent(
				{
					name: "source_upload_completed",
					properties: { productKey: selectedProductKey, status: "completed" },
				},
				{ dedupeKey: `source-upload-completed:${attemptKey}` },
			);
		},
		onError: (error) => {
			const code = error instanceof Error ? error.message : undefined;
			const reason =
				code === "GUEST_UPLOAD_RATE_LIMITED"
					? "capacity"
					: code === "GUEST_UPLOAD_PREPARATION_FAILED"
						? "unavailable"
						: code === "GUEST_UPLOAD_SESSION_EXPIRED"
							? "expired"
							: "unknown";
			void trackGenerationJourney({
				stage: "upload_failed",
				draftRef: journeyDraftRef.current,
				reason,
			});
			if (!showUploadFailure(error)) setSubmitError("upload");
		},
	});
	function showUploadFailure(error: unknown) {
		if (!(error instanceof Error)) return false;
		if (
			file &&
			(error.message === "GUEST_UPLOAD_INVALID_IMAGE" ||
				error.message === "GUEST_UPLOAD_SESSION_EXPIRED" ||
				error.message === "GUEST_UPLOAD_REQUEST_CONFLICT")
		)
			setRejectedReference({ file, reason: "invalidUpload" });
		else if (error.message.startsWith("SOURCE_IMAGE_"))
			setFileError(fileErrorMessage(error, t, maximumMegabytes));
		else if (error.message === "GUEST_UPLOAD_RATE_LIMITED")
			// The timed message disappears when the button is usable again.
			setSubmitError(guestPreparation.retryAt() > Date.now() ? undefined : "rateLimit");
		else if (error.message === "GUEST_UPLOAD_PREVIOUS_PENDING")
			setSubmitError("previousUploadPending");
		else if (error.message === "GUEST_BROWSER_COOKIE_REQUIRED") setSubmitError("browserCookie");
		else if (error.message === "GUEST_TURNSTILE_REQUIRED") setSubmitError("turnstile");
		else if (error.message === "GUEST_UPLOAD_RETRY_INPUT_CHANGED")
			setSubmitError("referenceExpired");
		else return false;
		return true;
	}
	useEffect(() => {
		if (isEffectEditor) return;
		setSelectedSkuKey((current) => resolveLandingSkuSelection(selectedProduct, current));
	}, [selectedProduct, isEffectEditor]);
	useEffect(() => {
		if (isEffectEditor || lockAspectRatio || !selectedProduct || !selectedSku) return;
		setAspectRatio((current) =>
			controlValues.outputFormat === "gif"
				? "1:1"
				: (resolveLandingAspectRatioSelection(
						{ ...selectedProduct, aspectRatios: selectedSku.aspectRatios },
						current,
					) ?? current),
		);
	}, [selectedProduct, selectedSku, isEffectEditor, controlValues.outputFormat, lockAspectRatio]);
	useEffect(() => {
		if (isEffectEditor || !selectedSku) return;
		setControlValues((current) => resolveImageSpecControlValues(selectedSku, current));
	}, [selectedSku, isEffectEditor]);
	const effectSelectionUnavailable = Boolean(
		(effectEditor || paidTemplate) &&
		stage !== "checking" &&
		(!selectedProductKey ||
			!selectedSkuKey ||
			(paidTemplate &&
				!isPaidTemplateSelection({ productKey: selectedProductKey, skuKey: selectedSkuKey })) ||
			!isEffectSelectionAvailable(
				{ productKey: selectedProductKey, skuKey: selectedSkuKey, aspectRatio, ...controlValues },
				availableProducts,
			)),
	);
	const uploadLimited =
		hasSelection && (!accountRequired || paidTemplate) && guestPreparation.rateLimited;
	const submitError = mustReplaceReference
		? rejectedReference.reason === "invalidUpload"
			? "referenceExpired"
			: rejectedReference.reason === "adult"
				? "contentRejectedAdult"
				: "contentRejected"
		: uploadLimited
			? "rateLimit"
			: submissionIssue;
	const disabledReason = landingDisabledReason({
		stage,
		capabilityEnabled: capabilityUsable,
		productSelected: Boolean(selectedProduct && selectedSku),
		hasSource: Boolean(file),
		prompt,
		turnstileReady:
			!file ||
			(accountRequired && !paidTemplate) ||
			Boolean(turnstileToken) ||
			guestPreparation.inFlight ||
			Boolean(guestPreparation.checkpoint?.receipt),
		requiresSource: requireReference,
	});
	const isBusy = disabledReason === "busy";
	const needsReferenceUpload =
		mustReplaceReference || (disabledReason === "source" && requireReference);
	const screenRatioUnavailable =
		lockAspectRatio && Boolean(selectedSku) && !selectedSku?.aspectRatios.includes(aspectRatio);
	const canSubmit =
		(!referencePair || Boolean(referenceFile)) &&
		disabledReason === null &&
		!uploadLimited &&
		!effectSelectionUnavailable &&
		!screenRatioUnavailable;
	useEffectEditorBinding({
		prompt,
		busy: isBusy,
		hasCustomChanges: (preset) =>
			Boolean(
				selectedProductKey &&
				selectedSkuKey &&
				hasEffectPresetChanges(
					{
						productKey: selectedProductKey,
						skuKey: selectedSkuKey,
						prompt,
						aspectRatio,
						...controlValues,
					},
					preset,
				),
			),
		applyPreset: (preset) => {
			selectionSource.current = "explicit";
			setPrompt(preset.prompt);
			setSelectedProductKey(preset.productKey);
			setSelectedSkuKey(preset.parameters.skuKey);
			setAspectRatio(preset.parameters.aspectRatio);
			setControlValues({
				outputFormat: preset.parameters.outputFormat,
				background: preset.parameters.background,
			});
			setSubmitError(undefined);
		},
	});
	useToolPromptBinding({
		prompt,
		busy: isBusy,
		applyPrompt: (nextPrompt, options) => {
			if (presetOnly) return false;
			if (
				options?.aspectRatio &&
				(selectedSku || !lockAspectRatio) &&
				(controlValues.outputFormat === "gif"
					? options.aspectRatio !== "1:1"
					: !selectedSku?.aspectRatios.includes(options.aspectRatio))
			)
				return false;
			setPrompt(nextPrompt);
			if (options?.aspectRatio) setAspectRatio(options.aspectRatio);
			if (options?.clearReference) clearFile();
			setSubmitError(undefined);
			return true;
		},
	});
	const modelNavigation = useModelNavigation({
		products: localizedProducts,
		value: selectedProductKey,
		ready: !effectEditor && stage !== "checking" && !isBusy,
		onSelect: (key) => {
			if (!isBusy) {
				selectionSource.current = "explicit";
				setSelectedProductKey(key);
				setSubmitError(undefined);
			}
		},
	});
	const canRetryCapability =
		availabilityStatus === "failed" ||
		submitError === "browserCookie" ||
		(stage === "ready" && !capabilityUsable);
	const retryChallenge =
		!uploadLimited && disabledReason === "verification" && turnstileToken === null;
	const needsSecond = referencePair && file && !referenceFile && stage === "ready";
	const buttonAction = needsSecond
		? () => secondInput.current?.click()
		: needsReferenceUpload
			? () => openReferencePicker()
			: canRetryCapability
				? retryCapability
				: retryChallenge
					? resetChallenge
					: undefined;

	async function checkGuestCapability(revision: number, retry = false) {
		setGuestAvailability("checking");
		try {
			const snapshot = retry
				? await refreshGuestCapability(queryClient, !paidTemplate)
				: await queryClient.fetchQuery(guestCapabilityQueryOptions(!paidTemplate));
			if (revision !== fileSelectionRevision.current) return;
			// Discard any speculative proof before unmounting the challenge for a long wait.
			if (snapshot.uploadRetryAt && GUEST_TURNSTILE_SITE_KEY && !guestPreparation.getCheckpoint())
				resetChallenge();
			setGuestAvailability(snapshot);
		} catch {
			if (revision === fileSelectionRevision.current) setGuestAvailability("failed");
		}
	}

	function retryCapability() {
		setSubmitError(undefined);
		setStage("ready");
		void checkGuestCapability(++fileSelectionRevision.current, true);
	}

	async function chooseReference(next: File | null) {
		if (!referencePair) return;
		const revision = ++referenceRevision.current;
		draftInteractionRevision.current += 1;
		journeyAction.current = null;
		setReferenceFile(null);
		setReferencePreview(undefined);
		setReferenceError(undefined);
		setReferencePreparing(Boolean(next));
		if (!next) return;
		try {
			const error = imageSelectionError(next, maximumBytes);
			if (error) throw new Error(error);
			const { prepareGuestPhoto } = await loadGuestUploadClient();
			const prepared = await prepareGuestPhoto(next, maximumBytes, { checksum: false });
			await checkPairPreview(prepared);
			if (revision === referenceRevision.current) setReferenceFile(prepared);
		} catch (error) {
			if (revision === referenceRevision.current)
				setReferenceError(fileErrorMessage(error, t, maximumMegabytes));
		} finally {
			if (revision === referenceRevision.current) setReferencePreparing(false);
		}
	}
	chooseReferenceRef.current = chooseReference;

	async function chooseFile(nextFile: File, suggest = true): Promise<boolean> {
		// Restored and initial files enter with suggestions disabled. Only new manual picks count.
		const selected = animalTwin && suggest ? startPortraitSelection("animal-twin") : undefined;
		draftInteractionRevision.current += 1;
		const revision = ++fileSelectionRevision.current;
		guestPreparation.invalidate();
		sourceFileRef.current = null;
		setPreviewUrl(undefined);
		setSubmitError(undefined);
		journeyDraftRef.current = createJourneyReference();
		journeyAction.current = null;
		uploadStartedAt.current = null;
		void trackGenerationJourney({ stage: "source_selected", draftRef: journeyDraftRef.current });
		setFile(null);
		try {
			const error = imageSelectionError(nextFile, maximumBytes);
			if (error) throw new Error(error);
			// Fill in the same event as the pick, before decoding can race a manual edit.
			if (suggest && supportsStarters && promptOwner.current === "empty") {
				promptOwner.current = "automatic";
				writePrompt(photoStarters[0].prompt);
			}
			// Overlap verification and allowance with file preparation. Until the
			// prepared File exists this selection cannot submit a text-only job.
			setPreparingFile(true);
			if (!referencePair) {
				if (GUEST_TURNSTILE_SITE_KEY) resetChallenge();
				void checkGuestCapability(revision);
			}
			const { prepareGuestPhoto } = await loadGuestUploadClient();
			const preparedFile = await prepareGuestPhoto(nextFile, maximumBytes, {
				checksum: !referencePair && !deferPreparation,
			});
			if (referencePair) await checkPairPreview(preparedFile);
			if (revision !== fileSelectionRevision.current) return false;

			uploadAttemptKey.current = createAttemptKey();
			sourceFileRef.current = nextFile;
			setPreparingFile(false);
			setFile(preparedFile);
			setRejectedReference(null);
			setStage((current) => (current === "failed" ? "ready" : current));
			setReselectReference(false);
			setFileError(undefined);
			setPreviewUrl(URL.createObjectURL(preparedFile));
			selected?.();
			return true;
		} catch (error) {
			if (revision !== fileSelectionRevision.current) return false;
			fileSelectionRevision.current += 1;
			setPreparingFile(false);
			removeAutomaticPrompt();
			setGuestAvailability("checking");
			setFileError(fileErrorMessage(error, t, maximumMegabytes));
			return false;
		}
	}
	chooseFileRef.current = chooseFile;

	function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
		const nextFile = event.target.files?.[0];
		if (referencePair && event.target.files?.[1]) void chooseReference(event.target.files[1]);
		const portrait = portraitOnPick.current;
		portraitOnPick.current = false;
		if (nextFile) {
			const pending = chooseFile(nextFile, !portrait);
			const revision = draftInteractionRevision.current;
			if (portrait)
				void pending.then((ready) => {
					if (ready && revision === draftInteractionRevision.current)
						setPrompt(photoPrompts("magazinePortrait"));
				});
		}
		event.target.value = "";
	}

	function handleDragOver(event: DragEvent<HTMLButtonElement>) {
		event.preventDefault();
		if (isBusy || !event.dataTransfer.types.includes("Files")) return;
		event.dataTransfer.dropEffect = "copy";
		if (!isDragging) {
			preloadPhotoTools();
			setIsDragging(true);
		}
	}

	function handleDrop(event: DragEvent<HTMLButtonElement>) {
		event.preventDefault();
		setIsDragging(false);
		if (isBusy) return;
		const nextFile = event.dataTransfer.files.item(0);
		if (!nextFile) return;
		if (referencePair && event.dataTransfer.files[1])
			void chooseReference(event.dataTransfer.files[1]);
		void chooseFile(nextFile);
	}

	function clearFile() {
		guestPreparation.invalidate();
		removeAutomaticPrompt();
		setPreparingFile(false);
		draftInteractionRevision.current += 1;
		fileSelectionRevision.current += 1;
		setGuestAvailability("checking");
		sourceFileRef.current = null;
		journeyDraftRef.current = undefined;
		journeyAction.current = null;
		uploadStartedAt.current = null;
		setFile(null);
		setRejectedReference(null);
		setStage((current) => (current === "failed" ? "ready" : current));
		setReselectReference(false);
		setFileError(undefined);
		setPreviewUrl(undefined);
		setSubmitError(undefined);
		uploadAttemptKey.current = null;
	}

	function changeSku(nextSkuKey: string) {
		draftInteractionRevision.current += 1;
		if (
			paidTemplate &&
			!isPaidTemplateSelection({ productKey: selectedProductKey, skuKey: nextSkuKey })
		)
			return;
		if (!selectedProduct) return;
		const nextSku = selectedProduct.skuMatrix.cells.find((cell) => cell.skuKey === nextSkuKey);
		if (!nextSku) return;
		selectionSource.current = "explicit";
		setSelectedSkuKey(nextSku.skuKey);
		setControlValues((current) => resolveImageSpecControlValues(nextSku, current));
		if (!lockAspectRatio)
			setAspectRatio(
				(current) =>
					resolveLandingAspectRatioSelection(
						{ ...selectedProduct, aspectRatios: nextSku.aspectRatios },
						current,
					) ?? "auto",
			);
		setSubmitError(undefined);
	}

	function changeControl(key: ImageSpecControlChangeKey, value: string) {
		draftInteractionRevision.current += 1;
		setControlValues((current) => {
			const next = resolveImageSpecControlValues(selectedSku, { ...current, [key]: value }, key);
			return String(next[key]) === value ? next : current;
		});
		if (!lockAspectRatio && key === "outputFormat" && value === "gif") setAspectRatio("1:1");
		setSubmitError(undefined);
	}

	async function continueWithAccount(purchase?: PaidTemplatePurchase) {
		setTextDraftError(false);
		setDraftFailure(null);
		setCopyStatus(null);
		try {
			if (
				paidTemplate &&
				purchase &&
				purchaseEffectId &&
				!savePaidTemplatePurchase(window.sessionStorage, {
					effectId: purchaseEffectId,
					presetId: purchasePresetId,
					purchase,
				})
			)
				throw new Error("PAID_TEMPLATE_STORAGE_UNAVAILABLE");
			const returnPath =
				effectEditor?.getReturnPath("resume") ??
				imageToolReturnHref(toolPrompt, { resume: referencePair ? "workspace" : "text" });
			let redirectTo: string;
			if (workspace) redirectTo = await workspace.prepareSignIn(returnPath);
			else {
				const destination = new URL(returnPath, window.location.origin);
				await saveSignInDraft(destination);
				redirectTo = `${destination.pathname}${destination.search}`;
			}
			window.location.assign(`/login?${new URLSearchParams({ redirectTo })}`);
			return true;
		} catch {
			setDraftFailure("signIn");
			return false;
		}
	}
	function signInFromHeader() {
		if (submissionInFlight.current) return;
		if (preparingFile || referencePreparing || reviewLook) {
			setResumeSignIn(true);
			return;
		}
		if (!selectedProduct || !selectedSku) {
			setDraftFailure("signIn");
			return;
		}
		if (animalTwin && file) trackPortraitAction("animal-twin", "sign_in_clicked");
		submissionInFlight.current = true;
		void continueWithAccount().finally(() => {
			submissionInFlight.current = false;
		});
	}

	useToolDraftSignIn(
		!inlineGuestTrial &&
			workspace?.mode !== "video" &&
			((!toolPrompt && !isEffectEditor && Boolean(file || preparingFile || prompt.trim())) ||
				(presetOnly && Boolean(file)) ||
				(referencePair &&
					Boolean(
						file || prompt || referenceFile || preparingFile || referencePreparing || reviewLook,
					)))
			? signInFromHeader
			: null,
	);
	const finishHeaderSignIn = useEffectEvent(signInFromHeader);
	useEffect(() => {
		if (!resumeSignIn || preparingFile || referencePreparing || reviewLook) return;
		setResumeSignIn(false);
		if (!fileError && !referenceError) finishHeaderSignIn();
	}, [resumeSignIn, preparingFile, referencePreparing, reviewLook, fileError, referenceError]);

	function changeModel(key: string, skuKey?: string) {
		const next = localizedProducts.find((product) => product.key === key);
		if (!next) return;
		const nextSkuKey = resolveLandingSkuSelection(next, (skuKey as ImageSkuKey) ?? null);
		if (paidTemplate && !isPaidTemplateSelection({ productKey: next.key, skuKey: nextSkuKey }))
			return;
		draftInteractionRevision.current += 1;
		selectionSource.current = "explicit";
		setSelectedProductKey(next.key);
		if (!effectEditor) replaceImageModelInUrl(next.key);
		setSelectedSkuKey(nextSkuKey);
		if (effectEditor) {
			const cell = next.skuMatrix.cells.find((candidate) => candidate.skuKey === nextSkuKey);
			setAspectRatio(
				resolveImageSpecControlValues(cell ?? null, controlValues).outputFormat === "gif"
					? "1:1"
					: (cell?.aspectRatios[0] ?? "auto"),
			);
			setControlValues((current) => resolveImageSpecControlValues(cell ?? null, current));
		}
		setSubmitError(undefined);
	}

	async function submit(
		event: Pick<FormEvent<HTMLFormElement>, "preventDefault">,
		purchase?: PaidTemplatePurchase,
	) {
		event.preventDefault();
		if (
			reviewLook ||
			effectSelectionUnavailable ||
			submissionInFlight.current ||
			stage === "checking" ||
			uploadLimited
		)
			return;
		if (mustReplaceReference) {
			openReferencePicker();
			return;
		}
		const fingerprint = JSON.stringify([
			selectedProductKey,
			selectedSkuKey,
			prompt,
			aspectRatio,
			controlValues,
			journeyDraftRef.current,
		]);
		if (journeyAction.current?.fingerprint !== fingerprint)
			journeyAction.current = {
				fingerprint,
				id: createJourneyReference(),
				startedAt: performance.now(),
			};
		const actionRef = journeyAction.current.id;
		void trackGenerationJourney({
			stage: "generate_clicked",
			draftRef: journeyDraftRef.current,
			actionRef,
			publicModel: selectedProductKey ?? undefined,
		});
		if (screenRatioUnavailable) return;
		if (requireReference && !file) {
			setFileError(t("fileErrors.required"));
			return;
		}
		if (accountRequired && !paidTemplate) {
			if (!canSubmit) return;
			if (animalTwin) trackPortraitAction("animal-twin", "sign_in_clicked");
			if (referencePair) setStage("handoff");
			submissionInFlight.current = true;
			await continueWithAccount();
			if (referencePair) setStage("ready");
			submissionInFlight.current = false;
			return;
		}
		if (paidTemplate) {
			if (
				!canSubmit ||
				!isPaidTemplateSelection({ productKey: selectedProductKey, skuKey: selectedSkuKey })
			)
				return;
			if (!purchase) {
				setPaidDialogOpen(true);
				return;
			}
			setPaidDialogOpen(false);
		}
		if (!file) {
			if (!canSubmit || !selectedProduct || !selectedSku) return;
			submissionInFlight.current = true;
			setStage("handoff");
			// Login and checkout must not overwrite each other's saved work.
			if (!(await continueWithAccount(purchase))) {
				submissionInFlight.current = false;
				setStage("ready");
			}
			return;
		}
		if (disabledReason === "source") {
			setFileError(t("fileErrors.required"));
			return;
		}
		if (disabledReason === "verification") {
			setSubmitError("turnstile");
			return;
		}
		if (disabledReason || !capability?.enabled || !file || !selectedProduct || !selectedSku) {
			return;
		}

		if (animalTwin)
			trackPortraitAction(
				"animal-twin",
				selectedGuestTrial ? "generate_clicked" : "sign_in_clicked",
			);
		submissionInFlight.current = true;
		setStage("preparing");
		setSubmitError(undefined);
		const attemptKey = createAttemptKey();
		try {
			if (selectedGuestTrial && !paidTemplate) {
				resultReveal.start();
				void loadGuestTrialWorkspace().catch(() => undefined);
			}
			const checkpoint = await guestPreparation.ensurePrepared();
			setStage("verifying");
			const journey = { draftRef: journeyDraftRef.current, actionRef };
			if (journey.actionRef)
				void trackGenerationJourney({ stage: "guest_draft_submit_started", ...journey });
			const { handoff, sourceAssetId } = await submitPreparedGuestDraft({
				accountOnly: paidTemplate,
				returnTo:
					effectEditor?.getReturnPath() ??
					(toolPrompt?.returnPath ? imageToolReturnHref(toolPrompt) : undefined),
				checkpoint,
				onCheckpoint: (checkpoint) => {
					guestPreparation.setCheckpoint(checkpoint, file);
				},
				capabilityVersion: capability.version,
				productKey: selectedProduct.key,
				skuKey: selectedSku.skuKey,
				prompt,
				aspectRatio,
				...controlValues,
			});
			if (paidTemplate && purchaseEffectId && purchase) {
				// Every template model uses the authenticated purchase handoff, including basic SKUs.
				if (
					!savePaidTemplatePurchase(window.sessionStorage, {
						effectId: purchaseEffectId,
						presetId: purchasePresetId,
						purchase,
					})
				) {
					setTextDraftError(true);
					setPaidDialogOpen(true);
					submissionInFlight.current = false;
					setStage("ready");
					return;
				}
			}
			void trackBrowserGrowthEvent(
				{
					name: "marketing_draft_created",
					properties: { productKey: selectedProduct.key, status: "created" },
				},
				{ dedupeKey: `marketing-draft-created:${attemptKey}` },
			);
			if (handoff === "SESSION_READY") {
				if (paidTemplate) throw new Error("PAID_TEMPLATE_HANDOFF_REQUIRED");
				const model = GUEST_TRIAL_MODELS.find(
					(model) =>
						model.productKey === selectedProduct.key && model.skuKey === selectedSku.skuKey,
				);
				if (!model || !sourceAssetId) throw new Error("GUEST_UPLOAD_COMPLETION_INVALID");
				setStage("claiming");
				setInlineDraft({
					...model,
					sourceAssetId,
					capabilityVersion: capability.version,
					prompt: prompt.trim(),
					aspectRatio,
					...controlValues,
				});
				rememberInlineGuestTrial();
				setInlineGuestTrial("start");
				return;
			}
			setStage("handoff");
			void trackBrowserGrowthEvent(
				{
					name: "auth_handoff_started",
					properties: { productKey: selectedProduct.key, status: "started" },
				},
				{ dedupeKey: `auth-handoff-started:${attemptKey}` },
			);
			await nextAnimationFrame();
			submitGuestDraftHandoff(handoff);
		} catch (error) {
			submissionInFlight.current = false;
			if (error instanceof Error && error.message === "ACCOUNT_HANDOFF_REQUIRED") {
				await continueWithAccount();
				setStage("ready");
				return;
			}
			setStage("failed");
			if (showUploadFailure(error)) return;
			if (error instanceof Error && error.message === "GUEST_UPLOAD_CONTENT_REJECTED") {
				observeGenerationNsfwRejection(actionRef, selectedProduct.key, error);
				setRejectedReference({
					file,
					reason:
						"moderationReason" in error && error.moderationReason === "sexualContent"
							? "adult"
							: "policy",
				});
			} else if (error instanceof Error && error.message === "GUEST_UPLOAD_REVIEW_REQUIRED") {
				setSubmitError("reviewRequired");
			} else if (error instanceof Error && error.message === "GUEST_UPLOAD_SAFETY_UNAVAILABLE") {
				setSubmitError("safetyUnavailable");
			} else if (error instanceof Error && error.message === "GUEST_UPLOAD_COMPLETION_TIMEOUT") {
				setSubmitError("reviewPending");
			} else if (error instanceof Error && error.message === "DRAFT_RETRY_REQUIRED") {
				setSubmitError("claimPending");
			} else if (error instanceof Error && error.message === "PAID_TEMPLATE_HANDOFF_REQUIRED") {
				setSubmitError("upload");
			} else if (guestPreparation.getCheckpoint()?.receipt) {
				setSubmitError("reviewUnknown");
			} else {
				setSubmitError("upload");
			}
		}
	}

	function resetChallenge() {
		setTurnstileToken("");
		setTurnstileResetKey((value) => value + 1);
	}

	const selectedProductLabel = selectedProduct?.label ?? "";
	const selectedProductFallbackLabel = selectedProductKey
		? tCreate(`products.${selectedProductKey}.label`)
		: undefined;
	const retryingPreparedDraft =
		stage === "failed" &&
		(submitError === "reviewPending" ||
			submitError === "reviewUnknown" ||
			submitError === "claimPending");
	const actionLabel = needsSecond
		? "Add reference"
		: referencePair && canSubmit
			? "Sign in to edit"
			: mustReplaceReference
				? t("replaceImage")
				: needsReferenceUpload
					? referencePair
						? "Add main photo"
						: (toolPrompt?.addPhotoLabel ?? composer("addReference"))
					: stage === "checking"
						? t("states.checking")
						: canRetryCapability
							? t("actions.retryAvailability")
							: retryChallenge || (stage === "failed" && selectedProduct)
								? t(retryingPreparedDraft ? "actions.retrySubmission" : "actions.retry")
								: ((!file && !requireReference) || accountRequired) && !paidTemplate
									? file
										? t("actions.signInPhoto")
										: studio("generation.signIn")
									: paidTemplate
										? composer("generate")
										: !selectedGuestTrial
											? t("actions.quality")
											: t(
													allowanceReason === "TRIAL_AVAILABLE"
														? "actions.standard"
														: "actions.continuePhoto",
												);
	const stageLabel = presetOnly && stage === "ready" ? null : t(`states.${stage}`);
	const statusLabel = needsSecond
		? "Choose a reference or try the sample."
		: referencePair && canSubmit
			? "Both images are ready."
			: referencePair && disabledReason === "source"
				? "Choose both images together or add them one at a time."
				: screenRatioUnavailable
					? screenCopy("unsupportedRatio")
					: submitError === "rateLimit"
						? stageLabel
						: !file && canSubmit
							? studio("generation.textHint")
							: disabledReason && disabledReason !== "busy"
								? t(
										presetOnly && disabledReason === "unavailable"
											? "states.unavailable"
											: `guidance.${disabledReason}`,
									)
								: stageLabel;
	const promptContract = selectedContract;
	const maximumPromptLength = promptContract?.maximumPromptLength ?? 10_000;
	const showCharacterCount = prompt.length >= maximumPromptLength * 0.9;
	const unavailableHelp =
		!toolComposer && !presetOnly && !capabilityUsable && stage !== "checking" ? (
			<div className="mt-3 gap-x-5 gap-y-2 text-sm text-violet-200 flex flex-wrap">
				<a
					href="/blog/ai-image-editing-prompts"
					className="hover:text-white underline underline-offset-4"
				>
					{t("help.promptGuide")}
				</a>
				<a href="/contact" className="hover:text-white underline underline-offset-4">
					{t("help.contact")}
				</a>
			</div>
		) : null;
	const outputSettingsLabels = {
		oneImage: composer("oneImage"),
		shortAutomatic: composer("automatic"),
		title: t("settings.title"),
		trigger: t("settings.trigger"),
		aspectRatio: t("settings.aspectRatio"),
		automatic: t("settings.automatic"),
		outputNumber: t("settings.outputNumber"),
		oneOutput: t("settings.oneOutput"),
		resolution: t("settings.resolution"),
		quality: t("settings.quality"),
		outputFormat: t("settings.outputFormat"),
		background: t("settings.background"),
		frameCount: tCreate("outputSettings.frameCount"),
		frameDurationMs: tCreate("outputSettings.frameDurationMs"),
		gifCanvas: tCreate("outputSettings.gifCanvas"),
		modeControlsQuality: t("settings.modeControlsQuality"),
		credits: t("settings.credits"),
		coupledHint: t("settings.coupledHint"),
		optionLabels: {
			"1k": t("settings.optionLabels.1k"),
			"2k": t("settings.optionLabels.2k"),
			"3k": t("settings.optionLabels.3k"),
			"4k": t("settings.optionLabels.4k"),
			basic: t("settings.optionLabels.basic"),
			medium: t("settings.optionLabels.medium"),
			high: t("settings.optionLabels.high"),
			ultra: t("settings.optionLabels.ultra"),
			png: t("settings.optionLabels.png"),
			jpeg: t("settings.optionLabels.jpeg"),
			gif: "GIF",
			svg: "SVG",
			auto: t("settings.optionLabels.auto"),
			opaque: t("settings.optionLabels.opaque"),
			transparent: t("settings.optionLabels.transparent"),
		},
	} satisfies ImageOutputSettingsLabels;

	const composerSuggestionKeys = usesUpload
		? ["background", "object", "lighting", "style"]
		: ["portrait", "product", "landscape", "illustration"];
	const recoveryPortrait = mustReplaceReference &&
		rejectedReference?.reason === "adult" &&
		!effectEditor &&
		!toolPrompt && (
			<Button
				type="button"
				variant="secondary"
				className="mt-2 min-h-11"
				onClick={() => {
					openReferencePicker(true);
					void trackBrowserGrowthEvent({
						name: "photo_style_recovery_selected",
						properties: { photoStyle: "magazine-portrait" },
					});
				}}
			>
				{photoStyles("portraitNewPhoto")}
			</Button>
		);
	const referencePanel = (
		<section
			data-test="landing-source-panel"
			data-source-selected={Boolean(file)}
			className="min-w-0 relative"
		>
			<label htmlFor="landing-source-image" className="landing-source-label sr-only">
				{referenceLabel}
			</label>
			{hasSelection && (
				<button
					type="button"
					className="top-2 right-2 size-11 bg-black/65 text-white backdrop-blur hover:bg-black/85 absolute z-20 grid place-items-center rounded-full transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#b79cff]"
					onClick={clearFile}
					disabled={isBusy}
					aria-label={t("removeImage")}
				>
					<XIcon className="size-4" aria-hidden="true" />
				</button>
			)}
			<button
				type="button"
				className={`group min-h-36 p-3 md:min-h-[9.5rem] bg-white/[0.025] relative flex w-full items-center justify-center overflow-hidden rounded-[1rem] border border-dashed text-center transition duration-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#b79cff] disabled:cursor-wait motion-reduce:transition-none ${
					isDragging
						? "border-violet-200 bg-violet-400/12"
						: "border-white/20 hover:bg-white/[0.035] hover:border-[#c9b9ff]/70"
				}`}
				aria-label={
					file
						? t("replaceImage")
						: `${uploadLabel}. ${t("fileHint", { megabytes: maximumMegabytes })}`
				}
				data-reference-upload=""
				disabled={isBusy}
				onClick={() => {
					openReferencePicker();
				}}
				onDragEnter={handleDragOver}
				onDragOver={handleDragOver}
				onDragLeave={() => setIsDragging(false)}
				onDrop={handleDrop}
			>
				{previewUrl ? (
					<>
						<Image
							src={previewUrl}
							alt={t("previewAlt", { fileName: file?.name ?? "" })}
							fill
							unoptimized
							className="object-cover transition duration-500 group-hover:scale-105 motion-reduce:transition-none"
						/>
						<span className="inset-x-2 bottom-2 bg-black/65 px-3 py-2 text-xs font-semibold text-white backdrop-blur absolute rounded-lg">
							{t("replaceImage")}
						</span>
					</>
				) : (
					<span className="landing-reference-empty gap-2.5 flex flex-col items-center">
						<span className="size-11 group-hover:-translate-y-1 grid place-items-center rounded-xl bg-[#a98bff]/12 text-[#c9b9ff] ring-1 ring-[#a98bff]/25 transition motion-reduce:transform-none">
							<PlusIcon className="size-5" aria-hidden="true" />
						</span>
						<span className="max-w-24 text-sm font-semibold leading-5 text-white">
							{referencePair
								? "Add photo"
								: requireReference
									? referenceLabel
									: composer("addReference")}
						</span>
						<span className="max-w-36 leading-4 md:block hidden text-[0.68rem] text-[#94889f]">
							{t("fileHint", { megabytes: maximumMegabytes })}
						</span>
					</span>
				)}
			</button>
			<input
				ref={attachSourceInput}
				id="landing-source-image"
				multiple={referencePair}
				type="file"
				accept={IMAGE_FILE_ACCEPT}
				aria-label={referenceLabel}
				aria-invalid={Boolean(fileError)}
				disabled={isBusy}
				className="inset-0 absolute size-full cursor-pointer opacity-0 data-[ready]:sr-only"
				onClick={preloadPhotoTools}
				onChange={handleFileChange}
			/>
			{fileError && (
				<p className="mt-2 text-sm text-red-300" role="alert">
					{fileError}
				</p>
			)}
			<p className="composer-upload-hint">{t("fileHint", { megabytes: maximumMegabytes })}</p>
		</section>
	);

	// Once the upload has its own token, prepare the distinct generation
	// challenge in parallel with transfer/review. Keep the same widget until
	// its answer arrives, even if the user has already clicked Generate.
	const uploading = guestPreparation.inFlight || Boolean(guestPreparation.checkpoint?.receipt);
	const generateProof =
		!mustReplaceReference &&
		((uploading && selectedGuestTrial && !paidTemplate) || inlineGuestTrial === "start");
	useEffect(() => {
		if (!generateProof) setGenerationProof(undefined);
	}, [generateProof]);
	const proof = generationProof?.file === file ? generationProof : undefined;
	const prepareUploadProof =
		guestAvailability === "checking"
			? !deferPreparation
			: capability?.enabled && uploadProducts.length > 0 && (!accountRequired || paidTemplate);
	const challenge = !referencePair &&
		hasSelection &&
		!mustReplaceReference &&
		!uploadLimited &&
		GUEST_TURNSTILE_SITE_KEY &&
		(generateProof || (!uploading && prepareUploadProof)) && (
			<Turnstile
				key={generateProof ? "generation" : "upload"}
				siteKey={GUEST_TURNSTILE_SITE_KEY}
				action={generateProof ? "guest_generate" : "guest_upload"}
				ariaLabel={t("states.challenge")}
				className={isDockVisible ? "inset-x-0 top-20 fixed z-[75] mx-auto w-fit" : "mt-3"}
				resetKey={turnstileResetKey}
				onToken={(token) => {
					if (generateProof && file) {
						setGenerationProof({ file, token });
						return;
					}
					setSubmitError((current) => (current === "turnstile" ? undefined : current));
					setTurnstileToken(token);
				}}
				onError={() => {
					if (generateProof && file) {
						setGenerationProof({ file, token: "" });
						return;
					}
					if (!guestPreparation.getCheckpoint()?.receipt)
						setSubmitError((current) => current ?? "turnstile");
					// A failed verifier can auto-retry once, then only on user action.
					if (turnstileToken !== null) setTurnstileResetKey((value) => value + 1);
					setTurnstileToken(null);
				}}
				onExpire={() => {
					if (generateProof) setGenerationProof(undefined);
					resetChallenge();
				}}
			/>
		);
	function draftAlert(placement: "landing" | "floating") {
		if (!draftFailure) return null;
		const restoring = draftFailure === "restore";
		if (restoring && draftInteractionRevision.current) return null;
		const returnPath = effectEditor?.getReturnPath() ?? imageToolReturnHref(toolPrompt);
		return (
			<div className="mt-2 px-3 py-2 text-sm text-amber-100 bg-black/20 rounded-xl" role="alert">
				<p>{studio(restoring ? "draftRecovery.missing" : "draftRecovery.unsaved")}</p>
				<div className="gap-x-4 font-medium flex flex-wrap items-center">
					<button
						type="button"
						className="min-h-11 underline underline-offset-4"
						disabled={isBusy}
						onClick={() => {
							if (restoring) {
								if (draftInteractionRevision.current) return;
								authDraftRestored.current = false;
								setDraftFailure(null);
								setRestoreAttempt((attempt) => attempt + 1);
							} else if (paidTemplate) setPaidDialogOpen(true);
							else signInFromHeader();
						}}
					>
						{studio("draftRecovery.retry")}
					</button>
					{!restoring && prompt.trim() && !presetOnly && (
						<button
							type="button"
							className="min-h-11 underline underline-offset-4"
							onClick={async () => {
								try {
									await navigator.clipboard.writeText(prompt);
									setCopyStatus("copied");
								} catch {
									const field = placement === "floating" ? floatingPromptRef : promptRef;
									field.current?.focus();
									field.current?.select();
									setCopyStatus("manual");
								}
							}}
						>
							{studio("draftRecovery.copy")}
						</button>
					)}
					{!restoring && (
						<a
							href={`/login?${new URLSearchParams({ redirectTo: returnPath })}`}
							target="_blank"
							rel="noopener noreferrer"
							className="min-h-11 inline-flex items-center underline underline-offset-4"
						>
							{studio("draftRecovery.newTab")}
						</a>
					)}
				</div>
				{!restoring && copyStatus && <output>{studio(`draftRecovery.${copyStatus}`)}</output>}
			</div>
		);
	}
	function submitAlert(placement: "landing" | "floating") {
		if (!submitError) return null;
		return (
			<Alert
				id={`${placement}-submit-error`}
				className="mt-2 px-1 py-1 text-red-200 border-0 bg-transparent"
				variant="error"
				role="alert"
			>
				<AlertDescription>
					<span
						className="block"
						ref={
							placement === "landing" && mustReplaceReference && !isDockVisible
								? resultReveal.reveal
								: undefined
						}
					>
						{t(`errors.${submitError}`)}
					</span>
					{recoveryPortrait}
					{submitError === "rateLimit" && (
						<Button
							type="button"
							variant="link"
							className="mt-1 min-h-11 block"
							onClick={() => void continueWithAccount()}
						>
							{t("actions.signInBonus")}
						</Button>
					)}
				</AlertDescription>
				<FeedbackButton supportEmail={config.supportEmail} variant="report" kind="bug" />
			</Alert>
		);
	}
	function generateButton(placement: "landing" | "floating") {
		const status = `${placement}-stage-status`;
		const credits =
			selectedSku && !buttonAction && (!usesUpload || !selectedGuestTrial)
				? (displayedCredits ?? selectedSku.credits)
				: null;
		return (
			<Button
				type={buttonAction ? "button" : "submit"}
				variant="primary"
				size="lg"
				data-test={`${placement}-generate`}
				className="h-11 min-h-11 gap-2 px-4 text-sm text-white focus-visible:outline-violet-200 ml-auto rounded-lg bg-[#6c4dff] hover:bg-[#7d63ff]"
				disabled={reviewLook || (!buttonAction && !canSubmit)}
				loading={isBusy}
				aria-describedby={
					retryingPreparedDraft || mustReplaceReference || retryChallenge
						? `${status} ${placement}-submit-error`
						: status
				}
				onClick={buttonAction}
			>
				{actionLabel}
				{credits !== null && (
					<span
						data-test="generation-credit-amount"
						className="gap-1 border-white/20 pl-2 text-xs inline-flex items-center border-l tabular-nums"
						aria-label={t("modes.credits", { credits })}
					>
						<CoinsIcon className="size-3.5" aria-hidden="true" />
						{credits}
					</span>
				)}
			</Button>
		);
	}
	if (inlineGuestTrial && (inlineGuestTrial === "resume" || !challenge || proof)) {
		return (
			<div
				ref={generatorRef}
				data-test="landing-guest-trial"
				data-composer-design="compact"
				data-composer-kind="image-to-image"
				className="[&_.composer-category]:min-h-11! mt-6 mx-auto max-w-[76rem]"
			>
				{!toolComposer && !presetOnly && <ComposerHeader />}
				<GuestTrialWorkspace
					key={inlineDraft?.sourceAssetId}
					embedded
					autoSubmit={inlineGuestTrial === "start"}
					onResultLoad={inlineGuestTrial === "start" ? resultReveal.reveal : undefined}
					initialGenerationToken={inlineGuestTrial === "start" ? proof?.token : undefined}
					inlineDraft={inlineDraft}
					preset={
						presetOnly
							? { prompt, aspectRatio: lockAspectRatio ? aspectRatio : undefined }
							: undefined
					}
					originalClick={
						journeyAction.current
							? {
									actionRef: journeyAction.current.id,
									startedAt: journeyAction.current.startedAt,
								}
							: undefined
					}
					effectReturnPath={
						effectEditor?.getReturnPath() ??
						(toolPrompt?.returnPath && imageToolReturnHref(toolPrompt))
					}
				/>
			</div>
		);
	}

	return (
		<>
			<div
				ref={generatorRef}
				data-test="landing-generator"
				data-composer-design="compact"
				data-composer-kind={usesUpload ? "image-to-image" : "text-to-image"}
				className="mt-6 p-3 sm:p-4 relative isolate mx-auto max-w-[76rem] overflow-hidden rounded-[1.75rem] border border-[#b79cff]/20 bg-[#2b2137] shadow-[0_34px_100px_-48px_rgba(0,0,0,0.95),0_28px_70px_-50px_rgba(169,139,255,0.72),inset_0_1px_0_rgba(255,255,255,0.07)]"
			>
				<form className="relative" onSubmit={(event) => void submit(event)}>
					{!toolComposer && !presetOnly && <ComposerHeader />}
					{effectSelectionUnavailable && (
						<output className="mb-3 text-sm text-amber-200 block">
							{effects("modelUnavailable")}
						</output>
					)}
					{reselectReference && (
						<output className="mb-3 text-sm text-amber-200 block">
							{effects("reselectReference")}
						</output>
					)}
					{textDraftError && !draftFailure && (
						<output className="mb-3 text-sm text-amber-200 block">
							{studio("storageUnavailable")}
						</output>
					)}
					{modelNavigation.unavailable && (
						<output className="mb-3 text-sm text-amber-200 block">
							{studio("tools.modelUnavailable")}
						</output>
					)}
					{toolComposer?.beforeReference}
					<div
						data-test="landing-composer-inputs"
						className={
							toolComposer || presetOnly
								? "bg-black/10 p-1.5 rounded-[1.3rem]"
								: "gap-1.5 sm:gap-2 sm:grid-cols-[7.5rem_minmax(0,1fr)] md:grid-cols-[8.5rem_minmax(0,1fr)] bg-black/10 p-1.5 grid grid-cols-[4.75rem_minmax(0,1fr)] rounded-[1.3rem]"
						}
					>
						{toolPrompt?.allowReference !== false &&
							(referencePair ? (
								<ReferencePair
									onReviewChange={setReviewLook}
									primary={referencePanel}
									secondary={
										<div className="ref-picker">
											<button
												type="button"
												className="ref-choose"
												aria-label={referenceFile ? "Replace reference" : "Choose reference image"}
												disabled={isBusy}
												onClick={() => secondInput.current?.click()}
												onDragOver={(event) => event.preventDefault()}
												onDrop={(event) => {
													event.preventDefault();
													const picked = event.dataTransfer.files[0];
													if (!isBusy && picked) void chooseReference(picked);
												}}
												onPaste={(event) => {
													const picked = event.clipboardData.files[0];
													if (!isBusy && picked) {
														event.preventDefault();
														void chooseReference(picked);
													}
												}}
											>
												{referencePreview && <img src={referencePreview} alt="" />}
												<span>
													{!referenceFile && <PlusIcon size={15} aria-hidden="true" />}
													{referencePreparing
														? "Reading…"
														: referenceFile
															? "Replace"
															: "Add reference"}
												</span>
											</button>
											<input
												type="file"
												ref={secondInput}
												hidden
												data-look-input=""
												accept={IMAGE_FILE_ACCEPT}
												disabled={isBusy}
												onChange={(event) => {
													const picked = event.target.files?.[0];
													event.target.value = "";
													if (picked) void chooseReference(picked);
												}}
											/>
											{(referenceFile || referencePreparing) && (
												<button
													type="button"
													className="ref-remove"
													disabled={isBusy}
													aria-label="Remove reference"
													onClick={() => void chooseReference(null)}
												>
													<XIcon size={16} aria-hidden="true" />
												</button>
											)}
											{referenceError && (
												<p className="ref-error" role="alert">
													{referenceError}
												</p>
											)}
										</div>
									}
									onSample={chooseReference}
									onMainSample={chooseFile}
									referenceFile={referenceFile}
									hasReference={Boolean(referenceFile || referencePreparing)}
									prompt={prompt}
									disabled={isBusy}
									maximumLength={maximumPromptLength}
									hasSource={hasSelection}
									onPromptChange={(value) => {
										draftInteractionRevision.current += 1;
										setPrompt(value);
										setSubmitError(undefined);
									}}
								/>
							) : (
								referencePanel
							))}

						{!toolComposer && !presetOnly && (
							<>
								<PromptIdeas
									disabled={isBusy}
									label={usesUpload ? tCreate("suggestions.label") : composer("promptIdeas")}
									suggestions={composerSuggestionKeys.map((key) =>
										usesUpload ? tCreate(`suggestions.${key}`) : composer(`ideas.${key}.prompt`),
									)}
									labels={composerSuggestionKeys.map((key) =>
										usesUpload
											? studio(`promptSuggestions.${key}`)
											: composer(`ideas.${key}.label`),
									)}
									onSelect={(suggestion) => {
										draftInteractionRevision.current += 1;
										setPrompt(suggestion);
										promptRef.current?.focus({ preventScroll: true });
									}}
								/>
								<section
									data-test="landing-prompt-panel"
									style={
										toolPrompt?.allowReference === false ? { gridColumn: "1 / -1" } : undefined
									}
									className="min-w-0 focus-within:bg-white/[0.025] relative overflow-hidden rounded-[1rem] transition-colors focus-within:ring-1 focus-within:ring-[#b79cff]/30 focus-within:ring-inset motion-reduce:transition-none"
								>
									<label htmlFor="landing-edit-prompt" className="landing-prompt-label sr-only">
										{usesUpload ? tCreate("fields.prompt") : studio("generation.promptLabel")}
									</label>
									<Textarea
										ref={promptRef}
										id="landing-edit-prompt"
										rows={4}
										required
										minLength={promptContract?.minimumPromptLength ?? 1}
										maxLength={maximumPromptLength}
										value={prompt}
										disabled={isBusy}
										placeholder={
											referencePair
												? "Select a style above or describe your edit."
												: usesUpload
													? composer("editHint")
													: composer("createHint")
										}
										className="min-h-36 p-4 pb-9 sm:p-5 sm:pb-9 md:min-h-[9.5rem] text-base leading-7 resize-none border-0 bg-transparent text-[#f6f2fb] shadow-none placeholder:text-[#a99db2] focus-visible:ring-0"
										onChange={(event) => {
											draftInteractionRevision.current += 1;
											setPrompt(event.target.value);
										}}
									/>
									{showCharacterCount ? (
										<span className="right-4 bottom-3 absolute text-[0.68rem] text-[#8f8399] tabular-nums">
											{t("characterCount", { count: prompt.length, maximum: maximumPromptLength })}
										</span>
									) : null}
								</section>
							</>
						)}
					</div>

					{supportsStarters && file && (
						<PhotoStarters
							value={prompt}
							disabled={isBusy}
							onChange={(next) => {
								draftInteractionRevision.current += 1;
								setPrompt(next);
								setSubmitError(undefined);
							}}
						/>
					)}
					{toolComposer?.afterReference}
					{toolComposer?.summary}
					<div
						data-test="landing-controls-panel"
						className="mt-4 gap-2 px-1 flex flex-wrap items-center"
					>
						<div className="image-edit-control-field composer-model-field">
							<span className="image-edit-control-label hidden" aria-hidden="true">
								{imageToImage("composer.modelLabel")}
							</span>
							<ImageModelSelector
								idPrefix="landing"
								products={modelOptions}
								value={selectedProductKey}
								skuKey={selectedSkuKey}
								valueLabel={selectedProductFallbackLabel}
								disabled={isBusy || !capabilityUsable}
								onChange={changeModel}
							/>
						</div>
						<div className="image-edit-control-field composer-output-field">
							<ImageOutputSettings
								lockAspectRatio={lockAspectRatio}
								idPrefix="landing"
								presentation="composer"
								aspectRatios={
									controlValues.outputFormat === "gif" ? ["1:1"] : (selectedSku?.aspectRatios ?? [])
								}
								value={aspectRatio}
								onChange={(nextAspectRatio) => {
									setAspectRatio(nextAspectRatio);
									setSubmitError(undefined);
								}}
								modeLabel={selectedProductLabel || t("modes.selectionPending")}
								skuMatrix={selectedProduct?.skuMatrix}
								skuKey={selectedSkuKey ?? undefined}
								onSkuChange={changeSku}
								controlValues={controlValues}
								onControlChange={changeControl}
								disabled={isBusy}
								tone="dark"
								labels={outputSettingsLabels}
							/>
						</div>

						{generateButton("landing")}
					</div>

					{unavailableHelp}
					{challenge}
					{draftAlert("landing")}
					{submitAlert("landing")}
				</form>
			</div>

			<div
				data-test="landing-generator-help"
				className="mt-3 gap-x-5 gap-y-1 px-2 text-xs leading-5 mx-auto flex max-w-[76rem] flex-wrap items-center text-[#a99db2]"
			>
				<output
					id="landing-stage-status"
					data-test="landing-stage"
					data-stage={stage}
					data-guidance={disabledReason ?? ""}
					className={canSubmit ? "sr-only" : "font-semibold text-[#ddd4e4]"}
					aria-live="polite"
				>
					{statusLabel}
				</output>
				{referencePair && (
					<span>
						Both images upload privately after sign-in. Only starting the edit uses credits.
					</span>
				)}
				{!referencePair &&
					!paidTemplate &&
					selectedProduct &&
					capabilityUsable &&
					((!file && !requireReference) ||
						!selectedGuestTrial ||
						allowanceReason === "TRIAL_AVAILABLE") && (
						<span className="gap-1.5 inline-flex items-center" data-generation-guidance="">
							<SparklesIcon className="size-3.5 text-[#b79cff]" aria-hidden="true" />
							{!file && !requireReference
								? studio("generation.textHint")
								: !selectedGuestTrial
									? t(freeAccountSelection ? "freeAccountAccess" : "qualityAccess", {
											model: selectedProduct.label,
										})
									: allowanceReason === "TRIAL_AVAILABLE"
										? t("freeQueue")
										: null}
						</span>
					)}
				{!referencePair && (file || requireReference) && (
					<span className="gap-1.5 sm:ml-auto inline-flex items-center">
						<LockKeyholeIcon className="size-3.5 text-emerald-300" aria-hidden="true" />
						{t("temporaryResult")}
					</span>
				)}
			</div>

			{!toolComposer && !presetOnly && isDockVisible && (
				<aside
					ref={floatingDockRef}
					data-viewport-editor-dock=""
					data-test="floating-editor-dock"
					aria-label={t("floating.label")}
					className={`right-2 left-2 sm:right-4 sm:left-4 animate-in fade-in slide-in-from-bottom-4 pointer-events-none fixed z-[70] duration-300 motion-reduce:animate-none ${dockStyles.position}`}
				>
					<div
						className={`backdrop-blur-2xl pointer-events-auto mx-auto rounded-[1.45rem] border border-[#b79cff]/30 bg-[#2b2137]/96 shadow-[0_28px_90px_-28px_rgba(0,0,0,0.95),0_18px_54px_-28px_rgba(169,139,255,0.9)] transition-[max-width] duration-300 motion-reduce:transition-none ${dockStyles.scrollPanel} ${isDockExpanded ? "max-w-[60rem]" : "max-w-[52rem]"}`}
					>
						{isDockExpanded ? (
							<form
								id="floating-editor-panel"
								data-test="floating-editor-expanded"
								aria-label={t("floating.label")}
								className="p-3 sm:p-4"
								onSubmit={(event) => void submit(event)}
							>
								<div className="mb-3 flex items-center justify-between">
									<p className="text-sm font-semibold text-white">{t("floating.label")}</p>
									<button
										type="button"
										className="size-11 hover:bg-white/[0.06] hover:text-white grid place-items-center rounded-full text-[#b7acbf] transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#b79cff]"
										onClick={() => {
											setIsDockExpanded(false);
											requestAnimationFrame(() => floatingExpandRef.current?.focus());
										}}
										aria-label={t("floating.collapse")}
									>
										<ChevronDownIcon className="size-5" aria-hidden="true" />
									</button>
								</div>

								<div className="gap-3 sm:grid-cols-[8rem_minmax(0,1fr)] grid grid-cols-[4.75rem_minmax(0,1fr)]">
									<button
										type="button"
										className="group min-h-28 sm:min-h-32 border-white/20 bg-black/10 hover:bg-white/[0.035] relative flex items-center justify-center overflow-hidden rounded-xl border border-dashed text-center transition hover:border-[#c9b9ff]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#b79cff] motion-reduce:transition-none"
										onClick={() => {
											openReferencePicker();
										}}
										onDragEnter={handleDragOver}
										onDragOver={handleDragOver}
										onDragLeave={() => setIsDragging(false)}
										onDrop={handleDrop}
										disabled={isBusy}
										aria-label={file ? t("replaceImage") : t("floating.upload")}
									>
										{previewUrl ? (
											<Image
												src={previewUrl}
												alt={t("previewAlt", { fileName: file?.name ?? "" })}
												fill
												unoptimized
												className="object-cover"
											/>
										) : (
											<span className="gap-2 text-xs font-semibold flex flex-col items-center text-[#c9b9ff]">
												<ImagePlusIcon className="size-5" aria-hidden="true" />
												{t("floating.upload")}
											</span>
										)}
									</button>

									<div className="min-w-0 relative overflow-hidden rounded-xl focus-within:ring-1 focus-within:ring-[#b79cff]/30 focus-within:ring-inset">
										<label htmlFor="floating-edit-prompt" className="sr-only">
											{t("prompt")}
										</label>
										<Textarea
											ref={floatingPromptRef}
											id="floating-edit-prompt"
											rows={4}
											required
											minLength={promptContract?.minimumPromptLength ?? 1}
											maxLength={maximumPromptLength}
											value={prompt}
											disabled={isBusy}
											placeholder={t("placeholder")}
											className="min-h-28 p-4 sm:min-h-32 text-base leading-6 text-white resize-none border-0 bg-transparent shadow-none placeholder:text-[#a99db2] focus-visible:ring-0"
											onChange={(event) => {
												draftInteractionRevision.current += 1;
												setPrompt(event.target.value);
											}}
										/>
									</div>
								</div>

								<div className="mt-2 gap-2 flex flex-wrap items-center">
									<ImageModelSelector
										idPrefix="floating"
										products={modelOptions}
										value={selectedProductKey}
										skuKey={selectedSkuKey}
										valueLabel={selectedProductFallbackLabel}
										disabled={isBusy || !capabilityUsable}
										onChange={changeModel}
									/>

									<div className="min-w-0 max-w-full">
										<ImageOutputSettings
											lockAspectRatio={lockAspectRatio}
											idPrefix="floating"
											aspectRatios={
												controlValues.outputFormat === "gif"
													? ["1:1"]
													: (selectedSku?.aspectRatios ?? [])
											}
											value={aspectRatio}
											onChange={(nextAspectRatio) => {
												setAspectRatio(nextAspectRatio);
												setSubmitError(undefined);
											}}
											modeLabel={selectedProductLabel || t("modes.selectionPending")}
											skuMatrix={selectedProduct?.skuMatrix}
											skuKey={selectedSkuKey ?? undefined}
											onSkuChange={changeSku}
											controlValues={controlValues}
											onControlChange={changeControl}
											disabled={isBusy}
											tone="dark"
											labels={outputSettingsLabels}
										/>
									</div>

									{generateButton("floating")}
								</div>

								<div className="mt-2 gap-x-4 gap-y-1 text-xs sm:flex-row flex flex-col text-[#b7acbf]">
									<span id="floating-stage-status" className="font-semibold text-[#ddd4e4]">
										{statusLabel}
									</span>
									<span className="sm:ml-auto">
										{mustReplaceReference
											? t("replaceImage")
											: file
												? t("floating.imageReady")
												: t("floating.upload")}
									</span>
								</div>
								{unavailableHelp}
								{fileError && (
									<p className="mt-2 text-sm text-red-300" role="alert">
										{fileError}
									</p>
								)}
								{draftAlert("floating")}
								{submitAlert("floating")}
							</form>
						) : (
							<div data-test="floating-editor-collapsed" className="gap-2 p-2 flex items-center">
								<button
									type="button"
									className="size-12 border-white/10 relative grid shrink-0 place-items-center overflow-hidden rounded-xl border bg-[#1b1425] text-[#c9b9ff] transition hover:border-[#b79cff]/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#b79cff]"
									disabled={isBusy}
									onClick={() => {
										openReferencePicker();
									}}
									aria-label={t("floating.upload")}
								>
									{previewUrl ? (
										<Image src={previewUrl} alt="" fill unoptimized className="object-cover" />
									) : (
										<ImagePlusIcon className="size-5" aria-hidden="true" />
									)}
								</button>
								<button
									ref={floatingExpandRef}
									type="button"
									className="min-h-12 min-w-0 px-2 text-sm font-medium hover:text-white flex-1 truncate rounded-lg text-left text-[#f0eaf5] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#b79cff]"
									onClick={() => setIsDockExpanded(true)}
									aria-label={t("floating.open")}
									aria-expanded={isDockExpanded}
									aria-controls="floating-editor-panel"
								>
									<span className={prompt ? "text-[#f0eaf5]" : "text-[#8f8399]"}>
										{prompt || t("placeholder")}
									</span>
								</button>
								<button
									type="button"
									className="size-12 text-white focus-visible:outline-violet-200 grid shrink-0 place-items-center rounded-full bg-[#6c4dff] shadow-[0_12px_28px_-12px_rgba(108,77,255,0.95)] transition hover:bg-[#7d63ff] focus-visible:outline-2 focus-visible:outline-offset-2"
									onClick={() => setIsDockExpanded(true)}
									aria-label={t("floating.expand")}
									aria-expanded={isDockExpanded}
									aria-controls="floating-editor-panel"
								>
									<ArrowUpIcon className="size-5" aria-hidden="true" />
								</button>
							</div>
						)}
					</div>
				</aside>
			)}
			{paidTemplate && (
				<PaidTemplateDialog
					open={paidDialogOpen && workspace?.mode !== "video"}
					onOpenChange={setPaidDialogOpen}
					onImagePass={() => void submit({ preventDefault() {} }, "image-pass")}
					onPlans={() => void submit({ preventDefault() {} }, "plans")}
					busy={isBusy}
					storageUnavailable={textDraftError}
				/>
			)}
		</>
	);
}

// Validate the local preview before carrying a pair across sign-in. A file's
// extension and browser-reported content type alone do not prove it decodes.
async function checkPairPreview(file: File) {
	const image = new window.Image();
	const url = URL.createObjectURL(file);
	try {
		image.src = url;
		await image.decode();
	} finally {
		URL.revokeObjectURL(url);
	}
}

function fileErrorMessage(
	error: unknown,
	t: ReturnType<typeof useTranslations>,
	maximumMegabytes: number,
): string {
	if (!(error instanceof Error)) return t("fileErrors.read");
	if (error.message === "SOURCE_IMAGE_EMPTY") return t("fileErrors.empty");
	if (error.message === "SOURCE_IMAGE_TYPE_UNSUPPORTED") return t("fileErrors.type");
	if (error.message === "SOURCE_IMAGE_HEIC_UNSUPPORTED") return t("fileErrors.heicUnsupported");
	if (error.message === "SOURCE_IMAGE_DIMENSIONS_TOO_LARGE") return t("fileErrors.dimensions");
	if (error.message === "SOURCE_IMAGE_TOO_LARGE") {
		return t("fileErrors.size", { megabytes: maximumMegabytes });
	}
	return t("fileErrors.read");
}

function createAttemptKey(): string {
	return typeof crypto.randomUUID === "function"
		? crypto.randomUUID()
		: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

async function nextAnimationFrame(): Promise<void> {
	await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}
