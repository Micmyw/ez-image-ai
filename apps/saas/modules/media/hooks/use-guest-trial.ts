"use client";

import {
	getImageProductSelectionContract,
	type ImageAspectRatio,
	type ImageBackground,
	type ImageOutputFormat,
	type PublicModerationReason,
} from "@repo/config/client";
import {
	GUEST_TRIAL_MODELS,
	type GuestTrialProductKey,
	type GuestTrialSkuKey,
} from "@repo/config/guest-trial";
import { captureBrowserGrowthAnalyticsAttribution } from "@repo/utils";
import {
	createJourneyReference,
	rememberJourneyJob,
	trackGenerationJourney,
} from "@shared/lib/generation-journey";
import { saasGrowthFunnel } from "@shared/lib/growth-analytics";
import { orpcClient } from "@shared/lib/orpc-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { sanitizeEffectEditorReturnPath } from "../../effects/lib/editor-selection";
import {
	claimInlineGuestDraft,
	rememberInlineGuestTrial,
	shouldRestoreInlineGuestTrial,
} from "../../landing/lib/inline-guest-trial";
import { getModerationErrorReason, getPromptSafetyOutcome } from "../lib/editor-error";
import type { GenerationFormValues } from "../lib/form-schema";
import { getGuestDeviceId } from "../lib/guest-device";
import {
	isGuestTrialTerminal,
	resolveGuestTrialView,
	type GuestTrialSnapshot,
} from "../lib/guest-trial-state";
import { sanitizeToolReturnPath } from "../lib/tool-return-path";

type GuestDraft = {
	sourceAssetId: string;
	prompt: string;
	productKey: GuestTrialProductKey;
	skuKey: GuestTrialSkuKey;
	aspectRatio: ImageAspectRatio;
	background?: ImageBackground;
};
export type InlineGuestDraft = GuestDraft & {
	capabilityVersion: string;
	outputFormat?: ImageOutputFormat;
};
export type GuestToolPreset = { prompt: string; aspectRatio?: ImageAspectRatio };
type GuestErrorKey =
	| "regionExcluded"
	| "regionUnverified"
	| "eligibility"
	| "trialExhausted"
	| "submit"
	| "access"
	| "download"
	| "link"
	| "turnstile";
type LinkDestination = "login" | "signup";
type TrialAllowance = { limit: number; remaining: number; resetsAt: null };
type GuestInitialLoad = { reason?: string; trialAllowance?: TrialAllowance | null } & (
	| { kind: "redirect" }
	| { kind: "snapshot"; capabilityVersion?: string; snapshot: GuestTrialSnapshot }
	| {
			kind: "draft";
			capabilityVersion: string;
			draft: GuestDraft;
	  }
	| { kind: "unavailable"; capabilityVersion: string; draft?: GuestDraft | null }
);

