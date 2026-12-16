import type { OutboxLease } from "../contracts";
import type { TaskExecutionContext, TaskRequest } from "./contracts";

type StageDetails = {
	attemptNumber?: number;
	generation?: number;
	finalizedToTaskStartMs?: number | null;
	outboxCommitted?: boolean;
	status?: string;
	decision?: string;
	source?: string;
	query?: number;
	nextAllowedQueryAt?: number | null;
	queryStartedAt?: number;
	allowedQueryToStartMs?: number | null;
	errorCode?: string;
	recovered?: boolean;
};

export type VerificationStage = (stage: string, details?: StageDetails) => void;

/** Buffer timings only for this bounded verification attempt. Commit markers
 * retain their own timestamps even when notification delivery takes longer. */
export async function withVerificationTiming<T>(
	assetId: string,
	verify: (record: VerificationStage, startedAt: number) => Promise<T>,
): Promise<T> {
	const startedAt = Date.now();
	let previous = startedAt;
	const stages: object[] = [];
	const record: VerificationStage = (stage, details) => {
		const at = Date.now();
		stages.push({ stage, at, stageMs: at - previous, ...details });
		previous = at;
	};
	record("verification_started");
	try {
		return await verify(record, startedAt);
	} finally {
		try {
			console.info("media.upload.verification", JSON.stringify({ assetId, stages }));
		} catch {
			// Never turn a logging error into a second detector call.
		}
	}
}

/** Deferring a delivery changes availableAt, not its original diagnostic due time. */
export function outboxTaskTrace(event: OutboxLease): Pick<TaskRequest, "trace"> {
	const payload = event.payload as { originalDueAt?: unknown } | null;
	const original = event.eventType === "MEDIA_ASSET_VERIFY" ? payload?.originalDueAt : undefined;
	const dueAt =
		typeof original === "number" &&
		Number.isSafeInteger(original) &&
		original >= 0 &&
		Number.isFinite(new Date(original).getTime())
			? original
			: event.availableAt?.getTime();
	return dueAt === undefined ? {} : { trace: { outboxEventId: event.id, dueAt } };
}

/** Called after capacity admission, including inline children sharing the parent slot. */
export function logTaskStarted(
	request: TaskRequest,
	context: TaskExecutionContext,
	startedAt = Date.now(),
	diagnostic?: { executionMode: "inline"; parentTaskId: string },
): void {
	try {
		const { trace, payload } = request;
		const firstExecution = context.attempt === 1 && (trace?.pollTick ?? 0) === 0;
		console.info("media.task.started", {
			taskId: request.taskId,
			...diagnostic,
			runId: context.runId,
			executionAttempt: context.attempt,
			...Object.fromEntries(
				["jobId", "attemptId", "assetId"].flatMap((key) =>
					typeof payload[key] === "string" ? [[key, payload[key]]] : [],
				),
			),
			...(trace?.requestId === undefined ? {} : { requestId: trace.requestId }),
			...(trace?.outboxEventId === undefined ? {} : { outboxEventId: trace.outboxEventId }),
			...(trace?.dueAt === undefined ? {} : { dueAt: trace.dueAt }),
			...(trace?.pollTick === undefined
				? {}
				: { pollTick: trace.pollTick, pollDueToStartMs: null }),
			startedAt,
			// The original event due time is not a due time for later polls or retries.
			dueToStartMs:
				!firstExecution || trace?.dueAt === undefined ? null : Math.max(0, startedAt - trace.dueAt),
		});
	} catch {
		// Diagnostics must never fail or replay business work.
	}
}
