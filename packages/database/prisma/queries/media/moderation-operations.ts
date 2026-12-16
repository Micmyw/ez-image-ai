import { createHash } from "node:crypto";

import { MODERATION_MAX_FAILURES } from "@repo/config";

import type { SqlExecutor } from "../../client";
import type { Prisma } from "../../generated/client";
import { getAssetPromptRecords, getBlockedPromptRecords } from "./prompt-records";
import type { MediaDatabaseClient, MediaTransactionClient } from "./types";
import { getMediaDatabaseClient, ModelTransactionRequired, type MediaMutation } from "./types";

export async function getModerationIncidentNotification(incidentId: string) {
	const client = getMediaDatabaseClient();
	if (
		!(await client.moderationIncident.findUnique({
			where: { id: incidentId },
			select: { id: true },
		}))
	)
		return null;
	return {
		admins: await client.user.findMany({
			where: { role: "admin", OR: [{ banned: null }, { banned: false }] },
			select: { id: true },
		}),
	};
}

export interface ModerationOutcome {
	targetType: "QUOTE" | "ASSET" | "TEXT_ATTEMPT";
	targetId: string;
	provider: string;
	stage: "TEXT" | "IMAGE";
	epoch: string;
	failures: number;
	lastErrorCode: string;
	startedAt: Date;
	lastFailureAt: Date;
	status: "RETRYING" | "PENDING_REVIEW" | "APPROVED" | "REJECTED" | "BLOCKED";
	bypassed?: boolean;
	serviceResponded?: boolean;
}

