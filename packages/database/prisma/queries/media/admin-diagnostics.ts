import { EZPIC_PRODUCT_KEYS, isImageAutomaticDeletionEnabled } from "@repo/config";
import {
	ACTIVE_VIDEO_MODELS,
	VIDEO_CUSTOMER_ACCESS_KEY,
	VIDEO_GENERATION_KEY,
} from "@repo/config/video-models";

import { Prisma } from "#prisma-runtime-client";

import { getSnapshotReader } from "../../client";
import type {
	CreditReservationStatus,
	GenerationAttemptStatus,
	GenerationJobStatus,
} from "../../generated/client";
import {
	type AdminSafeImageProductDefinition,
	type AdminSafeImageProductKey,
	type AdminSafeImageSelection,
	safeAdminImageSelection,
	validateAdminSafeImageProductDefinitions,
} from "./admin-safe-image-catalog";
import { guestAssetCleanupAllowed } from "./guest-asset-cleanup";
import { GUEST_RUNTIME_CONFIG_KEY, isGuestRuntimeConfigEnabledValue } from "./guest-runtime";
import type { MediaTransactionClient } from "./types";

interface AggregateCountAge {
	count: bigint;
	oldestAgeSeconds: number | null;
}

const GUEST_SAFETY_ACTOR = "system:guest-safety-monitor";

function bigintRatio(numerator: bigint, denominator: bigint): number | null {
	if (denominator === 0n) return null;
	return Number((numerator * 1_000_000n) / denominator) / 1_000_000;
}

export interface GuestOperationalSafetyInput {
	heldRiskMicros: bigint;
	committedRiskMicros: bigint;
	riskBudgetMicros: bigint | null;
	queueDepth: number;
	oldestQueueAgeSeconds: number;
	uncertainOlderThanTenMinutes: number;
	moderationErrorRate: number | null;
	watermarkFailures: number;
	billedSpendMismatch: number;
	overdueCleanupAssets: number;
}

export function evaluateGuestOperationalSafety(input: GuestOperationalSafetyInput) {
	const usedRiskMicros = input.heldRiskMicros + input.committedRiskMicros;
	const budget = input.riskBudgetMicros;
	const unlimited = budget === null;
	const budgetConfigured = budget === null || budget > 0n;
	const utilizationPercent =
		budget === null ? null : budget > 0n ? Number((usedRiskMicros * 10_000n) / budget) / 100 : 100;
	const thresholdPercent = utilizationPercent ?? 0;
	const riskState = unlimited
		? ("UNLIMITED" as const)
		: thresholdPercent >= 100
			? ("EXHAUSTED" as const)
			: thresholdPercent >= 90
				? ("CLOSED" as const)
				: thresholdPercent >= 75
					? ("SLOW" as const)
					: thresholdPercent >= 50
						? ("WARN" as const)
						: ("OK" as const);
	const warnings: string[] = [];
	const closureReasons: string[] = [];
	if (!budgetConfigured) closureReasons.push("RISK_BUDGET_CONFIGURATION");
	else if (thresholdPercent >= 90) closureReasons.push("RISK_BUDGET");
	else if (thresholdPercent >= 50) warnings.push("RISK_BUDGET");
	// Queue size and age are observations, never authority to close funded work.
	if (input.queueDepth > 20) warnings.push("QUEUE_DEPTH");
	if (input.oldestQueueAgeSeconds > 300) warnings.push("QUEUE_AGE");
	if (input.uncertainOlderThanTenMinutes > 0) warnings.push("UNCERTAIN_ATTEMPT_AGE");
	// Individual safety checks retry and queue outage permissions for review.
	if ((input.moderationErrorRate ?? 0) > 0.01) warnings.push("MODERATION_ERRORS");
	if (input.watermarkFailures > 0) closureReasons.push("WATERMARK_FAILURE");
	if (input.billedSpendMismatch > 0) closureReasons.push("BILLED_SPEND_MISMATCH");
	if (input.overdueCleanupAssets > 0) closureReasons.push("CLEANUP_OVERDUE");

	const admissionAction =
		thresholdPercent >= 100
			? ("REJECT" as const)
			: closureReasons.length > 0
				? ("CLOSE" as const)
				: thresholdPercent >= 75
					? ("SLOW" as const)
					: warnings.length > 0
						? ("WARN" as const)
						: ("OPEN" as const);
	return {
		usedRiskMicros,
		utilizationPercent,
		riskState,
		admissionAction,
		warnings,
		closureReasons,
		...(admissionAction === "CLOSE" || admissionAction === "REJECT"
			? { automaticOverride: { configKey: GUEST_RUNTIME_CONFIG_KEY, value: false as const } }
			: {}),
	};
}

export interface AdminMediaDiagnosticsOptions {
	guestEnvironmentEnabled?: boolean;
	guestPromotionPeriod?: string;
	guestRiskBudgetMicros?: bigint | null;
}

export interface MonitorGuestOperationalSafetyOptions extends AdminMediaDiagnosticsOptions {
	now?: Date;
}

const PAYMENT_EVENT_DIAGNOSTIC_LIMIT = 25;
const STRIPE_RECONCILIATION_DIAGNOSTIC_LIMIT = 25;

interface PaymentEventDiagnosticRow {
	id: string;
	status: string;
	attemptCount: number;
	lastTriggerAttempt: number | null;
	lastAttemptAt: Date | null;
	lastErrorClass: string | null;
}

const safeUncertainReasonCodes = new Set([
	"SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
	"TERMINAL_SUCCESS_WITHOUT_MEDIA",
	"PROVIDER_RECOVERY_UNAVAILABLE",
	"PROVIDER_ADAPTER_UNAVAILABLE",
	"PROVIDER_CANCELLATION_UNCONFIRMED",
	"PROVIDER_CANCELLATION_UNSUPPORTED",
	"QUOTED_ROUTE_UNAVAILABLE",
	"LEGACY_QUOTE_ROUTE_UNAVAILABLE",
]);
const explicitNoSubmitRecoveryCodes = [
	"PROVIDER_ADAPTER_UNAVAILABLE",
	"QUOTED_ROUTE_UNAVAILABLE",
	"LEGACY_QUOTE_ROUTE_UNAVAILABLE",
] as const;

export interface ListAdminUncertainGenerationAttemptsInput {
	limit?: number;
}

type EzPicProductKey = AdminSafeImageProductKey;

export interface AdminUncertainGenerationAttemptDiagnostic {
	ids: {
		attemptId: string;
		jobId: string;
		reservationId: string | null;
	};
	selection: AdminSafeImageSelection | null;
	status: {
		attempt: GenerationAttemptStatus;
		job: GenerationJobStatus;
	};
	timestamps: {
		createdAt: string;
		updatedAt: string;
		submittedAt: string | null;
		completedAt: string | null;
		lastProviderEventAt: string | null;
		nextReconcileAt: string | null;
	};
	retryCount: number;
	reservationStatus: CreditReservationStatus | null;
	reasonCode:
		| "SUBMISSION_UNCERTAIN"
		| "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION"
		| "TERMINAL_SUCCESS_WITHOUT_MEDIA"
		| "PROVIDER_RECOVERY_UNAVAILABLE"
		| "PROVIDER_ADAPTER_UNAVAILABLE"
		| "PROVIDER_CANCELLATION_UNCONFIRMED"
		| "PROVIDER_CANCELLATION_UNSUPPORTED"
		| "QUOTED_ROUTE_UNAVAILABLE"
		| "LEGACY_QUOTE_ROUTE_UNAVAILABLE";
}

function boundedLimit(value: number | undefined): number {
	if (value === undefined) return 20;
	if (!Number.isInteger(value)) throw new Error("Invalid uncertain attempt diagnostics limit");
	return Math.min(Math.max(value, 1), 100);
}

