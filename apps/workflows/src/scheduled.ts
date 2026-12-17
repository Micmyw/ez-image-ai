import { createSnapshotReader } from "@repo/database/client";
import { workflowInstanceId } from "@repo/jobs/orchestration/auth";
import { scheduledTasksAt } from "@repo/jobs/orchestration/registry";
import { checkScheduledWork } from "@repo/jobs/orchestration/verification-recovery";

import type { WorkflowCreator } from "./dispatch";

interface Environment {
	HYPERDRIVE?: { connectionString: string };
	JOBS: Pick<WorkflowCreator, "createBatch">;
}

type ReadEnvironment = () => Record<string, string | undefined>;
// The expiry probes can exceed one second including Hyperdrive round trips.
// Stay within the recovery query's five-second lookahead before a full scan.
const probeTimeoutMs = 3_000;

async function probe(databaseUrl: string, timestamp: number, getEnvironment: ReadEnvironment) {
	const reader = createSnapshotReader(databaseUrl);
	try {
		return await checkScheduledWork(
			reader,
			getEnvironment(),
			timestamp % 300_000 === 0 ? new Date(timestamp) : null,
			timestamp % 900_000 === 0 ? new Date(timestamp) : null,
		);
	} finally {
		await reader.$disconnect();
	}
}

async function scheduledWork(
	timestamp: number,
	env: Environment,
	ctx: Pick<ExecutionContext, "waitUntil">,
	getEnvironment: ReadEnvironment,
) {
	if (!env.HYPERDRIVE) return;
	const pending = probe(env.HYPERDRIVE.connectionString, timestamp, getEnvironment).catch(() => {
		console.warn("scheduled.probe.failed");
		return undefined;
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const result = await Promise.race([
			pending,
			new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), probeTimeoutMs);
			}),
		]);
		if (result !== "timeout") return result;
		// A slow lookup must not delay recovery or escape this request.
		ctx.waitUntil(pending);
		console.warn("scheduled.probe.timeout");
	} finally {
		clearTimeout(timer);
	}
}

export async function runScheduledMaintenance(
	scheduledTime: number,
	env: Environment,
	runVideo: (work: ReturnType<typeof scheduledTasksAt>["video"]) => Promise<unknown>,
	ctx: Pick<ExecutionContext, "waitUntil">,
	getEnvironment: ReadEnvironment = () => process.env,
) {
	const timestamp = Math.floor(scheduledTime / 60_000) * 60_000;
	const work = scheduledWork(timestamp, env, ctx, getEnvironment).then((checks) =>
		scheduledTasksAt(timestamp, checks),
	);
	async function start(scope: "maintenance" | "cleanup") {
		const plan = await work;
		const tasks = plan[scope];
		if (tasks.length === 0) return;
		const id = await workflowInstanceId({ [scope]: timestamp });
		await env.JOBS.createBatch([
			{
				id,
				params: {
					kind: "maintenance",
					timestamp,
					scope,
					tasks,
					...(scope === "cleanup" && plan.expiry ? { expiry: plan.expiry } : {}),
				},
				retention: { successRetention: "1 day", errorRetention: "7 days" },
			},
		]);
	}
	// Only the bounded snapshot is shared. Video never waits on a legacy
	// Workflow start and never consumes an executor slot or an Outbox event.
	const pendingVideo = work.then(({ video }) => {
		if (video.recovery || video.cleanup) return runVideo(video);
	});
	const results = await Promise.allSettled([pendingVideo, start("maintenance"), start("cleanup")]);
	if (results.some((result) => result.status === "rejected"))
		throw new Error("SCHEDULED_RECOVERY_FAILED");
}