async function lockIncident(activeKey: string, tx: SqlExecutor) {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`moderation-incident:${activeKey}`}, 0))`;
}

/** Called inside the same transaction as the quote/asset evidence. */
export async function recordModerationOutcome(input: ModerationOutcome, tx: MediaDatabaseClient) {
	const activeKey = `${input.provider}:${input.stage}`;
	await lockIncident(activeKey, tx);
	const existing = await tx.moderationReview.findUnique({
		where: { targetType_targetId: { targetType: input.targetType, targetId: input.targetId } },
	});
	// Old webhook/worker completion cannot overwrite an explicit administrator decision.
	if (
		existing?.resolvedBy &&
		(existing.status === "REJECTED" || existing.attemptEpoch === input.epoch)
	)
		return existing;
	const delta = Math.max(
		0,
		input.failures - (existing?.attemptEpoch === input.epoch ? existing.observedFailures : 0),
	);
	let incident = await tx.moderationIncident.findUnique({ where: { activeKey } });
	if (delta > 0) {
		const errorCode = safeCode(input.lastErrorCode);
		incident = incident
			? await tx.moderationIncident.update({
					where: { id: incident.id },
					data: {
						failureCount: { increment: delta },
						lastFailureAt: new Date(
							Math.max(incident.lastFailureAt.getTime(), input.lastFailureAt.getTime()),
						),
						lastErrorCode: errorCode,
					},
				})
			: await tx.moderationIncident.create({
					data: {
						activeKey,
						provider: input.provider,
						stage: input.stage,
						lastErrorCode: errorCode,
						failureCount: delta,
						firstFailureAt: input.lastFailureAt,
						lastFailureAt: input.lastFailureAt,
					},
				});
		await tx.moderationIncidentTarget.upsert({
			where: {
				incidentId_targetType_targetId: {
					incidentId: incident.id,
					targetType: input.targetType,
					targetId: input.targetId,
				},
			},
			create: { incidentId: incident.id, targetType: input.targetType, targetId: input.targetId },
			update: {},
		});
	}
	let review = existing;
	if (existing || (input.failures > 0 && input.targetType !== "TEXT_ATTEMPT")) {
		const data = {
			provider: input.provider,
			stage: input.stage,
			status:
				existing?.status === "RECHECKING" && input.status === "RETRYING"
					? "RECHECKING"
					: input.status,
			bypassed: Boolean(existing?.bypassed || input.bypassed),
			attemptEpoch: input.epoch,
			observedFailures: input.failures,
			lastErrorCode: safeCode(input.lastErrorCode),
			lastFailureAt: input.lastFailureAt,
			resolvedAt: ["APPROVED", "REJECTED"].includes(input.status) ? new Date() : null,
			resolvedBy: null,
			...(incident && delta > 0 ? { incidentId: incident.id } : {}),
		};
		review = existing
			? await tx.moderationReview.update({
					where: { id: existing.id },
					data: { ...data, failureCount: { increment: delta }, version: { increment: 1 } },
				})
			: await tx.moderationReview.create({
					data: {
						...data,
						targetType: input.targetType,
						targetId: input.targetId,
						firstFailureAt: input.lastFailureAt,
						failureCount: delta,
					},
				});
	}
	if (
		incident &&
		!incident.alertedAt &&
		(input.status === "PENDING_REVIEW" ||
			input.status === "BLOCKED" ||
			incident.failureCount >= MODERATION_MAX_FAILURES)
	) {
		await tx.moderationIncident.update({
			where: { id: incident.id },
			data: { alertedAt: new Date() },
		});
		await enqueueIncidentAlert(tx, incident.id, "OPEN");
	}
	// A successful request predating the latest failure is not proof of recovery.
	const recoverySince =
		input.failures > 0
			? new Date(Math.max(input.startedAt.getTime(), input.lastFailureAt.getTime()))
			: input.startedAt;
	if (
		incident &&
		(input.serviceResponded || ["APPROVED", "REJECTED"].includes(input.status)) &&
		incident.lastFailureAt <= recoverySince
	) {
		await tx.moderationIncident.update({
			where: { id: incident.id },
			data: { status: "RECOVERED", activeKey: null, recoveredAt: new Date() },
		});
		if (incident.alertedAt) await enqueueIncidentAlert(tx, incident.id, "RECOVERED");
	}
	return review;
}

async function enqueueIncidentAlert(
	tx: SqlExecutor,
	incidentId: string,
	state: "OPEN" | "RECOVERED",
) {
	await tx.$executeRaw`
		INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
		VALUES (gen_random_uuid()::text,'MODERATION_INCIDENT_ALERT','MODERATION_INCIDENT',${incidentId},
			${`moderation-incident:${incidentId}:${state}`},${JSON.stringify({ incidentId, state })}::jsonb)
		ON CONFLICT ("dedupeKey") DO NOTHING`;
}

function safeCode(value: string) {
	return /^[A-Z][A-Z0-9_]{0,95}$/.test(value) ? value : "MODERATION_UNAVAILABLE";
}

interface TextModerationOutcomeInput {
	targetType: "QUOTE" | "TEXT_ATTEMPT";
	targetId: string;
	moderation: {
		provider: string;
		decision: string;
		ruleVersion: string;
		retry?: { failures: number; lastErrorCode: string; startedAt: string; lastFailureAt: string };
	};
}

/**
 * Only call after this transaction INSERTed the immutable quote and its audit.
 * A first, failure-free ALLOW has no prior target review to update. Successful
 * owners share the incident fence; failures and historical outcomes still take
 * its exclusive form. Never upgrade a held shared lock to exclusive.
 */
export async function recordNewQuoteTextModerationOutcome(
	input: { quoteId: string; moderation: TextModerationOutcomeInput["moderation"] },
	tx: MediaMutation,
) {
	const retry = input.moderation.retry;
	if (!retry) return;
	if (input.moderation.decision !== "ALLOW" || retry.failures !== 0) {
		await recordTextModerationOutcome(
			{ targetType: "QUOTE", targetId: input.quoteId, moderation: input.moderation },
			tx,
		);
		return;
	}
	await recordFailureFreeModerationServiceSuccess(
		{ provider: input.moderation.provider, stage: "TEXT", startedAt: new Date(retry.startedAt) },
		tx,
	);
}

/**
 * The caller must hold the asset/prompt locks and read the review in that same
 * transaction. Those locks prevent a concurrent review or administrator decision
 * from appearing after the null check. Historical, error and rejected outcomes keep
 * the exclusive protocol; there is no shared-to-exclusive lock upgrade.
 */
export async function recordLockedAssetModerationOutcome(
	input: ModerationOutcome & { detectorCompleted: boolean },
	previousReview: { id: string } | null,
	tx: MediaMutation,
): Promise<void> {
	if (
		input.targetType !== "ASSET" ||
		input.stage !== "IMAGE" ||
		input.detectorCompleted !== true ||
		(input.status !== "APPROVED" && input.status !== "REJECTED") ||
		input.failures !== 0 ||
		input.serviceResponded !== true ||
		input.bypassed ||
		previousReview !== null
	) {
		if (!("moderationReview" in tx)) throw new ModelTransactionRequired();
		await recordModerationOutcome(input, tx);
		return;
	}
	if (input.status === "REJECTED") {
		if ("moderationReview" in tx) await recordModerationOutcome(input, tx);
		else await recordFirstRefusal(input, tx);
		return;
	}
	await recordFailureFreeModerationServiceSuccess(input, tx);
}

async function recordFailureFreeModerationServiceSuccess(
	input: { provider: string; stage: "TEXT" | "IMAGE"; startedAt: Date },
	tx: SqlExecutor,
): Promise<void> {
	const activeKey = `${input.provider}:${input.stage}`;
	await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`moderation-incident:${activeKey}`}, 0))`;
	// No active incident means no writes and no cross-owner exclusive lock. When
	// one exists, lock that row before reading recovery/alert state. A waiter sees
	// the updated row (or no active row), rather than recovering stale evidence.
	const [incident] = await tx.$queryRaw<
		ActiveIncident[]
	>`SELECT "id", "failureCount", "lastFailureAt", "alertedAt"
		FROM "moderation_incident" WHERE "activeKey" = ${activeKey} FOR UPDATE`;
	if (incident) await recoverRespondingIncident(tx, activeKey, incident, input.startedAt);
}