function safeUncertainReasonCode(
	value: string | null,
): AdminUncertainGenerationAttemptDiagnostic["reasonCode"] {
	return value && safeUncertainReasonCodes.has(value)
		? (value as Exclude<
				AdminUncertainGenerationAttemptDiagnostic["reasonCode"],
				"SUBMISSION_UNCERTAIN"
			>)
		: "SUBMISSION_UNCERTAIN";
}

function safeRuntimeOverrideTarget(
	configKey: string,
):
	| { scope: "GENERATION" | "GUEST" | "VIDEO" | "VIDEO_ACCESS"; productKey: null }
	| { scope: "VIDEO_MODEL"; productKey: string }
	| { scope: "PRODUCT"; productKey: EzPicProductKey }
	| null {
	if (configKey === "media.generation.enabled") {
		return { scope: "GENERATION", productKey: null };
	}
	if (configKey === GUEST_RUNTIME_CONFIG_KEY) return { scope: "GUEST", productKey: null };
	if (configKey === VIDEO_GENERATION_KEY) return { scope: "VIDEO", productKey: null };
	if (configKey === VIDEO_CUSTOMER_ACCESS_KEY) return { scope: "VIDEO_ACCESS", productKey: null };
	const prefix = "media.model.";
	const suffix = ".enabled";
	if (!configKey.startsWith(prefix) || !configKey.endsWith(suffix)) return null;
	const productKey = configKey.slice(prefix.length, -suffix.length);
	if (ACTIVE_VIDEO_MODELS.some((model) => model.productKey === productKey))
		return { scope: "VIDEO_MODEL", productKey };
	return EZPIC_PRODUCT_KEYS.includes(productKey as EzPicProductKey)
		? { scope: "PRODUCT", productKey: productKey as EzPicProductKey }
		: null;
}

/**
 * Returns only the administrator-facing recovery metadata needed to triage uncertain attempts.
 * Provider routes, task identifiers, endpoints, costs, and attempt snapshots deliberately never
 * enter the select projection. Product selections are returned only when they match the current
 * public product-specific image matrix.
 */
export async function listAdminUncertainGenerationAttempts(
	input: ListAdminUncertainGenerationAttemptsInput,
	client: MediaTransactionClient,
	productDefinitions: readonly AdminSafeImageProductDefinition[],
): Promise<AdminUncertainGenerationAttemptDiagnostic[]> {
	const products = validateAdminSafeImageProductDefinitions(productDefinitions);
	const attempts = await client.generationAttempt.findMany({
		where: {
			OR: [
				{ uncertainSubmission: true },
				{
					status: "NEEDS_RECONCILIATION",
					job: { failureCode: { in: [...explicitNoSubmitRecoveryCodes] } },
				},
			],
		},
		select: {
			id: true,
			status: true,
			reconciliationCount: true,
			createdAt: true,
			updatedAt: true,
			submittedAt: true,
			completedAt: true,
			lastProviderEventAt: true,
			nextReconcileAt: true,
			job: {
				select: {
					id: true,
					productKey: true,
					inputSnapshot: true,
					status: true,
					failureCode: true,
					reservation: { select: { id: true, status: true } },
				},
			},
		},
		orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
		take: boundedLimit(input.limit),
	});

	return attempts.map((attempt) => ({
		ids: {
			attemptId: attempt.id,
			jobId: attempt.job.id,
			reservationId: attempt.job.reservation?.id ?? null,
		},
		selection: safeAdminImageSelection(products, attempt.job.productKey, attempt.job.inputSnapshot),
		status: { attempt: attempt.status, job: attempt.job.status },
		timestamps: {
			createdAt: attempt.createdAt.toISOString(),
			updatedAt: attempt.updatedAt.toISOString(),
			submittedAt: attempt.submittedAt?.toISOString() ?? null,
			completedAt: attempt.completedAt?.toISOString() ?? null,
			lastProviderEventAt: attempt.lastProviderEventAt?.toISOString() ?? null,
			nextReconcileAt: attempt.nextReconcileAt?.toISOString() ?? null,
		},
		retryCount: attempt.reconciliationCount,
		reservationStatus: attempt.job.reservation?.status ?? null,
		reasonCode: safeUncertainReasonCode(attempt.job.failureCode),
	}));
}

interface StripeReconciliationCheckpointDiagnosticRow {
	id: string;
	status: string;
	stage: string;
	pages: number;
	failures: number;
	cutoff: Date | null;
	lastAttempt: Date | null;
	lastCompleted: Date | null;
	lastError: string | null;
	hasCursor: boolean;
	leaseActive: boolean;
}

interface HistoricalStripeRefundDiagnosticRow {
	refundId: string | null;
	reason:
		| "MISSING_LIFECYCLE"
		| "NON_SUCCEEDED_LIFECYCLE"
		| "FINALIZATION_MISSING"
		| "CREDIT_TOTAL_MISMATCH";
	lifecycleStatus: string | null;
	ledgerEntryCount: bigint;
	ledgerCredits: bigint;
	finalizedCredits: bigint | null;
	creditsFinalizedAt: Date | null;
	firstLedgerAt: Date;
	lastLedgerAt: Date;
}

interface HistoricalStripeRefundCountRow {
	needsReviewCount: bigint;
	missingLifecycleCount: bigint;
}

export async function getAdminMediaDiagnostics(
	client: MediaTransactionClient,
	options: AdminMediaDiagnosticsOptions = {},
) {
	const now = new Date();
	const [health, totals, generation, reconciliation, guest] = await Promise.all([
		getAdminMediaHealth(client, now),
		getAdminMediaTotals(client, now),
		getAdminMediaGenerationCounts(client, now),
		getAdminStripeReconciliationDiagnostics(client, now),
		getAdminGuestDiagnostics(client, now, options),
	]);
	return { ...health, ...totals, ...generation, ...reconciliation, guest };
}

