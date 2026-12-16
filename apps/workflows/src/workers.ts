import { hydrateVideoRuntimeEnvironment } from "@repo/config/video-runtime-environment";
import {
	workerExecutorLane,
	type ManagedLane,
	WORKER_EXECUTORS,
} from "@repo/jobs/orchestration/worker-executors";
import {
	DurableObject,
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";

import type { JobsParams } from "./dispatch";
import { createJobsInvoker, type ExecutionBindings } from "./invoke";
import { jobsFetch } from "./jobs-http";
import {
	createRuntimeExecutionHandler,
	type RuntimeExecutionEnvironment,
} from "./runtime-execution";
import { runScheduledMaintenance } from "./scheduled";
export { ControlExecutor } from "./control-executor";
export { TransferExecutor } from "./transfer-executor";
export { MediaJobEvents } from "./media-job-events";
import { runVideoMaintenance } from "./video-runtime";
export { VideoGenerationWorkflowV1 } from "./video-generation-v1";
import { runJobsWorkflow, type DurableSteps } from "./orchestrator";

export interface WorkersEnvironment extends RuntimeExecutionEnvironment, ExecutionBindings {
	JOBS_EXECUTOR: DurableObjectNamespace<WorkerJobs>;
}

export class WorkerJobs extends DurableObject<WorkersEnvironment> {
	private handler?: ReturnType<typeof createRuntimeExecutionHandler>;

	override async fetch(request: Request): Promise<Response> {
		if (!this.handler) {
			const lane = (Object.keys(WORKER_EXECUTORS) as ManagedLane[]).find((name) =>
				this.ctx.id.equals(this.env.JOBS_EXECUTOR.idFromName(WORKER_EXECUTORS[name].name)),
			);
			if (!lane) return new Response("Invalid executor", { status: 400 });
			hydrateVideoRuntimeEnvironment(this.env);
			this.handler = createRuntimeExecutionHandler(this.env, {
				waitUntil: (work) => this.ctx.waitUntil(work),
				maxActive: WORKER_EXECUTORS[lane].maxActive,
				acceptsTask: (task) => workerExecutorLane(task) === lane,
				onEvent: (event) =>
					console.info("job.executor", { executor: WORKER_EXECUTORS[lane].name, ...event }),
			});
		}
		const execution = this.handler(request);
		// Keep admitted work alive if its delivery connection is lost. Workflows
		// may retry delivery; PostgreSQL leases still decide who owns the work.
		this.ctx.waitUntil(execution.then(() => undefined));
		return execution;
	}
}

export class JobsWorkflow extends WorkflowEntrypoint<WorkersEnvironment, JobsParams> {
	override async run(event: WorkflowEvent<JobsParams>, step: WorkflowStep) {
		return runJobsWorkflow(event, step as unknown as DurableSteps, workerInvoker(this.env));
	}
}

function workerInvoker(env: WorkersEnvironment) {
	return createJobsInvoker(env, (lane) =>
		env.JOBS_EXECUTOR.get(env.JOBS_EXECUTOR.idFromName(WORKER_EXECUTORS[lane].name)),
	);
}

export default {
	fetch: jobsFetch(workerInvoker),
	scheduled(controller, env, ctx) {
		// Start direct video recovery independently of legacy maintenance.
		return runScheduledMaintenance(controller.scheduledTime, env, runVideoMaintenance(env), ctx);
	},
} satisfies ExportedHandler<WorkersEnvironment>;
