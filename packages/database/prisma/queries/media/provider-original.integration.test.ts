import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PrismaClient } from "../../generated/client";
import { getProviderOriginalAccess } from "./image-result-access";
import { recoverProviderOriginalArchives, retryProviderOriginalArchive } from "./provider-original";

const old = new Date("2000-01-01");
const future = new Date("2099-01-01");
let db: PrismaClient;
const statements: string[] = [];

beforeAll(async () => {
	const connectionString = process.env.TEST_DATABASE_URL;
	if (!connectionString || connectionString === process.env.DATABASE_URL)
		throw new Error("ISOLATED_TEST_DATABASE_REQUIRED");
	const url = new URL(connectionString);
	if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !url.pathname.includes("test"))
		throw new Error("ISOLATED_TEST_DATABASE_REQUIRED");
	// Recovery scans globally. Keep both raw SQL and generated queries on the same
	// connection's temporary tables, independent of all other test fixtures.
	const client = new PrismaClient({
		adapter: new PrismaPg(
			{ connectionString, max: 1, idleTimeoutMillis: 0 },
			{ schema: "pg_temp" },
		),
		log: [{ emit: "event", level: "query" }],
	});
	client.$on("query", ({ query }) => statements.push(query));
	db = client;
	await db.$executeRaw`CREATE TEMP TABLE media_asset (LIKE public.media_asset INCLUDING ALL)`;
	await db.$executeRaw`CREATE TEMP TABLE asset_moderation_result (LIKE public.asset_moderation_result INCLUDING ALL)`;
	await db.$executeRaw`CREATE TEMP TABLE media_output_origin (LIKE public.media_output_origin INCLUDING ALL)`;
	await db.$executeRaw`CREATE TEMP TABLE outbox_event (LIKE public.outbox_event INCLUDING ALL)`;
	// The adapter qualifies enum casts with the same schema as its queries.
	await db.$executeRaw`CREATE DOMAIN pg_temp."OutboxEventStatus" AS public."OutboxEventStatus"`;
});

beforeEach(async () => {
	await db.$executeRaw`DELETE FROM pg_temp.asset_moderation_result`;
	await db.$executeRaw`DELETE FROM pg_temp.media_asset`;
	await db.$executeRaw`DELETE FROM pg_temp.outbox_event`;
	await db.$executeRaw`DELETE FROM pg_temp.media_output_origin`;
});
afterAll(async () => db?.$disconnect());

async function fixture(
	assetId: string,
	archiveState: string,
	leasedUntil: Date | null,
	lastError: string | null,
) {
	await db.mediaOutputOrigin.create({
		data: {
			assetId,
			url: "fixture",
			archiveState,
			attempts: 1,
			leaseToken: leasedUntil && assetId,
			leasedUntil,
		},
	});
	await db.outboxEvent.create({
		data: {
			id: assetId,
			eventType: "MEDIA_OUTPUT_ARCHIVE",
			aggregateType: "MEDIA_ASSET",
			aggregateId: assetId,
			dedupeKey: `provider-original-archive:${assetId}:0`,
			payload: { assetId },
			createdAt: old,
			status: lastError ? "LEASED" : "PROCESSED",
			leaseToken: lastError && assetId,
			leasedUntil: lastError ? old : null,
			lastError,
		},
	});
}