export async function getAdminMediaHealth(client: MediaTransactionClient, now = new Date()) {
	const stalledBefore = new Date(now.getTime() - 15 * 60_000);
	const [
		queueRows,
		stalledJobs,
		needsReconciliation,
		outboxRows,
		eventRows,
		failedPaymentEvents,
		deadLetterPaymentEvents,
		ignoredPaymentEvents,
		overrides,
	] = await Promise.all([
		client.$queryRaw<Array<AggregateCountAge>>`
			SELECT COUNT(*)::bigint AS count,
			       EXTRACT(EPOCH FROM (now() - MIN("createdAt")))::double precision AS "oldestAgeSeconds"
			FROM "generation_job" WHERE "status" IN ('RESERVED', 'DISPATCH_QUEUED')`,
		client.generationJob.count({
			where: {
				status: { notIn: ["NEEDS_RECONCILIATION", "SUCCEEDED", "FAILED", "CANCELED"] },
				updatedAt: { lt: stalledBefore },
			},
		}),
		client.generationJob.count({ where: { status: "NEEDS_RECONCILIATION" } }),
		client.$queryRaw<Array<{ status: string; count: bigint; oldestAgeSeconds: number | null }>>`
			SELECT "status"::text AS status, COUNT(*)::bigint AS count,
			       EXTRACT(EPOCH FROM (now() - MIN("createdAt")))::double precision AS "oldestAgeSeconds"
			FROM "outbox_event" WHERE "status" IN ('PENDING', 'LEASED', 'DEAD_LETTER') GROUP BY "status"`,
		client.$queryRaw<
			Array<{
				generationFailed: bigint;
				paymentFailed: bigint;
				paymentDeadLetter: bigint;
				paymentIgnored: bigint;
			}>
		>`
			SELECT
			 (SELECT COUNT(*) FROM "provider_webhook_event" WHERE "status" = 'FAILED')::bigint AS "generationFailed",
			 (SELECT COUNT(*) FROM "payment_event" WHERE "status" = 'FAILED')::bigint AS "paymentFailed",
			 (SELECT COUNT(*) FROM "payment_event" WHERE "status" = 'DEAD_LETTER')::bigint AS "paymentDeadLetter",
			 (SELECT COUNT(*) FROM "payment_event" WHERE "status" = 'IGNORED')::bigint AS "paymentIgnored"`,
		client.paymentEvent.findMany({
			where: { status: "FAILED" },
			select: paymentEventDiagnosticSelect,
			orderBy: [{ lastAttemptAt: { sort: "desc", nulls: "last" } }, { receivedAt: "desc" }],
			take: PAYMENT_EVENT_DIAGNOSTIC_LIMIT,
		}),
		client.paymentEvent.findMany({
			where: { status: "DEAD_LETTER" },
			select: paymentEventDiagnosticSelect,
			orderBy: [{ lastAttemptAt: { sort: "desc", nulls: "last" } }, { receivedAt: "desc" }],
			take: PAYMENT_EVENT_DIAGNOSTIC_LIMIT,
		}),
		client.paymentEvent.findMany({
			where: { status: "IGNORED" },
			select: paymentEventDiagnosticSelect,
			orderBy: [{ lastAttemptAt: { sort: "desc", nulls: "last" } }, { receivedAt: "desc" }],
			take: PAYMENT_EVENT_DIAGNOSTIC_LIMIT,
		}),
		client.runtimeConfigOverride.findMany({
			where: {
				active: true,
				configKey: {
					in: [
						"media.generation.enabled",
						VIDEO_GENERATION_KEY,
						VIDEO_CUSTOMER_ACCESS_KEY,
						...ACTIVE_VIDEO_MODELS.map(({ productKey }) => `media.model.${productKey}.enabled`),
						GUEST_RUNTIME_CONFIG_KEY,
						...EZPIC_PRODUCT_KEYS.map((productKey) => `media.model.${productKey}.enabled`),
					],
				},
			},
			select: {
				id: true,
				configKey: true,
				version: true,
				value: true,
				createdAt: true,
			},
			orderBy: { version: "desc" },
		}),
	]);
	const queue = queueRows[0] ?? { count: 0n, oldestAgeSeconds: null };
	const pendingOutbox = outboxRows.find((row) => row.status === "PENDING");
	const leasedOutbox = outboxRows.find((row) => row.status === "LEASED");
	const deadOutbox = outboxRows.find((row) => row.status === "DEAD_LETTER");
	const oldestOutbox = Math.max(0, ...outboxRows.map((row) => row.oldestAgeSeconds ?? 0));
	const events = eventRows[0] ?? {
		generationFailed: 0n,
		paymentFailed: 0n,
		paymentDeadLetter: 0n,
		paymentIgnored: 0n,
	};
	return {
		generatedAt: now.toISOString(),
		queue: {
			depth: Number(queue.count),
			oldestAgeSeconds: Math.max(0, Math.round(queue.oldestAgeSeconds ?? 0)),
			stalledJobs,
			needsReconciliation,
		},
		outbox: {
			pending: Number((pendingOutbox?.count ?? 0n) + (leasedOutbox?.count ?? 0n)),
			deadLetter: Number(deadOutbox?.count ?? 0n),
			oldestAgeSeconds: Math.round(oldestOutbox),
		},
		events: {
			generationFailed: Number(events.generationFailed),
			payment: {
				failed: paymentEventDiagnosticBucket(events.paymentFailed, failedPaymentEvents),
				deadLetter: paymentEventDiagnosticBucket(events.paymentDeadLetter, deadLetterPaymentEvents),
				ignored: paymentEventDiagnosticBucket(events.paymentIgnored, ignoredPaymentEvents),
			},
		},
		overrides: overrides.flatMap((item) => {
			const target = safeRuntimeOverrideTarget(item.configKey);
			return target
				? [
						{
							id: item.id,
							...target,
							version: item.version,
							enabled: item.value === true,
							createdAt: item.createdAt.toISOString(),
						},
					]
				: [];
		}),
	};
}

export async function getAdminMediaTotals(client: MediaTransactionClient, now = new Date()) {
	const [storageRows, reservedStorage, creditRows, settledRows] = await Promise.all([
		client.$queryRaw<Array<{ readyAssets: bigint; readyBytes: bigint }>>`
			SELECT COUNT(*)::bigint AS "readyAssets", COALESCE(SUM("byteSize"),0)::bigint AS "readyBytes"
			FROM "media_asset" WHERE "status" = 'READY'`,
		client.storageUsageReservation.aggregate({
			where: { status: "ACTIVE" },
			_sum: { bytes: true },
		}),
		client.$queryRaw<Array<{ spendable: bigint; reserved: bigint; debt: bigint }>>`
			SELECT COALESCE(SUM("spendableCredits"),0)::bigint AS spendable,
			 COALESCE(SUM("reservedCredits"),0)::bigint AS reserved,
			 COALESCE(SUM("creditDebt"),0)::bigint AS debt FROM "credit_account"`,
		client.creditLedgerEntry.aggregate({ where: { type: "SETTLE" }, _sum: { amount: true } }),
	]);
	const storage = storageRows[0] ?? { readyAssets: 0n, readyBytes: 0n };
	const credits = creditRows[0] ?? { spendable: 0n, reserved: 0n, debt: 0n };
	return {
		generatedAt: now.toISOString(),
		storage: {
			readyAssets: Number(storage.readyAssets),
			readyBytes: storage.readyBytes.toString(),
			reservedBytes: (reservedStorage._sum.bytes ?? 0n).toString(),
		},
		credits: {
			spendable: credits.spendable.toString(),
			reserved: credits.reserved.toString(),
			debt: credits.debt.toString(),
			settled: (settledRows._sum.amount ?? 0n).toString(),
		},
	};
}

async function getAdminMediaGenerationCounts(client: MediaTransactionClient, now = new Date()) {
	const dayStart = new Date(now);
	dayStart.setUTCHours(0, 0, 0, 0);

	const [generationRows] = await Promise.all([
		client.$queryRaw<
			Array<{
				succeeded: bigint;
				failed: bigint;
				running: bigint;
			}>
		>`
			SELECT COUNT(*) FILTER (WHERE "status" = 'SUCCEEDED')::bigint AS succeeded,
			 COUNT(*) FILTER (WHERE "status" = 'FAILED')::bigint AS failed,
			 COUNT(*) FILTER (WHERE "status" IN ('CREATED','SUBMISSION_UNCERTAIN','SUBMITTED','RUNNING'))::bigint AS running
			FROM "generation_attempt" WHERE "createdAt" >= ${dayStart}`,
	]);
	const generation = generationRows[0] ?? { succeeded: 0n, failed: 0n, running: 0n };
	return {
		generatedAt: now.toISOString(),
		generation: {
			succeeded: Number(generation.succeeded),
			failed: Number(generation.failed),
			running: Number(generation.running),
		},
	};
}

