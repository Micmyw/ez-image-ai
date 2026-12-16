import { randomUUID } from "node:crypto";

import { Prisma } from "#prisma-runtime-client";

import type { CreditReservation } from "../../generated/client";
import {
	assertCreditLedgerReplay,
	createCreditLedgerMetadata,
	type CreditCommand,
	type LedgerReplayRow,
	IdempotencyConflictError,
	readCreditDeltas,
	resolveCreditLedgerUniqueRace,
	throwReservationReplayConflict,
} from "./idempotency";
import { debitedPurchaseSql, findPaidFundedCreditLotIds } from "./paid-credit-funding";
import type {
	CreditGrantInput,
	CreditMutationInput,
	CreditRefundInput,
	MediaDatabaseClient,
	MediaTransactionClient,
	ReserveCreditsInput,
	SerializableExecutionOptions,
} from "./types";
import {
	getMediaDatabaseClient,
	isDatabaseUniqueConflict,
	runSerializable,
	ModelTransactionRequired,
	type MediaMutation,
} from "./types";

interface LockedLot {
	id: string;
	remainingAmount: bigint;
	expiredUnrefundedAmount: bigint;
	grantReferenceKey: string;
	expiresAt: Date | null;
}

interface LockedAllocation {
	id: string;
	lotId: string;
	amount: bigint;
	settledAmount: bigint;
	releasedAmount: bigint;
	revokedAmount: bigint;
	revokedSettledAmount: bigint;
	revokedReleasedAmount: bigint;
}

async function lockAccount(tx: Prisma.TransactionClient, accountId: string) {
	const rows = await tx.$queryRaw<
		Array<{ id: string; spendableCredits: bigint; reservedCredits: bigint; creditDebt: bigint }>
	>`SELECT "id", "spendableCredits", "reservedCredits", "creditDebt"
	  FROM "credit_account" WHERE "id" = ${accountId} FOR UPDATE`;
	const account = rows[0];
	if (!account) throw new Error("Credit account not found");
	return account;
}

// The account row serializes all changes. Closed lots cannot expire or be
// allocated again. A refund also needs the exact grant even if fully spent.
async function lockOpenLots(tx: MediaMutation, accountId: string, refundedGrant?: string) {
	return tx.$queryRaw<LockedLot[]>`
		SELECT "id", "remainingAmount", "expiredUnrefundedAmount", "grantReferenceKey", "expiresAt"
		FROM "credit_lot"
		WHERE "accountId" = ${accountId} AND
			("remainingAmount" <> 0 OR "reservedAmount" <> 0 OR "grantReferenceKey" = ${refundedGrant ?? null}::text)
		ORDER BY "expiresAt" ASC NULLS LAST, "createdAt" ASC, "id" ASC
		FOR UPDATE`;
}

async function lockMatchingActiveAllocations(
	tx: Prisma.TransactionClient,
	accountId: string,
	lotIds: string[],
) {
	if (lotIds.length === 0) return [];
	return tx.$queryRaw<LockedAllocation[]>`
		SELECT allocation."id", allocation."lotId", allocation."amount",
		       allocation."settledAmount", allocation."releasedAmount", allocation."revokedAmount",
		       allocation."revokedSettledAmount", allocation."revokedReleasedAmount"
		FROM "credit_reservation" reservation
		JOIN "credit_reservation_allocation" allocation
		  ON allocation."reservationId" = reservation."id"
		JOIN "credit_lot" lot ON lot."id" = allocation."lotId"
		WHERE reservation."accountId" = ${accountId}
		  AND reservation."status" = 'ACTIVE'
		  AND allocation."lotId" IN (${Prisma.join(lotIds)})
		ORDER BY reservation."createdAt" ASC, reservation."id" ASC,
		         lot."expiresAt" ASC NULLS LAST, lot."createdAt" ASC, lot."id" ASC
		FOR UPDATE OF reservation, allocation`;
}

function createGrantCommand(input: CreditGrantInput): CreditCommand {
	return {
		kind: "GRANT",
		accountId: input.accountId,
		amount: input.amount.toString(),
		expiresAt: input.expiresAt?.toISOString() ?? null,
		metadata: input.metadata ?? {},
	};
}

/** Read immutable command identity only; this does not establish spendable balance. */
export async function hasMatchingCreditGrant(
	input: Omit<CreditGrantInput, "accountId"> & { ownerType: "USER"; ownerId: string },
	client: MediaDatabaseClient,
): Promise<boolean> {
	const entry = await client.creditLedgerEntry.findUnique({
		where: { referenceKey: input.referenceKey },
		include: { account: { select: { ownerType: true, ownerId: true } } },
	});
	return (
		!!entry &&
		entry.account.ownerType === input.ownerType &&
		entry.account.ownerId === input.ownerId &&
		matchesCreditGrantReceipt(entry, input)
	);
}

export function matchesCreditGrantReceipt(
	entry: LedgerReplayRow,
	input: Omit<CreditGrantInput, "accountId">,
): boolean {
	if (!entry.metadata || typeof entry.metadata !== "object" || Array.isArray(entry.metadata))
		return false;
	try {
		assertCreditLedgerReplay(entry, {
			type: "GRANT",
			accountId: entry.accountId,
			referenceKey: input.referenceKey,
			command: createGrantCommand({ ...input, accountId: entry.accountId }),
		});
		return true;
	} catch (error) {
		if (error instanceof IdempotencyConflictError) return false;
		throw error;
	}
}

function createRefundCommand(input: CreditRefundInput): CreditCommand {
	return {
		kind: "REFUND",
		accountId: input.accountId,
		amount: input.amount.toString(),
		grantReferenceKey: input.grantReferenceKey,
		metadata: input.metadata ?? {},
	};
}

function createReserveCommand(input: ReserveCreditsInput): CreditCommand {
	return {
		kind: "RESERVE",
		accountId: input.accountId,
		amount: input.amount.toString(),
		jobId: input.jobId,
		...(input.paidFundingPolicy
			? {
					metadata: {
						paidFundingPolicy: {
							minimumUsdMicrosPerCredit:
								input.paidFundingPolicy.minimumUsdMicrosPerCredit.toString(),
						},
					},
				}
			: {}),
	};
}

