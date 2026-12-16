import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSnapshotReader, runWithDatabaseClient } from "../../client";
import { PrismaClient } from "../../generated/client";
import { countUnreadNotificationsForUser } from "../notifications";
import { createCreditGrant, getCreditInvariantReport } from "./credits";
import { ensureFreeMonthlyCreditGrant } from "./free-plan-credits";
import { readGenerationPreflight } from "./generation-preflight";
import { getImageFundingBalance } from "./image-passes";
import { ensureOneTimeLoginCreditGrant } from "./login-bonus";

const prefix = `login-bonus-test-${crypto.randomUUID()}`;
let client: PrismaClient;

describe("one-time login bonus on disposable PostgreSQL", () => {
	beforeAll(() => {
		if (process.env.DATABASE_URL)
			throw new Error("DATABASE_URL_MUST_BE_UNSET_FOR_LOGIN_BONUS_TEST");
		const target = new URL(process.env.TEST_DATABASE_URL ?? "");
		if (
			!["postgres:", "postgresql:"].includes(target.protocol) ||
			!["127.0.0.1", "localhost"].includes(target.hostname) ||
			!target.pathname.endsWith("_test") ||
			Number(target.port) < 49152 ||
			Number(target.port) > 65535
		)
			throw new Error("DISPOSABLE_LOCAL_LOGIN_BONUS_DATABASE_REQUIRED");
		client = new PrismaClient({ adapter: new PrismaPg({ connectionString: target.toString() }) });
	});
	afterAll(async () => {
		// The complete database is disposable; immutable financial entries remain intact.
		await client?.$disconnect();
	});

	async function user(label: string, isAnonymous = false) {
		const ownerId = `${prefix}-${label}`;
		await client.user.create({
			data: {
				id: ownerId,
				name: label,
				email: `${ownerId}@example.invalid`,
				emailVerified: !isAnonymous,
				isAnonymous,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		return ownerId;
	}

	const preflight = (ownerId: string, loginBonusBelow?: bigint) =>
		readGenerationPreflight(
			{ ownerId, loginBonusBelow, checkDailyCost: false, imagePass: false, now: new Date() },
			client,
		);

	it("only looks for a missing allowance when the amount is short and the country qualifies", async () => {
		const ownerId = await user("missing");
		expect((await preflight(ownerId)).needsLoginBonus).toBe(false);
		expect((await preflight(ownerId, 5n)).needsLoginBonus).toBe(true);
		expect(
			(await getImageFundingBalance(ownerId, client, { checkLoginBonus: true })).needsLoginBonus,
		).toBe(true);
		await ensureOneTimeLoginCreditGrant({ ownerId, receiptChecked: true }, client);
		expect(
			(await getImageFundingBalance(ownerId, client, { checkLoginBonus: true })).needsLoginBonus,
		).toBe(false);
		const current = await preflight(ownerId, 9n);
		expect(current).toMatchObject({ needsLoginBonus: false, spendableCredits: 8n });
		expect(current).not.toHaveProperty("metadata");
		expect((await preflight(ownerId, 8n)).needsLoginBonus).toBe(false);
	});

	it("reads only the owner’s initial counters alongside funding and skips them on later balance reads", async () => {
		const ownerId = await user("editor");
		const other = await user("other");
		const read = () =>
			getImageFundingBalance(ownerId, client, { checkLoginBonus: true, editor: true });
		const purchase = (userId: string) =>
			client.purchase.create({
				data: {
					userId,
					provider: "paypal",
					customerId: "private",
					priceId: "private",
					type: "ONE_TIME",
					productKind: "CREDIT_PACK",
				},
			});
		await purchase(other);
		await client.notification.createMany({
			data: [
				{ userId: other, type: "WELCOME" },
				{ userId: ownerId, type: "APP_UPDATE", read: true },
				{ userId: ownerId, type: "WELCOME" },
			],
		});
		const first = await read();
		expect(first.navigation).toEqual({ unread: 1, hasPurchases: false, hasJobs: false });
		const reader = createSnapshotReader(process.env.TEST_DATABASE_URL!);
		try {
			await runWithDatabaseClient(
				client,
				async () => {
					expect(await countUnreadNotificationsForUser(ownerId)).toBe(1);
					expect(await countUnreadNotificationsForUser("unknown")).toBe(0);
				},
				reader,
			);
		} finally {
			await reader.$disconnect();
		}
		expect(first.needsLoginBonus).toBe(true);
		await purchase(ownerId);
		await client.notification.updateMany({ where: { userId: ownerId }, data: { read: true } });
		expect((await read()).navigation).toEqual({ unread: 0, hasPurchases: true, hasJobs: false });
		expect((await getImageFundingBalance(ownerId, client)).navigation).toBeUndefined();
		expect(await client.creditAccount.count({ where: { ownerId } })).toBe(0);
	});
	it("24 concurrent claims create one eight-credit grant, lot and ledger entry", async () => {
		const ownerId = await user("concurrent");
		const results = await Promise.all(
			Array.from({ length: 24 }, (_, i) =>
				ensureOneTimeLoginCreditGrant(
					i % 2 ? { ownerId, receiptChecked: true } : { ownerId },
					client,
				),
			),
		);
		expect(results.filter(({ status }) => status === "GRANTED")).toHaveLength(1);
		const account = await client.creditAccount.findUniqueOrThrow({
			where: { ownerType_ownerId: { ownerType: "USER", ownerId } },
		});
		expect(account).toMatchObject({ spendableCredits: 8n, reservedCredits: 0n, creditDebt: 0n });
		expect(await client.creditLot.count({ where: { accountId: account.id } })).toBe(1);
		expect(await client.creditLedgerEntry.count({ where: { accountId: account.id } })).toBe(1);
		expect(await getCreditInvariantReport(account.id, client)).toMatchObject({ valid: true });
	});

	it("does not issue monthly credits alongside the one lifetime allowance", async () => {
		const ownerId = await user("monthly");
		const now = new Date();
		await Promise.all([
			ensureFreeMonthlyCreditGrant({ ownerId, amount: 25n, now }, client),
			ensureOneTimeLoginCreditGrant({ ownerId }, client),
		]);
		await ensureOneTimeLoginCreditGrant({ ownerId }, client);
		const account = await client.creditAccount.findUniqueOrThrow({
			where: { ownerType_ownerId: { ownerType: "USER", ownerId } },
		});
		expect(account.spendableCredits).toBe(8n);
		const grants = await client.creditLedgerEntry.findMany({
			where: { accountId: account.id, type: "GRANT" },
		});
		expect(grants).toHaveLength(1);
		expect(grants.map(({ referenceKey }) => referenceKey)).toContain(
			`login-bonus:user:${ownerId}:v1`,
		);
		expect(await getCreditInvariantReport(account.id, client)).toMatchObject({ valid: true });
	});
	it.each([5n, 10n])(
		"preserves an exact historical %s-credit receipt and balance",
		async (amount) => {
			const ownerId = await user(`historical-${amount}`);
			const account = await client.creditAccount.create({ data: { ownerType: "USER", ownerId } });
			const referenceKey = `login-bonus:user:${ownerId}:v1`;
			await createCreditGrant(
				{
					accountId: account.id,
					amount,
					expiresAt: null,
					referenceKey,
					metadata: { program: "one-time-login-bonus-v1" },
				},
				client,
			);
			expect((await preflight(ownerId, amount + 1n)).needsLoginBonus).toBe(false);
			expect(
				(await getImageFundingBalance(ownerId, client, { checkLoginBonus: true })).needsLoginBonus,
			).toBe(false);
			const ledgerBefore = await client.creditLedgerEntry.findMany({
				where: { accountId: account.id },
			});
			await expect(ensureOneTimeLoginCreditGrant({ ownerId }, client)).resolves.toEqual({
				status: "ALREADY_GRANTED",
				referenceKey,
			});
			expect(await client.creditLedgerEntry.findMany({ where: { accountId: account.id } })).toEqual(
				ledgerBefore,
			);
			expect(await getCreditInvariantReport(account.id, client)).toMatchObject({
				valid: true,
				account: { spendable: amount, reserved: 0n, debt: 0n },
			});
		},
	);

	it.each([true, undefined] as const)(
		"rejects anonymous or absent identities when the unlocked read is skipped=%s",
		async (receiptChecked) => {
			const ownerId = await user(`anonymous-${receiptChecked ? "pending" : "unchecked"}`, true);
			await expect(
				ensureOneTimeLoginCreditGrant({ ownerId, receiptChecked }, client),
			).resolves.toEqual({
				status: "ANONYMOUS_USER",
			});
			await expect(
				ensureOneTimeLoginCreditGrant({ ownerId: `${prefix}-absent`, receiptChecked }, client),
			).resolves.toEqual({ status: "USER_NOT_FOUND" });
			expect(await client.creditAccount.count({ where: { ownerType: "USER", ownerId } })).toBe(0);
		},
	);
});
