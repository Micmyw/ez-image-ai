import { describe, expect, it, vi } from "vitest";

import { Prisma } from "#prisma-runtime-client";

vi.mock("../../client", () => ({
	getDatabaseClient: () => {
		throw new Error("explicit client required");
	},
}));

import {
	claimMediaUploadSessionFinalizationTransaction,
	completeMediaUploadSessionTransaction,
	createMediaUploadSessionTransaction,
	failMediaUploadSessionFinalizationTransaction,
	markMediaAssetDeletedTransaction,
	renewMediaUploadSessionFinalizationLeaseTransaction,
} from "./assets";

function transactionClient(overrides: Record<string, unknown> = {}) {
	const tx = {
		mediaAsset: {
			create: vi.fn(async ({ data }) => ({ ...data, status: "UPLOADING" })),
			findFirst: vi.fn(async () => ({
				id: "asset_1",
				ownerType: "USER",
				ownerId: "user_1",
				objectKey: "users/user_1/assets/asset_1/original.mp4",
				status: "READY",
				deletedAt: null,
			})),
			update: vi.fn(async ({ data }) => ({ id: "asset_1", verificationEngine: "legacy", ...data })),
		},
		mediaUploadSession: {
			create: vi.fn(async ({ data }) => ({ ...data, status: "PENDING" })),
			count: vi.fn(async () => 0),
			findFirst: vi.fn(
				async (): Promise<Record<string, unknown>> => ({
					id: "session_1",
					status: "PENDING",
					expiresAt: new Date("2026-08-14T00:00:00Z"),
					assetId: "asset_1",
					multipartUploadId: null as string | null,
					stagingObjectKey: "users/user_1/staging/session_1/nonce.png",
					stagedTerminalizationToken: "staged-terminalization-token",
					finalizationToken: null,
					finalizationLeaseExpiresAt: null,
					finalizationParts: null,
					asset: {
						id: "asset_1",
						ownerType: "USER",
						ownerId: "user_1",
						status: "UPLOADING",
						objectKey: "users/user_1/assets/asset_1/original.mp4",
						mimeType: "video/mp4",
					},
				}),
			),
			update: vi.fn(async ({ data }) => ({ id: "session_1", ...data })),
			updateMany: vi.fn(async (_input: { data?: Record<string, unknown> }) => ({ count: 1 })),
		},
		generationJobAsset: {
			findFirst: vi.fn(async () => null),
		},
		storageUsageReservation: {
			create: vi.fn(async ({ data }) => ({ id: "reservation_1", ...data })),
			aggregate: vi.fn(async () => ({ _sum: { bytes: 100n } })),
			updateMany: vi.fn(async () => ({ count: 1 })),
		},
		$executeRaw: vi.fn(async (_sql: TemplateStringsArray, ..._args: unknown[]) => 1),
		$queryRaw: vi.fn(
			async (
				sql: TemplateStringsArray,
				..._values: unknown[]
			): Promise<Record<string, unknown>[]> => {
				if (sql[0]?.includes('AS "assetStatus"')) {
					const session = await tx.mediaUploadSession.findFirst();
					const asset = session.asset as Record<string, unknown>;
					return [{ ...asset, ...session, assetStatus: asset.status }];
				}
				if (sql[0]?.includes("WITH locked")) return [];
				return [{ now: new Date("2026-08-13T00:00:00Z"), pending: 1, reserved: 100n }];
			},
		),
		outboxEvent: { create: vi.fn(async ({ data }) => data) },
		auditLog: { create: vi.fn(async ({ data }) => data) },
		...overrides,
	};
	return {
		tx,
		client: {
			$transaction: vi.fn(async (operation: (value: typeof tx) => Promise<unknown>) =>
				operation(tx),
			),
		},
	};
}

