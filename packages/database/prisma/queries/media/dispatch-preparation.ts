import {
	IMAGE_PHASE_OWNER_LEASE_MS,
	imagePhaseIdentity,
	sameImagePhaseOwner,
	type ImagePhaseOwner,
} from "../../../shared/image-phase-ownership";
import { getSnapshotReader, type SnapshotReader, type SqlExecutor } from "../../client";
import type {
	GenerationAttempt,
	GenerationJob,
	GenerationQuote,
	GuestMediaTrial,
	MediaAsset,
	Prisma,
} from "../../generated/client";
import type { hasCurrentImageInputEvidence } from "./assets";
import {
	GUEST_RUNTIME_CONFIG_KEY,
	guestOverride,
	guestPolicyQuery,
	type GuestPolicyRow,
} from "./guest-runtime";
import {
	KIE_IMAGE_COMPLETION_NOTICE_PROVIDER,
	KIE_IMAGE_COMPLETION_NOTICE_PREFIX,
} from "./kie-callback";

type DispatchRead = Pick<
	GenerationJob,
	| "id"
	| "ownerId"
	| "serviceClass"
	| "productKey"
	| "catalogVersion"
	| "pricingVersion"
	| "inputSnapshot"
	| "pricingSnapshot"
	| "dispatchEligibleAt"
	| "guestTrialId"
	| "creditsReserved"
	| "status"
	| "version"
> &
	Pick<GenerationQuote, "costMicros" | "moderationDecision"> & {
		rowVersion: string;
		guestPeriod: string | null;
		existing:
			| (Pick<
					GenerationAttempt,
					| "id"
					| "provider"
					| "providerModelId"
					| "attemptNumber"
					| "status"
					| "uncertainSubmission"
					| "providerTaskId"
			  > & { submittedAt: string | null })
			| null;
		reconcileLeasedUntil: Date | null;
		unexpectedInputs: boolean;
		disabled: boolean;
		now: Date;
	};

/** A routing hint cannot authorize a send. The claim calls this again under its job
 * lock with the required version and checks the live switches in that same read. */
export async function readDispatchJob(jobId: string, db: SnapshotReader, version: number | null) {
	const [row] = await getSnapshotReader(db).$queryRaw<DispatchRead[]>`
		SELECT j.id,j."ownerId",j."serviceClass",j."productKey",j."catalogVersion",j."pricingVersion",
			j."inputSnapshot",j."pricingSnapshot",j."dispatchEligibleAt",j."guestTrialId",j."creditsReserved",
			j.status,j.version,j.xmin::text AS "rowVersion",q."costMicros",q."moderationDecision",g."promotionPeriod" AS "guestPeriod",
			to_jsonb(a) - 'reconcileLeasedUntil' AS existing,a."reconcileLeasedUntil",clock_timestamp() AS now,
			CASE WHEN j."inputSnapshot"->'sourceAssetId' IS NULL THEN
				q."inputSnapshot"->'sourceAssetId' IS NOT NULL OR q."inputSnapshot"->'referenceAssetId' IS NOT NULL
				OR EXISTS (SELECT 1 FROM generation_job_asset b WHERE b."jobId"=j.id AND b.role='INPUT')
			ELSE false END AS "unexpectedInputs",
			CASE WHEN ${version !== null} THEN EXISTS (
				SELECT 1 FROM runtime_config_override WHERE active AND value='false'::jsonb
					AND "configKey" IN ('media.generation.enabled','media.model.'||j."productKey"||'.enabled')
			) ELSE false END AS "disabled"
		FROM generation_job j JOIN generation_quote q ON q.id=j."quoteId"
		LEFT JOIN guest_media_trial g ON g.id=j."guestTrialId"
		LEFT JOIN LATERAL (
			SELECT id,provider,"providerModelId","attemptNumber",status,"uncertainSubmission",
				"providerTaskId","submittedAt","reconcileLeasedUntil"
			FROM generation_attempt WHERE "jobId"=j.id ORDER BY "attemptNumber" DESC LIMIT 1
		) a ON true
		WHERE j.id=${jobId} AND j."executionEngine"='legacy' AND (${version}::int IS NULL OR
			(j.version=${version} AND j.status IN ('RESERVED','DISPATCH_QUEUED')))`;
	if (!row) return null;
	const { costMicros, moderationDecision, ...job } = row;
	return { ...job, quote: { costMicros, moderationDecision } };
}