function createExpireCommand(input: { accountId: string; amount: bigint }): CreditCommand {
	return { kind: "EXPIRE", accountId: input.accountId, amount: input.amount.toString() };
}

function createFinalizeCommand(
	kind: "SETTLE" | "RELEASE",
	input: CreditMutationInput,
	accountId: string,
): CreditCommand {
	return {
		kind,
		accountId,
		amount: input.amount.toString(),
		reservationId: input.reservationId,
	};
}

function readExpiredUnrefundedRefunded(metadata: Prisma.JsonValue): bigint {
	const value = (metadata as { expiredUnrefundedRefunded?: unknown }).expiredUnrefundedRefunded;
	if (typeof value !== "string" || !/^\d+$/.test(value)) return 0n;
	return BigInt(value);
}

function readExpiredReleased(metadata: Prisma.JsonValue): bigint {
	const value = (metadata as { expiredAmount?: unknown }).expiredAmount;
	if (typeof value !== "string" || !/^\d+$/.test(value)) return 0n;
	return BigInt(value);
}

function requiresExpiry(lot: LockedLot, now: Date) {
	return lot.expiresAt !== null && lot.expiresAt <= now && lot.remainingAmount !== 0n;
}

async function materializeExpiredLots(
	tx: MediaMutation,
	input: { accountId: string; lots: LockedLot[]; now: Date },
) {
	if (!input.lots.some((lot) => requiresExpiry(lot, input.now))) return 0n;
	if (!("creditLedgerEntry" in tx)) throw new ModelTransactionRequired();
	let expired = 0n;
	for (const lot of input.lots) {
		if (!requiresExpiry(lot, input.now)) continue;
		const referenceKey = `credit-lot:${lot.id}:expiry`;
		const command = createExpireCommand({
			accountId: input.accountId,
			amount: lot.remainingAmount,
		});
		const replay = await tx.creditLedgerEntry.findUnique({ where: { referenceKey } });
		if (replay) {
			assertCreditLedgerReplay(replay, {
				type: "EXPIRE",
				accountId: input.accountId,
				referenceKey,
				command,
			});
			throw new IdempotencyConflictError("expired lot retains spendable credits");
		}
		await tx.creditLot.update({
			select: { id: true },
			where: { id: lot.id },
			data: {
				remainingAmount: 0n,
				expiredUnrefundedAmount: { increment: lot.remainingAmount },
			},
		});
		await tx.creditLedgerEntry.create({
			select: { id: true },
			data: {
				accountId: input.accountId,
				lotId: lot.id,
				type: "EXPIRE",
				amount: lot.remainingAmount,
				referenceKey,
				metadata: createCreditLedgerMetadata(
					command,
					{ ledgerAmount: lot.remainingAmount, lotId: lot.id },
					{ spendable: -lot.remainingAmount },
				),
			},
		});
		expired += lot.remainingAmount;
		lot.expiredUnrefundedAmount += lot.remainingAmount;
		lot.remainingAmount = 0n;
	}
	if (expired > 0n) {
		await tx.creditAccount.update({
			select: { id: true },
			where: { id: input.accountId },
			data: { spendableCredits: { decrement: expired }, version: { increment: 1 } },
		});
	}
	return expired;
}

/** A new trial account can only contain the single sponsored lot. Grant and
 * reserve it atomically, writing the same two immutable ledger commands as
 * regular accounts. No account with pre-existing funds or debt enters this path. */
export async function reserveSponsoredGuestCredits(
	input: {
		ownerId: string;
		trialId: string;
		jobId: string;
		promotionPeriod: string;
		amount: bigint;
		expiresAt: Date;
	},
	tx: MediaMutation,
) {
	const { ownerId, trialId, jobId, promotionPeriod, amount, expiresAt } = input;
	if (amount <= 0n) throw new Error("GUEST_PRICE_CHANGED");
	const accountId = randomUUID();
	const lotId = randomUUID();
	const grant = {
		amount,
		referenceKey: `guest-trial:${trialId}:grant`,
		expiresAt,
		metadata: { guestTrialId: trialId, promotionPeriod },
	};
	const reserve = { amount, jobId, referenceKey: `job:${jobId}:reserve` };
	const grantMetadata = createCreditLedgerMetadata(
		createGrantCommand({ ...grant, accountId }),
		{ ledgerAmount: amount, lotId },
		{ spendable: amount },
	);
	const reserveMetadata = createCreditLedgerMetadata(
		createReserveCommand({ ...reserve, accountId }),
		{ ledgerAmount: amount },
		{ spendable: -amount, reserved: amount },
	);
	const [written] = await tx.$queryRaw<Array<{ now: Date }>>`
		WITH account AS (
			INSERT INTO credit_account (id,"ownerType","ownerId","reservedCredits",version,"updatedAt")
			SELECT ${accountId},'USER',${ownerId},${amount},2,clock_timestamp()
			WHERE ${expiresAt}::timestamptz>clock_timestamp()
			ON CONFLICT ("ownerType","ownerId") DO NOTHING RETURNING id
		), lot AS (
			INSERT INTO credit_lot (id,"accountId","grantReferenceKey","grantedAmount","remainingAmount","reservedAmount","expiresAt")
			SELECT ${lotId},id,${grant.referenceKey},${amount},0,${amount},${expiresAt} FROM account RETURNING id,"accountId"
		), reservation AS (
			INSERT INTO credit_reservation (id,"accountId","jobId",amount,"updatedAt")
			SELECT gen_random_uuid()::text,id,${jobId},${amount},clock_timestamp() FROM account RETURNING id,"accountId"
		), allocation AS (
			INSERT INTO credit_reservation_allocation (id,"reservationId","lotId",amount)
			SELECT gen_random_uuid()::text,r.id,l.id,${amount} FROM reservation r JOIN lot l USING ("accountId")
			RETURNING "reservationId","lotId"
		), granted AS (
			INSERT INTO credit_ledger_entry (id,"accountId","lotId",type,amount,"referenceKey",metadata)
			SELECT gen_random_uuid()::text,${accountId},"lotId",'GRANT',${amount},${grant.referenceKey},${JSON.stringify(grantMetadata)}::jsonb
			FROM allocation RETURNING "lotId"
		)
		INSERT INTO credit_ledger_entry (id,"accountId","reservationId",type,amount,"referenceKey",metadata)
		SELECT gen_random_uuid()::text,${accountId},"reservationId",'RESERVE',${amount},${reserve.referenceKey},${JSON.stringify(reserveMetadata)}::jsonb
		FROM allocation JOIN granted USING ("lotId") RETURNING clock_timestamp() AS now`;
	if (written) return written.now;
	if (!("creditAccount" in tx)) throw new ModelTransactionRequired();
	// A separately funded account must follow normal debt, expiry, lot ordering
	// and row locks. The unique insert above waits for any concurrent creator.
	const [account] = await tx.$queryRaw<Array<{ id: string }>>`
		SELECT id FROM credit_account WHERE "ownerType"='USER' AND "ownerId"=${ownerId} AND ${expiresAt}::timestamptz>clock_timestamp()`;
	if (!account) throw new Error("GUEST_INPUT_UNAVAILABLE");
	await createCreditGrant({ ...grant, accountId: account.id }, tx);
	await reserveCreditsInTransaction({ ...reserve, accountId: account.id }, tx);
	const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
	if (!clock) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
	return clock.now;
}