type ActiveIncident = {
	id: string;
	failureCount: number;
	lastFailureAt: Date;
	alertedAt: Date | null;
};

// A content refusal is a terminal detector response, never an approval.
// Keep its exclusive lock and recheck prior decisions after any lock wait.
async function recordFirstRefusal(
	input: Pick<ModerationOutcome, "provider" | "stage" | "startedAt" | "targetType" | "targetId">,
	tx: SqlExecutor,
) {
	const activeKey = `${input.provider}:${input.stage}`;
	await lockIncident(activeKey, tx);
	const [row] = await tx.$queryRaw<(ActiveIncident | { id: null })[]>`
		SELECT i.id,i."failureCount",i."lastFailureAt",i."alertedAt"
		FROM (SELECT 1) target LEFT JOIN moderation_incident i ON i."activeKey"=${activeKey}
		WHERE NOT EXISTS (SELECT FROM moderation_review
			WHERE "targetType"=${input.targetType} AND "targetId"=${input.targetId})`;
	if (!row) throw new ModelTransactionRequired();
	if (row.id) await recoverRespondingIncident(tx, activeKey, row, input.startedAt);
}

async function recoverRespondingIncident(
	tx: SqlExecutor,
	activeKey: string,
	incident: ActiveIncident,
	startedAt: Date,
) {
	// Keep the row lock and this verdict transaction even when a previous
	// request left an open incident. Do not roll back and repeat the review.
	const open = !incident.alertedAt && incident.failureCount >= MODERATION_MAX_FAILURES;
	const recover = incident.lastFailureAt <= startedAt;
	if (!open && !recover) return;
	const updated = await tx.$executeRaw`
		UPDATE moderation_incident SET
			"alertedAt"=CASE WHEN ${open} THEN statement_timestamp() ELSE "alertedAt" END,
			"recoveredAt"=CASE WHEN ${recover} THEN statement_timestamp() ELSE "recoveredAt" END,
			status=CASE WHEN ${recover} THEN 'RECOVERED' ELSE status END,
			"activeKey"=CASE WHEN ${recover} THEN NULL ELSE "activeKey" END
		WHERE id=${incident.id} AND "activeKey"=${activeKey}`;
	if (updated !== 1) throw new Error("MODERATION_INCIDENT_CHANGED");
	if (open) await enqueueIncidentAlert(tx, incident.id, "OPEN");
	if (recover && (open || incident.alertedAt))
		await enqueueIncidentAlert(tx, incident.id, "RECOVERED");
}