export type DispatchJob = NonNullable<Awaited<ReturnType<typeof readDispatchJob>>>;

type DispatchTrialRow = Pick<
	GuestMediaTrial,
	| "id"
	| "ownerId"
	| "promotionPeriod"
	| "eligibility"
	| "riskState"
	| "frozenQuotedRiskMicros"
	| "sponsorCredits"
	| "currentJobId"
	| "consumedJobId"
	| "expiresAt"
	| "providerBoundaryAt"
> & {
	checkedAt: Date;
	riskExpiresAt: Date | null;
	reservedMicros: bigint | null;
	consumedMicros: bigint | null;
	hardLimitMicros: bigint | null;
};

/** Read current campaign rules, funding and trial together after the promotion lock. */
export async function lockDispatchTrial(job: DispatchJob, tx: SqlExecutor) {
	if (!job.guestTrialId || !job.guestPeriod) return null;
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`guest-owner-promotion:${job.ownerId}:${job.guestPeriod}`}, 0))`;
	const [trial] = await tx.$queryRaw<Array<DispatchTrialRow & GuestPolicyRow>>`
		SELECT t.id,t."ownerId",t."promotionPeriod",t.eligibility,t."riskState",t."frozenQuotedRiskMicros",t."sponsorCredits",
			t."currentJobId",t."consumedJobId",t."expiresAt",t."providerBoundaryAt",clock_timestamp() AS "checkedAt",
			b."expiresAt" AS "riskExpiresAt",b."reservedMicros",b."consumedMicros",b."hardLimitMicros",policy.*
		FROM guest_media_trial t CROSS JOIN (${guestPolicyQuery([])}) policy
		LEFT JOIN guest_risk_budget_bucket b ON b."promotionPeriod"=t."promotionPeriod" AND b."subjectHash"='global'
		WHERE t.id=${job.guestTrialId} AND t."ownerId"=${job.ownerId}
			AND t."promotionPeriod"=${job.guestPeriod} FOR UPDATE OF t`;
	return trial ? { ...trial, override: guestOverride(trial) } : null;
}

export type DispatchTrial = NonNullable<Awaited<ReturnType<typeof lockDispatchTrial>>>;

/** Never cross the provider boundary with expired or displaced campaign funding.
 * A failed guard rolls the prepared attempt, ownership and both mutations back. */
export async function consumeDispatchTrial(
	trial: DispatchTrial,
	jobId: string,
	riskLimit: bigint | null,
	tx: SqlExecutor,
) {
	const [consumed] = await tx.$queryRaw<Array<{ committed: boolean; consumed: boolean }>>`
		WITH committed AS (
			UPDATE guest_risk_budget_bucket b SET "reservedMicros"=b."reservedMicros"-${trial.frozenQuotedRiskMicros},
				"consumedMicros"=b."consumedMicros"+${trial.frozenQuotedRiskMicros},version=b.version+1,"updatedAt"=clock_timestamp()
			WHERE b."promotionPeriod"=${trial.promotionPeriod} AND b."subjectHash"='global'
				AND b."reservedMicros">=${trial.frozenQuotedRiskMicros} AND b."expiresAt">clock_timestamp()
				AND (b."hardLimitMicros" IS NULL OR b."reservedMicros"+b."consumedMicros"<=b."hardLimitMicros")
				AND (${riskLimit}::bigint IS NULL OR b."reservedMicros"+b."consumedMicros"<=${riskLimit}::bigint)
				AND EXISTS (SELECT 1 FROM runtime_config_override WHERE "configKey"=${GUEST_RUNTIME_CONFIG_KEY}
					AND version=${trial.override?.version ?? null} AND active AND "revertedAt" IS NULL)
			RETURNING "updatedAt"
		), consumed AS (
			UPDATE guest_media_trial t SET "currentJobId"=NULL,"consumedJobId"=${jobId},eligibility='CONSUMED',
				"riskState"='COMMITTED',"providerBoundaryAt"=c."updatedAt","consumedAt"=c."updatedAt","updatedAt"=c."updatedAt"
			FROM committed c WHERE t.id=${trial.id} AND t."currentJobId"=${jobId} AND t."consumedJobId" IS NULL
				AND t.eligibility='IN_FLIGHT' AND t."riskState"='HELD' AND t."providerBoundaryAt" IS NULL
				AND t."expiresAt">clock_timestamp() RETURNING t.id
		)
		SELECT EXISTS(SELECT 1 FROM committed) AS committed, EXISTS(SELECT 1 FROM consumed) AS consumed`;
	if (!consumed?.committed) throw new Error("GUEST_RISK_COMMIT_FAILED");
	if (!consumed.consumed) throw new Error("GUEST_TRIAL_CONSUME_FAILED");
}

type DispatchAsset = Parameters<typeof hasCurrentImageInputEvidence>[0] &
	Pick<
		MediaAsset,
		| "id"
		| "objectKey"
		| "byteSize"
		| "storageEtag"
		| "storageVersionId"
		| "width"
		| "height"
		| "deleteAfter"
		| "verificationEngine"
	>;
type Review = DispatchAsset["moderationResults"][number];

/** Lock in the same stable order as admission, even for jobs using the same
 * photos in reverse. Read both verdicts in one fresh snapshot in user order.
 * A missing or cross-owner join must invalidate the entire set of bindings. */
export async function readDispatchInputs(
	jobId: string,
	assetIds: readonly string[],
	tx: SqlExecutor,
) {
	if (assetIds.length < 1 || assetIds.length > 2 || new Set(assetIds).size !== assetIds.length)
		return null;
	const keys = [...assetIds].sort().map((id) => "media-verification:" + id);
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(name, 0))
		FROM unnest(${keys}::text[]) WITH ORDINALITY AS keys(name,position) ORDER BY position`;
	const rows = await tx.$queryRaw<
		Array<
			Omit<DispatchAsset, "moderationResults"> & {
				position: number;
				quotedSourceAssetId: string | null;
				quotedReferenceAssetId: string | null;
				assetChecksum: string;
				now: Date;
				review: (Omit<Review, "validUntil"> & { validUntil: string | null }) | null;
			}
		>
	>`
		SELECT b.position,b."assetChecksum",clock_timestamp() AS now,a.id,a.status,a.kind,a."deletedAt",a."deleteAfter",
			q."inputSnapshot"->>'sourceAssetId' AS "quotedSourceAssetId",
			q."inputSnapshot"->>'referenceAssetId' AS "quotedReferenceAssetId",
			a."objectKey",a."mimeType",a."byteSize",a."storageEtag",a."storageVersionId",a.width,a.height,
			a.checksum,a."verificationEngine",a."verificationGeneration",a."verificationAttemptCount",
			a."verificationProvider",a."verificationProviderTaskId",a."verificationRuleVersion",
			a."verificationPolicyVersion",a."verificationValidUntil",to_jsonb(r) AS review
		FROM generation_job_asset b JOIN generation_job j ON j.id=b."jobId" AND j."executionEngine"='legacy'
		JOIN generation_quote q ON q.id=j."quoteId" AND q."ownerType"=j."ownerType" AND q."ownerId"=j."ownerId"
			AND q."productKey"=j."productKey" AND q."inputSnapshot"->'kind'=j."inputSnapshot"->'kind'
		LEFT JOIN media_asset a ON a.id=b."assetId" AND a."ownerType"=j."ownerType" AND a."ownerId"=j."ownerId"
			AND a."verificationEngine"='legacy'
		LEFT JOIN LATERAL (
			SELECT status,"reasonCode","assetChecksum","verificationGeneration","attemptNumber","evidenceKind",
				provider,"providerTaskId","ruleVersion","policyVersion","validUntil"
			FROM asset_moderation_result WHERE "assetId"=a.id
			ORDER BY "verificationGeneration" DESC,"attemptNumber" DESC LIMIT 1
		) r ON true
		WHERE b."jobId"=${jobId} AND b.role='INPUT'
		ORDER BY b.position LIMIT 3`;
	if (
		rows.length !== assetIds.length ||
		rows[0]?.quotedSourceAssetId !== assetIds[0] ||
		rows[0]?.quotedReferenceAssetId !== (assetIds[1] ?? null) ||
		rows.some((row, i) => row.position !== i || row.id !== assetIds[i])
	)
		return null;
	return rows.map(
		({
			position,
			assetChecksum,
			now,
			review,
			quotedSourceAssetId: _source,
			quotedReferenceAssetId: _reference,
			...asset
		}) => {
			const moderationResults = review
				? [{ ...review, validUntil: review.validUntil ? new Date(review.validUntil) : null }]
				: [];
			return { position, assetChecksum, now, asset: { ...asset, moderationResults } };
		},
	);
}

