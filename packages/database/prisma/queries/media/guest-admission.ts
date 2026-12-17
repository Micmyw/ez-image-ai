import { isDeepStrictEqual } from "node:util";

import { isGuestTrialModel, type GuestTrialProductKey } from "@repo/config/guest-trial";
import { GUEST_MEDIA_SPONSOR_CREDITS } from "@repo/config/server";

import { Prisma } from "#prisma-runtime-client";

import { getRequestSqlDatabase, type SnapshotReader, type SqlExecutor } from "../../client";
import { recentImagePromptRejectionSql } from "./blocked-prompt";
import { reserveSponsoredGuestCredits } from "./credits";
import { insertGuestTurnstileReceipt, enforceGuestBoundaryRateLimits } from "./guest-bootstrap";
import { guestEntitlementSubjects, guestTrialUsedSql } from "./guest-entitlement";
import { getGuestJobSnapshot, guestSelection, type GuestJobSnapshot } from "./guest-job-status";
import { deriveGuestQueueEstimate } from "./guest-retention";
import { guestOverride, guestPolicyQuery, type GuestPolicyRow } from "./guest-runtime";
import { recordNewQuoteTextModerationOutcome } from "./moderation-operations";
import { fingerprintGenerationQuoteSecurityPayload, moderatedGenerationQuoteSql } from "./quotes";
import { imageSubmissionClaimSql, releaseImageSubmissionSql } from "./rate-limit";
import { ACTIVE_GENERATION_JOB_STATUSES } from "./state-machine";
import type { CreateModeratedGenerationQuoteInput, MediaTransactionClient } from "./types";
import { isDatabaseUniqueConflict, runMediaMutation } from "./types";

export interface CreateGuestGenerationTransactionInput {
	ownerId: string;
	promotionPeriod: string;
	capabilityVersion: string;
	sourceSessionHash: string;
	deviceHash: string;
	browserSubjectHash?: string;
	freeEligibility?: "eligible" | "excluded" | "unverified";
	ipHash: string;
	subnetHash: string;
	idempotencyKey: string;
	idempotencyFingerprint: string;
	/** Server-derived owner identity, independent of caller-controlled request keys. */
	denialSubjectHash: string;
	turnstile: {
		tokenHash: string;
		challengeTimestamp: Date;
		expiresAt: Date;
	};
	sourceDraftId: string;
	sourceBootstrapId: string;
	sourceAssetId: string;
	sourceAssetChecksum: string;
	now: Date;
	retentionMs: number;
	serviceTimeMs: number;
	queueCapacity?: number;
	maximumBytes: number;
	maximumGlobalRequestsPerMinute: number;
	maximumGlobalRequestsPerHour: number;
	abuseEvidenceTtlMs: number;
	riskBudgetMicros: bigint | null;
	sponsorCredits: bigint;
	assetModeration: {
		provider: string;
		ruleVersion: string;
		policyVersion: string;
	};
	quote: CreateModeratedGenerationQuoteInput;
}

export type CreateGuestGenerationTransactionResult = GuestJobSnapshot & { trialId: string } & (
		| { created: true; eventId: string }
		| { created: false }
	);

export interface CanonicalGuestGenerationQuote {
	productKey: string;
	catalogVersion: string;
	pricingVersion: string;
	credits: bigint;
	costMicros: bigint;
	pricingSnapshot: Prisma.InputJsonValue;
}

export type ResolveCanonicalGuestGenerationQuote = (input: {
	productKey: GuestTrialProductKey;
	inputSnapshot: Prisma.InputJsonValue;
}) => CanonicalGuestGenerationQuote | Promise<CanonicalGuestGenerationQuote>;

export interface ReviewedGuestClaimSource {
	bootstrapId: string;
	promotionPeriod: string;
	draftId: string;
	assetId: string;
	ownerId: string;
	mimeType: string;
	byteSize: number;
	checksum: string | null;
	validUntilMs: number;
}

type GuestSubmission = {
	ownerId: string;
	idempotencyKey: string;
	browserSubjectHash?: string;
	turnstileTokenHash: string;
	productKey: string;
	skuKey: string;
	sourceAssetId: string;
	prompt: string;
	aspectRatio?: string;
	background?: string;
	now: Date;
	verification: { provider: string; ruleVersion: string; policyVersion: string };
};

type SubmittedGuestJob = {
	id: string;
	productKey: string;
	serviceClass: string;
	guestTrialId: string | null;
	inputSnapshot: Prisma.JsonValue;
};

function submittedGuestJob(input: GuestSubmission) {
	return Prisma.sql`SELECT id,"productKey","serviceClass","guestTrialId","inputSnapshot"
		FROM generation_job WHERE "ownerType"='USER' AND "ownerId"=${input.ownerId}
			AND "idempotencyKey"=${input.idempotencyKey}`;
}

