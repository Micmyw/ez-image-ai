"use client";

import { useSession } from "@auth/hooks/use-session";
import { useGenerationMode, useGeneratorSignInDraft } from "@media/lib/generation-mode-context";
import { videoJobUrl, validVideoJobId } from "@media/lib/generator-navigation";
import { validHungryCatPhoto } from "@repo/config/hungry-cat";
import {
	getVideoModel,
	isHappyWanVideo,
	validHappyWanFrame,
	SEEDANCE_26_VIDEO_KEY,
	validSeedance26Frame,
} from "@repo/config/video-models";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ComponentProps } from "react";

import { videoApi, type VideoQuote, type VideoRequest } from "./api";
import {
	parseVideoDraft,
	serializeVideoDraft,
	videoConfirmationKey,
	videoDraftKey,
	VIDEO_GUEST_HANDOFF_KEY,
} from "./draft-storage";
import {
	createVideoConfirmation,
	createVideoSubmissionConfirmation,
	changeVideoDraft,
	initialVideoDraft,
	getVideoFailureRecovery,
	parseVideoConfirmation,
	restoreVideoDraft,
	validateVideoDraft,
	videoRequestFor,
	videoSelectionCredits,
	videoSelectionPricing,
	videoSelectionAvailable,
	type VideoConfirmation,
	type VideoDraft,
	type VideoErrorKey,
} from "./model";
import { useVideoCatalog } from "./use-video";
import { useVideoUpload } from "./use-video-upload";
import { VideoComposer } from "./VideoComposer";

type VideoOperation = { epoch: number };

type VideoTool = {
	scope:
		| "magi-2"
		| "happywan"
		| "seedance-2-6"
		| "fashion-show-front-row-ai"
		| "hungry-cat-at-5-am-ai";
	resolvingOwner: boolean;
	locale: string;
	initialDraft: VideoDraft;
	accepts: (draft: VideoDraft) => boolean;
};

export function VideoWorkspace({ initialJobId }: { initialJobId: string | null }) {
	const composer = useVideoWorkspace(initialJobId);
	return <VideoComposer {...composer} />;
}

