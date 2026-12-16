import { createHash } from "node:crypto";

import { Prisma as SQL } from "#prisma-runtime-client";

import type { SqlExecutor, SnapshotReader } from "../../client";
import type { Prisma, GenerationQuote, GenerationJob } from "../../generated/client";
import { recentImagePromptRejectionSql } from "./blocked-prompt";
import { initialGenerationEventIdsSql } from "./continuations";
import { generationDisabledSql } from "./generation-preflight";
import { recordNewQuoteTextModerationOutcome } from "./moderation-operations";
import {
	mediaRateLimitSql,
	imageSubmissionClaimSql,
	releaseImageSubmissionSql,
} from "./rate-limit";
import type { MediaDatabaseClient, MediaTransactionClient } from "./types";
import {
	getMediaDatabaseClient,
	runMediaMutation,
	type MediaMutation,
	type CreateGenerationQuoteInput,
	type CreateModeratedGenerationQuoteInput,
} from "./types";
export type { CreateGenerationQuoteInput, CreateModeratedGenerationQuoteInput } from "./types";

export async function createGenerationQuote(
	input: CreateGenerationQuoteInput,
	client?: MediaDatabaseClient,
) {
	if (input.ownerType !== "USER") {
		throw new Error("First-release writes support USER owners only");
	}
	if (input.credits <= 0n || input.expiresAt <= new Date()) {
		throw new Error("Quote credits and expiry must be valid");
	}
	return getMediaDatabaseClient(client).generationQuote.create({
		data: {
			...input,
			costMicros: input.costMicros ?? 0n,
			pricingSnapshot: input.pricingSnapshot ?? {},
		},
	});
}

export async function createModeratedGenerationQuoteTransaction(
	input: CreateModeratedGenerationQuoteInput,
	client: MediaTransactionClient,
) {
	return runMediaMutation(client, (tx) => createModeratedGenerationQuote(input, tx), "default");
}

export async function createModeratedGenerationQuote(
	input: CreateModeratedGenerationQuoteInput,
	client: MediaMutation,
) {
	// Preparation and retry need a receipt only. The admission transaction
	// independently verifies the persisted input, price and moderation.
	const [quote] = await client.$queryRaw<
		Pick<GenerationQuote, "id" | "expiresAt" | "inputFingerprint">[]
	>`
		WITH ${moderatedGenerationQuoteSql(input)}
		SELECT id, "expiresAt", "inputFingerprint" FROM reviewed_quote`;
	if (!quote) throw new Error("TEXT_MODERATION_EVIDENCE_INVALID");
	await recordNewQuoteTextModerationOutcome(
		{ quoteId: quote.id, moderation: input.moderation },
		client,
	);
	return quote;
}

/** Insert the immutable quote and audit. The owning transaction must also record its outcome. */
export async function createModeratedGenerationQuoteRecord(
	input: CreateModeratedGenerationQuoteInput,
	client: SqlExecutor,
) {
	const [quote] = await client.$queryRaw<GenerationQuote[]>`
		WITH ${moderatedGenerationQuoteSql(input)} SELECT * FROM reviewed_quote`;
	if (!quote) throw new Error("TEXT_MODERATION_EVIDENCE_INVALID");
	return quote;
}

/** Reuse the inserted snapshot directly in the guest job write. The caller must
 * record the moderation service outcome in the same transaction. */
export function moderatedGenerationQuoteSql(input: CreateModeratedGenerationQuoteInput) {
	validateModeratedGenerationQuote(input);
	const { decision, provider, ruleVersion, reasonCode, inputFingerprint, evidence } =
		input.moderation;
	// Derive the audit target and author from the inserted row. No draft text or
	// model payload is copied to the audit log. A failed audit rolls both back.
	return SQL.sql`approved AS (
			INSERT INTO generation_quote (id,"ownerType","ownerId","submittedByUserId","productKey",
				"catalogVersion","pricingVersion",credits,"costMicros","inputSnapshot","pricingSnapshot",
				"expiresAt","moderationDecision","moderationProvider","moderationRuleVersion",
				"moderationReasonCode","inputFingerprint")
			VALUES (${input.quoteId ?? crypto.randomUUID()},'USER',${input.ownerId},${input.submittedByUserId},
				${input.productKey},${input.catalogVersion},${input.pricingVersion},${input.credits},
				${input.costMicros ?? 0n},${JSON.stringify(input.inputSnapshot)}::jsonb,
				${JSON.stringify(input.pricingSnapshot ?? {})}::jsonb,${input.expiresAt},
				${decision},${provider},${ruleVersion},${reasonCode},${inputFingerprint})
			RETURNING *
		), audit AS (
			INSERT INTO audit_log (id,"actorUserId",action,"targetType","targetId","after",metadata)
			SELECT gen_random_uuid()::text,"submittedByUserId",'MEDIA_TEXT_MODERATION_ALLOWED',
				'GENERATION_QUOTE',id,${JSON.stringify({ decision, provider, ruleVersion, reasonCode, inputFingerprint, evidence })}::jsonb,
				'{}'::jsonb FROM approved
			RETURNING "targetId"
		), reviewed_quote AS (
			SELECT approved.* FROM approved JOIN audit ON audit."targetId"=approved.id
		)`;
}