export function useGuestTrial({
	registered = false,
	effectReturnPath,
	inlineDraft,
	preset,
}: {
	registered?: boolean;
	effectReturnPath?: string;
	inlineDraft?: InlineGuestDraft;
	preset?: GuestToolPreset;
} = {}) {
	const returnAfterDraftLink =
		sanitizeToolReturnPath(effectReturnPath) ??
		sanitizeEffectEditorReturnPath(effectReturnPath) ??
		"/create";
	const currentReturnPath = useRef(returnAfterDraftLink);
	currentReturnPath.current = returnAfterDraftLink;
	const [capabilityVersion, setCapabilityVersion] = useState<string>();
	const [draft, setDraft] = useState<GuestDraft>();
	const [editablePrompt, setPrompt] = useState("");
	const [snapshot, setSnapshot] = useState<GuestTrialSnapshot | null>(null);
	// Keep a remix of this accepted edit in this component only. Restored jobs
	// have no private prompt or source available for reuse.
	const confirmedEdit = useRef<{ jobId: string; values: GenerationFormValues } | null>(null);
	const [errorKey, setErrorKey] = useState<GuestErrorKey>();
	const [trialExhausted, setTrialExhausted] = useState(false);
	const [moderationError, setModerationError] = useState<{
		outcome: NonNullable<ReturnType<typeof getPromptSafetyOutcome>>;
		reason: PublicModerationReason | null;
	} | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const submitInFlight = useRef(false);
	const [submissionLocked, setSubmissionLocked] = useState(false);
	const submissionAttempt = useRef<{
		idempotencyKey: string;
		fingerprint: string;
		preset?: GuestToolPreset;
		actionRef?: string;
		startedAt: number;
	} | null>(null);
	const activePreset = submissionAttempt.current?.preset ?? preset;
	const prompt = activePreset?.prompt ?? editablePrompt;
	const [resultUrl, setResultUrl] = useState<string | null>(null);
	const [accessRetryNonce, setAccessRetryNonce] = useState(0);
	const [submitErrorNonce, setSubmitErrorNonce] = useState(0);
	const [clockNow, setClockNow] = useState(() => new Date());
	const [trialAllowance, setTrialAllowance] = useState<TrialAllowance | null>(null);
	const initialLoad = useRef<{
		registered: boolean;
		inlineDraft?: InlineGuestDraft;
		request: Promise<GuestInitialLoad>;
	} | null>(null);
	const updateSnapshot = useCallback((next: GuestTrialSnapshot) => {
		setClockNow(new Date());
		setSnapshot(next);
	}, []);

	const pollJob = useCallback(
		async (jobId: string): Promise<GuestTrialSnapshot> => {
			return registered
				? await orpcClient.media.getGrantedGuestJob({ jobId })
				: await orpcClient.media.getGuestJob({ jobId });
		},
		[registered],
	);

	useEffect(() => {
		if (
			!initialLoad.current ||
			initialLoad.current.registered !== registered ||
			initialLoad.current.inlineDraft !== inlineDraft
		) {
			initialLoad.current = {
				registered,
				inlineDraft,
				request: loadInitialGuestTrial(registered, pollJob, inlineDraft),
			};
		}
		let active = true;
		void initialLoad.current.request
			.then((result) => {
				if (!active) return;
				setTrialAllowance(result.trialAllowance ?? null);
				if (result.kind === "redirect") {
					window.location.assign(currentReturnPath.current);
					return;
				}
				if (result.kind === "snapshot") {
					if (result.capabilityVersion) setCapabilityVersion(result.capabilityVersion);
					updateSnapshot(result.snapshot);
					return;
				}
				setCapabilityVersion(result.capabilityVersion);
				if (result.kind === "draft") {
					setDraft(result.draft);
					setPrompt(result.draft.prompt);
					return;
				}
				if (result.draft) setDraft(result.draft);
				setErrorKey(
					result.reason === "REGION_EXCLUDED"
						? "regionExcluded"
						: result.reason === "REGION_UNVERIFIED"
							? "regionUnverified"
							: "eligibility",
				);
			})
			.catch(() => {
				if (active) setErrorKey("eligibility");
			});
		return () => {
			active = false;
		};
	}, [pollJob, registered, updateSnapshot, inlineDraft]);

	const view = useMemo(() => resolveGuestTrialView(snapshot, clockNow), [clockNow, snapshot]);
	const allowanceSpent =
		view.state === "ready" && snapshot?.trialConsumed && trialAllowance?.remaining === 0;
	useEffect(() => {
		if (registered || allowanceSpent || !view.jobId || !isGuestTrialTerminal(view.state)) return;
		let active = true;
		let timer: number | undefined;
		const refresh = async () => {
			try {
				const eligibility = await loadGuestEligibility();
				if (!active) return;
				setTrialAllowance(eligibility.trialAllowance);
				if (eligibility.eligible && eligibility.claimedDraft) {
					setDraft(eligibility.claimedDraft);
					setPrompt(eligibility.claimedDraft.prompt);
					setCapabilityVersion(eligibility.capabilityVersion);
					setSnapshot(null);
					setResultUrl(null);
					setErrorKey(undefined);
				} else if (
					!eligibility.eligible &&
					eligibility.trialAllowance?.remaining &&
					eligibility.reason === "EXISTING_TRIAL"
				) {
					// Approved output can be visible while the previous job is still settling.
					timer = window.setTimeout(() => void refresh(), 2_500);
				}
			} catch {
				/* Keep the current result available; admission checks the quota again. */
			}
		};
		void refresh();
		return () => {
			active = false;
			if (timer) window.clearTimeout(timer);
		};
	}, [registered, allowanceSpent, view.jobId, view.state]);
	const requestAccess = useCallback(
		async (jobId: string, assetId: string, disposition: "inline" | "attachment") => {
			return registered
				? await orpcClient.media.getAssetAccessUrl({ jobId, assetId, disposition })
				: await orpcClient.media.getGuestAssetAccessUrl({ jobId, assetId, disposition });
		},
		[registered],
	);

	useEffect(() => {
		if (!snapshot) return;
		const deadlines = [
			...(snapshot.stage === "WAITING" ? [snapshot.estimateExpiresAt] : []),
			snapshot.resultExpiresAt,
		]
			.map((value) => new Date(value).getTime())
			.filter((value) => Number.isFinite(value) && value > clockNow.getTime());
		if (deadlines.length === 0) return;
		const nextDeadline = Math.min(...deadlines);
		const delay = Math.min(Math.max(nextDeadline - Date.now() + 25, 0), 2_147_483_647);
		const timer = window.setTimeout(() => setClockNow(new Date()), delay);
		return () => window.clearTimeout(timer);
	}, [clockNow, snapshot]);

	useEffect(() => {
		if (!snapshot?.jobId || isGuestTrialTerminal(view.state)) return;
		const timer = window.setInterval(() => {
			if (document.visibilityState !== "visible") return;
			void pollJob(snapshot.jobId)
				.then(updateSnapshot)
				.catch(() => setErrorKey("eligibility"));
		}, 2_500);
		return () => window.clearInterval(timer);
	}, [pollJob, snapshot?.jobId, updateSnapshot, view.state]);

	useEffect(() => {
		if (view.state !== "ready" || !view.jobId || !view.resultAssetId || resultUrl) return;
		void saasGrowthFunnel.guestResultReady(view.jobId);
		let active = true;
		void requestAccess(view.jobId, view.resultAssetId, "inline")
			.then((result) => {
				if (active) {
					setResultUrl(result.url);
					// Visibility is recorded by the decoded, on-screen image in GuestResultCard.
					setErrorKey((current) => (current === "access" ? undefined : current));
				}
			})
			.catch(() => {
				if (active) setErrorKey("access");
			});
		return () => {
			active = false;
		};
	}, [accessRetryNonce, requestAccess, resultUrl, view.jobId, view.resultAssetId, view.state]);

	function retryAccess() {
		if (view.state !== "ready" || !view.jobId || !view.resultAssetId) return;
		setResultUrl(null);
		setErrorKey(undefined);
		setAccessRetryNonce((value) => value + 1);
	}

	const canSubmit = Boolean(
		draft?.sourceAssetId &&
		capabilityVersion &&
		!snapshot &&
		!trialExhausted &&
		!["regionExcluded", "regionUnverified", "eligibility"].includes(errorKey ?? "") &&
		(trialAllowance?.remaining ?? 1) > 0,
	);
	async function submit(
		turnstileToken: string,
		originalClick?: { actionRef?: string; startedAt: number },
	) {
		if (submitInFlight.current || !canSubmit || !draft || !capabilityVersion || !prompt.trim())
			return;
		if (!turnstileToken) {
			setErrorKey("turnstile");
			setSubmitErrorNonce((value) => value + 1);
			return;
		}
		const aspectRatio = activePreset?.aspectRatio ?? draft.aspectRatio;
		const fingerprint = JSON.stringify([
			draft.sourceAssetId,
			draft.productKey,
			draft.skuKey,
			aspectRatio,
			draft.background,
			prompt.trim(),
		]);
		if (submissionAttempt.current && submissionAttempt.current.fingerprint !== fingerprint) return;
		submissionAttempt.current ??= {
			idempotencyKey: createIdempotencyKey("guest-submit"),
			fingerprint,
			preset,
			actionRef: originalClick?.actionRef ?? createJourneyReference(),
			startedAt: originalClick?.startedAt ?? performance.now(),
		};
		void trackGenerationJourney({
			stage: "generate_clicked",
			actionRef: submissionAttempt.current.actionRef,
			publicModel: draft.productKey,
		});
		setSubmissionLocked(true);
		submitInFlight.current = true;
		setIsSubmitting(true);
		setErrorKey(undefined);
		setModerationError(null);
		const attribution = captureBrowserGrowthAnalyticsAttribution();
		try {
			const next = await orpcClient.media.submitGuestGeneration({
				journey: { actionRef: submissionAttempt.current?.actionRef },
				capabilityVersion,
				...(inlineDraft?.sourceAssetId === draft.sourceAssetId && {
					claimDraft: { outputFormat: inlineDraft.outputFormat },
				}),
				productKey: draft.productKey,
				skuKey: draft.skuKey,
				sourceAssetId: draft.sourceAssetId,
				prompt: prompt.trim(),
				aspectRatio,
				...(draft.background === undefined ? {} : { background: draft.background }),
				idempotencyKey: submissionAttempt.current!.idempotencyKey,
				deviceId: await getGuestDeviceId(),
				turnstileToken,
			});
			rememberJourneyJob({
				jobKey: next.jobId,
				actionRef: submissionAttempt.current?.actionRef,
				startedAt: submissionAttempt.current!.startedAt,
			});
			confirmedEdit.current = {
				jobId: next.jobId,
				values: {
					productKey: draft.productKey,
					skuKey: draft.skuKey,
					aspectRatio: draft.aspectRatio,
					background: draft.background,
					outputFormat: inlineDraft?.outputFormat,
					prompt: prompt.trim(),
					sourceAssetId: "",
				},
			};
			updateSnapshot(next);
			if (inlineDraft) rememberInlineGuestTrial();
			setTrialAllowance((current) =>
				current ? { ...current, remaining: Math.max(0, current.remaining - 1) } : current,
			);
			void saasGrowthFunnel.guestGenerationAdmitted(next.jobId, attribution);
		} catch (error) {
			const outcome = getPromptSafetyOutcome(error);
			const response =
				error && typeof error === "object"
					? (error as { code?: unknown; data?: { code?: unknown } })
					: null;
			const spent =
				response?.code === "CONFLICT" && response.data?.code === "GUEST_TRIAL_UNAVAILABLE";
			if (!outcome && inlineDraft) {
				// Recover an existing job (including a lost response) or the current
				// eligibility reason without a separate pre-submit discovery request.
				try {
					const eligibility = await loadGuestEligibility();
					setTrialAllowance(eligibility.trialAllowance);
					if (eligibility.existingJobId && !eligibility.eligible) {
						updateSnapshot(await pollJob(eligibility.existingJobId));
						return;
					}
					if (!eligibility.eligible && !spent) {
						setErrorKey(
							eligibility.reason === "REGION_EXCLUDED"
								? "regionExcluded"
								: eligibility.reason === "REGION_UNVERIFIED"
									? "regionUnverified"
									: "eligibility",
						);
						return;
					}
				} catch {
					/* Keep the original retry identity if recovery is unavailable. */
				}
			}
			if (spent) {
				setTrialExhausted(true);
				setErrorKey("trialExhausted");
				setSubmitErrorNonce((value) => value + 1);
				return;
			}
			if (outcome) {
				submissionAttempt.current = null;
				setSubmissionLocked(false);
				setModerationError({
					outcome,
					reason: getModerationErrorReason(error),
				});
			}
			setErrorKey("submit");
			setSubmitErrorNonce((value) => value + 1);
		} finally {
			submitInFlight.current = false;
			setIsSubmitting(false);
		}
	}

	async function download() {
		if (view.state !== "ready" || !view.jobId || !view.resultAssetId) return;
		setErrorKey(undefined);
		try {
			const result = await requestAccess(view.jobId, view.resultAssetId, "attachment");
			void saasGrowthFunnel.guestWatermarkedDownloaded(view.resultAssetId);
			window.location.assign(result.url);
		} catch {
			setErrorKey("download");
		}
	}

	async function beginLink(destination: LinkDestination, nextPhotoDraftId?: string) {
		if (registered || !capabilityVersion) return;
		setErrorKey(undefined);
		try {
			if (inlineDraft && !view.jobId) {
				try {
					await claimInlineGuestDraft(fetch, inlineDraft.sourceAssetId);
				} catch (error) {
					// Another tab may already have consumed the cookie. The link
					// procedure independently checks this exact asset and its owner.
					if (!(error instanceof Error) || error.message !== "DRAFT_UNAVAILABLE") throw error;
				}
				rememberInlineGuestTrial();
			}
			await orpcClient.media.beginGuestLinkIntent({
				capabilityVersion,
				...(view.jobId
					? { jobId: view.jobId }
					: draft
						? { sourceAssetId: draft.sourceAssetId }
						: {}),
				deviceId: await getGuestDeviceId(),
				returnPath: "/try",
				idempotencyKey: createIdempotencyKey("guest-link"),
			});
			void saasGrowthFunnel.guestSignInCtaStarted(view.jobId ?? "draft");
			const query = new URLSearchParams();
			if (preset && effectReturnPath) query.set("returnTo", returnAfterDraftLink);
			else if (nextPhotoDraftId && view.jobId && view.state === "ready")
				query.set("nextPhoto", nextPhotoDraftId);
			const transferPath = query.size ? `/try?${query}` : "/try";
			window.location.assign(`/${destination}?redirectTo=${encodeURIComponent(transferPath)}`);
		} catch {
			setErrorKey("link");
		}
	}

	function viewStatus() {
		document.getElementById("guest-status-region")?.focus();
	}

	function viewResult() {
		document.getElementById("guest-result-region")?.focus();
	}

	return {
		view,
		resultPrompt: snapshot?.toolPrompt,
		resultSelection: snapshot?.versionSelection,
		nextPhotoValues:
			confirmedEdit.current && confirmedEdit.current.jobId === view.jobId
				? confirmedEdit.current.values
				: undefined,
		trialAllowance,
		draft,
		prompt,
		setPrompt: (nextPrompt: string) => {
			if (activePreset || submissionLocked || nextPrompt === prompt) return;
			setPrompt(nextPrompt);
			if (moderationError) {
				setModerationError(null);
				setErrorKey(undefined);
			}
		},
		canSubmit,
		submissionLocked,
		setModel(productKey: GuestTrialProductKey) {
			const model = GUEST_TRIAL_MODELS.find((candidate) => candidate.productKey === productKey);
			if (submissionLocked || !model) return;
			setDraft((current) => {
				if (!current || current.productKey === productKey) return current;
				const cell = getImageProductSelectionContract(model.productKey)?.cells.find(
					(cell) => cell.skuKey === model.skuKey,
				);
				return {
					...current,
					...model,
					aspectRatio: cell?.aspectRatios.includes(current.aspectRatio)
						? current.aspectRatio
						: "auto",
					background: undefined,
				};
			});
		},
		isSubmitting,
		trialExhausted,
		errorKey,
		moderationError,
		resultUrl,
		submitErrorNonce,
		actions: { submit, download, beginLink, retryAccess, viewStatus, viewResult },
	};
}