async function getAdminStripeReconciliationDiagnostics(
	client: MediaTransactionClient,
	now = new Date(),
) {
	const [
		stripeReconciliationCheckpoints,
		openStripeReconciliationIssueCount,
		openStripeReconciliationIssues,
		historicalStripeRefundCountRows,
		historicalStripeRefundRows,
	] = await Promise.all([
		client.$queryRaw<Array<StripeReconciliationCheckpointDiagnosticRow>>`
			SELECT "id", "status"::text AS status,
			       "stage"::text AS stage,
			       "pagesProcessed" AS pages,
			       "failureCount" AS failures,
			       "sweepCutoff" AS cutoff,
			       "lastAttemptAt" AS "lastAttempt",
			       "lastCompletedAt" AS "lastCompleted",
			       "lastErrorCode" AS "lastError",
			       ("cursor" IS NOT NULL) AS "hasCursor",
			       COALESCE(("status" = 'RUNNING'
			        AND "leaseToken" IS NOT NULL
			        AND "leasedUntil" > now()), false) AS "leaseActive"
			FROM "stripe_reconciliation_checkpoint"
			WHERE "provider" = 'stripe'
			LIMIT 1`,
		client.stripeReconciliationIssue.count({
			where: { provider: "stripe", status: "OPEN" },
		}),
		client.stripeReconciliationIssue.findMany({
			where: { provider: "stripe", status: "OPEN" },
			select: {
				id: true,
				code: true,
				entityType: true,
				stage: true,
				occurrences: true,
				firstSeenAt: true,
				lastSeenAt: true,
			},
			orderBy: [{ lastSeenAt: "desc" }, { id: "desc" }],
			take: STRIPE_RECONCILIATION_DIAGNOSTIC_LIMIT,
		}),
		client.$queryRaw<Array<HistoricalStripeRefundCountRow>>`
			WITH legacy_refund AS (
				SELECT split_part(entry."referenceKey", ':', 2) AS "providerRefundId",
				       SUM(entry."amount")::bigint AS "ledgerCredits"
				FROM "credit_ledger_entry" entry
				WHERE entry."type" = 'REFUND'
				  AND entry."referenceKey" LIKE 'stripe-refund:%'
				  AND entry."referenceKey" ~ '^stripe-refund:re_[A-Za-z0-9_-]+:[^:]+$'
				GROUP BY split_part(entry."referenceKey", ':', 2)
			), compensated_repair AS (
				SELECT refund."providerRefundId", authority."approvedCredits"
				FROM "stripe_refund_repair_authority" authority
				JOIN "stripe_refund_repair_receipt" receipt
				  ON receipt."authorityId" = authority."id"
				 AND receipt."compensatedCredits" = authority."approvedCredits"
				JOIN "stripe_refund" refund ON refund."id" = authority."refundId"
				JOIN "stripe_reconciliation_issue" issue
				  ON issue."id" = authority."issueId"
				 AND issue."provider" = 'stripe'
				 AND issue."entityType" = 'REFUND'
				 AND issue."providerObjectId" = refund."providerRefundId"
				 AND issue."code" = 'STRIPE_LEGACY_REFUND_REPAIR_REQUIRED'
				 AND issue."issueKey" =
				     'stripe:REFUND:' || refund."providerRefundId" || ':STRIPE_LEGACY_REFUND_REPAIR_REQUIRED'
				 AND issue."status" = 'RESOLVED'
				JOIN "credit_ledger_entry" compensation
				  ON compensation."type" IN ('GRANT', 'DEBT_REPAYMENT')
				 AND compensation."metadata" #>> '{command,metadata,authorityId}' = authority."id"
				 AND compensation."metadata" #>> '{command,metadata,providerRefundId}' =
				     refund."providerRefundId"
				WHERE authority."action" = 'COMPENSATE_FAILED_OR_CANCELED'
				GROUP BY refund."providerRefundId", authority."id", authority."approvedCredits"
				HAVING SUM(compensation."amount") = authority."approvedCredits"
			)
			SELECT COUNT(*) FILTER (
			         WHERE (
			                 refund."id" IS NULL
			                 OR refund."status" <> 'SUCCEEDED'
			                 OR refund."creditsFinalizedAt" IS NULL
			                 OR refund."finalizedCredits" < legacy."ledgerCredits"
			               )
			           AND NOT EXISTS (
			                 SELECT 1 FROM compensated_repair repair
			                 WHERE repair."providerRefundId" = legacy."providerRefundId"
			                   AND repair."approvedCredits" = legacy."ledgerCredits"
			               )
			       )::bigint AS "needsReviewCount",
			       COUNT(*) FILTER (WHERE refund."id" IS NULL)::bigint AS "missingLifecycleCount"
			FROM legacy_refund legacy
			LEFT JOIN "stripe_refund" refund
			  ON refund."provider" = 'stripe'
			 AND refund."providerRefundId" = legacy."providerRefundId"`,
		client.$queryRaw<Array<HistoricalStripeRefundDiagnosticRow>>`
			WITH legacy_refund AS (
				SELECT split_part(entry."referenceKey", ':', 2) AS "providerRefundId",
				       COUNT(*)::bigint AS "ledgerEntryCount",
				       SUM(entry."amount")::bigint AS "ledgerCredits",
				       MIN(entry."createdAt") AS "firstLedgerAt",
				       MAX(entry."createdAt") AS "lastLedgerAt"
				FROM "credit_ledger_entry" entry
				WHERE entry."type" = 'REFUND'
				  AND entry."referenceKey" LIKE 'stripe-refund:%'
				  AND entry."referenceKey" ~ '^stripe-refund:re_[A-Za-z0-9_-]+:[^:]+$'
				GROUP BY split_part(entry."referenceKey", ':', 2)
			), compensated_repair AS (
				SELECT refund."providerRefundId", authority."approvedCredits"
				FROM "stripe_refund_repair_authority" authority
				JOIN "stripe_refund_repair_receipt" receipt
				  ON receipt."authorityId" = authority."id"
				 AND receipt."compensatedCredits" = authority."approvedCredits"
				JOIN "stripe_refund" refund ON refund."id" = authority."refundId"
				JOIN "stripe_reconciliation_issue" issue
				  ON issue."id" = authority."issueId"
				 AND issue."provider" = 'stripe'
				 AND issue."entityType" = 'REFUND'
				 AND issue."providerObjectId" = refund."providerRefundId"
				 AND issue."code" = 'STRIPE_LEGACY_REFUND_REPAIR_REQUIRED'
				 AND issue."issueKey" =
				     'stripe:REFUND:' || refund."providerRefundId" || ':STRIPE_LEGACY_REFUND_REPAIR_REQUIRED'
				 AND issue."status" = 'RESOLVED'
				JOIN "credit_ledger_entry" compensation
				  ON compensation."type" IN ('GRANT', 'DEBT_REPAYMENT')
				 AND compensation."metadata" #>> '{command,metadata,authorityId}' = authority."id"
				 AND compensation."metadata" #>> '{command,metadata,providerRefundId}' =
				     refund."providerRefundId"
				WHERE authority."action" = 'COMPENSATE_FAILED_OR_CANCELED'
				GROUP BY refund."providerRefundId", authority."id", authority."approvedCredits"
				HAVING SUM(compensation."amount") = authority."approvedCredits"
			)
			SELECT refund."id" AS "refundId",
			       CASE
			         WHEN refund."id" IS NULL THEN 'MISSING_LIFECYCLE'
			         WHEN refund."status" <> 'SUCCEEDED' THEN 'NON_SUCCEEDED_LIFECYCLE'
			         WHEN refund."creditsFinalizedAt" IS NULL THEN 'FINALIZATION_MISSING'
			         ELSE 'CREDIT_TOTAL_MISMATCH'
			       END AS reason,
			       refund."status"::text AS "lifecycleStatus",
			       legacy."ledgerEntryCount",
			       legacy."ledgerCredits",
			       refund."finalizedCredits",
			       refund."creditsFinalizedAt",
			       legacy."firstLedgerAt",
			       legacy."lastLedgerAt"
			FROM legacy_refund legacy
			LEFT JOIN "stripe_refund" refund
			  ON refund."provider" = 'stripe'
			 AND refund."providerRefundId" = legacy."providerRefundId"
			WHERE (
				refund."id" IS NULL
				OR refund."status" <> 'SUCCEEDED'
				OR refund."creditsFinalizedAt" IS NULL
				OR refund."finalizedCredits" < legacy."ledgerCredits"
			)
			  AND NOT EXISTS (
				SELECT 1 FROM compensated_repair repair
				WHERE repair."providerRefundId" = legacy."providerRefundId"
				  AND repair."approvedCredits" = legacy."ledgerCredits"
			  )
			ORDER BY legacy."lastLedgerAt" DESC, legacy."providerRefundId" DESC
			LIMIT ${STRIPE_RECONCILIATION_DIAGNOSTIC_LIMIT}`,
	]);
	const stripeReconciliationCheckpoint = stripeReconciliationCheckpoints[0];
	const historicalStripeRefundCounts = historicalStripeRefundCountRows[0] ?? {
		needsReviewCount: 0n,
		missingLifecycleCount: 0n,
	};
	return {
		generatedAt: now.toISOString(),
		stripeReconciliation: {
			checkpoint: stripeReconciliationCheckpoint
				? {
						id: stripeReconciliationCheckpoint.id,
						status: stripeReconciliationCheckpoint.status,
						stage: stripeReconciliationCheckpoint.stage,
						pages: stripeReconciliationCheckpoint.pages,
						failures: stripeReconciliationCheckpoint.failures,
						cutoff: stripeReconciliationCheckpoint.cutoff?.toISOString() ?? null,
						lastAttempt: stripeReconciliationCheckpoint.lastAttempt?.toISOString() ?? null,
						lastCompleted: stripeReconciliationCheckpoint.lastCompleted?.toISOString() ?? null,
						lastError: safeStripeDiagnosticCode(stripeReconciliationCheckpoint.lastError),
						hasCursor: stripeReconciliationCheckpoint.hasCursor,
						leaseActive: stripeReconciliationCheckpoint.leaseActive,
					}
				: null,
			issues: {
				openCount: openStripeReconciliationIssueCount,
				items: openStripeReconciliationIssues.map((issue) => ({
					id: issue.id,
					code: safeStripeDiagnosticCode(issue.code) ?? "STRIPE_RECONCILIATION_ERROR_REDACTED",
					entityType: issue.entityType,
					stage: issue.stage,
					occurrences: issue.occurrences,
					firstSeenAt: issue.firstSeenAt.toISOString(),
					lastSeenAt: issue.lastSeenAt.toISOString(),
				})),
			},
			historicalRefunds: {
				needsReviewCount: Number(historicalStripeRefundCounts.needsReviewCount),
				missingLifecycleCount: Number(historicalStripeRefundCounts.missingLifecycleCount),
				items: historicalStripeRefundRows.map((refund) => ({
					refundId: refund.refundId,
					reason: refund.reason,
					lifecycleStatus: refund.lifecycleStatus,
					ledgerEntryCount: Number(refund.ledgerEntryCount),
					ledgerCredits: refund.ledgerCredits.toString(),
					finalizedCredits: refund.finalizedCredits?.toString() ?? null,
					creditsFinalizedAt: refund.creditsFinalizedAt?.toISOString() ?? null,
					firstLedgerAt: refund.firstLedgerAt.toISOString(),
					lastLedgerAt: refund.lastLedgerAt.toISOString(),
				})),
			},
		},
	};
}