export async function recordTextModerationOutcome(
	input: TextModerationOutcomeInput,
	tx: MediaMutation,
) {
	const retry = input.moderation.retry;
	if (!retry) return;
	if (!("moderationReview" in tx)) {
		// A first technical success with a content refusal only needs its audit.
		// Preserve the exclusive incident lock and read after any lock wait.
		if (
			input.targetType !== "TEXT_ATTEMPT" ||
			input.moderation.decision !== "REJECT" ||
			retry.failures !== 0
		)
			throw new ModelTransactionRequired();
		return recordFirstRefusal(
			{
				targetType: input.targetType,
				targetId: input.targetId,
				provider: input.moderation.provider,
				stage: "TEXT",
				startedAt: new Date(retry.startedAt),
			},
			tx,
		);
	}
	await recordModerationOutcome(
		{
			targetType: input.targetType,
			targetId: input.targetId,
			provider: input.moderation.provider,
			stage: "TEXT",
			epoch: input.moderation.ruleVersion,
			failures: retry.failures,
			lastErrorCode:
				input.moderation.decision === "REVIEW" ? "CONTENT_REVIEW_REQUIRED" : retry.lastErrorCode,
			startedAt: new Date(retry.startedAt),
			lastFailureAt: new Date(retry.lastFailureAt),
			status:
				input.moderation.decision === "BYPASS"
					? "PENDING_REVIEW"
					: input.moderation.decision === "ALLOW"
						? "APPROVED"
						: input.moderation.decision === "ERROR" || input.moderation.decision === "REVIEW"
							? "BLOCKED"
							: "REJECTED",
			bypassed: input.moderation.decision === "BYPASS",
			serviceResponded: ["ALLOW", "REJECT", "REVIEW"].includes(input.moderation.decision),
		},
		tx,
	);
}

