import { randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
	createWorkerDatabaseScope,
	db,
	runWithDatabaseClientConstructionObserver,
} from "../../client";
import { PrismaClient } from "../../generated/client";
import { getAdminGuestDiagnostics, monitorGuestOperationalSafety } from "./admin-diagnostics";
import { markMediaAssetDeletedTransaction } from "./assets";
import { expireGuestMediaTransaction } from "./guest-retention";
import { claimOutboxBatch, deferOutboxEvent } from "./outbox";
import { claimMediaStorageCleanupTransaction } from "./storage-cleanup";
import { unexpiredStorageReservations } from "./temporary-references";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const DATABASE_URL = process.env.DATABASE_URL;
let client: PrismaClient;

describe("guest absolute media retention", () => {
	beforeAll(async () => {
		assertSafeTestDatabaseUrl(TEST_DATABASE_URL, DATABASE_URL);
		client = new PrismaClient({
			adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL! }),
		});
		await client.$connect();
	});

	beforeEach(async () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "true");
		await client.$executeRawUnsafe(
			'TRUNCATE TABLE "user", "media_asset", "guest_abuse_bucket", "guest_risk_budget_bucket", "outbox_event", "generation_quote", "runtime_config_override", "audit_log" CASCADE',
		);
	});

	afterAll(async () => client?.$disconnect());
	afterEach(() => vi.unstubAllEnvs());

	it("expires due counters and checks safety without building a model client", async () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "false");
		const now = new Date();
		const { assets } = await createGuestCleanupDiagnosticsFixture(now);
		await client.guestAbuseBucket.createMany({
			data: [-1, 1].map((offset) => ({
				scope: "guest-bootstrap-ip-minute",
				subjectHash: (offset < 0 ? "a" : "b").repeat(64),
				windowStart: new Date(now.getTime() - 120_000),
				windowEnd: new Date(now.getTime() - 60_000),
				expiresAt: new Date(now.getTime() + offset),
			})),
		});

		const built = vi.fn();
		const scope = createWorkerDatabaseScope(TEST_DATABASE_URL!, { direct: true });
		try {
			await runWithDatabaseClientConstructionObserver(built, () =>
				scope.run(async () => {
					const expired = await expireGuestMediaTransaction({ now, limit: 25 }, db);
					expect(expired).toEqual({
						expiredAssets: 0,
						expiredJobs: 0,
						cleanupEvents: 0,
						removedAnonymousUsers: 0,
					});
					const safety = await monitorGuestOperationalSafety(db, {
						guestEnvironmentEnabled: true,
						guestPromotionPeriod: "consumed-terminal-period",
						guestRiskBudgetMicros: null,
						now,
					});
					expect(safety).toEqual({ checked: true, admissionOpen: true, closureReasons: [] });
				}),
			);
		} finally {
			await scope.dispose();
		}
		expect(built).not.toHaveBeenCalled();
		expect(await client.guestAbuseBucket.findMany()).toMatchObject([
			{ subjectHash: "b".repeat(64) },
		]);
		expect(
			await client.mediaAsset.count({
				where: { id: { in: assets.map((asset) => asset.id) }, deletedAt: null },
			}),
		).toBe(2);
	});

	it("uses the full cleanup transaction once for due assets in a Worker", async () => {
		const now = new Date();
		const { assets } = await createGuestCleanupDiagnosticsFixture(now);
		const scope = createWorkerDatabaseScope(TEST_DATABASE_URL!, { direct: true });
		try {
			const sweep = () => scope.run(() => expireGuestMediaTransaction({ now, limit: 25 }, db));
			expect(await sweep()).toMatchObject({ expiredAssets: 2, cleanupEvents: 2 });
			expect(await sweep()).toMatchObject({ expiredAssets: 0, cleanupEvents: 0 });
		} finally {
			await scope.dispose();
		}
		for (const asset of assets) {
			expect(await client.outboxEvent.count({ where: { aggregateId: asset.id } })).toBe(1);
		}
	});

	it("releases a waiting trial exactly once when the Worker needs the credit model", async () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "false");
		const start = new Date();
		const graph = await createWaitingTrialGraph(start);
		const now = new Date(start.getTime() + 24 * 60 * 60_000);
		const budget = await client.guestRiskBudgetBucket.create({
			data: {
				promotionPeriod: "waiting-in-flight-period",
				subjectHash: "global",
				reservedMicros: 3500n,
				expiresAt: new Date(now.getTime() + 60_000),
			},
		});
		const scope = createWorkerDatabaseScope(TEST_DATABASE_URL!, { direct: true });
		try {
			const sweep = () => scope.run(() => expireGuestMediaTransaction({ now, limit: 25 }, db));
			expect(await sweep()).toMatchObject({ expiredJobs: 1, expiredAssets: 0 });
			expect(await sweep()).toMatchObject({ expiredJobs: 0, expiredAssets: 0 });
		} finally {
			await scope.dispose();
		}
		expect(await waitingGraphSnapshot(graph)).toMatchObject({
			job: { status: "FAILED", failureCode: "GUEST_QUEUE_EXPIRED" },
			reservation: { status: "RELEASED", settledAmount: 0n, releasedAmount: 4n },
			account: { reservedCredits: 0n },
		});
		expect(
			await client.guestRiskBudgetBucket.findUniqueOrThrow({ where: { id: budget.id } }),
		).toMatchObject({ reservedMicros: 0n, version: 1 });
		expect(
			await client.creditLedgerEntry.count({
				where: { reservationId: graph.reservationId, type: "RELEASE" },
			}),
		).toBe(1);
	});

	it("removes only the eligible anonymous principal when a Worker repeats the sweep", async () => {
		const now = new Date();
		const owner = await createAnonymousOwner("worker-expired");
		const retained = await createAnonymousOwner("worker-live");
		await createExpiredBootstrap(owner, now);
		await createExpiredBootstrap(retained, new Date(now.getTime() + 30_000));
		const scope = createWorkerDatabaseScope(TEST_DATABASE_URL!, { direct: true });
		try {
			const sweep = () => scope.run(() => expireGuestMediaTransaction({ now, limit: 25 }, db));
			expect((await sweep()).removedAnonymousUsers).toBe(1);
			expect((await sweep()).removedAnonymousUsers).toBe(0);
		} finally {
			await scope.dispose();
		}
		expect(await client.user.findUnique({ where: { id: owner } })).toBeNull();
		expect(await client.user.findUnique({ where: { id: retained } })).not.toBeNull();
	});

	it("retains expired temporary quota for both known and uncertain uploads", async () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", undefined);
		const ownerId = await createAnonymousOwner("temporary-quota");
		const now = new Date();
		for (const status of ["ACTIVE", "COMMITTED", "RELEASED", "EXPIRED"] as const)
			await client.storageUsageReservation.create({
				data: {
					ownerType: "USER",
					ownerId,
					referenceKey: `temporary-reference:${randomUUID()}`,
					bytes: 128n,
					status,
					expiresAt: new Date(now.getTime() - 1),
				},
			});
		const usage = () =>
			client.storageUsageReservation.aggregate({
				where: {
					ownerType: "USER",
					ownerId,
					status: { in: ["ACTIVE", "COMMITTED"] },
					...unexpiredStorageReservations(now),
				},
				_sum: { bytes: true },
			});
		expect((await usage())._sum.bytes).toBe(256n);
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "true");
		expect((await usage())._sum.bytes ?? 0n).toBe(0n);
	});

	it("defers historical automatic tombstones while honoring a new owner deletion", async () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", undefined);
		const ownerId = await createAnonymousOwner("consumer-pause");
		const now = new Date();
		const asset = await client.mediaAsset.create({
			data: {
				ownerType: "USER",
				ownerId,
				kind: "INPUT",
				status: "DELETED",
				deletedAt: now,
				retentionClass: "GUEST_TRIAL",
				deleteAfter: new Date(now.getTime() - 1),
				objectKey: `users/${ownerId}/assets/old/original.png`,
				mimeType: "image/png",
				byteSize: 128n,
				checksum: "a".repeat(64),
				finalizedAt: now,
			},
		});
		await expect(
			claimMediaStorageCleanupTransaction(
				{ assetId: asset.id, objectKeys: [asset.objectKey] },
				client,
			),
		).resolves.toEqual({ outcome: "DEFER", retainedObjectKey: asset.objectKey });
		await client.storageUsageReservation.create({
			data: {
				ownerType: "USER",
				ownerId,
				referenceKey: `media-draft:${asset.id}`,
				bytes: 128n,
				status: "COMMITTED",
				expiresAt: new Date(now.getTime() - 1),
			},
		});
		await expect(
			claimMediaStorageCleanupTransaction(
				{
					assetId: asset.id,
					objectKeys: [`users/${ownerId}/staging/old.png`],
					releasesReservation: true,
				},
				client,
			),
		).resolves.toEqual({ outcome: "DEFER", retainedObjectKey: asset.objectKey });
		expect(
			await client.storageUsageReservation.findUniqueOrThrow({
				where: { referenceKey: `media-draft:${asset.id}` },
			}),
		).toMatchObject({ status: "COMMITTED", releasedAt: null });
		const current = await client.mediaAsset.create({
			data: {
				ownerType: "USER",
				ownerId,
				kind: "INPUT",
				status: "VERIFYING",
				objectKey: `users/temporary-references/v1/${ownerId}/${randomUUID()}`,
				mimeType: "image/png",
				byteSize: 128n,
				checksum: "b".repeat(64),
				finalizedAt: now,
			},
		});
		await client.storageUsageReservation.create({
			data: {
				ownerType: "USER",
				ownerId,
				referenceKey: `temporary-reference:${current.id}`,
				bytes: 128n,
				status: "COMMITTED",
				expiresAt: new Date(now.getTime() - 1),
			},
		});
		const automatic = await client.outboxEvent.create({
			data: {
				eventType: "MEDIA_OBJECT_DELETE",
				aggregateType: "MEDIA_ASSET",
				aggregateId: current.id,
				dedupeKey: `expired-temporary-reference:${current.id}`,
				payload: { assetId: current.id, objectKey: current.objectKey },
				availableAt: now,
			},
		});
		const [leased] = await claimOutboxBatch(
			{ workerId: "cleanup", scope: "cleanup", limit: 1, leaseSeconds: 60, now },
			client,
		);
		expect(leased!.id).toBe(automatic.id);
		await deferOutboxEvent(
			{
				id: automatic.id,
				workerId: "cleanup",
				leaseToken: leased!.leaseToken,
				now,
				retryAt: new Date(now.getTime() + 3_600_000),
				reason: "MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED",
			},
			client,
		);
		await markMediaAssetDeletedTransaction({ assetId: current.id, ownerId, now }, client);
		const deletions = await claimOutboxBatch(
			{
				workerId: "cleanup",
				scope: "cleanup",
				limit: 1,
				leaseSeconds: 60,
				now: new Date(now.getTime() + 24 * 3_600_000),
			},
			client,
		);
		expect(deletions).toHaveLength(1);
		expect(deletions[0]).toMatchObject({ dedupeKey: `media-object-delete:${current.id}` });
		expect(
			(await client.outboxEvent.findUniqueOrThrow({ where: { id: automatic.id } })).status,
		).toBe("PENDING");
		await expect(
			claimMediaStorageCleanupTransaction(
				{ assetId: current.id, objectKeys: [current.objectKey] },
				client,
			),
		).resolves.toBe("DELETE");
		expect(
			await client.storageUsageReservation.findUniqueOrThrow({
				where: { referenceKey: `temporary-reference:${current.id}` },
			}),
		).toMatchObject({ status: "COMMITTED", releasedAt: null });
	});

	it("by default retains due guest originals while expiry and quota records remain unchanged", async () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", undefined);
		const now = new Date("2026-10-24T12:00:00Z");
		const ownerId = await createAnonymousOwner("paused");
		const asset = await client.mediaAsset.create({
			data: {
				ownerType: "USER",
				ownerId,
				kind: "INPUT",
				status: "VERIFICATION_FAILED",
				retentionClass: "GUEST_TRIAL",
				deleteAfter: new Date(now.getTime() - 1),
				objectKey: `users/${ownerId}/assets/paused/original.png`,
				mimeType: "image/png",
				byteSize: 128n,
				checksum: "a".repeat(64),
				finalizedAt: new Date(now.getTime() - 60_000),
			},
		});
		await client.storageUsageReservation.create({
			data: {
				ownerType: "USER",
				ownerId,
				referenceKey: `media-draft:${asset.id}`,
				bytes: 128n,
				status: "COMMITTED",
				expiresAt: asset.deleteAfter!,
			},
		});
		const result = await expireGuestMediaTransaction({ now, limit: 25 }, client);
		expect(result.expiredAssets).toBe(0);
		expect(result.cleanupEvents).toBe(0);
		expect(await client.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
			status: "VERIFICATION_FAILED",
			deletedAt: null,
			deleteAfter: asset.deleteAfter,
		});
		expect(
			await client.storageUsageReservation.findUniqueOrThrow({
				where: { referenceKey: `media-draft:${asset.id}` },
			}),
		).toMatchObject({ status: "COMMITTED", bytes: 128n, releasedAt: null });
	});

	it.each([undefined, "false", "TRUE"])(
		"keeps retained guest images out of overdue safety checks when deletion is %s",
		async (automaticDeletion) => {
			vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", automaticDeletion);
			const now = new Date();
			const { assets, override } = await createGuestCleanupDiagnosticsFixture(now);
			await client.outboxEvent.create({
				data: {
					eventType: "MEDIA_MULTIPART_ABORT",
					aggregateType: "MEDIA_ASSET",
					aggregateId: assets[0]!.id,
					dedupeKey: `diagnostic-abort:${randomUUID()}`,
					payload: {},
					status: "DEAD_LETTER",
				},
			});
			const options = {
				guestEnvironmentEnabled: true,
				guestPromotionPeriod: "consumed-terminal-period",
				guestRiskBudgetMicros: null,
				now,
			};
			const read = await getAdminGuestDiagnostics(client, now, options);
			const monitored = await monitorGuestOperationalSafety(client, options);
			expect(read.cleanup).toEqual({
				expiredAssets: 2,
				overdueAssets: 0,
				oldestOverdueSeconds: 0,
				deadLetterEvents: 1,
			});
			expect(read.controls).toMatchObject({
				admissionOpen: true,
				automaticClosureReasons: [],
			});
			expect(monitored).toEqual({ checked: true, admissionOpen: true, closureReasons: [] });
			expect(await client.runtimeConfigOverride.findMany()).toEqual([override]);
			expect(await client.auditLog.count()).toBe(0);
		},
	);

	it.each([
		{
			label: "automatic image deletion enabled",
			enabled: "true",
			mimeType: "image/png",
			engine: "legacy",
			overdue: 2,
			oldest: 7_200,
		},
		{
			label: "non-image cleanup",
			enabled: "false",
			mimeType: "video/mp4",
			engine: "legacy",
			overdue: 1,
			oldest: 2_700,
		},
		{
			label: "video-engine image cleanup",
			enabled: "false",
			mimeType: "image/png",
			engine: "video-workflow-v1",
			overdue: 1,
			oldest: 2_700,
		},
	])("still closes guest admission for overdue $label", async (testCase) => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", testCase.enabled);
		const now = new Date();
		await createGuestCleanupDiagnosticsFixture(now, {
			mimeType: testCase.mimeType,
			verificationEngine: testCase.engine,
		});
		const options = {
			now,
			guestEnvironmentEnabled: true,
			guestPromotionPeriod: "consumed-terminal-period",
			guestRiskBudgetMicros: null,
		};
		const report = await getAdminGuestDiagnostics(client, now, options);
		expect(report.cleanup).toMatchObject({
			expiredAssets: 2,
			overdueAssets: testCase.overdue,
			oldestOverdueSeconds: testCase.oldest,
		});
		const result = await monitorGuestOperationalSafety(client, options);
		expect(result).toEqual({
			checked: true,
			admissionOpen: false,
			closureReasons: report.controls.automaticClosureReasons,
		});
		expect(result.closureReasons).toEqual(["CLEANUP_OVERDUE"]);
		expect(await client.auditLog.findFirst()).toMatchObject({
			action: "MEDIA_GUEST_ADMISSION_AUTOMATICALLY_DISABLED",
			metadata: { reasons: ["CLEANUP_OVERDUE"] },
		});
	});

	it.each([
		{ budget: null, reasons: [] },
		{ budget: 7_778n, reasons: [] },
		{ budget: 7_777n, reasons: ["RISK_BUDGET"] },
		{ budget: 0n, reasons: ["RISK_BUDGET_CONFIGURATION"] },
		{ budget: undefined, reasons: ["RISK_BUDGET_CONFIGURATION"] },
	])(
		"keeps scheduled and full-report campaign risk decisions equivalent for $budget",
		async ({ budget, reasons }) => {
			vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "false");
			const now = new Date();
			await createGuestCleanupDiagnosticsFixture(now);
			for (const [period, state] of [
				["consumed-terminal-period", "HELD"],
				["consumed-terminal-period", "RELEASED"],
				["another-period", "COMMITTED"],
			] as const) {
				await createTrialEvidenceRow({
					ownerId: await createAnonymousOwner(`${period}-${state}`),
					promotionPeriod: period,
					riskState: state,
					providerBoundaryAt: state === "COMMITTED" ? now : undefined,
					expiresAt: now,
					evidenceExpiresAt: now,
				});
			}
			const options = {
				now,
				guestEnvironmentEnabled: true,
				guestPromotionPeriod: "consumed-terminal-period",
				guestRiskBudgetMicros: budget,
			};
			const report = await getAdminGuestDiagnostics(client, now, options);
			expect(report.controls.automaticClosureReasons).toEqual(reasons);
			const result = await monitorGuestOperationalSafety(client, options);
			expect(result).toEqual({
				checked: true,
				admissionOpen: reasons.length === 0,
				closureReasons: reasons,
			});
			expect(await client.auditLog.count()).toBe(reasons.length === 0 ? 0 : 1);
		},
	);

	it.each([
		{
			failureCode: "GUEST_OUTPUT_WATERMARK_FAILED",
			providerCostMicros: 3500n,
			reasons: ["WATERMARK_FAILURE"],
		},
		{ failureCode: undefined, providerCostMicros: 3501n, reasons: ["BILLED_SPEND_MISMATCH"] },
		{
			failureCode: "GUEST_OUTPUT_WATERMARK_FAILED",
			providerCostMicros: 3501n,
			reasons: ["WATERMARK_FAILURE", "BILLED_SPEND_MISMATCH"],
		},
		{ failureCode: "OTHER_WATERMARK_FAILED", providerCostMicros: null, reasons: [] },
	])("preserves safety evidence and idempotent closure: $reasons", async (evidence) => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "false");
		const now = new Date();
		await createGuestCleanupDiagnosticsFixture(now, undefined, evidence);
		const options = {
			now,
			guestEnvironmentEnabled: true,
			guestPromotionPeriod: "consumed-terminal-period",
			guestRiskBudgetMicros: null,
		};
		expect(
			await monitorGuestOperationalSafety(client, {
				...options,
				guestPromotionPeriod: "another-period",
			}),
		).toEqual({ checked: true, admissionOpen: true, closureReasons: [] });
		const report = await getAdminGuestDiagnostics(client, now, options);
		expect(report.controls.automaticClosureReasons).toEqual(evidence.reasons);
		expect(await monitorGuestOperationalSafety(client, options)).toEqual({
			checked: true,
			admissionOpen: evidence.reasons.length === 0,
			closureReasons: evidence.reasons,
		});
		if (evidence.reasons.length) {
			expect(await monitorGuestOperationalSafety(client, options)).toEqual({
				checked: false,
				reason: "RUNTIME_DISABLED",
			});
			expect(await client.auditLog.findMany()).toMatchObject([
				{
					action: "MEDIA_GUEST_ADMISSION_AUTOMATICALLY_DISABLED",
					metadata: { reasons: evidence.reasons },
				},
			]);
			expect(await client.runtimeConfigOverride.count()).toBe(2);
		} else expect(await client.auditLog.count()).toBe(0);
	});

	it("denies expired guest asset authorization before scheduling every physical object deletion", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const ownerId = await createAnonymousOwner("due");
		const asset = await client.mediaAsset.create({
			data: {
				ownerType: "USER",
				ownerId,
				kind: "INPUT",
				status: "VERIFYING",
				retentionClass: "GUEST_TRIAL",
				deleteAfter: new Date(now.getTime() - 1),
				objectKey: `users/${ownerId}/assets/input/original.png`,
				mimeType: "image/png",
				byteSize: 128n,
				checksum: "a".repeat(64),
				finalizedAt: new Date(now.getTime() - 60_000),
			},
		});
		await client.mediaUploadSession.create({
			data: {
				assetId: asset.id,
				tokenHash: randomUUID(),
				stagingObjectKey: `users/${ownerId}/staging/input/upload.png`,
				multipartUploadId: "multipart-input",
				status: "COMPLETED",
				expectedBytes: 128n,
				expiresAt: new Date(now.getTime() - 1),
				completedAt: new Date(now.getTime() - 60_000),
			},
		});

		await expireGuestMediaTransaction({ now, limit: 25 }, client);

		await expect(
			client.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } }),
		).resolves.toMatchObject({
			status: "DELETED",
			deletedAt: now,
		});
		const events = await client.outboxEvent.findMany({
			where: { aggregateId: asset.id },
			orderBy: { dedupeKey: "asc" },
		});
		expect(
			events.map((event) => [event.eventType, (event.payload as { objectKey: string }).objectKey]),
		).toEqual([
			["MEDIA_OBJECT_DELETE", asset.objectKey],
			["MEDIA_MULTIPART_ABORT", `users/${ownerId}/staging/input/upload.png`],
		]);
		expect(events.every((event) => event.status === "PENDING" && event.processedAt === null)).toBe(
			true,
		);
	});

	it("keeps staging and final cleanup events with their own asset across concurrent batches", async () => {
		const now = new Date("1998-12-01T12:00:00Z");
		const ownerId = await createAnonymousOwner("batch");
		const assets = Array.from({ length: 6 }, () => {
			const id = randomUUID();
			return {
				id,
				ownerType: "USER" as const,
				ownerId,
				kind: "INPUT" as const,
				status: "VERIFYING" as const,
				retentionClass: "GUEST_TRIAL" as const,
				deleteAfter: now,
				objectKey: `users/${ownerId}/assets/${id}/original.png`,
				mimeType: "image/png",
				byteSize: 128n,
			};
		});
		await client.mediaAsset.createMany({ data: assets });
		const uploads = assets.map(({ id }) => ({
			id: randomUUID(),
			assetId: id,
			tokenHash: randomUUID(),
			stagingObjectKey: `users/${ownerId}/staging/${id}.png`,
			multipartUploadId: randomUUID(),
			status: "COMPLETED" as const,
			expectedBytes: 128n,
			expiresAt: now,
			completedAt: now,
		}));
		await client.mediaUploadSession.createMany({ data: uploads });
		const sweep = () => expireGuestMediaTransaction({ now, limit: 3 }, client);
		for (const batch of await Promise.all([sweep(), sweep()]))
			expect(batch).toMatchObject({ expiredAssets: 3, cleanupEvents: 6 });
		const events = await client.outboxEvent.findMany({
			where: { aggregateId: { in: assets.map((a) => a.id) } },
		});
		expect(events).toHaveLength(12);
		for (const upload of uploads) {
			const asset = assets.find((a) => a.id === upload.assetId)!;
			expect(events.filter((e) => e.aggregateId === asset.id).map((e) => e.payload)).toEqual(
				expect.arrayContaining([
					{
						assetId: asset.id,
						objectKey: asset.objectKey,
						uploadSessionId: upload.id,
						reservationStatus: "RELEASED",
					},
					{
						assetId: asset.id,
						objectKey: upload.stagingObjectKey,
						multipartUploadId: upload.multipartUploadId,
					},
				]),
			);
		}
		expect(await sweep()).toMatchObject({ expiredAssets: 0, cleanupEvents: 0 });
	});

	it("emits one idempotent cleanup event per object across repeated sweeps", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const ownerId = await createAnonymousOwner("idempotent");
		const asset = await client.mediaAsset.create({
			data: {
				ownerType: "USER",
				ownerId,
				kind: "OUTPUT",
				status: "VERIFYING",
				retentionClass: "GUEST_TRIAL",
				deleteAfter: now,
				objectKey: `users/${ownerId}/assets/output/original.png`,
				outputStagingObjectKey: `users/${ownerId}/staging/output/clean.png`,
				outputPromotionMultipartUploadId: "multipart-output",
				mimeType: "image/png",
				byteSize: 128n,
			},
		});

		const first = await expireGuestMediaTransaction({ now, limit: 25 }, client);
		const replay = await expireGuestMediaTransaction(
			{ now: new Date(now.getTime() + 1_000), limit: 25 },
			client,
		);

		expect(first.cleanupEvents).toBe(3);
		expect(replay.cleanupEvents).toBe(0);
		expect(await client.outboxEvent.count({ where: { aggregateId: asset.id } })).toBe(3);
		expect(
			await client.outboxEvent.groupBy({
				by: ["dedupeKey"],
				where: { aggregateId: asset.id },
				_count: { _all: true },
			}),
		).toEqual(expect.arrayContaining([expect.objectContaining({ _count: { _all: 1 } })]));
	});

	it("removes an expired bootstrap-only anonymous principal and prunes expired abuse evidence", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const ownerId = await createAnonymousOwner("bootstrap-only");
		await client.session.create({
			data: {
				id: randomUUID(),
				token: randomUUID(),
				userId: ownerId,
				expiresAt: new Date(now.getTime() - 1),
				createdAt: new Date(now.getTime() - 60_000),
				updatedAt: new Date(now.getTime() - 60_000),
			},
		});
		await client.guestSessionBootstrap.create({
			data: {
				ownerId,
				promotionPeriod: "launch-cleanup",
				claimHash: "b".repeat(64),
				idempotencyKey: randomUUID(),
				createdAt: new Date(now.getTime() - 60_000),
				expiresAt: new Date(now.getTime() - 1),
				completedAt: new Date(now.getTime() - 30_000),
			},
		});
		await client.guestAbuseBucket.create({
			data: {
				scope: "guest-bootstrap-ip-minute",
				subjectHash: "c".repeat(64),
				windowStart: new Date(now.getTime() - 120_000),
				windowEnd: new Date(now.getTime() - 60_000),
				expiresAt: new Date(now.getTime() - 1),
			},
		});

		const result = await expireGuestMediaTransaction({ now, limit: 25 }, client);

		expect(result.removedAnonymousUsers).toBe(1);
		await expect(client.user.count({ where: { id: ownerId } })).resolves.toBe(0);
		await expect(client.session.count({ where: { userId: ownerId } })).resolves.toBe(0);
		await expect(client.guestAbuseBucket.count()).resolves.toBe(0);
	});

	it("scrubs due trial-held abuse evidence while retaining the immutable trial row", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const ownerId = await createAnonymousOwner("trial-evidence");
		const evidenceExpiresAt = new Date(now.getTime() - 1);
		const trialId = await createTrialEvidenceRow({
			ownerId,
			promotionPeriod: "launch-evidence-red",
			evidenceExpiresAt,
			expiresAt: evidenceExpiresAt,
		});

		await expireGuestMediaTransaction({ now, limit: 25 }, client);

		const retained = await trialEvidenceSnapshot(trialId);
		expect([
			retained.sourceSessionHash,
			retained.deviceHash,
			retained.ipHash,
			retained.subnetHash,
			retained.idempotencyFingerprint,
		]).toEqual([null, null, null, null, null]);
		expect(asDate(retained.abuseEvidenceExpiresAt)).toEqual(evidenceExpiresAt);
		expect(asDate(retained.abuseEvidenceDeletedAt)).toEqual(now);
		expect(retained).toMatchObject({
			id: trialId,
			ownerId: null,
			promotionPeriod: "launch-evidence-red",
		});
		await expect(client.guestMediaTrial.count({ where: { id: trialId } })).resolves.toBe(1);
	});

	it("scrubs a due IN_FLIGHT trial while preserving its waiting business graph", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const graph = await createWaitingTrialGraph(now);
		const before = await waitingGraphSnapshot(graph);
		expect(before).toMatchObject({
			job: { id: graph.jobId, status: "DISPATCH_QUEUED" },
			quote: { id: graph.quoteId },
			reservation: { id: graph.reservationId, status: "ACTIVE" },
			outbox: { id: graph.outboxId, status: "PENDING" },
		});

		const result = await expireGuestMediaTransaction({ now, limit: 25 }, client);

		expect(result.expiredJobs).toBe(0);
		const trial = await trialEvidenceSnapshot(graph.trialId);
		expect([
			trial.sourceSessionHash,
			trial.deviceHash,
			trial.ipHash,
			trial.subnetHash,
			trial.idempotencyFingerprint,
		]).toEqual([null, null, null, null, null]);
		expect(asDate(trial.abuseEvidenceDeletedAt)).toEqual(now);
		expect(trial).toMatchObject({
			ownerId: graph.ownerId,
			eligibility: "IN_FLIGHT",
			riskState: "HELD",
			currentJobId: graph.jobId,
			consumedJobId: null,
		});
		await expect(waitingGraphSnapshot(graph)).resolves.toEqual(before);
		await expect(client.user.count({ where: { id: graph.ownerId } })).resolves.toBe(1);
	});

	it("scrubs due evidence in a deterministic bounded batch and preserves the first scrub time", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const owners = await Promise.all([
			createAnonymousOwner("evidence-order-a"),
			createAnonymousOwner("evidence-order-b"),
			createAnonymousOwner("evidence-order-c"),
		]);
		const trials = await Promise.all([
			createTrialEvidenceRow({
				id: `evidence-order-a-${randomUUID()}`,
				ownerId: owners[0]!,
				promotionPeriod: "evidence-order-a",
				evidenceExpiresAt: new Date(now.getTime() - 3_000),
				expiresAt: new Date(now.getTime() + 60_000),
			}),
			createTrialEvidenceRow({
				id: `evidence-order-b-${randomUUID()}`,
				ownerId: owners[1]!,
				promotionPeriod: "evidence-order-b",
				evidenceExpiresAt: new Date(now.getTime() - 2_000),
				expiresAt: new Date(now.getTime() + 60_000),
			}),
			createTrialEvidenceRow({
				id: `evidence-order-c-${randomUUID()}`,
				ownerId: owners[2]!,
				promotionPeriod: "evidence-order-c",
				evidenceExpiresAt: new Date(now.getTime() - 1_000),
				expiresAt: new Date(now.getTime() + 60_000),
			}),
		]);

		await expireGuestMediaTransaction({ now, limit: 2 }, client);
		const afterFirst = await Promise.all(trials.map(trialEvidenceSnapshot));
		expect(afterFirst.map((trial) => asDate(trial.abuseEvidenceDeletedAt))).toEqual([
			now,
			now,
			null,
		]);
		expect(afterFirst[2]).toMatchObject({
			sourceSessionHash: expect.any(String),
			idempotencyFingerprint: expect.any(String),
		});

		const secondSweepAt = new Date(now.getTime() + 1_000);
		await expireGuestMediaTransaction({ now: secondSweepAt, limit: 2 }, client);
		await expireGuestMediaTransaction(
			{ now: new Date(secondSweepAt.getTime() + 1_000), limit: 2 },
			client,
		);
		const converged = await Promise.all(trials.map(trialEvidenceSnapshot));
		expect(converged.map((trial) => asDate(trial.abuseEvidenceDeletedAt))).toEqual([
			now,
			now,
			secondSweepAt,
		]);
		expect(
			converged.map((trial) => [
				trial.sourceSessionHash,
				trial.deviceHash,
				trial.ipHash,
				trial.subnetHash,
				trial.idempotencyFingerprint,
			]),
		).toEqual(Array.from({ length: 3 }, () => [null, null, null, null, null]));
	});

	it("lets concurrent sweepers claim disjoint bounded evidence batches", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const trialIds = await Promise.all(
			Array.from({ length: 4 }, async (_, index) => {
				const ownerId = await createAnonymousOwner(`evidence-concurrent-${index}`);
				return createTrialEvidenceRow({
					ownerId,
					promotionPeriod: `evidence-concurrent-${index}`,
					evidenceExpiresAt: new Date(now.getTime() - 4_000 + index),
					expiresAt: new Date(now.getTime() + 60_000),
				});
			}),
		);

		await Promise.all([
			expireGuestMediaTransaction({ now, limit: 2 }, client),
			expireGuestMediaTransaction({ now, limit: 2 }, client),
		]);

		const retained = await Promise.all(trialIds.map(trialEvidenceSnapshot));
		expect(retained.map((trial) => asDate(trial.abuseEvidenceDeletedAt))).toEqual([
			now,
			now,
			now,
			now,
		]);
		expect(
			retained.every(
				(trial) => trial.sourceSessionHash === null && trial.idempotencyFingerprint === null,
			),
		).toBe(true);
	});

	it("scrubs a consumed terminal trial without deleting its financial or audit graph", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const graph = await createConsumedTerminalTrialGraph(now);
		const before = await consumedGraphSnapshot(graph);

		await expireGuestMediaTransaction({ now, limit: 25 }, client);

		const trial = await trialEvidenceSnapshot(graph.trialId);
		expect([
			trial.sourceSessionHash,
			trial.deviceHash,
			trial.ipHash,
			trial.subnetHash,
			trial.idempotencyFingerprint,
		]).toEqual([null, null, null, null, null]);
		expect(asDate(trial.abuseEvidenceDeletedAt)).toEqual(now);
		expect(trial.ownerId).toBeNull();
		expect(trial).toMatchObject({
			promotionPeriod: "consumed-terminal-period",
			eligibility: "CONSUMED",
			riskState: "COMMITTED",
			frozenQuotedRiskMicros: 3500,
			currentJobId: null,
			consumedJobId: graph.jobId,
			cleanupOutboxEventId: graph.outboxId,
		});
		await expect(consumedGraphSnapshot(graph)).resolves.toEqual(before);
		await expect(client.user.count({ where: { id: graph.ownerId } })).resolves.toBe(0);
	});

	it("removes expired link access while preserving linked trial facts and the registered user", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const linked = await createExpiredLinkedTrialGraph(now);

		await expireGuestMediaTransaction({ now, limit: 25 }, client);

		const trial = await trialEvidenceSnapshot(linked.trialId);
		expect(asDate(trial.linkedAt)).toEqual(linked.linkedAt);
		expect(asDate(trial.abuseEvidenceDeletedAt)).toEqual(now);
		expect(trial.ownerId).toBeNull();
		await expect(
			Promise.all([
				client.guestLinkIntent.count({ where: { id: linked.intentId } }),
				client.guestResultAccessGrant.count({ where: { id: linked.grantId } }),
				client.user.count({ where: { id: linked.anonymousOwnerId } }),
				client.user.count({ where: { id: linked.registeredUserId } }),
				client.generationJob.count({ where: { id: linked.jobId } }),
			]),
		).resolves.toEqual([0, 0, 0, 1, 1]);
	});

	it("never deletes registered or not-yet-expired principals", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const anonymousOwnerId = await createAnonymousOwner("not-due");
		const registered = await client.user.create({
			data: {
				name: "Registered",
				email: `${randomUUID()}@example.test`,
				emailVerified: true,
				isAnonymous: false,
				createdAt: now,
				updatedAt: now,
			},
		});
		for (const ownerId of [anonymousOwnerId, registered.id]) {
			await client.guestSessionBootstrap.create({
				data: {
					ownerId,
					promotionPeriod: `period-${ownerId}`,
					claimHash: createHashValue(ownerId),
					idempotencyKey: randomUUID(),
					createdAt: now,
					expiresAt: new Date(now.getTime() + 60_000),
					completedAt: now,
				},
			});
		}
		const anonymousTrialId = await createTrialEvidenceRow({
			ownerId: anonymousOwnerId,
			promotionPeriod: "not-due-anonymous",
			evidenceExpiresAt: new Date(now.getTime() + 60_000),
			expiresAt: new Date(now.getTime() + 120_000),
		});
		const registeredTrialId = await createTrialEvidenceRow({
			ownerId: registered.id,
			promotionPeriod: "not-due-registered",
			evidenceExpiresAt: new Date(now.getTime() + 60_000),
			expiresAt: new Date(now.getTime() + 120_000),
		});

		await expireGuestMediaTransaction({ now, limit: 25 }, client);

		await expect(
			client.user.count({ where: { id: { in: [anonymousOwnerId, registered.id] } } }),
		).resolves.toBe(2);
		for (const trialId of [anonymousTrialId, registeredTrialId]) {
			const trial = await trialEvidenceSnapshot(trialId);
			expect(trial.abuseEvidenceDeletedAt ?? null).toBeNull();
			expect(trial.sourceSessionHash).toEqual(expect.any(String));
			expect(trial.idempotencyFingerprint).toEqual(expect.any(String));
		}
	});

	it("prunes expired bootstraps that never acquired an anonymous principal", async () => {
		const now = new Date("2026-09-12T00:00:00Z");
		const bootstrap = await client.guestSessionBootstrap.create({
			data: {
				promotionPeriod: "unbound-expiry",
				claimHash: randomUUID(),
				idempotencyKey: randomUUID(),
				expiresAt: new Date(now.getTime() - 1),
				createdAt: new Date(now.getTime() - 60_000),
			},
		});
		await expireGuestMediaTransaction({ now, limit: 1 }, client);
		await expect(
			client.guestSessionBootstrap.findUnique({ where: { id: bootstrap.id } }),
		).resolves.toBeNull();
	});

	it("preserves an unbound bootstrap's live principal lease until a later sweep", async () => {
		const now = new Date("2026-09-12T00:00:00Z");
		const bootstrap = await client.guestSessionBootstrap.create({
			data: {
				promotionPeriod: "unbound-active-lease",
				claimHash: randomUUID(),
				idempotencyKey: randomUUID(),
				createdAt: new Date(now.getTime() - 60_000),
				expiresAt: new Date(now.getTime() - 1),
				principalLeaseToken: randomUUID(),
				principalLeaseExpiresAt: new Date(now.getTime() + 30_000),
			},
		});
		await expireGuestMediaTransaction({ now, limit: 1 }, client);
		await expect(
			client.guestSessionBootstrap.findUnique({ where: { id: bootstrap.id } }),
		).resolves.toMatchObject({ id: bootstrap.id });
		await expireGuestMediaTransaction({ now: new Date(now.getTime() + 30_001), limit: 1 }, client);
		await expect(
			client.guestSessionBootstrap.findUnique({ where: { id: bootstrap.id } }),
		).resolves.toBeNull();
	});

	it("retains discovery until the live session expires on a later sweep", async () => {
		const now = new Date("2026-09-12T00:00:00Z");
		const ownerId = await createAnonymousOwner("live-then-expired");
		await client.session.create({
			data: {
				id: randomUUID(),
				token: randomUUID(),
				userId: ownerId,
				expiresAt: new Date(now.getTime() + 60_000),
				createdAt: now,
				updatedAt: now,
			},
		});
		await createExpiredBootstrap(ownerId, now);
		expect(
			(await expireGuestMediaTransaction({ now, limit: 1 }, client)).removedAnonymousUsers,
		).toBe(0);
		expect(
			(
				await expireGuestMediaTransaction(
					{ now: new Date(now.getTime() + 60_001), limit: 1 },
					client,
				)
			).removedAnonymousUsers,
		).toBe(1);
		await expect(client.user.count({ where: { id: ownerId } })).resolves.toBe(0);
	});

	it("keeps unselected principals discoverable across bounded cleanup batches", async () => {
		const now = new Date("2026-09-12T00:00:00Z");
		const owners = await Promise.all(
			["batch-one", "batch-two", "batch-three"].map(createAnonymousOwner),
		);
		for (const ownerId of owners) await createExpiredBootstrap(ownerId, now);
		for (let index = 0; index < owners.length; index++) {
			expect(
				(await expireGuestMediaTransaction({ now, limit: 1 }, client)).removedAnonymousUsers,
			).toBe(1);
		}
		await expect(client.user.count({ where: { id: { in: owners } } })).resolves.toBe(0);
	});

	it("keeps a skipped locked principal discoverable for a later sweep", async () => {
		const now = new Date("2026-09-12T00:00:00Z");
		const ownerId = await createAnonymousOwner("locked");
		await createExpiredBootstrap(ownerId, now);
		await client.$transaction(async (tx) => {
			await tx.$queryRaw`SELECT "id" FROM "user" WHERE "id" = ${ownerId} FOR UPDATE`;
			expect(
				(await expireGuestMediaTransaction({ now, limit: 1 }, client)).removedAnonymousUsers,
			).toBe(0);
		});
		expect(
			(await expireGuestMediaTransaction({ now, limit: 1 }, client)).removedAnonymousUsers,
		).toBe(1);
	});

	it("is idempotent under concurrent cleanup of one expired bootstrap-only principal", async () => {
		const now = new Date("2026-08-28T12:00:00.000Z");
		const ownerId = await createAnonymousOwner("concurrent");
		await client.guestSessionBootstrap.create({
			data: {
				ownerId,
				promotionPeriod: "concurrent-cleanup",
				claimHash: "d".repeat(64),
				idempotencyKey: randomUUID(),
				createdAt: new Date(now.getTime() - 60_000),
				expiresAt: new Date(now.getTime() - 1),
				completedAt: new Date(now.getTime() - 30_000),
			},
		});

		const results = await Promise.all([
			expireGuestMediaTransaction({ now, limit: 25 }, client),
			expireGuestMediaTransaction({ now, limit: 25 }, client),
		]);

		expect(results.reduce((sum, result) => sum + result.removedAnonymousUsers, 0)).toBe(1);
		await expect(client.user.count({ where: { id: ownerId } })).resolves.toBe(0);
	});
});