describe("media upload transactions", () => {
	it("persists stable browser evidence atomically while retaining each upload's independent ownership", async () => {
		const { client, tx } = transactionClient();
		tx.$queryRaw.mockResolvedValueOnce([{ id: "guest-session", denial: null }]);
		await createMediaUploadSessionTransaction(
			{
				assetId: "guest-asset",
				sessionId: "guest-session",
				ownerType: "USER",
				ownerId: "guest_upload_request_a",
				kind: "INPUT",
				objectKey: "private/guest.png",
				stagingObjectKey: "private/staging.png",
				mimeType: "image/png",
				expectedBytes: 123n,
				tokenHash: "token",
				expiresAt: new Date("2026-11-16T00:00:00Z"),
				multipartUploadId: null,
				limits: { maximumActiveSessions: 3, maximumReservedBytes: 1000n },
				guest: {
					browserSubjectHash: "a".repeat(64),
					finalizationToken: "lease",
					capabilityVersion: "v1",
					originHash: "origin",
					expectedSha256: "b".repeat(64),
					deleteAfter: new Date("2026-11-17T00:00:00Z"),
				},
			},
			client as never,
		);
		expect(tx.$queryRaw).toHaveBeenCalledOnce();
		expect(tx.$executeRaw).toHaveBeenCalledOnce();
		const [statement, ...params] = tx.$queryRaw.mock.calls[0]!;
		const { text: sql, values } = Prisma.sql(statement, ...params);
		expect(sql).toContain("MEDIA_UPLOAD_SESSION_CREATED");
		expect(sql).toContain("INSERT INTO audit_log");
		expect(sql).toContain("INSERT INTO outbox_event");
		expect(values).toContain(
			JSON.stringify({ guestBrowserIdentityVersion: 1, browserSubjectHash: "a".repeat(64) }),
		);
		expect(values).toContain("guest-media-deadline-cleanup:guest-asset");
		expect(values).toContain(true);
		expect(sql).toContain("INSERT INTO media_asset");
		expect(sql).not.toContain("RETURNING *");
		expect(values).toEqual(
			expect.arrayContaining(["guest_upload_request_a", "GUEST_TRIAL", "FINALIZING", "lease"]),
		);
		expect(tx.mediaAsset.create).not.toHaveBeenCalled();
	});
	it("atomically creates the uploading asset, session, reservation, and audit row", async () => {
		const { client, tx } = transactionClient();
		tx.$queryRaw.mockResolvedValueOnce([{ id: "session_1", denial: null }]);
		await createMediaUploadSessionTransaction(
			{
				assetId: "asset_1",
				sessionId: "session_1",
				ownerType: "USER",
				ownerId: "user_1",
				kind: "INPUT",
				objectKey: "users/user_1/assets/asset_1/original.png",
				stagingObjectKey: "users/user_1/staging/session_1/nonce.png",
				mimeType: "image/png",
				expectedBytes: 123n,
				tokenHash: "token_hash",
				expiresAt: new Date("2026-08-14T00:00:00Z"),
				multipartUploadId: null,
				limits: { maximumActiveSessions: 3, maximumReservedBytes: 1000n },
			},
			client as never,
		);
		expect(tx.$queryRaw).toHaveBeenCalledOnce();
		expect(tx.$executeRaw).toHaveBeenCalledOnce();
		const [statement, ...params] = tx.$queryRaw.mock.calls[0]!;
		const { text: sql, values } = Prisma.sql(statement, ...params);
		expect(sql).toContain("INSERT INTO media_asset");
		expect(sql).not.toContain("RETURNING *");
		expect(sql).toContain("INSERT INTO storage_usage_reservation");
		expect(sql).toContain("INSERT INTO media_upload_session");
		expect(sql).toContain("MEDIA_UPLOAD_SESSION_CREATED");
		expect(values).toEqual(expect.arrayContaining(["user_1", 123n, "media-upload:session_1"]));
		expect(sql).toContain("FROM admission WHERE denial IS NULL");
		expect(values).toContain(false);
		expect(values).toEqual(expect.arrayContaining(["legacy", "ACCOUNT", "PENDING"]));
		expect(tx.mediaAsset.create).not.toHaveBeenCalled();
	});

	it("rejects a session whose staging key could overwrite its final asset", async () => {
		const { client, tx } = transactionClient();
		await expect(
			createMediaUploadSessionTransaction(
				{
					assetId: "asset_same_key",
					sessionId: "session_same_key",
					ownerType: "USER",
					ownerId: "user_1",
					kind: "INPUT",
					objectKey: "users/user_1/assets/asset_same_key/original.png",
					stagingObjectKey: "users/user_1/assets/asset_same_key/original.png",
					mimeType: "image/png",
					expectedBytes: 123n,
					tokenHash: "token_same_key",
					expiresAt: new Date("2026-08-14T00:00:00Z"),
					multipartUploadId: null,
					limits: { maximumActiveSessions: 3, maximumReservedBytes: 1000n },
				},
				client as never,
			),
		).rejects.toThrow("Staging upload key must differ from final asset key");
		expect(tx.mediaAsset.create).not.toHaveBeenCalled();
		expect(tx.mediaUploadSession.create).not.toHaveBeenCalled();
		expect(tx.$executeRaw).not.toHaveBeenCalled();
	});

	it("rejects a session before writes when aggregate storage quota would be exceeded", async () => {
		const { client, tx } = transactionClient({
			mediaUploadSession: {
				create: vi.fn(),
				count: vi.fn(async () => 1),
			},
		});
		tx.$queryRaw.mockResolvedValueOnce([{ id: null, denial: "STORAGE_QUOTA_EXCEEDED" }]);

		await expect(
			createMediaUploadSessionTransaction(
				{
					assetId: "asset_2",
					sessionId: "session_2",
					ownerType: "USER",
					ownerId: "user_1",
					kind: "INPUT",
					objectKey: "users/user_1/assets/asset_2/original.png",
					stagingObjectKey: "users/user_1/staging/session_2/nonce.png",
					mimeType: "image/png",
					expectedBytes: 200n,
					tokenHash: "token_hash_2",
					expiresAt: new Date("2026-08-14T00:00:00Z"),
					multipartUploadId: null,
					limits: { maximumActiveSessions: 3, maximumReservedBytes: 1000n },
				},
				client as never,
			),
		).rejects.toThrow("STORAGE_QUOTA_EXCEEDED");
		expect(tx.$executeRaw).toHaveBeenCalledOnce();
		expect(tx.$queryRaw).toHaveBeenCalledOnce();
		expect(tx.mediaAsset.create).not.toHaveBeenCalled();
		expect(tx.storageUsageReservation.create).not.toHaveBeenCalled();
	});

	it("seals the original bytes under one guarded statement and distinguishes the video engine", async () => {
		const { client, tx } = transactionClient();
		tx.$queryRaw.mockResolvedValueOnce([
			{
				id: "asset_1",
				status: "VERIFYING",
				checksum: "a".repeat(64),
				verificationEngine: "video-workflow-v1",
			},
		]);
		const input = {
			sessionId: "session_1",
			ownerId: "user_1",
			checksum: "a".repeat(64),
			finalizationToken: "finalize_1",
			promotion: { multipartUploadId: "multi", promotionToken: "token" },
		};
		await expect(
			completeMediaUploadSessionTransaction(input, client as never),
		).resolves.toMatchObject({ status: "VERIFYING", checksum: input.checksum });
		expect(tx.$queryRaw).toHaveBeenCalledOnce();
		const [statement, ...values] = tx.$queryRaw.mock.calls[0]!;
		const sql = statement.join("?");
		expect(values.slice(0, 5)).toEqual([
			input.sessionId,
			input.finalizationToken,
			"multi",
			"token",
			input.ownerId,
		]);
		expect(sql).toContain('s."finalizationLeaseExpiresAt" > tick.at');
		expect(sql).toContain("FOR UPDATE OF s, a");
		expect(sql).toContain("UPDATE storage_usage_reservation");
		expect(sql).toContain("MEDIA_UPLOAD_CLEANUP");
		expect(sql).toContain(`FROM sealed WHERE "verificationEngine" = 'legacy'`);
		expect(sql).toContain("MEDIA_ASSET_VERIFY");
		expect(sql).toContain("MEDIA_UPLOAD_COMPLETED");
		expect(tx.mediaUploadSession.findFirst).not.toHaveBeenCalled();
	});

	it("returns only the saved result when a completion replays with a stale token", async () => {
		const { client, tx } = transactionClient();
		const original = { id: "asset_1", status: "VERIFYING", checksum: "old" };
		tx.mediaUploadSession.findFirst.mockResolvedValueOnce({
			status: "COMPLETED",
			assetId: original.id,
			asset: original,
		});
		await expect(
			completeMediaUploadSessionTransaction(
				{
					sessionId: "session_1",
					ownerId: "user_1",
					checksum: "new",
					finalizationToken: "stale-token",
				},
				client as never,
			),
		).resolves.toMatchObject(original);
		expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
		expect(tx.mediaAsset.update).not.toHaveBeenCalled();
	});

	it("claims exactly one FINALIZING transition before storage promotion", async () => {
		const { client, tx } = transactionClient();
		const claimed = await claimMediaUploadSessionFinalizationTransaction(
			{
				sessionId: "session_1",
				ownerId: "user_1",
				now: new Date("2026-08-13T00:00:00Z"),
			},
			client as never,
		);
		expect(claimed).toMatchObject({ outcome: "CLAIMED", finalizationToken: expect.any(String) });
		expect(tx.$executeRaw).toHaveBeenCalledOnce();
	});

	it.each([
		["digest", { guestExpectedSha256: "b".repeat(64) }, {}],
		["consumed authorization", { guestCompletionConsumedAt: new Date() }, {}],
		["storage key", { stagingObjectKey: "other" }, {}],
		["multipart upload", { multipartUploadId: "old" }, {}],
		["account asset", {}, { retentionClass: "ACCOUNT" }],
		["video verification", {}, { verificationEngine: "video-workflow-v1" }],
		["output", {}, { kind: "OUTPUT" }],
		["size", {}, { byteSize: 500n }],
		["MIME", {}, { mimeType: "image/webp" }],
		["deleted input", {}, { deletedAt: new Date() }],
	] as const)(
		"refuses to reuse a guest authorization after a change to %s",
		async (_, fields, assetFields) => {
			const { client, tx } = transactionClient();
			const guestUpload = {
				ownerId: "user_1",
				assetId: "asset_1",
				status: "PENDING" as const,
				capabilityVersion: "version",
				stagingObjectKey: "staging",
				expectedBytes: 16,
				contentType: "image/png",
				expectedSha256: "a".repeat(64),
				reviewPending: false,
			};
			tx.mediaUploadSession.findFirst.mockResolvedValueOnce({
				id: "session_1",
				assetId: guestUpload.assetId,
				status: "PENDING",
				expiresAt: new Date("2026-08-14T00:00:00Z"),
				guestExpectedSha256: guestUpload.expectedSha256,
				guestCompletionConsumedAt: null,
				guestCapabilityVersion: guestUpload.capabilityVersion,
				multipartUploadId: null,
				stagingObjectKey: guestUpload.stagingObjectKey,
				expectedBytes: 16n,
				...fields,
				asset: {
					ownerId: guestUpload.ownerId,
					retentionClass: "GUEST_TRIAL",
					kind: "INPUT",
					verificationEngine: "legacy",
					mimeType: "image/png",
					status: "UPLOADING",
					byteSize: 16n,
					deletedAt: null,
					...assetFields,
				},
			});
			await expect(
				claimMediaUploadSessionFinalizationTransaction(
					{ sessionId: "session_1", ownerId: guestUpload.ownerId, guestUpload },
					client as never,
				),
			).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
			expect(tx.mediaUploadSession.updateMany).not.toHaveBeenCalled();
		},
	);

	it("keeps a losing writer out of storage", async () => {
		const { client, tx } = transactionClient();
		tx.$executeRaw.mockResolvedValueOnce(0);
		await expect(
			claimMediaUploadSessionFinalizationTransaction(
				{ sessionId: "session_1", ownerId: "user_1", now: new Date("2026-08-13T00:00:00Z") },
				client as never,
			),
		).resolves.toMatchObject({ outcome: "IN_PROGRESS" });
		expect(tx.$executeRaw).toHaveBeenCalledOnce();
	});

	it("reclaims an expired finalization lease without replacing persisted multipart parts", async () => {
		const persistedParts = [{ partNumber: 1, etag: "persisted-etag" }];
		const { client, tx } = transactionClient({
			mediaUploadSession: {
				findFirst: vi.fn(async () => ({
					id: "session_1",
					status: "FINALIZING",
					expiresAt: new Date("2026-08-13T00:10:00Z"),
					assetId: "asset_1",
					multipartUploadId: "multipart_1",
					stagingObjectKey: "users/user_1/staging/session_1/nonce.mp4",
					finalizationToken: "expired-token",
					finalizationLeaseExpiresAt: new Date("2026-08-13T00:04:00Z"),
					finalizationParts: persistedParts,
					asset: {
						id: "asset_1",
						ownerType: "USER",
						ownerId: "user_1",
						status: "UPLOADING",
						objectKey: "users/user_1/assets/asset_1/original.mp4",
					},
				})),
				updateMany: vi.fn(async () => ({ count: 1 })),
			},
		});

		const claimed = await claimMediaUploadSessionFinalizationTransaction(
			{
				sessionId: "session_1",
				ownerId: "user_1",
				now: new Date("2026-08-13T00:05:00Z"),
			},
			client as never,
		);

		expect(claimed).toMatchObject({
			outcome: "CLAIMED",
			finalizationParts: persistedParts,
		});
		expect(tx.$executeRaw).toHaveBeenCalledOnce();
		expect(tx.$executeRaw.mock.calls[0]![0].join(" ")).not.toContain("finalizationParts");
	});

	it("renews only the active matching lease before destructive multipart recovery", async () => {
		const { client, tx } = transactionClient({
			mediaUploadSession: {
				updateMany: vi.fn(async () => ({ count: 1 })),
			},
		});
		const now = new Date("2026-08-13T00:05:00Z");

		await expect(
			renewMediaUploadSessionFinalizationLeaseTransaction(
				{
					sessionId: "session_1",
					ownerId: "user_1",
					finalizationToken: "finalize_1",
					now,
					leaseDurationMs: 1_000,
				},
				client as never,
			),
		).resolves.toEqual({ finalizationLeaseExpiresAt: new Date("2026-08-13T00:05:01Z") });
		expect(tx.mediaUploadSession.updateMany).toHaveBeenCalledWith({
			where: {
				id: "session_1",
				asset: { ownerType: "USER", ownerId: "user_1" },
				status: "FINALIZING",
				finalizationToken: "finalize_1",
				finalizationLeaseExpiresAt: { gt: now },
				promotionMultipartUploadId: null,
				promotionToken: null,
			},
			data: { finalizationLeaseExpiresAt: new Date("2026-08-13T00:05:01Z") },
		});
	});

	it("rejects a stale finalization token before destructive multipart recovery", async () => {
		const { client } = transactionClient({
			mediaUploadSession: {
				updateMany: vi.fn(async () => ({ count: 0 })),
			},
		});

		await expect(
			renewMediaUploadSessionFinalizationLeaseTransaction(
				{
					sessionId: "session_1",
					ownerId: "user_1",
					finalizationToken: "stale-token",
					now: new Date("2026-08-13T00:05:00Z"),
				},
				client as never,
			),
		).rejects.toThrow(/not owned/i);
	});

	it("fails closed instead of reclaiming a FINALIZING row without a lease", async () => {
		const { client, tx } = transactionClient({
			mediaUploadSession: {
				findFirst: vi.fn(async () => ({
					id: "session_1",
					status: "FINALIZING",
					expiresAt: new Date("2026-08-13T00:00:00Z"),
					assetId: "asset_1",
					multipartUploadId: null,
					stagingObjectKey: "users/user_1/staging/session_1/nonce.png",
					finalizationToken: "legacy-token",
					finalizationLeaseExpiresAt: null,
					finalizationParts: null,
					asset: {
						id: "asset_1",
						ownerType: "USER",
						ownerId: "user_1",
						status: "UPLOADING",
						objectKey: "users/user_1/assets/asset_1/original.png",
					},
				})),
				updateMany: vi.fn(),
			},
		});

		await expect(
			claimMediaUploadSessionFinalizationTransaction(
				{ sessionId: "session_1", ownerId: "user_1", now: new Date("2026-08-13T00:05:00Z") },
				client as never,
			),
		).resolves.toMatchObject({ outcome: "IN_PROGRESS", asset: { id: "asset_1" } });
		expect(tx.mediaUploadSession.updateMany).not.toHaveBeenCalled();
	});

	it("cannot abort a finalization after losing the lease", async () => {
		const { client, tx } = transactionClient();
		tx.$queryRaw.mockResolvedValueOnce([]);
		await expect(
			failMediaUploadSessionFinalizationTransaction(
				{
					sessionId: "session_1",
					ownerId: "user_1",
					finalizationToken: "stale",
					reason: "UPLOAD_FINALIZATION_VALIDATION_FAILED",
				},
				tx as never,
			),
		).rejects.toThrow(/not owned/);
		expect(client.$transaction).not.toHaveBeenCalled();
		expect(tx.$queryRaw).toHaveBeenCalledOnce();
	});

	it("refuses to commit partial completion when the asset update is missing", async () => {
		const { client, tx } = transactionClient();
		tx.$queryRaw.mockResolvedValueOnce([{ id: null }]);
		await expect(
			completeMediaUploadSessionTransaction(
				{ sessionId: "session_1", ownerId: "user_1", checksum: "new", finalizationToken: "token" },
				client as never,
			),
		).rejects.toThrow("asset changed concurrently");
		expect(tx.mediaUploadSession.findFirst).not.toHaveBeenCalled();
	});

	it("rejects a claim whose expiration lost its ownership guard", async () => {
		const { client, tx } = transactionClient();
		tx.$queryRaw
			.mockImplementationOnce(async () => [
				{
					...(await tx.mediaUploadSession.findFirst()),
					assetStatus: "UPLOADING",
				},
			])
			.mockResolvedValueOnce([{ count: 0 }]);
		await expect(
			claimMediaUploadSessionFinalizationTransaction(
				{
					sessionId: "session_1",
					ownerId: "user_1",
					now: new Date("2026-08-14T00:00:00Z"),
				},
				client as never,
			),
		).rejects.toThrow(/changed concurrently/);
		expect(tx.$executeRaw).not.toHaveBeenCalled();
	});

	it("fails closed when the pending completion CAS loses a concurrent race", async () => {
		const { client, tx } = transactionClient();
		tx.mediaUploadSession.findFirst.mockResolvedValueOnce({
			id: "session_1",
			status: "FINALIZING",
			expiresAt: new Date("2026-08-14T00:00:00Z"),
			assetId: "asset_1",
			multipartUploadId: null,
			stagingObjectKey: "users/user_1/staging/session_1/nonce.png",
			finalizationToken: "finalize_1",
			finalizationLeaseExpiresAt: new Date("2026-08-13T01:00:00Z"),
			asset: {
				id: "asset_1",
				ownerType: "USER",
				ownerId: "user_1",
				status: "UPLOADING",
				objectKey: "users/user_1/assets/asset_1/original.mp4",
				mimeType: "video/mp4",
			},
		});
		tx.$queryRaw.mockResolvedValueOnce([]);

		await expect(
			completeMediaUploadSessionTransaction(
				{
					sessionId: "session_1",
					ownerId: "user_1",
					checksum: "sha256",
					finalizationToken: "finalize_1",
					now: new Date("2026-08-13T00:00:00Z"),
				},
				client as never,
			),
		).rejects.toThrow(/concurrently/i);

		expect(tx.mediaAsset.update).not.toHaveBeenCalled();
		expect(tx.storageUsageReservation.updateMany).not.toHaveBeenCalled();
		expect(tx.outboxEvent.create).not.toHaveBeenCalled();
	});

	it("marks an owned asset deleted before queuing physical deletion", async () => {
		const { client, tx } = transactionClient();
		tx.mediaUploadSession.findFirst.mockResolvedValueOnce({ id: "session_1" } as never);
		const result = await markMediaAssetDeletedTransaction(
			{
				assetId: "asset_1",
				ownerId: "user_1",
				now: new Date("2026-08-13T00:00:00Z"),
			},
			client as never,
		);
		expect(result.status).toBe("DELETED");
		expect(tx.outboxEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				eventType: "MEDIA_OBJECT_DELETE",
				availableAt: new Date("2026-08-14T00:00:00.000Z"),
				payload: expect.objectContaining({
					deleteBy: "2026-08-14T00:00:00.000Z",
					uploadSessionId: "session_1",
					reservationStatus: "RELEASED",
				}),
			}),
		});
		expect(tx.storageUsageReservation.updateMany).not.toHaveBeenCalled();
	});
	it("explicit temporary-image deletion retains its exact quota reservation until physical cleanup", async () => {
		const { client, tx } = transactionClient();
		tx.mediaAsset.findFirst.mockResolvedValueOnce({
			id: "asset_1",
			objectKey: "users/temporary-references/v1/user_1/asset_1",
			kind: "INPUT",
			status: "READY",
		} as never);
		tx.mediaUploadSession.findFirst.mockResolvedValueOnce(null as never);
		await markMediaAssetDeletedTransaction(
			{ assetId: "asset_1", ownerId: "user_1" },
			client as never,
		);
		expect(tx.outboxEvent.create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				payload: expect.objectContaining({
					storageReservationReferenceKey: "temporary-reference:asset_1",
				}),
			}),
		});
		expect(tx.storageUsageReservation.updateMany).not.toHaveBeenCalled();
	});

	it("refuses to delete an asset while its upload session can still write staging data", async () => {
		const { client, tx } = transactionClient({
			mediaAsset: {
				findFirst: vi.fn(async () => null),
				update: vi.fn(),
			},
		});

		await expect(
			markMediaAssetDeletedTransaction({ assetId: "asset_1", ownerId: "user_1" }, client as never),
		).rejects.toThrow(/not found/i);
		expect(tx.mediaAsset.findFirst).toHaveBeenCalledWith({
			where: expect.objectContaining({ status: { not: "UPLOADING" } }),
		});
		expect(tx.mediaAsset.update).not.toHaveBeenCalled();
		expect(tx.outboxEvent.create).not.toHaveBeenCalled();
	});
});
