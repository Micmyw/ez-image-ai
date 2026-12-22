import { randomBytes, randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assertSafeDatabaseUrl } from "../../../../../tests/load/assert-safe-target";
import { PrismaClient } from "../../generated/client";
import { createCreditGrant, getCreditInvariantReport } from "./credits";
import { hasSpendablePurchasedImageCredits } from "./image-credit-access";
import {
	createInviteLink,
	getInviteRewards,
	isInviteLinkActive,
	recordInviteRegistration,
	settleInviteReward,
} from "./invite-rewards";

let db: PrismaClient;
beforeAll(() => {
	const connectionString = assertSafeDatabaseUrl(process.env.TEST_DATABASE_URL).toString();
	db = new PrismaClient({ adapter: new PrismaPg({ connectionString, max: 12 }) });
});
afterAll(async () => db?.$disconnect());

const browser = () => randomBytes(32).toString("hex");
async function user(
	options: {
		emailVerified?: boolean;
		banned?: boolean;
		isAnonymous?: boolean;
		role?: string;
		createdAt?: Date;
	} = {},
) {
	const id = randomUUID();
	await db.user.create({
		data: {
			id,
			name: "Invite",
			email: `${id}@example.invalid`,
			emailVerified: true,
			createdAt: new Date(),
			updatedAt: new Date(),
			...options,
		},
	});
	return id;
}

async function invitation() {
	const ownerId = await user();
	const sender = browser();
	const link = await createInviteLink({ ownerId, browserHash: sender }, db);
	if (!link?.code) throw new Error("Expected a new invite link");
	const { code } = link;
	const [time] = await db.$queryRaw<
		Array<{ instant: Date }>
	>`SELECT clock_timestamp()::timestamptz(3) AS instant`;
	const clickedAt = time!.instant;
	const createdAt = new Date(clickedAt.getTime() + 1);
	return {
		ownerId,
		sender,
		code,
		clickedAt,
		createdAt,
		friend: async (emailVerified = true) => ({
			code,
			browserHash: browser(),
			clickedAt,
			inviteeId: await user({ createdAt, emailVerified }),
		}),
	};
}