export async function assertQuoteModerationPermitted(
	quote: { id: string; moderationDecision: string; moderationReasonCode: string },
	tx: MediaMutation,
) {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`moderation-quote:${quote.id}`}, 0))`;
	if (quote.moderationDecision === "ALLOW") return;
	throw new Error("TEXT_MODERATION_EVIDENCE_INVALID");
}

/** Always lock the sorted output quotes before the asset. The second statement
 * sees verdicts committed while waiting for either lock. */
export async function lockAssetAndPromptReviews(
	assetId: string,
	tx: MediaMutation,
): Promise<boolean> {
	const [row] = await tx.$queryRaw<Array<{ quoteIds: string[] | null }>>`
		WITH locked AS MATERIALIZED (
			SELECT "quoteId",pg_advisory_xact_lock(hashtextextended('moderation-quote:'||"quoteId",0))
			FROM (
				SELECT DISTINCT j."quoteId" COLLATE "C" AS "quoteId"
				FROM generation_job_asset b JOIN generation_job j ON j.id=b."jobId"
				WHERE b."assetId"=${assetId} AND b.role='OUTPUT'
				ORDER BY "quoteId"
			) ordered
		)
		SELECT array_agg("quoteId") AS "quoteIds",
			pg_advisory_xact_lock(hashtextextended(${`media-verification:${assetId}`},0))::text AS held
		FROM locked`;
	if (!row) throw new Error("MEDIA_REVIEW_LOCK_UNAVAILABLE");
	if (!row.quoteIds?.length) return false;
	const [denial] = await tx.$queryRaw<Array<{ id: string }>>`
		SELECT id FROM moderation_review WHERE "targetType"='QUOTE' AND "targetId"=ANY(${row.quoteIds}::text[])
			AND status IN ('REJECTED','BLOCKED') LIMIT 1`;
	return !!denial;
}

export async function getAdminModerationReviewDetail(
	id: string,
	actorUserId: string,
	client: MediaTransactionClient,
) {
	const review = await client.moderationReview.findUnique({ where: { id } });
	if (!review) throw new Error("MODERATION_REVIEW_NOT_FOUND");
	const quote =
		review.targetType === "QUOTE"
			? await client.generationQuote.findUnique({
					where: { id: review.targetId },
					select: { inputSnapshot: true },
				})
			: null;
	const asset =
		review.targetType === "ASSET"
			? await client.mediaAsset.findUnique({
					where: { id: review.targetId },
					select: {
						id: true,
						objectKey: true,
						mimeType: true,
						status: true,
						deletedAt: true,
						checksum: true,
						finalizedAt: true,
						verificationEngine: true,
						verificationProvider: true,
						verificationRuleVersion: true,
						verificationGeneration: true,
						verificationSubmissionUncertain: true,
						verificationProviderTaskId: true,
					},
				})
			: null;
	await client.auditLog.create({
		data: {
			actorUserId,
			action: "MEDIA_MODERATION_REVIEW_VIEWED",
			targetType: "MODERATION_REVIEW",
			targetId: id,
			metadata: {},
		},
	});
	const snapshot = quote?.inputSnapshot;
	const promptRecords =
		review.targetType === "ASSET"
			? await getAssetPromptRecords(review.targetId, client)
			: review.targetType === "TEXT_ATTEMPT"
				? await getBlockedPromptRecords(review.targetId, client)
				: [];
	const prompt =
		snapshot &&
		typeof snapshot === "object" &&
		!Array.isArray(snapshot) &&
		typeof snapshot.prompt === "string"
			? snapshot.prompt
			: null;
	const contentAvailability: "AVAILABLE" | "DELETED" | "MISSING" | "UNSUPPORTED" =
		review.targetType === "ASSET"
			? !asset
				? "MISSING"
				: asset.deletedAt || asset.status === "DELETED"
					? "DELETED"
					: !asset.mimeType.startsWith("image/")
						? "UNSUPPORTED"
						: "AVAILABLE"
			: review.targetType === "QUOTE" && quote
				? "AVAILABLE"
				: "MISSING";
	return {
		review,
		contentAvailability,
		canReviewContent:
			contentAvailability === "AVAILABLE" &&
			(Boolean(prompt) ||
				Boolean(asset?.checksum && asset.finalizedAt && asset.verificationEngine === "legacy")),
		uncertainSubmission: Boolean(
			asset?.verificationSubmissionUncertain && !asset.verificationProviderTaskId,
		),
		// A deleted object can still have a retrievable detector task. This is diagnostic
		// identity only; querying it cannot restore the asset or authorize generation.
		providerTask:
			asset?.verificationEngine === "legacy" &&
			asset.verificationProvider === "seeapi" &&
			asset.mimeType.startsWith("image/") &&
			asset.verificationProviderTaskId &&
			asset.verificationRuleVersion
				? {
						id: asset.verificationProviderTaskId,
						ruleVersion: asset.verificationRuleVersion,
						generation: asset.verificationGeneration,
					}
				: null,
		prompt,
		promptRecords,
		asset: asset && contentAvailability === "AVAILABLE" ? asset : null,
	};
}

export interface AdminModerationReviewInput {
	reviewId: string;
	version: number;
	action: "APPROVE" | "REJECT" | "RECHECK";
	reason: string;
	idempotencyKey: string;
	actorUserId: string;
	verification: { provider: string; ruleVersion: string; policyVersion: string };
}

export async function applyAdminModerationReview(
	input: AdminModerationReviewInput,
	client: MediaTransactionClient,
) {
	return client.$transaction(async (tx) => {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`admin-moderation:${input.idempotencyKey}`}, 0))`;
		const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
		const auditId = `moderation-operation:${input.idempotencyKey}`;
		const replay = await tx.auditLog.findFirst({
			where: { targetType: "ADMIN_MEDIA_OPERATION", targetId: auditId },
		});
		if (replay) {
			if ((replay.metadata as { fingerprint?: string })?.fingerprint !== fingerprint)
				throw new Error("IDEMPOTENCY_CONFLICT");
			return {
				reviewId: input.reviewId,
				replayed: true,
				status: (replay.after as { status: string }).status,
			};
		}
		const review = await tx.moderationReview.findUnique({ where: { id: input.reviewId } });
		if (!review) throw new Error("MODERATION_REVIEW_NOT_FOUND");
		if (review.targetType === "QUOTE")
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`moderation-quote:${review.targetId}`}, 0))`;
		if (review.targetType === "ASSET") {
			const promptRejected = await lockAssetAndPromptReviews(review.targetId, tx);
			if (promptRejected && input.action !== "REJECT")
				throw new Error("MODERATION_PROMPT_REJECTED");
		}
		if (
			review.version !== input.version ||
			!["PENDING_REVIEW", "BLOCKED", "RECHECKING"].includes(review.status)
		)
			throw new Error("MODERATION_REVIEW_CHANGED");
		if (review.targetType === "TEXT_ATTEMPT")
			throw new Error("MODERATION_REVIEW_TARGET_UNAVAILABLE");
		const now = new Date();
		if (
			review.status === "RECHECKING" &&
			input.action === "RECHECK" &&
			review.updatedAt.getTime() > now.getTime() - 120_000
		)
			throw new Error("MODERATION_RECHECK_IN_PROGRESS");
		const status =
			input.action === "RECHECK"
				? "RECHECKING"
				: input.action === "APPROVE"
					? "APPROVED"
					: "REJECTED";
		const changed = await tx.moderationReview.updateMany({
			where: { id: review.id, version: input.version },
			data: {
				status,
				version: { increment: 1 },
				resolvedAt: input.action === "RECHECK" ? null : now,
				resolvedBy: input.action === "RECHECK" ? null : input.actorUserId,
				resolutionReason: input.reason,
			},
		});
		if (changed.count !== 1) throw new Error("MODERATION_REVIEW_CHANGED");
		if (review.targetType === "ASSET") {
			const asset = await tx.mediaAsset.findUnique({ where: { id: review.targetId } });
			if (asset && asset.verificationEngine !== "legacy")
				throw new Error("EXECUTION_ENGINE_NOT_OWNED");
			if (!asset || asset.deletedAt || !asset.checksum || !asset.finalizedAt)
				throw new Error("MODERATION_REVIEW_TARGET_UNAVAILABLE");
			if (
				input.action === "APPROVE" &&
				/^(UPLOAD_|LEGACY_UPLOAD_|CHECKSUM_)/.test(asset.verificationLastErrorCode ?? "")
			)
				throw new Error("MODERATION_FILE_INSPECTION_REQUIRED");
			if (input.action === "RECHECK") {
				if (asset.verificationSubmissionUncertain && !asset.verificationProviderTaskId)
					throw new Error("MODERATION_UNCERTAIN_REQUIRES_MANUAL_REVIEW");
				const generation = asset.verificationGeneration + 1;
				await tx.mediaAsset.update({
					where: { id: asset.id },
					data: {
						status: "VERIFYING",
						verificationGeneration: generation,
						verificationAttemptCount: 0,
						verificationProvider: input.verification.provider,
						verificationRuleVersion: input.verification.ruleVersion,
						verificationPolicyVersion: input.verification.policyVersion,
						// Reuse a known detector task. No image generation, reservation, or ledger mutation.
						verificationProviderTaskId:
							asset.verificationProvider === input.verification.provider
								? asset.verificationProviderTaskId
								: null,
						verificationLeaseToken: null,
						verificationLeasedUntil: null,
						verificationNextAttemptAt: null,
						verificationDeadlineAt: null,
						verificationExhaustedAt: null,
						verificationValidUntil: null,
						verificationSubmissionUncertain: false,
						verificationLastErrorCode: null,
						verificationSubmissionToken: null,
						verificationCallbackReceivedAt: null,
						verificationSubmittedAt: null,
					},
				});
				await tx.outboxEvent.create({
					data: {
						eventType: "MEDIA_ASSET_VERIFY",
						aggregateType: "MEDIA_ASSET",
						aggregateId: asset.id,
						dedupeKey: `moderation-review:${review.id}:${input.idempotencyKey}`,
						payload: { assetId: asset.id },
					},
				});
			} else {
				await appendManualAssetDecision(tx, asset, input.action === "APPROVE", input);
			}
		} else if (input.action === "REJECT") {
			await rejectPromptOutputs(tx, review.targetId, review.id);
		}
		await tx.auditLog.create({
			data: {
				actorUserId: input.actorUserId,
				action: `MEDIA_MODERATION_${input.action}`,
				targetType: "ADMIN_MEDIA_OPERATION",
				targetId: auditId,
				before: { reviewId: review.id, status: review.status, version: review.version },
				after: { status, version: input.version + 1 },
				metadata: { reason: input.reason, fingerprint },
			},
		});
		return { reviewId: review.id, replayed: false, status };
	});
}

async function appendManualAssetDecision(
	tx: MediaDatabaseClient,
	asset: Prisma.MediaAssetGetPayload<Record<string, never>>,
	approved: boolean,
	input: AdminModerationReviewInput,
) {
	const attemptNumber = asset.verificationAttemptCount + 1;
	const validUntil = approved ? new Date("9999-12-31T23:59:59.999Z") : null;
	await tx.assetModerationResult.create({
		data: {
			assetId: asset.id,
			assetChecksum: asset.checksum,
			verificationGeneration: asset.verificationGeneration,
			attemptNumber,
			evidenceKind: asset.kind,
			provider: asset.verificationProvider!,
			providerTaskId: asset.verificationProviderTaskId,
			categories: {},
			ruleVersion: asset.verificationRuleVersion!,
			policyVersion: asset.verificationPolicyVersion!,
			status: approved ? "APPROVED" : "REJECTED",
			reasonCode: approved ? "ADMIN_CONTENT_APPROVED" : "ADMIN_CONTENT_REJECTED",
			validUntil,
			rawEnvelope: {
				actorUserId: input.actorUserId,
				reviewId: input.reviewId,
				reason: input.reason,
				manual: true,
			},
		},
	});
	await tx.mediaAsset.update({
		where: { id: asset.id },
		data: {
			status: approved ? "READY" : "QUARANTINED",
			verificationAttemptCount: attemptNumber,
			verificationValidUntil: validUntil,
			verificationLeaseToken: null,
			verificationLeasedUntil: null,
			verificationNextAttemptAt: null,
			verificationLastErrorCode: approved ? null : "ADMIN_CONTENT_REJECTED",
		},
	});
	// Resume only existing unfinished work. Already settled jobs remain financially immutable.
	const bindings = await tx.generationJobAsset.findMany({
		where: {
			assetId: asset.id,
			job: {
				executionEngine: "legacy",
				status: { in: ["RESERVED", "DISPATCH_QUEUED", "FINALIZING"] },
			},
		},
		include: { job: true },
	});
	for (const binding of bindings) {
		await tx.outboxEvent.upsert({
			where: { dedupeKey: `moderation-resume:${input.idempotencyKey}:${binding.jobId}` },
			create: {
				eventType:
					binding.job.status === "FINALIZING" ? "GENERATION_SETTLE" : "GENERATION_DISPATCH",
				aggregateType: "GENERATION_JOB",
				aggregateId: binding.jobId,
				dedupeKey: `moderation-resume:${input.idempotencyKey}:${binding.jobId}`,
				payload: { jobId: binding.jobId, version: binding.job.version },
			},
			update: {},
		});
	}
}

export async function acknowledgeModerationIncident(
	input: { incidentId: string; actorUserId: string; reason: string },
	client: MediaTransactionClient,
) {
	return client.$transaction(async (tx) => {
		const changed = await tx.moderationIncident.updateMany({
			where: { id: input.incidentId, acknowledgedAt: null },
			data: { acknowledgedAt: new Date(), acknowledgedBy: input.actorUserId },
		});
		if (changed.count)
			await tx.auditLog.create({
				data: {
					actorUserId: input.actorUserId,
					action: "MEDIA_MODERATION_INCIDENT_ACKNOWLEDGED",
					targetType: "MODERATION_INCIDENT",
					targetId: input.incidentId,
					metadata: { reason: input.reason },
				},
			});
		return { acknowledged: changed.count === 1 };
	});
}

export async function completeAdminTextRecheck(
	input: {
		reviewId: string;
		version: number;
		moderation: Parameters<typeof recordTextModerationOutcome>[0]["moderation"];
	},
	client: MediaTransactionClient,
) {
	return client.$transaction(async (tx) => {
		const review = await tx.moderationReview.findUniqueOrThrow({ where: { id: input.reviewId } });
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`moderation-quote:${review.targetId}`}, 0))`;
		const current = await tx.moderationReview.findUniqueOrThrow({ where: { id: review.id } });
		if (current.version !== input.version || current.status !== "RECHECKING")
			return { stale: true, status: current.status };
		await recordTextModerationOutcome(
			{
				targetType: "QUOTE",
				targetId: review.targetId,
				moderation: {
					...input.moderation,
					ruleVersion: `${input.moderation.ruleVersion}:review:${input.version}`,
				},
			},
			tx,
		);
		if (input.moderation.decision === "REJECT" || input.moderation.decision === "REVIEW") {
			await rejectPromptOutputs(
				tx,
				review.targetId,
				review.id,
				input.moderation.decision === "REVIEW",
			);
		}
		const completed = await tx.moderationReview.findUniqueOrThrow({
			where: { id: review.id },
			select: { status: true },
		});
		return { stale: false, status: completed.status };
	});
}

