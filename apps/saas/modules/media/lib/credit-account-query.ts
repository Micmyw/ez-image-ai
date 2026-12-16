import { orpcClient } from "@shared/lib/orpc-client";
import { type QueryClient, queryOptions } from "@tanstack/react-query";

import { imagePassBalanceQueryKey } from "./image-pass-query";

export function creditAccountOwnerId({
	loaded,
	user,
}: {
	loaded: boolean;
	user: { id: string; isAnonymous?: boolean | null } | null;
}) {
	return loaded && user && user.isAnonymous !== true ? user.id : null;
}

export function creditAccountQueryKey(ownerId: string | null) {
	return ["media-credit-account", ownerId] as const;
}

/** The editor reads both sources at once. The pass checkout has a separate pass-only query. */
export async function refreshGenerationBalances(
	queryClient: Pick<QueryClient, "invalidateQueries">,
	ownerId: string,
	fundingSource?: "CREDITS" | "IMAGE_PASS",
	refetch = true,
) {
	const options = { exact: true, ...(refetch ? {} : { refetchType: "none" as const }) };
	await Promise.all([
		queryClient.invalidateQueries({ queryKey: creditAccountQueryKey(ownerId), ...options }),
		fundingSource !== "CREDITS" &&
			queryClient.invalidateQueries({ queryKey: imagePassBalanceQueryKey(ownerId), ...options }),
	]);
}

export function creditAccountQueryOptions(ownerId: string | null) {
	return queryOptions({
		queryKey: creditAccountQueryKey(ownerId),
		enabled: Boolean(ownerId),
		queryFn: async ({ signal }) => {
			if (!ownerId) throw new Error("A credit account owner is required");
			const result = await orpcClient.media.getCreditAccount(undefined, { signal });
			signal.throwIfAborted();
			return result;
		},
	});
}