export async function reserveCreditsInTransaction(
	input: ReserveCreditsInput,
	tx: Prisma.TransactionClient,
) {
	if (input.amount <= 0n) throw new Error("Reservation amount must be positive");
	const replay = await tx.creditReservation.findUnique({ where: { jobId: input.jobId } });
	if (replay) {
		const ledger = await tx.creditLedgerEntry.findFirst({
			where: { reservationId: replay.id, type: "RESERVE" },
		});
		if (!ledger) throwReservationReplayConflict("reservation is missing its reserve ledger entry");
		assertCreditLedgerReplay(ledger, {
			type: "RESERVE",
			accountId: input.accountId,
			reservationId: replay.id,
			referenceKey: input.referenceKey,
			command: createReserveCommand(input),
		});
		if (replay.accountId !== input.accountId || replay.amount !== input.amount) {
			throwReservationReplayConflict("job was already reserved with different parameters");
		}
		return replay;
	}
	if (await tx.creditLedgerEntry.findUnique({ where: { referenceKey: input.referenceKey } })) {
		throwReservationReplayConflict("reference key was already used by a different command");
	}

	return (await reserveLockedCredits(input, await lockAccount(tx, input.accountId), tx))
		.reservation;
}

/** Only called after inserting the job in this transaction. The owner and amount
 * come from that row. A duplicate job or ledger key aborts the entire admission. */
export async function reserveNewImageJobCredits(
	jobId: string,
	tx: MediaMutation,
	subscribed: boolean,
) {
	// Locate by the new job's primary key. Filtering on RESERVED can make
	// PostgreSQL read the shared status index and conflict with unrelated jobs.
	const [account] = await tx.$queryRaw<
		Array<{
			id: string;
			spendableCredits: bigint;
			creditDebt: bigint;
			amount: bigint;
			eligible: boolean;
		}>
	>`
		SELECT a.id, a."spendableCredits", a."creditDebt", j."creditsReserved" AS amount,
			j."fundingSource"='CREDITS' AND j."executionEngine"='legacy'
			AND j.status='RESERVED' AND j.version=0 AND j."creditsReserved">0 AS eligible
		FROM generation_job j JOIN credit_account a USING ("ownerType","ownerId")
		WHERE j.id=${jobId} FOR UPDATE OF a`;
	if (!account) throw new Error("Credit account not found");
	if (!account.eligible) throw new Error("GENERATION_FUNDING_CONFLICT");
	const { reservation, free, balance } = await reserveLockedCredits(
		{
			accountId: account.id,
			jobId,
			amount: account.amount,
			referenceKey: `job:${jobId}:reserve`,
			paceFreeGeneration: true,
		},
		account,
		tx,
	);
	// Spending a purchased lot without a subscription may remove paid model
	// access. In that case the editor must reload the full eligibility view.
	return { ...reservation, creditUpdate: free || subscribed ? balance : undefined };
}