describe("signed original authority", () => {
	it("reads only the latest approval and its bound original, without provider envelopes", async () => {
		const key = "provider-original-v1/users/owner/assets/output/original.png";
		await db.$executeRaw`
			INSERT INTO pg_temp.media_asset ("id","ownerId","ownerType","kind","status","objectKey",
				"mimeType","byteSize","checksum","updatedAt","verificationGeneration","verificationAttemptCount")
			VALUES ('output','owner','USER','OUTPUT','READY',${key},'image/png',3,repeat('a',64),now(),1,1)`;
		expect(await getProviderOriginalAccess(key, db)).toBeNull();
		await fixture("output", "PENDING", null, null);
		expect((await getProviderOriginalAccess(key, db))?.moderationResults).toEqual([]);
		await db.$executeRaw`
			INSERT INTO pg_temp.asset_moderation_result ("id","assetId","assetChecksum","verificationGeneration",
				"attemptNumber","evidenceKind","provider","ruleVersion","policyVersion","status","reasonCode",
				"categories","rawEnvelope","validUntil")
			VALUES ('allow','output',repeat('a',64),1,1,'OUTPUT','test','r','p','APPROVED','OK','[]','{"private":true}',${future})`;
		statements.length = 0;
		const asset = await getProviderOriginalAccess(key, db);
		expect(statements).toHaveLength(1);
		expect(statements[0]).not.toMatch(/rawEnvelope|categories/);
		expect(asset).toMatchObject({
			customerReadable: true,
			id: "output",
			ownerId: "owner",
			ownerType: "USER",
			byteSize: 3n,
			url: "fixture",
			moderationResults: [
				{ status: "APPROVED", validUntil: future, assetChecksum: "a".repeat(64) },
			],
		});
		expect(asset?.moderationResults[0]).not.toHaveProperty("rawEnvelope");
		await db.$executeRaw`
			INSERT INTO pg_temp.asset_moderation_result ("id","assetId","verificationGeneration",
				"attemptNumber","evidenceKind","provider","ruleVersion","policyVersion","status","reasonCode",
				"categories","rawEnvelope")
			VALUES ('revoke','output',2,1,'OUTPUT','test','r','p','REJECTED','BLOCKED','[]','{}')`;
		expect((await getProviderOriginalAccess(key, db))?.moderationResults).toMatchObject([
			{ status: "REJECTED" },
		]);
		await db.$executeRaw`UPDATE pg_temp.media_asset SET "verificationEngine"='video-workflow-v1' WHERE "id"='output'`;
		expect(await getProviderOriginalAccess(key, db)).toBeNull();
	});
});