/** Private evidence of the exact attempt/job tuples prepared by one transaction. */
export interface GenerationSubmissionPreparation {
	attemptId: string;
	attemptNumber: number;
	jobId: string;
	jobVersion: number;
	provider: string;
	providerModelId: string;
	requestFingerprint: string;
	submittedAt: string;
	attemptRowVersion: string;
	jobRowVersion: string;
}

/** The dispatch and input locks are held. Claim exactly the job tuple read under
 * those locks, prepare the attempt and assign a new workflow in one statement.
 * The separate transaction immediately before network I/O still checks both xmin values. */
export async function prepareGenerationSubmissionInTransaction(
	input: {
		job: DispatchJob;
		attemptId: string;
		attemptNumber: number;
		provider: string;
		providerModelId: string;
		requestSnapshot: Prisma.InputJsonValue;
		initialOwner?: ImagePhaseOwner;
		now: Date;
	},
	tx: SqlExecutor,
): Promise<GenerationSubmissionPreparation> {
	const { job, attemptId, attemptNumber, provider, providerModelId, initialOwner, now } = input;
	const request = input.requestSnapshot as {
		requestFingerprint?: unknown;
		submissionPhase?: unknown;
	};
	if (typeof request.requestFingerprint !== "string" || request.submissionPhase !== "pre_send")
		throw new Error("INVALID_GENERATION_SUBMISSION_PREPARATION");
	const [written] = await tx.$queryRaw<Array<{ attemptRowVersion: string; jobRowVersion: string }>>`
		WITH claimed AS (
			UPDATE generation_job j SET status='SUBMITTING',version=j.version+1,"updatedAt"=clock_timestamp()
			WHERE j.id=${job.id} AND j."executionEngine"='legacy' AND j.version=${job.version}
				AND j.status=${job.status}::"GenerationJobStatus" AND j.xmin::text=${job.rowVersion}
			RETURNING j.id,j.xmin::text AS "jobRowVersion"
		), prepared AS (
			INSERT INTO generation_attempt AS a (id,"jobId","attemptNumber",provider,"providerModelId",
				status,"uncertainSubmission","submittedAt","nextReconcileAt","requestSnapshot","updatedAt")
			SELECT ${attemptId},id,${attemptNumber},${provider},${providerModelId},
				'SUBMISSION_UNCERTAIN',true,${now},${new Date(now.getTime() + 30_000)},${JSON.stringify(input.requestSnapshot)}::jsonb,clock_timestamp()
			FROM claimed WHERE ${!job.existing} OR EXISTS (SELECT 1 FROM generation_attempt WHERE id=${attemptId})
			ON CONFLICT (id) DO UPDATE SET status=excluded.status,"uncertainSubmission"=true,
				"submittedAt"=excluded."submittedAt","nextReconcileAt"=excluded."nextReconcileAt",
				"requestSnapshot"=excluded."requestSnapshot","updatedAt"=excluded."updatedAt"
			WHERE ${Boolean(job.existing)} AND a."jobId"=excluded."jobId" AND a."attemptNumber"=excluded."attemptNumber"
				AND a.provider=excluded.provider AND a."providerModelId"=excluded."providerModelId"
				AND a.status='CREATED' AND NOT a."uncertainSubmission" AND a."providerTaskId" IS NULL
				AND a."submittedAt" IS NULL AND a."completedAt" IS NULL
			RETURNING id,xmin::text AS "attemptRowVersion"
		), assigned AS (
			INSERT INTO media_workflow_phase_owner ("phaseKey","phaseKind","subjectId",generation,"workflowId",epoch,
				"leasedUntil","createdAt","updatedAt")
			SELECT ${initialOwner?.phaseKey ?? null},'generation',id,0,${initialOwner?.workflowId ?? null},1,
				clock_timestamp()+${IMAGE_PHASE_OWNER_LEASE_MS}*interval '1 millisecond',clock_timestamp(),clock_timestamp()
			FROM prepared WHERE ${Boolean(initialOwner)} RETURNING "subjectId"
		)
		SELECT p."attemptRowVersion",j."jobRowVersion" FROM prepared p CROSS JOIN claimed j
		WHERE ${!initialOwner} OR EXISTS (SELECT 1 FROM assigned WHERE "subjectId"=p.id)`;
	if (!written || !/^\d+$/.test(written.attemptRowVersion) || !/^\d+$/.test(written.jobRowVersion))
		throw new Error("GENERATION_SUBMISSION_PREPARATION_CHANGED");
	return {
		attemptId,
		attemptNumber,
		jobId: job.id,
		jobVersion: job.version + 1,
		provider,
		providerModelId,
		requestFingerprint: request.requestFingerprint,
		submittedAt: now.toISOString(),
		...written,
	};
}