function createHashValue(value: string): string {
	return Buffer.from(value).toString("hex").padEnd(64, "0").slice(0, 64);
}

async function createExpiredBootstrap(ownerId: string, now: Date): Promise<void> {
	await client.guestSessionBootstrap.create({
		data: {
			ownerId,
			promotionPeriod: "discovery-regression",
			claimHash: randomUUID(),
			idempotencyKey: randomUUID(),
			createdAt: new Date(now.getTime() - 60_000),
			expiresAt: new Date(now.getTime() - 1),
			completedAt: new Date(now.getTime() - 30_000),
		},
	});
}

async function createAnonymousOwner(label: string): Promise<string> {
	const suffix = randomUUID();
	const owner = await client.user.create({
		data: {
			name: `Guest ${label}`,
			email: `${label}-${suffix}@anonymous.invalid`,
			emailVerified: false,
			isAnonymous: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
	return owner.id;
}

interface WaitingTrialGraph {
	ownerId: string;
	trialId: string;
	quoteId: string;
	jobId: string;
	accountId: string;
	lotId: string;
	reservationId: string;
	allocationId: string;
	ledgerIds: string[];
	outboxId: string;
}

async function createWaitingTrialGraph(now: Date): Promise<WaitingTrialGraph> {
	const ownerId = await createAnonymousOwner("waiting-in-flight");
	const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000);
	// READY evidence uses the database wall clock, independently of the cleanup fixture clock.
	const verificationNow = new Date();
	const verificationValidUntil = new Date(verificationNow.getTime() + 24 * 60 * 60_000);
	const source = await client.mediaAsset.create({
		data: {
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			status: "VERIFYING",
			retentionClass: "GUEST_TRIAL",
			deleteAfter: expiresAt,
			objectKey: `users/${ownerId}/waiting/source.png`,
			mimeType: "image/png",
			byteSize: 128n,
			checksum: "1".repeat(64),
			finalizedAt: now,
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "test",
			verificationProviderTaskId: `moderation-${randomUUID()}`,
			verificationRuleVersion: "media-safety-rule-v1",
			verificationPolicyVersion: "media-safety-policy-v1",
			verificationValidUntil,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId: source.id,
			assetChecksum: source.checksum!,
			verificationGeneration: source.verificationGeneration,
			attemptNumber: source.verificationAttemptCount,
			evidenceKind: source.kind,
			provider: source.verificationProvider!,
			providerTaskId: source.verificationProviderTaskId,
			ruleVersion: source.verificationRuleVersion!,
			policyVersion: source.verificationPolicyVersion!,
			status: "APPROVED",
			reasonCode: "ALLOW",
			categories: {},
			rawEnvelope: {},
			validUntil: source.verificationValidUntil!,
			createdAt: verificationNow,
		},
	});
	await client.mediaAsset.update({ where: { id: source.id }, data: { status: "READY" } });
	const trialId = await createTrialEvidenceRow({
		ownerId,
		promotionPeriod: "waiting-in-flight-period",
		evidenceExpiresAt: new Date(now.getTime() - 1),
		expiresAt,
		eligibility: "IN_FLIGHT",
		riskState: "HELD",
		sourceAssetId: source.id,
	});
	const quote = await client.generationQuote.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			productKey: "image-fast",
			catalogVersion: "catalog-waiting-v1",
			pricingVersion: "pricing-waiting-v1",
			credits: 4n,
			costMicros: 3500n,
			inputSnapshot: { kind: "image-to-image", prompt: "waiting" },
			pricingSnapshot: { settlementPolicy: { maxCharge: "4" } },
			moderationDecision: "ALLOW",
			moderationProvider: "test",
			moderationRuleVersion: "text-safety-v1",
			moderationReasonCode: "ALLOW",
			inputFingerprint: createHashValue(`${trialId}:waiting-quote`),
			expiresAt,
		},
	});
	const job = await client.generationJob.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			quoteId: quote.id,
			idempotencyKey: `waiting-${randomUUID()}`,
			productKey: "image-fast",
			catalogVersion: quote.catalogVersion,
			pricingVersion: quote.pricingVersion,
			creditsReserved: 4n,
			inputSnapshot: { kind: "image-to-image", prompt: "waiting" },
			pricingSnapshot: { settlementPolicy: { maxCharge: "4" } },
			status: "DISPATCH_QUEUED",
			serviceClass: "GUEST_SLOW",
			dispatchEligibleAt: new Date(now.getTime() + 60_000),
			guestTrialId: trialId,
			createdAt: now,
			updatedAt: now,
		},
	});
	const account = await client.creditAccount.create({
		data: { ownerType: "USER", ownerId, reservedCredits: 4n },
	});
	const lot = await client.creditLot.create({
		data: {
			accountId: account.id,
			grantReferenceKey: `guest-trial:${trialId}:grant`,
			grantedAmount: 4n,
			remainingAmount: 0n,
			reservedAmount: 4n,
			expiresAt,
		},
	});
	const reservation = await client.creditReservation.create({
		data: {
			accountId: account.id,
			jobId: job.id,
			amount: 4n,
			status: "ACTIVE",
		},
	});
	const allocation = await client.creditReservationAllocation.create({
		data: {
			reservationId: reservation.id,
			lotId: lot.id,
			amount: 4n,
		},
	});
	const ledgerEntries = await Promise.all(
		(["GRANT", "RESERVE"] as const).map((type) =>
			client.creditLedgerEntry.create({
				data: {
					accountId: account.id,
					lotId: lot.id,
					reservationId: type === "GRANT" ? null : reservation.id,
					type,
					amount: 4n,
					referenceKey: `${trialId}:waiting:${type.toLowerCase()}`,
					metadata: { guestTrialId: trialId, command: type },
				},
			}),
		),
	);
	const outbox = await client.outboxEvent.create({
		data: {
			eventType: "GENERATION_DISPATCH",
			aggregateType: "GENERATION_JOB",
			aggregateId: job.id,
			dedupeKey: `generation-dispatch:${job.id}:${job.version}`,
			payload: { jobId: job.id, version: job.version },
			availableAt: job.dispatchEligibleAt!,
		},
	});
	await client.guestMediaTrial.update({
		where: { id: trialId },
		data: { currentJobId: job.id },
	});
	return {
		ownerId,
		trialId,
		quoteId: quote.id,
		jobId: job.id,
		accountId: account.id,
		lotId: lot.id,
		reservationId: reservation.id,
		allocationId: allocation.id,
		ledgerIds: ledgerEntries.map((entry) => entry.id),
		outboxId: outbox.id,
	};
}

