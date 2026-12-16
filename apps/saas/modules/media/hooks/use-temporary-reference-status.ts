"use client";

import { orpc } from "@shared/lib/orpc-query-utils";
import { useQuery } from "@tanstack/react-query";

import { temporaryReferenceReviewPollingInterval } from "../lib/temporary-reference-review";
import {
	temporaryUploadTime,
	type TemporaryReferenceReceipt,
} from "../lib/temporary-reference-upload";
import { useTrackedJobReference } from "./use-job";

export function useTemporaryReferenceStatus({
	ownerId,
	jobId,
	reference,
	enabled,
}: {
	ownerId: string | null;
	jobId?: string | null;
	reference?: TemporaryReferenceReceipt;
	enabled: boolean;
}) {
	const watching = Boolean(ownerId && reference && enabled);
	// A brand-new upload has just committed its review intent. Let that
	// review run for one polling interval before asking for a decision.
	const received = reference && temporaryUploadTime(reference);
	// Restored receipts always get a signed read. Resume it for a different
	// binding, failed query, ambiguous decision or unmounted result.
	const tracked = useTrackedJobReference(
		watching && received ? (jobId ?? null) : null,
		ownerId,
		reference?.assetId,
		reference?.expiresAt,
	);
	const active = watching && !tracked;
	const options = orpc.media.getTemporaryReferenceStatus.queryOptions({
		input: { assetId: reference?.assetId ?? "", token: reference?.token ?? "" },
	});
	const { data, error } = useQuery({
		...options,
		queryKey: [...options.queryKey, { ownerId }],
		enabled: active,
		retry: false,
		initialData: received ? { status: "PENDING" as const, moderationReason: null } : undefined,
		initialDataUpdatedAt: received,
		staleTime: received ? 1_000 : 0,
		gcTime: 0,
		refetchInterval: (query) =>
			temporaryReferenceReviewPollingInterval({
				enabled: active,
				data: query.state.data,
				error: query.state.error,
				reads: query.state.dataUpdateCount,
				errors: query.state.errorUpdateCount,
			}),
	});
	const blockedInJob = tracked === "blocked";
	return {
		data: blockedInJob ? { status: "REJECTED" as const, moderationReason: null } : data,
		error,
		readyInJob: tracked === "ready",
		blockedInJob,
	};
}