function validateModeratedGenerationQuote(input: CreateModeratedGenerationQuoteInput): void {
	if (input.ownerType !== "USER") throw new Error("First-release writes support USER owners only");
	if (input.moderation.decision !== "ALLOW") {
		throw new Error(`TEXT_MODERATION_${input.moderation.decision}`);
	}
	if (!/^[a-f0-9]{64}$/.test(input.moderation.inputFingerprint)) {
		throw new Error("TEXT_MODERATION_EVIDENCE_INVALID");
	}
	if (input.moderation.inputFingerprint !== fingerprintGenerationQuoteSecurityPayload(input)) {
		throw new Error("TEXT_MODERATION_EVIDENCE_INVALID");
	}
}

export interface GenerationQuoteSecurityPayload {
	ownerType: "USER" | "ORGANIZATION";
	ownerId: string;
	submittedByUserId: string;
	productKey: string;
	catalogVersion: string;
	pricingVersion: string;
	credits: bigint;
	costMicros?: bigint;
	inputSnapshot: Prisma.InputJsonValue | Prisma.JsonValue;
	pricingSnapshot?: Prisma.InputJsonValue | Prisma.JsonValue;
	expiresAt: Date;
}

export function fingerprintGenerationQuoteSecurityPayload(
	input: GenerationQuoteSecurityPayload,
): string {
	return createHash("sha256")
		.update(
			stableSerialize({
				ownerType: input.ownerType,
				ownerId: input.ownerId,
				submittedByUserId: input.submittedByUserId,
				productKey: input.productKey,
				catalogVersion: input.catalogVersion,
				pricingVersion: input.pricingVersion,
				credits: input.credits,
				costMicros: input.costMicros ?? 0n,
				inputSnapshot: input.inputSnapshot,
				pricingSnapshot: input.pricingSnapshot ?? {},
				expiresAt: input.expiresAt,
			}),
		)
		.digest("hex");
}

