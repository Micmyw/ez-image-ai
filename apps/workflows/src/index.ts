import { Container, getContainer } from "@cloudflare/containers";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import { ContainerActivity } from "./activity";
import { createJobsInvoker } from "./invoke";
import { jobsFetch } from "./jobs-http";
import { runScheduledMaintenance } from "./scheduled";
export { ControlExecutor } from "./control-executor";
export { TransferExecutor } from "./transfer-executor";
export { MediaJobEvents } from "./media-job-events";
import { runVideoMaintenance, type VideoRuntimeEnvironment } from "./video-runtime";
export { VideoGenerationWorkflowV1 } from "./video-generation-v1";
import type { JobsParams } from "./dispatch";
import { runJobsWorkflow, type DurableSteps } from "./orchestrator";

export class JobsContainer extends Container<Cloudflare.Env> {
	defaultPort = 8080;
	sleepAfter = "10s";
	enableInternet = true;
	envVars = runtimeEnvironment(this.env);
	private activity = new ContainerActivity();

	override async fetch(request: Request): Promise<Response> {
		if (!this.activity.enter()) return new Response("Busy", { status: 429 });
		try {
			return await this.containerFetch(request);
		} finally {
			this.activity.leave();
			this.renewActivityTimeout();
		}
	}

	override async onActivityExpired(): Promise<void> {
		// The Container idle timer counts requests, not Node work. Check the Node
		// runtime because a long image transfer can outlive the incoming request.
		const stopped = await this.activity.stopIfIdle(
			async () => {
				const response = await this.containerFetch("http://runtime/health");
				const health = (await response.json()) as { active?: unknown };
				return response.ok && typeof health.active === "number" ? health.active : -1;
			},
			() => this.stop(),
		);
		if (!stopped) this.renewActivityTimeout();
	}
}

function runtimeEnvironment(env: Cloudflare.Env): Record<string, string> {
	let values: unknown;
	try {
		values = JSON.parse(env.JOBS_RUNTIME_ENV);
	} catch {
		throw new Error("INVALID_RUNTIME_ENV");
	}
	if (
		!values ||
		typeof values !== "object" ||
		Array.isArray(values) ||
		Object.entries(values).some(
			([key, value]) => !/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== "string",
		)
	)
		throw new Error("INVALID_RUNTIME_ENV");
	return {
		...(values as Record<string, string>),
		NODE_ENV: "production",
		PORT: "8080",
		WORKFLOWS_DISPATCH_URL: env.WORKFLOWS_DISPATCH_URL,
		WORKFLOWS_DISPATCH_SECRET: env.WORKFLOWS_DISPATCH_SECRET,
	};
}

export class JobsWorkflow extends WorkflowEntrypoint<Cloudflare.Env, JobsParams> {
	override async run(event: WorkflowEvent<JobsParams>, step: WorkflowStep) {
		return runJobsWorkflow(event, step as unknown as DurableSteps, containerInvoker(this.env));
	}
}

function containerInvoker(env: Cloudflare.Env) {
	return createJobsInvoker(env, () => getContainer(env.JOBS_RUNTIME, "jobs-primary"));
}

export default {
	fetch: jobsFetch(containerInvoker),
	scheduled(controller, env, ctx) {
		// Start direct video recovery independently of legacy maintenance.
		return runScheduledMaintenance(
			controller.scheduledTime,
			env,
			runVideoMaintenance(env as Cloudflare.Env & VideoRuntimeEnvironment),
			ctx,
			() => runtimeEnvironment(env),
		);
	},
} satisfies ExportedHandler<Cloudflare.Env>;