function replayGuestSubmission(
	job: SubmittedGuestJob,
	input: GuestSubmission,
	client: SnapshotReader,
) {
	const snapshot = job.inputSnapshot as Record<string, unknown> | null;
	if (
		job.serviceClass !== "GUEST_SLOW" ||
		!job.guestTrialId ||
		job.productKey !== input.productKey ||
		!snapshot ||
		snapshot.kind !== "image-to-image" ||
		snapshot.sourceAssetId !== input.sourceAssetId ||
		snapshot.prompt !== input.prompt.trim() ||
		snapshot.skuKey !== input.skuKey ||
		(snapshot.aspectRatio ?? "auto") !== (input.aspectRatio ?? "auto") ||
		snapshot.background !== input.background
	)
		throw new Error("IDEMPOTENCY_CONFLICT");
	return acceptedGuestSnapshot(job.id, job.guestTrialId, input, client);
}

export async function findGuestSubmission(input: GuestSubmission, client: SnapshotReader) {
	const [job] = await client.$queryRaw<SubmittedGuestJob[]>(submittedGuestJob(input));
	return job ? replayGuestSubmission(job, input, client) : null;
}

// One short-lived claim per anonymous owner, independent of request keys and challenge tokens.
// It only suppresses duplicate external calls. The admission transaction owns every permission.
export async function claimGuestSubmission(
	input: GuestSubmission & {
		subjectHash: string;
		promptPolicy: { provider: string; ruleVersion: string };
	},
	catalogKeys: readonly string[],
	client: SqlExecutor,
) {
	const rejection = recentImagePromptRejectionSql(
		input.ownerId,
		{ prompt: input.prompt.trim(), ...input.promptPolicy },
		input,
	);
	const [job] = await client.$queryRaw<
		Array<
			GuestPolicyRow & {
				recentRejection: unknown;
				accepted: SubmittedGuestJob | null;
				leaseId: string | null;
				denial: "TURNSTILE_REPLAY" | "TRIAL_UNAVAILABLE" | null;
				source: ReviewedGuestClaimSource | null;
			}
		>
	>`
	WITH candidate AS MATERIALIZED (
		SELECT CASE WHEN job.id IS NOT NULL THEN to_json(job) END AS accepted, checks.*
		FROM (VALUES (1)) anchor(n)
		LEFT JOIN (${submittedGuestJob(input)}) job ON TRUE
		LEFT JOIN LATERAL (
			SELECT policy.*,
				CASE WHEN EXISTS (SELECT 1 FROM guest_abuse_bucket
					WHERE scope='guest-turnstile-token' AND "subjectHash"=${input.turnstileTokenHash} AND "windowStart"=to_timestamp(0))
					THEN 'TURNSTILE_REPLAY'
					WHEN ${guestTrialUsedSql(input)} THEN 'TRIAL_UNAVAILABLE'
				END AS denial, (
					SELECT row_to_json(source) FROM (
						SELECT b.id AS "bootstrapId", b."promotionPeriod", d.id AS "draftId", a.id AS "assetId", a."ownerId",
							a."mimeType", a."byteSize", a.checksum,
							(extract(epoch FROM least(b."expiresAt", d."expiresAt", a."deleteAfter", a."verificationValidUntil")) * 1000)::bigint AS "validUntilMs"
						FROM guest_session_bootstrap b
						JOIN generation_draft d ON d.id=b."claimedDraftId" AND d."assetId"=b."sourceAssetId"
						JOIN media_asset a ON a.id=b."sourceAssetId" AND a."ownerId"=b."ownerId"
						WHERE b."sourceAssetId"=${input.sourceAssetId} AND b."ownerId"=${input.ownerId}
							AND b."completedAt" IS NOT NULL AND d."ownerType"='USER' AND d."ownerId"=b."ownerId"
							AND d."submittedByUserId"=b."ownerId" AND d.status='SUBMITTED' AND a."ownerType"='USER'
							AND a.kind='INPUT' AND a.status='READY' AND a."retentionClass"='GUEST_TRIAL' AND a."deletedAt" IS NULL
							AND b."expiresAt">statement_timestamp() AND d."expiresAt">statement_timestamp()
							AND a."verificationEngine"='legacy' AND a."verificationProvider"=${input.verification.provider}
							AND a."verificationRuleVersion"=${input.verification.ruleVersion} AND a."verificationPolicyVersion"=${input.verification.policyVersion}
							AND a."deleteAfter">statement_timestamp() AND a."verificationValidUntil">statement_timestamp()
					) source
				) AS source
			FROM (${guestPolicyQuery(catalogKeys)}) policy
			LIMIT CASE WHEN job.id IS NULL THEN 1 ELSE 0 END
		) checks ON TRUE
	), claimed AS (${imageSubmissionClaimSql(
		Prisma.sql`${input.subjectHash}`,
		Prisma.sql`accepted IS NULL AND denial IS NULL AND source IS NOT NULL`,
	)})
	SELECT candidate.*, claimed.id AS "leaseId",
		CASE WHEN claimed.id IS NOT NULL THEN ${rejection} END AS "recentRejection"
	FROM candidate LEFT JOIN claimed ON TRUE`;
	if (!job) throw new Error("GUEST_RUNTIME_UNAVAILABLE");
	if (job.accepted) return replayGuestSubmission(job.accepted, input, client);
	if (job.source && !job.denial && !job.leaseId) return { busy: true } as const;
	return {
		switches: { override: guestOverride(job), disabledKeys: job.disabledKeys },
		denial: job.denial ?? undefined,
		recentRejection: job.recentRejection,
		source: job.source ?? undefined,
		leaseId: job.leaseId,
	};
}