async function reserveLockedCredits(
	input: ReserveCreditsInput,
	account: { spendableCredits: bigint; creditDebt: bigint },
	tx: MediaMutation,
) {
	if (account.creditDebt > 0n) throw new Error("CREDIT_DEBT_OUTSTANDING");
	const lots = await lockOpenLots(tx, input.accountId);
	const now = new Date();
	const expired = await materializeExpiredLots(tx, { accountId: input.accountId, lots, now });
	if (account.spendableCredits - expired < input.amount) throw new Error("INSUFFICIENT_CREDITS");
	const eligibleLots = input.paidFundingPolicy
		? await findPaidFundedCreditLotIds(input.accountId, input.paidFundingPolicy, tx)
		: null;
	if (
		eligibleLots &&
		lots.reduce(
			(total, lot) =>
				total +
				(eligibleLots.has(lot.id) && (!lot.expiresAt || lot.expiresAt > now)
					? lot.remainingAmount
					: 0n),
			0n,
		) < input.amount
	)
		throw new Error("INSUFFICIENT_PAID_CREDITS");

	let unallocated = input.amount;
	const allocations: Array<{ lotId: string; amount: bigint }> = [];
	for (const lot of lots) {
		if (unallocated === 0n) break;
		if (lot.expiresAt && lot.expiresAt <= now) continue;
		if (eligibleLots && !eligibleLots.has(lot.id)) continue;
		const amount = lot.remainingAmount < unallocated ? lot.remainingAmount : unallocated;
		if (amount === 0n) continue;
		allocations.push({ lotId: lot.id, amount });
		unallocated -= amount;
	}
	if (unallocated !== 0n) throw new Error("INSUFFICIENT_CREDITS");
	const lotIds = allocations.map(({ lotId }) => lotId);
	const pace = input.paceFreeGeneration === true && !eligibleLots;
	const metadata = createCreditLedgerMetadata(
		createReserveCommand(input),
		{ ledgerAmount: input.amount },
		{ spendable: -input.amount, reserved: input.amount },
	);
	// The account and its lots are already locked in expiry order. Post all
	// allocations together, verifying that their sum backs the entire reservation.
	const [result] = await tx.$queryRaw<
		Array<
			CreditReservation & {
				free: boolean;
				spendableCredits: bigint;
				reservedCredits: bigint;
				version: number;
			}
		>
	>`
		WITH debited AS (
			UPDATE credit_lot l SET "remainingAmount"=l."remainingAmount"-p.amount,
				"reservedAmount"=l."reservedAmount"+p.amount
			FROM unnest(${lotIds}::text[],${allocations.map(({ amount }) => amount)}::bigint[]) p(id,amount)
			WHERE l.id=p.id AND l."accountId"=${input.accountId} AND l."remainingAmount">=p.amount
			RETURNING l.id,l."accountId",l."grantReferenceKey",p.amount
		), balance AS (
			UPDATE credit_account SET "spendableCredits"="spendableCredits"-${input.amount},
				"reservedCredits"="reservedCredits"+${input.amount},version=version+1,"updatedAt"=clock_timestamp(),
				"freeGenerationCount"="freeGenerationCount"+funding.free::int
			FROM (SELECT ${pace ? Prisma.sql`NOT ${debitedPurchaseSql}` : Prisma.sql`false`} AS free) funding
			WHERE id=${input.accountId} AND "creditDebt"=0 AND "spendableCredits">=${input.amount}
				AND (SELECT sum(amount) FROM debited)=${input.amount}
			RETURNING id,"freeGenerationCount",funding.free,"spendableCredits","reservedCredits",version
		), reservation AS (
			INSERT INTO credit_reservation (id,"accountId","jobId",amount,"updatedAt")
			SELECT gen_random_uuid()::text,id,${input.jobId},${input.amount},clock_timestamp() FROM balance
			RETURNING *
		), allocated AS (
			INSERT INTO credit_reservation_allocation (id,"reservationId","lotId",amount)
			SELECT gen_random_uuid()::text,r.id,d.id,d.amount FROM reservation r CROSS JOIN debited d
			RETURNING amount
		), ledger AS (
			INSERT INTO credit_ledger_entry (id,"accountId","reservationId",type,amount,"referenceKey",metadata)
			SELECT gen_random_uuid()::text,b.id,r.id,'RESERVE',r.amount,${input.referenceKey},
				${JSON.stringify(metadata)}::jsonb || CASE WHEN b.free
					THEN jsonb_build_object('freeGenerationNumber',b."freeGenerationCount") ELSE '{}'::jsonb END
			FROM reservation r JOIN balance b ON b.id=r."accountId"
			WHERE (SELECT sum(amount) FROM allocated)=r.amount
			RETURNING "reservationId"
		)
		${
			pace
				? Prisma.sql`, delayed AS (
			UPDATE generation_job SET "dispatchEligibleAt"=clock_timestamp() +
				(b."freeGenerationCount"-1) * interval '10 seconds'
			FROM balance b WHERE generation_job.id=${input.jobId} AND b.free AND b."freeGenerationCount">1
		)`
				: Prisma.empty
		}
		SELECT r.id,r."accountId",r."jobId",r.amount,r."settledAmount",r."releasedAmount",
			r.status::text,r."createdAt",r."updatedAt",b.free,b."spendableCredits",b."reservedCredits",b.version
		FROM reservation r JOIN ledger l ON l."reservationId"=r.id
		JOIN balance b ON b.id=r."accountId"`;
	if (!result) throw new Error("RESERVATION_WRITE_INCOMPLETE");
	const { free, spendableCredits, reservedCredits, version, ...reservation } = result;
	return { reservation, free, balance: { spendableCredits, reservedCredits, version } };
}

export async function reserveCredits(input: ReserveCreditsInput, client: MediaTransactionClient) {
	const command = createReserveCommand(input);
	try {
		return await runSerializable(client, (tx) => reserveCreditsInTransaction(input, tx));
	} catch (error) {
		if (!isDatabaseUniqueConflict(error)) throw error;
		const winner = await client.creditReservation.findUnique({ where: { jobId: input.jobId } });
		if (!winner) {
			return resolveCreditLedgerUniqueRace(
				error,
				{
					referenceKey: input.referenceKey,
					type: "RESERVE",
					accountId: input.accountId,
					command,
					resolveResult: async (ledger) => {
						if (!ledger.reservationId) {
							throwReservationReplayConflict("reserve ledger is missing its reservation");
						}
						return client.creditReservation.findUniqueOrThrow({
							where: { id: ledger.reservationId },
						});
					},
				},
				client,
			);
		}
		const ledger = await client.creditLedgerEntry.findFirst({
			where: { reservationId: winner.id, type: "RESERVE" },
		});
		if (!ledger) throw error;
		assertCreditLedgerReplay(ledger, {
			type: "RESERVE",
			accountId: input.accountId,
			reservationId: winner.id,
			referenceKey: input.referenceKey,
			command,
		});
		return winner;
	}
}

export async function expireCreditLots(
	input: { accountId: string; now?: Date },
	client: MediaTransactionClient,
) {
	return runSerializable(client, (tx) => expireCreditLotsInTransaction(input, tx));
}

export async function expireCreditLotsInTransaction(
	input: { accountId: string; now?: Date },
	tx: Prisma.TransactionClient,
) {
	await lockAccount(tx, input.accountId);
	const lots = await lockOpenLots(tx, input.accountId);
	return materializeExpiredLots(tx, {
		accountId: input.accountId,
		lots,
		now: input.now ?? new Date(),
	});
}