async function waitingGraphSnapshot(graph: WaitingTrialGraph) {
	const [quote, job, account, lot, reservation, allocation, ledgers, outbox] = await Promise.all([
		client.generationQuote.findUniqueOrThrow({ where: { id: graph.quoteId } }),
		client.generationJob.findUniqueOrThrow({ where: { id: graph.jobId } }),
		client.creditAccount.findUniqueOrThrow({ where: { id: graph.accountId } }),
		client.creditLot.findUniqueOrThrow({ where: { id: graph.lotId } }),
		client.creditReservation.findUniqueOrThrow({ where: { id: graph.reservationId } }),
		client.creditReservationAllocation.findUniqueOrThrow({
			where: { id: graph.allocationId },
		}),
		client.creditLedgerEntry.findMany({
			where: { id: { in: graph.ledgerIds } },
			orderBy: { referenceKey: "asc" },
		}),
		client.outboxEvent.findUniqueOrThrow({ where: { id: graph.outboxId } }),
	]);
	return { quote, job, account, lot, reservation, allocation, ledgers, outbox };
}

interface ConsumedTerminalGraph {
	ownerId: string;
	trialId: string;
	quoteId: string;
	jobId: string;
	attemptId: string;
	accountId: string;
	lotId: string;
	reservationId: string;
	allocationId: string;
	ledgerIds: string[];
	outboxId: string;
	sourceAssetId: string;
	resultAssetId: string;
}