describe("scheduled original archive recovery", () => {
	it("uses a single read when only completed work and a live transfer remain", async () => {
		await fixture("done", "ARCHIVED", null, null);
		await fixture("active", "PENDING", future, null);
		statements.length = 0;
		expect(await recoverProviderOriginalArchives(db)).toBe(0);
		expect(statements).toHaveLength(1);
		expect(statements[0]).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/i);
	});

	it("reopens a stale guard without an extra round trip even if every origin is complete", async () => {
		await fixture("done", "ARCHIVED", null, "RECOVERY_REQUIRED");
		statements.length = 0;
		expect(await recoverProviderOriginalArchives(db)).toBe(1);
		expect(statements).toHaveLength(2);
		expect(await db.outboxEvent.findUnique({ where: { id: "done" } })).toMatchObject({
			status: "PENDING",
			leaseToken: null,
			lastError: null,
		});
	});

	it("keeps the guard when the transfer still has a live lease", async () => {
		await fixture("active", "PENDING", future, "EXECUTION_IN_PROGRESS:active");
		statements.length = 0;
		expect(await recoverProviderOriginalArchives(db)).toBe(0);
		expect(statements).toHaveLength(1);
		expect(await db.outboxEvent.findUnique({ where: { id: "active" } })).toMatchObject({
			status: "LEASED",
			leaseToken: "active",
		});
	});

	it("releases only the matching claim, schedules once and returns an existing retry unchanged", async () => {
		await fixture("asset", "PENDING", future, null);
		expect(await retryProviderOriginalArchive("asset", "wrong", db)).toBeNull();
		statements.length = 0;
		const retry = await retryProviderOriginalArchive("asset", "asset", db);
		expect(statements).toHaveLength(1);
		expect(retry?.id).toBeTruthy();
		expect(await retryProviderOriginalArchive("asset", "asset", db)).toBeNull();
		await db.$executeRaw`UPDATE pg_temp.media_output_origin SET "leaseToken"='again',"leasedUntil"=${future}`;
		expect(await retryProviderOriginalArchive("asset", "again", db)).toEqual(retry);
		expect(await db.outboxEvent.count()).toBe(2);
		const [event] = await db.$queryRaw<Array<{ delayed: boolean }>>`
			SELECT "availableAt">="createdAt"+interval '2 seconds' AS delayed FROM pg_temp.outbox_event WHERE id=${retry!.id}`;
		expect(event?.delayed).toBe(true);
	});

	it("rolls back the release if publishing the retry fails", async () => {
		await fixture("rollback", "PENDING", old, null);
		await expect(
			db.$transaction(async (tx) => {
				await tx.$executeRaw`ALTER TABLE pg_temp.outbox_event ADD CONSTRAINT reject_retry CHECK (status <> 'PENDING')`;
				return retryProviderOriginalArchive("rollback", "rollback", tx);
			}),
		).rejects.toThrow(/reject_retry/);
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId: "rollback" } })).toMatchObject(
			{ leaseToken: "rollback", leasedUntil: old },
		);
	});

	it.each(["expired", "lost"] as const)(
		"limits %s transfers to 50 per batch without one query per row",
		async (mode) => {
			const expired = mode === "expired";
			await db.$executeRaw`
			INSERT INTO pg_temp.media_output_origin ("assetId",url,"leaseToken","leasedUntil",attempts)
			SELECT 'image'||n,'fixture',CASE WHEN ${expired} THEN 'token'||n END,
				CASE WHEN ${expired} THEN ${old}::timestamptz END,1 FROM generate_series(1,51) AS n`;
			await db.$executeRaw`
			INSERT INTO pg_temp.outbox_event (id,"dedupeKey","eventType","aggregateType","aggregateId",payload,status,"createdAt")
			SELECT "assetId",'original:'||"assetId",'MEDIA_OUTPUT_ARCHIVE','MEDIA_ASSET',"assetId",
				jsonb_build_object('assetId',"assetId"),'PROCESSED',${old} FROM pg_temp.media_output_origin`;
			statements.length = 0;
			expect(await recoverProviderOriginalArchives(db)).toBe(50);
			expect(statements.length).toBeLessThanOrEqual(expired ? 2 : 5);
			expect(await recoverProviderOriginalArchives(db)).toBe(1);
			expect(await recoverProviderOriginalArchives(db)).toBe(0);
			expect(
				await db.$queryRaw`SELECT count(*)::int AS pending FROM pg_temp.outbox_event WHERE status='PENDING'`,
			).toEqual([{ pending: 51 }]);
			expect(
				await db.mediaOutputOrigin.count({
					where: { attempts: expired ? 1 : 2, leaseToken: null },
				}),
			).toBe(51);
		},
	);

	it("stops expired and lost transfers at the retry limit", async () => {
		await fixture("expired", "PENDING", old, null);
		await fixture("lost", "PENDING", null, null);
		await db.$executeRaw`UPDATE pg_temp.media_output_origin SET attempts=8`;
		expect(await recoverProviderOriginalArchives(db)).toBe(1);
		expect(
			await db.mediaOutputOrigin.count({ where: { archiveState: "FAILED", leaseToken: null } }),
		).toBe(2);
		expect(await db.outboxEvent.count()).toBe(2);
		expect(await recoverProviderOriginalArchives(db)).toBe(0);
	});

	it("recovers a stranded enqueue exactly once without an expired lease", async () => {
		await fixture("lost", "PENDING", null, null);
		expect(await recoverProviderOriginalArchives(db)).toBe(1);
		expect(await recoverProviderOriginalArchives(db)).toBe(0);
		expect(await db.outboxEvent.count()).toBe(2);
	});

	it("retries expired transfers before reopening guards and checking for stranded work", async () => {
		await fixture("expired", "PENDING", old, "EXECUTION_IN_PROGRESS:expired");
		expect(await recoverProviderOriginalArchives(db)).toBe(2);
		expect(await db.outboxEvent.count()).toBe(2);
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId: "expired" } })).toMatchObject({
			leaseToken: null,
			lastErrorCode: "ORIGINAL_ARCHIVE_RETRYABLE",
		});
		expect(await recoverProviderOriginalArchives(db)).toBe(0);
	});
});
