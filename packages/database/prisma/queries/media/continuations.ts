import { Prisma as SQL } from "#prisma-runtime-client";

import { getSnapshotReader, type SnapshotReader } from "../../client";
import type { MediaAsset, Prisma } from "../../generated/client";
import { imagePhaseIdentity, type ImagePhaseOwner } from "./image-phase-ownership";
import type { MediaTransactionClient } from "./types";

type Client = MediaTransactionClient | Prisma.TransactionClient;
export interface GenerationContinuation {
	phaseOwner?: ImagePhaseOwner;
	eventIds: string[];
	pollAttemptId?: string;
	notBefore?: number;
}

export interface TerminalMediaVerificationObservation {
	assetId: string;
	kind: "INPUT" | "OUTPUT";
	generation: number;
	status: "READY" | "QUARANTINED" | "VERIFICATION_FAILED" | "DELETED";
	updatedAt: Date;
	deletedAt: Date | null;
	provider: string;
	ruleVersion: string;
	policyVersion: string;
}

type MediaVerificationObservationAsset = Pick<
	MediaAsset,
	| "id"
	| "kind"
	| "status"
	| "updatedAt"
	| "deletedAt"
	| "verificationEngine"
	| "verificationGeneration"
	| "verificationProvider"
	| "verificationRuleVersion"
	| "verificationPolicyVersion"
	| "verificationSubmissionUncertain"
	| "verificationLeaseToken"
	| "verificationLeasedUntil"
>;

export async function readVerificationObservation(assetId: string, client: SnapshotReader) {
	const [asset] = await getSnapshotReader(client).$queryRaw<MediaVerificationObservationAsset[]>`
		SELECT id, kind, status, "updatedAt", "deletedAt", "verificationEngine", "verificationGeneration",
			"verificationProvider", "verificationRuleVersion", "verificationPolicyVersion",
			"verificationSubmissionUncertain", "verificationLeaseToken", "verificationLeasedUntil"
		FROM media_asset WHERE id=${assetId}`;
	return asset ?? null;
}

export async function readGenerationEngine(
	identity: { jobId: string } | { attemptId: string },
	client: SnapshotReader,
) {
	const db = getSnapshotReader(client);
	const [job] =
		"jobId" in identity
			? await db.$queryRaw<Array<{ executionEngine: string }>>`
			SELECT "executionEngine" FROM generation_job WHERE id=${identity.jobId}`
			: await db.$queryRaw<Array<{ executionEngine: string }>>`
			SELECT j."executionEngine" FROM generation_attempt a JOIN generation_job j ON j.id=a."jobId"
			WHERE a.id=${identity.attemptId}`;
	return job?.executionEngine;
}

export async function readVerificationEngine(assetId: string, client: SnapshotReader) {
	const [asset] = await getSnapshotReader(client).$queryRaw<{ verificationEngine: string }[]>`
		SELECT "verificationEngine" FROM media_asset WHERE id=${assetId}`;
	return asset?.verificationEngine;
}

export async function readVerificationProgress(assetId: string, client: SnapshotReader) {
	const [asset] = await getSnapshotReader(client).$queryRaw<
		Array<
			Pick<
				MediaAsset,
				| "status"
				| "deletedAt"
				| "verificationNextAttemptAt"
				| "verificationLeasedUntil"
				| "verificationLastErrorCode"
				| "verificationProviderTaskId"
				| "verificationSubmissionUncertain"
			>
		>
	>`
		SELECT status,"deletedAt","verificationNextAttemptAt","verificationLeasedUntil","verificationLastErrorCode",
			"verificationProviderTaskId","verificationSubmissionUncertain"
		FROM media_asset WHERE id=${assetId} AND "verificationEngine"='legacy'`;
	return asset;
}

/** In-process DB admission data; never a field in the task payload or RPC schema. */
export interface MediaVerificationAdmission {
	asset: MediaVerificationObservationAsset | null;
}

/** A read-only terminal observation is not a receipt for a newly committed verdict. */
export async function readTerminalMediaVerificationObservation(
	input: { assetId: string; provider: string; ruleVersion: string; policyVersion: string },
	client: Client,
	admission?: MediaVerificationAdmission,
): Promise<TerminalMediaVerificationObservation | undefined> {
	const asset = admission
		? admission.asset
		: await readVerificationObservation(input.assetId, client);
	if (
		!asset ||
		asset.id !== input.assetId ||
		asset.verificationEngine !== "legacy" ||
		asset.verificationGeneration < 1 ||
		asset.verificationProvider !== input.provider ||
		asset.verificationRuleVersion !== input.ruleVersion ||
		asset.verificationPolicyVersion !== input.policyVersion ||
		asset.verificationSubmissionUncertain !== false ||
		asset.verificationLeaseToken !== null ||
		asset.verificationLeasedUntil !== null ||
		!["READY", "QUARANTINED", "VERIFICATION_FAILED", "DELETED"].includes(asset.status)
	)
		return undefined;
	return {
		assetId: asset.id,
		kind: asset.kind,
		generation: asset.verificationGeneration,
		status: asset.status as TerminalMediaVerificationObservation["status"],
		updatedAt: asset.updatedAt,
		deletedAt: asset.deletedAt,
		provider: input.provider,
		ruleVersion: input.ruleVersion,
		policyVersion: input.policyVersion,
	};
}

