import { getDatabaseClient } from "../../client";
import type { Prisma } from "../../generated/client";
import type { PrismaClient } from "../../generated/client";
import type { GenerationJobStatusValue } from "./state-machine";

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
	inputAssetIds: string[];
	expectedInputAssets?: Array<{ assetId: string; assetChecksum: string }>;
	expectedModerationRuleVersion: string;
	expectedModerationProvider?: string;
	expectedAssetModerationProvider?: string;
	expectedAssetModerationRuleVersion?: string;
	expectedAssetModerationPolicyVersion?: string;
	maximumDailyCostMicros?: bigint;
	/** @deprecated Ignored: site-wide daily cost admission was retired. */
	maximumGlobalDailyCostMicros?: bigint;
	maximumStorageBytes?: bigint;
	/** @deprecated Accepted for older callers; unfinished task counts do not limit funded admission. */
	maximumConcurrentJobs?: number;
	/** Combined admission repeats mutable eligibility in this transaction, not a second preflight. */
	validateCurrentEligibility?: boolean;
	edit?:
		| {
				kind: "ROOT";
				rootAssetId: string;
		  }
		| {
				kind: "ROOT_RETRY";
				editSessionId: string;
				rootAssetId: string;
		  }
		| {
				kind: "CHILD";
				parentJobId: string;
				editSessionId: string;
				sourceAssetId: string;
		  };
}

export interface CreateGenerationJobResult {
	continuationEventIds?: string[];
	verificationAssetId?: string;
	/** Frozen quote actually committed, including when a concurrent/older receiver wins. */
	committedQuote?: {
		id: string;
		productKey: string;
		credits: bigint;
		pricingSnapshot: Prisma.JsonValue;
		expiresAt: Date;
	};
	job: {
		id: string;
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

export interface OutboxClaimInput {
	/** Omitted keeps legacy scan compatibility; new scheduled receivers partition work. */
	scope?: "recovery" | "cleanup";
	/** Bounded committed events for the normal generation chain. */
	eventIds?: string[];
	workerId: string;
	limit: number;
	leaseSeconds: number;
	now?: Date;
	/** Restrict a continuation claim to one output verification event. */
	outputReviewEventId?: string;
}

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
}

interface DatabaseErrorShape {
	name?: string;
	code?: string;
	cause?: {
		originalCode?: string;
		kind?: string;
	};
	meta?: {
		driverAdapterError?: {
			cause?: {
				originalCode?: string;
				kind?: string;
			};
		};
	};
}

function getDatabaseErrorShape(error: unknown): DatabaseErrorShape {
	return error as DatabaseErrorShape;
}

export function isDatabaseUniqueConflict(error: unknown): boolean {
	const details = getDatabaseErrorShape(error);
	const cause = details.meta?.driverAdapterError?.cause ?? details.cause;
	return (
		details.code === "P2002" ||
		(details.name === "DriverAdapterError" && cause?.kind === "UniqueConstraintViolation") ||
		cause?.originalCode === "23505" ||
		cause?.kind === "UniqueConstraintViolation"
	);
}

export function isDatabaseSerializationConflict(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const details = getDatabaseErrorShape(error);
	const cause = details.meta?.driverAdapterError?.cause ?? details.cause;
	return (
		details.code === "P2034" ||
		cause?.originalCode === "40001" ||
		cause?.kind === "TransactionWriteConflict"
	);
}

export function isDatabaseLockNotAvailable(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const details = getDatabaseErrorShape(error);
	const cause = details.meta?.driverAdapterError?.cause ?? details.cause;
	return details.code === "55P03" || cause?.originalCode === "55P03";
}

export async function runSerializable<T>(
	client: MediaTransactionClient,
	operation: (tx: Prisma.TransactionClient) => Promise<T>,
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
		}
	}
	throw new Error("Serializable transaction retry limit exceeded");
}

export function runReadCommitted<T>(
	client: MediaTransactionClient,
	operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
	return client.$transaction(operation, {
		isolationLevel: "ReadCommitted",
		maxWait: 5_000,
		timeout: 20_000,
	});
}
