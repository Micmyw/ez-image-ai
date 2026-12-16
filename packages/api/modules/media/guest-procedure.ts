import { ORPCError } from "@orpc/server";
import { auth } from "@repo/auth";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";

import { publicProcedure } from "../../orpc/procedures";

/** Only the anonymous owner or the recipient of an exact grant may read a trial result. */
export const guestResultProcedure = publicProcedure.use(async ({ context, next }) => {
	const session = await auth.api.getSession({ headers: context.headers });
	if (!session) {
		throw new ORPCError("UNAUTHORIZED");
	}
	return await next({
		context: {
			guestReader: isAnonymousUser(session.user)
				? { ownerId: session.user.id }
				: { registeredUserId: session.user.id },
			session: session.session,
			user: session.user,
		},
	});
});

/** Submission and all other guest actions require an anonymous session. */
export const guestMediaProcedure = guestResultProcedure.use(({ context, next }) => {
	if (!("ownerId" in context.guestReader)) throw new ORPCError("UNAUTHORIZED");
	return next();
});
