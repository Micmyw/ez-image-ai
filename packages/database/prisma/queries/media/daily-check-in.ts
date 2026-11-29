import { z } from "zod";

import { ensureCreditAccountInTransaction } from "./credit-accounts";
import { createCreditGrant } from "./credits";
import { runReadCommitted, type MediaDatabaseClient, type MediaTransactionClient } from "./types";

const program = "daily-check-in-v1";
const receiptSchema = z.object({
	command: z.object({
		kind: z.literal("GRANT"),
		amount: z.enum(["2", "4"]).transform((amount) => (amount === "4" ? 4 : 2)),
		metadata: z.object({ program: z.literal(program), streakDays: z.number().int().positive() }),
	}),
});

function referenceKey(ownerId: string, day: string) {
	return `daily-check-in:user:${ownerId}:${day}`;
}

export async function getDailyCheckIn(ownerId: string, client: MediaDatabaseClient) {
	const [clock] = await client.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
	if (!clock) throw new Error("Missing database clock for daily check-in");
	const day = clock.now.toISOString().slice(0, 10);
	const yesterday = new Date(clock.now.getTime() - 86_400_000).toISOString().slice(0, 10);
	const todayKey = referenceKey(ownerId, day);
	// Yesterday's immutable receipt carries the whole streak, even after its credits are spent.
	const latest = await client.creditLedgerEntry.findFirst({
		where: {
			account: { ownerType: "USER", ownerId },
			type: "GRANT",
			referenceKey: { in: [todayKey, referenceKey(ownerId, yesterday)] },
		},
		orderBy: { referenceKey: "desc" },
		select: { referenceKey: true, metadata: true },
	});
	const grant = latest ? receiptSchema.parse(latest.metadata).command : null;
	const streakDays = grant?.metadata.streakDays ?? 0;
	const checkedIn = latest?.referenceKey === todayKey;
	// The original grant amount includes any credits applied to existing debt.
	const nextReward = (streakDays + 1) % 3 === 0 ? 4 : 2;
	return {
		day,
		checkedIn,
		streakDays,
		rewardCredits: checkedIn && grant ? grant.amount : nextReward,
	} as const;
}

export function claimDailyCheckIn(
	ownerId: string,
	expectedDay: string,
	client: MediaTransactionClient,
) {
	return runReadCommitted(client, async (tx) => {
		// Serialize this user's check-ins across midnight. Read the day and receipts after the lock.
		const registered = await tx.$queryRaw<Array<{ id: string }>>`
			SELECT "id" FROM "user" WHERE "id" = ${ownerId} AND "isAnonymous" IS NOT TRUE
			FOR NO KEY UPDATE`;
		if (!registered.length) return null;
		const status = await getDailyCheckIn(ownerId, tx);
		if (status.checkedIn || status.day !== expectedDay) return status;

		const account = await ensureCreditAccountInTransaction({ ownerType: "USER", ownerId }, tx);
		const streakDays = status.streakDays + 1;
		await createCreditGrant(
			{
				accountId: account.id,
				amount: BigInt(status.rewardCredits),
				expiresAt: null,
				referenceKey: referenceKey(ownerId, status.day),
				metadata: { program, streakDays },
			},
			tx,
		);
		return { ...status, checkedIn: true, streakDays };
	});
}