interface GuestDiagnosticRow {
	accepted: bigint;
	queueDepth: bigint;
	oldestQueueAgeSeconds: number | null;
	waitP50Ms: bigint | null;
	waitP95Ms: bigint | null;
	waitSampleCount: bigint;
	invalidWaitSampleCount: bigint;
	expiredBeforeDispatch: bigint;
	heldRiskMicros: bigint;
	committedRiskMicros: bigint;
	releasedRiskMicros: bigint;
	sponsorGranted: bigint;
	sponsorReserved: bigint;
	sponsorSettled: bigint;
	sponsorReleased: bigint;
	attemptAccepted: bigint;
	attemptRejected: bigint;
	attemptUncertain: bigint;
	uncertainOlderThanTenMinutes: bigint;
	reportedCostCovered: bigint;
	reportedCostMissing: bigint;
	billedSpendMismatch: bigint;
	moderationApproved: bigint;
	moderationRejected: bigint;
	moderationErrors: bigint;
	moderationTotal: bigint;
	watermarkSucceeded: bigint;
	watermarkFailed: bigint;
	readyResults: bigint;
	grantsCompleted: bigint;
	expiredGrants: bigint;
	expiredAssets: bigint;
	overdueAssets: bigint;
	cleanupDeadLetterEvents: bigint;
	oldestOverdueSeconds: number | null;
}

interface GuestDenialRow {
	reason: string;
	count: bigint;
}

