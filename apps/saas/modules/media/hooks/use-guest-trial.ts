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
import { getModerationErrorReason, getPromptSafetyOutcome } from "../lib/editor-error";
import type { GenerationFormValues } from "../lib/form-schema";
import { observeGenerationNsfwRejection } from "../lib/generation-nsfw-observation";
import { getGuestDeviceId } from "../lib/guest-device";
import {
	isGuestTrialTerminal,
	resolveGuestTrialView,
	type GuestTrialSnapshot,
} from "../lib/guest-trial-state";
import { connectMediaJobEvents, jobEventsUrl } from "../lib/job-events";
import { isJobAccessDenied } from "../lib/job-status";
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
function guestEligibilityError(reason: unknown): GuestErrorKey {
	if (reason === "REGION_EXCLUDED") return "regionExcluded";
	if (reason === "REGION_UNVERIFIED") return "regionUnverified";
	return "eligibility";
}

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
	// The upload handoff already returned this browser's reviewed draft.
	const initialDraft = registered ? undefined : inlineDraft;
	const [capabilityVersion, setCapabilityVersion] = useState(initialDraft?.capabilityVersion);
	const [draft, setDraft] = useState<GuestDraft | undefined>(initialDraft);
	const [editablePrompt, setPrompt] = useState(initialDraft?.prompt ?? "");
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
	const retryingPreview = useRef(false);
	const [submitErrorNonce, setSubmitErrorNonce] = useState(0);
	const [clockNow, setClockNow] = useState(() => new Date());
	const [trialAllowance, setTrialAllowance] = useState<TrialAllowance | null>(null);
	const initialLoad = useRef<{
		registered: boolean;
		request: Promise<GuestInitialLoad>;
	} | null>(null);
	const updateSnapshot = useCallback((next: GuestTrialSnapshot) => {
		setClockNow(new Date());
		setSnapshot(next);
	}, []);

	useEffect(() => {
		if (initialDraft) return;
		if (initialLoad.current?.registered !== registered) {
			initialLoad.current = {
				registered,
				request: loadInitialGuestTrial(registered),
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
				setErrorKey(guestEligibilityError(result.reason));
			})
			.catch(() => {
				if (active) setErrorKey("eligibility");
			});
		return () => {
			active = false;
		};
	}, [registered, updateSnapshot, initialDraft]);

	const view = useMemo(() => resolveGuestTrialView(snapshot, clockNow), [clockNow, snapshot]);
	// The lifetime receipt is issued with admission. Finishing a job never
	// grants a second trial, so a terminal result needs no eligibility poll.
	const resultUrl = view.state === "ready" ? (snapshot?.previewUrl ?? null) : null;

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

	const pollingJobId = isGuestTrialTerminal(view.state) ? undefined : view.jobId;
	const subscribe = !registered && snapshot?.eventsEnabled;
	useEffect(() => {
		if (!pollingJobId) return;
		const controller = new AbortController();
		let pending = false;
		let notified = false;
		let close: (() => void) | undefined;
		let timer: number | undefined;
		let nextAt = Date.now() + 2_500;
		// Preserve the deadline across tab switches. Resume an overdue read immediately,
		// without a second request when the previous one is still in flight.
		const schedule = () => {
			window.clearTimeout(timer);
			if (controller.signal.aborted || document.visibilityState !== "visible") {
				close?.();
				close = undefined;
				return;
			}
			if (subscribe && !close && typeof WebSocket !== "undefined")
				close = connectMediaJobEvents({
					jobId: pollingJobId,
					url: jobEventsUrl(pollingJobId, "guest"),
					hasInitialSnapshot: true,
					refresh: poll,
				});
			if (pending) return;
			if (notified) void poll();
			else timer = window.setTimeout(poll, Math.max(0, nextAt - Date.now()));
		};
		const poll = async () => {
			if (controller.signal.aborted || document.visibilityState !== "visible") return;
			// A commit can race a status read. Recheck once after a stale response,
			// without overlapping the request or restarting a completed trial.
			if (pending) {
				notified = true;
				return;
			}
			window.clearTimeout(timer);
			notified = false;
			pending = true;
			nextAt = Date.now() + 2_500;
			try {
				const next = await orpcClient.media.getGuestJob(
					{ jobId: pollingJobId, knownInput: true },
					{ signal: controller.signal },
				);
				if (controller.signal.aborted || next.jobId !== pollingJobId) return;
				setClockNow(new Date());
				// Keep only immutable public choices. Grants, previews, flags and
				// expiry always come from the new authorized response.
				setSnapshot((current) =>
					current?.jobId === pollingJobId
						? {
								...next,
								versionSelection: current.versionSelection,
								toolPrompt: current.toolPrompt,
							}
						: current,
				);
				if (isGuestTrialTerminal(resolveGuestTrialView(next, new Date()).state)) controller.abort();
				setErrorKey((current) => (current === "eligibility" ? undefined : current));
			} catch (error) {
				if (controller.signal.aborted) return;
				if (isJobAccessDenied(error)) {
					controller.abort();
					setSnapshot((current) => (current?.jobId === pollingJobId ? null : current));
				}
				setErrorKey("eligibility");
			} finally {
				pending = false;
				// A slow response already covered the missed tick. Never queue catch-up requests.
				if (nextAt <= Date.now()) nextAt = Date.now() + 2_500;
				schedule();
			}
		};
		document.addEventListener("visibilitychange", schedule);
		schedule();
		return () => {
			document.removeEventListener("visibilitychange", schedule);
			window.clearTimeout(timer);
			close?.();
			controller.abort();
		};
	}, [registered, pollingJobId, subscribe]);

	useEffect(() => {
		if (view.state === "ready" && view.jobId) void saasGrowthFunnel.guestResultReady(view.jobId);
	}, [view.jobId, view.state]);

	function previewFailed() {
		setSnapshot((current) =>
			current && current === snapshot ? { ...current, previewUrl: null } : current,
		);
	}

	async function retryAccess() {
		if (retryingPreview.current || view.state !== "ready" || !view.jobId || !view.resultAssetId)
			return;
		retryingPreview.current = true;
		try {
			const { url } = await orpcClient.media.getGuestAssetAccessUrl({
				jobId: view.jobId,
				assetId: view.resultAssetId,
				disposition: "inline",
			});
			setSnapshot((current) =>
				current && current === snapshot ? { ...current, previewUrl: url } : current,
			);
		} catch {
			// Keep the manual retry visible without creating a loop of signing requests.
		} finally {
			retryingPreview.current = false;
		}
	}

	const canSubmit = Boolean(
		!registered &&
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
		const { actionRef } = submissionAttempt.current;
		if (!originalClick)
			void trackGenerationJourney({
				stage: "generate_clicked",
				actionRef,
				publicModel: draft.productKey,
			});
		setSubmissionLocked(true);
		submitInFlight.current = true;
		setIsSubmitting(true);
		setErrorKey(undefined);
		setModerationError(null);
		const attribution = captureBrowserGrowthAnalyticsAttribution();
		try {
			const request = {
				journey: { actionRef },
				capabilityVersion,
				productKey: draft.productKey,
				skuKey: draft.skuKey,
				sourceAssetId: draft.sourceAssetId,
				prompt: prompt.trim(),
				aspectRatio,
				...(draft.background === undefined ? {} : { background: draft.background }),
				idempotencyKey: submissionAttempt.current!.idempotencyKey,
				deviceId: await getGuestDeviceId(),
				turnstileToken,
			};
			// An observed request boundary, not server admission. Keep it after device
			// preparation and out of the business request's awaited critical path.
			if (actionRef)
				void trackGenerationJourney({
					stage: "guest_generation_rpc_started",
					actionRef,
					publicModel: draft.productKey,
				});
			const next = await orpcClient.media.submitGuestGeneration(request);
			rememberJourneyJob({
				jobKey: next.jobId,
				actionRef,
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
			setTrialAllowance((current) =>
				current ? { ...current, remaining: Math.max(0, current.remaining - 1) } : current,
			);
			void saasGrowthFunnel.guestGenerationAdmitted(next.jobId, attribution);
		} catch (error) {
			observeGenerationNsfwRejection(actionRef, draft.productKey, error);
			const outcome = getPromptSafetyOutcome(error);
			const response =
				error && typeof error === "object"
					? (error as { code?: unknown; message?: unknown; data?: { code?: unknown } })
					: null;
			const reason = response?.data?.code;
			if (response?.code === "FORBIDDEN") {
				if (typeof response.message === "string" && response.message.startsWith("TURNSTILE_")) {
					setErrorKey("turnstile");
					setSubmitErrorNonce((value) => value + 1);
				} else setErrorKey(guestEligibilityError(reason));
				return;
			}
			if (response?.code === "CONFLICT" && reason === "IDEMPOTENCY_CONFLICT") {
				// The key belongs to a different request. Never show its result for this edit.
				setErrorKey("eligibility");
				return;
			}
			const spent = response?.code === "CONFLICT" && reason === "GUEST_TRIAL_UNAVAILABLE";
			if (!outcome && inlineDraft && response?.code !== "TOO_MANY_REQUESTS") {
				// Recover an existing job (including a lost response) or the current
				// eligibility reason without a separate pre-submit discovery request.
				try {
					const eligibility = await orpcClient.media.getGuestEligibility({});
					setTrialAllowance(eligibility.trialAllowance);
					if (eligibility.job && !eligibility.eligible) {
						updateSnapshot(eligibility.job);
						return;
					}
					if (!eligibility.eligible && !spent) {
						setErrorKey(guestEligibilityError(eligibility.reason));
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
			const result = await orpcClient.media.getGuestAssetAccessUrl({
				jobId: view.jobId,
				assetId: view.resultAssetId,
				disposition: "attachment",
			});
			void saasGrowthFunnel.guestWatermarkedDownloaded(view.jobId);
			window.location.assign(result.url);
		} catch {
			setErrorKey("download");
		}
	}

	async function beginLink(destination: LinkDestination, nextPhotoDraftId?: string) {
		if (registered || !capabilityVersion) return;
		setErrorKey(undefined);
		try {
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
		errorKey: view.state === "ready" && !resultUrl ? ("access" as const) : errorKey,
		moderationError,
		resultUrl,
		submitErrorNonce,
		actions: { submit, download, beginLink, retryAccess, previewFailed, viewStatus, viewResult },
	};
}

async function loadInitialGuestTrial(registered: boolean): Promise<GuestInitialLoad> {
	if (registered) {
		const linked = await orpcClient.media.completeGuestLinkIntent({});
		if (linked.mode === "RESULT") {
			void saasGrowthFunnel.guestRegisteredSessionEstablished(linked.job.jobId);
			void saasGrowthFunnel.guestResultGrantCompleted(linked.job.jobId);
		}
		return linked.mode === "DRAFT"
			? { kind: "redirect" }
			: { kind: "snapshot", snapshot: linked.job };
	}
	const eligibility = await orpcClient.media.getGuestEligibility({});
	const draft = eligibility.claimedDraft;
	if (eligibility.eligible && draft) {
		return {
			kind: "draft",
			trialAllowance: eligibility.trialAllowance,
			capabilityVersion: eligibility.capabilityVersion,
			draft,
		};
	}
	if (eligibility.job) {
		return {
			kind: "snapshot",
			trialAllowance: eligibility.trialAllowance,
			capabilityVersion: eligibility.capabilityVersion,
			snapshot: eligibility.job,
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

function createIdempotencyKey(prefix: string): string {
	return `${prefix}-${crypto.randomUUID()}`;
}