/** Dedicated tools reuse submission, upload, receipt and owner fences with separate tab storage. */
export function useVideoWorkspace(
	initialJobId: string | null,
	tool?: VideoTool,
): ComponentProps<typeof VideoComposer> {
	const defaultDraft = tool?.initialDraft ?? initialVideoDraft;
	const prefix = tool ? `${tool.scope}:` : "";
	const handoffKey = prefix + VIDEO_GUEST_HANDOFF_KEY;
	const { user } = useSession();
	const registered = Boolean(user && !user.isAnonymous);
	const owner = registered ? user!.id : "guest";
	const workspace = useGenerationMode();
	const queryClient = useQueryClient();
	const catalog = useVideoCatalog();
	const maximumBytes = catalog.data?.maxInputBytes ?? 10 * 1024 * 1024;
	const { upload, select, clear } = useVideoUpload(maximumBytes);
	// Keep an untouched tool default out of account and guest draft storage.
	const [editedDraft, setDraft] = useState<VideoDraft | null>(null);
	const draft = editedDraft ?? defaultDraft;
	const [draftQuote, setDraftQuote] = useState<VideoQuote | null>(null);
	const [quoteExpired, setQuoteExpired] = useState(false);
	const [confirmation, setConfirmation] = useState<VideoConfirmation | null>(null);
	// Owner restoration and catalog refresh can run in the same commit. Only a draft
	// price can be invalidated. The pending v1 receipt owns its original quote.
	const quote = confirmation?.version === 1 ? confirmation.quote : draftQuote;
	const [busy, setBusy] = useState<"quote" | "create" | null>(null);
	const [error, setError] = useState<VideoErrorKey | null>(null);
	const [jobId, setJobId] = useState(initialJobId);
	const [ready, setReady] = useState(false);
	const [draftOwner, setDraftOwner] = useState<string | null>(null);
	const [storageUnavailable, setStorageUnavailable] = useState(false);
	const previousRouteJob = useRef(initialJobId);
	const live = useRef(true);
	const ownerEpoch = useRef(0);
	const operation = useRef<VideoOperation | null>(null);
	useEffect(() => {
		live.current = true;
		ownerEpoch.current++;
		return () => {
			live.current = false;
			operation.current = null;
		};
	}, []);
	const revision = useRef(0);
	const quotedRequest = useRef<{ request: VideoRequest; revision: number } | null>(null);
	const restoredOwner = useRef<string | null>(null);
	const storageKey = registered ? prefix + videoConfirmationKey(owner) : null;
	const lastJobKey = `${prefix}video-v1:last-job:${owner}`;
	const draftKey = prefix + videoDraftKey(owner);
	function saveConfirmation(value: VideoConfirmation | null) {
		setConfirmation(value);
		if (!storageKey) return;
		try {
			if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
			else sessionStorage.removeItem(storageKey);
		} catch {
			setStorageUnavailable(true); // The in-memory identity remains stable.
		}
	}
	useEffect(() => {
		if (tool?.resolvingOwner || restoredOwner.current === owner) return;
		ownerEpoch.current++;
		operation.current = null;
		if (restoredOwner.current !== null) {
			revision.current++;
			clear();
			setReady(false);
			setDraft(null);
			setDraftQuote(null);
			setConfirmation(null);
			setBusy(null);
			setError(null);
			setJobId(null);
			quotedRequest.current = null;
		}
		restoredOwner.current = owner;
		try {
			const pending = storageKey
				? parseVideoConfirmation(sessionStorage.getItem(storageKey), owner)
				: null;
			const saved =
				pending && (!tool || tool.accepts(restoreVideoDraft(pending.input.request)))
					? pending
					: null;
			let restored = parseVideoDraft(sessionStorage.getItem(draftKey), owner);
			if (registered && new URLSearchParams(window.location.search).get("videoResume") === "1") {
				const handoff = parseVideoDraft(sessionStorage.getItem(handoffKey), "guest");
				if (handoff) restored = handoff;
				sessionStorage.removeItem(handoffKey);
				sessionStorage.removeItem(prefix + videoDraftKey("guest"));
			}
			if (saved) {
				setDraft({
					...restoreVideoDraft(saved.input.request),
					...(restored?.variantSelections ? { variantSelections: restored.variantSelections } : {}),
				});
				// A stored intent may have an older request still running on the
				// server, even when no accepted job is visible to this tab yet.
				const restoredConfirmation: VideoConfirmation =
					saved.version === 2 ? { ...saved, recoveryRequired: true } : saved;
				setConfirmation(restoredConfirmation);
				if (storageKey && saved.version === 2)
					sessionStorage.setItem(storageKey, JSON.stringify(restoredConfirmation));
			} else if (restored && (!tool || tool.accepts(restored))) setDraft(restored);
			if (!initialJobId && registered) {
				const latest = validVideoJobId(sessionStorage.getItem(lastJobKey));
				if (latest) {
					setJobId(latest);
					window.history.replaceState(null, "", videoJobUrl(window.location.href, latest));
				}
			}
		} catch {
			setStorageUnavailable(true);
		}
		setDraftOwner(owner);
		setReady(true);
	}, [
		owner,
		registered,
		storageKey,
		initialJobId,
		clear,
		prefix,
		lastJobKey,
		handoffKey,
		draftKey,
		tool,
	]);
	useEffect(() => {
		// The restore effect schedules state updates. Do not persist the previous
		// owner's render under a new owner's storage key before those updates commit.
		if (!ready || draftOwner !== owner || (tool && !editedDraft)) return;
		try {
			sessionStorage.setItem(draftKey, serializeVideoDraft(draft, owner));
		} catch {
			setStorageUnavailable(true);
		}
	}, [draft, draftOwner, owner, ready, draftKey, tool, editedDraft]);
	useEffect(() => {
		if (previousRouteJob.current === initialJobId) return;
		previousRouteJob.current = initialJobId;
		if (initialJobId) setJobId(initialJobId);
	}, [initialJobId]);
	useEffect(() => {
		if (!quote) {
			setQuoteExpired(false);
			return;
		}
		const remaining = Date.parse(quote.expiresAt) - Date.now();
		setQuoteExpired(remaining <= 0);
		if (remaining <= 0) return;
		const timer = setTimeout(() => setQuoteExpired(true), Math.min(remaining, 2_147_483_647));
		return () => clearTimeout(timer);
	}, [quote]);
	useEffect(() => {
		if (!upload.assetId) return;
		revision.current++;
		setDraft((current) => current && changeVideoDraft(current, { inputAssetId: upload.assetId }));
		setDraftQuote(null);
		quotedRequest.current = null;
	}, [upload.assetId]);
	function change(patch: Partial<VideoDraft>) {
		if (operation.current || confirmation || busy === "create") return;
		revision.current++;
		setDraft((current) => {
			const next = changeVideoDraft(current ?? defaultDraft, patch, catalog.data);
			return !tool || tool.accepts(next) ? next : current;
		});
		setDraftQuote(null);
		quotedRequest.current = null;
		setError(null);
	}
	function handleFailure(failure: unknown, intent?: VideoConfirmation) {
		const recovery = getVideoFailureRecovery(failure);
		setError(recovery.reason);
		if (intent?.version === 2 && (intent.recoveryRequired || !recovery.clearQuote)) {
			// A retry's changed policy cannot prove the previous request will not
			// commit. Keep its original key/input and allow only explicit recovery.
			saveConfirmation({ ...intent, recoveryRequired: true });
			return;
		}
		if (recovery.clearQuote) {
			saveConfirmation(null);
			setDraftQuote(null);
			quotedRequest.current = null;
		}
		if (recovery.normalizeDraft) {
			// Admission definitively rejected this request. Only now may its editable
			// settings follow current capabilities; a restored reference needs re-selection.
			revision.current++;
			setDraft((current) => {
				const source = current ?? defaultDraft;
				return changeVideoDraft(source, {
					mode: source.mode,
					inputAssetId:
						upload.status === "sealed" && upload.assetId === source.inputAssetId
							? source.inputAssetId
							: null,
				});
			});
		}
		if (recovery.refreshCatalog)
			void queryClient.invalidateQueries({ queryKey: ["video-v1", "catalog", owner], exact: true });
	}
	function isCurrentOperation(token: VideoOperation) {
		return live.current && ownerEpoch.current === token.epoch && operation.current === token;
	}
	function finishOperation(token: VideoOperation) {
		// An earlier A request cannot release a later A request after A → B → A.
		if (!isCurrentOperation(token)) return;
		operation.current = null;
		setBusy(null);
	}
	async function generate() {
		if (
			operation.current ||
			!enabled ||
			invalidFrame ||
			confirmation ||
			uploading ||
			!ready ||
			draftOwner !== owner
		)
			return;
		const invalid = validateVideoDraft(draft);
		if (invalid) {
			setError(invalid);
			return;
		}
		const token = { epoch: ownerEpoch.current };
		operation.current = token;
		setBusy("create");
		setError(null);
		setDraftQuote(null);
		quotedRequest.current = null;
		const request = videoRequestFor(draft);
		try {
			await submit(
				token,
				createVideoSubmissionConfirmation(owner, request, previewCredits!, previewPricing),
			);
		} catch (failure) {
			if (isCurrentOperation(token)) handleFailure(failure);
		} finally {
			finishOperation(token);
		}
	}
	async function confirm() {
		if (
			operation.current ||
			(!quote && !confirmation) ||
			!registered ||
			draftOwner !== owner ||
			(!enabled && !confirmation)
		)
			return;
		if (!confirmation && (!quote || quoteExpired || Date.parse(quote.expiresAt) <= Date.now())) {
			setError("quoteExpired");
			return;
		}
		const snapshot = quotedRequest.current;
		if (!confirmation && (!snapshot || snapshot.revision !== revision.current)) {
			setDraftQuote(null);
			return;
		}
		const token = { epoch: ownerEpoch.current };
		operation.current = token;
		setBusy("create");
		setError(null);
		try {
			await submit(token, confirmation ?? createVideoConfirmation(snapshot!.request, quote!));
		} finally {
			finishOperation(token);
		}
	}
	async function submit(token: VideoOperation, intent: VideoConfirmation) {
		if (!isCurrentOperation(token)) return;
		setBusy("create");
		// Persist before sending. Retrying a timeout or refreshing reuses this exact request/key.
		saveConfirmation(intent);
		try {
			const result =
				intent.version === 1
					? { kind: "created" as const, state: await videoApi.jobs.create(intent.input) }
					: await videoApi.jobs.submit(intent.input);
			if (!isCurrentOperation(token)) return;
			if (result.kind === "quote_only") {
				// The response proves this submission did not reserve credits. Keep
				// the changed quote for the existing, explicit confirmation action.
				saveConfirmation(null);
				setDraftQuote(result.quote);
				quotedRequest.current = { request: intent.input.request, revision: revision.current };
				if (Date.parse(result.quote.expiresAt) <= Date.now()) setError("quoteExpired");
				else await catalog.refetch();
				return;
			}
			const state = result.state;
			// Save the receipt before displaying it; an immediate refresh may beat router.replace.
			try {
				if (user?.id) sessionStorage.setItem(lastJobKey, state.jobId);
			} catch {
				/* History is the durable recovery path. */
			}
			saveConfirmation(null);
			setDraftQuote(null);
			quotedRequest.current = null;
			// A reloaded retry may carry a sealed portrait solely in its receipt.
			// Do not authorize another clip from a photo the user can no longer see.
			if ((tool?.initialDraft.frontRow || tool?.initialDraft.hungryCat) && !upload.preview)
				setDraft(
					(current) =>
						current && changeVideoDraft(current, { mode: "image-to-video", inputAssetId: null }),
				);
			setJobId(state.jobId);
			queryClient.setQueryData(["video-v1", "job", user?.id, state.jobId], state);
			void queryClient.invalidateQueries({ queryKey: ["video-v1", "history"] });
			void queryClient.invalidateQueries({ queryKey: ["media-credit-account"] });
			window.history.replaceState(null, "", videoJobUrl(window.location.href, state.jobId));
		} catch (failure) {
			if (isCurrentOperation(token)) handleFailure(failure, intent);
		}
	}
	const uploading = upload.status === "uploading" || upload.status === "sealing";
	const selectedModel = getVideoModel(draft.productKey)!;
	// A frame sealed for another model may be outside the selected model's dimensions.
	// Only new requests are affected. Never block recovery of a saved confirmation.
	const invalidFrame = Boolean(
		!confirmation &&
		upload.assetId &&
		upload.assetId === draft.inputAssetId &&
		upload.dimensions &&
		((isHappyWanVideo(draft.productKey) &&
			!validHappyWanFrame(upload.dimensions.width, upload.dimensions.height)) ||
			(draft.hungryCat &&
				!validHungryCatPhoto(upload.dimensions.width, upload.dimensions.height)) ||
			(draft.productKey === SEEDANCE_26_VIDEO_KEY &&
				!validSeedance26Frame(upload.dimensions.width, upload.dimensions.height))),
	);
	const previewCredits =
		registered && !catalog.isError ? videoSelectionCredits(draft, catalog.data) : null;
	const enabled = registered && !catalog.isError && videoSelectionAvailable(draft, catalog.data);
	const previewPricing =
		registered && !catalog.isError ? videoSelectionPricing(draft, catalog.data) : null;

	const availability = JSON.stringify([enabled, previewCredits, previewPricing]);
	const previousAvailability = useRef(availability);
	useEffect(() => {
		if (previousAvailability.current === availability) return;
		previousAvailability.current = availability;
		// Pending submissions replay their immutable receipt even when new generation closes.
		if (!confirmation) {
			// A fresh quote may have triggered this catalog refresh. Retain it when
			// the refreshed selection agrees; only changed/unavailable prices invalidate it.
			if (
				quote &&
				enabled &&
				quotedRequest.current?.revision === revision.current &&
				quote.credits === previewCredits &&
				JSON.stringify(quote.pricing ?? null) === JSON.stringify(previewPricing)
			)
				return;
			revision.current++;
			setDraftQuote(null);
			quotedRequest.current = null;
		}
	}, [availability, confirmation, enabled, previewCredits, previewPricing, quote]);
	const previousMode = useRef(workspace?.mode);
	useEffect(() => {
		if (previousMode.current === workspace?.mode) return;
		previousMode.current = workspace?.mode;
		// An accepted or uncertain create continues. Unsubmitted hidden quotes do not.
		if (!confirmation) {
			revision.current++;
			setDraftQuote(null);
			quotedRequest.current = null;
		}
	}, [workspace?.mode, confirmation]);
	useGeneratorSignInDraft((destination) => {
		if (!registered) {
			sessionStorage.setItem(handoffKey, serializeVideoDraft(draft, "guest"));
			destination.searchParams.set("videoResume", "1");
		}
	});
	async function signIn() {
		try {
			if (tool) {
				const query = new URLSearchParams();
				if (["de", "es", "fr"].includes(tool.locale)) query.set("lang", tool.locale);
				if (jobId) query.set("videoJob", jobId);
				if (!registered) {
					sessionStorage.setItem(handoffKey, serializeVideoDraft(draft, "guest"));
					query.set("videoResume", "1");
				}
				const target = `/${tool.scope}${query.size ? `?${query}` : ""}`;
				window.location.assign(`/login?redirectTo=${encodeURIComponent(target)}`);
				return;
			}
			const target = registered
				? `/create?mode=video${jobId ? `&videoJob=${encodeURIComponent(jobId)}` : ""}`
				: "/create?mode=video&videoResume=1";
			const destination = (await workspace?.prepareSignIn(target)) ?? target;
			window.location.assign(`/login?redirectTo=${encodeURIComponent(destination)}`);
		} catch {
			setStorageUnavailable(true);
		}
	}
	return {
		draft,
		upload,
		invalidFrame,
		registered,
		uploading,
		ready,
		enabled,
		busy,
		quote,
		previewCredits,
		previewPricing,
		quoteExpired,
		error,
		maximumBytes,
		storageUnavailable,
		models: catalog.data?.models ?? [],
		locked: !ready || draftOwner !== owner || Boolean(busy) || Boolean(confirmation),
		pendingPrice:
			confirmation?.version === 2
				? {
						credits: confirmation.input.expectedCredits,
						pricing: confirmation.input.expectedPricing ?? undefined,
					}
				: undefined,
		confirmation: Boolean(confirmation),
		jobId: registered ? jobId : null,
		catalogPending: registered && catalog.isPending,
		catalogError: registered && catalog.isError,
		catalogUnavailable:
			registered && !catalog.isPending && !catalog.isError && !catalog.data?.available,
		selectionUnavailable:
			registered && !catalog.isPending && catalog.data?.accessAllowed === true && !enabled,
		onChange: change,
		onGenerate: generate,
		onConfirm: confirm,
		onSignIn: signIn,
		onRetryCatalog: () => {
			void catalog.refetch();
		},
		onSelectFile: (file) => {
			if (confirmation || busy || !selectedModel.modes.includes("image-to-video")) return;
			if (!registered) {
				void signIn();
				return;
			}
			change({ mode: "image-to-video", inputAssetId: null });
			void select(file);
		},
		onRemoveFile: () => {
			clear();
			change(
				tool?.initialDraft.mode === "image-to-video"
					? { mode: "image-to-video", inputAssetId: null }
					: { inputAssetId: null },
			);
		},
	};
}