export async function getAdminGuestDiagnostics(
	client: MediaTransactionClient,
	now: Date,
	options: AdminMediaDiagnosticsOptions,
	applyAutomaticGuestClosure = false,
) {
	const uncertainBefore = new Date(now.getTime() - 10 * 60_000);
	const cleanupOverdueBefore = new Date(now.getTime() - 30 * 60_000);
	const promotionPeriod = options.guestPromotionPeriod ?? "";
	const denialScopePrefix = `guest-denial:${promotionPeriod}:`;
	const [rows, denialRows, runtimeOverride] = await Promise.all([
		client.$queryRaw<Array<GuestDiagnosticRow>>`
			WITH guest_trial AS (
				SELECT "id", "frozenQuotedRiskMicros", "riskState"
				FROM "guest_media_trial" WHERE "promotionPeriod" = ${promotionPeriod}
			), guest_job AS (
				SELECT job."id", job."status", job."createdAt", job."failureCode", trial."frozenQuotedRiskMicros"
				FROM "generation_job" job
				JOIN guest_trial trial ON trial."id" = job."guestTrialId"
				WHERE job."serviceClass" = 'GUEST_SLOW'::"GenerationServiceClass"
			), guest_attempt AS (
				SELECT attempt."jobId", attempt."status", attempt."createdAt", attempt."uncertainSubmission",
				       attempt."providerCostMicros", job."frozenQuotedRiskMicros"
				FROM "generation_attempt" attempt
				JOIN guest_job job ON job."id" = attempt."jobId"
			), first_attempt AS (
				SELECT "jobId", MIN("createdAt") AS "firstAttemptAt"
				FROM guest_attempt GROUP BY "jobId"
			), guest_asset AS (
				SELECT DISTINCT asset."id", asset."kind", asset."status", asset."watermarkVersion",
				       asset."watermarkedAt", asset."cleanStagingDeletedAt", asset."deleteAfter", asset."deletedAt",
				       ${guestAssetCleanupAllowed(isImageAutomaticDeletionEnabled())} AS "automaticCleanupAllowed"
				FROM "media_asset" asset
				JOIN "generation_job_asset" binding ON binding."assetId" = asset."id"
				JOIN guest_job job ON job."id" = binding."jobId"
				WHERE asset."retentionClass" = 'GUEST_TRIAL'::"MediaRetentionClass"
			), latest_moderation AS (
				SELECT DISTINCT ON (result."assetId") result."assetId", result."status"::text AS status
				FROM "asset_moderation_result" result
				JOIN guest_asset asset ON asset."id" = result."assetId"
				ORDER BY result."assetId", result."verificationGeneration" DESC,
				         result."attemptNumber" DESC, result."createdAt" DESC, result."id" DESC
			)
			SELECT
			 (SELECT COUNT(*) FROM guest_trial)::bigint AS accepted,
			 COUNT(*) FILTER (WHERE job."status" IN ('RESERVED','DISPATCH_QUEUED'))::bigint AS "queueDepth",
			 EXTRACT(EPOCH FROM (${now} - MIN(job."createdAt") FILTER
			   (WHERE job."status" IN ('RESERVED','DISPATCH_QUEUED'))))::double precision AS "oldestQueueAgeSeconds",
			 ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY
			   EXTRACT(EPOCH FROM (first_attempt."firstAttemptAt" - job."createdAt")) * 1000)
			   FILTER (WHERE first_attempt."firstAttemptAt" >= job."createdAt"))::numeric)::bigint AS "waitP50Ms",
			 ROUND((percentile_cont(0.95) WITHIN GROUP (ORDER BY
			   EXTRACT(EPOCH FROM (first_attempt."firstAttemptAt" - job."createdAt")) * 1000)
			   FILTER (WHERE first_attempt."firstAttemptAt" >= job."createdAt"))::numeric)::bigint AS "waitP95Ms",
			 COUNT(*) FILTER (WHERE first_attempt."firstAttemptAt" >= job."createdAt")::bigint AS "waitSampleCount",
			 COUNT(*) FILTER (WHERE first_attempt."firstAttemptAt" < job."createdAt")::bigint AS "invalidWaitSampleCount",
			 COUNT(*) FILTER (WHERE job."failureCode" = 'GUEST_QUEUE_EXPIRED')::bigint AS "expiredBeforeDispatch",
			 COALESCE((SELECT SUM(trial."frozenQuotedRiskMicros") FROM guest_trial trial
			   WHERE trial."riskState" = 'HELD'::"GuestRiskState"), 0)::bigint AS "heldRiskMicros",
			 COALESCE((SELECT SUM(trial."frozenQuotedRiskMicros") FROM guest_trial trial
			   WHERE trial."riskState" = 'COMMITTED'::"GuestRiskState"), 0)::bigint AS "committedRiskMicros",
			 COALESCE((SELECT SUM(trial."frozenQuotedRiskMicros") FROM guest_trial trial
			   WHERE trial."riskState" = 'RELEASED'::"GuestRiskState"), 0)::bigint AS "releasedRiskMicros",
			 COALESCE((SELECT SUM(entry."amount") FROM "credit_ledger_entry" entry
			   JOIN guest_trial trial
			     ON entry."referenceKey" = 'guest-trial:' || trial."id" || ':grant'
			   WHERE entry."type" = 'GRANT'::"CreditLedgerEntryType"), 0)::bigint AS "sponsorGranted",
			 COALESCE(SUM(reservation."amount"), 0)::bigint AS "sponsorReserved",
			 COALESCE(SUM(reservation."settledAmount"), 0)::bigint AS "sponsorSettled",
			 COALESCE(SUM(reservation."releasedAmount"), 0)::bigint AS "sponsorReleased",
			 (SELECT COUNT(*) FROM guest_attempt attempt
			   WHERE attempt."status" IN ('SUBMITTED','RUNNING','SUCCEEDED'))::bigint AS "attemptAccepted",
			 (SELECT COUNT(*) FROM guest_attempt attempt
			   WHERE attempt."status" IN ('FAILED','CANCELED'))::bigint AS "attemptRejected",
			 (SELECT COUNT(*) FROM guest_attempt attempt
			   WHERE attempt."uncertainSubmission" = true OR attempt."status" = 'SUBMISSION_UNCERTAIN')::bigint AS "attemptUncertain",
			 (SELECT COUNT(*) FROM guest_attempt attempt
			   WHERE (attempt."uncertainSubmission" = true OR attempt."status" = 'SUBMISSION_UNCERTAIN')
			     AND attempt."createdAt" < ${uncertainBefore})::bigint AS "uncertainOlderThanTenMinutes",
			 (SELECT COUNT(*) FROM guest_attempt attempt WHERE attempt."providerCostMicros" IS NOT NULL)::bigint AS "reportedCostCovered",
			 (SELECT COUNT(*) FROM guest_attempt attempt WHERE attempt."providerCostMicros" IS NULL)::bigint AS "reportedCostMissing",
			 (SELECT COUNT(*) FROM guest_attempt attempt
			   WHERE attempt."providerCostMicros" > attempt."frozenQuotedRiskMicros")::bigint AS "billedSpendMismatch",
			 (SELECT COUNT(*) FROM latest_moderation WHERE status = 'APPROVED')::bigint AS "moderationApproved",
			 (SELECT COUNT(*) FROM latest_moderation WHERE status IN ('REJECTED','REVIEW'))::bigint AS "moderationRejected",
			 (SELECT COUNT(*) FROM latest_moderation WHERE status = 'ERROR')::bigint AS "moderationErrors",
			 (SELECT COUNT(*) FROM latest_moderation)::bigint AS "moderationTotal",
			 (SELECT COUNT(*) FROM guest_asset asset
			   WHERE asset."kind" = 'OUTPUT' AND asset."watermarkVersion" IS NOT NULL
			     AND asset."watermarkedAt" IS NOT NULL
             AND (asset."cleanStagingDeletedAt" IS NOT NULL OR asset."watermarkVersion" = 'ezpic-guest-origin-v1'))::bigint AS "watermarkSucceeded",
			 COUNT(*) FILTER (WHERE job."failureCode" LIKE 'GUEST%WATERMARK%')::bigint AS "watermarkFailed",
			 (SELECT COUNT(*) FROM guest_asset asset
			   WHERE asset."kind" = 'OUTPUT' AND asset."status" = 'READY'
			     AND asset."watermarkVersion" IS NOT NULL)::bigint AS "readyResults",
			 (SELECT COUNT(*) FROM "guest_result_access_grant" grant_row
			   JOIN guest_trial trial ON trial."id" = grant_row."trialId"
			   WHERE grant_row."consumedAt" IS NOT NULL)::bigint AS "grantsCompleted",
			 (SELECT COUNT(*) FROM "guest_result_access_grant" grant_row
			   JOIN guest_trial trial ON trial."id" = grant_row."trialId"
			   WHERE grant_row."expiresAt" <= ${now})::bigint AS "expiredGrants",
			 (SELECT COUNT(*) FROM guest_asset asset
			   WHERE asset."deleteAfter" <= ${now} AND asset."deletedAt" IS NULL)::bigint AS "expiredAssets",
			 -- Policy-retained images are still expired, but cannot be overdue for automatic deletion.
			 (SELECT COUNT(*) FROM guest_asset asset
			   WHERE asset."automaticCleanupAllowed" AND asset."deleteAfter" <= ${cleanupOverdueBefore}
			     AND asset."deletedAt" IS NULL)::bigint AS "overdueAssets",
			 (SELECT COUNT(*) FROM "outbox_event" outbox
			   JOIN guest_asset asset ON asset."id" = outbox."aggregateId"
			   WHERE outbox."status" = 'DEAD_LETTER' AND outbox."eventType" IN
			     ('MEDIA_OBJECT_DELETE','MEDIA_UPLOAD_CLEANUP','MEDIA_MULTIPART_ABORT'))::bigint AS "cleanupDeadLetterEvents",
			 EXTRACT(EPOCH FROM (${now} - (SELECT MIN(asset."deleteAfter") FROM guest_asset asset
			   WHERE asset."automaticCleanupAllowed" AND asset."deleteAfter" <= ${cleanupOverdueBefore}
			     AND asset."deletedAt" IS NULL)))::double precision AS "oldestOverdueSeconds"
			FROM guest_job job
			LEFT JOIN first_attempt ON first_attempt."jobId" = job."id"
			LEFT JOIN "credit_reservation" reservation ON reservation."jobId" = job."id"`,
		client.$queryRaw<Array<GuestDenialRow>>`
			SELECT substr("scope", char_length(${denialScopePrefix}) + 1) AS reason,
			       SUM("rejectionCount")::bigint AS count
			FROM "guest_abuse_bucket"
			WHERE left("scope", char_length(${denialScopePrefix})) = ${denialScopePrefix}
			  AND "rejectionCount" > 0
			GROUP BY reason
			ORDER BY reason`,
		client.runtimeConfigOverride.findFirst({
			where: { configKey: GUEST_RUNTIME_CONFIG_KEY, active: true },
			select: { value: true },
			orderBy: { version: "desc" },
		}),
	]);
	const row = rows[0] ?? emptyGuestDiagnosticRow();
	const moderationErrorRate = bigintRatio(row.moderationErrors, row.moderationTotal);
	const safety = evaluateGuestOperationalSafety({
		heldRiskMicros: row.heldRiskMicros,
		committedRiskMicros: row.committedRiskMicros,
		riskBudgetMicros:
			options.guestRiskBudgetMicros === undefined ? 0n : options.guestRiskBudgetMicros,
		queueDepth: Number(row.queueDepth),
		oldestQueueAgeSeconds: Math.max(0, Math.round(row.oldestQueueAgeSeconds ?? 0)),
		uncertainOlderThanTenMinutes: Number(row.uncertainOlderThanTenMinutes),
		moderationErrorRate,
		watermarkFailures: Number(row.watermarkFailed),
		billedSpendMismatch: Number(row.billedSpendMismatch),
		overdueCleanupAssets: Number(row.overdueAssets),
	});
	let runtimeEnabled = runtimeOverride
		? isGuestRuntimeConfigEnabledValue(runtimeOverride.value)
		: false;
	if (
		options.guestEnvironmentEnabled === true &&
		applyAutomaticGuestClosure &&
		safety.automaticOverride &&
		runtimeEnabled
	) {
		await closeGuestAdmissionForSafety(safety.closureReasons, client);
		runtimeEnabled = false;
	}
	return {
		admission: {
			accepted: Number(row.accepted),
			deniedByReason: denialRows.map((denial) => ({
				reason: denial.reason,
				count: Number(denial.count),
			})),
		},
		queue: {
			depth: Number(row.queueDepth),
			oldestAgeSeconds: Math.max(0, Math.round(row.oldestQueueAgeSeconds ?? 0)),
			waitMs: {
				p50: row.waitP50Ms === null || row.waitP50Ms < 0n ? null : Number(row.waitP50Ms),
				p95: row.waitP95Ms === null || row.waitP95Ms < 0n ? null : Number(row.waitP95Ms),
				sampleCount: Number(row.waitSampleCount),
				invalidSampleCount: Number(row.invalidWaitSampleCount),
			},
			expiredBeforeDispatch: Number(row.expiredBeforeDispatch),
		},
		risk: {
			utilizationPercent: safety.utilizationPercent,
			state: safety.riskState,
		},
		sponsorCredits: {
			granted: row.sponsorGranted.toString(),
			reserved: row.sponsorReserved.toString(),
			settled: row.sponsorSettled.toString(),
			released: row.sponsorReleased.toString(),
		},
		attempts: {
			accepted: Number(row.attemptAccepted),
			rejected: Number(row.attemptRejected),
			uncertain: Number(row.attemptUncertain),
			uncertainOlderThanTenMinutes: Number(row.uncertainOlderThanTenMinutes),
			billingEvidencePresent: Number(row.reportedCostCovered),
			billingEvidenceMissing: Number(row.reportedCostMissing),
			billingMismatch: Number(row.billedSpendMismatch),
		},
		moderation: {
			approved: Number(row.moderationApproved),
			rejected: Number(row.moderationRejected),
			errors: Number(row.moderationErrors),
			errorRate: moderationErrorRate,
		},
		watermark: {
			succeeded: Number(row.watermarkSucceeded),
			failed: Number(row.watermarkFailed),
		},
		resultAccess: {
			ready: Number(row.readyResults),
			grantsCompleted: Number(row.grantsCompleted),
			expiredGrants: Number(row.expiredGrants),
		},
		cleanup: {
			expiredAssets: Number(row.expiredAssets),
			overdueAssets: Number(row.overdueAssets),
			deadLetterEvents: Number(row.cleanupDeadLetterEvents),
			oldestOverdueSeconds: Math.max(0, Math.round(row.oldestOverdueSeconds ?? 0)),
		},
		controls: {
			environmentEnabled: options.guestEnvironmentEnabled === true,
			runtimeEnabled,
			admissionOpen:
				options.guestEnvironmentEnabled === true && runtimeEnabled && !safety.automaticOverride,
			automaticClosureReasons: safety.closureReasons,
		},
	};
}