/** Revalidate the complete observed epoch and read its durable events in one SQL snapshot. */
export async function getObservedAssetGenerationContinuation(
	observed: TerminalMediaVerificationObservation,
	client: Client,
): Promise<GenerationContinuation | undefined> {
	return assetContinuation(observed.assetId, client, observed);
}

export async function getAssetGenerationContinuation(
	assetId: string,
	client: Client,
): Promise<GenerationContinuation> {
	return (await assetContinuation(assetId, client)) ?? { eventIds: [] };
}

// A committed review and an observed terminal receipt use the same bounded
// event keys. Observations additionally require an exact, still-terminal epoch.
async function assetContinuation(
	assetId: string,
	client: Client,
	observed?: TerminalMediaVerificationObservation,
) {
	const guard = observed
		? SQL.sql`AND "kind"::text = ${observed.kind}
				AND "verificationGeneration" = ${observed.generation}
				AND "verificationGeneration" >= 1
				AND "status"::text = ${observed.status}
				AND "status"::text IN ('READY', 'QUARANTINED', 'VERIFICATION_FAILED', 'DELETED')
				AND "updatedAt" = ${observed.updatedAt}
				AND "deletedAt" IS NOT DISTINCT FROM ${observed.deletedAt}
				AND "verificationProvider" = ${observed.provider}
				AND "verificationRuleVersion" = ${observed.ruleVersion}
				AND "verificationPolicyVersion" = ${observed.policyVersion}
				AND "verificationSubmissionUncertain" = false
				AND "verificationLeaseToken" IS NULL AND "verificationLeasedUntil" IS NULL`
		: SQL.empty;
	const [result] = await getSnapshotReader(client).$queryRaw<
		Array<{ matched: boolean; eventIds: string[] }>
	>`
		WITH observed AS (
			SELECT "id","kind","verificationGeneration",status FROM "media_asset"
			WHERE id=${assetId} AND "verificationEngine"='legacy' ${guard}
		), jobs AS (
			SELECT DISTINCT binding."jobId", observed.*, job.version=0 AND job.status='RESERVED' AS initial FROM "generation_job_asset" binding
			JOIN observed ON observed."id" = binding."assetId"
			JOIN generation_job job ON job.id=binding."jobId" AND job."executionEngine"='legacy'
		), keys AS (
			SELECT "jobId", "kind", unnest(CASE WHEN "kind" = 'INPUT' THEN ARRAY[
				CASE WHEN initial AND status='READY' THEN 'generation-dispatch:' || "jobId" || ':0' END,
				'generation-dispatch-after-verification:' || "jobId" || ':' || "id" || ':g' || "verificationGeneration",
				'generation-settle-after-input-verification:' || "jobId" || ':' || "id" || ':g' || "verificationGeneration"
			] ELSE ARRAY[
				'generation-finalize-after-output-verification:' || "jobId" || ':' || "id" || ':g' || "verificationGeneration",
				'generation-settle-after-output-verification:' || "jobId" || ':' || "id" || ':g' || "verificationGeneration",
				'generation-settle:' || "jobId"
			] END) AS "dedupeKey" FROM jobs
		), pending AS (
			SELECT event."id", event."availableAt" FROM keys
			JOIN "outbox_event" event ON event."dedupeKey" = keys."dedupeKey"
				AND event."aggregateId" = keys."jobId"
			WHERE event."status" IN ('PENDING', 'LEASED')
				AND event."aggregateType" = 'GENERATION_JOB'
				AND ((keys."kind" = 'INPUT' AND event."eventType" IN ('GENERATION_DISPATCH', 'GENERATION_SETTLE'))
					OR (keys."kind" = 'OUTPUT' AND event."eventType" IN ('GENERATION_FINALIZE_RETRY', 'GENERATION_SETTLE')))
			ORDER BY event."availableAt", event."id" LIMIT 100
		)
		SELECT EXISTS (SELECT 1 FROM observed) AS matched,
			ARRAY(SELECT "id" FROM pending ORDER BY "availableAt", "id") AS "eventIds"
	`;
	return result?.matched ? { eventIds: result.eventIds } : undefined;
}

/** Only for a scoped, not-yet-dispatched image job. An input under review
 * blocks dispatch even if it has no pending event or another worker owns it. */
