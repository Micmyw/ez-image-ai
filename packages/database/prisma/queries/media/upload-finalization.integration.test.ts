import { randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { PrismaClient, type Prisma } from "../../generated/client";
import {
	claimMediaUploadSessionFinalizationTransaction,
	releaseInterruptedGuestUpload,
	completeMediaUploadSessionTransaction,
	createMediaUploadSessionTransaction,
	expirePendingMediaUploadSessions,
	failMediaUploadSessionFinalizationTransaction,
	MediaUploadSessionExpiredError,
	recordMediaUploadPromotionMultipartTransaction,
} from "./assets";
import { leaseVerificationAttempt } from "./verification-writes";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const createdFixtureIds: Array<{ assetId: string; sessionId: string }> = [];
// A global sweep must not consume live leases left by other suites.
const sweepAt = new Date("2025-01-01T00:00:00Z");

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

async function createUploadFixture(
	client: PrismaClient,
	overrides: { expiresAt?: Date; guest?: boolean; video?: boolean; direct?: string } = {},
) {
	const suffix = randomUUID();
	const ownerId = `upload-finalization-${suffix}`;
	const assetId = `asset_${suffix}`;
	const sessionId = `session_${suffix}`;
	const expiresAt = overrides.expiresAt ?? new Date(Date.now() + 60_000);
	const created = await createMediaUploadSessionTransaction(
		{
			assetId,
			sessionId,
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			verificationEngine: overrides.video ? "video-workflow-v1" : "legacy",
			objectKey: `users/${ownerId}/assets/${assetId}/original.png`,
			stagingObjectKey: `users/${ownerId}/staging/${sessionId}/nonce.png`,
			mimeType: "image/png",
			expectedBytes: 16n,
			tokenHash: `token-${suffix}`,
			expiresAt,
			multipartUploadId: null,
			limits: { maximumActiveSessions: 5, maximumReservedBytes: 1_000_000n },
			...(overrides.guest && {
				guest: {
					finalizationToken: overrides.direct ?? randomUUID(),
					capabilityVersion: "version",
					browserSubjectHash: "c".repeat(64),
					originHash: "b".repeat(64),
					expectedSha256: "a".repeat(64),
					deleteAfter: new Date(expiresAt.getTime() + 60_000),
				},
			}),
		},
		client,
	);
	createdFixtureIds.push({ assetId, sessionId });
	expect(created).toBe("CREATED");
	const session = await client.mediaUploadSession.findUniqueOrThrow({
		where: { id: sessionId },
		include: { asset: true },
	});
	expect(session.assetId).toBe(assetId);
	return { ownerId, session, asset: session.asset };
}

async function waitForAdvisoryLock(
	client: PrismaClient,
	classId: number,
	objectId: number,
): Promise<boolean> {
	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline) {
		const rows = await client.$queryRaw<Array<{ locked: boolean }>>`
			SELECT EXISTS (
				SELECT 1 FROM pg_locks
				WHERE locktype = 'advisory'
					AND classid = ${classId}::oid
					AND objid = ${objectId}::oid
					AND granted
			) AS locked`;
		if (rows[0]?.locked) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return false;
}

describe("media upload finalization PostgreSQL transactions", () => {
	let client: PrismaClient;
	const statements: string[] = [];
	const countStatements = () =>
		statements.filter((q) => /^(WITH|SELECT|INSERT|UPDATE)/i.test(q.trim())).length;

	beforeAll(() => {
		const db = new PrismaClient({
			adapter: new PrismaPg({ connectionString: safeTestDatabaseUrl() }),
			log: [{ emit: "event", level: "query" }],
		});
		db.$on("query", ({ query }) => statements.push(query));
		client = db;
	});

	afterAll(async () => client?.$disconnect());

	afterEach(async () => {
		const fixtures = createdFixtureIds.splice(0);
		if (fixtures.length === 0) return;
		const assetIds = fixtures.map(({ assetId }) => assetId);
		const sessionIds = fixtures.map(({ sessionId }) => sessionId);
		await client.$transaction([
			client.outboxEvent.deleteMany({ where: { aggregateId: { in: assetIds } } }),
			client.auditLog.deleteMany({
				where: { targetId: { in: [...assetIds, ...sessionIds] } },
			}),
			client.storageUsageReservation.deleteMany({
				where: { referenceKey: { in: sessionIds.map((id) => `media-upload:${id}`) } },
			}),
			client.mediaUploadSession.deleteMany({ where: { id: { in: sessionIds } } }),
			client.mediaAsset.deleteMany({ where: { id: { in: assetIds } } }),
		]);
	});

	it.each(["guest", "account", "video"])(
		"atomically seals a %s upload and replays only the original result",
		async (kind) => {
			const guest = kind === "guest";
			const video = kind === "video";
			statements.length = 0;
			const { ownerId, session, asset } = await createUploadFixture(client, { guest, video });
			const commit = statements.findIndex((q) => /^COMMIT/i.test(q.trim()));
			expect(commit).toBeGreaterThan(0);
			const creation = statements
				.slice(0, commit)
				.filter((q) => /^(WITH|SELECT|INSERT|UPDATE)/i.test(q.trim()));
			expect(creation).toHaveLength(2);
			expect(creation[0]).toContain("media_owner_storage_fence");
			expect(creation[1]).toContain("INSERT INTO storage_usage_reservation");
			expect(creation[1]).toContain("INSERT INTO media_asset");
			expect(creation[1]).toContain("INSERT INTO media_upload_session");
			expect(creation[1]).not.toContain("RETURNING *");
			expect(asset).toMatchObject({
				status: "UPLOADING",
				verificationEngine: video ? "video-workflow-v1" : "legacy",
				retentionClass: guest ? "GUEST_TRIAL" : "ACCOUNT",
				deleteAfter: guest ? expect.any(Date) : null,
				byteSize: 16n,
				updatedAt: expect.any(Date),
			});
			expect(session).toMatchObject({
				status: guest ? "FINALIZING" : "PENDING",
				expectedBytes: 16n,
				stagedTerminalizationToken: expect.any(String),
			});
			expect(
				await client.auditLog.findFirstOrThrow({
					where: { targetId: session.id, action: "MEDIA_UPLOAD_SESSION_CREATED" },
				}),
			).toMatchObject({
				actorUserId: ownerId,
				after: { assetId: asset.id, expectedBytes: "16", mimeType: "image/png" },
				metadata: guest
					? { guestBrowserIdentityVersion: 1, browserSubjectHash: "c".repeat(64) }
					: {},
			});
			const deadline = await client.outboxEvent.findUnique({
				where: { dedupeKey: `guest-media-deadline-cleanup:${asset.id}` },
			});
			if (guest) {
				expect(deadline?.availableAt).toEqual(asset.deleteAfter);
				expect(deadline?.payload).toEqual({ assetId: asset.id, objectKey: asset.objectKey });
			} else expect(deadline).toBeNull();
			statements.length = 0;
			const claim = guest
				? { outcome: "CLAIMED" as const, finalizationToken: session.finalizationToken! }
				: await claimMediaUploadSessionFinalizationTransaction(
						{ sessionId: session.id, ownerId },
						client,
					);
			if (claim.outcome !== "CLAIMED") throw new Error("Expected a fresh upload lease");
			expect(countStatements()).toBeLessThanOrEqual(guest ? 0 : 2);
			const input = {
				...(guest && { guestAssetId: asset.id }),
				sessionId: session.id,
				ownerId,
				checksum: "a".repeat(64),
				finalizationToken: claim.finalizationToken,
				storageEtag: "stored",
				storageVersionId: "v1",
			};
			statements.length = 0;
			const completed = await completeMediaUploadSessionTransaction(input, client);
			expect(countStatements()).toBeLessThanOrEqual(1);
			if (guest) expect(statements).toHaveLength(1);
			expect(completed).toMatchObject({
				id: asset.id,
				status: "VERIFYING",
				checksum: input.checksum,
				storageEtag: "stored",
				storageVersionId: "v1",
				verificationEngine: asset.verificationEngine,
			});
			await expect(
				completeMediaUploadSessionTransaction(
					{ ...input, checksum: "d".repeat(64), finalizationToken: "old" },
					client,
				),
			).resolves.toMatchObject({ id: asset.id, status: "VERIFYING", checksum: input.checksum });
			await expect(
				completeMediaUploadSessionTransaction({ ...input, ownerId: "other" }, client),
			).rejects.toThrow("not found for owner");
			const events = await client.outboxEvent.findMany({ where: { aggregateId: asset.id } });
			expect(events.filter((e) => e.eventType === "MEDIA_ASSET_VERIFY")).toHaveLength(
				video ? 0 : 1,
			);
			if (!video)
				expect(events.find((e) => e.eventType === "MEDIA_ASSET_VERIFY")).toMatchObject({
					payload: { ownerType: "USER", ownerId, assetId: asset.id },
				});
			const cleanup = events.filter((e) => e.eventType === "MEDIA_UPLOAD_CLEANUP");
			expect(cleanup).toHaveLength(guest ? 0 : 1);
			if (!guest) {
				expect(cleanup[0]).toMatchObject({
					payload: { assetId: asset.id, objectKey: session.stagingObjectKey },
				});
				expect(cleanup[0]!.availableAt.getTime() - completed.finalizedAt!.getTime()).toBe(600_000);
			}
			expect(
				await client.auditLog.count({
					where: { targetId: asset.id, action: "MEDIA_UPLOAD_COMPLETED" },
				}),
			).toBe(1);
			expect(
				await client.storageUsageReservation.findUniqueOrThrow({
					where: { referenceKey: `media-upload:${session.id}` },
				}),
			).toMatchObject({ status: "COMMITTED", bytes: 16n, ownerId });
		},
	);

	it.each([true, false])(
		"reuses only the exact server-sealed image identity (guest %s)",
		async (guest) => {
			const { ownerId, session, asset } = await createUploadFixture(client, { guest });
			const upload = guest
				? { outcome: "CLAIMED" as const, finalizationToken: session.finalizationToken! }
				: await claimMediaUploadSessionFinalizationTransaction(
						{ sessionId: session.id, ownerId },
						client,
					);
			if (upload.outcome !== "CLAIMED") throw new Error("Expected upload lease");
			const token = upload.finalizationToken;
			await completeMediaUploadSessionTransaction(
				{
					sessionId: session.id,
					ownerId,
					finalizationToken: token,
					checksum: "a".repeat(64),
					storageEtag: "original-etag",
					storageVersionId: "v1",
				},
				client,
			);
			const original = await client.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } });
			const claim = (data: Prisma.MediaAssetUpdateInput = {}) =>
				client.$transaction(async (tx) => {
					const current = await tx.mediaAsset.update({
						where: { id: asset.id },
						data: { verificationLeaseToken: null, verificationLeasedUntil: null, ...data },
					});
					return leaseVerificationAttempt(tx, current, {
						provider: "seeapi",
						ruleVersion: "rule",
						policyVersion: "policy",
						leaseToken: randomUUID(),
						leasedUntil: new Date(Date.now() + 30_000),
						deadlineAt: new Date(Date.now() + 60_000),
					});
				});
			await expect(claim()).resolves.toMatchObject({ sealedImage: true });
			await expect(claim()).resolves.toMatchObject({ sealedImage: true });
			for (const changed of [
				{ storageEtag: "other" },
				{ storageVersionId: "v2" },
				{ checksum: "b".repeat(64) },
				{ byteSize: 23n },
				{ objectKey: asset.objectKey + ".other" },
				{ mimeType: "image/jpeg" },
				{ finalizedAt: new Date(0) },
				{ ownerId: "other" },
				{ verificationGeneration: 2 },
			]) {
				await expect(
					claim({
						storageEtag: original.storageEtag,
						storageVersionId: original.storageVersionId,
						checksum: original.checksum,
						byteSize: original.byteSize,
						objectKey: original.objectKey,
						mimeType: original.mimeType,
						finalizedAt: original.finalizedAt,
						ownerId,
						verificationGeneration: 1,
						...changed,
					}),
				).resolves.toMatchObject({ sealedImage: false });
			}
		},
	);

	it("creates the direct write lease with storage admission and seals only the accepted digest", async () => {
		const token = randomUUID();
		const { ownerId, session, asset } = await createUploadFixture(client, {
			guest: true,
			direct: token,
		});
		expect(session).toMatchObject({
			status: "FINALIZING",
			finalizationToken: token,
			finalizationLeaseExpiresAt: expect.any(Date),
		});
		const input = {
			sessionId: session.id,
			guestAssetId: asset.id,
			ownerId,
			finalizationToken: token,
			checksum: "a".repeat(64),
		};
		await expect(
			completeMediaUploadSessionTransaction({ ...input, guestAssetId: "other" }, client),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		await expect(
			completeMediaUploadSessionTransaction({ ...input, checksum: "b".repeat(64) }, client),
		).rejects.toThrow("GUEST_UPLOAD_METADATA_MISMATCH");
		const sealed = await completeMediaUploadSessionTransaction(input, client);
		expect(sealed).toMatchObject({
			id: asset.id,
			reviewEventId: expect.any(String),
			status: "VERIFYING",
		});
		const events = await client.outboxEvent.findMany({ where: { aggregateId: asset.id } });
		expect(events.map((row) => row.eventType).sort()).toEqual([
			"MEDIA_ASSET_VERIFY",
			"MEDIA_OBJECT_DELETE",
		]);
		expect(events.find((event) => event.eventType === "MEDIA_ASSET_VERIFY")?.id).toEqual(
			"reviewEventId" in sealed ? sealed.reviewEventId : undefined,
		);
		expect(
			events.find((event) => event.eventType === "MEDIA_OBJECT_DELETE")?.payload,
		).not.toHaveProperty("cleanupObjectKeys");
	});

	it("rolls back the entire seal on an Outbox conflict", async () => {
		const token = randomUUID();
		const { ownerId, session, asset } = await createUploadFixture(client, {
			guest: true,
			direct: token,
		});
		await client.outboxEvent.create({
			data: {
				eventType: "MEDIA_ASSET_VERIFY",
				aggregateType: "MEDIA_ASSET",
				aggregateId: asset.id,
				dedupeKey: `media-asset-verify:${asset.id}:g1:poll`,
				payload: { assetId: asset.id },
			},
		});
		await expect(
			completeMediaUploadSessionTransaction(
				{
					sessionId: session.id,
					guestAssetId: asset.id,
					ownerId,
					finalizationToken: token,
					checksum: "a".repeat(64),
				},
				client,
			),
		).rejects.toThrow();
		expect(
			await client.mediaUploadSession.findUniqueOrThrow({ where: { id: session.id } }),
		).toMatchObject({ status: "FINALIZING", finalizationToken: token });
		expect(await client.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
			status: "UPLOADING",
			checksum: null,
		});
		expect(
			await client.storageUsageReservation.findUniqueOrThrow({
				where: { referenceKey: `media-upload:${session.id}` },
			}),
		).toMatchObject({ status: "ACTIVE" });
		expect(
			await client.auditLog.count({
				where: { targetId: asset.id, action: "MEDIA_UPLOAD_COMPLETED" },
			}),
		).toBe(0);
	});

	it.each([
		{ bytes: 15n },
		{ status: "RELEASED" as const },
		{ ownerId: "wrong" },
		{ expiresAt: new Date(1) },
	])("keeps a guest upload unsealed on invalid reservation %o", async (data) => {
		const { ownerId, session, asset } = await createUploadFixture(client, { guest: true });
		await client.storageUsageReservation.update({
			where: { referenceKey: `media-upload:${session.id}` },
			data,
		});
		await expect(
			completeMediaUploadSessionTransaction(
				{
					sessionId: session.id,
					guestAssetId: asset.id,
					ownerId,
					finalizationToken: session.finalizationToken!,
					checksum: "a".repeat(64),
				},
				client,
			),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		expect(
			await client.mediaUploadSession.findUniqueOrThrow({ where: { id: session.id } }),
		).toMatchObject({ status: "FINALIZING", completedAt: null });
		expect(await client.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
			status: "UPLOADING",
			checksum: null,
		});
		expect(
			await client.auditLog.count({
				where: { targetId: asset.id, action: "MEDIA_UPLOAD_COMPLETED" },
			}),
		).toBe(0);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: asset.id, eventType: "MEDIA_ASSET_VERIFY" },
			}),
		).toBe(0);
	});

	it("distinguishes an expired guest upload from a lost write lease before and after cleanup", async () => {
		const { ownerId, session, asset } = await createUploadFixture(client, { guest: true });
		const input = {
			ownerId,
			sessionId: session.id,
			guestAssetId: asset.id,
			finalizationToken: session.finalizationToken!,
			checksum: "a".repeat(64),
			now: session.expiresAt,
		};
		await expect(completeMediaUploadSessionTransaction(input, client)).rejects.toBeInstanceOf(
			MediaUploadSessionExpiredError,
		);
		await releaseInterruptedGuestUpload(input, client);
		const expired = { sessionId: session.id, ownerId, now: input.now };
		expect(await expirePendingMediaUploadSessions(expired, client)).toBe(1);
		await expect(completeMediaUploadSessionTransaction(input, client)).rejects.toBeInstanceOf(
			MediaUploadSessionExpiredError,
		);
		await expect(
			claimMediaUploadSessionFinalizationTransaction(
				{
					...expired,
					guestUpload: {
						assetId: asset.id,
						ownerId,
						stagingObjectKey: session.stagingObjectKey!,
						expectedBytes: 16,
						contentType: asset.mimeType,
						expectedSha256: input.checksum,
						capabilityVersion: "version",
					},
				},
				client,
			),
		).rejects.toBeInstanceOf(MediaUploadSessionExpiredError);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: asset.id, eventType: "MEDIA_ASSET_VERIFY" },
			}),
		).toBe(0);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: asset.id, eventType: "MEDIA_UPLOAD_CLEANUP" },
			}),
		).toBe(1);
	});

	it("dispatches one review when identical guest seals race", async () => {
		const { ownerId, session, asset } = await createUploadFixture(client, { guest: true });
		const complete = () =>
			completeMediaUploadSessionTransaction(
				{
					ownerId,
					sessionId: session.id,
					guestAssetId: asset.id,
					finalizationToken: session.finalizationToken!,
					checksum: "a".repeat(64),
				},
				client,
			);
		const completions = await Promise.all(Array.from({ length: 8 }, complete));
		expect(
			completions.every((result) => result.id === asset.id && result.checksum === "a".repeat(64)),
		).toBe(true);
		expect(
			completions.filter((result) => "reviewEventId" in result && result.reviewEventId),
		).toHaveLength(1);
		expect(
			await client.auditLog.count({
				where: { targetId: asset.id, action: "MEDIA_UPLOAD_COMPLETED" },
			}),
		).toBe(1);
	});

	it("commits one identity under concurrent completions with different checksums", async () => {
		const { ownerId, session, asset } = await createUploadFixture(client);
		const claim = await claimMediaUploadSessionFinalizationTransaction(
			{ sessionId: session.id, ownerId },
			client,
		);
		if (claim.outcome !== "CLAIMED") throw new Error("Missing lease");
		const sealed = await Promise.all(
			["a", "b"].map((c) =>
				completeMediaUploadSessionTransaction(
					{
						sessionId: session.id,
						ownerId,
						finalizationToken: claim.finalizationToken,
						checksum: c.repeat(64),
					},
					client,
				),
			),
		);
		expect(sealed[0]!.checksum).toEqual(sealed[1]!.checksum);
		expect(sealed.filter((row) => "reviewEventId" in row && row.reviewEventId)).toHaveLength(1);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: asset.id, eventType: "MEDIA_ASSET_VERIFY" },
			}),
		).toBe(1);
		expect(
			await client.auditLog.count({
				where: { targetId: asset.id, action: "MEDIA_UPLOAD_COMPLETED" },
			}),
		).toBe(1);
	});

	it.each(["complete", "reserve", "fail"])(
		"checks lease expiry after a row-lock wait on %s",
		async (operation) => {
			const token = randomUUID();
			const { ownerId, session, asset } = await createUploadFixture(client, {
				guest: true,
				direct: token,
			});
			await client.$executeRaw`UPDATE media_upload_session SET "finalizationLeaseExpiresAt"=clock_timestamp()+interval '450 milliseconds' WHERE id=${session.id}`;
			let attempt!: Promise<unknown>;
			await client.$transaction(async (tx) => {
				if (operation === "reserve")
					await tx.$queryRaw`SELECT id FROM storage_usage_reservation WHERE "referenceKey"=${`media-upload:${session.id}`} FOR UPDATE`;
				else
					await tx.$queryRaw`SELECT id FROM media_upload_session WHERE id=${session.id} FOR UPDATE`;
				const input = { sessionId: session.id, ownerId, finalizationToken: token };
				attempt =
					operation !== "fail"
						? completeMediaUploadSessionTransaction(
								{ ...input, guestAssetId: asset.id, checksum: "a".repeat(64) },
								client,
							)
						: failMediaUploadSessionFinalizationTransaction(
								{ ...input, reason: "invalid" },
								client,
							);
				await tx.$executeRaw`SELECT pg_sleep(0.65)`;
			});
			await expect(attempt).rejects.toThrow(operation !== "fail" ? "lease expired" : "not owned");
			expect(
				await client.outboxEvent.count({
					where: { aggregateId: asset.id, eventType: "MEDIA_UPLOAD_CLEANUP" },
				}),
			).toBe(0);
			expect(await client.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
				status: "UPLOADING",
			});
		},
	);

	it("does not issue a fresh write lease when the upload expires while waiting for its row", async () => {
		const { session, asset, ownerId } = await createUploadFixture(client);
		await client.$executeRaw`UPDATE media_upload_session SET "expiresAt"=clock_timestamp()+interval '450 milliseconds' WHERE id=${session.id}`;
		let attempt!: ReturnType<typeof claimMediaUploadSessionFinalizationTransaction>;
		await client.$transaction(async (tx) => {
			await tx.$queryRaw`SELECT id FROM media_upload_session WHERE id=${session.id} FOR UPDATE`;
			attempt = claimMediaUploadSessionFinalizationTransaction(
				{ sessionId: session.id, ownerId },
				client,
			);
			await tx.$executeRaw`SELECT pg_sleep(0.65)`;
		});
		await expect(attempt).rejects.toThrow(/expired/i);
		expect(
			await client.mediaUploadSession.findUniqueOrThrow({ where: { id: session.id } }),
		).toMatchObject({ status: "EXPIRED", finalizationToken: null });
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: asset.id, eventType: "MEDIA_UPLOAD_CLEANUP" },
			}),
		).toBe(1);
	});

	it("binds a guest read to its real lease even when a timed-out upload reopens as pending", async () => {
		const { ownerId, session, asset } = await createUploadFixture(client, { guest: true });
		await expect(
			claimMediaUploadSessionFinalizationTransaction({ sessionId: session.id, ownerId }, client),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		await releaseInterruptedGuestUpload(
			{ ownerId, sessionId: session.id, finalizationToken: session.finalizationToken! },
			client,
		);
		const guestUpload = {
			ownerId,
			assetId: asset.id,
			stagingObjectKey: session.stagingObjectKey!,
			expectedSha256: "a".repeat(64),
			expectedBytes: 16,
			contentType: "image/png",
			capabilityVersion: "version",
		};
		const input = { ownerId, sessionId: session.id, guestUpload, leaseDurationMs: 1000 };
		await expect(
			claimMediaUploadSessionFinalizationTransaction(
				{
					...input,
					guestUpload: { ...guestUpload, assetId: "another-asset" },
				},
				client,
			),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		await expect(
			claimMediaUploadSessionFinalizationTransaction(input, client),
		).resolves.toMatchObject({ outcome: "IN_PROGRESS" });
		const now = new Date(Date.now() + 2_100);
		const claim = await claimMediaUploadSessionFinalizationTransaction({ ...input, now }, client);
		if (claim.outcome !== "CLAIMED") throw new Error("Missing guest lease");
		await expect(
			claimMediaUploadSessionFinalizationTransaction({ ...input, now }, client),
		).resolves.toMatchObject({ outcome: "IN_PROGRESS" });
		const recoveryTime = new Date(now.getTime() + 1500);
		await expirePendingMediaUploadSessions(
			{ ownerId, sessionId: session.id, now: recoveryTime },
			client,
		);
		const recovery = await claimMediaUploadSessionFinalizationTransaction(
			{ ...input, now: recoveryTime },
			client,
		);
		if (recovery.outcome !== "CLAIMED") throw new Error("Missing recovery lease");
		const complete = (finalizationToken: string) =>
			completeMediaUploadSessionTransaction(
				{
					ownerId,
					sessionId: session.id,
					checksum: guestUpload.expectedSha256,
					finalizationToken,
					now: recoveryTime,
				},
				client,
			);
		await expect(complete(claim.finalizationToken)).rejects.toThrow(
			"not finalizing with this token",
		);
		await expect(complete(recovery.finalizationToken)).resolves.toMatchObject({
			id: asset.id,
			status: "VERIFYING",
			checksum: guestUpload.expectedSha256,
			finalizedAt: expect.any(Date),
		});
		await expect(
			client.outboxEvent.count({
				where: { aggregateId: asset.id, eventType: "MEDIA_ASSET_VERIFY" },
			}),
		).resolves.toBe(1);
	});

	it("gives one concurrent claimant the lease and keeps the other claimant out of promotion", async () => {
		const fixture = await createUploadFixture(client);
		const suffix = randomUUID().replaceAll("-", "");
		const functionName = `test_hold_upload_finalization_${suffix}`;
		const triggerName = `test_hold_upload_finalization_claim_${suffix}`;
		const lockClassId = 214_732;
		const lockObjectId = Math.floor(Math.random() * 1_000_000) + 1;
		await client.$executeRawUnsafe(`
			CREATE OR REPLACE FUNCTION ${functionName}() RETURNS trigger AS $$
			BEGIN
				IF NEW."id" = '${fixture.session.id}'
					AND OLD."status" = 'PENDING'
					AND NEW."status" = 'FINALIZING' THEN
					PERFORM pg_advisory_xact_lock(${lockClassId}, ${lockObjectId});
					PERFORM pg_sleep(0.5);
				END IF;
				RETURN NEW;
			END;
			$$ LANGUAGE plpgsql;
			CREATE TRIGGER ${triggerName}
			BEFORE UPDATE ON "media_upload_session"
			FOR EACH ROW EXECUTE FUNCTION ${functionName}();
		`);
		try {
			const firstClaim = claimMediaUploadSessionFinalizationTransaction(
				{ sessionId: fixture.session.id, ownerId: fixture.ownerId },
				client,
			);
			expect(await waitForAdvisoryLock(client, lockClassId, lockObjectId)).toBe(true);
			const secondClaim = claimMediaUploadSessionFinalizationTransaction(
				{ sessionId: fixture.session.id, ownerId: fixture.ownerId },
				client,
			);
			const [first, second] = await Promise.all([firstClaim, secondClaim]);
			const claims = [first, second];
			const winner = claims.find((claim) => claim.outcome === "CLAIMED");
			expect(winner).toMatchObject({ outcome: "CLAIMED", finalizationToken: expect.any(String) });
			expect(claims.filter((claim) => claim.outcome === "IN_PROGRESS")).toHaveLength(1);
			const session = await client.mediaUploadSession.findUniqueOrThrow({
				where: { id: fixture.session.id },
			});
			expect(session).toMatchObject({
				status: "FINALIZING",
				finalizationToken: winner?.outcome === "CLAIMED" ? winner.finalizationToken : undefined,
				finalizationLeaseExpiresAt: expect.any(Date),
			});
		} finally {
			await client.$executeRawUnsafe(`
				DROP TRIGGER IF EXISTS ${triggerName} ON "media_upload_session";
				DROP FUNCTION IF EXISTS ${functionName}();
			`);
		}
	});

	it("consumes only a live failure lease and keeps quota until delayed cleanup", async () => {
		const { session, asset, ownerId } = await createUploadFixture(client, { guest: true });
		const input = {
			sessionId: session.id,
			ownerId,
			finalizationToken: session.finalizationToken!,
			reason: "UPLOAD_FINALIZATION_VALIDATION_FAILED",
			now: new Date(),
		};
		for (const patch of [
			{ ownerId: "other" },
			{ finalizationToken: "stale" },
			{ now: session.finalizationLeaseExpiresAt! },
		])
			await expect(
				failMediaUploadSessionFinalizationTransaction({ ...input, ...patch }, client),
			).rejects.toThrow(/not owned/);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: asset.id, eventType: "MEDIA_UPLOAD_CLEANUP" },
			}),
		).toBe(0);
		statements.length = 0;
		await expect(failMediaUploadSessionFinalizationTransaction(input, client)).resolves.toEqual({
			id: asset.id,
			status: "DELETED",
		});
		expect(countStatements()).toBe(1);
		await expect(failMediaUploadSessionFinalizationTransaction(input, client)).rejects.toThrow(
			/not owned/,
		);
		expect(
			await client.mediaUploadSession.findUniqueOrThrow({ where: { id: session.id } }),
		).toMatchObject({
			status: "ABORTED",
			finalizationToken: null,
			finalizationLeaseExpiresAt: null,
			stagedTerminalizationToken: null,
		});
		expect(
			await client.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `media-upload-finalization-failure-cleanup:${session.id}` },
			}),
		).toMatchObject({
			availableAt: new Date(input.now.getTime() + 600_000),
			payload: {
				uploadSessionId: session.id,
				reservationStatus: "RELEASED",
				assetId: asset.id,
				objectKey: session.stagingObjectKey,
				cleanupObjectKeys: [asset.objectKey],
				promotionObjectKey: asset.objectKey,
			},
		});
		expect(
			await client.storageUsageReservation.findUniqueOrThrow({
				where: { referenceKey: `media-upload:${session.id}` },
			}),
		).toMatchObject({ status: "ACTIVE" });
		expect(
			await client.auditLog.findMany({
				where: { targetId: session.id, action: "MEDIA_UPLOAD_REJECTED" },
			}),
		).toMatchObject([
			{ actorUserId: ownerId, metadata: { assetId: asset.id, reason: input.reason } },
		]);
	});

	it("locks a disjoint batch, skips active writers and leaves video for its own workflow", async () => {
		const create = (video = false) => createUploadFixture(client, { expiresAt: sweepAt, video });
		const [locked, ready, video, active] = await Promise.all([
			create(),
			create(),
			create(true),
			create(),
		]);
		await client.mediaUploadSession.update({
			where: { id: active.session.id },
			data: {
				status: "FINALIZING",
				finalizationToken: randomUUID(),
				finalizationLeaseExpiresAt: new Date(sweepAt.getTime() + 1),
			},
		});
		const sweep = () => expirePendingMediaUploadSessions({ now: sweepAt, limit: 10 }, client);
		await client.$transaction(async (tx) => {
			await tx.$queryRaw`SELECT id FROM media_upload_session WHERE id=${locked.session.id} FOR UPDATE`;
			const counts = await Promise.all([sweep(), sweep()]);
			expect(counts.sort((a, b) => a - b)).toEqual([0, 1]);
			expect(
				await tx.mediaUploadSession.findUniqueOrThrow({ where: { id: locked.session.id } }),
			).toMatchObject({ status: "PENDING" });
		});
		expect(await sweep()).toBe(1);
		expect(await sweep()).toBe(0);
		for (const { session, asset } of [locked, ready]) {
			expect(
				await client.mediaUploadSession.findUniqueOrThrow({ where: { id: session.id } }),
			).toMatchObject({ status: "EXPIRED", stagedTerminalizationToken: null });
			expect(
				await client.auditLog.count({
					where: { targetId: session.id, action: "MEDIA_UPLOAD_EXPIRED" },
				}),
			).toBe(1);
			expect(
				await client.outboxEvent.count({
					where: { aggregateId: asset.id, eventType: "MEDIA_UPLOAD_CLEANUP" },
				}),
			).toBe(1);
			expect(
				await client.storageUsageReservation.findUniqueOrThrow({
					where: { referenceKey: `media-upload:${session.id}` },
				}),
			).toMatchObject({ status: "ACTIVE" });
		}
		expect(
			await client.mediaUploadSession.findUniqueOrThrow({ where: { id: active.session.id } }),
		).toMatchObject({ status: "FINALIZING" });
		expect(
			await client.mediaUploadSession.findUniqueOrThrow({ where: { id: video.session.id } }),
		).toMatchObject({ status: "PENDING" });
	});

	it("expires an exact-boundary multipart claim once with its original staging and final keys", async () => {
		const { asset, session, ownerId } = await createUploadFixture(client, {
			expiresAt: sweepAt,
			video: true,
		});
		await client.mediaUploadSession.update({
			where: { id: session.id },
			data: { multipartUploadId: "multipart-1" },
		});
		const input = { sessionId: session.id, ownerId, now: sweepAt };
		expect(await expirePendingMediaUploadSessions({ ...input, ownerId: "other" }, client)).toBe(0);
		await expect(claimMediaUploadSessionFinalizationTransaction(input, client)).rejects.toThrow(
			MediaUploadSessionExpiredError,
		);
		expect(await expirePendingMediaUploadSessions(input, client)).toBe(0);
		expect(
			await client.outboxEvent.findMany({
				where: { aggregateId: asset.id, eventType: "MEDIA_UPLOAD_CLEANUP" },
			}),
		).toMatchObject([
			{
				availableAt: new Date(sweepAt.getTime() + 600_000),
				payload: {
					assetId: asset.id,
					objectKey: session.stagingObjectKey,
					cleanupObjectKeys: [asset.objectKey],
					promotionObjectKey: asset.objectKey,
					multipartUploadId: "multipart-1",
					uploadSessionId: session.id,
					reservationStatus: "EXPIRED",
				},
			},
		]);
	});

	it("rolls back a conflicted batch with no orphan audit or cleanup, then recovers the same uploads", async () => {
		const [first, second] = await Promise.all(
			[1, 2].map(() => createUploadFixture(client, { expiresAt: sweepAt })),
		);
		const dedupeKey = `media-upload-staging-expire-cleanup:${first.session.id}`;
		await client.outboxEvent.create({
			data: {
				aggregateId: first.asset.id,
				eventType: "MEDIA_UPLOAD_CLEANUP",
				aggregateType: "MEDIA_ASSET",
				dedupeKey,
				payload: { assetId: first.asset.id },
			},
		});
		const sweep = () => expirePendingMediaUploadSessions({ now: sweepAt, limit: 10 }, client);
		await expect(sweep()).rejects.toThrow();
		expect(
			await client.auditLog.count({
				where: {
					targetId: { in: [first.session.id, second.session.id] },
					action: "MEDIA_UPLOAD_EXPIRED",
				},
			}),
		).toBe(0);
		expect(await client.outboxEvent.count({ where: { aggregateId: second.asset.id } })).toBe(0);
		await client.outboxEvent.delete({ where: { dedupeKey } });
		expect(await sweep()).toBe(2);
	});

	it("prioritizes an expired finalization lease over an expired upload backlog", async () => {
		const fixture = await createUploadFixture(client, {
			expiresAt: new Date(sweepAt.getTime() + 60_000),
		});
		await client.mediaUploadSession.update({
			where: { id: fixture.session.id },
			data: {
				status: "FINALIZING",
				finalizationToken: `expired-${randomUUID()}`,
				finalizationLeaseExpiresAt: new Date(sweepAt.getTime() - 1_000),
				finalizationParts: [{ partNumber: 1, etag: "persisted" }],
			},
		});
		for (let index = 0; index < 10; index += 1) {
			await createUploadFixture(client, {
				expiresAt: new Date(sweepAt.getTime() - 60_000 - index),
			});
		}

		statements.length = 0;
		await expect(
			expirePendingMediaUploadSessions({ now: sweepAt, limit: 10 }, client),
		).resolves.toBe(10);
		expect(countStatements()).toBe(1);
		await expect(
			client.mediaUploadSession.findUniqueOrThrow({ where: { id: fixture.session.id } }),
		).resolves.toMatchObject({
			status: "PENDING",
			finalizationToken: null,
			finalizationLeaseExpiresAt: null,
			finalizationParts: [{ partNumber: 1, etag: "persisted" }],
		});
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: fixture.asset.id, eventType: "MEDIA_UPLOAD_CLEANUP" },
			}),
		).toBe(0);
		await expect(
			claimMediaUploadSessionFinalizationTransaction(
				{ sessionId: fixture.session.id, ownerId: fixture.ownerId, now: sweepAt },
				client,
			),
		).resolves.toMatchObject({ outcome: "CLAIMED", finalizationToken: expect.any(String) });
	});

	it("expires an abandoned finalization lease and queues cleanup for staged and final keys", async () => {
		const fixture = await createUploadFixture(client, {
			expiresAt: new Date(sweepAt.getTime() - 60_000),
		});
		await client.mediaUploadSession.update({
			where: { id: fixture.session.id },
			data: {
				status: "FINALIZING",
				finalizationToken: `expired-${randomUUID()}`,
				finalizationLeaseExpiresAt: new Date(sweepAt.getTime() - 1_000),
				finalizationParts: [{ partNumber: 1, etag: "persisted" }],
			},
		});

		await expect(
			expirePendingMediaUploadSessions({ now: sweepAt, limit: 10 }, client),
		).resolves.toBeGreaterThanOrEqual(1);
		await expect(
			client.mediaUploadSession.findUniqueOrThrow({ where: { id: fixture.session.id } }),
		).resolves.toMatchObject({
			status: "EXPIRED",
			finalizationToken: null,
			finalizationLeaseExpiresAt: null,
			finalizationParts: [{ partNumber: 1, etag: "persisted" }],
		});
		await expect(
			client.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `media-upload-staging-expire-cleanup:${fixture.session.id}` },
			}),
		).resolves.toMatchObject({
			availableAt: new Date(sweepAt.getTime() + 10 * 60 * 1_000),
			payload: {
				assetId: fixture.asset.id,
				objectKey: fixture.session.stagingObjectKey,
				cleanupObjectKeys: [fixture.asset.objectKey],
				uploadSessionId: fixture.session.id,
				reservationStatus: "EXPIRED",
			},
		});
	});

	it("commits expired-finalization cleanup before rejecting a stale client retry", async () => {
		const fixture = await createUploadFixture(client, { expiresAt: new Date(Date.now() - 60_000) });
		await client.mediaUploadSession.update({
			where: { id: fixture.session.id },
			data: {
				status: "FINALIZING",
				finalizationToken: `expired-${randomUUID()}`,
				finalizationLeaseExpiresAt: new Date(Date.now() - 1_000),
			},
		});
		const retriedAt = new Date();

		await expect(
			claimMediaUploadSessionFinalizationTransaction(
				{ sessionId: fixture.session.id, ownerId: fixture.ownerId, now: retriedAt },
				client,
			),
		).rejects.toBeInstanceOf(MediaUploadSessionExpiredError);
		await expect(
			client.mediaUploadSession.findUniqueOrThrow({ where: { id: fixture.session.id } }),
		).resolves.toMatchObject({ status: "EXPIRED", finalizationToken: null });
		await expect(
			client.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `media-upload-staging-expire-cleanup:${fixture.session.id}` },
			}),
		).resolves.toMatchObject({
			payload: expect.objectContaining({
				objectKey: fixture.session.stagingObjectKey,
				cleanupObjectKeys: [fixture.asset.objectKey],
				uploadSessionId: fixture.session.id,
				reservationStatus: "EXPIRED",
			}),
		});
	});

	it("completes an active lease after the original upload URL expires and queues delayed staging cleanup", async () => {
		const fixture = await createUploadFixture(client);
		const claim = await claimMediaUploadSessionFinalizationTransaction(
			{ sessionId: fixture.session.id, ownerId: fixture.ownerId },
			client,
		);
		if (claim.outcome !== "CLAIMED")
			throw new Error("Expected the fixture claimant to acquire a lease");
		const completedAt = new Date();
		const expiredUploadUrlAt = new Date(completedAt.getTime() - 1_000);
		await client.mediaUploadSession.update({
			where: { id: fixture.session.id },
			data: { expiresAt: expiredUploadUrlAt },
		});

		await expect(
			completeMediaUploadSessionTransaction(
				{
					sessionId: fixture.session.id,
					ownerId: fixture.ownerId,
					checksum: "a".repeat(64),
					finalizationToken: claim.finalizationToken,
					now: completedAt,
				},
				client,
			),
		).resolves.toMatchObject({ id: fixture.asset.id, status: "VERIFYING" });
		await expect(
			client.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `media-upload-staging-expire-cleanup:${fixture.session.id}` },
			}),
		).resolves.toMatchObject({
			availableAt: new Date(completedAt.getTime() + 10 * 60 * 1_000),
			payload: expect.objectContaining({ objectKey: fixture.session.stagingObjectKey }),
		});
	});

	it("persists a final promotion multipart under its lease and clears it only at matching completion", async () => {
		const fixture = await createUploadFixture(client);
		const claim = await claimMediaUploadSessionFinalizationTransaction(
			{ sessionId: fixture.session.id, ownerId: fixture.ownerId },
			client,
		);
		if (claim.outcome !== "CLAIMED")
			throw new Error("Expected the fixture claimant to acquire a lease");
		const promotion = {
			multipartUploadId: `promotion-${randomUUID()}`,
			promotionToken: `promotion-token-${randomUUID()}`,
		};

		await expect(
			recordMediaUploadPromotionMultipartTransaction(
				{
					sessionId: fixture.session.id,
					ownerId: fixture.ownerId,
					finalizationToken: claim.finalizationToken,
					...promotion,
				},
				client,
			),
		).resolves.toMatchObject(promotion);

		await expect(
			completeMediaUploadSessionTransaction(
				{
					sessionId: fixture.session.id,
					ownerId: fixture.ownerId,
					checksum: "a".repeat(64),
					finalizationToken: claim.finalizationToken,
				},
				client,
			),
		).rejects.toThrow(/promotion multipart/i);

		await expect(
			completeMediaUploadSessionTransaction(
				{
					sessionId: fixture.session.id,
					ownerId: fixture.ownerId,
					checksum: "a".repeat(64),
					finalizationToken: claim.finalizationToken,
					promotion,
				},
				client,
			),
		).resolves.toMatchObject({ id: fixture.asset.id, status: "VERIFYING" });
		await expect(
			client.mediaUploadSession.findUniqueOrThrow({ where: { id: fixture.session.id } }),
		).resolves.toMatchObject({
			status: "COMPLETED",
			promotionMultipartUploadId: null,
			promotionToken: null,
		});
	});

	it("queues an exact final promotion abort before reclaiming an expired finalization lease", async () => {
		const fixture = await createUploadFixture(client, { expiresAt: new Date(Date.now() + 60_000) });
		const claimedAt = new Date();
		const claim = await claimMediaUploadSessionFinalizationTransaction(
			{
				sessionId: fixture.session.id,
				ownerId: fixture.ownerId,
				now: claimedAt,
				leaseDurationMs: 1_000,
			},
			client,
		);
		if (claim.outcome !== "CLAIMED")
			throw new Error("Expected the fixture claimant to acquire a lease");
		const promotion = {
			multipartUploadId: `promotion-${randomUUID()}`,
			promotionToken: `promotion-token-${randomUUID()}`,
		};
		await recordMediaUploadPromotionMultipartTransaction(
			{
				sessionId: fixture.session.id,
				ownerId: fixture.ownerId,
				finalizationToken: claim.finalizationToken,
				...promotion,
				now: new Date(claimedAt.getTime() + 100),
			},
			client,
		);

		const reclaimed = await claimMediaUploadSessionFinalizationTransaction(
			{
				sessionId: fixture.session.id,
				ownerId: fixture.ownerId,
				now: new Date(claimedAt.getTime() + 2_000),
			},
			client,
		);
		expect(reclaimed).toMatchObject({ outcome: "CLAIMED", promotionMultipartUploadId: null });
		await expect(
			client.outboxEvent.findUniqueOrThrow({
				where: {
					dedupeKey: `media-upload-promotion-abort:${fixture.session.id}:${promotion.promotionToken}`,
				},
			}),
		).resolves.toMatchObject({
			payload: {
				assetId: fixture.asset.id,
				objectKey: fixture.asset.objectKey,
				multipartUploadId: promotion.multipartUploadId,
				promotionAbortOnly: true,
			},
		});
	});

	it("sweeps a pre-fence FINALIZING staged row that has no terminalization token", async () => {
		const fixture = await createUploadFixture(client, {
			expiresAt: new Date(sweepAt.getTime() - 60_000),
		});
		await client.$executeRaw`
			UPDATE "media_upload_session"
			SET
				"status" = 'FINALIZING',
				"finalizationToken" = ${`legacy-finalization-${randomUUID()}`},
				"finalizationLeaseExpiresAt" = ${new Date(sweepAt.getTime() - 1_000)},
				"stagedTerminalizationToken" = NULL
			WHERE "id" = ${fixture.session.id}`;

		await expect(
			expirePendingMediaUploadSessions({ now: sweepAt, limit: 10 }, client),
		).resolves.toBeGreaterThanOrEqual(1);
		await expect(
			client.mediaUploadSession.findUniqueOrThrow({ where: { id: fixture.session.id } }),
		).resolves.toMatchObject({
			status: "EXPIRED",
			stagedTerminalizationToken: null,
		});
		await expect(
			client.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `media-upload-staging-expire-cleanup:${fixture.session.id}` },
			}),
		).resolves.toMatchObject({
			payload: expect.objectContaining({
				assetId: fixture.asset.id,
				uploadSessionId: fixture.session.id,
				reservationStatus: "EXPIRED",
			}),
		});
	});

	it.each(["COMPLETED", "ABORTED", "EXPIRED"] as const)(
		"rejects a legacy staged PENDING writer that tries to transition directly to %s",
		async (status) => {
			const fixture = await createUploadFixture(client);

			await expect(
				client.mediaUploadSession.update({
					where: { id: fixture.session.id },
					data: { status },
				}),
			).rejects.toThrow(/MEDIA_UPLOAD_STAGED_TERMINALIZATION_TOKEN_REQUIRED/);
		},
	);
});
