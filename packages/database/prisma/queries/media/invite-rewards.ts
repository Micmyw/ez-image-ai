import { randomUUID } from "node:crypto";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import { ensureCreditAccountInTransaction } from "./credit-accounts";
import { createCreditGrant } from "./credits";
import { runReadCommitted, type MediaTransactionClient } from "./types";

const rewardCredits = 5;
// Also enforced by the per-inviter unique slot and CHECK in 20261222202500_invite_rewards.
const limit = 5;
const codePattern = /^[a-f0-9]{32}$/;
const browserPattern = /^[a-f0-9]{64}$/;
const verifiedAccount = Prisma.sql`u."emailVerified" AND NOT u."isAnonymous"
	AND u.banned IS NOT TRUE`;
const completed = Prisma.sql`(SELECT count(*)::int FROM invite_reward_registration r
	WHERE r."inviterId" = u.id AND r."rewardSlot" IS NOT NULL)`;

export async function getInviteRewards(ownerId: string, reader: SnapshotReader) {
	const [status] = await reader.$queryRaw<Array<{ code: string | null; completed: number }>>`
		SELECT link.code, ${completed} AS completed
		FROM "user" u LEFT JOIN invite_reward_link link ON link."ownerId" = u.id
		WHERE u.id = ${ownerId} AND ${verifiedAccount}`;
	return status ? { ...status, rewardCredits, limit } : null;
}

export async function isInviteLinkActive(code: string, reader: SnapshotReader): Promise<boolean> {
	if (!codePattern.test(code)) return false;
	const [link] = await reader.$queryRaw<Array<{ active: boolean }>>`
		SELECT ${completed} < ${limit} AS active
		FROM invite_reward_link link JOIN "user" u ON u.id = link."ownerId"
		WHERE link.code = ${code} AND ${verifiedAccount}`;
	return link?.active === true;
}

/** Keep the first and two most recent sharing browsers without exposing them to recipients. */
export async function createInviteLink(
	{ ownerId, browserHash }: { ownerId: string; browserHash: string },
	client: MediaTransactionClient,
) {
	if (!browserPattern.test(browserHash)) return null;
	return runReadCommitted(client, async (tx) => {
		const [owner] = await tx.$queryRaw<Array<{ id: string }>>`
			SELECT u.id FROM "user" u WHERE u.id = ${ownerId} AND ${verifiedAccount}
			FOR NO KEY UPDATE`;
		if (!owner) return null;
		const code = randomUUID().replaceAll("-", "");
		await tx.$executeRaw`
			INSERT INTO invite_reward_link AS link ("ownerId", code, "firstBrowserHash")
			VALUES (${ownerId}, ${code}, ${browserHash})
			ON CONFLICT ("ownerId") DO UPDATE SET
				"previousBrowserHash" = link."latestBrowserHash",
				"latestBrowserHash" = EXCLUDED."firstBrowserHash"
			WHERE link."firstBrowserHash" <> EXCLUDED."firstBrowserHash"
				AND link."latestBrowserHash" IS DISTINCT FROM EXCLUDED."firstBrowserHash"`;
		return getInviteRewards(ownerId, tx);
	});
}

/** Called only at registration with the server's verified click cookie. No credits on signup. */
export async function recordInviteRegistration(
	{
		inviteeId,
		browserHash,
		code,
		clickedAt,
	}: {
		inviteeId: string;
		browserHash: string;
		code: string;
		clickedAt: Date;
	},
	client: MediaTransactionClient,
): Promise<boolean> {
	if (
		!codePattern.test(code) ||
		!browserPattern.test(browserHash) ||
		!Number.isFinite(clickedAt.getTime())
	)
		return false;
	// Better Auth stores User.createdAt as timestamp without time zone in UTC.
	// First registration wins across competing links, browsers and concurrent callbacks.
	const inserted = await client.$executeRaw`
		INSERT INTO invite_reward_registration ("inviteeId", "inviterId", "browserHash")
		SELECT friend.id, u.id, ${browserHash}
		FROM invite_reward_link link
		JOIN "user" u ON u.id = link."ownerId"
		JOIN "user" friend ON friend.id = ${inviteeId}
		WHERE link.code = ${code} AND ${verifiedAccount} AND ${completed} < ${limit}
			AND friend.id <> u.id AND NOT friend."isAnonymous" AND friend.banned IS NOT TRUE
			AND link."createdAt" <= ${clickedAt}::timestamptz
			AND ${clickedAt}::timestamptz > clock_timestamp() - INTERVAL '7 days'
			AND ${clickedAt}::timestamptz <= clock_timestamp()
			AND (friend."createdAt" AT TIME ZONE 'UTC') > ${clickedAt}::timestamptz
			AND ${browserHash} <> link."firstBrowserHash"
			AND ${browserHash} IS DISTINCT FROM link."latestBrowserHash"
			AND ${browserHash} IS DISTINCT FROM link."previousBrowserHash"
		ON CONFLICT DO NOTHING`;
	return inserted === 1;
}

/** Only a verified final sign-in may trigger settlement. Never call from a balance read. */
export async function settleInviteReward(
	inviteeId: string,
	client: MediaTransactionClient,
): Promise<boolean> {
	// Most sign-ins have no uncredited referral. Do not start transactions for them.
	const [pending] = await client.$queryRaw<Array<{ inviterId: string }>>`
		SELECT "inviterId" FROM invite_reward_registration
		WHERE "inviteeId" = ${inviteeId} AND "rewardSlot" IS NULL`;
	if (!pending) return false;
	const { inviterId } = pending;
	return runReadCommitted(client, async (tx) => {
		// Serialize claims on the inviter and keep both accounts eligible through commit.
		const users = await tx.$queryRaw<Array<{ id: string }>>`
			SELECT u.id FROM "user" u WHERE u.id IN (${inviterId}, ${inviteeId}) AND ${verifiedAccount}
			ORDER BY u.id FOR NO KEY UPDATE`;
		if (users.length !== 2) return false;
		// A fresh statement after the lock sees every earlier winner under READ COMMITTED.
		const claimed = await tx.$executeRaw`
			UPDATE invite_reward_registration r SET "rewardSlot" = ${completed} + 1
			FROM "user" u JOIN invite_reward_link link ON u.id = link."ownerId"
			WHERE u.id = ${inviterId} AND r."inviterId" = u.id AND r."inviteeId" = ${inviteeId}
				AND r."rewardSlot" IS NULL AND ${completed} < ${limit}
				AND r."browserHash" <> link."firstBrowserHash"
				AND r."browserHash" IS DISTINCT FROM link."latestBrowserHash"
				AND r."browserHash" IS DISTINCT FROM link."previousBrowserHash"`;
		if (claimed !== 1) return false;
		const account = await ensureCreditAccountInTransaction(
			{ ownerType: "USER", ownerId: inviterId },
			tx,
		);
		await createCreditGrant(
			{
				accountId: account.id,
				amount: BigInt(rewardCredits),
				referenceKey: `invite-reward:invitee:${inviteeId}:v1`,
				expiresAt: null,
				metadata: { program: "invite-reward-v1" },
			},
			tx,
		);
		return true;
	});
}