export function initialGenerationEventIdsSql(jobId: Prisma.Sql) {
	return SQL.sql`ARRAY(
		WITH waiting AS (
			SELECT DISTINCT binding."assetId" AS id FROM generation_job_asset binding
			JOIN media_asset asset ON asset.id=binding."assetId"
			WHERE binding."jobId"=${jobId} AND binding.role='INPUT'
				AND asset.status='VERIFYING' AND asset."deletedAt" IS NULL
		), targets AS (
			SELECT 'MEDIA_ASSET' AS kind,id FROM waiting
			UNION ALL SELECT 'GENERATION_JOB',${jobId} WHERE NOT EXISTS(SELECT FROM waiting)
		)
		SELECT event.id FROM targets JOIN outbox_event event
			ON event."aggregateType"=targets.kind AND event."aggregateId"=targets.id
		WHERE (event.status='PENDING' OR (event.status='LEASED' AND event."leasedUntil" <= statement_timestamp())) AND
			((targets.kind='MEDIA_ASSET' AND event."eventType" = 'MEDIA_ASSET_VERIFY')
			OR (targets.kind='GENERATION_JOB' AND event."eventType" = 'GENERATION_DISPATCH'))
		ORDER BY event."availableAt",event.id LIMIT 100
	)`;
}

export async function getInitialGenerationEventIds(
	jobId: string,
	client: SnapshotReader,
): Promise<string[]> {
	const [row] = await getSnapshotReader(client).$queryRaw<Array<{ ids: string[] }>>`
		SELECT ${initialGenerationEventIdsSql(SQL.sql`job.id`)} AS ids FROM generation_job job
		WHERE job.id=${jobId} AND job."executionEngine"='legacy' AND job.status IN ('RESERVED','DISPATCH_QUEUED')`;
	return row?.ids ?? [];
}

// One attempt can wake its own finalizer and the job's single settlement.
// For active polling the CASE in getSubmittedGenerationContinuation skips both.
const attemptEvents = SQL.sql`ARRAY(
	SELECT event.id FROM outbox_event event WHERE event."aggregateType"='GENERATION_JOB'
		AND event."aggregateId"=a."jobId" AND event.status IN ('PENDING','LEASED')
		AND event."dedupeKey" IN ('generation-finalize:'||a."jobId"||':'||a.id,'generation-settle:'||a."jobId")
	ORDER BY event."availableAt",event.id LIMIT 100
)`;

export function getAttemptGenerationContinuation(attemptId: string, client: SnapshotReader) {
	return attemptContinuation(SQL.sql`a.id=${attemptId}`, client);
}
export function getProviderEventContinuation(eventId: string, client: Client) {
	return attemptContinuation(
		SQL.sql`(a.provider,a."providerTaskId")=(
		SELECT provider,"providerTaskId" FROM provider_webhook_event WHERE id=${eventId} AND "providerTaskId"<>''
	)`,
		client,
	);
}
async function attemptContinuation(
	condition: Prisma.Sql,
	client: SnapshotReader,
): Promise<GenerationContinuation> {
	const [row] = await getSnapshotReader(client).$queryRaw<Array<{ eventIds: string[] }>>`
		SELECT ${attemptEvents} AS "eventIds" FROM generation_attempt a
		JOIN generation_job j ON j.id=a."jobId" AND j."executionEngine"='legacy'
		WHERE ${condition}`;
	return row ?? { eventIds: [] };
}

export async function getSubmittedGenerationContinuation(
	jobId: string,
	client: SnapshotReader,
): Promise<GenerationContinuation> {
	const [row] = await getSnapshotReader(client).$queryRaw<
		Array<{ id: string; poll: boolean; owner: ImagePhaseOwner | null; eventIds: string[] }>
	>`
		WITH latest AS (
			SELECT a.id,a."jobId",CASE WHEN j.status IN ('RESERVED','DISPATCH_QUEUED') THEN j.version END AS "dispatchVersion",
			(a."providerTaskId"<>'' AND a.status IN ('SUBMITTED','RUNNING','SUBMISSION_UNCERTAIN')
				AND j.status IN ('SUBMITTING','PROVIDER_PENDING','PROVIDER_RUNNING')) IS TRUE AS poll
			FROM generation_attempt a JOIN generation_job j ON j.id=a."jobId"
			WHERE j.id=${jobId} AND j."executionEngine"='legacy'
			ORDER BY a."attemptNumber" DESC LIMIT 1
		)
		SELECT a.id,a.poll,
			CASE WHEN a.poll THEN (SELECT jsonb_build_object('phaseKey',"phaseKey",'workflowId',"workflowId",'epoch',epoch)
				FROM media_workflow_phase_owner WHERE "phaseKind"='generation' AND "subjectId"=a.id
				AND generation=0 AND "leasedUntil">clock_timestamp()) END AS owner,
			CASE WHEN a.poll THEN ARRAY[]::text[] ELSE ${attemptEvents} || ARRAY(
				SELECT id FROM outbox_event WHERE "aggregateType"='GENERATION_JOB' AND "aggregateId"=a."jobId"
					AND "eventType"='GENERATION_DISPATCH' AND status IN ('PENDING','LEASED')
				AND payload->'version'=to_jsonb(a."dispatchVersion")
				ORDER BY "availableAt",id LIMIT 100
			) END AS "eventIds" FROM latest a`;
	if (!row?.poll) return { eventIds: row?.eventIds ?? [] };
	imagePhaseIdentity({ kind: "generation", attemptId: row.id });
	return { eventIds: [], pollAttemptId: row.id, ...(row.owner ? { phaseOwner: row.owner } : {}) };
}