async function createGuestCleanupDiagnosticsFixture(
	now: Date,
	output: { mimeType: string; verificationEngine: string } = {
		mimeType: "image/png",
		verificationEngine: "legacy",
	},
	evidence?: Parameters<typeof createConsumedTerminalTrialGraph>[1],
) {
	const graph = await createConsumedTerminalTrialGraph(now, evidence);
	const override = await client.runtimeConfigOverride.create({
		data: {
			configKey: "media.guestGeneration.enabled",
			version: 1,
			value: true,
			reason: "Guest cleanup diagnostics fixture",
			createdByUserId: graph.ownerId,
		},
	});
	const assets = [];
	for (const [index, kind] of (["INPUT", "OUTPUT"] as const).entries()) {
		const asset = await client.mediaAsset.create({
			data: {
				ownerType: "USER",
				ownerId: graph.ownerId,
				kind,
				status: "VERIFYING",
				retentionClass: "GUEST_TRIAL",
				deleteAfter: new Date(now.getTime() - (index === 0 ? 120 : 45) * 60_000),
				objectKey: `users/${graph.ownerId}/retained/${kind}.png`,
				mimeType: "image/png",
				byteSize: 128n,
				checksum: "a".repeat(64),
				...(index === 1 ? output : {}),
			},
		});
		await client.generationJobAsset.create({
			data: {
				jobId: graph.jobId,
				assetId: asset.id,
				assetChecksum: asset.checksum!,
				role: kind,
			},
		});
		assets.push(asset);
	}
	return { assets, override };
}

