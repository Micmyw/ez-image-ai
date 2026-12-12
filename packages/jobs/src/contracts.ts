import type {
	MediaProviderAdapter,
	RetrieveOnlyMediaProviderAdapter,
	NormalizedResult,
	ProviderExecutionInput,
	ProviderKey,
	ProviderOutput,
	ProviderFailure,
	ProviderSubmission,
	ProviderTaskSnapshot,
	ProviderTaskStatus,
	SubmissionUncertainty,
} from "@repo/ai";

import type { TaskContinuation } from "./orchestration/contracts";

export interface JobPayload {
	jobId: string;
	version: number;
}

/**
 * Provider/model pins are optional only while old Trigger messages drain. Static task
 * closures add them before submission, and the database store verifies them before mutation.
 */
export interface DispatchJobPayload extends JobPayload {
	provider?: ProviderKey;
	providerModelId?: string;
}

export interface ProviderWebhookPayload {
	providerWebhookEventId: string;
}

export interface OutboxPayload {
	outboxEventId?: string;
}

export interface AccountInputCopyPayload {
	promotionId: string;
}

export interface AccountInputCopyClaim extends AccountInputCopyPayload {
	leaseToken: string;
	source: {
		assetId: string;
		objectKey: string;
		checksum: string;
		bytes: number;
		mimeType: "image/jpeg" | "image/png" | "image/webp";
	};
	target: { assetId: string; objectKey: string; ownerId: string };
	multipartUploadId?: string;
}

export interface AccountInputCopyDependencies {
	claim(input: AccountInputCopyPayload): Promise<AccountInputCopyClaim | null>;
	registerMultipart(
		input: AccountInputCopyPayload & { leaseToken: string; multipartUploadId: string },
	): Promise<void>;
	clearMultipart(
		input: AccountInputCopyPayload & { leaseToken: string; multipartUploadId: string },
	): Promise<void>;
	commit(
		this: void,
		input: AccountInputCopyPayload & {
			leaseToken: string;
			checksum: string;
			bytes: number;
			mimeType: string;
			storageEtag?: string;
			storageVersionId?: string;
			readbackProof?: {
				schemaVersion: 1;
				method: "immutable-target-full-sha256-v1";
				transform: "none";
				promotionId: string;
				leaseToken: string;
				sourceAssetId: string;
				sourceObjectKey: string;
				targetAssetId: string;
				targetObjectKey: string;
				checksum: string;
				bytes: number;
				mimeType: "image/jpeg" | "image/png" | "image/webp";
				storageEtag: string | null;
				storageVersionId: string | null;
			};
		},
	): Promise<void | { status: "READY" | "VERIFYING" }>;
	fail(
		input: AccountInputCopyPayload & {
			leaseToken: string;
			reasonCode: string;
			definitive: boolean;
		},
	): Promise<void>;
	copy: typeof import("@repo/storage").promoteStagedObject;
}

export interface AccountInputCopyOrphanDependencies {
	claim(
		input: AccountInputCopyPayload,
	): Promise<
		| ({ assetId: string; objectKey: string; multipartUploadId?: string } & AccountInputCopyPayload)
		| null
	>;
	listMultipartUploads: typeof import("@repo/storage").listMultipartUploads;
	abortMultipartUpload: typeof import("@repo/storage").abortMultipartUpload;
	deleteObject: typeof import("@repo/storage").deleteObject;
	recordPass(input: AccountInputCopyPayload): Promise<void>;
}

export interface AccountInputCopyRecoveryDependencies {
	recover(input: { limit: number }): Promise<{ promotionIds: string[]; orphanIds: string[] }>;
	dispatch(
		taskId: string,
		payload: Record<string, unknown>,
		options: { idempotencyKey: string },
	): Promise<unknown>;
}

export interface DispatchClaim {
	phaseOwner?: import("@repo/database").ImagePhaseOwner;
	attemptId: string;
	attemptNumber: number;
	serviceClass: "STANDARD" | "GUEST_SLOW";
	provider: ProviderKey;
	providerModelId: string;
	input: ProviderExecutionInput;
	webhookUrl?: string;
	mediaKind: "image" | "video";
	queueKey: string;
}