async function finalizeReservation(
	mode: "settle" | "release",
	input: CreditMutationInput,
	tx: MediaMutation,
) {
	if (input.amount < 0n) throw new Error("Credit amount cannot be negative");
	const type = mode === "settle" ? "SETTLE" : "RELEASE";
	// Lock account before lots, then the reservation and its allocations.
	const [snapshot] = await tx.$queryRaw<Array<{ accountId: string }>>`
		SELECT account."id" AS "accountId" FROM "credit_account" account
		JOIN "credit_reservation" reservation ON reservation."accountId" = account."id"
		WHERE reservation."id" = ${input.reservationId}
		FOR UPDATE OF account`;
	if (!snapshot) throw new Error("Credit reservation not found");
	const lots = await lockOpenLots(tx, snapshot.accountId);
	const [locked] = await tx.$queryRaw<CreditReservation[]>`
		SELECT id,"accountId","jobId",amount,"settledAmount","releasedAmount",status::text,"createdAt","updatedAt"
		FROM credit_reservation WHERE id=${input.reservationId} FOR UPDATE`;
	if (!locked || locked.accountId !== snapshot.accountId)
		throw new Error("Credit reservation not found");
	const command = createFinalizeCommand(type, input, locked.accountId);
	// A posted finalization also closes its reservation in that transaction.
	// Validate replays here. For ACTIVE rows a duplicate key aborts the whole
	// write at the unique index, without a speculative read of an absent key.
	if (locked.status !== "ACTIVE") {
		const [entry] = await tx.$queryRaw<LedgerReplayRow[]>`
			SELECT id,"referenceKey",type::text,"accountId","reservationId","lotId",amount,metadata
			FROM credit_ledger_entry WHERE "referenceKey"=${input.referenceKey}`;
		if (!entry)
			throw new IdempotencyConflictError("reservation was already finalized by another command");
		assertCreditLedgerReplay(entry, {
			type,
			accountId: locked.accountId,
			reservationId: locked.id,
			command,
		});
		return locked;
	}
	const now = new Date();
	await materializeExpiredLots(tx, { accountId: snapshot.accountId, lots, now });

	const allocations = await tx.$queryRaw<
		Array<LockedAllocation & { expiresAt: Date | null }>
	>`SELECT allocation."id", allocation."lotId", allocation."amount",
		          allocation."settledAmount", allocation."releasedAmount", allocation."revokedAmount",
		          lot."expiresAt" AS "expiresAt", allocation."revokedSettledAmount", allocation."revokedReleasedAmount"
	  FROM "credit_reservation_allocation" allocation
	  JOIN "credit_lot" lot ON lot."id" = allocation."lotId"
	  WHERE allocation."reservationId" = ${input.reservationId}
	  ORDER BY lot."expiresAt" ASC NULLS LAST, lot."createdAt" ASC, lot."id" ASC
	  FOR UPDATE OF allocation`;
	const available = locked.amount - locked.settledAmount - locked.releasedAmount;
	const settleAmount = mode === "settle" ? input.amount : 0n;
	if (settleAmount > available) throw new Error("Settlement exceeds reserved credits");
	const releaseAmount = available - settleAmount;
	let settleRemaining = settleAmount;
	let spendableReleased = 0n;
	let revokedSettled = 0n;
	let revokedReleased = 0n;
	let expiredReleased = 0n;

	const changes = [];
	for (const allocation of allocations) {
		const unresolved = allocation.amount - allocation.settledAmount - allocation.releasedAmount;
		const unresolvedRevoked =
			allocation.revokedAmount - allocation.revokedSettledAmount - allocation.revokedReleasedAmount;
		const unrevokedUnresolved = unresolved - unresolvedRevoked;
		if (unresolvedRevoked < 0n || unrevokedUnresolved < 0n)
			throw new Error("Settlement allocation is inconsistent");
		const settledUnrevoked =
			unrevokedUnresolved < settleRemaining ? unrevokedUnresolved : settleRemaining;
		settleRemaining -= settledUnrevoked;
		const settledRevoked =
			unresolvedRevoked < settleRemaining ? unresolvedRevoked : settleRemaining;
		settleRemaining -= settledRevoked;
		const settled = settledUnrevoked + settledRevoked;
		const released = unresolved - settled;
		const releasedRevoked = unresolvedRevoked - settledRevoked;
		const refundableRelease = released - releasedRevoked;
		const restorable = allocation.expiresAt && allocation.expiresAt <= now ? 0n : refundableRelease;
		const expiredUnrefunded = refundableRelease - restorable;
		changes.push({
			id: allocation.id,
			settled: settled.toString(),
			released: released.toString(),
			settledRevoked: settledRevoked.toString(),
			releasedRevoked: releasedRevoked.toString(),
			restorable: restorable.toString(),
			expired: expiredUnrefunded.toString(),
		});
		spendableReleased += restorable;
		revokedSettled += settledRevoked;
		revokedReleased += releasedRevoked;
		expiredReleased += expiredUnrefunded;
	}
	if (settleRemaining !== 0n) throw new Error("Settlement allocation is inconsistent");

	const entries: Array<{
		referenceKey: string;
		type: "SETTLE" | "RELEASE" | "DEBT_INCURRED";
		amount: string;
		metadata: Prisma.InputJsonObject;
	}> = [];
	if (mode === "settle") {
		entries.push({
			type: "SETTLE",
			referenceKey: input.referenceKey,
			amount: settleAmount.toString(),
			metadata: createCreditLedgerMetadata(
				command,
				{ ledgerAmount: settleAmount },
				{ reserved: -settleAmount },
				{ revokedAmount: revokedSettled.toString() },
			),
		});
		if (revokedSettled > 0n)
			entries.push({
				type: "DEBT_INCURRED",
				referenceKey: `${input.referenceKey}:debt-incurred`,
				amount: revokedSettled.toString(),
				metadata: createCreditLedgerMetadata(
					command,
					{ ledgerAmount: revokedSettled },
					{ debt: revokedSettled },
					{ revokedSettledAmount: revokedSettled.toString() },
				),
			});
	}
	if (mode === "release" || releaseAmount > 0n)
		entries.push({
			type: "RELEASE",
			referenceKey: mode === "release" ? input.referenceKey : `${input.referenceKey}:release`,
			amount: releaseAmount.toString(),
			metadata: createCreditLedgerMetadata(
				command,
				{ ledgerAmount: releaseAmount },
				{ spendable: spendableReleased, reserved: -releaseAmount },
				{
					revokedAmount: revokedReleased.toString(),
					expiredAmount: expiredReleased.toString(),
				},
			),
		});
	// One allocation per (reservation, lot). Use the locked rows' lot IDs, never
	// caller-supplied IDs. All decimal strings are cast directly to bigint.
	const [reservation] = await tx.$queryRaw<CreditReservation[]>`
		WITH adjusted AS (
			UPDATE credit_reservation_allocation a SET
				"settledAmount"=a."settledAmount"+d.settled,
				"releasedAmount"=a."releasedAmount"+d.released,
				"revokedSettledAmount"=a."revokedSettledAmount"+d."settledRevoked",
				"revokedReleasedAmount"=a."revokedReleasedAmount"+d."releasedRevoked"
			FROM jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) AS d(
				id text, settled bigint, released bigint, "settledRevoked" bigint,
				"releasedRevoked" bigint, restorable bigint, expired bigint)
			WHERE a.id=d.id AND a."reservationId"=${locked.id}
				AND a.amount=a."settledAmount"+a."releasedAmount"+d.settled+d.released
			RETURNING a."lotId",d.settled+d.released AS used,d.restorable,d.expired
		), lots AS (
			UPDATE credit_lot l SET "reservedAmount"=l."reservedAmount"-d.used,
				"remainingAmount"=l."remainingAmount"+d.restorable,
				"expiredUnrefundedAmount"=l."expiredUnrefundedAmount"+d.expired
			FROM adjusted d WHERE l.id=d."lotId" AND l."accountId"=${locked.accountId}
				AND l."reservedAmount">=d.used
			RETURNING d.used
		), finalized AS (
			UPDATE credit_reservation SET status=${mode === "settle" ? Prisma.sql`'SETTLED'` : Prisma.sql`'RELEASED'`},
				"settledAmount"="settledAmount"+${settleAmount},"releasedAmount"="releasedAmount"+${releaseAmount},
				"updatedAt"=clock_timestamp()
			WHERE id=${locked.id} AND status='ACTIVE'
				AND (SELECT count(*)=${changes.length} AND sum(used)=${available} FROM lots)
			RETURNING *
		), balance AS (
			UPDATE credit_account c SET "reservedCredits"=c."reservedCredits"-${available},
				"spendableCredits"=c."spendableCredits"+${spendableReleased},"creditDebt"=c."creditDebt"+${revokedSettled},
				version=c.version+1,"updatedAt"=clock_timestamp()
			FROM finalized r WHERE c.id=r."accountId" AND c."reservedCredits">=${available}
			RETURNING c.id,r.id AS "reservationId"
		), posted AS (
			INSERT INTO credit_ledger_entry (id,"accountId","reservationId",type,amount,"referenceKey",metadata)
			SELECT gen_random_uuid()::text,b.id,b."reservationId",e.type,e.amount,e."referenceKey",e.metadata
			FROM balance b CROSS JOIN jsonb_populate_recordset(NULL::credit_ledger_entry,${JSON.stringify(entries)}::jsonb) e
			RETURNING id
		)
		SELECT id,"accountId","jobId",amount,"settledAmount","releasedAmount",status::text,"createdAt","updatedAt"
		FROM finalized WHERE (SELECT count(*) FROM posted)=${entries.length}`;
	if (!reservation) throw new Error("SETTLEMENT_WRITE_INCOMPLETE");
	return reservation;
}

