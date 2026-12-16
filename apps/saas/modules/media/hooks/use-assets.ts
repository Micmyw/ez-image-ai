"use client";

import { useSession } from "@auth/hooks/use-session";
import { orpcClient } from "@shared/lib/orpc-client";
import { useInfiniteQuery } from "@tanstack/react-query";

import { isJobAccessDenied } from "../lib/job-status";

export function useAssets(kind?: "image" | "video") {
	const { user, loaded } = useSession();
	const ownerId = loaded && user && !user.isAnonymous ? user.id : undefined;
	const assets = useInfiniteQuery({
		queryKey: ["media-assets", ownerId, { kind }],
		enabled: Boolean(ownerId),
		queryFn: ({ pageParam, signal }) =>
			orpcClient.media.listAssets({ kind, cursor: pageParam, limit: 24 }, { signal }),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		retry: (failures, error) => !isJobAccessDenied(error) && failures < 1,
	});
	if (!ownerId || isJobAccessDenied(assets.error))
		return { ...assets, data: undefined, hasNextPage: false };
	return assets;
}
