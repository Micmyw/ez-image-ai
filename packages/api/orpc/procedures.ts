import { ORPCError, os } from "@orpc/server";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { runWithDatabaseClientConstructionObserver } from "@repo/database/client";
import type { RequestDefer } from "@repo/utils/request-lifecycle";

import { createFlowTiming, type FlowTiming } from "../modules/media/lib/flow-timing";
import { initializeOnce } from "./handler-support";

const loadAuth = initializeOnce(() => import("@repo/auth"));

export type ApiRequestContext = {
	headers: Headers;
	responseHeaders?: Headers;
	requestId?: string;
	traceId?: string;
	defer?: RequestDefer;
	mediaTiming?: FlowTiming;
};

export const publicProcedure = os.$context<ApiRequestContext>();

export const protectedProcedure = publicProcedure.use(async ({ context, next, path }) => {
	// Template quotes, owned inputs and state must stay private even on auth or validation failures.
	if (path[0] === "videoEffects" || path[0] === "videoTemplates") {
		context.responseHeaders?.set("Cache-Control", "private, no-store");
		context.responseHeaders?.set("X-Robots-Tag", "noindex, nofollow");
	}
	const timedMediaRequest =
		path[0] === "media" && ["getJob", "submitGeneration", "createQuote"].includes(path[1] ?? "");
	const timing =
		context.mediaTiming ??
		(timedMediaRequest ? createFlowTiming({ requestId: context.requestId }) : undefined);
	const authenticateAndContinue = async () => {
		const loadSession = async () => {
			const { auth } = await loadAuth();
			return auth.api.getSession({ headers: context.headers });
		};
		const session = timing
			? await timing.measure("request.identity", loadSession)
			: await loadSession();

		if (!session || isAnonymousUser(session.user)) {
			throw new ORPCError("UNAUTHORIZED");
		}

		return await next({
			context: {
				session: session.session,
				user: session.user,
				mediaTiming: timing,
			},
		});
	};
	// Construction may happen during auth or the subsequent authorized status read.
	// This nested span is not additional time to add to identity/status wall time.
	return timing && path[1] === "getJob"
		? await runWithDatabaseClientConstructionObserver(
				(durationMs) => timing.mark("request.database.client.construct", durationMs),
				authenticateAndContinue,
			)
		: await authenticateAndContinue();
});

export const adminProcedure = protectedProcedure.use(async ({ context, next }) => {
	if (context.user.role !== "admin") {
		throw new ORPCError("FORBIDDEN");
	}

	return await next();
});