export async function settleCredits(input: CreditMutationInput, client: MediaTransactionClient) {
	return finalizeCreditsWithReplay("settle", input, client);
}

/**
 * Finalize a reservation inside an existing transaction.
 *
 * Callers use this when the credit mutation must commit atomically with another
 * business invariant (for example, locking verified output assets and making a
 * generation job terminal). The surrounding transaction owns serialization
 * retries and replay handling.
 */
export async function settleCreditsInTransaction(input: CreditMutationInput, tx: MediaMutation) {
	return finalizeReservation("settle", input, tx);
}

export async function releaseCredits(
	input: Omit<CreditMutationInput, "amount"> & { amount?: bigint },
	client: MediaTransactionClient,
) {
	return finalizeCreditsWithReplay("release", { ...input, amount: input.amount ?? 0n }, client);
}

/**
 * Release a reservation inside an existing transaction so callers can make a
 * pre-provider job terminal together with its trial and risk fences.
 */
export async function releaseCreditsInTransaction(
	input: Omit<CreditMutationInput, "amount"> & { amount?: bigint },
	tx: Prisma.TransactionClient,
) {
	return finalizeReservation("release", { ...input, amount: input.amount ?? 0n }, tx);
}

async function finalizeCreditsWithReplay(
	mode: "settle" | "release",
	input: CreditMutationInput,
	client: MediaTransactionClient,
) {
	try {
		return await runSerializable(client, (tx) => finalizeReservation(mode, input, tx));
	} catch (error) {
		const reservation = await client.creditReservation.findUnique({
			where: { id: input.reservationId },
		});
		if (!reservation) throw error;
		return resolveCreditLedgerUniqueRace(
			error,
			{
				referenceKey: input.referenceKey,
				type: mode === "settle" ? "SETTLE" : "RELEASE",
				accountId: reservation.accountId,
				reservationId: input.reservationId,
				command: createFinalizeCommand(
					mode === "settle" ? "SETTLE" : "RELEASE",
					input,
					reservation.accountId,
				),
				resolveResult: () =>
					client.creditReservation.findUniqueOrThrow({ where: { id: input.reservationId } }),
			},
			client,
		);
	}
}