/** The new statement after the row lock must observe any owner takeover that waited on it. */
export async function isGenerationSubmissionPreparationCurrentInTransaction(
	prepared: GenerationSubmissionPreparation,
	phaseOwner: ImagePhaseOwner | undefined,
	tx: SqlExecutor,
	checkInputs?: () => Promise<boolean>,
): Promise<boolean> {
	await tx.$queryRaw`SELECT "id" FROM "generation_attempt" WHERE "id" = ${prepared.attemptId} FOR UPDATE`;
	// A pair may have expired while waiting on the attempt. Check it after
	// that wait but before the final live workflow ownership statement.
	if (checkInputs && !(await checkInputs())) return false;
	const [result] = await tx.$queryRaw<Array<{ canSend: boolean }>>`
		SELECT EXISTS (
		 SELECT 1 FROM "generation_attempt" attempt
		 JOIN "generation_job" job ON job."id" = attempt."jobId"
		 WHERE attempt."id" = ${prepared.attemptId} AND job."id" = ${prepared.jobId}
		  AND attempt.xmin::text = ${prepared.attemptRowVersion}
		  AND job.xmin::text = ${prepared.jobRowVersion}
		  AND job."executionEngine" = 'legacy' AND job."status" = 'SUBMITTING'
		  AND job."version" = ${prepared.jobVersion}
		  AND attempt."attemptNumber" = ${prepared.attemptNumber}
		  AND attempt."provider" = ${prepared.provider} AND attempt."providerModelId" = ${prepared.providerModelId}
		  AND attempt."status" = 'SUBMISSION_UNCERTAIN' AND attempt."uncertainSubmission" = true
		  AND attempt."submittedAt" = ${new Date(prepared.submittedAt)}
		  AND attempt."requestSnapshot"->>'requestFingerprint' = ${prepared.requestFingerprint}
		  AND attempt."requestSnapshot"->>'submissionPhase' = 'pre_send'
		  AND attempt."providerTaskId" IS NULL AND attempt."completedAt" IS NULL
		  AND attempt."reconcileLeaseToken" IS NULL AND attempt."reconcileLeasedUntil" IS NULL
		  AND (
		   (${Boolean(phaseOwner)}::boolean AND EXISTS (
		    SELECT 1 FROM "media_workflow_phase_owner" owner
		    WHERE owner."phaseKind" = 'generation' AND owner."subjectId" = attempt."id" AND owner."generation" = 0
		     AND owner."phaseKey" = ${phaseOwner?.phaseKey ?? null} AND owner."workflowId" = ${phaseOwner?.workflowId ?? null}
		     AND owner."epoch" = ${phaseOwner?.epoch ?? null} AND owner."leasedUntil" > clock_timestamp()
		   )) OR (${!phaseOwner}::boolean AND NOT EXISTS (
		    SELECT 1 FROM "media_workflow_phase_owner" owner
		    WHERE owner."phaseKind" = 'generation' AND owner."subjectId" = attempt."id" AND owner."generation" = 0
		     AND owner."leasedUntil" > clock_timestamp()
		   ))
		  )
		) AS "canSend"`;
	return result?.canSend === true;
}

