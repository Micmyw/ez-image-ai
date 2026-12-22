"use client";

import type { GenerationJourneyRefs } from "@repo/config/generation-journey";
import {
	captureBrowserGrowthAnalyticsAttribution,
	type GrowthAnalyticsAttributionSnapshot,
} from "@repo/utils";
import { saasGrowthFunnel } from "@shared/lib/growth-analytics";
import { orpcClient } from "@shared/lib/orpc-client";
import {
	hashKey,
	type InfiniteData,
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import {
	creditAccountQueryKey,
	creditAccountQueryOptions,
	refreshGenerationBalances,
} from "../lib/credit-account-query";
import { createEditorActionController, type EditorQuoteRequest } from "../lib/editor-action";
import { getModerationErrorReason, rejectedMediaCode } from "../lib/editor-error";
import { isEditorProductKey, type EditorProductKey } from "../lib/editor-recovery";
import type { GenerationInput } from "../lib/form-schema";
import { jobHistoryKey, jobQueryKey } from "../lib/job-status";
import { recordGenerationAccepted } from "../lib/preview-timing";
import type { JobProgress } from "./use-job";
import type { HistoryPage } from "./use-job-history";

type SubmissionResponse = Awaited<ReturnType<typeof orpcClient.media.submitGeneration>>;
type AcceptedSubmission = Extract<SubmissionResponse, { job: unknown }>;
type AcceptedJob = AcceptedSubmission["job"];
type GenerationResult =
	| Pick<AcceptedSubmission, "job" | "replayed" | "creditUpdate" | "progress">
	| Extract<SubmissionResponse, { confirmation: unknown }>;
type GenerationSubmission = {
	journey?: GenerationJourneyRefs;
	productKey: EditorProductKey;
	input: GenerationInput;
	expectedCredits: string;
	fundingSource?: "CREDITS" | "IMAGE_PASS";
	generationAccess?: "paid";
	temporaryReferenceToken?: string;
	referenceTemporaryToken?: string;
};
const REFUSAL_TTL = 15_000;

// Only explicit admission errors prove no job was created. Unknown outcomes and
// funding errors still need current balances and the owner's history.
function refusedBeforeCreation(code: string | undefined) {
	switch (code) {
		case "RATE_LIMITED":
		case "MODEL_DISABLED":
		case "QUOTE_EXPIRED":
		case "PRICE_CHANGED":
		case "CONTENT_NOT_ALLOWED":
		case "TEXT_LANGUAGE_UNSUPPORTED":
		case "CONTENT_REVIEW_REQUIRED":
			return true;
		default:
			return false;
	}
}

export function useGeneration({
	parentJobId,
	ownerId = null,
}: { parentJobId?: string | null; ownerId?: string | null } = {}) {
	const queryClient = useQueryClient();
	const action = useRef<ReturnType<typeof createEditorActionController> | null>(null);
	action.current ??= createEditorActionController();
	const pendingSubmission = useRef<Promise<GenerationResult | null> | null>(null);
	const submissionAttribution = useRef<{
		key: string;
		snapshot: GrowthAnalyticsAttributionSnapshot;
	} | null>(null);
	const currentOwner = useRef(ownerId);
	const preparation = useRef<{
		key: string;
		inputKey: string;
		refusal?: Error;
		promise: Promise<void>;
		expiresAt?: number;
	} | null>(null);
	const submittedKey = useRef<string | null>(null);
	const pairInputKey = useRef<string | null>(null);
	const pendingPromptChecks = useRef(new Map<string, Promise<Error | void>>());
	if (currentOwner.current !== ownerId) {
		// Invalidate immediately during the owner render, before an old request resumes.
		currentOwner.current = ownerId;
		action.current.invalidate();
		pendingSubmission.current = null;
		submissionAttribution.current = null;
		preparation.current = null;
		pendingPromptChecks.current.clear();
		submittedKey.current = null;
		pairInputKey.current = null;
	}
	useEffect(() => {
		currentOwner.current = ownerId;
		return () => {
			action.current!.invalidate();
			currentOwner.current = null;
		};
	}, []); // oxlint-disable-line eslint-plugin-react-hooks/exhaustive-deps
	const creditAccount = useQuery(creditAccountQueryOptions(ownerId));
	function preparationInputKey(submission: GenerationSubmission) {
		const { journey: _, ...input } = submission;
		// Compare both asset roles and their receipts regardless of property insertion order.
		return hashKey([ownerId, parentJobId ?? null, input]);
	}
	function bindReferencePair(submission: GenerationSubmission) {
		const paired =
			submission.input.kind === "image-to-image" && Boolean(submission.input.referenceAssetId);
		if (!paired && submission.referenceTemporaryToken !== undefined) return false;
		const next = paired ? preparationInputKey(submission) : null;
		if (next === pairInputKey.current) return true;
		// An in-flight or uncertain admission may only coalesce/retry the same pair.
		// The editor explicitly starts a new action for a deliberate replacement.
		if (
			pendingSubmission.current ||
			submittedKey.current === action.current!.idempotencyKeyFor("submission")
		)
			return false;
		if (preparation.current) beginNewAction();
		pairInputKey.current = next;
		return true;
	}
	function expireUnusedPreparation() {
		if (
			preparation.current?.expiresAt !== undefined &&
			preparation.current.expiresAt <= Date.now() &&
			submittedKey.current !== preparation.current.key &&
			!pendingSubmission.current
		)
			beginNewAction();
	}
	function prepareGeneration(submission: GenerationSubmission): Promise<void> {
		if (!ownerId || currentOwner.current !== ownerId || pendingSubmission.current)
			return Promise.resolve();
		expireUnusedPreparation();
		if (!bindReferencePair(submission)) return Promise.resolve();
		const key = action.current!.idempotencyKeyFor("submission");
		if (submittedKey.current === key) return Promise.resolve();
		const inputKey = preparationInputKey(submission);
		if (preparation.current?.key === key && preparation.current.inputKey === inputKey)
			return preparation.current.promise;
		const request = action.current!.beginQuoteRequest();
		const { journey: _, expectedCredits, ...input } = submission;
		const prompt = input.input.prompt;
		const prepared: NonNullable<typeof preparation.current> = {
			key,
			inputKey,
			promise: Promise.resolve(),
		};
		const previous = pendingPromptChecks.current.get(prompt);
		preparation.current = prepared;
		const prepare = async () => {
			const rejection = previous && (await previous);
			if (
				currentOwner.current !== ownerId ||
				!action.current!.acceptQuote(request) ||
				preparation.current !== prepared
			)
				return;
			if (rejection) throw rejection;
			const value = await orpcClient.media.createQuote({
				...input,
				...(parentJobId ? { parentJobId } : {}),
				preparation: { idempotencyKey: key, expectedCredits },
			});
			prepared.expiresAt = Date.parse(value.expiresAt);
		};
		prepared.promise = prepare();
		// Only an explicit prompt refusal applies to a different reference or
		// price. Every changed draft still needs its own approved quote.
		const outcome = prepared.promise.catch((error: unknown) => {
			if (!(error instanceof Error) || !getModerationErrorReason(error)) return;
			prepared.refusal = error;
			prepared.expiresAt = Date.now() + REFUSAL_TTL;
			return error;
		});
		pendingPromptChecks.current.set(prompt, outcome);
		void outcome.then(() => {
			if (pendingPromptChecks.current.get(prompt) === outcome)
				pendingPromptChecks.current.delete(prompt);
		});
		return prepared.promise;
	}
	function preparedRefusal(submission: GenerationSubmission) {
		const prepared = preparation.current;
		if (
			prepared?.refusal &&
			currentOwner.current === ownerId &&
			prepared.key !== submittedKey.current &&
			prepared.key === action.current!.idempotencyKeyFor("submission") &&
			(prepared.expiresAt ?? 0) > Date.now() &&
			prepared.inputKey === preparationInputKey(submission)
		)
			return prepared.refusal;
	}
	const generationMutation = useMutation({
		mutationFn: async ({
			submission,
			submissionOwner,
			confirmDuplicate,
			request,
		}: {
			submission: GenerationSubmission;
			submissionOwner: string | null;
			confirmDuplicate: boolean;
			request: EditorQuoteRequest & { submittedAt?: number };
		}) => {
			if (
				!submissionOwner ||
				currentOwner.current !== submissionOwner ||
				!action.current!.acceptQuote(request)
			)
				return null;
			const idempotencyKey = action.current!.idempotencyKeyFor("submission");
			if (submissionAttribution.current?.key !== idempotencyKey) {
				submissionAttribution.current = {
					key: idempotencyKey,
					snapshot: captureBrowserGrowthAnalyticsAttribution(),
				};
			}
			const attribution = submissionAttribution.current.snapshot;
			// An uncertain submission must recover its original server identity.
			const firstAttempt = submittedKey.current !== idempotencyKey;
			if (firstAttempt) {
				const blocked = preparedRefusal(submission);
				if (blocked) throw blocked;
				const checking = pendingPromptChecks.current.get(submission.input.prompt);
				const rejection = checking && (await checking);
				if (currentOwner.current !== submissionOwner || !action.current!.acceptQuote(request))
					return null;
				if (rejection) throw rejection;
			}
			submittedKey.current = idempotencyKey;
			// The server owns the frozen quote and price check. Preserve the same key
			// after a lost response; settings changes explicitly start a new action.
			const submissionStartedAt = performance.now();
			request.submittedAt = submissionStartedAt;
			const result = await orpcClient.media
				.submitGeneration({
					...submission,
					idempotencyKey,
					...(confirmDuplicate && { confirmDuplicate: true as const }),
					...(parentJobId ? { parentJobId } : {}),
				})
				.catch((error: unknown) => {
					const rejection = rejectedMediaCode(error);
					if (firstAttempt && refusedBeforeCreation(rejection)) {
						request.submittedAt = undefined;
						if (
							error instanceof Error &&
							action.current!.acceptQuote(request) &&
							getModerationErrorReason(error)
						) {
							submittedKey.current = null;
							preparation.current = {
								key: idempotencyKey,
								inputKey: preparationInputKey(submission),
								refusal: error,
								expiresAt: Date.now() + REFUSAL_TTL,
								promise: Promise.resolve(),
							};
						}
					}
					// An expired, unused quote cannot create a job. Only the next manual
					// retry gets a fresh key; uncertain requests keep their original key.
					if (action.current!.acceptQuote(request) && rejection === "QUOTE_EXPIRED") {
						action.current!.invalidate();
						preparation.current = null;
					}
					throw error;
				});
			if ("confirmation" in result) {
				// No reservation was made. A confirmation uses this same submission key.
				request.submittedAt = undefined;
				return action.current!.acceptQuote(request) ? result : null;
			}
			const productKey = requireEditorProductKey(result.quote.productKey);
			if (currentOwner.current === submissionOwner && action.current!.acceptQuote(request)) {
				preparation.current = null;
			}
			void saasGrowthFunnel.quoteCreated(
				result.quote.id,
				productKey,
				Number(result.quote.credits),
				attribution,
			);
			void saasGrowthFunnel.generationConfirmed(
				result.quote.id,
				productKey,
				result.job.id,
				attribution,
			);
			if (!action.current!.acceptQuote(request)) return null;
			recordGenerationAccepted(result.job.id, submissionStartedAt);
			const { job, replayed, creditUpdate, progress } = result;
			return { job, replayed, creditUpdate, progress };
		},
		onSettled: (result, _error, { submissionOwner, request, submission }) => {
			if (!submissionOwner || request.submittedAt === undefined) return;
			const accepted = result && "job" in result ? result : null;
			void refreshGenerationQueries(
				queryClient,
				submissionOwner,
				currentOwner.current === submissionOwner,
				accepted?.job.fundingSource,
				accepted && !accepted.replayed
					? { ...accepted, submission, submittedAt: request.submittedAt }
					: undefined,
			).catch(() => {
				// Query observers retain refresh errors. An accepted job stays accepted.
			});
		},
	});
	const createGeneration = {
		...generationMutation,
		mutateAsync: async (submission: GenerationSubmission, confirmDuplicate = false) => {
			// Coalesce the mutation itself, including its balance and history refreshes.
			if (!ownerId || currentOwner.current !== ownerId) return null;
			expireUnusedPreparation();
			if (!bindReferencePair(submission)) return null;
			if (pendingSubmission.current) return pendingSubmission.current;
			const pending = generationMutation.mutateAsync({
				submission,
				submissionOwner: ownerId,
				confirmDuplicate,
				request: action.current!.beginQuoteRequest(),
			});
			pendingSubmission.current = pending;
			try {
				return await pending;
			} finally {
				if (pendingSubmission.current === pending) pendingSubmission.current = null;
			}
		},
	};
	useEffect(() => {
		createGeneration.reset();
	}, [ownerId]); // oxlint-disable-line eslint-plugin-react-hooks/exhaustive-deps
	const resetGeneration = generationMutation.reset;
	const beginNewAction = useCallback(() => {
		action.current!.invalidate();
		preparation.current = null;
		submittedKey.current = null;
		if (!pendingSubmission.current) {
			pairInputKey.current = null;
			resetGeneration();
		}
	}, [resetGeneration]);
	return {
		prepareGeneration,
		creditAccount,
		createGeneration,
		beginNewAction,
	};
}

type NewReservation = Pick<AcceptedSubmission, "job" | "creditUpdate" | "progress"> & {
	submission: GenerationSubmission;
	submittedAt: number;
};

// The reservation can show progress, never a photo or an approval. A hint or
// the next independent poll replaces it with the first authorized detail.
function showReservation(
	client: QueryClient,
	ownerId: string,
	{ job, progress, submission, submittedAt }: NewReservation,
) {
	if (progress?.ownerId !== ownerId || job.status !== "RESERVED" || job.version !== 0) return;
	// With no hints, spend the first read one second from sending, not a few
	// milliseconds after admission. Slow submissions already need a fresh read.
	const delay =
		(progress.eventsEnabled && typeof WebSocket !== "undefined") ||
		(progress.queueWait?.seconds ?? 0) > 2
			? 2_000
			: 1_000 - (performance.now() - submittedAt);
	if (delay <= 0) return;
	const key = jobQueryKey(job.id, ownerId);
	if (client.getQueryState(key)) return;
	const { input, productKey } = submission;
	client.setQueryData<JobProgress>(key, {
		...job,
		status: job.status,
		firstReadAt: Date.now() + delay,
		eventsEnabled: progress.eventsEnabled,
		observedAt: progress.observedAt,
		queueWait: progress.queueWait,
		requestId: undefined,
		updatedAt: job.createdAt,
		productKey,
		skuKey: input.skuKey,
		aspectRatio: input.aspectRatio,
		input: {
			...input,
			sourceAssetId: input.kind === "image-to-image" ? input.sourceAssetId : null,
			background: input.background ?? null,
			outputFormat: input.outputFormat ?? null,
		},
		inputReferenceState: progress.inputReferenceState,
		inputAssets: [],
		assets: [],
		creditsCharged: "0",
		creditsReleased: "0",
		progress: null,
		canCancel: true,
		canRetry: false,
		failureCode: null,
		failureReason: null,
		failureCategory: null,
		moderationStage: "output",
		moderationBilling: null,
		moderationReason: null,
	});
}

// Only the three-row queue can be updated from a new reservation. A replay,
// overlapping read or newer entry needs the authoritative list. No preview
// or private draft data is stored here.
function prependReservation(
	client: QueryClient,
	ownerId: string,
	job: AcceptedJob,
	submission: GenerationSubmission,
) {
	if (job.status !== "RESERVED" || job.version !== 0) return;
	const key = jobHistoryKey(ownerId, { recent: true });
	const list = client
		.getQueryCache()
		.find<InfiniteData<HistoryPage>>({ queryKey: key, exact: true });
	const state = list?.state;
	if (!state || state.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated)
		return;
	const page = state.data?.pages[0];
	if (!page || (page.items[0] && page.items[0].createdAt >= job.createdAt)) return;
	const row: HistoryPage["items"][number] = {
		...job,
		status: job.status,
		productKey: submission.productKey,
		skuKey: submission.input.skuKey,
		aspectRatio: submission.input.aspectRatio,
		creditsCharged: "0",
		creditsReleased: "0",
		outputCount: 0,
	};
	client.setQueryData(
		key,
		{ ...state.data, pages: [{ ...page, items: [row, ...page.items.slice(0, 2)] }] },
		{ updatedAt: state.dataUpdatedAt },
	);
	return list;
}

// A committed reservation can update an already current balance. Never extend
// the freshness of unrelated pass, storage or access data in that snapshot.
function applyReservedCredits(
	client: QueryClient,
	ownerId: string,
	update: AcceptedSubmission["creditUpdate"],
) {
	if (update?.ownerId !== ownerId) return false;
	const key = creditAccountQueryKey(ownerId);
	const query = client
		.getQueryCache()
		.find<Awaited<ReturnType<typeof orpcClient.media.getCreditAccount>>>({
			queryKey: key,
			exact: true,
		});
	if (!query?.isActive() || query.isStale()) return false;
	const { data, dataUpdatedAt, fetchStatus, status } = query.state;
	if (
		!data ||
		status !== "success" ||
		fetchStatus !== "idle" ||
		data.version + 1 !== update.version
	)
		return false;
	const { spendableCredits, reservedCredits, version } = update;
	client.setQueryData(
		key,
		{ ...data, spendableCredits, reservedCredits, version },
		{ updatedAt: dataUpdatedAt },
	);
	return true;
}

export async function refreshGenerationQueries(
	queryClient: QueryClient,
	ownerId: string | null,
	refreshHistory = true,
	fundingSource?: "CREDITS" | "IMAGE_PASS",
	created?: NewReservation,
): Promise<void> {
	if (!ownerId) return;
	if (refreshHistory && created) showReservation(queryClient, ownerId, created);
	const updated =
		refreshHistory &&
		created &&
		prependReservation(queryClient, ownerId, created.job, created.submission);
	const balanceUpdated =
		refreshHistory &&
		fundingSource === "CREDITS" &&
		applyReservedCredits(queryClient, ownerId, created?.creditUpdate);
	await Promise.all([
		// Match all filter objects for this owner, including paginated history.
		refreshHistory &&
			queryClient.invalidateQueries({
				queryKey: jobHistoryKey(ownerId),
				...(updated && { predicate: (query) => query !== updated }),
			}),
		!balanceUpdated &&
			refreshGenerationBalances(queryClient, ownerId, fundingSource, refreshHistory),
	]);
}

export function requireEditorProductKey(productKey: string): EditorProductKey {
	if (isEditorProductKey(productKey)) return productKey;
	throw new Error("PRODUCT_UNAVAILABLE");
}