export async function createCreditGrant(
	input: CreditGrantInput,
	client: MediaTransactionClient | Prisma.TransactionClient,
	options?: SerializableExecutionOptions,
) {
	if (input.amount <= 0n) throw new Error("Grant amount must be positive");
	const command = createGrantCommand(input);
	try {
		const execute = async (tx: Prisma.TransactionClient) => {
			const replay = await tx.creditLedgerEntry.findUnique({
				where: { referenceKey: input.referenceKey },
			});
			if (replay) {
				assertCreditLedgerReplay(replay, {
					type: "GRANT",
					accountId: input.accountId,
					command,
				});
				return replay;
			}
			const account = await lockAccount(tx, input.accountId);
			const lots = await lockOpenLots(tx, input.accountId);
			await materializeExpiredLots(tx, { accountId: input.accountId, lots, now: new Date() });
			const debtRepaid = account.creditDebt < input.amount ? account.creditDebt : input.amount;
			const spendable = input.amount - debtRepaid;
			let lotId: string | undefined;
			if (spendable > 0n) {
				const lot = await tx.creditLot.create({
					data: {
						accountId: input.accountId,
						grantReferenceKey: input.referenceKey,
						grantedAmount: spendable,
						remainingAmount: spendable,
						expiresAt: input.expiresAt,
					},
				});
				lotId = lot.id;
			}
			await tx.creditAccount.update({
				where: { id: input.accountId },
				data: {
					creditDebt: { decrement: debtRepaid },
					spendableCredits: { increment: spendable },
					version: { increment: 1 },
				},
			});
			const grant = await tx.creditLedgerEntry.create({
				data: {
					accountId: input.accountId,
					lotId,
					type: "GRANT",
					amount: spendable,
					referenceKey: input.referenceKey,
					metadata: createCreditLedgerMetadata(
						command,
						{ ledgerAmount: spendable, lotId },
						{ spendable },
					),
				},
			});
			if (debtRepaid > 0n) {
				await tx.creditLedgerEntry.create({
					data: {
						accountId: input.accountId,
						type: "DEBT_REPAYMENT",
						amount: debtRepaid,
						referenceKey: `${input.referenceKey}:debt-repayment`,
						metadata: createCreditLedgerMetadata(
							command,
							{ ledgerAmount: debtRepaid },
							{ debt: -debtRepaid },
						),
					},
				});
			}
			return grant;
		};
		return isRootClient(client)
			? await runSerializable(client, execute, options)
			: await execute(client);
	} catch (error) {
		return resolveCreditLedgerUniqueRace(
			error,
			{
				referenceKey: input.referenceKey,
				type: "GRANT",
				accountId: input.accountId,
				command,
				resolveResult: (entry) => entry,
			},
			client,
		);
	}
}

export async function refundCreditGrant(
	input: CreditRefundInput,
	client: MediaTransactionClient | Prisma.TransactionClient,
) {
	if (input.amount <= 0n) throw new Error("Refund amount must be positive");
	const command = createRefundCommand(input);
	try {
		const execute = async (tx: Prisma.TransactionClient) => {
			const replay = await tx.creditLedgerEntry.findUnique({
				where: { referenceKey: input.referenceKey },
			});
			if (replay) {
				assertCreditLedgerReplay(replay, {
					type: "REFUND",
					accountId: input.accountId,
					command,
				});
				return replay;
			}
			await lockAccount(tx, input.accountId);
			const originalGrant = await tx.creditLedgerEntry.findUnique({
				where: { referenceKey: input.grantReferenceKey },
			});
			if (
				!originalGrant ||
				originalGrant.type !== "GRANT" ||
				originalGrant.accountId !== input.accountId
			) {
				throw new Error("Credit grant not found for account");
			}
			const lots = await lockOpenLots(tx, input.accountId, input.grantReferenceKey);
			const matching = lots.filter((lot) => lot.grantReferenceKey === input.grantReferenceKey);
			let remaining = input.amount;
			let consumedUnused = 0n;
			for (const lot of matching) {
				if (remaining === 0n) break;
				const amount = lot.remainingAmount < remaining ? lot.remainingAmount : remaining;
				await tx.creditLot.update({
					where: { id: lot.id },
					data: { remainingAmount: { decrement: amount } },
				});
				consumedUnused += amount;
				remaining -= amount;
				lot.remainingAmount -= amount;
			}
			await materializeExpiredLots(tx, { accountId: input.accountId, lots, now: new Date() });
			let refundedExpired = 0n;
			for (const lot of matching) {
				if (remaining === 0n) break;
				const amount =
					lot.expiredUnrefundedAmount < remaining ? lot.expiredUnrefundedAmount : remaining;
				if (amount === 0n) continue;
				await tx.creditLot.update({
					where: { id: lot.id },
					data: { expiredUnrefundedAmount: { decrement: amount } },
				});
				refundedExpired += amount;
				remaining -= amount;
				lot.expiredUnrefundedAmount -= amount;
			}
			const allocations = await lockMatchingActiveAllocations(
				tx,
				input.accountId,
				matching.map((lot) => lot.id),
			);
			let revokedReserved = 0n;
			for (const allocation of allocations) {
				if (remaining === 0n) break;
				const revocable =
					allocation.amount -
					allocation.settledAmount -
					allocation.releasedAmount -
					allocation.revokedAmount +
					allocation.revokedSettledAmount +
					allocation.revokedReleasedAmount;
				const amount = revocable < remaining ? revocable : remaining;
				if (amount <= 0n) continue;
				await tx.creditReservationAllocation.update({
					where: { id: allocation.id },
					data: { revokedAmount: { increment: amount } },
				});
				revokedReserved += amount;
				remaining -= amount;
			}
			await tx.creditAccount.update({
				where: { id: input.accountId },
				data: {
					spendableCredits: { decrement: consumedUnused },
					creditDebt: { increment: remaining },
					version: { increment: 1 },
				},
			});
			const refund = await tx.creditLedgerEntry.create({
				data: {
					accountId: input.accountId,
					type: "REFUND",
					amount: input.amount,
					referenceKey: input.referenceKey,
					metadata: createCreditLedgerMetadata(
						command,
						{ ledgerAmount: input.amount },
						{ spendable: -consumedUnused },
						{
							consumedUnused: consumedUnused.toString(),
							expiredUnrefundedRefunded: refundedExpired.toString(),
							revokedReserved: revokedReserved.toString(),
							debtIncurred: remaining.toString(),
						},
					),
				},
			});
			if (remaining > 0n) {
				await tx.creditLedgerEntry.create({
					data: {
						accountId: input.accountId,
						type: "DEBT_INCURRED",
						amount: remaining,
						referenceKey: `${input.referenceKey}:debt-incurred`,
						metadata: createCreditLedgerMetadata(
							command,
							{ ledgerAmount: remaining },
							{ debt: remaining },
						),
					},
				});
			}
			return refund;
		};
		return isRootClient(client) ? await runSerializable(client, execute) : await execute(client);
	} catch (error) {
		return resolveCreditLedgerUniqueRace(
			error,
			{
				referenceKey: input.referenceKey,
				type: "REFUND",
				accountId: input.accountId,
				command,
				resolveResult: (entry) => entry,
			},
			client,
		);
	}
}