export function releaseGuestSubmission(leaseId: string, client: SqlExecutor) {
	return client.$executeRaw(releaseImageSubmissionSql(leaseId));
}

export type GuestAdmissionDenialReason =
	| "CAPABILITY"
	| "CONTENT"
	| "DEVICE_LIMIT"
	| "GLOBAL_RATE_LIMIT"
	| "INPUT"
	| "IP_RATE_LIMIT"
	| "OWNER_CAPACITY"
	| "QUEUE_CAPACITY"
	| "QUOTE"
	| "RISK_CAPACITY"
	| "SUBNET_RATE_LIMIT"
	| "TRIAL_UNAVAILABLE"
	| "TURNSTILE"
	| "TURNSTILE_REPLAY";

export interface RecordGuestAdmissionDenialInput {
	leaseId?: string | null;
	promotionPeriod: string;
	reason: GuestAdmissionDenialReason;
	subjectHash: string;
	now: Date;
	evidenceTtlMs: number;
}

export async function recordGuestAdmissionDenial(
	input: RecordGuestAdmissionDenialInput,
	client: MediaTransactionClient,
): Promise<void> {
	if (
		!input.promotionPeriod ||
		!/^[A-Z][A-Z0-9_]{0,127}$/.test(input.reason) ||
		!/^[a-f0-9]{64}$/.test(input.subjectHash) ||
		Number.isNaN(input.now.getTime()) ||
		!Number.isSafeInteger(input.evidenceTtlMs) ||
		input.evidenceTtlMs <= 0
	) {
		throw new Error("GUEST_DENIAL_INPUT_INVALID");
	}
	const windowMs = 24 * 60 * 60_000;
	const windowStart = new Date(Math.floor(input.now.getTime() / windowMs) * windowMs);
	const windowEnd = new Date(windowStart.getTime() + windowMs);
	const expiresAt = new Date(input.now.getTime() + input.evidenceTtlMs);
	// Release only the preflight holder in the same statement as the non-sliding counter.
	const release = input.leaseId
		? Prisma.sql`WITH released AS (${releaseImageSubmissionSql(input.leaseId)})`
		: Prisma.empty;
	await getRequestSqlDatabase(client).$executeRaw`
        ${release}
        INSERT INTO guest_abuse_bucket (id,scope,"subjectHash","windowStart","windowEnd","rejectionCount","expiresAt","updatedAt")
        VALUES (gen_random_uuid()::text,${"guest-denial:" + input.promotionPeriod + ":" + input.reason},
            ${input.subjectHash},${windowStart},${windowEnd},1,${expiresAt},clock_timestamp())
        ON CONFLICT (scope,"subjectHash","windowStart")
        DO UPDATE SET "rejectionCount"=guest_abuse_bucket."rejectionCount"+1,"updatedAt"=clock_timestamp()`;
}

