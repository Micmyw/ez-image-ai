import type { ImageEditContext } from "../../../shared/image-edit-context";
import {
	isDatabaseLockNotAvailable,
	isDatabaseSerializationConflict,
} from "../../../shared/transaction-errors";
import { getDatabaseClient, getRequestSqlDatabase } from "../../client";
import type { Prisma } from "../../generated/client";
import type { PrismaClient } from "../../generated/client";
import type { SqlDatabase, SqlExecutor } from "../../request-sql";
import type { GenerationJobStatusValue } from "./state-machine";

export {
	isDatabaseLockNotAvailable,
	isDatabaseSerializationConflict,
	isDatabaseUniqueConflict,
} from "../../../shared/transaction-errors";

export type MediaDatabaseClient = Prisma.TransactionClient;
export type MediaTransactionClient = PrismaClient;

export function getMediaDatabaseClient(client?: MediaDatabaseClient): MediaDatabaseClient {
	return client ?? getDatabaseClient();
}

export interface CreateGenerationQuoteInput {
	ownerType: "USER" | "ORGANIZATION";
	ownerId: string;
	submittedByUserId: string;
	productKey: string;
	catalogVersion: string;
	pricingVersion: string;
	credits: bigint;
	costMicros?: bigint;
	inputSnapshot: Prisma.InputJsonValue;
	pricingSnapshot?: Prisma.InputJsonValue;
	expiresAt: Date;
}

export interface CreateModeratedGenerationQuoteInput extends CreateGenerationQuoteInput {
	/** Server-derived identity for a retriable combined submission. */
	quoteId?: string;
	moderation: {
		decision: "ALLOW" | "REJECT" | "REVIEW" | "ERROR" | "BYPASS";
		provider: string;
		ruleVersion: string;
		reasonCode: string;
		inputFingerprint: string;
		evidence?: Prisma.InputJsonObject;
		retry?: { failures: number; lastErrorCode: string; startedAt: string; lastFailureAt: string };
	};
}

export interface CreateGenerationJobInput {
	ownerType: "USER" | "ORGANIZATION";
	ownerId: string;
	submittedByUserId: string;
	quoteId: string;
	idempotencyKey: string;
	/** Server-only approved quote, committed atomically with its job and reservation. */
	preparedQuote?: CreateModeratedGenerationQuoteInput;
	/** Internal isolation hint only. Revalidate the stored quote and fence the exact reference in the transaction. */
	storedTemporaryRoot?: true;
	inputAssetIds: string[];
	expectedInputAssets?: Array<{ assetId: string; assetChecksum: string }>;
	expectedModerationRuleVersion: string;
	expectedModerationProvider?: string;
	expectedAssetModerationProvider?: string;
	expectedAssetModerationRuleVersion?: string;
	expectedAssetModerationPolicyVersion?: string;
	maximumDailyCostMicros?: bigint;
	maximumStorageBytes?: bigint;
	/** Combined admission repeats mutable eligibility in this transaction, not a second preflight. */
	validateCurrentEligibility?: boolean;
	edit?: ImageEditContext;
}

export interface CreateGenerationJobResult {
	creditUpdate?: { spendableCredits: bigint; reservedCredits: bigint; version: number };
	continuationEventIds: string[];
	/** Scheduling hint for a sole future dispatch. Event claims still use database time. */
	notBefore?: number;
	verificationAssetId?: string;
	/** Frozen quote actually committed, including when a concurrent submission wins. */
	committedQuote?: {
		id: string;
		productKey: string;
		credits: bigint;
		pricingSnapshot: Prisma.JsonValue;
		expiresAt: Date;
	};
	job: {
		id: string;
		createdAt: Date;
		status: GenerationJobStatusValue;
		version: number;
		creditsReserved: bigint;
	};
	reservation: {
		id: string;
		amount: bigint;
		status: "ACTIVE" | "SETTLED" | "RELEASED";
	};
	replayed: boolean;
}

export interface CreditMutationInput {
	reservationId: string;
	amount: bigint;
	referenceKey: string;
}

export interface ReserveCreditsInput {
	accountId: string;
	jobId: string;
	amount: bigint;
	referenceKey: string;
	/** Apply the account's free-credit queue to a registered generation, inside admission. */
	paceFreeGeneration?: true;
	/** Opt-in funding restriction; image reservations retain their existing lot policy. */
	paidFundingPolicy?: PaidCreditFundingPolicy;
}

export interface PaidCreditFundingPolicy {
	minimumUsdMicrosPerCredit: bigint;
}

