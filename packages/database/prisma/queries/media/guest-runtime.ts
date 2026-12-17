import { GUEST_TRIAL_PRODUCT_KEYS } from "@repo/config/guest-trial";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader } from "../../client";
import { guestTrialUsedSql, guestEntitlementSubjects } from "./guest-entitlement";
import { disabledCatalogKeysSql } from "./model-switches";
import { ACTIVE_GENERATION_JOB_STATUSES } from "./state-machine";

export const GUEST_RUNTIME_CONFIG_KEY = "media.guestGeneration.enabled";

export interface GuestRuntimeConfigOverride {
	enabled: true;
	version: number;
	createdAt: Date;
	abuseHmacKeyVersion: string | null;
	abuseHmacKeyIdentity: string | null;
	abuseHmacInitialActivation?: boolean;
}

export async function resolveGuestRuntimeConfigOverride(
	client: SnapshotReader,
): Promise<GuestRuntimeConfigOverride | null> {
	return (await readGuestRuntimeSwitches(client, [])).override;
}

/** One current, owner-bound check of an existing handoff. Do not issue or consume it here. */
export async function hasActiveGuestLinkIntent(
	input: {
		tokenHash: string;
		anonymousOwnerId: string;
		promotionPeriod: string;
		sourceSessionHash: string;
	},
	reader: SnapshotReader,
) {
	const [row] = await reader.$queryRaw<Array<{ allowed: boolean }>>`
 SELECT EXISTS(
 SELECT 1 FROM guest_link_intent
 WHERE "tokenHash"=${input.tokenHash} AND "anonymousOwnerId"=${input.anonymousOwnerId}
 AND "promotionPeriod"=${input.promotionPeriod} AND "sourceSessionHash"=${input.sourceSessionHash}
 AND state='LINKING' AND "expiresAt">greatest(${new Date()},clock_timestamp())
 ) AS allowed`;
	return row?.allowed === true;
}

export type GuestRuntimeLookup =
	| { browserSubjectHash: string; ownerId?: string }
	| GuestUploadProbe;

interface GuestUploadProbe {
	sessionId: string;
	probeBrowserSubjectHash?: string;
	assetId: string;
	completionTokenHash: string;
	sha256: string;
	capabilityVersion: string;
	bytes: bigint;
	mimeType: string;
	now: Date;
}

export interface GuestUploadMatch {
	sessionId: string;
	assetId: string;
	ownerId: string;
	objectKey: string;
	stagingObjectKey: string;
	originHash: string;
	expiresAt: Date;
	status: "FINALIZING" | "PENDING" | "COMPLETED";
	matches: boolean;
	active: boolean;
}

// Only upload requests need this join. An empty session is a first attempt,
// while any conflicting receipt must stay distinguishable from a missing one.
function uploadMatch(input: GuestUploadProbe) {
	return Prisma.sql`LEFT JOIN (
		SELECT s.id AS "sessionId",s."assetId",a."ownerId",a."objectKey",s."stagingObjectKey",
			s."expiresAt",s.status,s."guestOriginHash" AS "originHash",
			(s.status='FINALIZING' AND s."finalizationLeaseExpiresAt" > clock_timestamp()) AS active,
			(s."assetId"=${input.assetId} AND s."tokenHash"=${input.completionTokenHash}
				AND s."guestExpectedSha256"=${input.sha256}
				AND s."guestCapabilityVersion"=${input.capabilityVersion} AND s."guestCompletionConsumedAt" IS NULL
				AND s."multipartUploadId" IS NULL AND s."promotionMultipartUploadId" IS NULL
				AND s."expectedBytes"=${input.bytes} AND a."byteSize"=s."expectedBytes"
				AND a."mimeType"=${input.mimeType} AND a."verificationEngine"='legacy'
				AND a."retentionClass"='GUEST_TRIAL' AND a.kind='INPUT' AND a."ownerType"='USER'
				AND a."deletedAt" IS NULL AND a."deleteAfter" > clock_timestamp()
				AND s."stagingObjectKey" IS NOT NULL AND s."expiresAt" > greatest(${input.now},clock_timestamp())
				AND s.status IN ('PENDING','FINALIZING','COMPLETED')) AS matches
		FROM media_upload_session s JOIN media_asset a ON a.id=s."assetId"
		WHERE s.id=${input.sessionId}
	) upload ON TRUE`;
}

export interface GuestPolicyRow {
	value: Prisma.JsonValue;
	version: number | null;
	createdAt: Date | null;
	initial: boolean | null;
	disabledKeys: string[];
}