function stableSerialize(value: unknown): string {
	if (typeof value === "bigint") return JSON.stringify({ $bigint: value.toString() });
	if (value instanceof Date) return JSON.stringify({ $date: value.toISOString() });
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
		.join(",")}}`;
}

export async function getGenerationQuote(
	id: string,
	client: SnapshotReader = getMediaDatabaseClient(),
) {
	const [quote] = await client.$queryRaw<
		GenerationQuote[]
	>`SELECT * FROM generation_quote WHERE id=${id}`;
	return quote ?? null;
}

export class PromptConfirmationRequired extends Error {
	constructor(readonly jobId: string | null) {
		super("PROMPT_CONFIRMATION_REQUIRED");
	}
}

// ECMAScript whitespace, independent of the database's character classification.
const promptWhitespace = "[\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+";

export type GenerationSubmissionRead = { leaseId: string } & (
	| { action: "recover" }
	| {
			action: "media:quote" | "media:generation";
			prompt: string;
			provider: string;
			ruleVersion: string;
			checkDuplicate: boolean;
			fingerprint: string;
			afterWait?: true;
	  }
);

export async function findGenerationSubmissionQuote(
	ownerId: string,
	quoteId: string,
	client: SqlExecutor,
	productKey: string,
	request: GenerationSubmissionRead,
) {
	// Recovery runs only inside the already guarded request, after a write race.
	const recovery = request.action === "recover";
	const afterWait = !recovery && request.afterWait;
	const claim = recovery
		? SQL.sql`${releaseImageSubmissionSql(request.leaseId)} RETURNING id`
		: imageSubmissionClaimSql(
				// Preparation and a direct click compete for the same review. A click on
				// an existing preparation needs only the separate admission claim.
				SQL.sql`CASE WHEN id IS NULL THEN ${quoteId} ELSE ${"admit:" + quoteId} END`,
				SQL.sql`allowed AND NOT disabled AND "duplicateJobId" IS NULL AND rejection IS NULL AND "needsClaim"
					AND (id IS NOT NULL OR ${!request.afterWait})`,
				request.leaseId,
			);
	const limit =
		recovery || afterWait
			? SQL.sql`SELECT true AS allowed`
			: mediaRateLimitSql(ownerId, request.action);
	const rejection = recovery
		? SQL.sql`NULL::jsonb`
		: recentImagePromptRejectionSql(ownerId, request);
	const checkPrompt = !recovery && request.checkDuplicate ? request.prompt : null;
	// Capture the persisted preparation and any accepted job in one snapshot.
	// The job foreign key is unique. Keep BigInt values out of JSON.
	type Quote = Pick<
		GenerationQuote,
		| "id"
		| "ownerId"
		| "productKey"
		| "catalogVersion"
		| "pricingVersion"
		| "credits"
		| "costMicros"
		| "pricingSnapshot"
		| "expiresAt"
		| "inputSnapshot"
	>;
	type Job = Pick<
		GenerationJob,
		"id" | "status" | "version" | "creditsReserved" | "fundingSource" | "idempotencyKey"
	>;
	// A click needs one consistent snapshot, even if there is no prepared quote.
	// Preparation, confirmed clicks and accepted replays skip the history subquery.
	// The LIMIT precedes validation so invalid snapshots still count toward 20.
	type Row = Quote &
		Omit<Job, "id"> & {
			jobId: string | null;
			createdAt: Date;
			continuationEventIds: string[];
			allowed: boolean;
			claimed: boolean;
			needsClaim: boolean | null;
			rejection: Prisma.JsonValue;
			duplicateJobId: string | null;
			disabled: boolean;
		};
	const [row] = await client.$queryRaw<Row[]>`
		WITH guard AS (${limit}), receipt AS (
		SELECT q.id,q."ownerId",q."productKey",q."catalogVersion",q."pricingVersion",q.credits,
			q."costMicros",q."pricingSnapshot",q."expiresAt",q."inputSnapshot",
			j.id AS "jobId",j."createdAt",j.status,j.version,j."creditsReserved",j."fundingSource",j."idempotencyKey"
		FROM generation_quote q LEFT JOIN generation_job j ON j."quoteId"=q.id
		WHERE q.id=${quoteId} AND q."ownerType"='USER' AND q."ownerId"=${ownerId}
			AND q."submittedByUserId"=q."ownerId" AND (j.id IS NULL OR (j."ownerType"='USER'
			AND j."ownerId"=q."ownerId" AND j."submittedByUserId"=q."ownerId" AND j."executionEngine"='legacy'))
		), candidate AS MATERIALIZED (
		SELECT guard.allowed, checked.* FROM guard
		LEFT JOIN LATERAL (
		SELECT r.*, r."jobId" IS NULL AND (r.id IS NULL OR
			r."inputSnapshot"->>'submissionFingerprint' = ${request.action === "media:generation" ? request.fingerprint : null}::text) AS "needsClaim",
		CASE WHEN r.id IS NULL THEN ${rejection} END AS rejection,
		CASE WHEN ${!afterWait} AND r.status IN ('RESERVED','DISPATCH_QUEUED')
			THEN ${initialGenerationEventIdsSql(SQL.sql`r."jobId"`)}
			ELSE ARRAY[]::text[] END AS "continuationEventIds",
		CASE WHEN r."jobId" IS NULL THEN ${generationDisabledSql(productKey)}
			ELSE false END AS disabled,
		CASE WHEN p.prompt IS NOT NULL AND r."jobId" IS NULL THEN (
			SELECT recent.id FROM (
				SELECT id, "createdAt", "inputSnapshot" AS data FROM generation_job
				WHERE "ownerType"='USER' AND "ownerId"=${ownerId} AND "executionEngine"='legacy'
				ORDER BY "createdAt" DESC, id DESC LIMIT 20
			) recent
			WHERE data->>'kind' IN ('text-to-image','image-to-image')
				AND jsonb_typeof(data->'prompt')='string'
				AND normalize(btrim(regexp_replace(data->>'prompt', ${promptWhitespace}, ' ', 'g')), NFC)
					COLLATE "C" = p.prompt
			ORDER BY recent."createdAt" DESC, recent.id DESC LIMIT 1
		) END AS "duplicateJobId"
		FROM (VALUES (${checkPrompt?.normalize("NFC").trim().replace(/\s+/gu, " ") || null}::text)) p(prompt)
		LEFT JOIN receipt r ON true
		LIMIT CASE WHEN guard.allowed THEN 1 ELSE 0 END
		) checked ON true
		), claimed AS (${claim})
		SELECT candidate.*, EXISTS(SELECT 1 FROM claimed) AS claimed FROM candidate`;
	if (!row) throw new Error("SUBMISSION_LOOKUP_FAILED");
	const {
		allowed,
		claimed,
		needsClaim,
		rejection: recentRejection,
		disabled,
		duplicateJobId,
		jobId,
		createdAt,
		status,
		version,
		creditsReserved,
		fundingSource,
		idempotencyKey,
		...quote
	} = row;
	// Never start a new review on a disabled model. An already accepted job
	// remains replayable. Admission checks the same policy again under lock.
	if (allowed !== true) throw new Error("RATE_LIMITED");
	if (disabled !== false) throw new Error("MODEL_DISABLED");
	if (duplicateJobId) throw new PromptConfirmationRequired(duplicateJobId);
	return {
		busy: !recovery && needsClaim === true && !claimed && !recentRejection,
		recentRejection,
		quote:
			quote.id === null
				? null
				: {
						...quote,
						job:
							jobId === null
								? null
								: {
										id: jobId,
										createdAt,
										status,
										version,
										creditsReserved,
										fundingSource,
										idempotencyKey,
									},
					},
	};
}
