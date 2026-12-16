"use client";

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { connectMediaJobEvents, jobEventsUrl } from "../lib/job-events";

const subscriptions = new WeakMap<QueryClient, Map<string, { users: number; close(): void }>>();

export function useJobEvents(input: {
	jobId: string | null;
	ownerId?: string;
	enabled: boolean;
	hasInitialSnapshot?: boolean;
	queryKey: readonly unknown[];
}): void {
	const queryClient = useQueryClient();
	const { jobId, ownerId, enabled, hasInitialSnapshot } = input;
	const queryKeyJson = JSON.stringify(input.queryKey);
	useEffect(() => {
		if (!enabled || !jobId || !ownerId || typeof WebSocket === "undefined") return;
		const key = JSON.stringify([ownerId, jobId, queryKeyJson]);
		const entries = subscriptions.get(queryClient) ?? new Map();
		subscriptions.set(queryClient, entries);
		let entry = entries.get(key);
		if (!entry) {
			const queryKey: unknown[] = JSON.parse(queryKeyJson);
			let current = true;
			let close: (() => void) | undefined;
			// A panel mounted and discarded during the same commit needs no upgrade.
			queueMicrotask(() => {
				if (!current) return;
				close = connectMediaJobEvents({
					jobId,
					hasInitialSnapshot,
					url: jobEventsUrl(jobId, "account"),
					refresh: async () => {
						// A pending read may predate the commit that sent this hint.
						await queryClient.cancelQueries({ queryKey, exact: true });
						if (current)
							await queryClient.refetchQueries(
								{ queryKey, exact: true, type: "active" },
								{ throwOnError: true },
							);
					},
				});
			});
			entry = {
				users: 0,
				close: () => {
					current = false;
					if (!close) return;
					close();
					void queryClient.cancelQueries({ queryKey, exact: true });
				},
			};
			entries.set(key, entry);
		}
		entry.users += 1;
		return () => {
			entry.users -= 1;
			if (entry.users === 0) {
				entries.delete(key);
				entry.close();
			}
		};
	}, [enabled, hasInitialSnapshot, jobId, ownerId, queryClient, queryKeyJson]);
}
