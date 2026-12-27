"use client";

import { useSession } from "@auth/hooks/use-session";
import { zodResolver } from "@hookform/resolvers/zod";
import { PhotoStarters } from "@media/components/editor/PhotoStarters";
import { photoStarters, supportsPhotoStarters } from "@media/lib/photo-starters";
import { useToolComposer } from "@media/lib/tool-composer-context";
import {
	imageToolReturnHref,
	REFERENCE_EDITOR_PATH,
	scopedImageToolPath,
} from "@media/lib/tool-return-path";
import { CreditBalanceSummary } from "@payments/components/CreditBalanceSummary";
import { EarnCreditsButton } from "@payments/components/CreditRewardsProvider";
import { EditorUpgradeDialog } from "@payments/components/EditorUpgradeDialog";
import { PaidTemplateDialog } from "@payments/components/PaidTemplateDialog";
import { SelectedImagePassOffer } from "@payments/components/SelectedImagePassOffer";
import { useUpgrade } from "@payments/components/upgrade-context";
import { createChoosePlanPath, stageEditorUpgradeDraft } from "@payments/lib/editor-upgrade";
import {
	clearPaidTemplatePurchase,
	readPaidTemplatePurchase,
} from "@payments/lib/paid-template-purchase";
import { getImageGenerationCredits, getImageProductSelectionContract } from "@repo/config/client";
import {
	EZPIC_PRODUCT_KEYS,
	IMAGE_SKU_KEYS,
	getPlanEntitlement,
	parseImageSelection,
	type ImageAspectRatio,
	type ImageSkuKey,
} from "@repo/config/client";
import {
	DEFAULT_REFERENCE_IMAGE_PRODUCT,
	supportsReferencePair,
} from "@repo/config/reference-image-editor";
import { Alert, AlertDescription } from "@repo/ui/components/alert";
import { Button } from "@repo/ui/components/button";
import { textLengthBucket, generationErrorCategory } from "@repo/utils/lib/generation-diagnostics";
import { STUDIO_ASSET_SELECTED_EVENT } from "@shared/components/studio/studio-context";
import { useGenerationAnalytics, trackGenerationAction } from "@shared/hooks/generation-analytics";
import { useRouter } from "@shared/hooks/router";
import {
	createJourneyReference,
	rememberJourneyJob,
	trackGenerationJourney,
} from "@shared/lib/generation-journey";
import { saasGrowthFunnel } from "@shared/lib/growth-analytics";
import { captureCheckoutTrigger } from "@shared/lib/purchase-attribution";
import { useLocale, useTranslations } from "next-intl";
import {
	type Ref,
	useCallback,
	useEffect,
	useEffectEvent,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import { useForm } from "react-hook-form";

import { useEffectEditor, useEffectEditorBinding } from "../../effects/lib/editor-context";
import {
	applyEffectPresetToValues,
	hasEffectPresetChanges,
	isEffectSelectionAvailable,
} from "../../effects/lib/editor-selection";
import { ReferencePair, appendReferenceExample } from "../../landing/components/ReferencePair";
import {
	listenForLandingPrompt,
	type LandingPromptSelectedDetail,
} from "../../landing/lib/prompt-selection";
import { useShowcasePrompt } from "../../landing/lib/use-showcase-prompt";
import { trackPortraitAction } from "../../portrait-trends/lib/analytics";
import { ANIMAL_PATH } from "../../portrait-trends/lib/paths";
import { useGeneration } from "../hooks/use-generation";
import type { PendingUpload } from "../hooks/use-media-upload";
import {
	replaceImageModelInUrl,
	useModelNavigation,
	useRequestedImageModel,
	useRequestedImageOutputFormat,
} from "../hooks/use-model-navigation";
import { usePageVisible } from "../hooks/use-page-visible";
import { useReferencePromptCapture } from "../hooks/use-reference-prompt-capture";
import { creditAccountOwnerId } from "../lib/credit-account-query";
import {
	getEditorErrorKey,
	getModerationErrorReason,
	getPromptSafetyOutcome,
} from "../lib/editor-error";
import {
	isEditorProductKey,
	DEFAULT_EDITOR_PRODUCT_KEY,
	type EditorProductKey,
} from "../lib/editor-recovery";
import type { EditorWorkspaceState } from "../lib/editor-workspace-state";
import {
	buildGenerationInput,
	type GenerationFormValues,
	generationFormValuesSchema,
} from "../lib/form-schema";
import { useGenerationMode } from "../lib/generation-mode-context";
import { observeGenerationNsfwRejection } from "../lib/generation-nsfw-observation";
import { imageCatalog } from "../lib/image-catalog";
import { imagePassCoversSku, imagePassIncludesSkuAccess } from "../lib/image-pass-eligibility";
import {
	constrainImageSpecMatrixToOutputFormat,
	constrainImageSpecMatrixToRaster,
	getDefaultImageSpecCell,
	getImageSpecCell,
	type ImageSpecControlChangeKey,
	publicImageAspectRatios,
	resolveImageSpecControlValues,
	type PublicImageSpecCell,
} from "../lib/image-sku-selection";
import { isPaidTemplateSelection, paidTemplateSpecMatrix } from "../lib/paid-template-selection";
import { observeGenerationJobVisibility } from "../lib/preview-timing";
import type { TemporaryReferenceReceipt } from "../lib/temporary-reference-upload";
import { useToolPrompt, useToolPromptBinding } from "../lib/tool-prompt-context";
import { saveWorkspaceDraft } from "../lib/workspace-draft";
import { ContentSafetyNotice } from "./ContentSafetyNotice";
import { ComposerHeader } from "./editor/ComposerHeader";
import { ImageSourcePanel } from "./editor/ImageSourcePanel";
import { PromptPanel } from "./editor/PromptPanel";
import { RegisteredEditorDock } from "./editor/RegisteredEditorDock";
import { ImageFundingSelector, type ImageFundingSource } from "./ImageFundingSelector";
import { ImageModelSelector } from "./ImageModelSelector";
import { ImageOutputSettings } from "./ImageOutputSettings";
import type { PhotoPicker } from "./MediaUploader";

import "./editor/generation-composer.css";

type GenerationClick = { actionRef?: string; startedAt: number };

export function GenerationForm({
	photoActionRef,
	onCreated,
	onGenerationStart,
	onSubmissionNotice,
	onDraftChange,
	onSourceChanged,
	ready = true,
	jobId = null,
	initialDraft,
	initialTemporaryReference,
	initialReferenceFile,
	initialSecondaryReference,
	initialSecondaryFile,
	initialFundingSource,
	workspaceDraftPath = "/create",
	initialProductKey,
	allowedProductKeys = [...EZPIC_PRODUCT_KEYS],
	allowedImageSkuKeys = [...IMAGE_SKU_KEYS],
	initialSourceReady = false,
	parentJobId,
	requireReference: referenceRequired = false,
	layout = "default",
}: {
	photoActionRef?: Ref<(detail: LandingPromptSelectedDetail) => boolean>;
	onCreated: (jobId: string) => void;
	onGenerationStart?: () => void;
	onSubmissionNotice?: (heading: HTMLHeadingElement | null) => void;
	onDraftChange?: (
		values: GenerationFormValues,
		reference?: TemporaryReferenceReceipt,
		fundingSource?: ImageFundingSource,
		submitted?: true,
		secondaryReference?: TemporaryReferenceReceipt,
		automaticPhotoPrompt?: true,
	) => void;
	initialTemporaryReference?: TemporaryReferenceReceipt;
	initialReferenceFile?: File;
	initialSecondaryReference?: TemporaryReferenceReceipt;
	initialSecondaryFile?: File;
	initialFundingSource?: ImageFundingSource;
	workspaceDraftPath?: string;
	onSourceChanged?: (slot: "primary" | "secondary") => void;
	ready?: boolean;
	jobId?: string | null;
	initialDraft?: EditorWorkspaceState["initialDraft"];
	initialProductKey?: EditorProductKey;
	allowedProductKeys?: EditorProductKey[];
	allowedImageSkuKeys?: ImageSkuKey[];
	initialSourceReady?: boolean;
	parentJobId?: string | null;
	requireReference?: boolean;
	layout?: "default" | "minimal";
}) {
	const session = useSession();
	const ownerId = creditAccountOwnerId(session);
	const currentOwner = useRef(ownerId);
	const currentJobId = useRef(jobId);
	currentJobId.current = jobId;
	const actionVersion = useRef(0);
	const mounted = useRef(true);
	const submittingRef = useRef<object | null>(null);
	const photoPicker = useRef<PhotoPicker>(null);
	const secondaryPicker = useRef<PhotoPicker>(null);
	const [waiting, setWaiting] = useState<{
		request: AbortSignal;
		selection: string;
		click: GenerationClick;
		receipt?: TemporaryReferenceReceipt;
	} | null>(null);
	const acceptedJob = useRef<{ id: string; ownerId: string } | null>(null);
	const [duplicateWarning, setDuplicateWarning] = useState<{
		ownerId: string;
		version: number;
		jobId: string | null;
		click: GenerationClick;
	} | null>(null);
	if (currentOwner.current !== ownerId) {
		currentOwner.current = ownerId;
		actionVersion.current += 1;
		submittingRef.current = null;
		acceptedJob.current = null;
		setWaiting(null);
		setDuplicateWarning(null);
	}
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			actionVersion.current += 1;
		};
	}, []);
	const effectEditor = useEffectEditor();
	const effectPreset = effectEditor?.selectedPreset;
	const toolPrompt = useToolPrompt();
	const animalTwin = toolPrompt?.returnPath === ANIMAL_PATH;
	const presetOnly = toolPrompt?.presetOnly === true;
	const submittedPreset = useRef<{ ownerId: string; prompt: string } | null>(null);
	const presetPrompt = presetOnly
		? submittedPreset.current && submittedPreset.current.ownerId === ownerId
			? submittedPreset.current.prompt
			: toolPrompt.initialPrompt
		: undefined;
	const paidTemplate =
		effectEditor?.effect.generationAccess === "paid" || toolPrompt?.generationAccess === "paid";
	const purchaseEffectId = effectEditor?.effect.id ?? toolPrompt?.returnPath;
	const purchasePresetId = effectPreset?.id ?? "paid-tool-v1";
	const toolComposer = useToolComposer();
	const referenceSuspended = toolPrompt?.suspendReference === true;
	const rasterOnly = toolPrompt?.rasterOnly === true;
	const lockAspectRatio = toolPrompt?.lockAspectRatio === true;
	const presetRatio = presetOnly && lockAspectRatio ? toolPrompt.initialAspectRatio : undefined;
	const screenCopy = useTranslations("christmas");
	// Restored local files use the ordinary upload path before they become usable inputs.
	const requireReference =
		!referenceSuspended &&
		(referenceRequired ||
			toolPrompt?.requireReference === true ||
			effectPreset?.inputRequirement === "required" ||
			(initialDraft?.input.kind === "image-to-image" && !initialDraft.input.sourceAssetId));
	const effects = useTranslations("effects.editor");
	const locale = useLocale();
	const showReferencePair =
		workspaceDraftPath === REFERENCE_EDITOR_PATH &&
		toolPrompt?.returnPath === REFERENCE_EDITOR_PATH;
	const acceptsPhotoExamples = !paidTemplate && !effectEditor && (!toolPrompt || showReferencePair);
	const [reviewLook, setReviewLook] = useState(false);
	const openUpgrade = useUpgrade();
	const t = useTranslations("media.create");
	const pass = useTranslations("imagePass");
	const [ownedFunding, setOwnedFunding] = useState<{
		ownerId: string | null;
		source: ImageFundingSource;
	} | null>(ownerId && initialFundingSource ? { ownerId, source: initialFundingSource } : null);
	const fundingSource = ownedFunding?.ownerId === ownerId ? ownedFunding.source : "CREDITS";
	const studio = useTranslations("studio");
	const photoPrompts = useTranslations("home.quickStartPrompts");
	const composer = useTranslations("studio.composer");
	const imageToImage = useTranslations("imageToImage");
	const outputFormatFromUrl = useRequestedImageOutputFormat();
	const requestedOutputFormat = rasterOnly ? undefined : outputFormatFromUrl;
	const router = useRouter();
	const [hasSource, setHasSource] = useState(Boolean(initialDraft?.input.sourceAssetId));
	const [temporaryReference, setTemporaryReference] = useState<
		TemporaryReferenceReceipt | undefined
	>(
		initialTemporaryReference?.assetId === initialDraft?.input.sourceAssetId
			? initialTemporaryReference
			: undefined,
	);
	const [secondaryReference, setSecondaryReference] = useState<
		TemporaryReferenceReceipt | undefined
	>(
		showReferencePair && initialSecondaryReference?.assetId === initialDraft?.input.referenceAssetId
			? initialSecondaryReference
			: undefined,
	);
	const [secondaryFile, setSecondaryFile] = useState<File | null>(null);
	const [sample, setSample] = useState<{ file: File; revision: number } | null>(null);
	const [secondaryReady, setSecondaryReady] = useState(false);
	const [secondaryUpload, setSecondaryUpload] = useState<PendingUpload>(null);
	const secondaryPendingRef = useRef<PendingUpload>(null);
	const generation = useGeneration({
		parentJobId: !referenceSuspended && hasSource && !temporaryReference ? parentJobId : null,
		ownerId,
	});
	// Keep recovery markup stable until the private draft is ready for input.
	const products = useMemo(
		() =>
			(ready ? imageCatalog.products : [])
				.filter((product) => !showReferencePair || supportsReferencePair(product.key))
				.map((product) =>
					rasterOnly && product.skuMatrix
						? { ...product, skuMatrix: constrainImageSpecMatrixToRaster(product.skuMatrix) }
						: product,
				)
				.filter(
					(product) => !rasterOnly || !product.skuMatrix || product.skuMatrix.cells.length > 0,
				)
				.map((product) =>
					paidTemplate && product.skuMatrix
						? {
								...product,
								skuMatrix: paidTemplateSpecMatrix(product.skuMatrix, product.key),
							}
						: product,
				)
				.filter((product) => !paidTemplate || Boolean(product.skuMatrix?.cells.length))
				.map((product) =>
					requestedOutputFormat && product.skuMatrix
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
						product.skuMatrix?.cells.some((cell) =>
							cell.controls.some(
								(control) =>
									control.key === "outputFormat" &&
									control.options.some((option) => option.key === requestedOutputFormat),
							),
						),
				)
				.map((product) =>
					isEditorProductKey(product.key)
						? {
								...product,
								label: t(`products.${product.key}.label`),
								description: t(`products.${product.key}.description`),
								...(product.skuMatrix
									? {
											skuMatrix: {
												...product.skuMatrix,
												cells: product.skuMatrix.cells.map((cell) => ({
													...cell,
													label: t(`skus.${cell.skuKey}.label`),
												})),
											},
										}
									: {}),
							}
						: product,
				),
		[ready, t, requestedOutputFormat, paidTemplate, rasterOnly, showReferencePair],
	);
	const [sourceReady, setSourceReady] = useState<boolean | null>(
		!showReferencePair && initialSourceReady,
	);
	const [sourceUpload, setSourceUpload] = useState<PendingUpload>(null);
	const sourcePending = Boolean(sourceUpload || (showReferencePair && secondaryUpload));
	const sourcePendingRef = useRef<PendingUpload>(null);
	const [upgradeOpen, setUpgradeOpen] = useState(false);
	const active = useGenerationMode()?.mode !== "video";
	const activeRef = useRef(active);
	activeRef.current = active;
	useEffect(() => {
		if (
			!jobId ||
			!active ||
			acceptedJob.current?.id !== jobId ||
			acceptedJob.current.ownerId !== ownerId
		)
			return;
		// This measures the committed task region (including its loading state),
		// independently of getJob detail readiness and output preview delivery.
		return observeGenerationJobVisibility(
			jobId,
			document.getElementById("current-editor-result"),
			() => mounted.current && currentJobId.current === jobId && currentOwner.current === ownerId,
		);
	}, [jobId, active, ownerId]);
	useEffect(() => {
		if (!active) setUpgradeOpen(false);
	}, [active]);
	const [upgradeStorageUnavailable, setUpgradeStorageUnavailable] = useState(false);
	const requestedModel = useRequestedImageModel();
	const examplePrompt = useShowcasePrompt();
	const offerPhotoStarters =
		!effectEditor &&
		!toolPrompt &&
		!toolComposer &&
		supportsPhotoStarters(workspaceDraftPath, locale);
	const restoredStarter =
		offerPhotoStarters &&
		initialDraft?.automaticPhotoPrompt &&
		initialDraft.input.prompt === photoStarters[0].prompt;
	const hasInitialPhoto = Boolean(initialDraft?.input.sourceAssetId || initialReferenceFile);
	// Clearing a field is also a deliberate edit. Its empty value alone cannot tell us that.
	const promptSource = useRef<"untouched" | "automatic" | "user">(
		restoredStarter && hasInitialPhoto
			? "automatic"
			: initialDraft || initialReferenceFile || examplePrompt
				? "user"
				: "untouched",
	);
	const preferredProductKey =
		(paidTemplate &&
		!isPaidTemplateSelection({
			productKey: initialDraft?.productKey,
			skuKey: initialDraft?.input.skuKey,
		})
			? (effectPreset?.productKey ??
				(isEditorProductKey(requestedModel) &&
				getImageProductSelectionContract(requestedModel)?.cells.some((cell) =>
					isPaidTemplateSelection({ productKey: requestedModel, skuKey: cell.skuKey }),
				)
					? requestedModel
					: "image-gpt-image-2-6-sunburst"))
			: undefined) ??
		initialProductKey ??
		(effectPreset ? (initialDraft?.productKey ?? effectPreset.productKey) : undefined) ??
		initialDraft?.productKey ??
		(requestedModel && isEditorProductKey(requestedModel)
			? requestedModel
			: showReferencePair
				? DEFAULT_REFERENCE_IMAGE_PRODUCT
				: DEFAULT_EDITOR_PRODUCT_KEY);
	const resolvedInitialProductKey =
		showReferencePair && !supportsReferencePair(preferredProductKey)
			? DEFAULT_REFERENCE_IMAGE_PRODUCT
			: preferredProductKey;
	const initialContract = getImageProductSelectionContract(resolvedInitialProductKey)!;
	const initialDefaultSkuKey = paidTemplate
		? (initialContract.cells.find((cell) =>
				isPaidTemplateSelection({ productKey: resolvedInitialProductKey, skuKey: cell.skuKey }),
			)?.skuKey ?? initialContract.defaultSkuKey)
		: initialContract.defaultSkuKey;
	const initialSelection =
		initialDraft?.productKey === resolvedInitialProductKey &&
		(!paidTemplate ||
			isPaidTemplateSelection({
				productKey: initialDraft.productKey,
				skuKey: initialDraft.input.skuKey,
			}))
			? initialDraft.input
			: effectPreset?.parameters;
	const form = useForm<GenerationFormValues>({
		resolver: zodResolver(generationFormValuesSchema),
		mode: "onChange",
		defaultValues: {
			productKey: resolvedInitialProductKey,
			skuKey: initialSelection?.skuKey ?? initialDefaultSkuKey,
			prompt:
				presetPrompt ??
				(restoredStarter && !hasInitialPhoto ? "" : initialDraft?.input.prompt) ??
				effectPreset?.prompt ??
				toolPrompt?.initialPrompt ??
				examplePrompt,
			sourceAssetId: initialDraft?.input.sourceAssetId ?? "",
			...(showReferencePair
				? { referenceAssetId: initialDraft?.input.referenceAssetId ?? "" }
				: {}),
			aspectRatio:
				presetRatio ??
				initialSelection?.aspectRatio ??
				toolPrompt?.initialAspectRatio ??
				(requestedOutputFormat === "gif" && !initialDraft
					? "1:1"
					: initialContract.defaultAspectRatio),
			outputFormat:
				initialSelection?.outputFormat ?? (!initialDraft ? requestedOutputFormat : undefined),
			frameCount: initialDraft?.input.frameCount,
			frameDurationMs: initialDraft?.input.frameDurationMs,
			background: initialSelection?.background,
		},
	});
	const watched = form.watch();
	const values = presetOnly
		? { ...watched, prompt: presetPrompt!, aspectRatio: presetRatio ?? watched.aspectRatio }
		: watched;
	const product = products.find((candidate) => candidate.key === values.productKey);
	const passSelected = fundingSource === "IMAGE_PASS";
	const { data: balance, isError: balanceFailed } = generation.creditAccount;
	const passBalance = balance?.imagePass;
	const passAvailable = passBalance?.available;
	// A balance-read outage is not an admission verdict. Submit the selected funding
	// source once and let the authoritative quote/reservation validate current funds.
	const passAccessUnknown = Boolean(balanceFailed || !passBalance);
	// Coverage and independent model access come from the owner's frozen grants.
	const passSkuAllowed = imagePassCoversSku(passBalance, values.skuKey);
	const passReady =
		passSelected && (passAccessUnknown || (passSkuAllowed && (passAvailable ?? 0) >= 1));
	const paidSelectionValid = !paidTemplate || isPaidTemplateSelection(values);
	const hasPaidCreditAccess =
		balance?.hasPaidImageAccess ??
		allowedProductKeys.some((key) => !getPlanEntitlement("free").allowedProducts.includes(key));
	function modelAccessAllowed(productKey: EditorProductKey, skuKey: unknown) {
		if (
			paidTemplate &&
			!isPaidTemplateSelection({ productKey, skuKey: typeof skuKey === "string" ? skuKey : null })
		)
			return false;
		return (
			hasPaidCreditAccess ||
			(!paidTemplate &&
				allowedProductKeys.includes(productKey) &&
				allowedImageSkuKeys.includes(skuKey as ImageSkuKey)) ||
			(!paidTemplate &&
				!passSelected &&
				balance?.adminTestSkuKeys?.includes(skuKey as ImageSkuKey)) ||
			(passSelected &&
				(passAccessUnknown ||
					((passAvailable ?? 0) >= 1 && imagePassIncludesSkuAccess(passBalance, skuKey))))
		);
	}
	const upgradeRequired = Boolean(product && !modelAccessAllowed(values.productKey, values.skuKey));
	const selectedCell = getImageSpecCell(product?.skuMatrix, values.skuKey);
	const effectSelectionUnavailable = Boolean(
		ready &&
		(effectEditor || paidTemplate) &&
		(!paidSelectionValid || !isEffectSelectionAvailable(values, products)),
	);
	const supportedAspectRatios = useMemo(
		() =>
			!rasterOnly && values.outputFormat === "gif"
				? ["1:1" as const]
				: publicImageAspectRatios(selectedCell),
		[values.outputFormat, selectedCell, rasterOnly],
	);
	const screenRatioUnavailable =
		lockAspectRatio && Boolean(selectedCell) && !supportedAspectRatios.includes(values.aspectRatio);
	const controlValues = useMemo(
		() =>
			resolveImageSpecControlValues(selectedCell, {
				outputFormat: values.outputFormat,
				background: values.background,
				frameCount: values.frameCount,
				frameDurationMs: values.frameDurationMs,
			}),
		[
			selectedCell,
			values.background,
			values.outputFormat,
			values.frameCount,
			values.frameDurationMs,
		],
	);
	const validSelection = Boolean(
		product &&
		selectedCell &&
		!effectSelectionUnavailable &&
		supportedAspectRatios.includes(values.aspectRatio) &&
		values.prompt.trim(),
	);
	const input = useMemo(() => {
		if (
			!validSelection ||
			sourcePending ||
			(showReferencePair &&
				(reviewLook ||
					!sourceReady ||
					!values.sourceAssetId ||
					!values.referenceAssetId ||
					!secondaryReady ||
					values.sourceAssetId === values.referenceAssetId ||
					!supportsReferencePair(values.productKey))) ||
			(!referenceSuspended && Boolean(values.sourceAssetId) && !sourceReady) ||
			(requireReference && !values.sourceAssetId)
		) {
			return null;
		}
		try {
			return buildGenerationInput({
				kind: !referenceSuspended && values.sourceAssetId ? "image-to-image" : "text-to-image",
				prompt: values.prompt,
				...(!referenceSuspended && values.sourceAssetId
					? { sourceAssetId: values.sourceAssetId }
					: {}),
				...(showReferencePair ? { referenceAssetId: values.referenceAssetId } : {}),
				skuKey: values.skuKey,
				aspectRatio: values.aspectRatio,
				...controlValues,
			});
		} catch {
			return null;
		}
	}, [
		validSelection,
		controlValues,
		sourceReady,
		sourcePending,
		secondaryReady,
		showReferencePair,
		reviewLook,
		values.referenceAssetId,
		values.productKey,
		requireReference,
		referenceSuspended,
		values.aspectRatio,
		values.prompt,
		values.skuKey,
		values.sourceAssetId,
	]);
	const error = generation.createGeneration.error;
	const needsMainPhoto = requireReference && !values.sourceAssetId && !sourceUpload;
	const needsSecondPhoto = showReferencePair && !values.referenceAssetId && !secondaryUpload;
	const needsReferenceUpload = needsMainPhoto || needsSecondPhoto;
	const errorKey = getEditorErrorKey(error);
	useGenerationAnalytics(
		{
			mediaKind: "image",
			phase: error ? "blocked" : sourcePending ? "uploading" : "editing",
			publicModel: values.productKey,
			textLength: textLengthBucket(values.prompt.trim().length),
			inputCount:
				Number(!referenceSuspended && Boolean(values.sourceAssetId)) +
				Number(showReferencePair && Boolean(values.referenceAssetId)),
			...(error ? { reason: generationErrorCategory(errorKey) } : {}),
		},
		active,
	);
	const safetyOutcome = getPromptSafetyOutcome(error);
	const displayedCredits = selectedCell
		? getImageGenerationCredits({ skuKey: values.skuKey, ...controlValues })
		: product?.credits;
	const uploading =
		sourceUpload && sourceUpload !== "blocked" && !sourceUpload.aborted ? sourceUpload : null;
	const canWaitForUpload = Boolean(
		!showReferencePair &&
		uploading &&
		validSelection &&
		!referenceSuspended &&
		!upgradeRequired &&
		paidSelectionValid &&
		displayedCredits !== undefined &&
		(!passSelected || passReady),
	);
	const paidCreditBalance = balanceFailed ? undefined : balance?.spendableCredits;
	const paidCreditsInsufficient =
		displayedCredits !== undefined &&
		paidCreditBalance !== undefined &&
		Number(paidCreditBalance) < Number(displayedCredits);
	// A fresh balance may clear a previous shortage after earning credits.
	// Reset only the settled error display. Keep the draft and submission identity.
	const { reset: clearSubmissionError, submittedAt: lastSubmit } = generation.createGeneration;
	const refreshedAfterSubmit = generation.creditAccount.dataUpdatedAt > lastSubmit;
	useEffect(() => {
		if (
			errorKey === "insufficientCredits" &&
			refreshedAfterSubmit &&
			!upgradeRequired &&
			!passSelected &&
			displayedCredits !== undefined &&
			paidCreditBalance !== undefined &&
			!paidCreditsInsufficient &&
			balance?.creditDebt === "0"
		)
			clearSubmissionError();
	}, [
		errorKey,
		refreshedAfterSubmit,
		upgradeRequired,
		passSelected,
		displayedCredits,
		paidCreditBalance,
		paidCreditsInsufficient,
		balance?.creditDebt,
		clearSubmissionError,
	]);
	const ownedPassCanFund =
		passSkuAllowed &&
		(passAvailable ?? 0) > 0 &&
		(!upgradeRequired || imagePassIncludesSkuAccess(passBalance, values.skuKey));
	const balanceNeedsPass = !passSelected && paidCreditsInsufficient && !passAccessUnknown;
	const pageVisible = usePageVisible();
	const preparationActions = useRef(generation);
	preparationActions.current = generation;
	// Draft identity must stay stable while a restored image is being reauthorized.
	// Only the server can approve, price or replay an explicit submission.
	const draftKey = JSON.stringify([
		ownerId,
		paidTemplate,
		values,
		fundingSource,
		referenceSuspended,
		temporaryReference?.token,
		secondaryReference?.token,
		parentJobId,
	]);
	const submittedKey = useRef(initialDraft?.submitted ? draftKey : null);
	const submitted = submittedKey.current === draftKey;
	// Submitted prompts are already part of the job. Only capture drafts.
	useReferencePromptCapture({
		ownerId,
		assetId: values.sourceAssetId,
		productKey: values.productKey,
		prompt: values.prompt,
		enabled:
			active &&
			pageVisible &&
			ready &&
			!referenceSuspended &&
			!sourcePending &&
			!waiting &&
			!generation.createGeneration.isPending &&
			!submitted,
	});
	useEffect(() => {
		if (
			!active ||
			!pageVisible ||
			!ready ||
			!ownerId ||
			!input ||
			submitted ||
			waiting ||
			sourcePending ||
			upgradeRequired ||
			!paidSelectionValid ||
			displayedCredits === undefined ||
			(passSelected ? !passReady : paidCreditsInsufficient)
		)
			return;
		// One quiet-period preparation for a complete draft. No visible review stage,
		// no reservation, and no repeated timer after it completes.
		const timer = setTimeout(() => {
			if (
				submittingRef.current ||
				submittedKey.current === draftKey ||
				!activeRef.current ||
				secondaryPendingRef.current ||
				sourcePendingRef.current
			)
				return;
			const current = preparationActions.current;
			void current
				.prepareGeneration?.({
					productKey: values.productKey,
					...(paidTemplate ? { generationAccess: "paid" as const } : {}),
					input,
					expectedCredits: String(displayedCredits),
					fundingSource,
					temporaryReferenceToken: referenceSuspended ? undefined : temporaryReference?.token,
					...(showReferencePair && secondaryReference
						? { referenceTemporaryToken: secondaryReference.token }
						: {}),
				})
				.catch(() => undefined);
		}, 1_200);
		return () => clearTimeout(timer);
	}, [
		active,
		pageVisible,
		ready,
		ownerId,
		input,
		waiting,
		sourcePending,
		upgradeRequired,
		paidSelectionValid,
		paidTemplate,
		displayedCredits,
		passSelected,
		passReady,
		paidCreditsInsufficient,
		values.productKey,
		fundingSource,
		temporaryReference?.token,
		secondaryReference,
		showReferencePair,
		referenceSuspended,
		draftKey,
		submitted,
	]);
	// Use an owned eligible pass when credits cannot access the model, including GIF/SVG pages.
	// The selected pass and one-pass cost remain visible; never replace an explicit choice.
	useEffect(() => {
		if (
			ownerId &&
			ownedFunding?.ownerId !== ownerId &&
			!balanceFailed &&
			(passAvailable ?? 0) > 0 &&
			imagePassIncludesSkuAccess(passBalance, values.skuKey) &&
			((paidTemplate && (paidCreditsInsufficient || !hasPaidCreditAccess)) ||
				!(
					hasPaidCreditAccess ||
					(allowedProductKeys.includes(values.productKey) &&
						allowedImageSkuKeys.includes(values.skuKey)) ||
					balance?.adminTestSkuKeys?.includes(values.skuKey)
				))
		) {
			setOwnedFunding({ ownerId, source: "IMAGE_PASS" });
		}
	}, [
		paidTemplate,
		hasPaidCreditAccess,
		ownerId,
		ownedFunding,
		balanceFailed,
		passBalance,
		passAvailable,
		values.productKey,
		values.skuKey,
		allowedProductKeys,
		allowedImageSkuKeys,
		paidCreditsInsufficient,
		balance?.adminTestSkuKeys,
	]);
	const isImageEdit =
		!referenceSuspended && (requireReference || sourcePending || Boolean(values.sourceAssetId));
	const suggestionKeys = isImageEdit
		? ["background", "object", "lighting", "style"]
		: ["portrait", "product", "landscape", "illustration"];
	const suggestions = suggestionKeys.map((key) =>
		isImageEdit ? t(`suggestions.${key}`) : composer(`ideas.${key}.prompt`),
	);

	useEffect(() => {
		if (upgradeOpen) void saasGrowthFunnel.upgradePromptViewed(values.productKey);
	}, [upgradeOpen, values.productKey]);

	const invalidateGenerationAction = generation.beginNewAction;
	const beginNewAction = useCallback(() => {
		submittedPreset.current = null;
		actionVersion.current += 1;
		setWaiting(null);
		setDuplicateWarning(null);
		invalidateGenerationAction();
	}, [invalidateGenerationAction]);
	// Keep the normal form, quote and draft persistence on the selected preset without remounting the upload.
	const previousPreset = useRef(presetPrompt);
	useEffect(() => {
		if (presetPrompt === undefined) return;
		if (form.getValues("prompt") !== presetPrompt)
			form.setValue("prompt", presetPrompt, { shouldValidate: true });
		if (presetRatio && form.getValues("aspectRatio") !== presetRatio)
			form.setValue("aspectRatio", presetRatio, { shouldValidate: true });
		if (previousPreset.current !== presetPrompt) beginNewAction();
		previousPreset.current = presetPrompt;
	}, [form, presetPrompt, presetRatio, beginNewAction]);
	useEffectEditorBinding({
		prompt: values.prompt,
		busy: generation.createGeneration.isPending || sourcePending,
		hasCustomChanges: (preset) => hasEffectPresetChanges(form.getValues(), preset),
		applyPreset: (preset) => {
			form.reset(applyEffectPresetToValues(form.getValues(), preset));
			beginNewAction();
		},
	});
	const updateSourcePending = useCallback(
		(next: PendingUpload) => {
			const previous = sourcePendingRef.current;
			if (previous === next) return;
			sourcePendingRef.current = next;
			setSourceUpload(next);
			if (next && previous !== "blocked") beginNewAction();
		},
		[beginNewAction],
	);
	const updatePrompt = useCallback(
		(prompt: string) => {
			if (presetOnly) return;
			promptSource.current = "user";
			form.setValue("prompt", prompt, { shouldDirty: true, shouldValidate: true });
			beginNewAction();
		},
		[form, beginNewAction, presetOnly],
	);

	const startPhotoEdit = useCallback(() => {
		if (
			!ready ||
			!activeRef.current ||
			!mounted.current ||
			!ownerId ||
			currentOwner.current !== ownerId ||
			submittingRef.current ||
			waiting ||
			generation.createGeneration.isPending ||
			promptSource.current !== "untouched" ||
			form.getValues().prompt !== ""
		)
			return;
		// The picker has already invalidated the previous action and blocked text submission.
		promptSource.current = "automatic";
		form.setValue("prompt", photoStarters[0].prompt, { shouldDirty: true, shouldValidate: true });
	}, [ready, ownerId, waiting, generation.createGeneration.isPending, form]);

	const updateSourceAsset = useCallback(
		(sourceAssetId: string, reference?: TemporaryReferenceReceipt, request?: AbortSignal) => {
			// A pending upload can be discarded before an asset ID has been assigned.
			if (!sourceAssetId && promptSource.current === "automatic") {
				promptSource.current = "untouched";
				if (form.getValues().prompt === photoStarters[0].prompt)
					form.setValue("prompt", "", { shouldDirty: true, shouldValidate: true });
			}
			if (sourceAssetId === form.getValues().sourceAssetId) {
				if (!sourceAssetId && (showReferencePair || initialReferenceFile))
					onSourceChanged?.("primary");
				return;
			}
			setTemporaryReference(reference);
			setSourceReady(reference ? null : false);
			setHasSource(Boolean(sourceAssetId));
			onSourceChanged?.("primary");
			form.setValue("sourceAssetId", sourceAssetId, {
				shouldDirty: true,
				shouldValidate: true,
			});
			if (
				!showReferencePair &&
				reference &&
				request &&
				request === sourcePendingRef.current &&
				!request.aborted
			) {
				// Only the active upload can complete its click. A retry has a new signal.
				setWaiting((current) =>
					current?.request === request ? { ...current, receipt: reference } : null,
				);
			} else beginNewAction();
		},
		[form, beginNewAction, onSourceChanged, showReferencePair, initialReferenceFile],
	);
	const updateSecondaryPending = useCallback(
		(next: PendingUpload) => {
			const previous = secondaryPendingRef.current;
			if (previous === next) return;
			secondaryPendingRef.current = next;
			setSecondaryUpload(next);
			if (next && previous !== "blocked") beginNewAction();
		},
		[beginNewAction],
	);
	const updateSecondaryAsset = useCallback(
		(assetId: string, receipt?: TemporaryReferenceReceipt) => {
			if (!showReferencePair) return;
			if (assetId === form.getValues().referenceAssetId) {
				if (!assetId) onSourceChanged?.("secondary");
				return;
			}
			setSecondaryReference(receipt);
			setSecondaryReady(false);
			onSourceChanged?.("secondary");
			form.setValue("referenceAssetId", assetId, { shouldDirty: true, shouldValidate: true });
			beginNewAction();
		},
		[showReferencePair, form, beginNewAction, onSourceChanged],
	);
	const chooseSecondFile = useCallback(
		(file: File) => {
			if (!showReferencePair || !activeRef.current || !ready || submittingRef.current) return;
			// Remount just the reference upload so a replacement cancels its previous request.
			updateSecondaryPending("blocked");
			updateSecondaryAsset("");
			setSecondaryFile(null);
			setSample((current) => ({ file, revision: (current?.revision ?? 0) + 1 }));
		},
		[showReferencePair, ready, updateSecondaryAsset, updateSecondaryPending],
	);
	const chooseMainSample = useCallback(
		(file: File) => {
			if (!showReferencePair || !activeRef.current || !ready || submittingRef.current) return;
			if (sourcePendingRef.current || form.getValues().sourceAssetId || initialReferenceFile)
				return;
			photoPicker.current?.selectFile?.(file);
		},
		[showReferencePair, ready, form, initialReferenceFile],
	);
	useToolPromptBinding({
		prompt: values.prompt,
		busy:
			!ready ||
			generation.createGeneration.isPending ||
			sourcePending ||
			(presetOnly && submittedPreset.current?.ownerId === ownerId),
		applyPrompt: (prompt, options) => {
			if (presetOnly) return false;
			if (
				options?.aspectRatio &&
				(selectedCell || !lockAspectRatio) &&
				!supportedAspectRatios.includes(options.aspectRatio)
			)
				return false;
			updatePrompt(prompt);
			if (options?.aspectRatio)
				form.setValue("aspectRatio", options.aspectRatio, {
					shouldDirty: true,
					shouldValidate: true,
				});
			if (options?.clearReference) updateSourceAsset("");
			return true;
		},
	});

	const applyEditorPrompt = useCallback(
		(detail: LandingPromptSelectedDetail) => {
			if (presetOnly || typeof detail?.prompt !== "string" || !detail.prompt.trim()) return false;
			if (detail.photo && (!ready || !acceptsPhotoExamples || submittingRef.current)) return false;
			const example = showReferencePair
				? appendReferenceExample(
						form.getValues("prompt"),
						detail.prompt,
						getImageProductSelectionContract(form.getValues("productKey"))?.maximumPromptLength ??
							10000,
					)
				: detail.prompt.slice(0, 10000);
			if (example === null) return false;
			function applySelection() {
				updatePrompt(example!);
				const selection = detail.selection;
				const parsed = selection && parseImageSelection(selection.productKey, selection);
				if (
					selection &&
					parsed &&
					isEditorProductKey(selection.productKey) &&
					!paidTemplate &&
					(!showReferencePair || supportsReferencePair(selection.productKey))
				) {
					form.setValue("productKey", selection.productKey, {
						shouldDirty: true,
						shouldValidate: true,
					});
					for (const field of [
						"skuKey",
						"aspectRatio",
						"outputFormat",
						"background",
						"frameCount",
						"frameDurationMs",
					] as const) {
						form.setValue(field, parsed[field], { shouldDirty: true, shouldValidate: true });
					}
					replaceImageModelInUrl(selection.productKey);
				}
			}
			if (detail.photo === "replace") {
				if (!photoPicker.current?.open(applySelection)) return false;
			} else {
				if (
					detail.photo &&
					!sourcePendingRef.current &&
					(!form.getValues("sourceAssetId") || !sourceReady) &&
					!photoPicker.current?.open()
				)
					return false;
				applySelection();
			}
			return true;
		},
		[
			updatePrompt,
			form,
			paidTemplate,
			ready,
			acceptsPhotoExamples,
			sourceReady,
			presetOnly,
			showReferencePair,
		],
	);
	useImperativeHandle(photoActionRef, () => applyEditorPrompt, [applyEditorPrompt]);

	useEffect(() => {
		function selectPrompt(event: Event) {
			const detail = (event as CustomEvent<LandingPromptSelectedDetail>).detail;
			if (applyEditorPrompt(detail) || (detail?.photo && submittingRef.current))
				event.preventDefault();
		}
		function selectAsset(event: Event) {
			const detail = (event as CustomEvent<{ assetId?: string }>).detail;
			if (typeof detail?.assetId === "string" && detail.assetId) {
				updateSourceAsset(detail.assetId);
			}
		}
		const stop = listenForLandingPrompt(selectPrompt, ready && active && acceptsPhotoExamples);
		window.addEventListener(STUDIO_ASSET_SELECTED_EVENT, selectAsset);
		return () => {
			stop();
			window.removeEventListener(STUDIO_ASSET_SELECTED_EVENT, selectAsset);
		};
	}, [applyEditorPrompt, updateSourceAsset, ready, active, acceptsPhotoExamples]);

	const automaticPhotoPrompt =
		promptSource.current === "automatic" &&
		(values.sourceAssetId || initialReferenceFile) &&
		values.prompt === photoStarters[0].prompt
			? true
			: undefined;
	useEffect(() => {
		// form.watch() already renders the complete selection. Persist one coherent
		// draft, including multi-field model changes, instead of every partial update.
		const current = form.getValues();
		// Keep changes to the model and settings, but never restore the automatic
		// photo instruction as a standalone text draft before the upload succeeds.
		const values =
			promptSource.current === "automatic" && !current.sourceAssetId && !initialReferenceFile
				? { ...current, prompt: "" }
				: current;
		if (showReferencePair)
			onDraftChange?.(
				values,
				temporaryReference,
				fundingSource,
				submitted || undefined,
				secondaryReference,
			);
		else if (automaticPhotoPrompt)
			onDraftChange?.(
				values,
				temporaryReference,
				fundingSource,
				submitted || undefined,
				undefined,
				true,
			);
		else onDraftChange?.(values, temporaryReference, fundingSource, submitted || undefined);
	}, [
		form,
		onDraftChange,
		automaticPhotoPrompt,
		initialReferenceFile,
		temporaryReference,
		secondaryReference,
		showReferencePair,
		fundingSource,
		draftKey,
		submitted,
	]);

	function replaceControlValues(cell: PublicImageSpecCell) {
		const next = resolveImageSpecControlValues(cell, form.getValues());
		form.unregister(["outputFormat", "background", "frameCount", "frameDurationMs"]);
		if (next.outputFormat) {
			form.setValue("outputFormat", next.outputFormat, {
				shouldDirty: true,
				shouldValidate: true,
			});
		}
		if (next.background) {
			form.setValue("background", next.background, {
				shouldDirty: true,
				shouldValidate: true,
			});
		}
		form.setValue("frameCount", next.frameCount);
		form.setValue("frameDurationMs", next.frameDurationMs);
	}

	function updateProduct(productKey: EditorProductKey, skuKey?: string) {
		if (skuKey && productKey === values.productKey) {
			updateSku(skuKey);
			return;
		}
		const nextProduct = products.find((candidate) => candidate.key === productKey);
		const defaultCell =
			(skuKey ? getImageSpecCell(nextProduct?.skuMatrix, skuKey) : undefined) ??
			getDefaultImageSpecCell(nextProduct?.skuMatrix);
		if (!defaultCell) return;
		if (paidTemplate && !isPaidTemplateSelection({ productKey, skuKey: defaultCell.skuKey }))
			return;
		form.setValue("productKey", productKey, {
			shouldDirty: true,
			shouldValidate: true,
		});
		form.setValue("skuKey", defaultCell.skuKey as GenerationFormValues["skuKey"], {
			shouldDirty: true,
			shouldValidate: true,
		});
		replaceControlValues(defaultCell);
		const nextAspectRatio =
			form.getValues("outputFormat") === "gif" ? "1:1" : publicImageAspectRatios(defaultCell)[0];
		if (nextAspectRatio && !lockAspectRatio) {
			form.setValue("aspectRatio", nextAspectRatio, {
				shouldDirty: true,
				shouldValidate: true,
			});
		}
		beginNewAction();
	}
	const modelNavigation = useModelNavigation({
		products,
		value: values.productKey,
		ready: ready && !effectEditor && !generation.createGeneration.isPending,
		onSelect: updateProduct,
	});

	function updateSku(skuKey: string) {
		if (paidTemplate && !isPaidTemplateSelection({ productKey: values.productKey, skuKey })) return;
		const cell = getImageSpecCell(product?.skuMatrix, skuKey);
		if (!cell) return;
		form.setValue("skuKey", cell.skuKey as GenerationFormValues["skuKey"], {
			shouldDirty: true,
			shouldValidate: true,
		});
		replaceControlValues(cell);
		const ratios = publicImageAspectRatios(cell);
		if (!lockAspectRatio && !ratios.includes(values.aspectRatio) && ratios[0]) {
			form.setValue("aspectRatio", ratios[0], {
				shouldDirty: true,
				shouldValidate: true,
			});
		}
		beginNewAction();
	}

	function updateAspectRatio(aspectRatio: ImageAspectRatio) {
		form.setValue("aspectRatio", aspectRatio, { shouldDirty: true, shouldValidate: true });
		beginNewAction();
	}

	function updateControl(key: ImageSpecControlChangeKey, value: string) {
		const next = resolveImageSpecControlValues(
			selectedCell,
			{ ...controlValues, [key]: value },
			key,
		);
		if (String(next[key]) !== value) return;
		for (const field of ["outputFormat", "background", "frameCount", "frameDurationMs"] as const) {
			form.setValue(field, next[field], { shouldDirty: true, shouldValidate: true });
		}
		if (!lockAspectRatio && next.outputFormat === "gif")
			form.setValue("aspectRatio", "1:1", { shouldDirty: true, shouldValidate: true });
		beginNewAction();
	}

	const saveDraftForPurchase = useCallback(() => {
		if (!ownerId || currentOwner.current !== ownerId) return null;
		let storage: Storage;
		try {
			storage = window.sessionStorage;
		} catch {
			// A browser can deny access before the draft writer gets to setItem.
			setUpgradeStorageUnavailable(true);
			setUpgradeOpen(true);
			return null;
		}
		const current = form.getValues();
		const currentProduct = products.find((candidate) => candidate.key === current.productKey);
		const currentCell = getImageSpecCell(currentProduct?.skuMatrix, current.skuKey);
		const currentControls = resolveImageSpecControlValues(currentCell, {
			outputFormat: current.outputFormat,
			background: current.background,
			frameCount: current.frameCount,
			frameDurationMs: current.frameDurationMs,
		});
		const saved = stageEditorUpgradeDraft(
			storage,
			{
				draft: {
					productKey: current.productKey,
					input: {
						kind: current.sourceAssetId ? "image-to-image" : "text-to-image",
						prompt: current.prompt,
						...(current.sourceAssetId ? { sourceAssetId: current.sourceAssetId } : {}),
						...(showReferencePair && current.referenceAssetId
							? { referenceAssetId: current.referenceAssetId }
							: {}),
						skuKey: current.skuKey,
						aspectRatio: current.aspectRatio,
						...currentControls,
					},
				},
				parentJobId: current.sourceAssetId && !temporaryReference ? (parentJobId ?? null) : null,
				temporaryReference,
				...(showReferencePair && secondaryReference ? { secondaryReference } : {}),
				sourceReady: sourceReady === true,
			},
			Date.now(),
			{ ownerId, returnPath: toolPrompt?.returnPath },
		);
		if (!saved) {
			setUpgradeStorageUnavailable(true);
			setUpgradeOpen(true);
		}
		return saved;
	}, [
		form,
		products,
		temporaryReference,
		secondaryReference,
		showReferencePair,
		parentJobId,
		sourceReady,
		ownerId,
		toolPrompt?.returnPath,
	]);

	const continueToImagePass = useCallback(() => {
		if (
			!ownerId ||
			sourcePendingRef.current ||
			secondaryPendingRef.current ||
			submittingRef.current
		)
			return false;
		let saved = false;
		try {
			saved = saveWorkspaceDraft(
				window.sessionStorage,
				ownerId,
				{
					values: form.getValues(),
					automaticPhotoPrompt,
					parentJobId: temporaryReference ? null : (parentJobId ?? null),
					temporaryReference,
					secondaryReference,
					fundingSource: "IMAGE_PASS",
				},
				Date.now(),
				workspaceDraftPath,
			);
		} catch {
			// Keep the draft in place when browser storage is unavailable.
		}
		if (!saved) {
			setUpgradeStorageUnavailable(true);
			setUpgradeOpen(true);
			return false;
		}
		captureCheckoutTrigger();
		router.push("/image-pass");
		return true;
	}, [
		ownerId,
		form,
		automaticPhotoPrompt,
		temporaryReference,
		secondaryReference,
		parentJobId,
		workspaceDraftPath,
		router,
	]);

	const continueToPlans = useCallback(
		(starter: boolean) => {
			if (sourcePendingRef.current || secondaryPendingRef.current || submittingRef.current)
				return false;
			if (starter && !activeRef.current) return false;
			const onDismiss = saveDraftForPurchase();
			if (!onDismiss) return false;
			if (starter && openUpgrade) {
				// Keep this workspace mounted. Dismissing the review must not reset the user's image.
				setUpgradeOpen(false);
				openUpgrade({
					planId: "starter",
					interval: "month",
					creditsPerEdit: displayedCredits,
					onDismiss,
				});
				return true;
			}
			if (!starter) void saasGrowthFunnel.upgradePromptViewed(values.productKey);
			captureCheckoutTrigger();
			router.push(
				createChoosePlanPath(
					effectEditor?.getReturnPath("upgrade") ??
						imageToolReturnHref(toolPrompt, { upgrade: "complete" }),
					starter ? { planId: "starter", interval: "month" } : undefined,
					locale,
				),
			);
			return true;
		},
		[
			saveDraftForPurchase,
			values.productKey,
			router,
			effectEditor,
			toolPrompt,
			locale,
			openUpgrade,
			displayedCredits,
		],
	);
	const continueToUpgrade = useCallback(() => continueToPlans(false), [continueToPlans]);
	const continueToStarter = useCallback(() => continueToPlans(true), [continueToPlans]);

	async function confirmGeneration(
		click: GenerationClick,
		confirmedWarning?: typeof duplicateWarning,
	) {
		if (
			!mounted.current ||
			!activeRef.current ||
			!ownerId ||
			!ready ||
			!input ||
			!paidSelectionValid ||
			displayedCredits === undefined ||
			(passSelected && !passReady) ||
			sourcePendingRef.current ||
			secondaryPendingRef.current ||
			submittingRef.current
		)
			return;
		if (
			confirmedWarning &&
			(confirmedWarning.ownerId !== currentOwner.current ||
				confirmedWarning.version !== actionVersion.current ||
				confirmedWarning !== duplicateWarning)
		)
			return;
		const operation = {};
		const version = actionVersion.current;
		const { actionRef, startedAt } = click;
		const submission = {
			productKey: values.productKey,
			...(paidTemplate ? { generationAccess: "paid" as const } : {}),
			input,
			expectedCredits: String(displayedCredits),
			fundingSource,
			temporaryReferenceToken: referenceSuspended ? undefined : temporaryReference?.token,
			...(showReferencePair && secondaryReference
				? { referenceTemporaryToken: secondaryReference.token }
				: {}),
			...(actionRef ? { journey: { actionRef } } : {}),
		};
		submittingRef.current = operation;
		try {
			if (!waiting) onGenerationStart?.();
			setDuplicateWarning(null);
			// A lost response must retry the submitted look under the original request identity.
			if (presetOnly) submittedPreset.current = { ownerId, prompt: input.prompt };
			const result = confirmedWarning
				? await generation.createGeneration.mutateAsync(submission, true)
				: await generation.createGeneration.mutateAsync(submission);
			if (
				!result ||
				!mounted.current ||
				currentOwner.current !== ownerId ||
				actionVersion.current !== version
			)
				return;
			if ("confirmation" in result) {
				submittedPreset.current = null;
				if (activeRef.current)
					setDuplicateWarning({ ownerId, version, jobId: result.confirmation.jobId, click });
				return;
			}
			acceptedJob.current = { id: result.job.id, ownerId };
			submittedKey.current = draftKey;
			rememberJourneyJob({ jobKey: result.job.id, actionRef, startedAt });
			void trackGenerationJourney(
				{ stage: "job_admitted_observed", actionRef, publicModel: values.productKey },
				{ jobKey: result.job.id },
			);
			onCreated(result.job.id);
			beginNewAction();
		} catch (error) {
			observeGenerationNsfwRejection(actionRef, values.productKey, error);
			if (
				presetOnly &&
				currentOwner.current === ownerId &&
				!["safeError", "serviceUnavailable"].includes(getEditorErrorKey(error))
			)
				submittedPreset.current = null;
			// The mutation exposes only a stable, translated public error below.
		} finally {
			if (submittingRef.current === operation) submittingRef.current = null;
		}
	}
	// The receipt supplies only the new source. Every other choice must still
	// match the click, including the owner, funding source and displayed price.
	function uploadSelection() {
		const { sourceAssetId: _, ...choices } = values;
		return JSON.stringify([
			ownerId,
			jobId,
			actionVersion.current,
			paidTemplate,
			choices,
			fundingSource,
			displayedCredits,
		]);
	}
	const currentSelection = waiting && uploadSelection();
	const resumeUpload = useEffectEvent((click: GenerationClick) => void confirmGeneration(click));
	useEffect(() => {
		if (!waiting) return;
		if (
			!active ||
			!ready ||
			referenceSuspended ||
			upgradeRequired ||
			waiting.request.aborted ||
			waiting.selection !== currentSelection
		) {
			setWaiting(null);
			return;
		}
		if (sourceUpload === waiting.request || (waiting.receipt && sourceReady === null)) return;
		setWaiting(null);
		if (
			waiting.receipt &&
			waiting.receipt === temporaryReference &&
			Date.parse(waiting.receipt.expiresAt) > Date.now() &&
			input?.kind === "image-to-image" &&
			input.sourceAssetId === waiting.receipt.assetId
		)
			resumeUpload(waiting.click);
	}, [
		waiting,
		active,
		ready,
		referenceSuspended,
		upgradeRequired,
		currentSelection,
		sourceUpload,
		sourceReady,
		temporaryReference,
		input,
	]);
	useEffect(() => {
		if (
			!paidTemplate ||
			!purchaseEffectId ||
			!ownerId ||
			!ready ||
			(!referenceSuspended &&
				(requireReference || values.sourceAssetId) &&
				(!sourceReady || !values.sourceAssetId)) ||
			sourcePending ||
			!paidSelectionValid
		)
			return;
		try {
			const pending = readPaidTemplatePurchase(window.sessionStorage, {
				effectId: purchaseEffectId,
				presetId: purchasePresetId,
			});
			if (!pending) return;
			// Sign-in may reveal an existing purchase. Let that owner continue in the editor.
			if (!balanceFailed && passAvailable === undefined) return;
			const subscriptionEligible = hasPaidCreditAccess;
			if (subscriptionEligible && paidCreditBalance === undefined) return;
			if (
				(subscriptionEligible && !paidCreditsInsufficient) ||
				(!balanceFailed &&
					(passAvailable ?? 0) > 0 &&
					imagePassIncludesSkuAccess(passBalance, values.skuKey))
			) {
				clearPaidTemplatePurchase(window.sessionStorage);
				return;
			}
			const saved = pending === "image-pass" ? continueToImagePass() : continueToUpgrade();
			if (saved) clearPaidTemplatePurchase(window.sessionStorage);
		} catch {
			setUpgradeStorageUnavailable(true);
		}
	}, [
		paidTemplate,
		purchaseEffectId,
		hasPaidCreditAccess,
		purchasePresetId,
		referenceSuspended,
		requireReference,
		ownerId,
		ready,
		sourceReady,
		values.sourceAssetId,
		sourcePending,
		paidSelectionValid,
		continueToImagePass,
		continueToUpgrade,
		balanceFailed,
		passBalance,
		passAvailable,
		allowedProductKeys,
		allowedImageSkuKeys,
		values.productKey,
		values.skuKey,
		paidCreditBalance,
		paidCreditsInsufficient,
	]);

	// Only use a settled balance for recommendations. Generation still checks funds on the server.
	const canOfferStarter = Boolean(
		active &&
		ready &&
		ownerId &&
		!paidTemplate &&
		// A subscription returns to /create, which cannot read a tool-private draft.
		!scopedImageToolPath(workspaceDraftPath) &&
		!passSelected &&
		!passAccessUnknown &&
		!ownedPassCanFund &&
		!balanceFailed &&
		!generation.creditAccount.isFetching &&
		balance?.creditDebt === "0" &&
		!sourcePending &&
		!waiting &&
		!duplicateWarning &&
		!generation.createGeneration.isPending &&
		!upgradeStorageUnavailable &&
		!modelNavigation.unavailable &&
		!effectSelectionUnavailable &&
		!screenRatioUnavailable &&
		selectedCell &&
		(!error || errorKey === "insufficientCredits"),
	);
	const showShortfallOffer = Boolean(
		canOfferStarter &&
		!upgradeOpen &&
		!upgradeRequired &&
		input &&
		paidCreditsInsufficient &&
		(!submitted || errorKey === "insufficientCredits"),
	);
	const shortfallError = Boolean(
		error && errorKey === "insufficientCredits" && product && !safetyOutcome,
	);
	const imagePassOffer = !paidTemplate &&
		!ownedPassCanFund &&
		(upgradeRequired ||
			showShortfallOffer ||
			(values.sourceAssetId && balanceNeedsPass) ||
			errorKey === "insufficientCredits" ||
			errorKey === "insufficientImagePasses") && (
			<SelectedImagePassOffer
				productKey={values.productKey}
				skuKey={values.skuKey}
				outputFormat={controlValues.outputFormat}
				onContinue={continueToImagePass}
				disabled={sourcePending || generation.createGeneration.isPending}
			/>
		);
	const selectionContract = getImageProductSelectionContract(values.productKey);
	const maximumPromptLength = selectionContract?.maximumPromptLength ?? 10_000;
	const maximumImageBytes = Math.min(
		balance?.maximumInputBytes ?? getPlanEntitlement("free").maximumInputBytes,
		selectionContract?.maximumInputBytes ?? Number.MAX_SAFE_INTEGER,
	);
	const sourceLabel = showReferencePair
		? "Main photo · required"
		: requireReference
			? (toolPrompt?.photoLabel ?? imageToImage("referenceLabel"))
			: undefined;
	const sourcePanel = toolPrompt?.allowReference !== false && (
		<ImageSourcePanel
			pickerRef={photoPicker}
			slot={showReferencePair ? "primary" : undefined}
			hideLibrary={showReferencePair}
			onSecondFile={showReferencePair ? chooseSecondFile : undefined}
			jobId={jobId}
			onStartPortrait={
				active && ready && !effectEditor && !toolPrompt
					? () => {
							photoPicker.current?.open(() => updatePrompt(photoPrompts("magazinePortrait")));
						}
					: undefined
			}
			active={active}
			ownerId={ownerId}
			compact
			presentation="composer"
			label={sourceLabel}
			uploadLabel={sourceLabel ?? composer("addReference")}
			sourceAssetId={values.sourceAssetId}
			temporaryReference={temporaryReference}
			initialReferenceFile={initialReferenceFile}
			maximumImageBytes={maximumImageBytes}
			onReadyChange={setSourceReady}
			onPendingChange={updateSourcePending}
			onPhotoSelected={
				animalTwin
					? () => trackPortraitAction("animal-twin", "photo_selected")
					: offerPhotoStarters
						? startPhotoEdit
						: undefined
			}
			onChange={updateSourceAsset}
		/>
	);
	const referenceDisabled =
		!ready || !active || !ownerId || Boolean(waiting) || generation.createGeneration.isPending;
	const referencePrompt = values.prompt;
	function applyReferencePrompt(prompt: string) {
		// Only amend the draft the user is currently reviewing.
		if (
			referenceDisabled ||
			submittingRef.current ||
			!mounted.current ||
			currentOwner.current !== ownerId ||
			form.getValues().prompt !== referencePrompt ||
			prompt.length > maximumPromptLength
		)
			return false as const;
		updatePrompt(prompt);
	}

	return (
		<form
			data-task-order="source-prompt-service-action"
			data-composer-design="compact"
			data-composer-kind={isImageEdit ? "image-to-image" : "text-to-image"}
			className="studio-composer"
			data-layout={layout}
			data-test="registered-generator"
			data-editor-ready={ready}
			aria-busy={!ready}
			inert={!ready}
			id="registered-generator"
			onSubmit={form.handleSubmit((validated) => {
				if (
					reviewLook ||
					waiting ||
					submittingRef.current ||
					currentOwner.current !== ownerId ||
					!mounted.current
				)
					return;
				const click = { actionRef: createJourneyReference(), startedAt: performance.now() };
				if (animalTwin) trackPortraitAction("animal-twin", "generate_clicked");
				void trackGenerationJourney({
					stage: "generate_clicked",
					actionRef: click.actionRef,
					publicModel: validated.productKey,
				});
				trackGenerationAction({
					mediaKind: "image",
					phase: "confirm",
					publicModel: validated.productKey,
					textLength: textLengthBucket(validated.prompt.trim().length),
					inputCount:
						Number(Boolean(validated.sourceAssetId || uploading)) +
						Number(showReferencePair && Boolean(validated.referenceAssetId)),
				});
				if (
					!modelAccessAllowed(validated.productKey, validated.skuKey) ||
					(paidTemplate && passSelected && !passReady)
				) {
					setUpgradeOpen(true);
					return;
				}
				if (uploading && canWaitForUpload && sourcePendingRef.current === uploading) {
					onGenerationStart?.();
					setWaiting({ request: uploading, selection: uploadSelection(), click });
					return;
				}
				void confirmGeneration(click);
			})}
		>
			{!ready && (
				<output className="mb-3 text-sm block text-muted-foreground">{t("checking")}</output>
			)}
			{effectSelectionUnavailable && (
				<output className="mb-3 text-sm text-amber-200 block">{effects("modelUnavailable")}</output>
			)}
			{!toolComposer && !presetOnly && <ComposerHeader />}
			<ImageFundingSelector
				value={fundingSource}
				available={passAvailable}
				creditsAvailable={balanceFailed ? undefined : balance?.spendableCredits}
				reserved={passBalance?.reserved}
				failed={balanceFailed}
				onRefresh={() => {
					void generation.creditAccount.refetch({ cancelRefetch: false });
				}}
				disabled={generation.createGeneration.isPending}
				onChange={(source) => {
					setOwnedFunding({ ownerId, source });
					beginNewAction();
				}}
			/>
			{passSelected && !passAccessUnknown && !passSkuAllowed && (
				<output
					data-testid="image-pass-size-not-eligible"
					className="text-xs leading-5 text-amber-600 dark:text-amber-300 block"
				>
					{pass("fundingSizeNotEligible")}
				</output>
			)}
			{modelNavigation.unavailable && (
				<output className="mb-3 text-sm text-amber-200 block">
					{studio("tools.modelUnavailable")}
				</output>
			)}
			{screenRatioUnavailable && (
				<output className="mb-3 text-sm text-amber-200 block">
					{screenCopy("unsupportedRatio")}
				</output>
			)}
			{requireReference &&
				!showReferencePair &&
				!toolPrompt?.photoLabel &&
				!values.sourceAssetId && (
					<p className="mb-3 text-sm text-violet-200">{imageToImage("referenceNotice")}</p>
				)}
			{toolComposer?.beforeReference}
			<div className="studio-composer-inputs">
				<PromptPanel
					hidePrompt={Boolean(toolComposer) || presetOnly}
					referenceFirst
					disabled={generation.createGeneration.isPending}
					referencePanel={
						showReferencePair ? (
							<ReferencePair
								key={ownerId}
								primary={sourcePanel}
								secondary={
									<ImageSourcePanel
										key={sample?.revision ?? 0}
										slot="secondary"
										pickerRef={secondaryPicker}
										active={active}
										ownerId={ownerId}
										compact
										presentation="composer"
										label="Reference image · required"
										uploadLabel="Reference image · required"
										sourceAssetId={values.referenceAssetId ?? ""}
										temporaryReference={secondaryReference}
										initialReferenceFile={sample?.file ?? initialSecondaryFile}
										maximumImageBytes={maximumImageBytes}
										onReadyChange={setSecondaryReady}
										onPendingChange={updateSecondaryPending}
										onChange={updateSecondaryAsset}
										onLocalFileChange={setSecondaryFile}
									/>
								}
								referenceFile={secondaryFile}
								onMainSample={chooseMainSample}
								onSample={chooseSecondFile}
								onReviewChange={setReviewLook}
								prompt={referencePrompt}
								onPromptChange={applyReferencePrompt}
								disabled={referenceDisabled}
								maximumLength={maximumPromptLength}
								hasSource={Boolean(sourceUpload || values.sourceAssetId || initialReferenceFile)}
								hasReference={Boolean(secondaryUpload || values.referenceAssetId)}
							/>
						) : (
							sourcePanel
						)
					}
					maxLength={maximumPromptLength}
					label={isImageEdit ? t("fields.prompt") : studio("generation.promptLabel")}
					hint={isImageEdit ? composer("editHint") : composer("createHint")}
					suggestionsLabel={isImageEdit ? t("suggestions.label") : composer("promptIdeas")}
					suggestions={suggestions}
					suggestionLabels={suggestionKeys.map((key) =>
						isImageEdit ? studio(`promptSuggestions.${key}`) : composer(`ideas.${key}.label`),
					)}
					value={values.prompt}
					onChange={updatePrompt}
				/>
			</div>
			{offerPhotoStarters &&
				active &&
				ready &&
				ownerId &&
				(sourcePending || values.sourceAssetId) && (
					<PhotoStarters
						value={values.prompt}
						onChange={updatePrompt}
						disabled={Boolean(waiting) || generation.createGeneration.isPending}
					/>
				)}
			{toolComposer?.afterReference}
			{toolComposer?.summary}
			<div className="studio-composer-controls">
				<div className="image-edit-control-field composer-model-field">
					<span className="image-edit-control-label" aria-hidden="true">
						{imageToImage("composer.modelLabel")}
					</span>
					<ImageModelSelector
						idPrefix="editor"
						fundingCostLabel={passSelected ? pass("onePass") : undefined}
						products={products.flatMap((candidate) =>
							candidate.skuMatrix
								? [
										{
											...candidate,
											skuMatrix: candidate.skuMatrix,
											requiresUpgradeSkuKeys: candidate.skuMatrix.cells
												.filter(
													(cell) =>
														isEditorProductKey(candidate.key) &&
														!modelAccessAllowed(candidate.key, cell.skuKey),
												)
												.map((cell) => cell.skuKey),
											requiresUpgrade:
												isEditorProductKey(candidate.key) &&
												!modelAccessAllowed(
													candidate.key,
													candidate.key === values.productKey
														? values.skuKey
														: candidate.skuMatrix.defaultSkuKey,
												),
										},
									]
								: [],
						)}
						value={values.productKey}
						skuKey={values.skuKey}
						valueLabel={t(`products.${values.productKey}.label`)}
						onChange={(key, skuKey) => {
							if (isEditorProductKey(key)) {
								updateProduct(key, skuKey);
								if (!effectEditor) replaceImageModelInUrl(key);
							}
						}}
						disabled={generation.createGeneration.isPending}
					/>
				</div>
				<div className="image-edit-control-field composer-output-field">
					<ImageOutputSettings
						lockAspectRatio={lockAspectRatio}
						idPrefix="editor"
						fundingCostLabel={passSelected ? pass("onePass") : undefined}
						presentation="composer"
						disabled={generation.createGeneration.isPending}
						aspectRatios={supportedAspectRatios}
						value={values.aspectRatio}
						onChange={updateAspectRatio}
						modeLabel={product?.label ?? values.productKey}
						skuMatrix={product?.skuMatrix}
						skuKey={values.skuKey}
						onSkuChange={updateSku}
						controlValues={controlValues}
						onControlChange={updateControl}
						tone="dark"
						labels={{
							title: t("outputSettings.title"),
							oneImage: composer("oneImage"),
							shortAutomatic: composer("automatic"),
							coupledHint: composer("coupledHint"),
							trigger: t("outputSettings.trigger"),
							aspectRatio: t("outputSettings.aspectRatio"),
							automatic: t("outputSettings.automatic"),
							outputNumber: t("outputSettings.outputNumber"),
							oneOutput: t("outputSettings.oneOutput"),
							resolution: t("outputSettings.resolution"),
							quality: t("outputSettings.quality"),
							outputFormat: t("outputSettings.outputFormat"),
							background: t("outputSettings.background"),
							frameCount: t("outputSettings.frameCount"),
							frameDurationMs: t("outputSettings.frameDurationMs"),
							gifCanvas: t("outputSettings.gifCanvas"),
							modeControlsQuality: t("outputSettings.modeControlsQuality"),
							credits: t("outputSettings.credits"),
							optionLabels: {
								"1k": t("outputSettings.optionLabels.1k"),
								"2k": t("outputSettings.optionLabels.2k"),
								"3k": t("outputSettings.optionLabels.3k"),
								"4k": t("outputSettings.optionLabels.4k"),
								basic: t("outputSettings.optionLabels.basic"),
								medium: t("outputSettings.optionLabels.medium"),
								high: t("outputSettings.optionLabels.high"),
								ultra: t("outputSettings.optionLabels.ultra"),
								png: t("outputSettings.optionLabels.png"),
								jpeg: t("outputSettings.optionLabels.jpeg"),
								svg: "SVG",
								gif: "GIF",
								auto: t("outputSettings.optionLabels.auto"),
								opaque: t("outputSettings.optionLabels.opaque"),
								transparent: t("outputSettings.optionLabels.transparent"),
							},
						}}
					/>
				</div>
				{upgradeRequired && !paidTemplate && !(showReferencePair && needsReferenceUpload) ? (
					<Button
						type="button"
						variant="primary"
						className="studio-submit"
						data-test="editor-model-upgrade"
						disabled={sourcePending || generation.createGeneration.isPending}
						onClick={() => setUpgradeOpen(true)}
					>
						<span>{t("modelMenu.viewPlans")}</span>
						<span className="composer-submit-cost">
							{composer("creditAmount", { credits: displayedCredits ?? "—" })}
						</span>
					</Button>
				) : (
					<Button
						type={needsReferenceUpload ? "button" : "submit"}
						data-test="generation-submit"
						variant="primary"
						className="studio-submit"
						disabled={
							(!input && !needsReferenceUpload && !canWaitForUpload) ||
							(reviewLook && !needsReferenceUpload) ||
							Boolean(waiting) ||
							(!paidTemplate && passSelected && !passReady) ||
							generation.createGeneration.isPending
						}
						loading={Boolean(waiting) || generation.createGeneration.isPending}
						onClick={
							needsReferenceUpload
								? (event) => {
										if (showReferencePair) {
											(needsMainPhoto ? photoPicker : secondaryPicker).current?.open();
											return;
										}
										event.currentTarget.form
											?.querySelector<HTMLInputElement>('input[type="file"]')
											?.click();
									}
								: undefined
						}
					>
						{waiting || generation.createGeneration.isPending ? (
							t("starting")
						) : needsReferenceUpload ? (
							showReferencePair ? (
								needsMainPhoto ? (
									"Add main photo"
								) : (
									"Add reference image"
								)
							) : (
								(toolPrompt?.addPhotoLabel ?? composer("addReference"))
							)
						) : (
							<>
								<span>{composer(isImageEdit ? "edit" : "generate")}</span>
								<span className="composer-submit-cost">
									{passSelected
										? pass("onePass")
										: composer("creditAmount", { credits: displayedCredits ?? "—" })}
								</span>
							</>
						)}
					</Button>
				)}
			</div>
			{active &&
				duplicateWarning &&
				duplicateWarning.ownerId === ownerId &&
				duplicateWarning.version === actionVersion.current && (
					<Alert className="mt-3" data-testid="duplicate-prompt-warning">
						<AlertDescription>
							<p>
								{t(
									duplicateWarning.jobId
										? "duplicatePrompt.message"
										: "duplicatePrompt.unavailable",
								)}
							</p>
							<div className="mt-3 gap-3 flex flex-wrap">
								{duplicateWarning.jobId && (
									<a
										className="underline underline-offset-4"
										href={
											presetOnly
												? imageToolReturnHref(toolPrompt, { job: duplicateWarning.jobId })
												: `/create?job=${encodeURIComponent(duplicateWarning.jobId)}`
										}
									>
										{t("duplicatePrompt.view")}
									</a>
								)}
								{!presetOnly && (
									<Button
										type="button"
										data-testid="duplicate-prompt-revise"
										variant="secondary"
										onClick={() => {
											actionVersion.current += 1;
											setDuplicateWarning(null);
											document.getElementById("generation-prompt")?.focus();
										}}
									>
										{t("duplicatePrompt.revise")}
									</Button>
								)}
								<Button
									type="button"
									data-testid="duplicate-prompt-confirm"
									onClick={() => void confirmGeneration(duplicateWarning.click, duplicateWarning)}
								>
									{t("duplicatePrompt.continue")}
								</Button>
							</div>
						</AlertDescription>
					</Alert>
				)}
			{sourcePending && (
				<output className="mt-3 text-xs block text-muted-foreground">
					{waiting ? (
						<>
							{studio("generation.referenceQueued")}{" "}
							<button type="button" className="underline" onClick={() => setWaiting(null)}>
								{studio("generation.cancelQueued")}
							</button>
						</>
					) : (
						studio(uploading ? "generation.referenceUploading" : "generation.referencePending")
					)}
				</output>
			)}
			{upgradeRequired && product && !paidTemplate && (
				<output
					data-test="editor-model-access-notice"
					className="mt-3 text-xs leading-5 text-violet-200 block"
				>
					{t("modelMenu.upgradeNotice", { model: product.label })}
				</output>
			)}
			{showShortfallOffer && product && !error && (
				<CreditBalanceSummary
					requiredCredits={displayedCredits ?? product.credits}
					availableCredits={paidCreditBalance}
					rewardAction={
						ownerId && !upgradeRequired && !paidTemplate ? (
							<EarnCreditsButton ownerId={ownerId} cost={displayedCredits ?? product.credits} />
						) : undefined
					}
					oneTimeAction={imagePassOffer}
					onStarter={continueToStarter}
				/>
			)}
			{!shortfallError && (!showShortfallOffer || !!error) && imagePassOffer}
			<div className="image-edit-composer-meta composer-meta">
				<details className="mt-3 text-xs text-muted-foreground">
					<summary className="py-2 cursor-pointer">
						{passSelected ? pass("fundingPolicyTitle") : t("creditPolicy")}
					</summary>
					<p className="mt-1 leading-relaxed">
						{passSelected ? pass("fundingPolicy") : t("moderationBillingPolicy")}
					</p>
				</details>
			</div>
			{error && safetyOutcome ? (
				<ContentSafetyNotice
					headingRef={onSubmissionNotice}
					stage="prompt"
					outcome={safetyOutcome}
					reason={getModerationErrorReason(error)}
					billing="beforeGeneration"
					offerPortraitPack={active}
					onStartPortrait={
						active && !effectEditor && !toolPrompt
							? () => {
									updatePrompt(photoPrompts("magazinePortrait"));
									document.getElementById("generation-prompt")?.focus();
								}
							: undefined
					}
					fundingSource={fundingSource}
					onNewPrompt={
						active && !effectEditor && !toolPrompt && error.message === "CONTENT_NOT_ALLOWED"
							? updatePrompt
							: undefined
					}
					onRevise={
						presetOnly ? undefined : () => document.getElementById("generation-prompt")?.focus()
					}
				/>
			) : error ? (
				<Alert variant="error">
					<AlertDescription>
						{t(`errors.${errorKey}`)}
						{errorKey === "insufficientImagePasses" && (
							<button
								type="button"
								data-testid="image-pass-buy-more"
								onClick={continueToImagePass}
								className="mt-2 block underline underline-offset-4"
							>
								{pass("buyMore")}
							</button>
						)}
						{errorKey === "insufficientCredits" && product && (
							<CreditBalanceSummary
								requiredCredits={displayedCredits ?? product.credits}
								availableCredits={paidCreditBalance}
								rewardAction={
									ownerId && !upgradeRequired && !paidTemplate ? (
										<EarnCreditsButton
											ownerId={ownerId}
											cost={displayedCredits ?? product.credits}
										/>
									) : undefined
								}
								oneTimeAction={imagePassOffer}
								onUpgrade={continueToUpgrade}
								onStarter={showShortfallOffer ? continueToStarter : undefined}
							/>
						)}
					</AlertDescription>
				</Alert>
			) : null}
			{paidTemplate ? (
				<PaidTemplateDialog
					open={upgradeOpen && active}
					onOpenChange={setUpgradeOpen}
					onImagePass={continueToImagePass}
					onPlans={continueToUpgrade}
					storageUnavailable={upgradeStorageUnavailable}
				/>
			) : (
				<EditorUpgradeDialog
					modelLabel={product?.label}
					modelProductKey={values.productKey}
					skuKey={values.skuKey}
					outputFormat={controlValues.outputFormat}
					onImagePass={continueToImagePass}
					requiredCredits={displayedCredits}
					onStarter={canOfferStarter && upgradeRequired ? continueToStarter : undefined}
					open={upgradeOpen && active}
					busy={sourcePending || generation.createGeneration.isPending}
					onOpenChange={(open) => {
						setUpgradeOpen(open);
						if (!open) setUpgradeStorageUnavailable(false);
					}}
					onContinue={continueToUpgrade}
					storageUnavailable={upgradeStorageUnavailable}
				/>
			)}
			{!toolComposer && !presetOnly && (
				<RegisteredEditorDock prompt={values.prompt} jobId={jobId} />
			)}
		</form>
	);
}