export async function createGuestGenerationTransaction(
	input: CreateGuestGenerationTransactionInput,
	client: MediaTransactionClient,
	resolveCanonicalQuote: ResolveCanonicalGuestGenerationQuote,
): Promise<CreateGuestGenerationTransactionResult> {
	validateAdmissionInput(input);
	try {
		if (!(input.turnstile.expiresAt > input.now)) throw new Error("TURNSTILE_EXPIRED");
		return await runMediaMutation<CreateGuestGenerationTransactionResult>(client, async (tx) => {
			await acquireGuestAdmissionLocks(input, tx);
			const admission = await loadAdmissionSource(input, tx);
			if (admission.replay) return acceptedReplay(input, admission.replay, tx);
			await enforceGuestBoundaryRateLimits(
				tx,
				"guest-generate",
				input.now,
				input,
				input.abuseEvidenceTtlMs,
			);
			const resultExpiresAt = new Date(
				Math.min(input.now.getTime() + input.retentionMs, admission.deleteAfter.getTime()),
			);
			// Budget refusals take precedence over stale prices. The same transaction
			// rolls back this hold if the canonical quote or any later check fails.
			const { slow, queueDepth } = await holdQuotedRisk(input, resultExpiresAt, tx);
			const queueCapacity = input.queueCapacity ?? 1;
			// A display estimate may exceed the asset lifetime. It is never an
			// admission or scheduling constraint; actual expiry stays authoritative.
			const estimate = deriveGuestQueueEstimate({
				now: input.now,
				queueDepth: slow ? Math.max(queueDepth, queueCapacity) : queueDepth,
				queueCapacity,
				serviceTimeMs: slow ? input.serviceTimeMs * 2 : input.serviceTimeMs,
				immutableExpiry: resultExpiresAt,
			}) ?? { projectedDispatchAt: input.now, estimateExpiresAt: resultExpiresAt };
			const { projectedDispatchAt, estimateExpiresAt } = estimate;

			await assertCanonicalGuestQuote(input, resolveCanonicalQuote);
			// The trial and job refer to one another. Allocate their IDs together and
			// bind the exact approved snapshot without reading it back into the Worker.
			// All constraints, funding, receipts and the wake commit or roll back together.
			const subjects = guestEntitlementSubjects(input);
			const [created] = await tx.$queryRaw<
				Array<{ jobId: string; trialId: string; quoteId: string; eventId: string }>
			>`
				WITH ${moderatedGenerationQuoteSql(input.quote)}, trial AS (
					INSERT INTO guest_media_trial (id,"ownerId","promotionPeriod",eligibility,"sponsorCredits",
						"sourceDraftId","sourceBootstrapId","sourceAssetId","sourceSessionHash","deviceHash",
						"ipHash","subnetHash","capabilityVersion","idempotencyFingerprint","abuseEvidenceExpiresAt",
						"frozenQuotedRiskMicros","projectedDispatchAt","estimateExpiresAt","expiresAt","currentJobId",
						"createdAt","updatedAt")
					SELECT gen_random_uuid()::text,"ownerId",${input.promotionPeriod},'IN_FLIGHT',credits,
						${input.sourceDraftId},${input.sourceBootstrapId},${input.sourceAssetId},${input.sourceSessionHash},
						${input.deviceHash},${input.ipHash},${input.subnetHash},${input.capabilityVersion},
						${input.idempotencyFingerprint},${new Date(input.now.getTime() + input.abuseEvidenceTtlMs)},
						"costMicros",${projectedDispatchAt},${estimateExpiresAt},${resultExpiresAt},gen_random_uuid()::text,
						${input.now},clock_timestamp()
					FROM reviewed_quote WHERE "expiresAt">clock_timestamp() AND ${resultExpiresAt}::timestamptz>clock_timestamp()
					RETURNING id,"currentJobId","sourceAssetId"
				), job AS (
					INSERT INTO generation_job (id,"ownerType","ownerId","submittedByUserId","quoteId","idempotencyKey",
						"productKey","catalogVersion","pricingVersion","creditsReserved","inputSnapshot","pricingSnapshot",
						"serviceClass",status,"guestTrialId","updatedAt")
					SELECT t."currentJobId",q."ownerType",q."ownerId",q."submittedByUserId",q.id,${input.idempotencyKey},
						q."productKey",q."catalogVersion",q."pricingVersion",q.credits,q."inputSnapshot",q."pricingSnapshot",
						'GUEST_SLOW','DISPATCH_QUEUED',t.id,clock_timestamp()
					FROM trial t CROSS JOIN reviewed_quote q RETURNING id,"quoteId","guestTrialId"
				), receipts AS (
					INSERT INTO guest_trial_entitlement ("subjectKey","trialId","reservedJobId","createdAt")
					SELECT unnest(${subjects}::text[]),"guestTrialId",id,${input.now} FROM job RETURNING "trialId"
				), binding AS (
					INSERT INTO generation_job_asset (id,"jobId","assetId","assetChecksum",role,position)
					SELECT gen_random_uuid()::text,j.id,t."sourceAssetId",${input.sourceAssetChecksum},'INPUT',0
					FROM job j JOIN trial t ON j."guestTrialId"=t.id RETURNING "jobId"
				), queued AS (
					INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
					SELECT gen_random_uuid()::text,'GENERATION_DISPATCH','GENERATION_JOB',"jobId",
						'generation-dispatch:' || "jobId" || ':0',jsonb_build_object('jobId',"jobId",'version',0)
					FROM binding WHERE (SELECT count(*) FROM receipts)=${subjects.length}
					RETURNING id,"aggregateId"
				)
				SELECT j.id AS "jobId",j."quoteId",j."guestTrialId" AS "trialId",e.id AS "eventId"
				FROM job j JOIN queued e ON j.id=e."aggregateId"`;
			if (!created) throw new Error("GUEST_TRIAL_UNAVAILABLE");
			const { jobId, trialId, quoteId, eventId } = created;
			await recordNewQuoteTextModerationOutcome(
				{ quoteId, moderation: input.quote.moderation },
				tx,
			);
			const reservedAt = await reserveSponsoredGuestCredits(
				{
					ownerId: input.ownerId,
					trialId,
					jobId,
					promotionPeriod: input.promotionPeriod,
					amount: input.sponsorCredits,
					expiresAt: resultExpiresAt,
				},
				tx,
			);
			// Recheck after the last budget, incident and credit lock. The
			// draft and review deadlines do not shorten an accepted result's TTL.
			if (input.turnstile.expiresAt <= reservedAt) throw new Error("TURNSTILE_EXPIRED");
			if (input.quote.expiresAt <= reservedAt) throw new Error("GUEST_CONFIGURATION_ERROR");
			if (admission.validUntil <= reservedAt || resultExpiresAt <= reservedAt)
				throw new Error("GUEST_INPUT_UNAVAILABLE");
			return {
				jobId,
				trialId,
				created: true,
				eventId,
				...guestSelection(input.quote.productKey, input.quote.inputSnapshot),
				stage: "WAITING",
				projectedDispatchAt,
				estimateExpiresAt,
				resultExpiresAt,
				approvedResult: null,
				trialConsumed: false,
				linkReady: true,
			};
		});
	} catch (error) {
		if (isDatabaseUniqueConflict(error)) {
			const [job] = await getRequestSqlDatabase(client).$queryRaw<GuestAdmissionReplay[]>(
				guestAdmissionReplaySql(input),
			);
			if (job) return acceptedReplay(input, job, getRequestSqlDatabase(client));
		}
		const denialReason = guestAdmissionDenialReason(error);
		if (denialReason) {
			await recordGuestAdmissionDenial(
				{
					promotionPeriod: input.promotionPeriod,
					reason: denialReason,
					subjectHash: input.denialSubjectHash,
					now: input.now,
					evidenceTtlMs: input.abuseEvidenceTtlMs,
				},
				client,
			).catch(() => undefined);
		}
		throw error;
	}
}