export interface GuestAdmissionPayload {
	jobId: string;
	trialId: string;
}

export type GuestAdmissionResult =
	| { outcome: "ADMITTED"; jobId: string; version: number }
	| { outcome: "BUSY"; retryAt: Date }
	| { outcome: "SKIPPED"; jobId: string }
	| { outcome: "EXPIRED"; jobId: string; replacementJobId?: string };

export interface GuestAdmissionDependencies {
	admit(input: GuestAdmissionPayload & { now: Date }): Promise<GuestAdmissionResult>;
	now?(): Date;
}

export interface GuestMediaExpiryInput {
	now: Date;
	limit: number;
}

export interface GuestMediaExpiryResult {
	expiredAssets: number;
	expiredJobs: number;
	cleanupEvents: number;
	removedAnonymousUsers: number;
}

export interface GuestMediaExpiryDependencies {
	expire(input: GuestMediaExpiryInput): Promise<GuestMediaExpiryResult>;
}

export class DispatchAdmissionBlockedError extends Error {
	readonly code = "MEDIA_GENERATION_DISABLED";

	constructor() {
		super("MEDIA_GENERATION_DISABLED");
		this.name = "DispatchAdmissionBlockedError";
	}
}

export interface DispatchContinuation {
	phaseOwner?: import("@repo/database").ImagePhaseOwner;
	eventIds: string[];
	pollAttemptId?: string;
	notBefore?: number;
}

export interface DispatchDeferred {
	deferred: true;
	retryAfterMs: number;
	continuation: DispatchContinuation;
}

export interface DispatchOwnershipLost {
	phaseOwnershipLost: true;
	phaseOwner?: import("@repo/database").ImagePhaseOwner;
}

export interface DispatchStore {
	claimDispatch(
		payload: DispatchJobPayload,
	): Promise<DispatchClaim | DispatchDeferred | DispatchOwnershipLost | null>;
	recordSubmissionStarted(
		attemptId: string,
		phaseOwner?: import("@repo/database").ImagePhaseOwner,
		/** The actual in-memory claim returned by this store; never a task/HTTP payload. */
		preparedClaim?: DispatchClaim,
	): Promise<void | false>;
	/** Older stores may omit continuation; durable stores return committed identities. */
	recordSubmission(
		attemptId: string,
		submission: ProviderSubmission,
		phaseOwner?: import("@repo/database").ImagePhaseOwner,
	): Promise<DispatchContinuation | DispatchOwnershipLost | void>;
	recordSynchronousCompletion(
		attemptId: string,
		submission: ProviderSubmission,
		result: NormalizedResult,
		phaseOwner?: import("@repo/database").ImagePhaseOwner,
	): Promise<DispatchContinuation | DispatchOwnershipLost | void>;
	recordUncertainSubmission(
		attemptId: string,
		evidence: UncertainSubmissionEvidence,
		phaseOwner?: import("@repo/database").ImagePhaseOwner,
	): Promise<DispatchOwnershipLost | void>;
	recordProviderAdapterUnavailable(
		attemptId: string,
		phaseOwner?: import("@repo/database").ImagePhaseOwner,
	): Promise<DispatchOwnershipLost | void>;
	recordRejectedSubmission(
		attemptId: string,
		failure: ProviderFailure,
		phaseOwner?: import("@repo/database").ImagePhaseOwner,
	): Promise<DispatchOwnershipLost | void>;
}

export interface UncertainSubmissionEvidence extends SubmissionUncertainty {
	providerTaskId?: string;
	providerStatus?: ProviderTaskStatus;
	statusUrl?: string;
	resultUrl?: string;
	submissionToken?: string;
	providerIdempotencySupported?: boolean;
	/** Bounded selected failure text; not proof of provider acceptance or rejection. */
	failure?: ProviderFailure;
}

export interface DispatchDependencies {
	store: DispatchStore;
	getProvider(provider: ProviderKey): MediaProviderAdapter;
	isGenerationEnabled?(): boolean;
	schedulePolling?(attemptId: string): Promise<void>;
}