export function guestPolicyQuery(catalogKeys: readonly string[]) {
	return Prisma.sql`
		SELECT guest.value, guest.version, guest."createdAt",
			guest.version = (SELECT version FROM runtime_config_override
				WHERE "configKey"=${GUEST_RUNTIME_CONFIG_KEY} ORDER BY version LIMIT 1) AS initial,
			${disabledCatalogKeysSql(catalogKeys)} AS "disabledKeys"
		FROM (VALUES (1)) anchor(n)
		LEFT JOIN (
			SELECT value, version, "createdAt" FROM runtime_config_override
			WHERE "configKey"=${GUEST_RUNTIME_CONFIG_KEY} AND active AND "revertedAt" IS NULL
			ORDER BY version DESC LIMIT 1
		) guest ON TRUE`;
}

export function guestOverride({
	value,
	version,
	createdAt,
	initial,
}: Omit<GuestPolicyRow, "disabledKeys">) {
	let override: GuestRuntimeConfigOverride | null = null;
	const metadata = guestRuntimeConfigAbuseMetadata(value);
	if (version !== null && createdAt && (value === true || metadata)) {
		override = {
			enabled: true,
			version,
			createdAt,
			abuseHmacKeyVersion: metadata?.abuseHmacKeyVersion ?? null,
			abuseHmacKeyIdentity: metadata?.abuseHmacKeyIdentity ?? null,
			// Reverted versions count too. A copied marker can never re-enable first activation.
			...(metadata?.abuseHmacInitialActivation
				? { abuseHmacInitialActivation: initial === true }
				: {}),
		};
	}
	return override;
}

type TrialAllowance = {
	trialUsed: boolean;
	uploadWindows?: { unit: "minute" | "hour"; used: number; until: number }[] | null;
};

/** Read the guest boundary and model kill switches in the same fresh snapshot. */
export async function readGuestRuntimeSwitches(
	client: SnapshotReader,
	catalogKeys: readonly string[],
	lookup?: GuestRuntimeLookup,
) {
	const upload = lookup && "sessionId" in lookup ? lookup : undefined;
	const trial = lookup && "browserSubjectHash" in lookup ? lookup : undefined;
	const used = trial?.ownerId
		? guestTrialUsedSql({ ownerId: trial.ownerId, browserSubjectHash: trial.browserSubjectHash })
		: trial
			? Prisma.sql`EXISTS(SELECT 1 FROM "guest_trial_entitlement" WHERE "subjectKey"=${`browser:${trial.browserSubjectHash}`})`
			: null;
	// A used trial goes straight to sign-in. Only a new trial needs the two
	// indexed window reads. These never reserve a slot or limit an upload replay.
	const availability = used
		? Prisma.sql`, CASE WHEN ${used} THEN '{"trialUsed":true}'::json
		ELSE json_build_object('trialUsed', false, 'uploadWindows', (
			SELECT json_agg(json_build_object('unit', unit, 'used', "requestCount",
				'until', extract(epoch FROM "windowEnd") * 1000))
			FROM (VALUES ('minute'),('hour')) AS windows(unit)
			JOIN guest_abuse_bucket ON scope = 'guest-upload:global:' || unit
				AND "subjectHash" = 'global' AND "windowStart" = date_trunc(unit, statement_timestamp(), 'UTC')
		)) END AS allowance`
		: Prisma.empty;
	// Only an interrupted transfer can ask whether the file should be sent again.
	// A missing session can still have an expired, browser-bound admission receipt.
	const expiredSlot = upload?.probeBrowserSubjectHash
		? Prisma.sql`, CASE WHEN upload."sessionId" IS NULL THEN EXISTS (
			SELECT FROM guest_abuse_bucket
			WHERE scope=${`guest-upload-active:${upload.probeBrowserSubjectHash}`}
				AND "subjectHash"=${upload.sessionId} AND "windowStart"=to_timestamp(0)
				AND "windowEnd"<=statement_timestamp()
		) ELSE false END AS "expiredSlot"`
		: Prisma.empty;
	const [row] = await client.$queryRaw<
		Array<GuestPolicyRow & { allowance?: TrialAllowance; expiredSlot?: boolean } & GuestUploadMatch>
	>(Prisma.sql`
		SELECT policy.*
			${upload ? Prisma.sql`, upload.*` : Prisma.empty}
			${expiredSlot}
			${availability}
		FROM (${guestPolicyQuery(catalogKeys)}) policy
		${upload ? uploadMatch(upload) : Prisma.empty}`);
	if (!row) throw new Error("GUEST_RUNTIME_UNAVAILABLE");
	const {
		value,
		version,
		createdAt,
		initial,
		disabledKeys,
		allowance,
		expiredSlot: expired,
		...replay
	} = row;
	return {
		override: guestOverride({ value, version, createdAt, initial }),
		disabledKeys,
		...allowance,
		...(expired ? { expiredSlot: true } : {}),
		...(replay.sessionId ? { replay } : {}),
	};
}

