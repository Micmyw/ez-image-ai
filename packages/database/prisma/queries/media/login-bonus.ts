import { FREE_ACCOUNT_SIGN_IN_CREDITS } from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import { ensureCreditAccountInTransaction } from "./credit-accounts";
import { createCreditGrant, matchesCreditGrantReceipt } from "./credits";
import type { LedgerReplayRow } from "./idempotency";
import {
	runReadCommitted,
	runSerializable,
	type MediaDatabaseClient,
	type MediaTransactionClient,
} from "./types";

const LOGIN_BONUS_CREDITS = BigInt(FREE_ACCOUNT_SIGN_IN_CREDITS);
const ISSUED_AMOUNTS = [LOGIN_BONUS_CREDITS, 5n, 10n];
const metadata = { program: "one-time-login-bonus-v1" };

export type OneTimeLoginCreditGrantResult =
	| { status: "USER_NOT_FOUND" | "ANONYMOUS_USER" }
	| { status: "GRANTED" | "ALREADY_GRANTED"; referenceKey: string };

export function loginBonusReferenceKey(ownerId: string) {
	return `login-bonus:user:${ownerId}:v1`;
}

// Both the balance and preflight queries name their one-row aggregate "credits".
// The threshold is a one-time filter, so a funded generation skips the ledger lookup.
export function loginBonusReceiptJoin(ownerId: string, below?: bigint) {
	return Prisma.sql`LEFT JOIN LATERAL (
		SELECT e.id, e."referenceKey", e.type::text, e."accountId", e."reservationId",
			e."lotId", e.amount, e.metadata
		FROM credit_ledger_entry e
		WHERE e."referenceKey"=${loginBonusReferenceKey(ownerId)} AND e."accountId"=credits."ownerAccountId"
			${below === undefined ? Prisma.empty : Prisma.sql`AND credits."spendableCredits" < ${below}`}
		LIMIT 1
	) receipt ON true`;
}

// Debt repayment may leave a zero ledger result. Check both the immutable
// command and the actual result, including the historical benefit amounts.
export function matchesLoginBonusReceipt(row: LedgerReplayRow, ownerId: string) {
	const command = (row.metadata as { command?: { amount?: unknown } } | null)?.command;
	const amount = ISSUED_AMOUNTS.find((value) => value.toString() === command?.amount);
	return (
		amount !== undefined &&
		matchesCreditGrantReceipt(row, {
			amount,
			expiresAt: null,
			referenceKey: loginBonusReferenceKey(ownerId),
			metadata,
		})
	);
}

/** Lifetime identity is independent of sessions, subscription and monthly free grants. */
export async function ensureOneTimeLoginCreditGrant(
	input: { ownerId: string; receiptChecked?: true },
	client: MediaTransactionClient,
): Promise<OneTimeLoginCreditGrantResult> {
	const referenceKey = loginBonusReferenceKey(input.ownerId);
	const grant = {
		amount: LOGIN_BONUS_CREDITS,
		expiresAt: null,
		referenceKey,
		metadata,
	};
	// One owner-scoped read for all issuance amounts. A missing or mismatched
	// receipt still goes through the grant lock and the ledger's conflict checks.
	const readStatus = async (
		database: MediaDatabaseClient,
	): Promise<OneTimeLoginCreditGrantResult | null> => {
		const [row] = await database.$queryRaw<
			Array<{ isAnonymous: boolean } & (LedgerReplayRow | { id: null })>
		>`
			SELECT u."isAnonymous", e.id, e."referenceKey", e.type::text, e."accountId",
			       e."reservationId", e."lotId", e.amount, e.metadata
			FROM "user" u
			LEFT JOIN credit_account a ON a."ownerType"='USER' AND a."ownerId"=u.id
			LEFT JOIN credit_ledger_entry e ON e."referenceKey"=${referenceKey} AND e."accountId"=a.id
			WHERE u.id=${input.ownerId}`;
		if (!row) return { status: "USER_NOT_FOUND" };
		if (row.isAnonymous) return { status: "ANONYMOUS_USER" };
		if (row.id === null) return null;
		return matchesLoginBonusReceipt(row, input.ownerId)
			? { status: "ALREADY_GRANTED", referenceKey }
			: null;
	};
	// A prior read can save only the unlocked probe. Never skip the locked recheck.
	if (!input.receiptChecked) {
		const existing = await readStatus(client);
		if (existing) return existing;
	}
	// Enable only after every account creator has the atomic helper and older
	// writers have drained. The immutable receipt fast path needs no rollout flag.
	const transaction =
		process.env.MEDIA_LOGIN_BONUS_READ_COMMITTED_ENABLED === "true"
			? runReadCommitted
			: runSerializable;
	return transaction(client, async (tx) => {
		// Keep the existing lifetime lock before any account/lot lock. After rollout,
		// RC reads after waiting see the winner without cross-user SSI predicates.
		await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${referenceKey}, 0))::text AS "locked"`;
		const winner = await readStatus(tx);
		if (winner) return winner;

		const account = await ensureCreditAccountInTransaction(
			{ ownerType: "USER", ownerId: input.ownerId },
			tx,
		);
		// The shared grant command still locks account -> lots and atomically
		// writes expiry/debt, balances, account.version and immutable ledger rows.
		// That real account write also fences older Serializable account writers.
		await createCreditGrant({ accountId: account.id, ...grant }, tx);
		return { status: "GRANTED", referenceKey };
	});
}