async function createConsumedTerminalTrialGraph(
	now: Date,
	evidence: { failureCode?: string; providerCostMicros?: bigint | null } = {},
): Promise<ConsumedTerminalGraph> {
	const ownerId = await createAnonymousOwner("consumed-terminal");
	const deletedAt = new Date(now.getTime() - 30_000);
	const source = await client.mediaAsset.create({
		data: {
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			status: "DELETED",
			retentionClass: "GUEST_TRIAL",
			deleteAfter: new Date(now.getTime() - 60_000),
			deletedAt,
			objectKey: `users/${ownerId}/consumed/source.png`,
			mimeType: "image/png",
			byteSize: 128n,
			checksum: "1".repeat(64),
		},
	});
	const result = await client.mediaAsset.create({
		data: {
			ownerType: "USER",
			ownerId,
			kind: "OUTPUT",
			status: "DELETED",
			retentionClass: "GUEST_TRIAL",
			deleteAfter: new Date(now.getTime() - 60_000),
			deletedAt,
			watermarkVersion: "guest-watermark-v1",
			watermarkedAt: new Date(now.getTime() - 120_000),
			objectKey: `users/${ownerId}/consumed/result.png`,
			mimeType: "image/png",
			byteSize: 256n,
			checksum: "2".repeat(64),
		},
	});
	const trialId = await createTrialEvidenceRow({
		ownerId,
		promotionPeriod: "consumed-terminal-period",
		evidenceExpiresAt: new Date(now.getTime() - 1),
		expiresAt: new Date(now.getTime() - 1),
		eligibility: "CONSUMED",
		riskState: "COMMITTED",
		providerBoundaryAt: new Date(now.getTime() - 120_000),
		terminalAt: new Date(now.getTime() - 90_000),
		consumedAt: new Date(now.getTime() - 90_000),
		sourceAssetId: source.id,
	});
	const quote = await client.generationQuote.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			productKey: "image-fast",
			catalogVersion: "catalog-retained-v1",
			pricingVersion: "pricing-retained-v1",
			credits: 4n,
			costMicros: 3500n,
			inputSnapshot: { kind: "image-to-image", sourceAssetId: source.id },
			pricingSnapshot: { settlementPolicy: { maxCharge: "4" } },
			moderationDecision: "ALLOW",
			moderationProvider: "test",
			moderationRuleVersion: "text-safety-v1",
			moderationReasonCode: "ALLOW",
			inputFingerprint: createHashValue(`${trialId}:quote`),
			expiresAt: new Date(now.getTime() - 1),
		},
	});
	const job = await client.generationJob.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			quoteId: quote.id,
			idempotencyKey: `consumed-${randomUUID()}`,
			productKey: "image-fast",
			catalogVersion: quote.catalogVersion,
			pricingVersion: quote.pricingVersion,
			creditsReserved: 4n,
			inputSnapshot: { kind: "image-to-image", sourceAssetId: source.id },
			pricingSnapshot: { settlementPolicy: { maxCharge: "4" } },
			status: "SUCCEEDED",
			serviceClass: "GUEST_SLOW",
			failureCode: evidence.failureCode,
			dispatchEligibleAt: new Date(now.getTime() - 180_000),
			guestTrialId: trialId,
			terminalAt: new Date(now.getTime() - 90_000),
		},
	});
	await client.generationJobAsset.createMany({
		data: [
			{
				jobId: job.id,
				assetId: source.id,
				assetChecksum: source.checksum!,
				role: "INPUT",
			},
			{
				jobId: job.id,
				assetId: result.id,
				assetChecksum: result.checksum!,
				role: "OUTPUT",
			},
		],
	});
	const attempt = await client.generationAttempt.create({
		data: {
			jobId: job.id,
			attemptNumber: 1,
			provider: "test",
			providerModelId: "test-retained-model",
			providerTaskId: `retained-${randomUUID()}`,
			status: "SUCCEEDED",
			providerCostMicros:
				evidence.providerCostMicros === undefined ? 3500n : evidence.providerCostMicros,
			requestSnapshot: { prompt: "retained" },
			responseSnapshot: { outputAssetId: result.id },
			submittedAt: new Date(now.getTime() - 120_000),
			completedAt: new Date(now.getTime() - 90_000),
		},
	});
	const account = await client.creditAccount.create({
		data: { ownerType: "USER", ownerId },
	});
	const lot = await client.creditLot.create({
		data: {
			accountId: account.id,
			grantReferenceKey: `guest-trial:${trialId}:grant`,
			grantedAmount: 4n,
			remainingAmount: 0n,
			expiresAt: new Date(now.getTime() - 1),
		},
	});
	const reservation = await client.creditReservation.create({
		data: {
			accountId: account.id,
			jobId: job.id,
			amount: 4n,
			settledAmount: 4n,
			status: "SETTLED",
		},
	});
	const allocation = await client.creditReservationAllocation.create({
		data: {
			reservationId: reservation.id,
			lotId: lot.id,
			amount: 4n,
			settledAmount: 4n,
		},
	});
	const ledgerEntries = await Promise.all(
		(["GRANT", "RESERVE", "SETTLE"] as const).map((type) =>
			client.creditLedgerEntry.create({
				data: {
					accountId: account.id,
					lotId: lot.id,
					reservationId: type === "GRANT" ? null : reservation.id,
					type,
					amount: 4n,
					referenceKey: `${trialId}:${type.toLowerCase()}`,
					metadata: { guestTrialId: trialId, command: type },
				},
			}),
		),
	);
	const outbox = await client.outboxEvent.create({
		data: {
			eventType: "MEDIA_OBJECT_DELETE",
			aggregateType: "MEDIA_ASSET",
			aggregateId: result.id,
			dedupeKey: `guest-trial:${trialId}:retained-cleanup`,
			payload: { assetId: result.id, objectKey: result.objectKey },
			status: "PROCESSED",
			processedAt: deletedAt,
		},
	});
	await client.guestMediaTrial.update({
		where: { id: trialId },
		data: { consumedJobId: job.id, cleanupOutboxEventId: outbox.id },
	});
	return {
		ownerId,
		trialId,
		quoteId: quote.id,
		jobId: job.id,
		attemptId: attempt.id,
		accountId: account.id,
		lotId: lot.id,
		reservationId: reservation.id,
		allocationId: allocation.id,
		ledgerIds: ledgerEntries.map((entry) => entry.id),
		outboxId: outbox.id,
		sourceAssetId: source.id,
		resultAssetId: result.id,
	};
}