type LockedAttempt = Pick<
	GenerationAttempt,
	| "id"
	| "jobId"
	| "provider"
	| "providerTaskId"
	| "providerModelId"
	| "submittedAt"
	| "status"
	| "providerCostMicros"
	| "responseSnapshot"
	| "errorSnapshot"
> & {
	productKey: string;
	jobStatus: GenerationJob["status"];
	fundingSource: GenerationJob["fundingSource"];
	phaseOwner: ImagePhaseOwner | null;
	callbackPending: boolean;
};

export async function lockGenerationSubmission(
	attemptId: string,
	providerTaskId: string | undefined,
	owner: ImagePhaseOwner | undefined,
	tx: SqlExecutor,
) {
	imagePhaseIdentity({ kind: "generation", attemptId });
	await tx.$queryRaw`SELECT "id" FROM "generation_attempt" WHERE "id" = ${attemptId} FOR UPDATE`;
	const state = await readLockedAttempt(attemptId, providerTaskId, owner, tx);
	if (!state) throw new Error("GENERATION_ATTEMPT_NOT_FOUND");
	if (
		providerTaskId &&
		state.attempt.providerTaskId &&
		providerTaskId !== state.attempt.providerTaskId
	)
		throw new Error("PROVIDER_SUBMISSION_TASK_MISMATCH");
	return state;
}