async function loadInitialGuestTrial(
	registered: boolean,
	pollJob: (jobId: string) => Promise<GuestTrialSnapshot>,
	inlineDraft?: InlineGuestDraft,
): Promise<GuestInitialLoad> {
	if (registered) {
		const linked = await orpcClient.media.completeGuestLinkIntent({});
		if (linked.mode === "RESULT") {
			void saasGrowthFunnel.guestRegisteredSessionEstablished(linked.jobId);
			void saasGrowthFunnel.guestResultGrantCompleted(linked.jobId);
		}
		return linked.mode === "DRAFT"
			? { kind: "redirect" }
			: { kind: "snapshot", snapshot: await pollJob(linked.jobId) };
	}
	if (inlineDraft)
		return { kind: "draft", capabilityVersion: inlineDraft.capabilityVersion, draft: inlineDraft };
	if (shouldRestoreInlineGuestTrial(true)) {
		// Refresh restores the saved handoff only. It never submits generation.
		try {
			await claimInlineGuestDraft();
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "DRAFT_UNAVAILABLE") throw error;
		}
		rememberInlineGuestTrial();
	}
	const eligibility = await loadGuestEligibility();
	const draft = eligibility.claimedDraft;
	if (eligibility.eligible && draft) {
		return {
			kind: "draft",
			trialAllowance: eligibility.trialAllowance,
			capabilityVersion: eligibility.capabilityVersion,
			draft,
		};
	}
	if (eligibility.existingJobId) {
		return {
			kind: "snapshot",
			trialAllowance: eligibility.trialAllowance,
			capabilityVersion: eligibility.capabilityVersion,
			snapshot: await pollJob(eligibility.existingJobId),
		};
	}
	return {
		kind: "unavailable",
		reason: eligibility.reason,
		draft,
		capabilityVersion: eligibility.capabilityVersion,
		trialAllowance: eligibility.trialAllowance,
	};
}

async function loadGuestEligibility() {
	return orpcClient.media.getGuestEligibility({ deviceId: await getGuestDeviceId() });
}

function createIdempotencyKey(prefix: string): string {
	return `${prefix}-${crypto.randomUUID()}`;
}
