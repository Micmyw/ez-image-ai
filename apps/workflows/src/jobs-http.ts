import { handleDispatch, type WorkflowCreator } from "./dispatch";
import { handleJobEventsRequest, MEDIA_JOB_EVENTS_PATH } from "./job-events";
import type { InvokeTask } from "./orchestrator";
import { createWakeContinuationScheduler, handlePhaseWake, handleWake } from "./wake";

type JobsEnvironment = Parameters<typeof handleJobEventsRequest>[1] & {
	JOBS: WorkflowCreator;
	WORKFLOWS_DISPATCH_SECRET: string;
};

/** The inbound request owns the bounded wake. Only the dispatched task enters its executor. */
export function jobsFetch<Env extends JobsEnvironment>(invokeFor: (env: Env) => InvokeTask) {
	return (request: Request, env: Env, ctx: ExecutionContext) => {
		switch (new URL(request.url).pathname) {
			case MEDIA_JOB_EVENTS_PATH:
				return handleJobEventsRequest(request, env);
			case "/internal/phase-wake":
				return handlePhaseWake(request, env.WORKFLOWS_DISPATCH_SECRET, env.JOBS);
			case "/internal/wake":
				return handleWake(
					request,
					env.WORKFLOWS_DISPATCH_SECRET,
					invokeFor(env),
					(work) => ctx.waitUntil(work),
					createWakeContinuationScheduler(env.JOBS),
				);
			case "/internal/dispatch":
				return handleDispatch(request, env.WORKFLOWS_DISPATCH_SECRET, env.JOBS);
			default:
				return new Response("Not found", { status: 404 });
		}
	};
}