export function isGuestRuntimeConfigEnabledValue(value: Prisma.JsonValue): boolean {
	return value === true || guestRuntimeConfigAbuseMetadata(value) !== null;
}

function guestRuntimeConfigAbuseMetadata(value: Prisma.JsonValue): {
	abuseHmacKeyVersion: string;
	abuseHmacKeyIdentity: string;
	abuseHmacInitialActivation: boolean;
} | null {
	if (!value || Array.isArray(value) || typeof value !== "object") return null;
	const candidate = value as Prisma.JsonObject;
	return candidate.enabled === true &&
		typeof candidate.abuseHmacKeyVersion === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(candidate.abuseHmacKeyVersion) &&
		typeof candidate.abuseHmacKeyIdentity === "string" &&
		/^[a-f0-9]{64}$/.test(candidate.abuseHmacKeyIdentity)
		? {
				abuseHmacKeyVersion: candidate.abuseHmacKeyVersion,
				abuseHmacKeyIdentity: candidate.abuseHmacKeyIdentity,
				abuseHmacInitialActivation: candidate.abuseHmacInitialActivation === true,
			}
		: null;
}

export interface GuestUploadReviewBinding {
	sessionId: string;
	assetId: string;
	ownerId: string;
	completionTokenHash: string;
	capabilityVersion: string;
	originHash: string;
	expectedSha256: string;
}

/** A hint only. A draft still requires the current policy and locked approval. */
export async function readGuestUploadReview(
	input: GuestUploadReviewBinding & { now?: Date },
	client: SnapshotReader,
	catalogKeys: readonly string[],
) {
	// PostgreSQL skips the policy subquery altogether for a still-pending check.
	// A decision and its current switches otherwise share one transaction snapshot.
	const [row] = await client.$queryRaw<
		Array<
			GuestPolicyRow & {
				state: "VERIFYING" | "DECIDED" | "BLOCKED" | "CONSUMED";
				retryAfterMs: number;
			}
		>
	>`
		SELECT review.*, policy.* FROM (
		SELECT CASE WHEN s."guestCompletionConsumedAt" IS NOT NULL THEN 'CONSUMED'
			WHEN a.status = 'VERIFYING' THEN 'VERIFYING'
			WHEN a.status IN ('QUARANTINED', 'VERIFICATION_FAILED') THEN 'BLOCKED'
			ELSE 'DECIDED' END AS state,
			-- A completion read can race the initial verdict or a callback wake.
			-- The short window expires before another read can use the same signal.
			CASE WHEN a."verificationNextAttemptAt" > statement_timestamp() THEN
				least(1000, greatest(500, ceil(extract(epoch FROM
					(a."verificationNextAttemptAt" - statement_timestamp())) * 1000)))::integer
			WHEN greatest(a."verificationCallbackReceivedAt",
				CASE WHEN a."verificationProviderTaskId" IS NULL THEN s."completedAt" END)
				BETWEEN statement_timestamp() - interval '150 milliseconds' AND statement_timestamp()
				THEN 150
			ELSE 500 END AS "retryAfterMs"
		FROM media_upload_session s JOIN media_asset a ON a.id = s."assetId"
		WHERE s.id = ${input.sessionId} AND a.id = ${input.assetId}
			AND ((a."ownerId"=${input.ownerId} AND s."tokenHash"=${input.completionTokenHash})
				OR s."guestCompletionConsumedAt" IS NOT NULL)
			AND s."guestCapabilityVersion" = ${input.capabilityVersion}
			AND s."guestOriginHash" = ${input.originHash} AND s."guestExpectedSha256" = ${input.expectedSha256}
			AND s.status = 'COMPLETED' AND s."expiresAt" > greatest(${input.now ?? new Date()},clock_timestamp())
			AND a."retentionClass" = 'GUEST_TRIAL' AND a."ownerType" = 'USER' AND a.kind = 'INPUT'
			AND a."deletedAt" IS NULL AND (a."deleteAfter" IS NULL OR a."deleteAfter" > clock_timestamp())
		) review
		LEFT JOIN LATERAL (
			${guestPolicyQuery(catalogKeys)}
			LIMIT CASE WHEN review.state='VERIFYING' THEN 0 ELSE 1 END
		) policy ON true`;
	if (!row) throw new Error("GUEST_UPLOAD_UNAVAILABLE");
	if (row.state === "VERIFYING")
		return { state: row.state, retryAfterMs: row.retryAfterMs } as const;
	return {
		state: row.state,
		switches: { override: guestOverride(row), disabledKeys: row.disabledKeys },
	} as const;
}