export interface ProviderEventClaim {
	eventId: string;
	attemptId: string;
	provider: ProviderKey;
	snapshot: ProviderTaskSnapshot;
	receivedAt: Date;
	providerOccurredAt?: Date;
	providerSequence?: bigint;
	processingToken: string;
}

/** No callback work was performed; retain the original durable delivery for retry. */
export class ProviderEventPhaseHeldError extends Error {
	readonly code = "PROVIDER_EVENT_PHASE_HELD";
	constructor(readonly retryAfterMs = 30_000) {
		super("PROVIDER_EVENT_PHASE_HELD");
		this.name = "ProviderEventPhaseHeldError";
	}
}

/** A retention pause is a durable delivery wait, never a cleanup failure. */
export class ImageDeletionPausedError extends Error {
	readonly code = "MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED";
	readonly retryAfterMs = 60 * 60_000;
	readonly ancillaryCleanupComplete: boolean;
	constructor(...failure: [] | [cause: unknown]) {
		super("MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED", { cause: failure[0] });
		this.name = "ImageDeletionPausedError";
		// Even `throw undefined` must retry incomplete staging/multipart cleanup.
		this.ancillaryCleanupComplete = failure.length === 0;
	}
}

export interface ProviderEventStore {
	claimProviderEvent(eventId: string): Promise<ProviderEventClaim | null>;
	recordProviderProgress(claim: ProviderEventClaim, result: NormalizedResult): Promise<void>;
	markProviderRecoveryUnavailable(claim: ProviderEventClaim): Promise<void>;
	recordProviderEventFailure(claim: ProviderEventClaim, code: string): Promise<void>;
}

export interface ProviderEventDependencies {
	store: ProviderEventStore;
	getProvider(provider: ProviderKey): MediaProviderAdapter;
}

export interface FinalizationCandidate {
	key: string;
	output: ProviderOutput;
}

/** Executor handoff, not a provider or finalization failure. */
export class GenerationTransferRequiresHeavyError extends Error {
	readonly code = "GENERATION_TRANSFER_REQUIRES_HEAVY" as const;

	constructor() {
		super("Generation output requires the heavy transfer executor");
		this.name = "GenerationTransferRequiresHeavyError";
	}
}

/** A rolled-back database claim; this candidate has no transfer lease or storage write. */
export class OutputTransferClaimConflictError extends Error {
	readonly code = "OUTPUT_TRANSFER_CLAIM_CONFLICT" as const;
	readonly phase = "BEFORE_TRANSFER_LEASE" as const;

	constructor(cause: unknown) {
		super("Generation output claim exhausted its database conflict retries", { cause });
		this.name = "OutputTransferClaimConflictError";
	}
}

/** Settlement's database transaction rolled back; no financial or job change committed. */
export class SettlementTransactionConflictError extends Error {
	readonly code = "SETTLEMENT_TRANSACTION_CONFLICT" as const;
	readonly phase = "TRANSACTION_ROLLED_BACK" as const;

	constructor(cause: unknown) {
		super("Generation settlement exhausted its database conflict retries", { cause });
		this.name = "SettlementTransactionConflictError";
	}
}

export interface FinalizationClaim {
	jobId: string;
	ownerId: string;
	mediaKind: "image" | "video";
	guest?: { deleteAfter: Date };
	candidates: FinalizationCandidate[];
}

export interface PersistedCandidate {
	assetId: string;
	approved: boolean;
	/** Normal provider processing, with the same persisted verification identity. */
	moderationPending?: boolean;
	outputReviewEventId?: string;
}

export interface FinalizationFailure {
	stage: "TRANSFER" | "MODERATION";
	code: string;
	retryable: boolean;
	candidateKey?: string;
	assetId?: string;
	transferToken?: string;
}

export const MAX_TRANSIENT_FINALIZATION_RETRIES = 5;

export interface FinalizationRetryEvent {
	id: string;
	/** Actual committed Outbox due time, as epoch milliseconds. */
	availableAt: number;
}