async function rejectPromptOutputs(
	tx: MediaDatabaseClient,
	quoteId: string,
	reviewId: string,
	needsReview = false,
) {
	const outputs = await tx.mediaAsset.findMany({
		where: {
			verificationEngine: "legacy",
			deletedAt: null,
			jobBindings: { some: { role: "OUTPUT", job: { quoteId, executionEngine: "legacy" } } },
		},
		orderBy: { id: "asc" },
		select: { id: true },
	});
	for (const output of outputs) {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${output.id}`}, 0))`;
		const asset = await tx.mediaAsset.findUniqueOrThrow({ where: { id: output.id } });
		if (needsReview) {
			const target = { targetType: "ASSET", targetId: asset.id };
			const existing = await tx.moderationReview.findUnique({
				where: { targetType_targetId: target },
			});
			if (existing?.status !== "REJECTED") {
				const data = {
					status: "BLOCKED",
					lastErrorCode: "CONTENT_REVIEW_REQUIRED",
					resolvedAt: null,
					resolvedBy: null,
				};
				if (existing)
					await tx.moderationReview.update({
						where: { id: existing.id },
						data: { ...data, version: { increment: 1 } },
					});
				else
					await tx.moderationReview.create({
						data: {
							...target,
							...data,
							provider: asset.verificationProvider ?? "administrator",
							stage: "IMAGE",
							attemptEpoch: String(asset.verificationGeneration),
							firstFailureAt: new Date(),
							lastFailureAt: new Date(),
						},
					});
			}
		}
		const attemptNumber = asset.verificationAttemptCount + 1;
		await tx.assetModerationResult.create({
			data: {
				assetId: asset.id,
				assetChecksum: asset.checksum,
				verificationGeneration: asset.verificationGeneration,
				attemptNumber,
				evidenceKind: asset.kind,
				provider: asset.verificationProvider ?? "administrator",
				providerTaskId: asset.verificationProviderTaskId,
				ruleVersion: asset.verificationRuleVersion ?? "prompt-review",
				policyVersion: asset.verificationPolicyVersion ?? "prompt-review",
				status: "REJECTED",
				reasonCode: "ADMIN_CONTENT_REJECTED",
				categories: {},
				rawEnvelope: { reviewId, source: "prompt-review" },
			},
		});
		await tx.mediaAsset.update({
			where: { id: asset.id },
			data: {
				status: "QUARANTINED",
				verificationAttemptCount: attemptNumber,
				verificationValidUntil: null,
				verificationLeaseToken: null,
				verificationLeasedUntil: null,
				verificationNextAttemptAt: null,
				verificationLastErrorCode: "ADMIN_CONTENT_REJECTED",
			},
		});
	}
}

