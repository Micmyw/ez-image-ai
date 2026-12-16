"use client";

import { useSession } from "@auth/hooks/use-session";
import { orpc } from "@shared/lib/orpc-query-utils";
import { matchQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { videoApi, videoAvailabilityQueryKey } from "./api";

/** The sidebar must not fetch all model prices on every public-page visit. */
export function useVideoAvailability() {
	const { user } = useSession();
	const queryClient = useQueryClient();
	const owner = user?.id;
	const enabled = Boolean(user && !user.isAnonymous);
	useEffect(() => {
		if (!enabled) return;
		const cache = queryClient.getQueryCache();
		const purchases = {
			queryKey: orpc.payments.listPurchases.queryKey({ input: {} }),
			exact: true,
		};
		return cache.subscribe((event) => {
			if (
				event.type !== "updated" ||
				(event.action.type !== "success" && event.action.type !== "invalidate") ||
				!matchQuery(purchases, event.query) ||
				// Loading the initial badge or checking a public offer is not a payment change.
				(event.action.type === "success" && event.query.state.dataUpdateCount === 1)
			)
				return;
			void queryClient.invalidateQueries(
				{ queryKey: videoAvailabilityQueryKey(owner), exact: true },
				{ cancelRefetch: false },
			);
		});
	}, [enabled, owner, queryClient]);
	return useQuery({
		queryKey: videoAvailabilityQueryKey(owner),
		queryFn: () => videoApi.availability(),
		enabled,
		staleTime: ({ state }) => {
			const until = state.data?.pricingValidUntil;
			return until
				? Math.max(0, Math.min(30_000, Date.parse(until) - state.dataUpdatedAt))
				: 30_000;
		},
		// This only controls the link. The video editor and admission each load
		// current policy. A visible image editor needs no background video poll.
		refetchInterval: (query) => {
			const until = query.state.data?.pricingValidUntil;
			const remaining = until ? Date.parse(until) - Date.now() : 0;
			return remaining > 0 ? Math.min(2_147_483_647, remaining + 25) : false;
		},
		refetchIntervalInBackground: false,
		retry: false,
	});
}