/** Only the exact version and retry deadline committed by this job may be
 * resumed. Two matching candidates are ambiguous and stay with recovery. */
export async function getFinalizationContinuation(
	jobId: string,
	client: Client,
	options: {
		recoverRetry?: boolean;
		excludeEventId?: string;
		attemptId?: string;
		reviewEventIds?: string[];
	} = {},
): Promise<GenerationContinuation> {
	const original = options.attemptId
		? SQL.sql`COALESCE((SELECT ${attemptEvents} FROM generation_attempt a
		WHERE a.id=${options.attemptId} AND a."jobId"=j.id),ARRAY[]::text[]) ||`
		: SQL.empty;
	const reviews = options.reviewEventIds?.length
		? SQL.sql`ARRAY(
			SELECT e.id FROM outbox_event e JOIN generation_job_asset b ON b."jobId"=j.id AND b.role='OUTPUT' AND b."assetId"=e."aggregateId"
			WHERE e.id IN (${SQL.join(options.reviewEventIds)}) AND e."aggregateType"='MEDIA_ASSET'
				AND e."eventType"='MEDIA_ASSET_VERIFY' AND e.status IN ('PENDING','LEASED')
			ORDER BY e."availableAt",e.id
		) ||`
		: SQL.empty;
	const retry = options.recoverRetry
		? SQL.sql`LEFT JOIN LATERAL(
		SELECT min(id) AS id FROM (
			SELECT e.id FROM outbox_event e WHERE e."aggregateType"='GENERATION_JOB' AND e."aggregateId"=j.id
				AND j.status='FINALIZING' AND j."finalizationStage"<>'' AND e."availableAt"=j."nextFinalizeAt"
				AND e."eventType"='GENERATION_FINALIZE_RETRY' AND e.status IN ('PENDING','LEASED')
				AND e.payload->'version'=to_jsonb(j.version) AND e.id IS DISTINCT FROM ${options.excludeEventId ?? null}
				AND CASE
					WHEN j."finalizationErrorCode" IN ('OUTPUT_TRANSFER_IN_PROGRESS','OUTPUT_TRANSFER_FENCE_LOST')
						THEN starts_with(e."dedupeKey",'generation-finalize-transfer-wait:'||j.id||':')
					WHEN j."finalizationErrorCode"='STORAGE_TRANSFER_EXHAUSTED'
						THEN starts_with(e."dedupeKey",'generation-finalize-after-transfer-exhaustion:'||j.id||':')
					ELSE e."dedupeKey"='generation-finalize-retry:'||j.id||':'||lower(j."finalizationStage")||':'||j."finalizationRetryCount"
				END LIMIT 2
		) candidates HAVING count(*)=1
	) retry ON true`
		: SQL.empty;
	const [row] = await getSnapshotReader(client).$queryRaw<
		Array<{ eventIds: string[]; retryId?: string | null; nextFinalizeAt: Date | null }>
	>`
		SELECT j."nextFinalizeAt",${options.recoverRetry ? SQL.sql`retry.id AS "retryId",` : SQL.empty}
			${original} ${reviews} ARRAY(
				SELECT id FROM outbox_event WHERE "aggregateType"='GENERATION_JOB' AND "aggregateId"=j.id
					AND "eventType"='GENERATION_SETTLE' AND status IN ('PENDING','LEASED')
				ORDER BY "availableAt",id LIMIT 100
			) AS "eventIds"
		FROM generation_job j ${retry} WHERE j.id=${jobId} AND j."executionEngine"='legacy'`;
	if (!row) return { eventIds: [] };
	const eventIds = options.attemptId ? [...new Set(row.eventIds)] : row.eventIds;
	if (!row.retryId || !row.nextFinalizeAt) return { eventIds };
	return { eventIds: [...eventIds, row.retryId], notBefore: row.nextFinalizeAt.getTime() };
}