/** Called after lockGenerationSubmission and the evidence checks. Pending
 * acceptance and the job transition share one write. A synchronous result
 * still has to commit its transfer envelope in this same transaction. */
export async function recordAcceptedGeneration(
	input: {
		attemptId: string;
		jobId: string;
		providerTaskId: string;
		providerStatusUrl: string | null;
		providerResultUrl: string | null;
		submissionToken?: string;
		providerCostMicros?: bigint;
		submittedAt: Date;
		status: "SUCCEEDED" | "RUNNING" | "SUBMITTED";
		response: unknown;
		nextReconcileAt: Date | null;
	},
	tx: SqlExecutor,
): Promise<boolean> {
	const complete = input.status === "SUCCEEDED";
	const [record] = await tx.$queryRaw<Array<{ advanced: boolean }>>`
		WITH recorded AS (
			UPDATE generation_attempt a SET
				"providerTaskId"=${input.providerTaskId}, "providerStatusUrl"=${input.providerStatusUrl},
				"providerResultUrl"=${input.providerResultUrl}, "submittedAt"=${input.submittedAt},
				"submissionToken"=COALESCE(${input.submissionToken ?? null},a."submissionToken"),
				"providerCostMicros"=COALESCE(${input.providerCostMicros ?? null}::bigint,a."providerCostMicros"),
				status=${input.status}::"GenerationAttemptStatus", "uncertainSubmission"=false,
				"completedAt"=CASE WHEN ${complete} THEN ${input.submittedAt} ELSE a."completedAt" END,
				"responseSnapshot"=COALESCE(${JSON.stringify(input.response) ?? null}::jsonb,a."responseSnapshot"),
				"errorSnapshot"='{}'::jsonb,"nextReconcileAt"=${input.nextReconcileAt},"updatedAt"=clock_timestamp()
			FROM generation_job j WHERE j.id=a."jobId" AND j."executionEngine"='legacy'
				AND a.id=${input.attemptId} AND a."jobId"=${input.jobId}
				AND (a."providerTaskId" IS NULL OR a."providerTaskId"=${input.providerTaskId})
				AND a.status IN ('CREATED','SUBMISSION_UNCERTAIN')
			RETURNING a."jobId"
		), advanced AS (
			UPDATE generation_job j SET status='PROVIDER_PENDING',version=j.version+1,"updatedAt"=clock_timestamp()
			FROM recorded r WHERE NOT ${complete} AND j.id=r."jobId" AND j."executionEngine"='legacy'
				AND j.status='SUBMITTING' RETURNING j.id
		)
		SELECT EXISTS (SELECT FROM advanced) AS advanced FROM recorded`;
	if (!record) throw new Error("GENERATION_SUBMISSION_CHANGED");
	return record.advanced;
}