async function consumedGraphSnapshot(graph: ConsumedTerminalGraph) {
	const [quote, job, attempt, account, lot, reservation, allocation, ledgers, outbox, assets] =
		await Promise.all([
			client.generationQuote.findUniqueOrThrow({ where: { id: graph.quoteId } }),
			client.generationJob.findUniqueOrThrow({ where: { id: graph.jobId } }),
			client.generationAttempt.findUniqueOrThrow({ where: { id: graph.attemptId } }),
			client.creditAccount.findUniqueOrThrow({ where: { id: graph.accountId } }),
			client.creditLot.findUniqueOrThrow({ where: { id: graph.lotId } }),
			client.creditReservation.findUniqueOrThrow({ where: { id: graph.reservationId } }),
			client.creditReservationAllocation.findUniqueOrThrow({
				where: { id: graph.allocationId },
			}),
			client.creditLedgerEntry.findMany({
				where: { id: { in: graph.ledgerIds } },
				orderBy: { referenceKey: "asc" },
			}),
			client.outboxEvent.findUniqueOrThrow({ where: { id: graph.outboxId } }),
			client.mediaAsset.findMany({
				where: { id: { in: [graph.sourceAssetId, graph.resultAssetId] } },
				orderBy: { kind: "asc" },
			}),
		]);
	return { quote, job, attempt, account, lot, reservation, allocation, ledgers, outbox, assets };
}