export type GuestSafetyFacts = {
	heldRiskMicros: string;
	committedRiskMicros: string;
	watermarkFailure: boolean;
	billedSpendMismatch: boolean;
	overdueCleanup: boolean;
};

// The scheduler and the authoritative monitor use identical evidence and thresholds.
// Encode the amounts as text to keep the embedded JSON projection integer-exact.
function guestSafetyFactsSql(options: MonitorGuestOperationalSafetyOptions, autoDelete: boolean) {
	const promotionPeriod = options.guestPromotionPeriod ?? "";
	const riskBudgetMicros =
		options.guestRiskBudgetMicros === undefined ? 0n : options.guestRiskBudgetMicros;
	// Unlimited/invalid budgets need no historical sum: the policy alone decides
	// their budget action. This is the guest campaign budget, not a site-wide cap.
	const riskTotals =
		riskBudgetMicros !== null && riskBudgetMicros > 0n
			? Prisma.sql`SELECT
				COALESCE(SUM("frozenQuotedRiskMicros") FILTER (WHERE "riskState" = 'HELD'), 0) AS "heldRiskMicros",
				COALESCE(SUM("frozenQuotedRiskMicros") FILTER (WHERE "riskState" = 'COMMITTED'), 0) AS "committedRiskMicros"
				FROM "guest_media_trial" WHERE "promotionPeriod" = ${promotionPeriod}
				AND "riskState" IN ('HELD', 'COMMITTED')`
			: Prisma.sql`SELECT 0::bigint AS "heldRiskMicros", 0::bigint AS "committedRiskMicros"`;
	const cleanupOverdueBefore = new Date((options.now ?? new Date()).getTime() - 30 * 60_000);
	return Prisma.sql`
		WITH risk AS (${riskTotals}), guest_job AS MATERIALIZED (
			SELECT job."id", job."failureCode", trial."frozenQuotedRiskMicros"
			FROM "generation_job" job
			JOIN "guest_media_trial" trial ON trial."id" = job."guestTrialId"
			WHERE trial."promotionPeriod" = ${promotionPeriod}
			AND job."serviceClass" = 'GUEST_SLOW'::"GenerationServiceClass"
		)
		SELECT risk."heldRiskMicros"::text AS "heldRiskMicros", risk."committedRiskMicros"::text AS "committedRiskMicros",
			checks."watermarkFailure", checks."billedSpendMismatch",
			EXISTS (SELECT 1 FROM "media_asset" asset
				JOIN "generation_job_asset" binding ON binding."assetId" = asset."id"
				JOIN guest_job job ON job."id" = binding."jobId"
				WHERE asset."retentionClass" = 'GUEST_TRIAL'::"MediaRetentionClass"
				AND asset."deleteAfter" <= ${cleanupOverdueBefore} AND asset."deletedAt" IS NULL
				AND ${guestAssetCleanupAllowed(autoDelete)}) AS "overdueCleanup"
		FROM risk CROSS JOIN (
			SELECT COALESCE(bool_or(job."failureCode" LIKE 'GUEST%WATERMARK%'), false) AS "watermarkFailure",
				COALESCE(bool_or(attempt."providerCostMicros" > job."frozenQuotedRiskMicros"), false) AS "billedSpendMismatch"
			FROM guest_job job LEFT JOIN generation_attempt attempt ON attempt."jobId"=job.id
		) checks`;
}

