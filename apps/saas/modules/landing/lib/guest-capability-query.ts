"use client";

import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { getGuestCapability } from "./guest-draft-client";

function uncachedGuestFetch(signal: AbortSignal): typeof fetch {
	return (input, init) =>
		fetch(input, {
			...init,
			cache: "no-store",
			signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
		});
}

/** Browser-query cache only. Never dehydrate request-specific eligibility into public HTML. */
export function guestCapabilityQueryOptions(checkTrial: boolean) {
	return queryOptions({
		queryKey: ["guest-capability", checkTrial] as const,
		queryFn: ({ signal }) => getGuestCapability(uncachedGuestFetch(signal), checkTrial),
		// Only deduplicate in-flight allowance checks. A trial can be consumed in another tab.
		staleTime: checkTrial ? 0 : 30_000,
		gcTime: 60_000,
		retry: false,
	});
}

/** An explicit retry must not reuse either a stale result or an in-flight failed attempt. */
export async function refreshGuestCapability(queryClient: QueryClient, checkTrial: boolean) {
	const options = guestCapabilityQueryOptions(checkTrial);
	await queryClient.cancelQueries({ queryKey: options.queryKey });
	await queryClient.invalidateQueries({
		queryKey: options.queryKey,
		exact: true,
		refetchType: "none",
	});
	return queryClient.fetchQuery(options);
}