export type FinalizationRetryResolution =
	| { outcome: "RETRY_SCHEDULED"; retryCount: number; retryEvent?: FinalizationRetryEvent }
	| { outcome: "TERMINAL"; retryCount: number };

export interface FinalizationStore {
	claimFinalization(payload: JobPayload): Promise<FinalizationClaim | null>;
	findPersistedCandidate(jobId: string, candidateKey: string): Promise<PersistedCandidate | null>;
	recordFinalization(
		claim: FinalizationClaim,
		results: Array<PersistedCandidate & { candidateKey: string }>,
		failure?: FinalizationFailure,
	): Promise<void>;
	/** Preserve partial output ordering without retry bookkeeping or settlement. */
	recordFinalizationWait?(
		claim: FinalizationClaim,
		results: Array<PersistedCandidate & { candidateKey: string }>,
	): Promise<void>;
	/**
	 * A terminal resolution has already bound any usable results, persisted the
	 * failure evidence, and queued settlement. Keeping `void` in the union lets
	 * older stores remain source-compatible until their runtime implementation is
	 * upgraded to the bounded policy.
	 */
	recordFinalizationRetry(
		claim: FinalizationClaim,
		failure: FinalizationFailure,
		results?: Array<PersistedCandidate & { candidateKey: string }>,
	): Promise<FinalizationRetryResolution | void>;
}

export interface FinalizationDependencies {
	store: FinalizationStore;
	persistCandidate(
		claim: FinalizationClaim,
		candidate: FinalizationCandidate,
		context?: { persistedCandidateChecked: true },
	): Promise<PersistedCandidate>;
	maxInlineImageBytes?: number;
}

export interface SettlementClaim {
	jobId: string;
	fundingSource?: "CREDITS" | "IMAGE_PASS";
	reservationId: string;
	reservedCredits: bigint;
	chargeCredits: bigint;
	readyOutputCount: number;
	providerCostMicros: bigint;
	failureCode?: string | null;
}

export interface SettlementStore {
	/** Null delegates to the legacy claim path; concrete results come from a committed transaction. */
	settleForJob?(payload: JobPayload): Promise<{ outcome: "SKIPPED" | "SETTLED" } | null>;
	claimSettlement(payload: JobPayload): Promise<SettlementClaim | null>;
	settle(claim: SettlementClaim): Promise<void>;
}

export interface SettlementDependencies {
	store: SettlementStore;
}

export interface ProviderCancellationClaim {
	jobId: string;
	attemptId: string;
	provider: ProviderKey;
	providerTaskId: string;
	leaseToken: string;
	idempotencyKey: string;
}

export interface ProviderCancellationBlocked {
	kind: "BLOCKED";
	reason: "ATTEMPT_LEASED";
	retryable: true;
}

export type ProviderCancellationClaimResult =
	| ProviderCancellationClaim
	| ProviderCancellationBlocked
	| null;

export type ProviderCancellationManualRecoveryCode =
	| "PROVIDER_CANCELLATION_UNCONFIRMED"
	| "PROVIDER_CANCELLATION_UNSUPPORTED";

export interface ProviderCancellationStore {
	claimProviderCancellation(payload: JobPayload): Promise<ProviderCancellationClaimResult>;
	confirmProviderCancellation(claim: ProviderCancellationClaim): Promise<boolean>;
	markProviderCancellationManualRecovery(
		claim: ProviderCancellationClaim,
		code: ProviderCancellationManualRecoveryCode,
	): Promise<boolean>;
	releaseProviderCancellation(claim: ProviderCancellationClaim): Promise<void>;
}

export interface ProviderCancellationDependencies {
	store: ProviderCancellationStore;
	getProvider(provider: ProviderKey): MediaProviderAdapter;
}