export interface CreditGrantInput {
	accountId: string;
	amount: bigint;
	referenceKey: string;
	expiresAt?: Date | null;
	metadata?: Prisma.InputJsonValue;
}

export interface CreditRefundInput {
	accountId: string;
	amount: bigint;
	grantReferenceKey: string;
	referenceKey: string;
	metadata?: Prisma.InputJsonValue;
}

/** A missing continuation cannot turn into a global recovery or cleanup scan. */
export type OutboxSelection =
	| { eventIds: string[]; scope?: never }
	| { scope: "recovery" | "cleanup"; eventIds?: never };

export type OutboxClaimInput = OutboxSelection & {
	workerId: string;
	limit: number;
	leaseSeconds: number;
	now?: Date;
};

export interface CursorPageInput {
	ownerType: "USER" | "ORGANIZATION";
	ownerId: string;
	take?: number;
	cursor?: { createdAt: Date; id: string };
}

export const SERIALIZABLE_RETRY_LIMIT = 4;

export interface SerializableAttemptEvent {
	attempt: number;
	outcome: "STARTED" | "SERIALIZATION_CONFLICT" | "LOCK_NOT_AVAILABLE";
}

export interface SerializableExecutionOptions {
	onAttempt?: (event: SerializableAttemptEvent) => void;
	/** Only for callers whose NOWAIT failure proves this transaction was rolled back. */
	retryLockNotAvailable?: boolean;
	/** Spread competing writers after confirmed serialization rollbacks, outside any transaction. */
	serializationJitterMs?: number;
}

export function runSerializable<T>(
	client: MediaTransactionClient,
	operation: (tx: Prisma.TransactionClient) => Promise<T>,
	options?: SerializableExecutionOptions,
): Promise<T> {
	return runSerializableTransaction(client, operation, options);
}

export function runUploadTransaction<T>(
	client: SqlDatabase,
	operation: (tx: SqlExecutor) => Promise<T>,
	freshRead = false,
) {
	return freshRead
		? client.$transaction(operation, readCommittedOptions)
		: runSerializableTransaction(client, operation);
}

async function runSerializableTransaction<T, Tx>(
	client: Pick<SqlDatabase<Tx>, "$transaction">,
	operation: (tx: Tx) => Promise<T>,
	options?: SerializableExecutionOptions,
): Promise<T> {
	for (let attempt = 1; attempt <= SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
		options?.onAttempt?.({ attempt, outcome: "STARTED" });
		try {
			return await client.$transaction(operation, {
				isolationLevel: "Serializable",
				maxWait: 5_000,
				timeout: 20_000,
			});
		} catch (error) {
			const outcome = isDatabaseSerializationConflict(error)
				? "SERIALIZATION_CONFLICT"
				: options?.retryLockNotAvailable && isDatabaseLockNotAvailable(error)
					? "LOCK_NOT_AVAILABLE"
					: null;
			if (!outcome || attempt === SERIALIZABLE_RETRY_LIMIT) {
				throw error;
			}
			options?.onAttempt?.({ attempt, outcome });
			if (outcome === "SERIALIZATION_CONFLICT" && options?.serializationJitterMs) {
				const delay = Math.floor(
					Math.random() * options.serializationJitterMs * 2 ** (attempt - 1),
				);
				if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
			}
		}
	}
	throw new Error("Serializable transaction retry limit exceeded");
}

export const readCommittedOptions = {
	isolationLevel: "ReadCommitted",
	maxWait: 5_000,
	timeout: 20_000,
} as const;

// Only pure database work can request the full model delegates. A direct
// transaction propagates this signal only after a confirmed ROLLBACK.
export class ModelTransactionRequired extends Error {}
export type MediaMutation = SqlExecutor | Prisma.TransactionClient;

export async function runMediaMutation<T>(
	client: MediaTransactionClient,
	operation: (tx: MediaMutation) => Promise<T>,
	mode: "ReadCommitted" | "Serializable" | "default" = "ReadCommitted",
	serializableOptions?: SerializableExecutionOptions,
): Promise<T> {
	const execute = (database: SqlDatabase) =>
		mode === "Serializable"
			? runSerializableTransaction(database, operation, serializableOptions)
			: database.$transaction(operation, mode === "default" ? undefined : readCommittedOptions);
	const sql = getRequestSqlDatabase(client);
	if (sql === client) return execute(client);
	try {
		return await execute(sql);
	} catch (error) {
		if (!(error instanceof ModelTransactionRequired)) throw error;
		return execute(client);
	}
}

export function runReadCommitted<T>(
	client: MediaTransactionClient,
	operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
	return client.$transaction(operation, readCommittedOptions);
}
