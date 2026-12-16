"use client";

import { useSession } from "@auth/hooks/use-session";
import { orpcClient } from "@shared/lib/orpc-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { creditAccountOwnerId } from "../lib/credit-account-query";

export function useEditSession(sessionId: string) {
	const ownerId = creditAccountOwnerId(useSession());
	const client = useQueryClient();
	const queryKey = ["media-edit-session", ownerId, sessionId] as const;
	const session = useQuery({
		queryKey,
		enabled: Boolean(ownerId),
		queryFn: ({ signal }) => orpcClient.media.getEditSession({ sessionId }, { signal }),
		retry: false,
	});
	const rename = useMutation({
		mutationFn: (title: string) => orpcClient.media.renameEditSession({ sessionId, title }),
		onMutate: () => ownerId,
		onSuccess: async (update, _title, submittedBy) => {
			if (!ownerId || submittedBy !== ownerId || update.id !== sessionId) return;
			// Never resurrect a denied timeline or overwrite an in-flight access check.
			const state = client.getQueryState(queryKey);
			if (state?.fetchStatus === "fetching") {
				await client.invalidateQueries({ queryKey, exact: true });
			} else if (state?.status === "success") {
				client.setQueryData<typeof session.data>(queryKey, (current) =>
					current?.id === sessionId && current.updatedAt <= update.updatedAt
						? { ...current, ...update }
						: current,
				);
			}
			// Renaming changes the session list order. Read it on the next visit.
			await client.invalidateQueries({
				queryKey: ["media-edit-sessions", ownerId],
				refetchType: "none",
			});
		},
	});
	return {
		data: ownerId && !session.isError ? session.data : undefined,
		isError: session.isError,
		rename: rename.mutate,
		renaming: rename.isPending,
		renameFailed: rename.isError,
	};
}