export interface ReconciliationLease {
	providerModelId?: string;
	phaseOwner?: import("@repo/database").ImagePhaseOwner;
	/** A late synchronous response is consumed only after a current DB lease. */
	completion?: { snapshot: ProviderTaskSnapshot; result: NormalizedResult };
	jobId: string;
	version: number;
	attemptId: string;
	provider: ProviderKey;
	providerTaskId?: string;
	statusUrl?: string;
	resultUrl?: string;
	leaseToken: string;
	staleAgeMinutes: number;
	/** Elapsed time since the persisted submission, measured by the database clock. */
	submissionAgeMs?: number | null;
	repairCount: number;
}

export interface ReconciliationStore {
	claimStale(input: {
		limit: number;
		leaseSeconds: number;
		now: Date;
		attemptId?: string;
	}): Promise<ReconciliationLease[]>;
	recordReconciled(
		lease: ReconciliationLease,
		snapshot: ProviderTaskSnapshot,
		result: NormalizedResult,
	): Promise<OutboxCommitResult | void>;
	releaseReconciliationLease(
		lease: ReconciliationLease,
		code: string,
		retryAt: Date,
	): Promise<void>;
	markUncertainForManualReconciliation(lease: ReconciliationLease, code?: string): Promise<void>;
}

/** Internal proof returned only after the verification transaction has committed. */
export interface VerificationCommitReceipt {
	assetId: string;
	generation: number;
	status: "READY" | "QUARANTINED";
	/** Existing or newly inserted durable rows, never speculative next-stage identities. */
	eventIds: string[];
}

/** Query-only completion observed at one validated database snapshot, not a new write. */
export interface VerificationTerminalObservation {
	assetId: string;
	generation: number;
	status: "READY" | "QUARANTINED" | "VERIFICATION_FAILED" | "DELETED";
	eventIds: string[];
}

export interface OutboxCommitResult {
	phaseOwner?: import("@repo/database").ImagePhaseOwner;
	phaseOwnershipLost?: true;
	/** True only after a transaction commits a new next-stage Outbox event. */
	outboxCommitted: boolean;
	/** Actual committed output polling event; never derived from a diagnostic trace. */
	outputReviewEventId?: string;
	/** Bound current image task; later ticks may use capacity reserved for result queries. */
	queryOnly?: true;
	verificationCommit?: VerificationCommitReceipt;
	verificationObservation?: VerificationTerminalObservation;
}

export interface ReconciliationDependencies {
	store: ReconciliationStore;
	getProvider(provider: ProviderKey): MediaProviderAdapter | RetrieveOnlyMediaProviderAdapter;
	now?: () => Date;
	schedulePolling?(attemptId: string): Promise<void>;
}

export interface GenerationPollingStore extends ReconciliationStore {
	getPollingState(attemptId: string): Promise<{
		pollAt: Date;
		leasedUntil?: Date | null;
		phaseOwner?: import("@repo/database").ImagePhaseOwner;
		phaseOwnershipLost?: true;
	} | null>;
}

export interface OutboxLease {
	id: string;
	eventType: string;
	aggregateId: string;
	payload: unknown;
	leaseToken: string;
	attempts: number;
	availableAt?: Date;
}

/** The durable executor has accepted work but has not yet confirmed completion. */
export class OutboxDeliveryPendingError extends Error {
	readonly code = "OUTBOX_DELIVERY_PENDING";

	constructor() {
		super("OUTBOX_DELIVERY_PENDING");
		this.name = "OutboxDeliveryPendingError";
	}
}

export interface OutboxStore {
	claimBatch(input: {
		scope?: "recovery" | "cleanup";
		workerId: string;
		limit: number;
		leaseSeconds: number;
		outputReviewEventId?: string;
		eventIds?: string[];
	}): Promise<OutboxLease[]>;
	complete(id: string, workerId: string, leaseToken: string): Promise<void>;
	defer?(input: {
		id: string;
		workerId: string;
		leaseToken: string;
		retryAt: Date;
		reason?: "MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED";
	}): Promise<void>;
	release(input: {
		id: string;
		workerId: string;
		leaseToken: string;
		errorCode: string;
		retryAt: Date;
	}): Promise<void>;
}

export interface OutboxDependencies {
	store: OutboxStore;
	deliver(event: OutboxLease): Promise<TaskContinuation | void>;
	now?: () => Date;
}
