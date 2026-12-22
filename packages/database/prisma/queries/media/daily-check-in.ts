import { z } from "zod";

import type { SnapshotReader } from "../../client";
import { ensureCreditAccountInTransaction } from "./credit-accounts";
import { createCreditGrant } from "./credits";
import { runReadCommitted, type MediaTransactionClient } from "./types";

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

export async function getDailyCheckIn(ownerId: string, client: SnapshotReader) {
	// Sample UTC once, after the owner lock when claiming. Yesterday's receipt
	// carries the whole streak, even after the credits have been spent.
	const prefix = referenceKey(ownerId, "");
	const [latest] = await client.$queryRaw<
		{ day: string; referenceKey: string | null; metadata: unknown }[]
	>`
		WITH utc AS (SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date AS today)
		SELECT to_char(today, 'YYYY-MM-DD') AS day, receipt."referenceKey", receipt.metadata
		FROM utc LEFT JOIN LATERAL (
			SELECT l."referenceKey", l.metadata
			FROM credit_ledger_entry l JOIN credit_account a ON a.id = l."accountId"
			WHERE a."ownerType" = 'USER' AND a."ownerId" = ${ownerId} AND l.type = 'GRANT'
				AND l."referenceKey" IN (${prefix} || to_char(today, 'YYYY-MM-DD'),
					${prefix} || to_char(today - 1, 'YYYY-MM-DD'))
			ORDER BY l."referenceKey" DESC LIMIT 1
		) receipt ON true`;
	if (!latest) throw new Error("Missing database clock for daily check-in");
	const { day } = latest;
	const grant = latest.referenceKey ? receiptSchema.parse(latest.metadata).command : null;
	const streakDays = grant?.metadata.streakDays ?? 0;
	const checkedIn = latest.referenceKey === referenceKey(ownerId, day);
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
			SELECT "id" FROM "user" WHERE "id" = ${ownerId} AND "isAnonymous" IS NOT TRUE AND "emailVerified" IS TRUE AND banned IS NOT TRUE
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
