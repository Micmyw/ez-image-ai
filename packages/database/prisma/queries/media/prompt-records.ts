import { createHash } from "node:crypto";

import type { Prisma } from "../../generated/client";
import type { SqlExecutor } from "../../request-sql";
import { mediaRateLimitSql } from "./rate-limit";
import type { MediaDatabaseClient } from "./types";

export interface MediaPromptRecord {
	id: string;
	prompt: string;
	productKey: string;
	source: "REFERENCE_DRAFT" | "GENERATION_JOB" | "BLOCKED_REQUEST";
	createdAt: Date;
	jobId: string | null;
}

/** Private diagnostic context only: never changes asset review or generation eligibility. */
export async function saveReferencePromptRecord(
	input: {
		ownerId: string;
		assetId: string;
		productKey: string;
		prompt: string;
		captureId: string;
	},
	client: SqlExecutor,
) {
	if (!input.prompt.trim() || input.prompt.length > 10_000) throw new Error("INVALID_PROMPT");
	const id = `prompt_${digest([input.ownerId, input.captureId])}`;
	const fingerprint = digest([input.assetId, input.productKey, input.prompt]);
	const metadata = JSON.stringify({
		schemaVersion: 1,
		source: "REFERENCE_DRAFT",
		prompt: input.prompt,
		productKey: input.productKey,
		fingerprint,
	});
	// Keep the independent per-minute guard even for a missing asset or a replay.
	// Never return draft text to the Worker, and never update an audit row.
	const [result] = await client.$queryRaw<
		Array<{ allowed: boolean; owned: boolean; created: boolean }>
	>`
		WITH guard AS (${mediaRateLimitSql(input.ownerId, "media:reference-prompt")}),
		target AS (
			SELECT a.id FROM media_asset a, guard
			WHERE guard.allowed AND a.id=${input.assetId} AND a."ownerType"='USER' AND a."ownerId"=${input.ownerId}
				AND a.kind IN ('INPUT','OUTPUT') AND starts_with(a."mimeType",'image/')
				AND a."deletedAt" IS NULL AND a."finalizedAt" IS NOT NULL AND a.status<>'DELETED'
		), saved AS (
			INSERT INTO audit_log (id,"actorUserId",action,"targetType","targetId",metadata)
			SELECT ${id},${input.ownerId},'MEDIA_REFERENCE_PROMPT_SAVED','MEDIA_ASSET',id,${metadata}::jsonb
			FROM target ON CONFLICT (id) DO NOTHING RETURNING id
		)
		SELECT allowed,EXISTS(SELECT FROM target) AS owned,EXISTS(SELECT FROM saved) AS created FROM guard`;
	if (!result?.allowed) throw new Error("RATE_LIMITED");
	if (!result.owned) throw new Error("NOT_FOUND");
	if (!result.created) {
		// The winning insert may have committed after the first snapshot.
		const [same] = await client.$queryRaw<{ id: string }[]>`
			SELECT id FROM audit_log WHERE id=${id} AND "actorUserId"=${input.ownerId}
			AND action='MEDIA_REFERENCE_PROMPT_SAVED' AND "targetType"='MEDIA_ASSET'
			AND "targetId"=${input.assetId} AND metadata->>'fingerprint'=${fingerprint}`;
		if (!same) throw new Error("IDEMPOTENCY_CONFLICT");
	}
	return { id };
}

export async function getAssetPromptRecords(assetId: string, client: MediaDatabaseClient) {
	const [drafts, bindings] = await Promise.all([
		client.auditLog.findMany({
			where: {
				action: "MEDIA_REFERENCE_PROMPT_SAVED",
				targetType: "MEDIA_ASSET",
				targetId: assetId,
			},
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			take: 10,
			select: { id: true, metadata: true, createdAt: true },
		}),
		client.generationJobAsset.findMany({
			where: { assetId },
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			take: 10,
			select: {
				job: { select: { id: true, inputSnapshot: true, productKey: true, createdAt: true } },
			},
		}),
	]);
	const records: MediaPromptRecord[] = [];
	for (const draft of drafts) {
		const data = object(draft.metadata);
		const prompt = readPrompt(data);
		if (prompt && data?.source === "REFERENCE_DRAFT" && typeof data.productKey === "string")
			records.push({
				id: draft.id,
				prompt,
				productKey: data.productKey,
				source: "REFERENCE_DRAFT",
				createdAt: draft.createdAt,
				jobId: null,
			});
	}
	for (const { job } of bindings) {
		const prompt = readPrompt(object(job.inputSnapshot));
		if (prompt && !records.some((record) => record.jobId === job.id))
			records.push({
				id: job.id,
				prompt,
				productKey: job.productKey,
				source: "GENERATION_JOB",
				createdAt: job.createdAt,
				jobId: job.id,
			});
	}
	return records.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, 20);
}

export async function getBlockedPromptRecords(fingerprint: string, client: MediaDatabaseClient) {
	const rows = await client.auditLog.findMany({
		where: {
			action: "MEDIA_TEXT_MODERATION_BLOCKED",
			targetType: "GENERATION_QUOTE_REQUEST",
			targetId: fingerprint,
		},
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		take: 10,
		select: { id: true, metadata: true, createdAt: true },
	});
	return rows.flatMap((row): MediaPromptRecord[] => {
		const data = object(row.metadata);
		const prompt = readPrompt(data);
		return prompt && typeof data?.productKey === "string"
			? [
					{
						id: row.id,
						prompt,
						productKey: data.productKey,
						source: "BLOCKED_REQUEST",
						createdAt: row.createdAt,
						jobId: null,
					},
				]
			: [];
	});
}

function object(value: Prisma.JsonValue): Prisma.JsonObject | null {
	return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function readPrompt(value: Prisma.JsonObject | null): string | null {
	return typeof value?.prompt === "string" && value.prompt.length <= 10_000 && value.prompt.trim()
		? value.prompt
		: null;
}

function digest(value: string[]): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
