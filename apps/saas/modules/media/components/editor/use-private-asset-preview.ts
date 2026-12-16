"use client";

import { useSession } from "@auth/hooks/use-session";
import { orpcClient } from "@shared/lib/orpc-client";
import { skipToken, useQuery, type QueryFunctionContext } from "@tanstack/react-query";

import { usePageVisible } from "../../hooks/use-page-visible";
import { isTerminalReferenceStatusError } from "../../lib/temporary-reference-review";

type Access = Awaited<ReturnType<typeof orpcClient.media.getAssetAccessUrl>>;

/** Source and comparison share the same authorization only for the same owner and asset. */
export function privateAssetPreviewOptions(
	assetId: string | undefined,
	ownerId: string | null,
	jobId?: string,
) {
	return {
		queryKey: ["media-asset-preview", assetId, ownerId, ...(jobId ? [jobId] : [])],
		queryFn:
			assetId && ownerId
				? ({ signal }: QueryFunctionContext) =>
						orpcClient.media.getAssetAccessUrl(
							{ assetId, disposition: "inline", ...(jobId ? { jobId } : {}) },
							{ signal },
						)
				: skipToken,
		staleTime: ({ state }: { state: { data?: Access; dataUpdatedAt: number } }) =>
			state.data
				? Math.max(
						0,
						Math.min(240_000, Date.parse(state.data.expiresAt) - state.dataUpdatedAt - 5_000),
					)
				: 0,
	} as const;
}

function accessDenied(error: unknown) {
	return (
		isTerminalReferenceStatusError(error) ||
		(error as { code?: string } | null)?.code === "PRECONDITION_FAILED"
	);
}

export function usePrivateAssetPreview(assetId?: string, jobId?: string, enabled = true) {
	const { user } = useSession();
	const ownerId = user && !user.isAnonymous ? user.id : null;
	const visible = usePageVisible();
	const query = useQuery({
		...privateAssetPreviewOptions(assetId, ownerId, jobId),
		enabled: Boolean(enabled && visible && assetId && ownerId),
		retry: (count, error) => count < 1 && !accessDenied(error),
	});
	// TanStack retains successful data after a failed background refetch. A new
	// authorization denial must hide that URL even while its cache entry remains.
	return {
		...query,
		data: !ownerId || !assetId || accessDenied(query.error) ? undefined : query.data,
	};
}
