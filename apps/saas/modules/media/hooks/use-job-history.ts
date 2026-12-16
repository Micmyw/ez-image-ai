"use client";

import { useSession } from "@auth/hooks/use-session";
import { orpcClient } from "@shared/lib/orpc-client";
import {
	hashKey,
	type QueryClient,
	type InfiniteData,
	useQuery,
	infiniteQueryOptions,
	useInfiniteQuery,
	useQueryClient,
} from "@tanstack/react-query";

import { activeHistoryIds, mergeActiveHistory } from "../lib/active-history";
import { useGenerationMode } from "../lib/generation-mode-context";
import {
	getJobPresentation,
	hasUnsettledJobCredits,
	isJobAccessDenied,
	jobHistoryKey,
	jobQueryKey,
	type JobHistoryFilters,
} from "../lib/job-status";
import { usePageVisible } from "./use-page-visible";

type JobDetail = Awaited<ReturnType<typeof orpcClient.media.getJob>>;
type ListResult = Awaited<ReturnType<typeof orpcClient.media.listJobs>>;
export type HistoryPage = Extract<ListResult, { nextCursor: string | null }>;
type HistoryUpdate = ListResult["items"][number];
const HISTORY_POLL_INTERVAL = 5_000;
const BATCH_SIZE = 50;

// Only borrow a fresh authorized detail from this owner. Other active rows share
// one bounded summary read. No history response can populate the preview cache.
async function readHistoryUpdates(
	client: QueryClient,
	ownerId: string,
	ids: string[],
	signal: AbortSignal,
) {
	const updates = new Map<string, HistoryUpdate | null>();
	const pending: Promise<void>[] = [];
	const missing: string[] = [];
	const cache = client.getQueryCache();
	let denied = false;
	function onReadError(error: unknown, id?: string) {
		// A network failure leaves the last known rows intact. A missing
		// selected job only removes that job from the current lists.
		if (denied || signal.aborted || !isJobAccessDenied(error)) return;
		if (id && error.code === "NOT_FOUND") {
			updates.set(id, null);
			return;
		}
		denied = true;
		// resetQueries would immediately resend one denied request per open
		// list. Clear this owner's pages and leave the normal Retry action.
		const reason = Object.assign(new Error("Image history access denied"), { code: error.code });
		for (const query of cache.findAll({ queryKey: jobHistoryKey(ownerId) })) {
			void query.cancel({ silent: true });
			query.setState({
				...query.resetState,
				data: undefined,
				status: "error",
				error: reason,
				errorUpdatedAt: Date.now(),
			});
		}
	}
	for (const id of ids) {
		const detail = cache.get<JobDetail>(hashKey(jobQueryKey(id, ownerId)));
		const borrow = (job: JobDetail) => {
			if (!signal.aborted && job.id === id)
				updates.set(id, { ...job, outputCount: job.assets.length });
		};
		if (detail?.state.fetchStatus === "fetching" && detail.promise) {
			pending.push(detail.promise.then(borrow, (error) => onReadError(error, id)));
		} else if (
			detail?.state.status === "success" &&
			detail.state.data &&
			!detail.isStaleByTime(HISTORY_POLL_INTERVAL)
		) {
			borrow(detail.state.data);
		} else {
			missing.push(id);
		}
	}
	// Start the independent summary read without waiting for a selected image.
	const read = async () => {
		for (
			let offset = 0;
			offset < missing.length && !signal.aborted && !denied;
			offset += BATCH_SIZE
		) {
			const jobIds = missing.slice(offset, offset + BATCH_SIZE);
			try {
				const { items } = await orpcClient.media.listJobs({ jobIds }, { signal });
				if (signal.aborted || denied) return;
				// A complete, owner-filtered response can omit a removed job. Do
				// not keep polling it or accept an unrelated row from the response.
				const byId = new Map(items.map((item) => [item.id, item]));
				for (const id of jobIds) updates.set(id, byId.get(id) ?? null);
			} catch (error) {
				onReadError(error);
			}
		}
	};
	await Promise.all([...pending, read()]);
	return updates;
}

