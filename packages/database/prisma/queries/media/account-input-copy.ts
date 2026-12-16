import { randomUUID } from "node:crypto";

import { getImageProductSelectionContract, resolvePlanEntitlement } from "@repo/config";
import { maximumMediaStorageBytes } from "@repo/config/server";
import { z } from "zod";

import type { SnapshotReader } from "../../client";
import type { Prisma } from "../../generated/client";
import {
	freezeAccountInputCopyReview,
	inheritAccountInputCopyReview,
	type AccountInputCopyReadbackProof,
	type AccountInputCopyReviewPolicy,
} from "./account-input-copy-review";
import { lockMediaAssetGenerationBindings } from "./asset-binding-locks";
import { hasCurrentApprovedMediaAssetEvidence } from "./assets";
import { findEffectivePaidSubscription } from "./effective-subscription";
import { pendingAccountCopy } from "./recovery-sql";
import {
	latestEvidence,
	reviewedAssetFields,
	type ReviewedAsset,
	withLatestDecision,
} from "./reviewed-asset";
import { lockUserStorageAndBinding, lockOwnerStorageUsage } from "./storage-usage-locks";
import { unexpiredStorageReservations } from "./temporary-references";
import { runReadCommitted, type MediaTransactionClient } from "./types";

const INTENT = "ACCOUNT_INPUT_COPY_INTENT";
const sourceSchema = z.object({
	assetId: z.string().min(1),
	ownerId: z.string().min(1),
	objectKey: z.string().min(1),
	checksum: z.string().regex(/^[a-f0-9]{64}$/i),
	bytes: z.number().int().positive().safe(),
	mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
});
const intentSchema = z
	.object({
		schemaVersion: z.literal(1),
		draftId: z.string().min(1),
		ownerId: z.string().min(1),
		phase: z.enum(["PENDING", "COPYING", "VERIFYING", "READY", "FAILED", "EXPIRED", "CLEANED"]),
		source: sourceSchema,
		target: z.object({
			assetId: z.string().min(1),
			objectKey: z.string().min(1),
			ownerId: z.string().min(1),
		}),
		expiresAt: z.iso.datetime(),
		leaseToken: z.string().optional(),
		leasedUntil: z.iso.datetime().optional(),
		committedLeaseToken: z.string().optional(),
		multipartUploadId: z.string().min(1).optional(),
		uncertainWriter: z.boolean(),
		sequence: z.number().int().nonnegative(),
		orphanPasses: z.number().int().nonnegative(),
		reasonCode: z.string().optional(),
	})
	.strict();
type Intent = z.infer<typeof intentSchema>;
type Tx = Prisma.TransactionClient;
type Asset = Prisma.MediaAssetGetPayload<{ include: { moderationResults: true } }>;
type TargetRow = ReviewedAsset & { objectKey: string };
type Target = Omit<TargetRow, "evidence"> &
	Pick<Parameters<typeof hasCurrentApprovedMediaAssetEvidence>[0], "moderationResults">;
export interface AccountInputCopyStatus {
	promotionId: string;
	status: "COPYING" | "VERIFYING" | "READY" | "FAILED" | "EXPIRED";
	reasonCode?: string;
}
export interface AccountInputCopyClaim {
	promotionId: string;
	leaseToken: string;
	source: Pick<Intent["source"], "assetId" | "objectKey" | "checksum" | "bytes" | "mimeType">;
	target: Intent["target"];
	multipartUploadId?: string;
}