async function assertCanonicalGuestQuote(
	input: CreateGuestGenerationTransactionInput,
	resolveCanonicalQuote: ResolveCanonicalGuestGenerationQuote,
): Promise<void> {
	let canonical: CanonicalGuestGenerationQuote;
	try {
		canonical = await resolveCanonicalQuote({
			productKey: input.quote.productKey as GuestTrialProductKey,
			inputSnapshot: input.quote.inputSnapshot,
		});
	} catch {
		throw new Error("GUEST_PRICE_CHANGED");
	}
	// The quote writer verifies the entire moderation fingerprint. Compare only
	// the pricing fields that the canonical resolver owns here.
	if (
		canonical.productKey !== input.quote.productKey ||
		canonical.catalogVersion !== input.quote.catalogVersion ||
		canonical.pricingVersion !== input.quote.pricingVersion ||
		canonical.credits !== GUEST_MEDIA_SPONSOR_CREDITS ||
		canonical.credits !== input.sponsorCredits ||
		canonical.credits !== input.quote.credits ||
		canonical.costMicros <= 0n ||
		canonical.costMicros !== (input.quote.costMicros ?? 0n) ||
		!isDeepStrictEqual(canonical.pricingSnapshot, input.quote.pricingSnapshot ?? {})
	) {
		throw new Error("GUEST_PRICE_CHANGED");
	}
}

function ownerPromotionKey(ownerId: string, promotionPeriod: string) {
	return `guest-owner-promotion:${ownerId}:${promotionPeriod}`;
}

