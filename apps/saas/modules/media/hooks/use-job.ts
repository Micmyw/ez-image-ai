"use client";

import { useSession } from "@auth/hooks/use-session";
import { PROVIDER_POLICY_REJECTED_BILLING_PENDING } from "@repo/config/client";
import { orpcClient } from "@shared/lib/orpc-client";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useSyncExternalStore } from "react";

import { refreshGenerationBalances } from "../lib/credit-account-query";
import { useGenerationMode } from "../lib/generation-mode-context";
import {
	getJobPollingInterval,
	getJobPresentation,
	hasUnsettledJobCredits,
	isJobAccessDenied,
	jobQueryKey,
	reconcileJobSnapshot,
} from "../lib/job-status";
import { recordOutputReceived } from "../lib/preview-timing";
import { useJobEvents } from "./use-job-events";
import { usePageVisible } from "./use-page-visible";

export type JobProgress = Awaited<ReturnType<typeof orpcClient.media.getJob>> & {
	/** Present only until a fresh reservation receives its first authorized detail. */
	firstReadAt?: number;
};

function settlement(job?: JobProgress) {
	return job &&
		job.failureCode !== PROVIDER_POLICY_REJECTED_BILLING_PENDING &&
		(job.status === "SUCCEEDED" || job.status === "FAILED" || job.status === "CANCELED") &&
		!hasUnsettledJobCredits(job)
		? `${job.id}:${job.fundingSource}:${job.creditsCharged}:${job.creditsReleased}`
		: null;
}

/** The result panel alone owns polling, notifications and settlement. */
function useCachedJobValue<T>(
	jobId: string | null,
	ownerId: string | null,
	select: (job: JobProgress, following: boolean) => T,
) {
	const cache = useQueryClient().getQueryCache();
	const hash = jobId && ownerId ? hashKey(jobQueryKey(jobId, ownerId)) : null;
	const subscribe = useCallback(
		(notify: () => void) => {
			if (!hash) return () => {};
			return cache.subscribe(({ query, type }) => {
				if (query.queryHash === hash && type !== "observerResultsUpdated") notify();
			});
		},
		[cache, hash],
	);
	return useSyncExternalStore(
		subscribe,
		() => {
			if (!hash) return;
			const query = cache.get<JobProgress>(hash);
			if (
				!query?.state.data ||
				query.state.data.id !== jobId ||
				isJobAccessDenied(query.state.error)
			)
				return;
			return select(query.state.data, query.state.status === "success" && query.isActive());
		},
		() => undefined,
	);
}

export function useCachedJobStage(jobId: string) {
	const { user, loaded } = useSession();
	const active = useGenerationMode()?.mode !== "video";
	const visible = usePageVisible();
	const ownerId = active && visible && loaded && user && !user.isAnonymous ? user.id : null;
	return useCachedJobValue(
		jobId,
		ownerId,
		({ status, inputReferenceState, assets }) =>
			getJobPresentation({ status, inputReferenceState, hasReadyOutput: assets.length > 0 }).stage,
	);
}

/** Share the displayed state only. The upload token and its query remain independent. */
export function useTrackedJobReference(
	jobId: string | null,
	ownerId: string | null,
	assetId?: string,
	expiresAt?: string,
) {
	return useCachedJobValue(assetId ? jobId : null, ownerId, (job, following) => {
		if (!following || !assetId || job.input?.sourceAssetId !== assetId) return;
		// The reservation already schedules a full read, but cannot grant access.
		if (job.firstReadAt || getJobPresentation(job).stage === "checkingReference") return "checking";
		// Fail closed immediately for the exact rejected input. An unavailable
		// asset, a technical failure or an output decision alone is insufficient.
		if (
			job.status === "FAILED" &&
			job.inputReferenceState === "UNAVAILABLE" &&
			job.moderationStage === "input" &&
			job.failureReason === "CONTENT_NOT_ALLOWED" &&
			job.moderationReason
		)
			return "blocked";
		// getJob returns only individually authorized inputs. Require the same
		// lifetime as the fresh receipt so its expiry timer covers this label.
		if (
			job.inputReferenceState === "READY" &&
			expiresAt &&
			job.inputAssets.some(
				(asset) =>
					asset.kind === "INPUT" &&
					asset.id === assetId &&
					asset.visibleUntil === Date.parse(expiresAt),
			)
		)
			return "ready";
	});
}