/** Resume only the review created for this immutable copy, including a lost commit response. */
export async function getAccountInputCopyReviewEventIds(
	promotionId: string,
	client: MediaTransactionClient,
): Promise<string[]> {
	const [row] = await client.$queryRaw<Array<{ payload: unknown; ids: string[] }>>`
		SELECT intent."payload", ARRAY(
			SELECT "id" FROM "outbox_event" WHERE "aggregateType"='MEDIA_ASSET'
			AND "aggregateId" = intent."payload"#>>'{target,assetId}'
			AND "eventType" = 'MEDIA_ASSET_VERIFY'
			AND "status" IN ('PENDING','LEASED') ORDER BY "availableAt","id" LIMIT 100
		) AS ids FROM "outbox_event" intent
		WHERE intent."id"=${promotionId} AND intent."eventType"=${INTENT}
			AND intent."payload"->>'phase'='VERIFYING'`;
	if (!row) return [];
	parseAccountInputCopyIntent(row.payload);
	return row.ids;
}
export function parseAccountInputCopyIntent(value: unknown): Intent {
	const result = intentSchema.safeParse(value);
	if (
		!result.success ||
		result.data.ownerId !== result.data.target.ownerId ||
		result.data.source.assetId === result.data.target.assetId ||
		result.data.source.objectKey === result.data.target.objectKey
	)
		throw new Error("ACCOUNT_INPUT_COPY_INTENT_INVALID");
	return result.data;
}
export function accountInputCopyObjectKey(
	owner: string,
	asset: string,
	version: string,
	mime: string,
) {
	if (![owner, asset, version].every((id) => /^[A-Za-z0-9_-]+$/.test(id)))
		throw new Error("ACCOUNT_INPUT_COPY_INTENT_INVALID");
	const extension = (
		{ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as Record<string, string>
	)[mime];
	if (!extension) throw new Error("ACCOUNT_INPUT_COPY_INTENT_INVALID");
	return `users/${owner}/assets/${asset}/versions/${version}/original.${extension}`;
}
async function lockIntent(id: string, tx: Tx) {
	const [row] = await tx.$queryRaw<Array<{ id: string; payload: unknown; now: Date }>>`
		WITH locked AS MATERIALIZED (
			SELECT "id","payload" FROM "outbox_event"
			WHERE "id"=${id} AND "eventType"=${INTENT} FOR UPDATE
		)
		SELECT *,clock_timestamp() AS "now" FROM locked`;
	return row
		? { id: row.id, intent: parseAccountInputCopyIntent(row.payload), now: row.now }
		: null;
}
async function save(id: string, intent: Intent, tx: Tx) {
	await tx.$executeRaw`UPDATE "outbox_event" SET "payload"=${JSON.stringify(intent)}::jsonb WHERE "id"=${id} AND "eventType"=${INTENT}`;
}
async function readTarget(id: string, tx: SnapshotReader) {
	const [row] = await tx.$queryRaw<Array<TargetRow & { now: Date }>>`
		SELECT ${reviewedAssetFields},asset."objectKey",clock_timestamp() AS "now"
		FROM "media_asset" asset ${latestEvidence} WHERE asset."id"=${id}`;
	return row ? withLatestDecision(row) : null;
}
function approved(value: Target, now: Date) {
	return hasCurrentApprovedMediaAssetEvidence(value, {
		provider: value.verificationProvider ?? "",
		ruleVersion: value.verificationRuleVersion ?? "",
		policyVersion: value.verificationPolicyVersion ?? "",
		now,
	});
}
function awaitingContentReview(value: Target) {
	const evidence = value.moderationResults[0];
	return (
		value.verificationEngine === "legacy" &&
		value.status === "QUARANTINED" &&
		value.deletedAt === null &&
		value.kind === "INPUT" &&
		Boolean(value.checksum && /^[a-f0-9]{64}$/i.test(value.checksum)) &&
		value.verificationGeneration > 0 &&
		value.verificationAttemptCount > 0 &&
		Boolean(value.verificationProvider) &&
		Boolean(value.verificationRuleVersion) &&
		Boolean(value.verificationPolicyVersion) &&
		value.verificationValidUntil === null &&
		evidence?.status === "REVIEW" &&
		evidence.assetChecksum === value.checksum &&
		evidence.verificationGeneration === value.verificationGeneration &&
		evidence.attemptNumber === value.verificationAttemptCount &&
		evidence.evidenceKind === value.kind &&
		evidence.provider === value.verificationProvider &&
		evidence.providerTaskId === value.verificationProviderTaskId &&
		evidence.ruleVersion === value.verificationRuleVersion &&
		evidence.policyVersion === value.verificationPolicyVersion &&
		evidence.validUntil === null
	);
}
function targetMatches(value: Target, p: Intent) {
	return (
		value.id === p.target.assetId &&
		value.ownerType === "USER" &&
		value.ownerId === p.ownerId &&
		value.kind === "INPUT" &&
		value.objectKey === p.target.objectKey &&
		value.retentionClass === "ACCOUNT" &&
		value.deleteAfter === null &&
		value.mimeType === p.source.mimeType &&
		value.byteSize === BigInt(p.source.bytes) &&
		(value.status === "UPLOADING" || value.checksum === p.source.checksum)
	);
}
function sourceMatches(value: Asset, p: Intent) {
	return (
		value.id === p.source.assetId &&
		value.ownerType === "USER" &&
		value.ownerId === p.source.ownerId &&
		value.kind === "INPUT" &&
		value.retentionClass === "GUEST_TRIAL" &&
		value.objectKey === p.source.objectKey &&
		value.checksum === p.source.checksum &&
		value.byteSize === BigInt(p.source.bytes) &&
		value.mimeType === p.source.mimeType
	);
}
// The source verdict is used to freeze and compare the exact review. Read
// its full proof only here, under the binding and verification locks.
async function readBoundInputs(p: Intent, tx: Tx, includeTarget = false) {
	type Result = Asset["moderationResults"][number];
	type Stored = Omit<Result, "validUntil" | "createdAt"> & {
		validUntil: string | null;
		createdAt: string;
	};
	const rows = await tx.$queryRaw<
		Array<Omit<Asset, "moderationResults"> & { evidence: Stored | null }>
	>`
		SELECT asset.*,to_jsonb(evidence) AS evidence FROM "generation_draft" draft
		JOIN "user" owner ON owner."id"=draft."ownerId" AND owner."isAnonymous" IS NOT TRUE
		JOIN "media_asset" asset ON asset."id" IN (draft."assetId",${includeTarget ? p.target.assetId : null})
		LEFT JOIN LATERAL (
			SELECT result.* FROM "asset_moderation_result" result
			WHERE result."assetId"=asset."id" AND asset."id"=draft."assetId"
			ORDER BY result."verificationGeneration" DESC,result."attemptNumber" DESC,
				result."createdAt" DESC,result."id" DESC LIMIT 1
		) evidence ON TRUE
		WHERE draft."id"=${p.draftId} AND draft."ownerId"=${p.ownerId}
			AND draft."submittedByUserId"=${p.ownerId} AND draft."assetId"=${p.source.assetId}
			AND draft."status"='SUBMITTED' AND draft."expiresAt">clock_timestamp()`;
	const inputs = rows.map(({ evidence, ...asset }) => ({
		...asset,
		moderationResults: evidence
			? [
					{
						...evidence,
						createdAt: new Date(evidence.createdAt),
						validUntil: evidence.validUntil ? new Date(evidence.validUntil) : null,
					},
				]
			: [],
	}));
	return {
		source: inputs.find((a) => a.id === p.source.assetId),
		target: inputs.find((a) => a.id === p.target.assetId),
	};
}
async function enqueue(id: string, intent: Intent, orphan: boolean, tx: Tx) {
	const event = orphan ? "ACCOUNT_INPUT_COPY_ORPHAN_CHECK" : "ACCOUNT_INPUT_COPY_REQUESTED";
	await tx.$executeRaw`INSERT INTO "outbox_event" ("id","eventType","aggregateType","aggregateId","dedupeKey","payload") VALUES (${randomUUID()},${event},'ACCOUNT_INPUT_COPY',${id},${`${event}:${id}:${intent.sequence}`},${JSON.stringify({ promotionId: id })}::jsonb) ON CONFLICT ("dedupeKey") DO NOTHING`;
}
/** Mirrors draft claim lock ordering; all locks end before storage I/O. */
async function lockCopy(id: string, tx: Tx) {
	const [snapshot] = await tx.$queryRaw<Array<{ payload: unknown }>>`
		SELECT "payload" FROM "outbox_event" WHERE "id"=${id} AND "eventType"=${INTENT}`;
	if (!snapshot) return null;
	const initial = parseAccountInputCopyIntent(snapshot.payload);
	await tx.$queryRaw`SELECT "id" FROM "generation_draft" WHERE "id"=${initial.draftId} FOR UPDATE`;
	await lockOwnerStorageUsage({ ownerType: "USER", ownerId: initial.ownerId }, tx);
	const ids = [initial.source.assetId, initial.target.assetId].sort();
	await lockMediaAssetGenerationBindings(ids, tx, true);
	await tx.$queryRaw`SELECT "id" FROM "media_asset" WHERE "id" IN (${ids[0]},${ids[1]}) ORDER BY "id" FOR UPDATE`;
	const locked = await lockIntent(id, tx);
	if (
		locked &&
		(locked.intent.draftId !== initial.draftId ||
			locked.intent.ownerId !== initial.ownerId ||
			locked.intent.source.assetId !== initial.source.assetId ||
			locked.intent.target.assetId !== initial.target.assetId)
	)
		throw new Error("ACCOUNT_INPUT_COPY_INTENT_INVALID");
	return locked;
}
function terminal(intent: Intent) {
	return ["FAILED", "EXPIRED", "CLEANED"].includes(intent.phase);
}
async function tombstone(id: string, intent: Intent, reason: string, tx: Tx, expired = false) {
	// A granted writer can still be outside the database when its lease expires.
	// A delete pass is not evidence that its final conditional write has finished.
	if (intent.phase === "COPYING") intent.uncertainWriter = true;
	intent.phase = expired ? "EXPIRED" : "FAILED";
	intent.reasonCode = reason;
	delete intent.leaseToken;
	delete intent.leasedUntil;
	intent.sequence++;
	await tx.$executeRaw`UPDATE "media_asset" SET "status"='DELETED',"deletedAt"=COALESCE("deletedAt",CURRENT_TIMESTAMP),"verificationValidUntil"=NULL,"verificationLeaseToken"=NULL,"verificationLeasedUntil"=NULL,"verificationNextAttemptAt"=NULL,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=${intent.target.assetId} AND "ownerId"=${intent.ownerId} AND "objectKey"=${intent.target.objectKey}`;
	await save(id, intent, tx);
	await enqueue(id, intent, true, tx);
}

/** The caller holds the draft. Lock both owners and the binding once, then
 * use the same locked asset for the copy and ordinary transfer paths.
 * A copy returns its committed identity without re-reading the new intent. */
export async function prepareDraftAssetTransfer(
	input: { draftId: string; previousOwnerId: string; nextOwnerId: string; assetId: string },
	tx: Tx,
) {
	await lockUserStorageAndBinding(input.assetId, [input.previousOwnerId, input.nextOwnerId], tx);
	const [source] = await tx.$queryRaw<
		Array<
			Pick<
				Asset,
				| "id"
				| "ownerId"
				| "objectKey"
				| "mimeType"
				| "byteSize"
				| "checksum"
				| "status"
				| "retentionClass"
				| "deleteAfter"
				| "verificationGeneration"
			>
		>
	>`
		SELECT id,"ownerId","byteSize",status,"objectKey","retentionClass","deleteAfter","mimeType",checksum,"verificationGeneration"
		FROM media_asset WHERE id=${input.assetId} AND "ownerType"='USER' AND "ownerId"=${input.previousOwnerId}
			AND kind='INPUT' AND status IN ('VERIFYING','READY') AND "deletedAt" IS NULL FOR UPDATE`;
	if (!source || source.byteSize <= 0n) throw new Error("DRAFT_UNAVAILABLE");
	if (process.env.ACCOUNT_INPUT_COPY_ENABLED !== "true" || source.retentionClass !== "GUEST_TRIAL")
		return source;
	const dedupe = `account-input-copy:v1:${input.draftId}`;
	const [draft] = await tx.$queryRaw<
		Array<{
			productKey: string;
			expiresAt: Date;
			now: Date;
			existing: unknown;
			existingId: string | null;
		}>
	>`WITH tick AS MATERIALIZED (SELECT clock_timestamp() AS "now")
		SELECT draft."productKey",draft."expiresAt",tick."now",intent."id" AS "existingId",intent."payload" AS existing
		FROM "generation_draft" draft CROSS JOIN tick
		JOIN "user" owner ON owner."id"=draft."ownerId" AND owner."isAnonymous" IS NOT TRUE
		LEFT JOIN "outbox_event" intent ON intent."dedupeKey"=${dedupe}
		WHERE draft.id=${input.draftId} AND draft."assetId"=${source.id}
			AND draft."ownerId"=${input.nextOwnerId} AND draft."submittedByUserId"=${input.nextOwnerId}
			AND draft.status='SUBMITTED' AND draft."expiresAt">tick."now"
			AND NOT EXISTS (SELECT FROM "guest_media_trial" WHERE "sourceDraftId"=draft.id OR "sourceAssetId"=draft."assetId")
			AND NOT EXISTS (SELECT FROM "generation_job_asset" WHERE "assetId"=draft."assetId")
			AND NOT EXISTS (SELECT FROM "generation_draft" other WHERE other."assetId"=draft."assetId"
				AND other.id<>draft.id AND other.status IN ('ACTIVE','SUBMITTED') AND other."expiresAt">tick."now")`;
	if (
		!draft ||
		!source.checksum ||
		!/^[a-f0-9]{64}$/i.test(source.checksum) ||
		!source.deleteAfter ||
		source.deleteAfter <= draft.now
	)
		throw new Error("DRAFT_UNAVAILABLE");
	if (draft.existingId) {
		const old = parseAccountInputCopyIntent(draft.existing);
		if (
			old.ownerId !== input.nextOwnerId ||
			old.source.assetId !== source.id ||
			old.draftId !== input.draftId ||
			terminal(old)
		)
			throw new Error("DRAFT_UNAVAILABLE");
		const existing = await getAccountInputCopyStatus(
			{ ownerId: input.nextOwnerId, draftId: input.draftId },
			tx,
		);
		if (!existing || existing.promotionId !== draft.existingId)
			throw new Error("DRAFT_UNAVAILABLE");
		return existing;
	}
	const now = draft.now;
	const maxProductBytes = getImageProductSelectionContract(draft.productKey)?.maximumInputBytes;
	if (maxProductBytes !== undefined && source.byteSize > BigInt(maxProductBytes))
		throw new Error("INPUT_TOO_LARGE");
	const usage = await tx.storageUsageReservation.aggregate({
		where: {
			ownerType: "USER",
			ownerId: input.nextOwnerId,
			status: { in: ["ACTIVE", "COMMITTED"] },
			...unexpiredStorageReservations(now),
		},
		_sum: { bytes: true },
	});
	// A paid plan can only raise the free file and aggregate limits. Resolve
	// it once, and only when at least one of those limits affects admission.
	const exceedsQuota = (usage._sum.bytes ?? 0n) + source.byteSize > maximumMediaStorageBytes();
	if (
		exceedsQuota ||
		source.byteSize > BigInt(resolvePlanEntitlement(undefined, undefined).maximumInputBytes)
	) {
		const paid = await findEffectivePaidSubscription(
			{ ownerType: "USER", ownerId: input.nextOwnerId, now },
			tx,
		);
		if (
			source.byteSize >
			BigInt(resolvePlanEntitlement(paid?.plan.metadata, paid?.plan.name).maximumInputBytes)
		)
			throw new Error("INPUT_TOO_LARGE");
		if (exceedsQuota && !paid) throw new Error("STORAGE_QUOTA_EXCEEDED");
	}
	const targetId = randomUUID(),
		promotionId = randomUUID();
	const mime = sourceSchema.shape.mimeType.parse(source.mimeType);
	const objectKey = accountInputCopyObjectKey(input.nextOwnerId, targetId, randomUUID(), mime);
	const intent: Intent = {
		schemaVersion: 1,
		draftId: input.draftId,
		ownerId: input.nextOwnerId,
		phase: "PENDING",
		source: {
			assetId: source.id,
			ownerId: source.ownerId,
			objectKey: source.objectKey,
			checksum: source.checksum,
			bytes: Number(source.byteSize),
			mimeType: mime,
		},
		target: { assetId: targetId, objectKey, ownerId: input.nextOwnerId },
		expiresAt: new Date(
			Math.min(source.deleteAfter.getTime(), draft.expiresAt.getTime()),
		).toISOString(),
		uncertainWriter: false,
		sequence: 0,
		orphanPasses: 0,
	};
	// The immutable target, reserved bytes, lookup pointer, journal and
	// execution intent are a single write. Only the work event is pending.
	await tx.$executeRaw`
		WITH target AS (
			INSERT INTO "media_asset" ("id","ownerType","ownerId","kind","status","retentionClass","objectKey","mimeType","byteSize","updatedAt")
			VALUES (${targetId},'USER',${input.nextOwnerId},'INPUT','UPLOADING','ACCOUNT',${objectKey},${mime},${source.byteSize},${now})
		), reservation AS (
			INSERT INTO "storage_usage_reservation" ("id","ownerType","ownerId","bytes","referenceKey","expiresAt")
			VALUES (${randomUUID()},'USER',${input.nextOwnerId},${source.byteSize},${`account-input-copy:${targetId}`},${new Date(intent.expiresAt)})
		)
		INSERT INTO "outbox_event" ("id","eventType","aggregateType","aggregateId","dedupeKey","payload","status","processedAt")
		VALUES
			(${promotionId},${INTENT},'GENERATION_DRAFT',${input.draftId},${dedupe},${JSON.stringify(intent)}::jsonb,'PROCESSED',${now}),
			(${randomUUID()},'ACCOUNT_INPUT_COPY_TARGET','MEDIA_ASSET',${targetId},${`account-input-copy-target:${targetId}`},${JSON.stringify({ promotionId })}::jsonb,'PROCESSED',${now}),
			(${randomUUID()},'ACCOUNT_INPUT_COPY_REQUESTED','ACCOUNT_INPUT_COPY',${promotionId},${`ACCOUNT_INPUT_COPY_REQUESTED:${promotionId}:0`},${JSON.stringify({ promotionId })}::jsonb,'PENDING',NULL)`;
	return { promotionId, status: "COPYING" } as const;
}

export async function claimAccountInputCopy(
	input: { promotionId: string; reviewPolicy?: AccountInputCopyReviewPolicy },
	client: MediaTransactionClient,
): Promise<AccountInputCopyClaim | null> {
	return runReadCommitted(client, async (tx) => {
		const row = await lockCopy(input.promotionId, tx);
		if (!row) return null;
		const p = row.intent,
			now = row.now;
		if (terminal(p) || ["READY", "VERIFYING"].includes(p.phase)) return null;
		if (Date.parse(p.expiresAt) <= now.getTime()) {
			if (p.phase === "COPYING") p.uncertainWriter = true;
			await tombstone(row.id, p, "ACCOUNT_INPUT_COPY_EXPIRED", tx, true);
			return null;
		}
		if (p.leaseToken && p.leasedUntil && Date.parse(p.leasedUntil) > now.getTime()) return null;
		if (p.leaseToken) p.uncertainWriter = true;
		const { source } = await readBoundInputs(p, tx);
		if (
			!source ||
			!sourceMatches(source, p) ||
			source.deletedAt ||
			["DELETED", "VERIFICATION_FAILED"].includes(source.status) ||
			(source.status === "QUARANTINED" && !awaitingContentReview(source))
		) {
			await tombstone(row.id, p, "ACCOUNT_INPUT_COPY_UNAVAILABLE", tx);
			return null;
		}
		if (!source.deleteAfter || source.deleteAfter <= now) {
			await tombstone(row.id, p, "ACCOUNT_INPUT_COPY_EXPIRED", tx, true);
			return null;
		}
		// A completed source whose review is stale can still be copied for a fresh
		// target review. Pending/rejected sources keep their existing wait/failure
		// contract, and old consumers retain the original approval-only behavior.
		if (!approved(source, now) && !(input.reviewPolicy && source.status === "READY")) return null;
		p.phase = "COPYING";
		p.leaseToken = randomUUID();
		p.leasedUntil = new Date(now.getTime() + 120_000).toISOString();
		if (!p.uncertainWriter)
			await freezeAccountInputCopyReview(
				{
					promotionId: row.id,
					leaseToken: p.leaseToken,
					source,
					target: p.target,
					policy: input.reviewPolicy,
					now,
				},
				tx,
			);
		await save(row.id, p, tx);
		return {
			promotionId: row.id,
			leaseToken: p.leaseToken,
			source: p.source,
			target: p.target,
			...(p.multipartUploadId ? { multipartUploadId: p.multipartUploadId } : {}),
		};
	});
}
function assertLease(p: Intent, token: string, now: Date) {
	if (
		p.phase !== "COPYING" ||
		p.leaseToken !== token ||
		!p.leasedUntil ||
		Date.parse(p.leasedUntil) <= now.getTime()
	)
		throw new Error("ACCOUNT_INPUT_COPY_LEASE_LOST");
}
export async function registerAccountInputCopyMultipart(
	input: { promotionId: string; leaseToken: string; multipartUploadId: string },
	client: MediaTransactionClient,
) {
	await runReadCommitted(client, async (tx) => {
		const row = await lockIntent(input.promotionId, tx);
		if (!row) throw new Error("ACCOUNT_INPUT_COPY_UNAVAILABLE");
		assertLease(row.intent, input.leaseToken, row.now);
		if (row.intent.multipartUploadId && row.intent.multipartUploadId !== input.multipartUploadId)
			throw new Error("ACCOUNT_INPUT_COPY_MULTIPART_CONFLICT");
		row.intent.multipartUploadId = input.multipartUploadId;
		await save(row.id, row.intent, tx);
	});
}
export async function clearAccountInputCopyMultipart(
	input: { promotionId: string; leaseToken: string; multipartUploadId: string },
	client: MediaTransactionClient,
) {
	await runReadCommitted(client, async (tx) => {
		const row = await lockIntent(input.promotionId, tx);
		if (!row) throw new Error("ACCOUNT_INPUT_COPY_UNAVAILABLE");
		assertLease(row.intent, input.leaseToken, row.now);
		if (row.intent.multipartUploadId !== input.multipartUploadId)
			throw new Error("ACCOUNT_INPUT_COPY_MULTIPART_CONFLICT");
		delete row.intent.multipartUploadId;
		await save(row.id, row.intent, tx);
	});
}
export async function commitAccountInputCopy(
	input: {
		promotionId: string;
		leaseToken: string;
		checksum: string;
		bytes: number;
		mimeType: string;
		storageEtag?: string;
		storageVersionId?: string;
		readbackProof?: AccountInputCopyReadbackProof;
		reviewPolicy?: AccountInputCopyReviewPolicy;
	},
	client: MediaTransactionClient,
) {
	return runReadCommitted(client, async (tx) => {
		const row = await lockCopy(input.promotionId, tx);
		if (!row) throw new Error("ACCOUNT_INPUT_COPY_UNAVAILABLE");
		const p = row.intent;
		let now = row.now;
		if (
			input.checksum !== p.source.checksum ||
			input.bytes !== p.source.bytes ||
			input.mimeType !== p.source.mimeType
		)
			throw new Error("ACCOUNT_INPUT_COPY_IDENTITY_CHANGED");
		if (["VERIFYING", "READY"].includes(p.phase)) {
			const target = await readTarget(p.target.assetId, tx);
			if (p.committedLeaseToken !== input.leaseToken)
				throw new Error("ACCOUNT_INPUT_COPY_LEASE_LOST");
			if (
				!target ||
				!targetMatches(target, p) ||
				target.deletedAt ||
				["DELETED", "QUARANTINED", "VERIFICATION_FAILED"].includes(target.status)
			)
				throw new Error("ACCOUNT_INPUT_COPY_BINDING_CHANGED");
			return { status: approved(target, target.now) ? ("READY" as const) : ("VERIFYING" as const) };
		}
		assertLease(p, input.leaseToken, now);
		if (Date.parse(p.expiresAt) <= now.getTime()) {
			await tombstone(row.id, p, "ACCOUNT_INPUT_COPY_EXPIRED", tx, true);
			return;
		}
		const { source, target } = await readBoundInputs(p, tx, true);
		// Re-check the lease after reading the proof. An expired writer cannot commit.
		const [tick] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
		if (!tick) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
		now = tick.now;
		assertLease(p, input.leaseToken, now);
		if (Date.parse(p.expiresAt) <= now.getTime()) {
			await tombstone(row.id, p, "ACCOUNT_INPUT_COPY_EXPIRED", tx, true);
			return;
		}
		if (
			!target ||
			!source ||
			source.deletedAt ||
			!source.deleteAfter ||
			source.deleteAfter <= now ||
			// Expired/changed review evidence cannot be inherited, but unchanged
			// privately owned bytes can still enter the target's ordinary review.
			source.status !== "READY" ||
			!sourceMatches(source, p) ||
			!targetMatches(target, p) ||
			target.status !== "UPLOADING" ||
			target.deletedAt
		)
			throw new Error("ACCOUNT_INPUT_COPY_BINDING_CHANGED");
		// All three bindings must still belong to this copy. If any row is
		// missing, abort the transaction instead of publishing unmetered bytes.
		const committed = await tx.$executeRaw`
			WITH target AS (
				UPDATE "media_asset" SET "status"='VERIFYING',"checksum"=${input.checksum},
					"storageEtag"=${input.storageEtag ?? null},"storageVersionId"=${input.storageVersionId ?? null},
					"finalizedAt"=${now},"verificationGeneration"=1,
					"verificationDeadlineAt"=${new Date(now.getTime() + 120_000)},"updatedAt"=${now}
				WHERE "id"=${p.target.assetId} AND "status"='UPLOADING' RETURNING "id"
			), rebound AS (
				UPDATE "generation_draft" SET "assetId"=target."id","updatedAt"=${now} FROM target
				WHERE "generation_draft"."id"=${p.draftId} AND "ownerId"=${p.ownerId}
					AND "assetId"=${p.source.assetId} AND "status"='SUBMITTED' RETURNING "generation_draft"."id"
			)
			UPDATE "storage_usage_reservation" SET "status"='COMMITTED'
			WHERE "referenceKey"=${`account-input-copy:${p.target.assetId}`} AND "status"='ACTIVE'
				AND "ownerType"='USER' AND "ownerId"=${p.ownerId} AND "bytes"=${target.byteSize}
				AND EXISTS (SELECT FROM rebound)`;
		if (committed !== 1) throw new Error("ACCOUNT_INPUT_COPY_BINDING_CHANGED");
		const inherited = await inheritAccountInputCopyReview(
			{
				promotionId: row.id,
				leaseToken: input.leaseToken,
				source,
				target: p.target,
				policy: input.reviewPolicy,
				proof: input.readbackProof,
				uncertainWriter: p.uncertainWriter,
				storageEtag: input.storageEtag,
				storageVersionId: input.storageVersionId,
				now,
			},
			tx,
		);
		p.phase = inherited ? "READY" : "VERIFYING";
		p.committedLeaseToken = input.leaseToken;
		delete p.leaseToken;
		delete p.leasedUntil;
		// Unknown writers always stay on the normal review path and retain
		// their provisional reservation key until reconciliation.
		await tx.$executeRaw`
			WITH authorized AS (
				UPDATE "storage_usage_reservation" SET "referenceKey"=${`media-draft:${p.target.assetId}`}
				WHERE ${inherited} AND "referenceKey"=${`account-input-copy:${p.target.assetId}`} AND "status"='COMMITTED'
			), review AS (
				INSERT INTO "outbox_event" ("id","eventType","aggregateType","aggregateId","dedupeKey","payload")
				SELECT ${randomUUID()},'MEDIA_ASSET_VERIFY','MEDIA_ASSET',${p.target.assetId},
					${`account-input-copy-verify:${p.target.assetId}:g1`},${JSON.stringify({ assetId: p.target.assetId })}::jsonb
				WHERE NOT ${inherited} ON CONFLICT ("dedupeKey") DO NOTHING
			)
			UPDATE "outbox_event" SET "payload"=${JSON.stringify(p)}::jsonb WHERE "id"=${row.id} AND "eventType"=${INTENT}`;
		return { status: p.phase as "READY" | "VERIFYING" };
	});
}
export async function failAccountInputCopy(
	input: { promotionId: string; leaseToken: string; reasonCode: string; definitive: boolean },
	client: MediaTransactionClient,
) {
	await runReadCommitted(client, async (tx) => {
		const row = await lockCopy(input.promotionId, tx);
		if (!row || terminal(row.intent)) return;
		assertLease(row.intent, input.leaseToken, row.now);
		if (input.definitive) await tombstone(row.id, row.intent, "ACCOUNT_INPUT_COPY_FAILED", tx);
		else {
			row.intent.uncertainWriter = true;
			delete row.intent.leaseToken;
			delete row.intent.leasedUntil;
			row.intent.phase = "PENDING";
			await save(row.id, row.intent, tx);
		}
	});
}

/** Must run within the verification transaction, before any terminal target can be retried. */
export async function reconcileAccountInputCopyTargetInTransaction(
	input: { assetId: string },
	tx: Tx,
): Promise<{ terminal: boolean }> {
	const [pointer] = await tx.$queryRaw<
		Array<{ payload: unknown }>
	>`SELECT "payload" FROM "outbox_event" WHERE "dedupeKey"=${`account-input-copy-target:${input.assetId}`} AND "eventType"='ACCOUNT_INPUT_COPY_TARGET'`;
	if (!pointer) return { terminal: false };
	const link = z
		.object({ promotionId: z.string().min(1) })
		.strict()
		.safeParse(pointer.payload);
	if (!link.success) throw new Error("ACCOUNT_INPUT_COPY_INTENT_INVALID");
	// Match lockCopy's asset-row -> intent-row order. Verification already owns
	// its advisory lock, but that does not serialize the copy recovery worker.
	await tx.$queryRaw`SELECT "id" FROM "media_asset" WHERE "id"=${input.assetId} FOR UPDATE`;
	const row = await lockIntent(link.data.promotionId, tx);
	if (!row || row.intent.target.assetId !== input.assetId)
		throw new Error("ACCOUNT_INPUT_COPY_INTENT_INVALID");
	const found = { id: row.id };
	const p = row.intent;
	if (terminal(p)) return { terminal: true };
	const target = await readTarget(input.assetId, tx);
	if (p.phase === "READY") {
		// The normal media lifecycle owns later reviews. Only a real deletion
		// starts orphan checks for a copy that still has an unresolved old writer.
		if (p.uncertainWriter && target?.deletedAt && target.status === "DELETED") {
			await tombstone(found.id, p, "ACCOUNT_INPUT_COPY_UNAVAILABLE", tx);
			return { terminal: true };
		}
		return { terminal: false };
	}
	if (
		!target ||
		!targetMatches(target, p) ||
		target.deletedAt ||
		["VERIFICATION_FAILED", "DELETED"].includes(target.status) ||
		(target.status === "QUARANTINED" && (p.phase !== "VERIFYING" || !awaitingContentReview(target)))
	) {
		await tombstone(found.id, p, "ACCOUNT_INPUT_COPY_FAILED", tx);
		return { terminal: true };
	}
	if (target.status === "READY" && approved(target, target.now)) {
		if (!p.uncertainWriter) {
			// Standard owner deletion already releases this canonical input key.
			// Unknown writers retain their separate reservation and orphan watch.
			await tx.storageUsageReservation.updateMany({
				where: { referenceKey: `account-input-copy:${p.target.assetId}`, status: "COMMITTED" },
				data: { referenceKey: `media-draft:${p.target.assetId}` },
			});
		}
		p.phase = "READY";
		await save(found.id, p, tx);
	}
	return { terminal: false };
}

export async function getAccountInputCopyStatus(
	input: { ownerId: string; draftId: string },
	client: SnapshotReader,
): Promise<AccountInputCopyStatus | null> {
	const [row] = await client.$queryRaw<
		Array<TargetRow & { promotionId: string; payload: unknown; now: Date }>
	>`
		SELECT intent."id" AS "promotionId", intent."payload", clock_timestamp() AS "now",
			${reviewedAssetFields}, asset."objectKey"
		FROM "outbox_event" intent
		LEFT JOIN "media_asset" asset ON asset."id"=intent."payload"#>>'{target,assetId}'
			AND asset."ownerId"=${input.ownerId}
		${latestEvidence}
		WHERE intent."dedupeKey"=${`account-input-copy:v1:${input.draftId}`} AND intent."eventType"=${INTENT}
			AND intent."payload"->>'ownerId'=${input.ownerId}`;
	if (!row) return null;
	const { promotionId, payload, now, ...result } = row;
	const p = parseAccountInputCopyIntent(payload);
	if (p.ownerId !== input.ownerId || p.draftId !== input.draftId) return null;
	if (terminal(p))
		return {
			promotionId,
			status: p.reasonCode === "ACCOUNT_INPUT_COPY_EXPIRED" ? "EXPIRED" : "FAILED",
			reasonCode: p.reasonCode ?? "ACCOUNT_INPUT_COPY_FAILED",
		};
	const target = withLatestDecision(result);
	const failed = {
		promotionId,
		status: "FAILED" as const,
		reasonCode: "ACCOUNT_INPUT_COPY_FAILED",
	};
	if (!target.id || !targetMatches(target, p) || target.deletedAt) return failed;
	const validating = p.phase === "VERIFYING" || p.phase === "READY";
	if (validating && approved(target, now)) return { promotionId, status: "READY" };
	if (validating && awaitingContentReview(target)) return { promotionId, status: "VERIFYING" };
	if (["QUARANTINED", "VERIFICATION_FAILED", "DELETED"].includes(target.status)) return failed;
	return { promotionId, status: validating ? "VERIFYING" : "COPYING" };
}
export async function recoverAccountInputCopies(
	input: { limit?: number },
	client: MediaTransactionClient,
): Promise<{ promotionIds: string[]; orphanIds: string[] }> {
	const limit = input.limit ?? 25;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
		throw new Error("ACCOUNT_INPUT_COPY_RECOVERY_LIMIT_INVALID");
	const rows = await client.$queryRaw<
		Array<{ id: string }>
	>`SELECT "id" FROM "outbox_event" WHERE ${pendingAccountCopy()} AND "availableAt"<=CURRENT_TIMESTAMP
		ORDER BY "availableAt","createdAt","id" LIMIT ${limit}`;
	const promotionIds: string[] = [],
		orphanIds: string[] = [];
	for (const { id } of rows)
		await runReadCommitted(client, async (tx) => {
			const row = await lockCopy(id, tx);
			if (!row) return;
			const p = row.intent,
				now = row.now;
			// Rotate every selected journal row, including unresolved orphan work and
			// source-review waits, so a bounded recovery batch cannot starve later rows.
			await tx.$executeRaw`UPDATE "outbox_event" SET "availableAt"=${new Date(now.getTime() + 60_000)} WHERE "id"=${id} AND "eventType"=${INTENT}`;
			if (p.phase === "VERIFYING" || p.phase === "READY") {
				await reconcileAccountInputCopyTargetInTransaction({ assetId: p.target.assetId }, tx);
				return;
			}
			if (p.phase === "CLEANED" || (p.leasedUntil && Date.parse(p.leasedUntil) > now.getTime()))
				return;
			p.sequence++;
			await save(row.id, p, tx);
			await enqueue(row.id, p, terminal(p), tx);
			(terminal(p) ? orphanIds : promotionIds).push(row.id);
		});
	return { promotionIds, orphanIds };
}
export async function claimAccountInputCopyOrphan(
	input: { promotionId: string },
	client: MediaTransactionClient,
) {
	return runReadCommitted(client, async (tx) => {
		const row = await lockCopy(input.promotionId, tx);
		if (!row || !terminal(row.intent) || row.intent.phase === "CLEANED") return null;
		const target = await readTarget(row.intent.target.assetId, tx);
		if (
			!target ||
			target.status !== "DELETED" ||
			!target.deletedAt ||
			target.objectKey !== row.intent.target.objectKey
		)
			return null;
		return {
			promotionId: row.id,
			assetId: target.id,
			objectKey: target.objectKey,
			...(row.intent.multipartUploadId ? { multipartUploadId: row.intent.multipartUploadId } : {}),
		};
	});
}
export async function recordAccountInputCopyOrphanPass(
	input: { promotionId: string },
	client: MediaTransactionClient,
) {
	await runReadCommitted(client, async (tx) => {
		const row = await lockCopy(input.promotionId, tx);
		if (!row || !terminal(row.intent) || row.intent.phase === "CLEANED") return;
		row.intent.orphanPasses++;
		if (!row.intent.uncertainWriter) {
			await tx.storageUsageReservation.updateMany({
				where: {
					referenceKey: `account-input-copy:${row.intent.target.assetId}`,
					status: { in: ["ACTIVE", "COMMITTED"] },
				},
				data: { status: "RELEASED", releasedAt: row.now },
			});
			row.intent.phase = "CLEANED";
		}
		await save(row.id, row.intent, tx);
	});
}
