import {
	PROVIDER_POLICY_REJECTED_BILLING_PENDING,
	type PRODUCT_MODEL_KEYS,
} from "@repo/config/client";

export function isJobAccessDenied(
	error: unknown,
): error is { code: "UNAUTHORIZED" | "FORBIDDEN" | "NOT_FOUND" } {
	return ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(
		(error as { code?: string } | null)?.code ?? "",
	);
}

export function jobQueryKey(jobId: string | null, ownerId?: string) {
	return ["media-job", jobId, ownerId ?? null] as const;
}

export type JobHistoryFilters = {
	status?: "active" | "succeeded" | "failed" | "canceled";
	productKey?: (typeof PRODUCT_MODEL_KEYS)[number];
	recent?: true;
};

export function jobHistoryKey(ownerId: string | undefined, filters: JobHistoryFilters = {}) {
	return ["media-jobs", filters, ownerId] as const;
}

export const JOB_STATUSES = [
	"RESERVED",
	"DISPATCH_QUEUED",
	"SUBMITTING",
	"PROVIDER_PENDING",
	"PROVIDER_RUNNING",
	"NEEDS_RECONCILIATION",
	"FINALIZING",
	"SUCCEEDED",
	"FAILED",
	"CANCELED",
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];
export type UserJobStage =
	| "checkingReference"
	| "reserved"
	| "queued"
	| "starting"
	| "creating"
	| "confirming"
	| "finishing"
	| "ready"
	| "failed"
	| "canceled";

interface JobStatusInput {
	inputReferenceState?: string | null;
	status: string;
	progress?: number | null;
	hasReadyOutput?: boolean;
}

interface JobPresentation {
	stage: UserJobStage;
	progress: number | null;
	terminal: boolean;
}

const STAGES: Record<JobStatus, UserJobStage> = {
	RESERVED: "reserved",
	DISPATCH_QUEUED: "queued",
	SUBMITTING: "starting",
	PROVIDER_PENDING: "queued",
	PROVIDER_RUNNING: "creating",
	NEEDS_RECONCILIATION: "confirming",
	FINALIZING: "finishing",
	SUCCEEDED: "ready",
	FAILED: "failed",
	CANCELED: "canceled",
};

export function getJobPresentation(input: JobStatusInput): JobPresentation {
	const status = JOB_STATUSES.includes(input.status as JobStatus)
		? (input.status as JobStatus)
		: "FAILED";
	const stage =
		input.inputReferenceState === "VERIFYING" && ["RESERVED", "DISPATCH_QUEUED"].includes(status)
			? "checkingReference"
			: status === "FINALIZING" && input.hasReadyOutput
				? "ready"
				: STAGES[status];
	const progress =
		status === "PROVIDER_RUNNING" && typeof input.progress === "number"
			? Math.max(0, Math.min(100, Math.round(input.progress)))
			: null;

	return {
		stage,
		progress,
		terminal: status === "SUCCEEDED" || status === "FAILED" || status === "CANCELED",
	};
}

interface JobCredits {
	creditsReserved: string;
	creditsCharged: string;
	creditsReleased: string;
}

export function hasUnsettledJobCredits(credits: JobCredits): boolean {
	return (
		BigInt(credits.creditsCharged) + BigInt(credits.creditsReleased) <
		BigInt(credits.creditsReserved)
	);
}

export function getJobPollingInterval(input: {
	status: string;
	failureCode?: string | null;
	isDocumentVisible: boolean;
	hasReadyOutput?: boolean;
	credits?: JobCredits;
}): number | false {
	if (
		input.status === "NEEDS_RECONCILIATION" ||
		input.failureCode === PROVIDER_POLICY_REJECTED_BILLING_PENDING
	)
		return 15_000;
	if (
		getJobPresentation(input).terminal &&
		(!input.credits || !hasUnsettledJobCredits(input.credits))
	)
		return input.hasReadyOutput ? (input.isDocumentVisible ? 30_000 : 60_000) : false;
	// Keep this independent of WebSocket health: a healthy hub can still be
	// missing a post-commit publication. Heartbeat/replay never lengthens this bound.
	return input.isDocumentVisible ? 2_000 : 15_000;
}

/** A new visibility decision can arrive without changing GenerationJob.version. */
export function reconcileJobSnapshot<
	T extends { id: string; version: number; observedAt?: number },
>(previous: T | undefined, incoming: T): T {
	if (!previous || previous.id !== incoming.id) return incoming;
	if (incoming.version < previous.version) return previous;
	if (
		previous.observedAt !== undefined &&
		incoming.observedAt !== undefined &&
		incoming.observedAt < previous.observedAt
	)
		return previous;
	return incoming;
}
