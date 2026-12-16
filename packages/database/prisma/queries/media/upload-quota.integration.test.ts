import { PrismaPg } from "@prisma/adapter-pg";
import { TEMPORARY_REFERENCE_RESERVATION_PREFIX } from "@repo/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "../../generated/client";
import { createMediaUploadSessionTransaction } from "./assets";
import { reserveTemporaryReference } from "./temporary-references";
import { withStorageSubscription } from "./testing/subscriber-storage-fixture";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

function safeTestDatabaseUrl(): string {
	if (!TEST_DATABASE_URL) throw new Error("BLOCKED_BY_ENVIRONMENT: TEST_DATABASE_URL is required");
	const parsed = new URL(TEST_DATABASE_URL);
	if (
		!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname) ||
		!/(^|[_-])(test|testing)([_-]|$)/.test(parsed.pathname.slice(1).toLowerCase())
	) {
		throw new Error("UNSAFE_TEST_DATABASE");
	}
	return TEST_DATABASE_URL;
}

describe("media upload quota PostgreSQL transaction", () => {
	let client: PrismaClient;
	const statements: string[] = [];

	beforeAll(() => {
		const db = new PrismaClient({
			adapter: new PrismaPg({ connectionString: safeTestDatabaseUrl() }),
			log: [{ emit: "event", level: "query" }],
		});
		db.$on("query", ({ query }) => statements.push(query));
		client = db;
	});

	afterAll(async () => client?.$disconnect());

	it("counts temporary references by issue time and keeps expired bytes during the retention pause", async () => {
		const ownerId = `temporary-${crypto.randomUUID()}`;
		const input = () => ({
			ownerId,
			assetId: crypto.randomUUID(),
			bytes: 10,
			expiresAt: new Date(Date.now() + 60_000),
			maximumBytes: 60n,
		});
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "false");
		try {
			await client.storageUsageReservation.create({
				data: {
					ownerType: "USER",
					ownerId,
					bytes: 50n,
					status: "ACTIVE",
					referenceKey: `${TEMPORARY_REFERENCE_RESERVATION_PREFIX}${crypto.randomUUID()}`,
					expiresAt: new Date(Date.now() - 1_000),
					createdAt: new Date(Date.now() - 16 * 60_000),
				},
			});
			statements.length = 0;
			await expect(reserveTemporaryReference(input(), client)).resolves.toMatchObject({
				bytes: 10n,
			});
			expect(statements.filter((q) => /^(WITH|SELECT|INSERT|UPDATE)/i.test(q.trim()))).toHaveLength(
				2,
			);
			await expect(reserveTemporaryReference(input(), client)).rejects.toThrow(
				"STORAGE_QUOTA_EXCEEDED",
			);
			vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "true");
			for (let i = 1; i < 5; i++) await reserveTemporaryReference(input(), client);
			await expect(reserveTemporaryReference(input(), client)).rejects.toThrow(
				"ACTIVE_UPLOAD_SESSION_LIMIT_EXCEEDED",
			);
			expect(await client.storageUsageReservation.count({ where: { ownerId } })).toBe(6);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("meters paid uploads above the free cap and reapplies the free cap after expiry", async () => {
		const ownerId = `subscriber-storage-${crypto.randomUUID()}`;
		await client.storageUsageReservation.create({
			data: {
				ownerType: "USER",
				ownerId,
				bytes: 1000n,
				status: "COMMITTED",
				referenceKey: `existing:${ownerId}`,
				expiresAt: new Date(),
			},
		});
		await withStorageSubscription(client, ownerId, async (subscriptionId) => {
			const input = (id: string) => ({
				ownerType: "USER" as const,
				ownerId,
				assetId: id,
				sessionId: id,
				kind: "INPUT" as const,
				objectKey: `users/${ownerId}/${id}.png`,
				stagingObjectKey: `users/${ownerId}/staging/${id}.png`,
				mimeType: "image/png",
				expectedBytes: 60n,
				tokenHash: id,
				expiresAt: new Date(Date.now() + 60_000),
				multipartUploadId: null,
				limits: { maximumActiveSessions: 5, maximumReservedBytes: 100n },
			});
			const reference = () => ({
				ownerId,
				assetId: crypto.randomUUID(),
				bytes: 60,
				expiresAt: new Date(Date.now() + 60_000),
				maximumBytes: 100n,
			});
			const allowed = input(crypto.randomUUID());
			statements.length = 0;
			await createMediaUploadSessionTransaction(allowed, client);
			expect(statements.filter((q) => /^(WITH|SELECT|INSERT|UPDATE)/i.test(q.trim()))).toHaveLength(
				2,
			);
			expect(statements.filter((q) => q.includes("INSERT INTO media_upload_session"))).toHaveLength(
				1,
			);
			const capped = {
				...input(crypto.randomUUID()),
				limits: { maximumActiveSessions: 1, maximumReservedBytes: 100n },
			};
			await expect(createMediaUploadSessionTransaction(capped, client)).rejects.toThrow(
				"ACTIVE_UPLOAD_SESSION_LIMIT_EXCEEDED",
			);
			await expect(
				reserveTemporaryReference({ ...reference(), expiresAt: new Date(0) }, client),
			).rejects.toThrow("TEMPORARY_REFERENCE_EXPIRED");
			for (let n = 0; n < 5; n++) await reserveTemporaryReference(reference(), client);
			await expect(reserveTemporaryReference(reference(), client)).rejects.toThrow(
				"ACTIVE_UPLOAD_SESSION_LIMIT_EXCEEDED",
			);
			await client.storageUsageReservation.updateMany({
				where: { ownerId, referenceKey: { startsWith: TEMPORARY_REFERENCE_RESERVATION_PREFIX } },
				data: { status: "COMMITTED" },
			});
			await client.subscription.update({
				where: { id: subscriptionId },
				data: { currentPeriodEnd: new Date(Date.now() - 1) },
			});
			const rejected = input(crypto.randomUUID());
			await expect(createMediaUploadSessionTransaction(rejected, client)).rejects.toThrow(
				"STORAGE_QUOTA_EXCEEDED",
			);
			await expect(reserveTemporaryReference(reference(), client)).rejects.toThrow(
				"STORAGE_QUOTA_EXCEEDED",
			);
			await expect(
				reserveTemporaryReference({ ...reference(), maximumBytes: 0n }, client),
			).rejects.toThrow("MEDIA_STORAGE_QUOTA_INVALID");
			for (const denied of [capped, rejected]) {
				expect(await client.mediaAsset.findUnique({ where: { id: denied.assetId } })).toBeNull();
				expect(
					await client.mediaUploadSession.findUnique({ where: { id: denied.sessionId } }),
				).toBeNull();
				expect(
					await client.auditLog.findFirst({ where: { targetId: denied.sessionId } }),
				).toBeNull();
			}
			const usage = await client.storageUsageReservation.aggregate({
				where: { ownerId, status: { in: ["ACTIVE", "COMMITTED"] } },
				_sum: { bytes: true },
			});
			expect(usage._sum.bytes).toBe(1360n);
		});
	});

	it("serializes concurrent session creation so aggregate bytes never exceed quota", async () => {
		const suffix = crypto.randomUUID();
		const ownerId = `upload-quota-${suffix}`;
		const attempts = await Promise.allSettled(
			[1, 2].map((index) =>
				createMediaUploadSessionTransaction(
					{
						assetId: `asset_${index}_${suffix}`,
						sessionId: `session_${index}_${suffix}`,
						ownerType: "USER",
						ownerId,
						kind: "INPUT",
						objectKey: `users/${ownerId}/assets/asset_${index}_${suffix}/original.png`,
						stagingObjectKey: `users/${ownerId}/staging/session_${index}_${suffix}/nonce.png`,
						mimeType: "image/png",
						expectedBytes: 60n,
						tokenHash: `token_${index}_${suffix}`,
						expiresAt: new Date(Date.now() + 60_000),
						multipartUploadId: null,
						limits: { maximumActiveSessions: 5, maximumReservedBytes: 100n },
					},
					client,
				),
			),
		);
		expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
		expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
		const aggregate = await client.storageUsageReservation.aggregate({
			where: { ownerType: "USER", ownerId, status: "ACTIVE" },
			_sum: { bytes: true },
		});
		expect(aggregate._sum.bytes).toBe(60n);
	});
});
