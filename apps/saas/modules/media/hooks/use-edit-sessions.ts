"use client";

import { useSession } from "@auth/hooks/use-session";
import { orpcClient } from "@shared/lib/orpc-client";
import { useInfiniteQuery } from "@tanstack/react-query";

import { creditAccountOwnerId } from "../lib/credit-account-query";

export function useEditSessions() {
	const ownerId = creditAccountOwnerId(useSession());
	const list = useInfiniteQuery({
		queryKey: ["media-edit-sessions", ownerId],
		enabled: Boolean(ownerId),
		retry: false,
		queryFn: ({ pageParam, signal }) =>
			orpcClient.media.listEditSessions({ cursor: pageParam, limit: 20 }, { signal }),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	});
	return { ...list, data: ownerId && !list.isError ? list.data : undefined };
}
