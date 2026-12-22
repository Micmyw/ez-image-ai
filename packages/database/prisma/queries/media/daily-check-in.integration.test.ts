import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assertSafeDatabaseUrl } from "../../../../../tests/load/assert-safe-target";
import { PrismaClient } from "../../generated/client";
import { createCreditGrant, getCreditInvariantReport } from "./credits";
import { claimDailyCheckIn, getDailyCheckIn } from "./daily-check-in";
import { hasSpendablePurchasedImageCredits } from "./image-credit-access";
import { ensureOneTimeLoginCreditGrant } from "./login-bonus";

let db: PrismaClient;
beforeAll(() => {
	const connectionString = assertSafeDatabaseUrl(process.env.TEST_DATABASE_URL).toString();
	db = new PrismaClient({ adapter: new PrismaPg({ connectionString, max: 12 }) });
});
afterAll(async () => db?.$disconnect());

async function user(isAnonymous = false) {
	const id = crypto.randomUUID();
	await db.user.create({
		data: {
			id,
			name: "Check-in",
			email: `${id}@example.invalid`,
			emailVerified: true,
			isAnonymous,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
	return id;
}

function shiftDay(day: string, offset: number) {
	return new Date(Date.parse(day + "T00:00:00Z") + offset * 86_400_000).toISOString().slice(0, 10);
}

async function seedStreak(ownerId: string, day: string, streakDays: number) {
	const account = await db.creditAccount.create({ data: { ownerId, ownerType: "USER" } });
	await createCreditGrant(
		{
			accountId: account.id,
			referenceKey: `daily-check-in:user:${ownerId}:${day}`,
			amount: streakDays % 3 === 0 ? 4n : 2n,
			expiresAt: null,
			metadata: { program: "daily-check-in-v1", streakDays },
		},
		db,
	);
	return account.id;
}

describe("daily check-in on PostgreSQL", () => {
	it("reads the database UTC day and the owner's latest receipt in a single statement", async () => {
		const ownerId = await user();
		const { day } = await getDailyCheckIn(ownerId, db);
		await seedStreak(ownerId, shiftDay(day, -1), 2);
		await seedStreak(await user(), day, 7);
		await db.$transaction(async (tx) => {
			await tx.$executeRaw`SET LOCAL TIME ZONE 'Pacific/Kiritimati'`;
			let calls = 0;
			const status = await getDailyCheckIn(ownerId, {
				$queryRaw: (query, ...values) => {
					calls++;
					return tx.$queryRaw(query, ...values);
				},
			});
			expect(calls).toBe(1);
			expect(status).toEqual({ day, checkedIn: false, streakDays: 2, rewardCredits: 4 });
		});
	});

	it("only grants on click, exactly once across concurrent requests, alongside the lifetime gift", async () => {
		const ownerId = await user();
		const initial = await getDailyCheckIn(ownerId, db);
		expect(initial).toMatchObject({ checkedIn: false, streakDays: 0, rewardCredits: 2 });
		expect(await db.creditAccount.count({ where: { ownerId } })).toBe(0);
		await Promise.all([
			ensureOneTimeLoginCreditGrant({ ownerId }, db),
			...Array.from({ length: 12 }, () => claimDailyCheckIn(ownerId, initial.day, db)),
		]);
		const claimed = { ...initial, checkedIn: true, streakDays: 1 };
		expect(await getDailyCheckIn(ownerId, db)).toEqual(claimed);
		expect(await claimDailyCheckIn(ownerId, initial.day, db)).toEqual(claimed);
		const account = await db.creditAccount.findUniqueOrThrow({
			where: { ownerType_ownerId: { ownerId, ownerType: "USER" } },
		});
		expect(
			await db.creditLedgerEntry.count({ where: { accountId: account.id, type: "GRANT" } }),
		).toBe(2);
		expect(await db.creditLot.count({ where: { accountId: account.id, expiresAt: null } })).toBe(2);
		expect(await getCreditInvariantReport(account.id, db)).toMatchObject({
			valid: true,
			account: { spendable: 10n },
		});
		expect(await hasSpendablePurchasedImageCredits(ownerId, db)).toBe(false);
	});

	it.each([
		[1, 2],
		[2, 4],
		[3, 2],
		[4, 2],
		[5, 4],
		[8, 4],
	])("after %i consecutive days today's reward is %i", async (previousDays, rewardCredits) => {
		const ownerId = await user();
		const { day } = await getDailyCheckIn(ownerId, db);
		const accountId = await seedStreak(ownerId, shiftDay(day, -1), previousDays);
		expect(await getDailyCheckIn(ownerId, db)).toEqual({
			day,
			checkedIn: false,
			streakDays: previousDays,
			rewardCredits,
		});
		const result = await claimDailyCheckIn(ownerId, day, db);
		expect(result).toEqual({ day, checkedIn: true, streakDays: previousDays + 1, rewardCredits });
		expect(await getDailyCheckIn(ownerId, db)).toEqual(result);
		expect(
			await db.creditLot.findUniqueOrThrow({
				where: {
					accountId_grantReferenceKey: {
						accountId,
						grantReferenceKey: `daily-check-in:user:${ownerId}:${day}`,
					},
				},
			}),
		).toMatchObject({ grantedAmount: BigInt(rewardCredits) });
	});

	it("resets a broken streak and does not redeem a stale or future day", async () => {
		const ownerId = await user();
		const { day } = await getDailyCheckIn(ownerId, db);
		const accountId = await seedStreak(ownerId, shiftDay(day, -2), 5);
		for (const offset of [-1, 1]) {
			expect(await claimDailyCheckIn(ownerId, shiftDay(day, offset), db)).toEqual({
				day,
				checkedIn: false,
				streakDays: 0,
				rewardCredits: 2,
			});
		}
		expect(await db.creditLedgerEntry.count({ where: { accountId } })).toBe(1);
		expect(await claimDailyCheckIn(ownerId, day, db)).toEqual({
			day,
			checkedIn: true,
			streakDays: 1,
			rewardCredits: 2,
		});
	});

	it.each([{ emailVerified: false }, { banned: true }])(
		"rechecks the current account before issuing a reward",
		async (data) => {
			const ownerId = await user();
			const status = await getDailyCheckIn(ownerId, db);
			await db.user.update({ where: { id: ownerId }, data });
			expect(await claimDailyCheckIn(ownerId, status.day, db)).toBeNull();
			expect(await db.creditAccount.count({ where: { ownerId } })).toBe(0);
		},
	);
	it("does not create an account for an anonymous or missing user", async () => {
		for (const ownerId of [await user(true), crypto.randomUUID()]) {
			const { day } = await getDailyCheckIn(ownerId, db);
			expect(await claimDailyCheckIn(ownerId, day, db)).toBeNull();
			expect(await db.creditAccount.count({ where: { ownerId } })).toBe(0);
		}
	});

	it("keeps the check-in receipt when the entire reward pays existing credit debt", async () => {
		const ownerId = await user();
		const account = await db.creditAccount.create({
			data: { ownerType: "USER", ownerId, creditDebt: 2n },
		});
		const { day } = await getDailyCheckIn(ownerId, db);
		const claimed = { day, checkedIn: true, streakDays: 1, rewardCredits: 2 };
		expect(await claimDailyCheckIn(ownerId, day, db)).toEqual(claimed);
		expect(await claimDailyCheckIn(ownerId, day, db)).toEqual(claimed);
		expect(await db.creditAccount.findUniqueOrThrow({ where: { id: account.id } })).toMatchObject({
			creditDebt: 0n,
			spendableCredits: 0n,
		});
		expect(await db.creditLot.count({ where: { accountId: account.id } })).toBe(0);
	});
});
