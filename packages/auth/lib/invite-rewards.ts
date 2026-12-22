import { db } from "@repo/database/client";
import { logger } from "@repo/logs";
import { deferOrWait } from "@repo/utils/request-lifecycle";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";

import {
	isAnonymousBootstrap,
	isAnonymousUser,
	type BetterAuthUserBoundary,
} from "./anonymous-boundary";
import { readInviteIntent } from "./invite-intent";
import {
	isRegistrationCreationPath,
	type RegistrationRequestContext,
} from "./registration-attribution";

/** Only the adapter's creation hook can bind a first visit. Subsequent logins cannot backfill it. */
export async function registerInvitedUser(
	user: BetterAuthUserBoundary,
	ctx: RegistrationRequestContext | null | undefined,
) {
	if (
		!user.id ||
		isAnonymousUser(user) ||
		isAnonymousBootstrap() ||
		!isRegistrationCreationPath(ctx?.path, ctx?.params?.id)
	)
		return;
	try {
		const headers = ctx?.headers ?? ctx?.request?.headers;
		const intent = headers && readInviteIntent(headers);
		if (!intent) return;
		const { recordInviteRegistration } = await import("@repo/database/media-invite-rewards");
		await recordInviteRegistration({ ...intent, inviteeId: user.id }, db);
	} catch {
		logger.error("Invite registration could not be saved", { ctx: "inviteRegistration" });
	}
}

async function settleVerifiedInvite(inviteeId: string) {
	try {
		const { settleInviteReward } = await import("@repo/database/media-invite-rewards");
		await settleInviteReward(inviteeId, db);
	} catch {
		// Pending registrations remain eligible for retry on the next verified session.
		logger.error("Invite reward could not be settled", { ctx: "inviteReward" });
	}
}

/** Run after twoFactor. Verification may finish on a different device, without a cookie. */
export const inviteRewardsPlugin = () =>
	({
		id: "ezpic-invite-rewards",
		hooks: {
			after: [
				{
					matcher: (ctx) =>
						/^\/(?:sign-in\/|sign-up\/|callback\/|one-tap\/callback$|magic-link\/verify$|verify-email$|two-factor\/verify-)/.test(
							ctx.path ?? "",
						),
					handler: createAuthMiddleware(async (ctx) => {
						const session = ctx.context.newSession;
						const returned = ctx.context.returned;
						if (
							!session?.user.id ||
							session.user.isAnonymous === true ||
							session.user.emailVerified !== true ||
							session.user.banned ||
							session.session.impersonatedBy ||
							// Better Auth uses a redirect for successful email and OAuth callbacks.
							(returned instanceof APIError && returned.statusCode !== 302) ||
							(returned &&
								typeof returned === "object" &&
								"twoFactorRedirect" in returned &&
								returned.twoFactorRedirect === true)
						)
							return;
						await deferOrWait(settleVerifiedInvite(session.user.id));
					}),
				},
			],
		},
	}) satisfies BetterAuthPlugin;
