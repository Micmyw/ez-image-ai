import { ORPCError } from "@orpc/server";
import { db, getSnapshotReader } from "@repo/database/client";
import {
	claimDailyCheckIn as grantCheckIn,
	getDailyCheckIn as readCheckIn,
} from "@repo/database/media-daily-check-in";
import { canReceiveNewFreeAllowance } from "@repo/utils/free-eligibility";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";

const ownerInput = z.object({ expectedOwnerId: z.string().min(1) }).strict();
const status = z
	.object({
		day: z.iso.date(),
		checkedIn: z.boolean(),
		streakDays: z.number().int().nonnegative(),
		rewardCredits: z.union([z.literal(2), z.literal(4)]),
	})
	.nullable();

const checkInProcedure = protectedProcedure.use(({ context, next }) => {
	context.responseHeaders?.set("Cache-Control", "private, no-store");
	return next();
});

function eligibleForCheckIn(ownerId: string, expectedOwnerId: string) {
	if (ownerId !== expectedOwnerId) throw new ORPCError("CONFLICT", { message: "Account changed" });
	return canReceiveNewFreeAllowance();
}

export const getDailyCheckIn = checkInProcedure
	.route({
		method: "GET",
		path: "/media/credits/daily-check-in",
		tags: ["Media"],
		summary: "Read today's check-in",
		description: "Returns the signed-in user's streak and reward for the current UTC day.",
	})
	.input(ownerInput)
	.output(status)
	.handler(({ context: { user }, input }) => {
		if (!eligibleForCheckIn(user.id, input.expectedOwnerId)) return null;
		return readCheckIn(user.id, getSnapshotReader());
	});

export const claimDailyCheckIn = checkInProcedure
	.route({
		method: "POST",
		path: "/media/credits/daily-check-in",
		tags: ["Media"],
		summary: "Claim today's check-in credits",
		description:
			"Grants today's reward once and returns the current check-in status on replay or rollover.",
	})
	.input(ownerInput.extend({ day: z.iso.date() }))
	.output(status)
	.handler(async ({ context: { user }, input }) => {
		if (!eligibleForCheckIn(user.id, input.expectedOwnerId)) return null;
		const result = await grantCheckIn(user.id, input.day, db);
		if (!result) throw new ORPCError("UNAUTHORIZED");
		return result;
	});