function isRootClient(
	client: MediaTransactionClient | Prisma.TransactionClient,
): client is MediaTransactionClient {
	return typeof (client as MediaTransactionClient).$transaction === "function";
}

export async function getCreditInvariantReport(accountId: string, client?: MediaDatabaseClient) {
	const database = getMediaDatabaseClient(client);
	const [
		account,
		lotTotals,
		reservationTotals,
		activeReservationTotals,
		activeAllocationTotals,
		ledgerTotals,
		ledgerEntries,
	] = await Promise.all([
		database.creditAccount.findUniqueOrThrow({ where: { id: accountId } }),
		database.creditLot.aggregate({
			where: { accountId },
			_sum: { remainingAmount: true, reservedAmount: true, expiredUnrefundedAmount: true },
		}),
		database.creditReservation.aggregate({
			where: { accountId },
			_sum: { amount: true, settledAmount: true, releasedAmount: true },
		}),
		database.creditReservation.aggregate({
			where: { accountId, status: "ACTIVE" },
			_sum: { amount: true, settledAmount: true, releasedAmount: true },
		}),
		database.creditReservationAllocation.aggregate({
			where: { reservation: { accountId, status: "ACTIVE" } },
			_sum: { amount: true, settledAmount: true, releasedAmount: true },
		}),
		database.creditLedgerEntry.groupBy({
			by: ["type"],
			where: { accountId },
			_sum: { amount: true },
		}),
		database.creditLedgerEntry.findMany({
			where: { accountId },
			select: { type: true, metadata: true },
		}),
	]);
	const ledgerByType = Object.fromEntries(
		ledgerTotals.map((item) => [item.type, item._sum.amount ?? 0n]),
	) as Partial<Record<string, bigint>>;
	const lotSpendable = lotTotals._sum.remainingAmount ?? 0n;
	const lotReserved = lotTotals._sum.reservedAmount ?? 0n;
	const lotExpiredUnrefunded = lotTotals._sum.expiredUnrefundedAmount ?? 0n;
	const reservationReserved =
		(activeReservationTotals._sum.amount ?? 0n) -
		(activeReservationTotals._sum.settledAmount ?? 0n) -
		(activeReservationTotals._sum.releasedAmount ?? 0n);
	const allocationReserved =
		(activeAllocationTotals._sum.amount ?? 0n) -
		(activeAllocationTotals._sum.settledAmount ?? 0n) -
		(activeAllocationTotals._sum.releasedAmount ?? 0n);
	const totalReserved = reservationTotals._sum.amount ?? 0n;
	const totalSettled = reservationTotals._sum.settledAmount ?? 0n;
	const totalReleased = reservationTotals._sum.releasedAmount ?? 0n;
	const debtFromLedger = (ledgerByType.DEBT_INCURRED ?? 0n) - (ledgerByType.DEBT_REPAYMENT ?? 0n);
	const expiredRefundedFromLedger = ledgerEntries.reduce(
		(total, entry) =>
			entry.type === "REFUND" ? total + readExpiredUnrefundedRefunded(entry.metadata) : total,
		0n,
	);
	const expiredReleasedFromLedger = ledgerEntries.reduce(
		(total, entry) =>
			entry.type === "RELEASE" ? total + readExpiredReleased(entry.metadata) : total,
		0n,
	);
	const aggregateFromLedger = ledgerEntries.reduce(
		(total, entry) => {
			const deltas = readCreditDeltas(entry.metadata);
			return {
				spendable: total.spendable + deltas.spendable,
				reserved: total.reserved + deltas.reserved,
				debt: total.debt + deltas.debt,
			};
		},
		{ spendable: 0n, reserved: 0n, debt: 0n },
	);
	return {
		valid:
			account.spendableCredits === lotSpendable &&
			account.reservedCredits === lotReserved &&
			lotReserved === reservationReserved &&
			reservationReserved === allocationReserved &&
			totalReserved === (ledgerByType.RESERVE ?? 0n) &&
			totalSettled === (ledgerByType.SETTLE ?? 0n) &&
			totalReleased === (ledgerByType.RELEASE ?? 0n) &&
			account.creditDebt === debtFromLedger &&
			lotExpiredUnrefunded ===
				(ledgerByType.EXPIRE ?? 0n) + expiredReleasedFromLedger - expiredRefundedFromLedger &&
			account.spendableCredits === aggregateFromLedger.spendable &&
			account.reservedCredits === aggregateFromLedger.reserved &&
			account.creditDebt === aggregateFromLedger.debt,
		account: {
			spendable: account.spendableCredits,
			reserved: account.reservedCredits,
			debt: account.creditDebt,
		},
		lots: {
			spendable: lotSpendable,
			reserved: lotReserved,
			expiredUnrefunded: lotExpiredUnrefunded,
		},
		reservations: { reserved: reservationReserved },
		allocations: { reserved: allocationReserved },
		ledger: {
			spendable: aggregateFromLedger.spendable,
			reservedAggregate: aggregateFromLedger.reserved,
			debtAggregate: aggregateFromLedger.debt,
			reserved: ledgerByType.RESERVE ?? 0n,
			settled: ledgerByType.SETTLE ?? 0n,
			released: ledgerByType.RELEASE ?? 0n,
			debtIncurred: ledgerByType.DEBT_INCURRED ?? 0n,
			debtRepaid: ledgerByType.DEBT_REPAYMENT ?? 0n,
		},
	};
}