describe("invite rewards on PostgreSQL", () => {
	it("keeps status read-only and shares one opaque code across concurrent requests", async () => {
		const ownerId = await user();
		expect(await getInviteRewards(ownerId, db)).toEqual({
			code: null,
			completed: 0,
			rewardCredits: 5,
			limit: 5,
		});
		expect(await createInviteLink({ ownerId, browserHash: "invalid" }, db)).toBeNull();
		expect(await db.inviteRewardLink.count({ where: { ownerId } })).toBe(0);
		const links = await Promise.all(
			Array.from({ length: 6 }, () => createInviteLink({ ownerId, browserHash: browser() }, db)),
		);
		expect(new Set(links.map((link) => link?.code)).size).toBe(1);
		const code = links[0]!.code!;
		expect(code).toMatch(/^[0-9a-f]{32}$/);
		expect(await isInviteLinkActive(code, db)).toBe(true);
		expect(await isInviteLinkActive("malformed", db)).toBe(false);
		expect(await db.creditAccount.count({ where: { ownerId } })).toBe(0);
	});

	it("allows verified owners regardless of their workspace role", async () => {
		const ownerId = await user({ role: "admin" });
		expect((await createInviteLink({ ownerId, browserHash: browser() }, db))?.code).toMatch(
			/^[a-f0-9]{32}$/,
		);
	});

	it("only issues links to eligible verified user accounts", async () => {
		for (const ownerId of [
			randomUUID(),
			await user({ isAnonymous: true }),
			await user({ emailVerified: false }),
			await user({ banned: true }),
		]) {
			expect(await createInviteLink({ ownerId, browserHash: browser() }, db)).toBeNull();
			expect(await getInviteRewards(ownerId, db)).toBeNull();
		}
	});

	it("rejects reused accounts, ineligible recipients, and visits outside the allowed window", async () => {
		const link = await invitation();
		const input = await link.friend();
		const { createdAt, clickedAt } = link;
		for (const inviteeId of [
			link.ownerId,
			randomUUID(),
			await user({ createdAt: clickedAt }),
			await user({ createdAt, isAnonymous: true }),
			await user({ createdAt, banned: true }),
		]) {
			expect(await recordInviteRegistration({ ...input, inviteeId }, db)).toBe(false);
		}
		expect(await recordInviteRegistration({ ...input, code: "invalid" }, db)).toBe(false);
		expect(await recordInviteRegistration({ ...input, browserHash: "invalid" }, db)).toBe(false);
		expect(await recordInviteRegistration({ ...input, clickedAt: new Date(Number.NaN) }, db)).toBe(
			false,
		);
		expect(
			await recordInviteRegistration(
				{ ...input, clickedAt: new Date(clickedAt.getTime() - 60_000) },
				db,
			),
		).toBe(false);
		const tomorrow = new Date(clickedAt.getTime() + 86_400_000);
		const futureUser = await user({ createdAt: new Date(tomorrow.getTime() + 1) });
		expect(
			await recordInviteRegistration({ ...input, inviteeId: futureUser, clickedAt: tomorrow }, db),
		).toBe(false);
		await db.inviteRewardLink.update({
			where: { ownerId: link.ownerId },
			data: { createdAt: new Date(clickedAt.getTime() - 9 * 86_400_000) },
		});
		expect(
			await recordInviteRegistration(
				{ ...input, clickedAt: new Date(clickedAt.getTime() - 8 * 86_400_000) },
				db,
			),
		).toBe(false);
		expect(await recordInviteRegistration(input, db)).toBe(true);
	});

	it("excludes the sender's browsers at registration and again at settlement", async () => {
		const link = await invitation();
		const input = await link.friend();
		const previous = browser();
		const latest = browser();
		for (const browserHash of [previous, latest]) {
			expect(await createInviteLink({ ownerId: link.ownerId, browserHash }, db)).toMatchObject({
				code: link.code,
			});
		}
		for (const browserHash of [link.sender, previous, latest]) {
			expect(await recordInviteRegistration({ ...input, browserHash }, db)).toBe(false);
		}
		expect(await recordInviteRegistration(input, db)).toBe(true);
		await createInviteLink({ ownerId: link.ownerId, browserHash: input.browserHash }, db);
		expect(await settleInviteReward(input.inviteeId, db)).toBe(false);
	});

	it("binds one referrer per account and browser, retaining receipts after deletion", async () => {
		const first = await invitation();
		const second = await invitation();
		const input = await second.friend();
		expect(await recordInviteRegistration({ ...input, code: first.code }, db)).toBe(true);
		expect(await recordInviteRegistration({ ...input, browserHash: browser() }, db)).toBe(false);
		expect(await settleInviteReward(input.inviteeId, db)).toBe(true);
		await db.user.delete({ where: { id: input.inviteeId } });
		expect(
			await recordInviteRegistration(
				{ ...(await second.friend()), browserHash: input.browserHash },
				db,
			),
		).toBe(false);
		expect(await getInviteRewards(first.ownerId, db)).toMatchObject({ completed: 1 });
		expect(await getInviteRewards(second.ownerId, db)).toMatchObject({ completed: 0 });
	});

	it("pays only the inviter after verification, exactly once across concurrent sign-ins", async () => {
		const { friend, ownerId } = await invitation();
		const input = await friend(false);
		const { inviteeId } = input;
		expect(await settleInviteReward(inviteeId, db)).toBe(false);
		expect(await recordInviteRegistration(input, db)).toBe(true);
		expect(await settleInviteReward(inviteeId, db)).toBe(false);
		expect(await db.creditAccount.count({ where: { ownerId } })).toBe(0);
		await db.user.update({ where: { id: inviteeId }, data: { emailVerified: true } });
		const results = await Promise.all(
			Array.from({ length: 8 }, () => settleInviteReward(inviteeId, db)),
		);
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await getInviteRewards(ownerId, db)).toMatchObject({ completed: 1 });
		expect(await db.creditAccount.count({ where: { ownerId: inviteeId } })).toBe(0);
		const account = await db.creditAccount.findUniqueOrThrow({
			where: { ownerType_ownerId: { ownerId, ownerType: "USER" } },
		});
		expect(
			await db.creditLedgerEntry.count({ where: { accountId: account.id, type: "GRANT" } }),
		).toBe(1);
		expect(await getCreditInvariantReport(account.id, db)).toMatchObject({
			valid: true,
			account: { spendable: 5n },
		});
		expect(await hasSpendablePurchasedImageCredits(ownerId, db)).toBe(false);
	});

	it("rechecks both users before paying a pending referral", async () => {
		const link = await invitation();
		const input = await link.friend();
		expect(await recordInviteRegistration(input, db)).toBe(true);
		for (const id of [link.ownerId, input.inviteeId]) {
			await db.user.update({ where: { id }, data: { banned: true } });
			expect(await settleInviteReward(input.inviteeId, db)).toBe(false);
			if (id === link.ownerId) expect(await isInviteLinkActive(link.code, db)).toBe(false);
			await db.user.update({ where: { id }, data: { banned: false } });
		}
		expect(await settleInviteReward(input.inviteeId, db)).toBe(true);
	});

	it("serializes concurrent recipients to five lifetime awards", async () => {
		const link = await invitation();
		const inputs = await Promise.all(Array.from({ length: 8 }, () => link.friend()));
		for (const input of inputs) expect(await recordInviteRegistration(input, db)).toBe(true);
		const results = await Promise.all(
			inputs.map(({ inviteeId }) => settleInviteReward(inviteeId, db)),
		);
		expect(results.filter(Boolean)).toHaveLength(5);
		expect(await isInviteLinkActive(link.code, db)).toBe(false);
		expect(await recordInviteRegistration(await link.friend(), db)).toBe(false);
		expect(await getInviteRewards(link.ownerId, db)).toMatchObject({ completed: 5, limit: 5 });
		const account = await db.creditAccount.findUniqueOrThrow({
			where: { ownerType_ownerId: { ownerId: link.ownerId, ownerType: "USER" } },
		});
		expect(
			await db.creditLedgerEntry.count({ where: { accountId: account.id, type: "GRANT" } }),
		).toBe(5);
		expect(await getCreditInvariantReport(account.id, db)).toMatchObject({
			valid: true,
			account: { spendable: 25n },
		});
	});

	it("rolls back a claimed slot when its credit grant cannot be recorded", async () => {
		const { ownerId, friend } = await invitation();
		const input = await friend();
		expect(await recordInviteRegistration(input, db)).toBe(true);
		const account = await db.creditAccount.create({ data: { ownerId, ownerType: "USER" } });
		await createCreditGrant(
			{
				accountId: account.id,
				amount: 1n,
				referenceKey: `invite-reward:invitee:${input.inviteeId}:v1`,
			},
			db,
		);
		await expect(settleInviteReward(input.inviteeId, db)).rejects.toThrow("IDEMPOTENCY_CONFLICT");
		expect(await getInviteRewards(ownerId, db)).toMatchObject({ completed: 0 });
		expect(await getCreditInvariantReport(account.id, db)).toMatchObject({
			valid: true,
			account: { spendable: 1n },
		});
	});
});