interface ExpiredLinkedTrialGraph {
	anonymousOwnerId: string;
	registeredUserId: string;
	trialId: string;
	jobId: string;
	intentId: string;
	grantId: string;
	linkedAt: Date;
}

async function createExpiredLinkedTrialGraph(now: Date): Promise<ExpiredLinkedTrialGraph> {
	const anonymousOwnerId = await createAnonymousOwner("linked-expired");
	const registered = await client.user.create({
		data: {
			name: "Linked Registered",
			email: `${randomUUID()}@example.test`,
			emailVerified: true,
			isAnonymous: false,
			createdAt: new Date(now.getTime() - 120_000),
			updatedAt: new Date(now.getTime() - 120_000),
		},
	});
	const linkedAt = new Date(now.getTime() - 60_000);
	const trialId = await createTrialEvidenceRow({
		ownerId: anonymousOwnerId,
		promotionPeriod: "linked-expired-period",
		evidenceExpiresAt: new Date(now.getTime() - 1),
		expiresAt: new Date(now.getTime() - 1),
		eligibility: "CONSUMED",
		riskState: "RELEASED",
		linkedAt,
		terminalAt: linkedAt,
		consumedAt: linkedAt,
	});
	const quote = await client.generationQuote.create({
		data: {
			ownerType: "USER",
			ownerId: anonymousOwnerId,
			submittedByUserId: anonymousOwnerId,
			productKey: "image-fast",
			catalogVersion: "catalog-linked-v1",
			pricingVersion: "pricing-linked-v1",
			credits: 4n,
			costMicros: 3500n,
			inputSnapshot: { kind: "image-to-image" },
			pricingSnapshot: { settlementPolicy: { maxCharge: "4" } },
			expiresAt: new Date(now.getTime() - 1),
		},
	});
	const job = await client.generationJob.create({
		data: {
			ownerType: "USER",
			ownerId: anonymousOwnerId,
			submittedByUserId: anonymousOwnerId,
			quoteId: quote.id,
			idempotencyKey: `linked-${randomUUID()}`,
			productKey: quote.productKey,
			catalogVersion: quote.catalogVersion,
			pricingVersion: quote.pricingVersion,
			creditsReserved: 4n,
			inputSnapshot: { kind: "image-to-image" },
			pricingSnapshot: { settlementPolicy: { maxCharge: "4" } },
			status: "SUCCEEDED",
			serviceClass: "GUEST_SLOW",
			guestTrialId: trialId,
			terminalAt: linkedAt,
		},
	});
	await client.guestMediaTrial.update({
		where: { id: trialId },
		data: { consumedJobId: job.id },
	});
	const intent = await client.guestLinkIntent.create({
		data: {
			trialId,
			anonymousOwnerId,
			promotionPeriod: "linked-expired-period",
			sourceSessionHash: createHashValue(`${trialId}:linked-session`),
			deviceHash: createHashValue(`${trialId}:linked-device`),
			returnPath: "/create",
			state: "LINKED",
			tokenHash: createHashValue(`${trialId}:link-token`),
			idempotencyKey: `linked-intent-${randomUUID()}`,
			registeredUserId: registered.id,
			createdAt: new Date(now.getTime() - 120_000),
			expiresAt: new Date(now.getTime() - 1),
			linkedAt,
		},
	});
	const grant = await client.guestResultAccessGrant.create({
		data: {
			trialId,
			guestJobId: job.id,
			registeredUserId: registered.id,
			grantTokenHash: createHashValue(`${trialId}:grant-token`),
			createdAt: new Date(now.getTime() - 120_000),
			expiresAt: new Date(now.getTime() - 1),
		},
	});
	return {
		anonymousOwnerId,
		registeredUserId: registered.id,
		trialId,
		jobId: job.id,
		intentId: intent.id,
		grantId: grant.id,
		linkedAt,
	};
}