export async function lockGenerationReconciliation(
	lease: { attemptId: string; leaseToken: string; phaseOwner?: ImagePhaseOwner },
	tx: SnapshotReader,
) {
	const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
		SELECT "id" FROM "generation_attempt"
		WHERE "id"=${lease.attemptId} AND "reconcileLeaseToken"=${lease.leaseToken} FOR UPDATE`;
	if (!locked) return null;
	return readLockedAttempt(lease.attemptId, undefined, lease.phaseOwner, tx);
}

// A fresh statement after the row lock sees any callback, phase change or
// billing evidence committed while waiting. Only submission may bind a new task.
async function readLockedAttempt(
	attemptId: string,
	providerTaskId: string | undefined,
	owner: ImagePhaseOwner | undefined,
	tx: SnapshotReader,
) {
	const [attempt] = await tx.$queryRaw<LockedAttempt[]>`
		SELECT a.id,a."jobId",a.provider,a."providerTaskId",a.status,a."providerCostMicros",
			a."responseSnapshot",a."errorSnapshot",a."providerModelId",a."submittedAt",
			j."productKey",j.status AS "jobStatus",j."fundingSource",
			CASE WHEN o."phaseKey" IS NOT NULL THEN jsonb_build_object('phaseKey',o."phaseKey",'workflowId',o."workflowId",'epoch',o.epoch) END AS "phaseOwner",
			(a.provider='kie' AND EXISTS (
				SELECT 1 FROM provider_webhook_event n WHERE n.provider=${KIE_IMAGE_COMPLETION_NOTICE_PROVIDER}
					AND n."providerEventId"=${KIE_IMAGE_COMPLETION_NOTICE_PREFIX}||a.id||':'||COALESCE(${providerTaskId ?? null},a."providerTaskId")
					AND n.status='RECEIVED'
			)) AS "callbackPending"
		FROM "generation_attempt" a JOIN generation_job j ON j.id=a."jobId" AND j."executionEngine"='legacy'
		LEFT JOIN media_workflow_phase_owner o ON o."phaseKind"='generation' AND o."subjectId"=a.id
			AND o.generation=0 AND o."leasedUntil">clock_timestamp()
		WHERE a.id=${attemptId}`;
	if (!attempt) return null;
	const current = attempt.phaseOwner;
	const owns = owner ? current && sameImagePhaseOwner(owner, current) : !current;
	const lost = owns
		? undefined
		: { phaseOwnershipLost: true as const, ...(current ? { phaseOwner: current } : {}) };
	return { attempt, lost };
}