// Read the latest switch and its evidence together. An absent switch yields
// no row. A literal false skips the aggregates even when the monitor runs.
function guestSafetySnapshot(options: MonitorGuestOperationalSafetyOptions, autoDelete: boolean) {
	return Prisma.sql`SELECT value, CASE WHEN value <> 'false'::jsonb
		THEN (SELECT to_jsonb(facts) FROM (${guestSafetyFactsSql(options, autoDelete)}) facts)
		END AS safety
		FROM (SELECT value FROM runtime_config_override
			WHERE "configKey"=${GUEST_RUNTIME_CONFIG_KEY} AND active
			ORDER BY version DESC LIMIT 1) current_config`;
}

export function scheduledGuestSafetySql(
	options: MonitorGuestOperationalSafetyOptions,
	autoDelete: boolean,
) {
	if (!options.guestEnvironmentEnabled) return Prisma.sql`NULL::jsonb`;
	// Only the monitor needs the exact switch value before closing admission.
	return Prisma.sql`(SELECT safety FROM (${guestSafetySnapshot(options, autoDelete)}) snapshot)`;
}

export function guestSafetyDecision(
	row: GuestSafetyFacts,
	options: MonitorGuestOperationalSafetyOptions,
) {
	// Only a complete projection may suppress the normal maintenance handler.
	if (
		typeof row.heldRiskMicros !== "string" ||
		!/^\d+$/.test(row.heldRiskMicros) ||
		typeof row.committedRiskMicros !== "string" ||
		!/^\d+$/.test(row.committedRiskMicros) ||
		typeof row.watermarkFailure !== "boolean" ||
		typeof row.billedSpendMismatch !== "boolean" ||
		typeof row.overdueCleanup !== "boolean"
	)
		throw new Error("GUEST_SAFETY_CHECK_UNAVAILABLE");
	return evaluateGuestOperationalSafety({
		heldRiskMicros: BigInt(row.heldRiskMicros),
		committedRiskMicros: BigInt(row.committedRiskMicros),
		riskBudgetMicros:
			options.guestRiskBudgetMicros === undefined ? 0n : options.guestRiskBudgetMicros,
		watermarkFailures: Number(row.watermarkFailure),
		billedSpendMismatch: Number(row.billedSpendMismatch),
		overdueCleanupAssets: Number(row.overdueCleanup),
		// Warning-only statistics remain in the read-only administrator report.
		queueDepth: 0,
		oldestQueueAgeSeconds: 0,
		uncertainOlderThanTenMinutes: 0,
		moderationErrorRate: null,
	});
}

export async function monitorGuestOperationalSafety(
	client: MediaTransactionClient,
	options: MonitorGuestOperationalSafetyOptions,
) {
	if (options.guestEnvironmentEnabled !== true)
		return { checked: false as const, reason: "ENVIRONMENT_DISABLED" as const };
	const [row] = await getSnapshotReader(client).$queryRaw<
		Array<{ value: Prisma.JsonValue; safety: GuestSafetyFacts | null }>
	>(guestSafetySnapshot(options, isImageAutomaticDeletionEnabled()));
	if (!row || !isGuestRuntimeConfigEnabledValue(row.value))
		return { checked: false as const, reason: "RUNTIME_DISABLED" as const };
	if (!row.safety) throw new Error("GUEST_SAFETY_CHECK_UNAVAILABLE");
	const safety = guestSafetyDecision(row.safety, options);
	if (safety.automaticOverride) await closeGuestAdmissionForSafety(safety.closureReasons, client);
	return {
		checked: true as const,
		admissionOpen: !safety.automaticOverride,
		closureReasons: safety.closureReasons,
	};
}

async function closeGuestAdmissionForSafety(
	reasons: string[],
	client: MediaTransactionClient,
): Promise<void> {
	await client.$transaction(async (tx) => {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('runtime_config_override_version'))`;
		const active = await tx.runtimeConfigOverride.findFirst({
			where: { configKey: GUEST_RUNTIME_CONFIG_KEY, active: true },
			orderBy: { version: "desc" },
		});
		if (!active || !isGuestRuntimeConfigEnabledValue(active.value)) return;
		await tx.runtimeConfigOverride.updateMany({
			where: { configKey: GUEST_RUNTIME_CONFIG_KEY, active: true },
			data: { active: false, revertedAt: new Date(), revertedByUserId: GUEST_SAFETY_ACTOR },
		});
		const [next] = await tx.$queryRaw<Array<{ version: number }>>`
			SELECT COALESCE(MAX("version"), 0)::int + 1 AS "version" FROM "runtime_config_override"`;
		const created = await tx.runtimeConfigOverride.create({
			data: {
				configKey: GUEST_RUNTIME_CONFIG_KEY,
				version: next!.version,
				value: false,
				reason: `Automatic guest safety closure: ${reasons.join(",")}`,
				createdByUserId: GUEST_SAFETY_ACTOR,
			},
		});
		await tx.auditLog.create({
			data: {
				actorUserId: null,
				action: "MEDIA_GUEST_ADMISSION_AUTOMATICALLY_DISABLED",
				targetType: "RUNTIME_CONFIG_OVERRIDE",
				targetId: created.id,
				after: { configKey: GUEST_RUNTIME_CONFIG_KEY, enabled: false, version: created.version },
				metadata: { reasons },
			},
		});
	});
}

function emptyGuestDiagnosticRow(): GuestDiagnosticRow {
	return {
		accepted: 0n,
		queueDepth: 0n,
		oldestQueueAgeSeconds: null,
		waitP50Ms: null,
		waitP95Ms: null,
		waitSampleCount: 0n,
		invalidWaitSampleCount: 0n,
		expiredBeforeDispatch: 0n,
		heldRiskMicros: 0n,
		committedRiskMicros: 0n,
		releasedRiskMicros: 0n,
		sponsorGranted: 0n,
		sponsorReserved: 0n,
		sponsorSettled: 0n,
		sponsorReleased: 0n,
		attemptAccepted: 0n,
		attemptRejected: 0n,
		attemptUncertain: 0n,
		uncertainOlderThanTenMinutes: 0n,
		reportedCostCovered: 0n,
		reportedCostMissing: 0n,
		billedSpendMismatch: 0n,
		moderationApproved: 0n,
		moderationRejected: 0n,
		moderationErrors: 0n,
		moderationTotal: 0n,
		watermarkSucceeded: 0n,
		watermarkFailed: 0n,
		readyResults: 0n,
		grantsCompleted: 0n,
		expiredGrants: 0n,
		expiredAssets: 0n,
		overdueAssets: 0n,
		cleanupDeadLetterEvents: 0n,
		oldestOverdueSeconds: null,
	};
}

function safeStripeDiagnosticCode(code: string | null): string | null {
	return code === null || (code.length <= 128 && /^STRIPE_[A-Z0-9_]+$/.test(code))
		? code
		: "STRIPE_RECONCILIATION_ERROR_REDACTED";
}

function safeOperationalCode(code: string | null): string | null {
	return code === null || (code.length <= 128 && /^[A-Z][A-Z0-9_]*$/.test(code)) ? code : null;
}

const paymentEventDiagnosticSelect = {
	id: true,
	status: true,
	attemptCount: true,
	lastTriggerAttempt: true,
	lastAttemptAt: true,
	lastErrorClass: true,
} as const;

function paymentEventDiagnosticBucket(count: bigint, items: PaymentEventDiagnosticRow[]) {
	return {
		count: Number(count),
		items: items.map((item) => ({
			id: item.id,
			status: item.status,
			attemptCount: item.attemptCount,
			lastTriggerAttempt: item.lastTriggerAttempt,
			lastAttemptAt: item.lastAttemptAt?.toISOString() ?? null,
			lastErrorClass: safeOperationalCode(item.lastErrorClass),
		})),
	};
}