interface TrialEvidenceSnapshot {
	id: string;
	ownerId: string | null;
	promotionPeriod: string;
	eligibility?: string;
	riskState?: string;
	frozenQuotedRiskMicros?: number;
	currentJobId?: string | null;
	consumedJobId?: string | null;
	cleanupOutboxEventId?: string | null;
	sourceSessionHash: string | null;
	deviceHash: string | null;
	ipHash: string | null;
	subnetHash: string | null;
	idempotencyFingerprint: string | null;
	abuseEvidenceExpiresAt?: string;
	abuseEvidenceDeletedAt?: string | null;
	linkedAt?: string | null;
}

async function createTrialEvidenceRow(input: {
	id?: string;
	ownerId: string;
	promotionPeriod: string;
	evidenceExpiresAt: Date;
	expiresAt: Date;
	eligibility?: "AVAILABLE" | "IN_FLIGHT" | "CONSUMED" | "EXPIRED";
	riskState?: "HELD" | "COMMITTED" | "RELEASED";
	linkedAt?: Date;
	providerBoundaryAt?: Date;
	terminalAt?: Date;
	consumedAt?: Date;
	sourceAssetId?: string;
}): Promise<string> {
	const id = input.id ?? randomUUID();
	const createdAt = new Date(input.expiresAt.getTime() - 24 * 60 * 60_000);
	const projectedDispatchAt = new Date(createdAt.getTime() + 60_000);
	const estimateExpiresAt = new Date(createdAt.getTime() + 120_000);
	const row = {
		id,
		ownerId: input.ownerId,
		promotionPeriod: input.promotionPeriod,
		eligibility: input.eligibility ?? "AVAILABLE",
		sponsorCredits: "5",
		sourceAssetId: input.sourceAssetId,
		sourceSessionHash: createHashValue(`${id}:session`),
		deviceHash: createHashValue(`${id}:device`),
		ipHash: createHashValue(`${id}:ip`),
		subnetHash: createHashValue(`${id}:subnet`),
		capabilityVersion: "guest-evidence-v1",
		idempotencyFingerprint: createHashValue(`${id}:idempotency`),
		replacementCount: 0,
		frozenQuotedRiskMicros: "3500",
		riskState: input.riskState ?? "RELEASED",
		projectedDispatchAt: projectedDispatchAt.toISOString(),
		estimateExpiresAt: estimateExpiresAt.toISOString(),
		createdAt: createdAt.toISOString(),
		updatedAt: createdAt.toISOString(),
		linkedAt: input.linkedAt?.toISOString(),
		providerBoundaryAt: input.providerBoundaryAt?.toISOString(),
		terminalAt: input.terminalAt?.toISOString(),
		consumedAt: input.consumedAt?.toISOString(),
		expiresAt: input.expiresAt.toISOString(),
		abuseEvidenceExpiresAt: input.evidenceExpiresAt.toISOString(),
		abuseEvidenceDeletedAt: null,
	};
	await client.$executeRaw`
		INSERT INTO "guest_media_trial"
		SELECT *
		FROM jsonb_populate_record(NULL::"guest_media_trial", ${JSON.stringify(row)}::jsonb)
	`;
	return id;
}

async function trialEvidenceSnapshot(trialId: string): Promise<TrialEvidenceSnapshot> {
	const rows = await client.$queryRaw<Array<{ trial: TrialEvidenceSnapshot }>>`
		SELECT to_jsonb(trial) AS "trial"
		FROM "guest_media_trial" trial
		WHERE trial."id" = ${trialId}
	`;
	if (!rows[0]) throw new Error(`Missing guest trial ${trialId}`);
	return rows[0].trial;
}

function asDate(value: string | null | undefined): Date | null {
	return value ? new Date(value) : null;
}

function assertSafeTestDatabaseUrl(
	value: string | undefined,
	databaseUrl: string | undefined,
): void {
	if (!value) throw new Error("TEST_DATABASE_URL is required");
	if (value === databaseUrl) throw new Error("TEST_DATABASE_URL must differ from DATABASE_URL");
	const parsed = new URL(value);
	const pathname = parsed.pathname.toLowerCase();
	const databaseName = pathname.slice(1);
	if (
		parsed.hostname !== "127.0.0.1" ||
		pathname === "/ezpic" ||
		pathname === "/ezpic_testing" ||
		!/(^|[_-])(test|testing)([_-]|$)/.test(databaseName)
	) {
		throw new Error("TEST_DATABASE_URL must target a dedicated loopback testing database");
	}
}