export function jobHistoryQueryOptions(filters: JobHistoryFilters, ownerId?: string) {
	return infiniteQueryOptions({
		queryKey: jobHistoryKey(ownerId, filters),
		queryFn: async ({ pageParam, signal }) => {
			const page = await orpcClient.media.listJobs(
				filters.recent ? { recent: true } : { ...filters, cursor: pageParam, limit: 20 },
				{ signal },
			);
			if (page.nextCursor === undefined) throw new Error("Expected an image history page");
			return page;
		},
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	});
}

const jobId = (job: HistoryUpdate) => job.id;
const needsProgress = (job: HistoryUpdate) =>
	!getJobPresentation(job).terminal || hasUnsettledJobCredits(job);

// Each open list keeps its own filters and cursors. Only the owner-scoped
// progress query polls, so overlapping rows share both the read and the result.
async function refreshHistory(client: QueryClient, ownerId: string, signal: AbortSignal) {
	const lists = client
		.getQueryCache()
		.findAll({
			queryKey: jobHistoryKey(ownerId),
			type: "active",
			fetchStatus: "idle",
			predicate: ({ state }) => state.status === "success" && !state.isInvalidated,
		})
		.map((query) => ({
			query,
			state: query.state,
			data: query.state.data as InfiniteData<HistoryPage>,
		}));
	const ids = new Set(lists.flatMap(({ data }) => activeHistoryIds(data, jobId, needsProgress)));
	if (!ids.size) return null;
	const updates = await readHistoryUpdates(client, ownerId, [...ids], signal);
	if (signal.aborted || !updates.size) return null;
	for (const { query, state, data } of lists) {
		// A refresh, invalidation or unmount takes precedence over an old poll.
		if (query.state !== state || !query.isActive()) continue;
		const filters = query.queryKey[1] as JobHistoryFilters;
		const next = mergeActiveHistory(data, updates, jobId, (item, update) => {
			if (!needsProgress(item) || (update && update.version < item.version)) return item;
			if (!update || (filters.status === "active" && getJobPresentation(update).terminal))
				return null;
			return {
				...item,
				status: update.status,
				version: update.version,
				creditsReserved: update.creditsReserved,
				creditsCharged: update.creditsCharged,
				creditsReleased: update.creditsReleased,
				outputCount: update.outputCount,
			};
		});
		if (next !== data)
			client.setQueryData(query.queryKey, next, { updatedAt: state.dataUpdatedAt });
	}
	return null;
}

export function useJobHistory(filters: JobHistoryFilters, inView = true) {
	const { user, loaded } = useSession();
	const ownerId = loaded && user && !user.isAnonymous ? user.id : undefined;
	const client = useQueryClient();
	const active = useGenerationMode()?.mode !== "video";
	const visible = usePageVisible();
	const options = jobHistoryQueryOptions(filters, ownerId);
	const enabled =
		Boolean(ownerId) &&
		active &&
		visible &&
		inView &&
		!isJobAccessDenied(client.getQueryState(options.queryKey)?.error);
	const history = useInfiniteQuery({ ...options, enabled });
	const denied = isJobAccessDenied(history.error);
	useQuery({
		queryKey: ["media-history-progress", ownerId],
		queryFn: ({ signal }) => refreshHistory(client, ownerId!, signal),
		enabled:
			enabled &&
			history.isSuccess &&
			history.data.pages.some((page) => page.items.some(needsProgress)),
		initialData: null,
		notifyOnChangeProps: [],
		staleTime: Infinity,
		gcTime: 0,
		retry: false,
		refetchInterval: HISTORY_POLL_INTERVAL,
	});
	if (denied || !ownerId) return { ...history, data: undefined, hasNextPage: false };
	return history;
}
