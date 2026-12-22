import { ORPCError } from "@orpc/server";
import { ensureInviteBrowser, inviteOrigin } from "@repo/auth/lib/invite-intent";
import { db, getSnapshotReader } from "@repo/database/client";
import {
	createInviteLink as issue,
	getInviteRewards as read,
} from "@repo/database/media-invite-rewards";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";

const ownerInput = z.object({ expectedOwnerId: z.string().min(1) }).strict();
const status = z
	.object({
		rewardCredits: z.number().int().positive(),
		completed: z.number().int().nonnegative(),
		limit: z.number().int().positive(),
		link: z.url().nullable(),
	})
	.nullable();

const inviteProcedure = protectedProcedure.use(({ context, next }) => {
	context.responseHeaders?.set("Cache-Control", "private, no-store");
	context.responseHeaders?.set("X-Robots-Tag", "noindex, nofollow");
	return next();
});

function eligible(
	user: { id: string; emailVerified: boolean; banned?: boolean | null },
	impersonated: unknown,
	expectedOwnerId: string,
) {
	if (user.id !== expectedOwnerId) throw new ORPCError("CONFLICT", { message: "Account changed" });
	return user.emailVerified === true && !user.banned && !impersonated;
}

function present(result: Awaited<ReturnType<typeof read>>, includeLink: boolean) {
	if (!result) return null;
	const { rewardCredits, completed, limit, code } = result;
	let link = null;
	if (includeLink && code && completed < limit) {
		const url = new URL("/api/rewards/invite", inviteOrigin());
		url.searchParams.set("code", code);
		link = url.href;
	}
	return { rewardCredits, completed, limit, link };
}

export const getInviteRewards = inviteProcedure
	.route({
		method: "GET",
		path: "/media/credits/invite-rewards",
		tags: ["Media"],
		summary: "Read invitation reward progress",
		description: "Returns credited invitations without creating or exposing a share link.",
	})
	.input(ownerInput)
	.output(status)
	.handler(async ({ context: { user, session }, input }) => {
		if (!eligible(user, session.impersonatedBy, input.expectedOwnerId)) return null;
		return present(await read(user.id, getSnapshotReader()), false);
	});

export const createInviteLink = inviteProcedure
	.route({
		method: "POST",
		path: "/media/credits/invite-link",
		tags: ["Media"],
		summary: "Create or reuse a private invitation link",
		description: "Returns a share URL for the current owner while rewards remain available.",
	})
	.input(ownerInput)
	.output(status)
	.handler(async ({ context: { user, session, headers, responseHeaders }, input }) => {
		if (!eligible(user, session.impersonatedBy, input.expectedOwnerId)) return null;
		if (!responseHeaders) throw new ORPCError("INTERNAL_SERVER_ERROR");
		const browserHash = ensureInviteBrowser(headers, responseHeaders);
		return present(await issue({ ownerId: user.id, browserHash }, db), true);
	});