export type GuestEligibilitySnapshot = {
	trialUsed: boolean;
	linkInProgress: boolean;
	activeJobId: string | null;
	trialJobId: string | null;
	draft: {
		sourceAssetId: string;
		productKey: string;
		prompt: unknown;
		skuKey: unknown;
		aspectRatio: unknown;
		background: unknown;
	} | null;
};

/** Lifetime usage spans campaigns. Only the current owner can recover a job or draft. */
export async function getGuestEligibilitySnapshot(
	input: {
		ownerId: string;
		browserSubjectHash?: string;
		promotionPeriod: string;
		now: Date;
		catalogKeys: readonly string[];
	},
	client: SnapshotReader,
) {
	const [row] = await client.$queryRaw<Array<GuestEligibilitySnapshot & GuestPolicyRow>>`
		SELECT policy.*, (trial."id" IS NOT NULL OR EXISTS (
			SELECT 1 FROM "guest_trial_entitlement" WHERE "subjectKey"=ANY(${guestEntitlementSubjects(input)}::text[])
		)) AS "trialUsed",
		EXISTS (SELECT 1 FROM "guest_link_intent" WHERE "anonymousOwnerId"=u."id"
			AND "promotionPeriod"=scope.period) AS "linkInProgress",
		(SELECT "id" FROM "generation_job" WHERE "ownerType"='USER' AND "ownerId"=u."id"
			AND "serviceClass"='GUEST_SLOW' AND "status"=ANY(${ACTIVE_GENERATION_JOB_STATUSES}::"GenerationJobStatus"[])
			ORDER BY "createdAt" DESC, "id" DESC LIMIT 1) AS "activeJobId",
		recoverable."id" AS "trialJobId",
		CASE WHEN policy.value='true'::jsonb OR policy.value->'enabled'='true'::jsonb THEN
		(SELECT jsonb_build_object('sourceAssetId', b."sourceAssetId", 'productKey', d."productKey",
			'prompt', d."inputSnapshot"->'prompt', 'skuKey', d."inputSnapshot"->'skuKey',
			'aspectRatio', d."inputSnapshot"->'aspectRatio', 'background', d."inputSnapshot"->'background')
			FROM "guest_session_bootstrap" b
			JOIN "generation_draft" d ON d."id"=b."claimedDraftId" AND d."assetId"=b."sourceAssetId"
			JOIN "media_asset" a ON a."id"=b."sourceAssetId" AND a."ownerType"='USER' AND a."ownerId"=u."id"
			WHERE b."ownerId"=u."id" AND b."promotionPeriod"=scope.period
				AND b."completedAt" IS NOT NULL AND b."expiresAt">scope.now
				AND NOT EXISTS (SELECT 1 FROM "guest_media_trial" used WHERE used."sourceBootstrapId"=b."id")
				AND d."ownerType"='USER' AND d."ownerId"=u."id" AND d."submittedByUserId"=u."id"
				AND d."status"='SUBMITTED' AND d."expiresAt">scope.now
				AND d."productKey"=ANY(${GUEST_TRIAL_PRODUCT_KEYS}::text[]) AND d."inputSnapshot"->>'kind'='image-to-image'
				AND d."inputSnapshot"->'background' IS DISTINCT FROM 'null'::jsonb
				AND a."kind"='INPUT' AND a."retentionClass"='GUEST_TRIAL' AND a."deletedAt" IS NULL
				AND a."status"='READY' AND a."deleteAfter">scope.now
			ORDER BY b."createdAt" DESC, b."id" DESC LIMIT 1) END AS draft
		FROM "user" u
		CROSS JOIN (${guestPolicyQuery(input.catalogKeys)}) policy
		CROSS JOIN (SELECT ${input.promotionPeriod}::text AS period,
			GREATEST(clock_timestamp(), ${input.now}::timestamptz) AS now) scope
		LEFT JOIN LATERAL (
			SELECT t."id", t."promotionPeriod", COALESCE(t."currentJobId",t."consumedJobId") AS "jobId"
			FROM "guest_media_trial" t WHERE t."ownerId"=u."id"
			ORDER BY (t."promotionPeriod"=scope.period) DESC, t."createdAt" DESC, t."id" DESC LIMIT 1
		) trial ON TRUE
		LEFT JOIN "generation_job" recoverable ON trial."promotionPeriod"=scope.period
			AND recoverable."id"=trial."jobId" AND recoverable."guestTrialId"=trial."id"
			AND recoverable."ownerType"='USER' AND recoverable."ownerId"=u."id" AND recoverable."serviceClass"='GUEST_SLOW'
		WHERE u."id"=${input.ownerId} AND u."isAnonymous"`;
	if (!row) return null;
	const { value, version, createdAt, initial, disabledKeys, ...snapshot } = row;
	return {
		...snapshot,
		switches: { override: guestOverride({ value, version, createdAt, initial }), disabledKeys },
	};
}
