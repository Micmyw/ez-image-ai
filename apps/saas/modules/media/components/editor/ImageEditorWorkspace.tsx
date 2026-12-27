"use client";

import { useSession } from "@auth/hooks/use-session";
import { authDraftId, restoreAuthDraft } from "@auth/lib/auth-draft-storage";
import { readEditorUpgradeDraft } from "@payments/lib/editor-upgrade";
import type { ImageSkuKey } from "@repo/config/client";
import { Alert, AlertDescription } from "@repo/ui/components/alert";
import { Button } from "@repo/ui/components/button";
import { clearBrowserGrowthActiveContentAttribution } from "@repo/utils";
import {
	STUDIO_WORKSPACE_RESET_EVENT,
	type StudioWorkspaceResetDetail,
} from "@shared/components/studio/studio-context";
import { trackGenerationJourney } from "@shared/lib/generation-journey";
import { saasGrowthFunnel } from "@shared/lib/growth-analytics";
import { XIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { usePathname, useSearchParams } from "next/navigation";
import {
	startTransition,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useOptimistic,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";

import { useEffectEditor } from "../../../effects/lib/editor-context";
import { effectWorkspacePath } from "../../../effects/lib/editor-selection";
import type { LandingPromptSelectedDetail } from "../../../landing/lib/prompt-selection";
import { useResultReveal } from "../../hooks/use-result-reveal";
import { canConfirmEditorUpgrade } from "../../lib/editor-entitlement";
import {
	isEditorProductKey,
	type EditorDraftInput,
	type EditorProductKey,
	type EditorRestoreNotice,
	type EditorRestoreState,
} from "../../lib/editor-recovery";
import {
	beginNewEditorWorkspaceState,
	pendingReferencePair,
	restoreReferencePair,
	type EditorWorkspaceState,
} from "../../lib/editor-workspace-state";
import type { GenerationFormValues } from "../../lib/form-schema";
import { useGenerationMode } from "../../lib/generation-mode-context";
import type { TemporaryReferenceReceipt } from "../../lib/temporary-reference-upload";
import { useToolPrompt } from "../../lib/tool-prompt-context";
import { imageToolReturnHref, REFERENCE_EDITOR_PATH } from "../../lib/tool-return-path";
import { loadWorkspaceDraft, saveWorkspaceDraft } from "../../lib/workspace-draft";
import { GenerationForm } from "../GenerationForm";
import { RecentJobQueue } from "../RecentJobQueue";
import { EditorResultPanel } from "./EditorResultPanel";
import { LocalReferenceProvider } from "./local-reference-preview";

function clearLoginDraftPointer(expectedId: string | null) {
	try {
		const returnUrl = new URL(window.location.href);
		if (returnUrl.searchParams.get("authDraft") !== expectedId) return;
		returnUrl.searchParams.delete("resume");
		returnUrl.searchParams.delete("authDraft");
		window.history.replaceState(window.history.state, "", returnUrl);
	} catch {
		// Some embedded browsers disallow history writes. The draft is still usable.
	}
}

export function ImageEditorWorkspace({
	claimedDraft = false,
	initialDraft,
	temporaryReference: initialReceipt,
	secondaryReference: initialSecondaryReceipt,
	allowedProductKeys,
	allowedImageSkuKeys,
	restoreState,
	restoreNotice,
	parentJobId,
	requireReference = false,
}: {
	claimedDraft?: boolean;
	initialDraft?: EditorDraftInput | null;
	temporaryReference?: TemporaryReferenceReceipt;
	secondaryReference?: TemporaryReferenceReceipt;
	allowedProductKeys: EditorProductKey[];
	allowedImageSkuKeys?: ImageSkuKey[];
	restoreState: EditorRestoreState;
	restoreNotice: EditorRestoreNotice;
	parentJobId?: string | null;
	requireReference?: boolean;
}) {
	const effectEditor = useEffectEditor();
	const toolPrompt = useToolPrompt();
	const resultContainer = effectEditor?.resultContainer ?? toolPrompt?.resultContainer;
	const isEffectEditor = Boolean(effectEditor);
	const t = useTranslations("media.create");
	const studio = useTranslations("studio");
	const { user } = useSession();
	const initialized = useRef(false);
	const activeAuthDraftId = useRef<string | undefined>(undefined);
	const [missingDraft, setMissingDraft] = useState(false);
	const [recoveryAttempt, setRecoveryAttempt] = useState(0);
	const photoActionRef = useRef<((detail: LandingPromptSelectedDetail) => boolean) | null>(null);
	const [draftReady, setDraftReady] = useState(false);
	const [storageUnavailable, setStorageUnavailable] = useState(false);
	const pathname = usePathname();
	useLayoutEffect(() => {
		if (!isEffectEditor) clearBrowserGrowthActiveContentAttribution();
	}, [isEffectEditor, pathname]);
	const searchParams = useSearchParams();
	const example =
		toolPrompt?.presetOnly || pathname === REFERENCE_EDITOR_PATH
			? null
			: searchParams.get("example");
	const draftPath = effectEditor
		? effectWorkspacePath(pathname, effectEditor.selectedPreset.id)
		: example
			? `${pathname}?example=${encodeURIComponent(example)}`
			: toolPrompt?.returnPath === pathname
				? imageToolReturnHref(toolPrompt)
				: pathname;
	const [jobId, showJob] = useOptimistic(searchParams.get("job"));
	const active = useGenerationMode()?.mode !== "video";
	const [submittedJobId, setSubmittedJobId] = useState<string | null>(null);
	const resultReveal = useResultReveal(active);
	const setResultActive = effectEditor?.setResultActive;
	useEffect(() => {
		setResultActive?.(Boolean(jobId));
		return () => setResultActive?.(false);
	}, [jobId, setResultActive]);
	const claimedDraftEventKey = useId();
	const [workspace, setWorkspace] = useState<EditorWorkspaceState>(() => ({
		parentJobId: parentJobId ?? null,
		initialDraft: initialDraft ?? null,
		temporaryReference: initialReceipt,
		secondaryReference: initialSecondaryReceipt,
		formKey: 0,
		recoveryVisible: true,
	}));
	const [sourceReady, setSourceReady] = useState(restoreState === "ready");
	const [upgradeRestored, setUpgradeRestored] = useState(false);
	const [freshProductKey, setFreshProductKey] = useState<EditorProductKey>();

	useEffect(() => {
		if (initialized.current || !user?.id || user.isAnonymous) return;
		initialized.current = true;
		let active = true;
		let finished = false;
		const resumeWorkspace = searchParams.get("resume") === "workspace";
		const pair = draftPath === REFERENCE_EDITOR_PATH;
		const explicitDraft = searchParams.has("authDraft");
		const requestedAuthDraft =
			searchParams.getAll("authDraft").length === 1
				? authDraftId(searchParams.get("authDraft"))
				: null;
		const explicitRecovery =
			!resumeWorkspace &&
			Boolean(
				initialDraft ||
				restoreState !== "idle" ||
				[
					"asset",
					"reuseJob",
					"parentJob",
					"draftError",
					"upgrade",
					...(explicitDraft ? [] : ["resume"]),
				].some((key) => searchParams.has(key)),
			);
		void (async () => {
			try {
				if (!explicitRecovery && !searchParams.has("job")) {
					let savedWorkspace: ReturnType<typeof loadWorkspaceDraft> = null;
					try {
						if (!explicitDraft)
							savedWorkspace = loadWorkspaceDraft(
								window.sessionStorage,
								user.id,
								Date.now(),
								draftPath,
							);
					} catch {
						setStorageUnavailable(true);
					}
					const capsuleId = explicitDraft ? requestedAuthDraft : savedWorkspace?.authDraftId;
					const capsule = capsuleId
						? await restoreAuthDraft({
								id: capsuleId,
								ownerId: user.id,
								...(requestedAuthDraft
									? { returnPath: window.location.pathname + window.location.search }
									: draftPath === REFERENCE_EDITOR_PATH
										? { returnPath: draftPath }
										: {}),
							})
						: null;
					if (!active) return;
					const { saved, initialReferenceFile, initialSecondaryFile } = restoreReferencePair(
						explicitDraft,
						savedWorkspace,
						capsule,
					);
					// After the owner workspace saves its fields, only pending local files need IndexedDB.
					activeAuthDraftId.current =
						initialReferenceFile || initialSecondaryFile ? capsule?.id : undefined;
					if (explicitDraft && !capsule) {
						setMissingDraft(true);
						if (capsuleId)
							void trackGenerationJourney({
								stage: "draft_restore_failed",
								draftRef: capsuleId,
								reason: "unavailable",
							});
					} else if (pair && capsuleId && !capsule) {
						setStorageUnavailable(true);
					}
					if (saved) {
						const { productKey, ...input } = saved.values;
						setWorkspace((current) => ({
							...current,
							initialDraft: {
								productKey,
								submitted: "submitted" in saved ? saved.submitted : undefined,
								automaticPhotoPrompt:
									"automaticPhotoPrompt" in saved ? saved.automaticPhotoPrompt : undefined,
								input: {
									...input,
									kind: input.sourceAssetId ? "image-to-image" : "text-to-image",
									...(input.sourceAssetId
										? { sourceAssetId: input.sourceAssetId }
										: { sourceAssetId: undefined }),
								},
							},
							parentJobId: saved.parentJobId,
							temporaryReference: saved.temporaryReference,
							secondaryReference: saved.secondaryReference,
							initialReferenceFile,
							initialSecondaryFile,
							fundingSource: saved.fundingSource,
							formKey: current.formKey + 1,
						}));
						setSourceReady(false);
						if (capsule && explicitDraft)
							void trackGenerationJourney({ stage: "draft_restored", draftRef: capsule.id });
					}
					// The draft has already been restored locally. Removing its pointer must not rerender the page on the server.
					if (explicitDraft ? capsule : resumeWorkspace) clearLoginDraftPointer(requestedAuthDraft);
				}
			} catch {
				if (active) {
					if (explicitDraft) setMissingDraft(true);
					else setStorageUnavailable(true);
				}
			}
			if (active) {
				finished = true;
				setDraftReady(true);
			}
		})();
		return () => {
			active = false;
			if (!finished) initialized.current = false;
		};
	}, [
		draftPath,
		initialDraft,
		restoreState,
		searchParams,
		user?.id,
		user?.isAnonymous,
		recoveryAttempt,
	]);
	useEffect(() => {
		function resetWorkspace(event: Event) {
			const productKey = (event as CustomEvent<StudioWorkspaceResetDetail>).detail?.productKey;
			if (!isEditorProductKey(productKey)) return;
			setFreshProductKey(productKey);
			setWorkspace(beginNewEditorWorkspaceState);
			setMissingDraft(false);
			activeAuthDraftId.current = undefined;
			setSourceReady(false);
			setUpgradeRestored(false);
		}
		window.addEventListener(STUDIO_WORKSPACE_RESET_EVENT, resetWorkspace);
		return () => window.removeEventListener(STUDIO_WORKSPACE_RESET_EVENT, resetWorkspace);
	}, []);
	const persistDraft = useCallback(
		(
			values: GenerationFormValues,
			temporaryReference?: TemporaryReferenceReceipt,
			fundingSource?: "CREDITS" | "IMAGE_PASS",
			submitted?: true,
			secondaryReference?: TemporaryReferenceReceipt,
			automaticPhotoPrompt?: true,
		) => {
			if (!user?.id || user.isAnonymous) return;
			try {
				setStorageUnavailable(
					!saveWorkspaceDraft(
						window.sessionStorage,
						user.id,
						{
							values,
							submitted,
							automaticPhotoPrompt,
							parentJobId: workspace.parentJobId,
							temporaryReference,
							secondaryReference,
							fundingSource,
							...(draftPath === REFERENCE_EDITOR_PATH
								? pendingReferencePair(
										activeAuthDraftId.current,
										values.sourceAssetId ? undefined : workspace.initialReferenceFile,
										values.referenceAssetId ? undefined : workspace.initialSecondaryFile,
									)
								: { authDraftId: activeAuthDraftId.current }),
						},
						Date.now(),
						draftPath,
					),
				);
			} catch {
				setStorageUnavailable(true);
			}
		},
		[
			draftPath,
			user?.id,
			user?.isAnonymous,
			workspace.parentJobId,
			workspace.initialReferenceFile,
			workspace.initialSecondaryFile,
		],
	);

	useEffect(() => {
		if (claimedDraft && initialDraft) {
			void saasGrowthFunnel.draftClaimed(claimedDraftEventKey, initialDraft.productKey);
		}
	}, [claimedDraft, claimedDraftEventKey, initialDraft]);

	useEffect(() => {
		if (searchParams.has("authDraft") || !user?.id || user.isAnonymous) return;
		const upgrade = searchParams.get("upgrade") === "complete";
		if (!upgrade && searchParams.get("resume") !== "text") return;
		// The guest sign-in handoff contains text only. It cannot consume an account checkout.
		let restored: ReturnType<typeof readEditorUpgradeDraft>;
		try {
			restored = readEditorUpgradeDraft(
				window.sessionStorage,
				Date.now(),
				upgrade ? { ownerId: user.id, returnPath: toolPrompt?.returnPath } : undefined,
			);
		} catch {
			setStorageUnavailable(true);
			return;
		}
		if (!restored || (!upgrade && restored.draft.input.kind !== "text-to-image")) return;
		setWorkspace((current) => ({
			...current,
			parentJobId: restored.parentJobId,
			initialDraft: restored.draft,
			temporaryReference: restored.temporaryReference,
			secondaryReference: restored.secondaryReference,
			formKey: current.formKey + 1,
			recoveryVisible: true,
		}));
		setFreshProductKey(undefined);
		setSourceReady(restored.sourceReady);
		setUpgradeRestored(
			upgrade && canConfirmEditorUpgrade(restored.draft.productKey, allowedProductKeys),
		);
		const returnUrl = new URL(window.location.href);
		returnUrl.searchParams.delete("upgrade");
		returnUrl.searchParams.delete("resume");
		if (!isEffectEditor) returnUrl.searchParams.set("model", restored.draft.productKey);
		window.history.replaceState(null, "", returnUrl);
	}, [
		allowedProductKeys,
		pathname,
		searchParams,
		isEffectEditor,
		user?.id,
		user?.isAnonymous,
		toolPrompt?.returnPath,
	]);

	const unlinkSource = useCallback(
		(slot: "primary" | "secondary") => {
			const pair = draftPath === REFERENCE_EDITOR_PATH;
			if (!pair) activeAuthDraftId.current = undefined;
			setWorkspace((current) => {
				// Finishing or discarding one upload must keep the other local file recoverable.
				if (slot === "secondary")
					return current.initialSecondaryFile
						? { ...current, initialSecondaryFile: undefined }
						: current;
				// The file change also triggers persistence when the discarded upload
				// never received an asset ID and the form values did not change.
				if (current.initialReferenceFile)
					return { ...current, initialReferenceFile: undefined, parentJobId: null };
				return current.parentJobId ? { ...current, parentJobId: null } : current;
			});
		},
		[draftPath],
	);

	function selectJob(nextJobId: string | null) {
		const url = new URL(window.location.href);
		if (nextJobId) url.searchParams.set("job", nextJobId);
		else url.searchParams.delete("job");
		for (const key of [
			"asset",
			"reuseJob",
			"parentJob",
			"resultVersion",
			"draftError",
			"upgrade",
			"resume",
		])
			url.searchParams.delete(key);
		window.history.replaceState(null, "", url);
	}

	function closePreview() {
		const url = new URL(window.location.href);
		url.searchParams.delete("job");
		window.history.replaceState(null, "", url);
		document.getElementById("generation-prompt")?.focus({ preventScroll: true });
	}

	function beginNewEdit() {
		activeAuthDraftId.current = undefined;
		setWorkspace(beginNewEditorWorkspaceState);
		setFreshProductKey(undefined);
		setSourceReady(false);
		setUpgradeRestored(false);
		window.history.replaceState(
			null,
			"",
			effectEditor || toolPrompt?.returnLocale ? draftPath : pathname,
		);
	}
	const result = jobId ? (
		<div
			className="mt-5"
			id="current-editor-result"
			tabIndex={-1}
			aria-label={t("workspace.result")}
		>
			<div className="mb-2 flex justify-end">
				<Button type="button" variant="ghost" onClick={closePreview}>
					<XIcon className="size-4" aria-hidden="true" />
					{t("workspace.closePreview")}
				</Button>
			</div>
			<EditorResultPanel
				onPhotoAction={
					active && draftReady && !effectEditor && !toolPrompt
						? (detail) => photoActionRef.current?.(detail) ?? false
						: undefined
				}
				jobId={jobId}
				onNew={beginNewEdit}
				offerPortraitPack={active && jobId === submittedJobId}
				onResultLoad={active && jobId === submittedJobId ? resultReveal.reveal : undefined}
			/>
		</div>
	) : null;

	return (
		<div className="mt-6 min-w-0">
			{workspace.recoveryVisible && restoreNotice === "quality-upgrade-required" && (
				<Alert className="mb-5">
					<AlertDescription>{t("restore.qualityUpgradeRequired")}</AlertDescription>
				</Alert>
			)}
			{workspace.recoveryVisible && restoreState === "verifying" && (
				<Alert className="mb-5">
					<AlertDescription>{t("restore.verifying")}</AlertDescription>
				</Alert>
			)}
			{upgradeRestored && (
				<Alert className="mb-5">
					<AlertDescription>{t("restore.upgradeComplete")}</AlertDescription>
				</Alert>
			)}
			{workspace.recoveryVisible && restoreState === "error" && (
				<Alert className="mb-5" variant="error">
					<AlertDescription>{t("restore.unavailable")}</AlertDescription>
				</Alert>
			)}
			{storageUnavailable && (
				<output className="mb-3 text-xs text-amber-200 block">
					{studio("storageUnavailable")}
				</output>
			)}
			{missingDraft && !jobId && (
				<div role="alert" className="mb-4 p-4 text-sm text-amber-100 bg-black/20 rounded-xl">
					<p>{studio("draftRecovery.missing")}</p>
					<div className="mt-3 gap-2 flex flex-wrap">
						<Button
							type="button"
							onClick={() => {
								initialized.current = false;
								setDraftReady(false);
								setMissingDraft(false);
								setRecoveryAttempt((attempt) => attempt + 1);
							}}
						>
							{studio("draftRecovery.retry")}
						</Button>
						<Button
							type="button"
							variant="ghost"
							onClick={() => {
								clearLoginDraftPointer(searchParams.get("authDraft"));
								setMissingDraft(false);
							}}
						>
							{studio("draftRecovery.fresh")}
						</Button>
					</div>
				</div>
			)}
			<div data-editor-layout="inline" className="min-w-0" hidden={missingDraft && !jobId}>
				<LocalReferenceProvider>
					<GenerationForm
						photoActionRef={photoActionRef}
						ready={draftReady && !missingDraft}
						requireReference={requireReference}
						layout={
							pathname === "/image-to-image" ||
							pathname === REFERENCE_EDITOR_PATH ||
							pathname === "/photo-to-coloring-page" ||
							effectEditor
								? "minimal"
								: "default"
						}
						onSourceChanged={unlinkSource}
						onDraftChange={draftReady && !missingDraft ? persistDraft : undefined}
						workspaceDraftPath={draftPath}
						jobId={jobId}
						key={workspace.formKey}
						initialDraft={workspace.initialDraft}
						initialTemporaryReference={workspace.temporaryReference}
						initialSecondaryReference={workspace.secondaryReference}
						initialReferenceFile={workspace.initialReferenceFile}
						initialSecondaryFile={workspace.initialSecondaryFile}
						initialFundingSource={workspace.fundingSource}
						initialProductKey={freshProductKey}
						allowedProductKeys={allowedProductKeys}
						allowedImageSkuKeys={allowedImageSkuKeys}
						initialSourceReady={sourceReady}
						parentJobId={workspace.parentJobId}
						onGenerationStart={() => {
							setSubmittedJobId(null);
							resultReveal.start();
						}}
						onSubmissionNotice={active ? resultReveal.revealNotice : undefined}
						onCreated={(id) => {
							setSubmittedJobId(id);
							// Start the authorized read as soon as the server accepts the job.
							// The URL owns selection again once the router catches up.
							startTransition(() => {
								showJob(id);
								selectJob(id);
							});
						}}
					/>
					{resultContainer ? createPortal(result, resultContainer) : result}
				</LocalReferenceProvider>
			</div>
			<section className="mt-5" aria-label={t("workspace.recent")}>
				<RecentJobQueue selectedJobId={jobId} onSelect={selectJob} />
			</section>
		</div>
	);
}