export async function lockGuestOwnerPromotion(
	tx: SqlExecutor,
	ownerId: string,
	promotionPeriod: string,
): Promise<void> {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${ownerPromotionKey(ownerId, promotionPeriod)}, 0))`;
}

async function acquireGuestAdmissionLocks(
	input: CreateGuestGenerationTransactionInput,
	tx: SqlExecutor,
): Promise<void> {
	// The sorted entitlement keys include every owner, across promotion changes
	// and request ids. Global rate and campaign funds use their own atomic holds.
	const keys = [
		`guest-device:${input.deviceHash}`,
		...guestEntitlementSubjects(input).map((subject) => `guest-entitlement:${subject}`),
		ownerPromotionKey(input.ownerId, input.promotionPeriod),
	];
	await tx.$executeRaw`
		SELECT pg_advisory_xact_lock(hashtextextended(key,0))
		FROM jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) WITH ORDINALITY AS locks(key,position)
		ORDER BY position`;
}

type GuestAdmissionReplay = {
	id: string;
	guestTrialId: string | null;
	matches: boolean | null;
	inputFingerprint: string | null;
	expiresAtMs: number | null;
};

function guestAdmissionReplaySql(input: CreateGuestGenerationTransactionInput) {
	return Prisma.sql`
		SELECT job.id,job."guestTrialId",quote."inputFingerprint",
			(extract(epoch FROM quote."expiresAt") * 1000)::double precision AS "expiresAtMs", (
			trial."ownerId"=job."ownerId" AND trial."promotionPeriod"=${input.promotionPeriod}
			AND trial."idempotencyFingerprint"=${input.idempotencyFingerprint}
			AND job."serviceClass"='GUEST_SLOW' AND job."productKey"=${input.quote.productKey}
			AND EXISTS(SELECT 1 FROM generation_job_asset WHERE "jobId"=job.id AND role='INPUT'
				AND "assetId"=${input.sourceAssetId} AND "assetChecksum"=${input.sourceAssetChecksum})
		) AS matches
		FROM generation_job job LEFT JOIN guest_media_trial trial ON trial.id=job."guestTrialId"
		LEFT JOIN generation_quote quote ON quote.id=job."quoteId"
		WHERE job."ownerType"='USER' AND job."ownerId"=${input.ownerId}
			AND job."idempotencyKey"=${input.idempotencyKey}`;
}

function acceptedReplay(
	input: CreateGuestGenerationTransactionInput,
	job: GuestAdmissionReplay,
	client: SnapshotReader,
) {
	if (!job.matches || !job.guestTrialId || !job.inputFingerprint || job.expiresAtMs == null) {
		throw new Error("IDEMPOTENCY_CONFLICT");
	}
	// Concurrent requests mint different server deadlines. Verify the incoming review,
	// then bind the same payload to the winner's deadline without renewing the quote.
	const { quote } = input;
	const submitted = fingerprintGenerationQuoteSecurityPayload(quote);
	const accepted =
		quote.expiresAt.getTime() === job.expiresAtMs
			? submitted
			: fingerprintGenerationQuoteSecurityPayload({
					...quote,
					expiresAt: new Date(job.expiresAtMs),
				});
	if (
		quote.moderation.decision !== "ALLOW" ||
		submitted !== quote.moderation.inputFingerprint ||
		accepted !== job.inputFingerprint
	) {
		throw new Error("IDEMPOTENCY_CONFLICT");
	}
	return acceptedGuestSnapshot(
		job.id,
		job.guestTrialId,
		{ ownerId: input.ownerId, now: input.now, verification: input.assetModeration },
		client,
	);
}

async function acceptedGuestSnapshot(
	jobId: string,
	trialId: string,
	input: Pick<GuestSubmission, "ownerId" | "now" | "verification">,
	client: SnapshotReader,
): Promise<CreateGuestGenerationTransactionResult> {
	const replay = await getGuestJobSnapshot(
		{ jobId, ownerId: input.ownerId, now: input.now, verification: input.verification },
		client,
	);
	if (!replay) throw new Error("GUEST_JOB_UNAVAILABLE");
	return { ...replay, trialId, created: false };
}

async function loadAdmissionSource(input: CreateGuestGenerationTransactionInput, tx: SqlExecutor) {
	// The first statement after the issuance locks sees both concurrent winners
	// and newer denials. A replay never spends another token or reads draft data.
	const browser = Boolean(
		input.browserSubjectHash && /^[a-f0-9]{64}$/.test(input.browserSubjectHash),
	);
	const token = insertGuestTurnstileReceipt(
		input.turnstile,
		Prisma.sql`WHERE ${browser && input.freeEligibility === "eligible"} AND NOT EXISTS (SELECT FROM replay)`,
	);
	const [source] = await tx.$queryRaw<
		Array<{
			now: Date;
			replay: GuestAdmissionReplay | null;
			tokenAccepted: boolean;
			linkInProgress: boolean;
			trialUsed: boolean;
			anonymous: boolean;
			deleteAfter: Date | null;
			validUntil: Date | null;
		}>
	>`
		WITH replay AS MATERIALIZED (${guestAdmissionReplaySql(input)}), token AS (${token} RETURNING 1)
		SELECT (SELECT to_jsonb(r) FROM replay r) AS replay, boundary."now", EXISTS (SELECT FROM token) AS "tokenAccepted", principal."id" IS NOT NULL AS anonymous,
		EXISTS (SELECT 1 FROM "guest_link_intent"
			WHERE "anonymousOwnerId"=boundary."ownerId" AND "promotionPeriod"=boundary."period") AS "linkInProgress",
		${guestTrialUsedSql(input)} AS "trialUsed",
		approved."deleteAfter",approved."validUntil"
		FROM (SELECT GREATEST(clock_timestamp(), ${input.now}::timestamptz) AS "now",
			${input.ownerId}::text AS "ownerId", ${input.promotionPeriod}::text AS "period") boundary
		LEFT JOIN "user" principal ON principal."id"=boundary."ownerId" AND principal."isAnonymous"
		LEFT JOIN LATERAL (
			SELECT asset."deleteAfter",LEAST(bootstrap."expiresAt",draft."expiresAt",review."validUntil") AS "validUntil"
			FROM "guest_session_bootstrap" bootstrap
			JOIN "generation_draft" draft ON draft."id"=bootstrap."claimedDraftId"
			JOIN "media_asset" asset ON asset."id"=bootstrap."sourceAssetId" AND asset."id"=draft."assetId"
			JOIN LATERAL (
				SELECT r."status", r."assetChecksum", r."verificationGeneration", r."attemptNumber",
					r."evidenceKind", r."provider", r."providerTaskId", r."ruleVersion", r."policyVersion", r."validUntil"
				FROM "asset_moderation_result" r WHERE r."assetId"=asset."id"
				ORDER BY r."verificationGeneration" DESC, r."attemptNumber" DESC, r."createdAt" DESC, r."id" DESC LIMIT 1
			) review ON TRUE
			WHERE bootstrap."id"=${input.sourceBootstrapId} AND bootstrap."ownerId"=principal."id"
				AND bootstrap."promotionPeriod"=boundary."period" AND bootstrap."completedAt" IS NOT NULL
				AND bootstrap."expiresAt">boundary."now"
				AND draft."id"=${input.sourceDraftId} AND draft."ownerType"='USER' AND draft."ownerId"=principal."id"
				AND draft."submittedByUserId"=principal."id" AND draft."status"='SUBMITTED' AND draft."expiresAt">boundary."now"
				AND asset."id"=${input.sourceAssetId} AND asset."ownerType"='USER' AND asset."ownerId"=principal."id"
				AND asset."kind"='INPUT' AND asset."status"='READY' AND asset."retentionClass"='GUEST_TRIAL'
				AND asset."deletedAt" IS NULL AND asset."deleteAfter">boundary."now"
				AND asset."byteSize" BETWEEN 1 AND ${BigInt(input.maximumBytes)} AND asset."checksum"=${input.sourceAssetChecksum}
				AND asset."verificationEngine"='legacy' AND review."status"='APPROVED'
				AND review."assetChecksum"=asset."checksum" AND review."evidenceKind"=asset."kind"
				AND review."verificationGeneration"=asset."verificationGeneration"
				AND review."attemptNumber"=asset."verificationAttemptCount" AND review."attemptNumber">0
				AND review."provider"=asset."verificationProvider" AND review."provider"=${input.assetModeration.provider}
				AND review."providerTaskId" IS NOT DISTINCT FROM asset."verificationProviderTaskId"
				AND review."ruleVersion"=asset."verificationRuleVersion" AND review."ruleVersion"=${input.assetModeration.ruleVersion}
				AND review."policyVersion"=asset."verificationPolicyVersion" AND review."policyVersion"=${input.assetModeration.policyVersion}
				AND review."validUntil"=asset."verificationValidUntil" AND review."validUntil">boundary."now"
			LIMIT CASE WHEN EXISTS (SELECT FROM token) THEN 1 ELSE 0 END
		) approved ON TRUE
	`;
	if (!source) throw new Error("GUEST_OWNER_UNAVAILABLE");
	if (source.replay) return { replay: source.replay } as const;
	if (!browser) throw new Error("GUEST_BROWSER_COOKIE_REQUIRED");
	if (input.freeEligibility !== "eligible")
		throw new Error(
			input.freeEligibility === "excluded" ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED",
		);
	if (!source.tokenAccepted) throw new Error("TURNSTILE_REPLAYED");
	if (source.linkInProgress) throw new Error("GUEST_LINK_IN_PROGRESS");
	if (source.trialUsed) throw new Error("GUEST_TRIAL_UNAVAILABLE");
	if (!source.anonymous) throw new Error("GUEST_OWNER_UNAVAILABLE");
	if (!(input.turnstile.expiresAt > source.now)) throw new Error("TURNSTILE_EXPIRED");
	if (!(input.quote.expiresAt > source.now)) throw new Error("GUEST_CONFIGURATION_ERROR");
	if (!source.deleteAfter || !source.validUntil) throw new Error("GUEST_INPUT_UNAVAILABLE");
	return { deleteAfter: source.deleteAfter, validUntil: source.validUntil } as const;
}

async function holdQuotedRisk(
	input: CreateGuestGenerationTransactionInput,
	expiresAt: Date,
	tx: SqlExecutor,
) {
	const risk = input.quote.costMicros ?? 0n;
	if (risk <= 0n) throw new Error("GUEST_PRICE_CHANGED");
	// PostgreSQL checks a candidate insert before resolving a unique conflict.
	if (input.riskBudgetMicros !== null && risk * 100n >= input.riskBudgetMicros * 90n)
		throw new Error("GUEST_RISK_CAPACITY");
	// LEAST ignores NULL in PostgreSQL, so only two uncapped controls remove the
	// limit. Test the current locked counters, including concurrent settlements.
	// Once the projection reaches expiry, counting more jobs cannot change the display.
	const maxDepth = Math.min(
		2_147_483_647,
		Math.ceil((expiresAt.getTime() - input.now.getTime()) / input.serviceTimeMs) *
			(input.queueCapacity ?? 1),
	);
	const [held] = await tx.$queryRaw<Array<{ slow: boolean; queueDepth: number }>>`
		INSERT INTO guest_risk_budget_bucket AS budget
			(id, "promotionPeriod", "subjectHash", "reservedMicros", "hardLimitMicros", "expiresAt", "updatedAt")
		VALUES (gen_random_uuid()::text, ${input.promotionPeriod}, 'global', ${risk},
			${input.riskBudgetMicros}, ${expiresAt}, clock_timestamp())
		ON CONFLICT ("promotionPeriod", "subjectHash") DO UPDATE SET
			"reservedMicros" = budget."reservedMicros" + EXCLUDED."reservedMicros",
			"hardLimitMicros" = LEAST(budget."hardLimitMicros", EXCLUDED."hardLimitMicros"),
			"expiresAt" = GREATEST(budget."expiresAt", EXCLUDED."expiresAt"),
			version = budget.version + 1, "updatedAt" = clock_timestamp()
		WHERE (budget."hardLimitMicros" IS NULL AND EXCLUDED."hardLimitMicros" IS NULL)
			OR (budget."reservedMicros"::numeric + budget."consumedMicros" + EXCLUDED."reservedMicros") * 100
				< LEAST(budget."hardLimitMicros", EXCLUDED."hardLimitMicros")::numeric * 90
		RETURNING COALESCE(("reservedMicros"::numeric + "consumedMicros") * 100
			>= "hardLimitMicros"::numeric * 75, false) AS slow, (
			SELECT count(*)::integer FROM (
				SELECT 1 FROM generation_job j JOIN guest_media_trial t ON t.id=j."guestTrialId"
				WHERE j."serviceClass"='GUEST_SLOW' AND t."promotionPeriod"=${input.promotionPeriod}
					AND j.status=ANY(${[...ACTIVE_GENERATION_JOB_STATUSES]}::"GenerationJobStatus"[])
				LIMIT ${maxDepth}
			) queued
		) AS "queueDepth"`;
	if (!held) throw new Error("GUEST_RISK_CAPACITY");
	return held;
}

function guestAdmissionDenialReason(error: unknown): GuestAdmissionDenialReason | null {
	if (!(error instanceof Error)) return null;
	const reasonByCode: Partial<Record<string, GuestAdmissionDenialReason>> = {
		GUEST_DEVICE_LIMIT: "DEVICE_LIMIT",
		GUEST_GLOBAL_RATE_LIMIT: "GLOBAL_RATE_LIMIT",
		GUEST_INPUT_UNAVAILABLE: "INPUT",
		GUEST_IP_RATE_LIMIT: "IP_RATE_LIMIT",
		GUEST_LINK_IN_PROGRESS: "TRIAL_UNAVAILABLE",
		GUEST_OWNER_CAPACITY: "OWNER_CAPACITY",
		GUEST_PRICE_CHANGED: "QUOTE",
		GUEST_QUEUE_CAPACITY: "QUEUE_CAPACITY",
		GUEST_RISK_CAPACITY: "RISK_CAPACITY",
		GUEST_SUBNET_RATE_LIMIT: "SUBNET_RATE_LIMIT",
		GUEST_TRIAL_UNAVAILABLE: "TRIAL_UNAVAILABLE",
		TURNSTILE_EXPIRED: "TURNSTILE",
		TURNSTILE_REPLAYED: "TURNSTILE_REPLAY",
	};
	return reasonByCode[error.message] ?? null;
}

function validateAdmissionInput(input: CreateGuestGenerationTransactionInput): void {
	if (
		!input.ownerId ||
		!input.promotionPeriod ||
		!input.capabilityVersion ||
		!input.idempotencyKey.trim() ||
		!/^\w[\w.-]{7,127}$/.test(input.idempotencyKey) ||
		![
			input.sourceSessionHash,
			input.deviceHash,
			input.ipHash,
			input.subnetHash,
			input.idempotencyFingerprint,
			input.denialSubjectHash,
			input.sourceAssetChecksum,
			input.turnstile.tokenHash,
		].every((value) => /^[a-f0-9]{64}$/.test(value)) ||
		input.sponsorCredits !== GUEST_MEDIA_SPONSOR_CREDITS ||
		input.quote.credits !== input.sponsorCredits ||
		!isCurrentGuestQuoteInput(input.quote.productKey, input.quote.inputSnapshot) ||
		input.quote.ownerType !== "USER" ||
		input.quote.ownerId !== input.ownerId ||
		input.quote.submittedByUserId !== input.ownerId
	) {
		throw new Error("GUEST_PRICE_CHANGED");
	}
	for (const value of [
		input.retentionMs,
		input.serviceTimeMs,
		input.queueCapacity ?? 1,
		input.maximumBytes,
		input.maximumGlobalRequestsPerMinute,
		input.maximumGlobalRequestsPerHour,
		input.abuseEvidenceTtlMs,
	]) {
		if (!Number.isSafeInteger(value) || value <= 0) throw new Error("GUEST_CONFIGURATION_ERROR");
	}
	if (
		(input.riskBudgetMicros !== null &&
			(typeof input.riskBudgetMicros !== "bigint" || input.riskBudgetMicros <= 0n)) ||
		input.quote.expiresAt <= input.now ||
		Number.isNaN(input.turnstile.challengeTimestamp.getTime()) ||
		input.turnstile.expiresAt <= input.turnstile.challengeTimestamp
	) {
		throw new Error("GUEST_CONFIGURATION_ERROR");
	}
}

function isCurrentGuestQuoteInput(productKey: string, value: Prisma.InputJsonValue): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const input = value as Record<string, unknown>;
	return input.kind === "image-to-image" && isGuestTrialModel(productKey, input.skuKey);
}