export async function getAdminModerationOperations(
	input: { limit: number; before?: Date; beforeId?: string; status?: string },
	client: MediaTransactionClient,
) {
	const [incidents, reviews, pendingCount, openCount] = await Promise.all([
		client.moderationIncident.findMany({
			orderBy: { lastFailureAt: "desc" },
			take: input.limit,
			include: { _count: { select: { targets: true } }, targets: { take: 10 } },
		}),
		client.moderationReview.findMany({
			where: {
				...(input.status
					? { status: input.status }
					: { status: { in: ["PENDING_REVIEW", "RECHECKING", "BLOCKED"] } }),
				...(input.before
					? {
							OR: [
								{ updatedAt: { lt: input.before } },
								{ updatedAt: input.before, id: { lt: input.beforeId ?? "" } },
							],
						}
					: {}),
			},
			orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
			take: input.limit + 1,
		}),
		client.moderationReview.count({
			where: { status: { in: ["PENDING_REVIEW", "RECHECKING", "BLOCKED"] } },
		}),
		client.moderationIncident.count({ where: { status: "OPEN" } }),
	]);
	const assetIds = reviews.filter((r) => r.targetType === "ASSET").map((r) => r.targetId);
	const quoteIds = reviews.filter((r) => r.targetType === "QUOTE").map((r) => r.targetId);
	const assets = await client.mediaAsset.findMany({
		where: { id: { in: assetIds } },
		select: { id: true, status: true, deletedAt: true },
	});
	const availableAssets = new Set(
		assets
			.filter((asset) => !asset.deletedAt && asset.status !== "DELETED")
			.map((asset) => asset.id),
	);
	const jobs = await client.generationJob.findMany({
		where: {
			OR: [{ quoteId: { in: quoteIds } }, { assets: { some: { assetId: { in: assetIds } } } }],
		},
		select: { id: true, quoteId: true, assets: { select: { assetId: true } } },
		take: 500,
	});
	const page = reviews.slice(0, input.limit);
	const last = page[page.length - 1];
	return {
		pendingCount,
		openCount,
		nextCursor:
			reviews.length > input.limit && last
				? { before: last.updatedAt.toISOString(), beforeId: last.id }
				: null,
		incidents: incidents.map(({ _count, ...row }) => ({ ...row, affectedTargets: _count.targets })),
		reviews: page.map((r) => ({
			...r,
			originalUnavailable: r.targetType === "ASSET" && !availableAssets.has(r.targetId),
			jobIds: jobs
				.filter((j) =>
					r.targetType === "QUOTE"
						? j.quoteId === r.targetId
						: j.assets.some((a) => a.assetId === r.targetId),
				)
				.map((j) => j.id),
		})),
	};
}