export function useJob(jobId: string | null, { preview = true } = {}) {
	const queryClient = useQueryClient();
	const { user, loaded } = useSession();
	const ownerId = loaded && user && !user.isAnonymous ? user.id : null;
	const renew = useRef(false);
	const key = jobQueryKey(jobId, ownerId ?? undefined);
	const queryKey = preview ? key : [...key, "detail"];
	const active = useGenerationMode()?.mode !== "video";
	const visible = usePageVisible();
	const query = useQuery<JobProgress>({
		queryKey,
		queryFn: async ({ signal }) => {
			const previous = queryClient.getQueryState<JobProgress>(queryKey);
			const prior =
				ownerId &&
				previous?.status === "success" &&
				previous.data?.id === jobId &&
				!previous.data.firstReadAt
					? previous.data
					: undefined;
			const known =
				!renew.current && preview
					? prior?.assets.flatMap((asset) => {
							const expiresAt = Date.parse(asset.preview?.expiresAt ?? "");
							return expiresAt > Date.now() + 30_000 && Date.parse(asset.visibleUntil) > Date.now()
								? [{ version: asset.contentVersion, expiresAt }]
								: [];
						})
					: undefined;
			const result = await orpcClient.media.getJob(
				{
					jobId: jobId!,
					...(prior?.input && { knownInput: true as const }),
					...(!preview ? { previews: false as const } : known?.length ? { previews: known } : {}),
				},
				{ signal },
			);
			signal.throwIfAborted();
			const cached = queryClient.getQueryData<JobProgress>(queryKey);
			if (prior && prior.id === result.id && prior.productKey === result.productKey) {
				if (prior.input && !("input" in result)) {
					result.input = prior.input;
					result.skuKey = prior.skuKey;
					result.aspectRatio = prior.aspectRatio;
				}
				// Reattach just the credential to a newly authorized asset. Never
				// merge result lists, visibility, progress or billing across reads.
				if (known?.length)
					for (const asset of result.assets) {
						if (asset.preview) continue;
						const grant = prior.assets.find(
							(old) => old.id === asset.id && old.contentVersion === asset.contentVersion,
						)?.preview;
						if (
							grant &&
							Date.parse(grant.expiresAt) > Date.now() &&
							Date.parse(grant.expiresAt) <= Date.parse(asset.visibleUntil)
						)
							asset.preview = grant;
					}
			}
			const current = reconcileJobSnapshot(cached?.firstReadAt ? undefined : cached, result);
			// Invalidate once per actual owner-scoped transition, never just for
			// remounting a detail, changing tabs or sharing the same request.
			const settled = settlement(current);
			if (ownerId && current.id === jobId && settled && settled !== settlement(cached)) {
				void refreshGenerationBalances(queryClient, ownerId, current.fundingSource).catch(() => {
					// A balance refresh error cannot undo the committed job.
				});
			}
			for (const asset of current.assets)
				recordOutputReceived(current.id, asset.id, current.requestId);
			return current;
		},
		enabled: Boolean(ownerId && jobId) && active && visible,
		retry: false,
		refetchInterval: (query) => {
			if (!active || !visible || isJobAccessDenied(query.state.error)) return false;
			if (
				query.state.data?.firstReadAt &&
				query.state.status === "success" &&
				query.state.fetchStatus === "idle"
			)
				return Math.max(1, Math.min(2_000, query.state.data.firstReadAt - Date.now()));
			const status = query.state.data?.status ?? "RESERVED";
			return getJobPollingInterval({
				status,
				failureCode: query.state.data?.failureCode,
				credits: query.state.data,
				hasReadyOutput: preview && Boolean(query.state.data?.assets.length),
				isDocumentVisible: visible,
			});
		},
		staleTime: 0,
		// Only an unexpired reservation or a second view of a pending job
		// can skip the mount read. Always reauthorize visible outputs.
		refetchOnMount: (query) =>
			(query.state.data?.firstReadAt
				? query.state.data.firstReadAt <= Date.now()
				: query.getObserversCount() < 2) ||
			query.state.status !== "success" ||
			!query.state.data ||
			getJobPresentation(query.state.data).terminal ||
			query.state.data.assets.length > 0 ||
			query.isStaleByTime(2_000),
		refetchIntervalInBackground: false,
		refetchOnWindowFocus: true,
	});
	const accessDenied = isJobAccessDenied(query.error);
	useJobEvents({
		jobId,
		ownerId: ownerId ?? undefined,
		queryKey,
		hasInitialSnapshot: true,
		enabled:
			Boolean(ownerId && jobId && query.data?.id === jobId && query.data.eventsEnabled) &&
			active &&
			visible &&
			!accessDenied &&
			!settlement(query.data),
	});
	// User retries, including a failed image load, always need a fresh URL.
	const { refetch } = query;
	const refresh = useCallback(async () => {
		renew.current = true;
		try {
			return await refetch();
		} finally {
			renew.current = false;
		}
	}, [refetch]);
	return { ...query, refetch: refresh, data: accessDenied ? undefined : query.data };
}
