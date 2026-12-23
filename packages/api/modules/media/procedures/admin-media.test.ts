import { call } from "@orpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database", () => ({
	getAdminMediaDiagnostics: vi.fn(),
	getAdminMediaHealth: vi.fn(),
	getAdminMediaTotals: vi.fn(),
	getAdminGuestDiagnostics: vi.fn(),
	listAdminUncertainGenerationAttempts: vi.fn(),
	listAdminMediaAudit: vi.fn(),
	replayPersistedMediaEvent: vi.fn(),
	requeueAdminMediaVerification: vi.fn(),
	resolveAdminUncertainSubmission: vi.fn(),
	retryAdminMediaJobStage: vi.fn(),
	setAdminMediaRuntimeOverride: vi.fn(),
	rollbackAdminMediaRuntimeOverride: vi.fn(),
}));
vi.mock("@repo/database/client", () => ({ db: {} }));
vi.mock("../lib/guest-capability", () => ({
	loadGuestCapability: vi.fn(async () => ({
		config: { productKey: "image-nano-banana-2-lite" },
		snapshot: {
			enabled: true,
			reason: null,
			disabledProducts: [],
		},
	})),
}));

import { auth } from "@repo/auth";
import {
	getAdminMediaDiagnostics,
	listAdminUncertainGenerationAttempts,
	listAdminMediaAudit,
	replayPersistedMediaEvent,
	requeueAdminMediaVerification,
	resolveAdminUncertainSubmission,
	retryAdminMediaJobStage,
	setAdminMediaRuntimeOverride,
} from "@repo/database";

import { listMediaAuditLog } from "./admin-audit-log";
import { adminMediaDiagnostics, listUncertainGenerationAttempts } from "./admin-diagnostics";
import {
	replayMediaEvent,
	requeueMediaVerification,
	resolveUncertainSubmission,
	retryMediaJobStage,
	setMediaRuntimeOverride,
} from "./admin-operations";

const context = { context: { headers: new Headers() } };

describe("media administration authorization and safe DTOs", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("GUEST_MEDIA_ENABLED", "true");
		vi.stubEnv("GUEST_PROMOTION_PERIOD", "review-period");
		vi.stubEnv("GUEST_RISK_BUDGET_MICROS", "100000");
	});

	afterEach(() => vi.unstubAllEnvs());

	it("rejects diagnostics before touching the database for non-admin users", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "user_1", role: "user" },
			session: { id: "session_1" },
		} as never);

		await expect(call(adminMediaDiagnostics, undefined, context)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(getAdminMediaDiagnostics).not.toHaveBeenCalled();
	});

	it("rejects uncertain-attempt recovery diagnostics before touching the database for non-admin users", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "user_1", role: "user" },
			session: { id: "session_1" },
		} as never);

		await expect(
			call(listUncertainGenerationAttempts, { limit: 20 }, context),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(listAdminUncertainGenerationAttempts).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"returns only allowlisted aggregate diagnostics (unlimited=%s)",
		async (unlimited) => {
			if (unlimited) {
				vi.stubEnv("GUEST_RISK_BUDGET_MICROS", "unlimited");
				vi.stubEnv("GUEST_HARD_BUDGET_MICROS", "unlimited");
			}
			vi.mocked(auth.api.getSession).mockResolvedValue({
				user: { id: "admin_1", role: "admin" },
				session: { id: "session_1" },
			} as never);
			vi.mocked(getAdminMediaDiagnostics).mockResolvedValue({
				generatedAt: "2026-08-14T00:00:00.000Z",
				queue: { depth: 4, oldestAgeSeconds: 12, stalledJobs: 1, needsReconciliation: 2 },
				outbox: { pending: 2, deadLetter: 0, oldestAgeSeconds: 5 },
				generation: { succeeded: 3, failed: 1, running: 0 },
				storage: { readyAssets: 3, readyBytes: "1200", reservedBytes: "10" },
				credits: { spendable: "40", reserved: "5", debt: "0", settled: "20" },
				events: {
					generationFailed: 0,
					payment: {
						failed: {
							count: 1,
							items: [
								{
									id: "payment_failed_1",
									status: "FAILED",
									attemptCount: 2,
									lastTriggerAttempt: 2,
									lastAttemptAt: "2026-08-14T00:00:00.000Z",
									lastErrorClass: "TRANSIENT",
								},
							],
						},
						deadLetter: { count: 0, items: [] },
						ignored: { count: 0, items: [] },
					},
				},
				stripeReconciliation: {
					checkpoint: null,
					issues: { openCount: 0, items: [] },
					historicalRefunds: { needsReviewCount: 0, missingLifecycleCount: 0, items: [] },
				},
				overrides: [],
				guest: {
					admission: {
						accepted: 3,
						deniedByReason: [{ reason: "QUEUE_CAPACITY", count: 2 }],
					},
					queue: {
						depth: 4,
						oldestAgeSeconds: 301,
						waitMs: { p50: 80_000, p95: 140_000, sampleCount: 3, invalidSampleCount: 0 },
						expiredBeforeDispatch: 1,
					},
					risk: {
						utilizationPercent: unlimited ? null : 80,
						state: unlimited ? "UNLIMITED" : "SLOW",
					},
					sponsorCredits: { granted: "12", reserved: "4", settled: "8", released: "0" },
					attempts: {
						accepted: 2,
						rejected: 0,
						uncertain: 1,
						uncertainOlderThanTenMinutes: 1,
						billingEvidencePresent: 2,
						billingEvidenceMissing: 1,
						billingMismatch: 0,
					},
					moderation: { approved: 2, rejected: 1, errors: 0, errorRate: 0 },
					watermark: { succeeded: 2, failed: 0 },
					resultAccess: { ready: 2, grantsCompleted: 1, expiredGrants: 0 },
					cleanup: {
						expiredAssets: 1,
						overdueAssets: 1,
						deadLetterEvents: 0,
						oldestOverdueSeconds: 42,
					},
					controls: {
						environmentEnabled: false,
						runtimeEnabled: false,
						admissionOpen: false,
						unavailableReason: null,
						automaticClosureReasons: ["QUEUE_AGE"],
					},
					rawIp: "203.0.113.8",
					deviceHash: "fixture-secret-do-not-return",
					prompt: "fixture-secret-do-not-return",
					providerPayload: { costMicros: 1234 },
				},
			} as never);

			const result = await call(adminMediaDiagnostics, undefined, context);
			expect(getAdminMediaDiagnostics).toHaveBeenCalledWith(
				{},
				{
					guestEnvironmentEnabled: true,
					guestPromotionPeriod: "review-period",
					guestRiskBudgetMicros: unlimited ? null : 100_000n,
				},
			);
			const serialized = JSON.stringify(result);
			expect(Object.keys(result).sort()).toEqual(
				[
					"generatedAt",
					"queue",
					"outbox",
					"generation",
					"storage",
					"credits",
					"events",
					"stripeReconciliation",
					"overrides",
					"guest",
				].sort(),
			);
			expect(serialized).not.toMatch(
				/prompt|rawPayload|requestBody|responseBody|envelope|secret|signature|signedUrl|objectKey|sourceUrl|token|url|"providers?":|providerEventId|providerObjectId|providerRefundId|providerCost|costMicros|marginMicros|providerModelId|providerTaskId/i,
			);
			expect(serialized).not.toContain("fixture-secret-do-not-return");
			expect(result.queue.depth).toBe(4);
			expect(result.guest).toEqual({
				admission: {
					accepted: 3,
					deniedByReason: [{ reason: "QUEUE_CAPACITY", count: 2 }],
				},
				queue: {
					depth: 4,
					oldestAgeSeconds: 301,
					waitMs: { p50: 80_000, p95: 140_000, sampleCount: 3, invalidSampleCount: 0 },
					expiredBeforeDispatch: 1,
				},
				risk: {
					utilizationPercent: unlimited ? null : 80,
					state: unlimited ? "UNLIMITED" : "SLOW",
				},
				sponsorCredits: { granted: "12", reserved: "4", settled: "8", released: "0" },
				attempts: {
					accepted: 2,
					rejected: 0,
					uncertain: 1,
					uncertainOlderThanTenMinutes: 1,
					billingEvidencePresent: 2,
					billingEvidenceMissing: 1,
					billingMismatch: 0,
				},
				moderation: { approved: 2, rejected: 1, errors: 0, errorRate: 0 },
				watermark: { succeeded: 2, failed: 0 },
				resultAccess: { ready: 2, grantsCompleted: 1, expiredGrants: 0 },
				cleanup: {
					expiredAssets: 1,
					overdueAssets: 1,
					deadLetterEvents: 0,
					oldestOverdueSeconds: 42,
				},
				controls: {
					environmentEnabled: false,
					runtimeEnabled: false,
					admissionOpen: false,
					unavailableReason: null,
					automaticClosureReasons: ["QUEUE_AGE"],
				},
			});
			expect(result.events.payment.failed.items).toEqual([
				{
					id: "payment_failed_1",
					status: "FAILED",
					attemptCount: 2,
					lastTriggerAttempt: 2,
					lastAttemptAt: "2026-08-14T00:00:00.000Z",
					lastErrorClass: "TRANSIENT",
				},
			]);
		},
	);

	it("returns a redacted uncertain-attempt recovery DTO only to administrators", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "admin_1", role: "admin" },
			session: { id: "session_1" },
		} as never);
		vi.mocked(listAdminUncertainGenerationAttempts).mockResolvedValue([
			{
				ids: {
					attemptId: "attempt_1",
					jobId: "job_1",
					reservationId: "reservation_1",
				},
				selection: {
					productKey: "image-nano-banana-2-lite",
					skuKey: "nano-banana-2-lite-1k",
					aspectRatio: "auto",
				},
				route: { provider: "kie", providerModelId: "private-model" },
				status: { attempt: "NEEDS_RECONCILIATION", job: "NEEDS_RECONCILIATION" },
				timestamps: {
					createdAt: "2026-08-23T00:00:00.000Z",
					updatedAt: "2026-08-23T00:01:00.000Z",
					submittedAt: "2026-08-23T00:00:10.000Z",
					completedAt: null,
					lastProviderEventAt: null,
					nextReconcileAt: null,
				},
				retryCount: 2,
				reservationStatus: "ACTIVE",
				reasonCode: "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
				providerTaskId: "provider-task-secret",
				providerStatusUrl: "https://queue.fal.run/secret",
				responseSnapshot: { signedUrl: "https://cdn.example/output?signature=secret" },
			},
		] as never);

		const result = await call(listUncertainGenerationAttempts, { limit: 20 }, context);

		expect(listAdminUncertainGenerationAttempts).toHaveBeenCalledWith(
			{ limit: 20 },
			expect.anything(),
			expect.arrayContaining([
				expect.objectContaining({
					productKey: "image-gpt-image-2",
					skuCells: expect.arrayContaining([expect.objectContaining({ skuKey: "gpt-image-2-1k" })]),
				}),
			]),
		);
		expect(
			JSON.stringify(vi.mocked(listAdminUncertainGenerationAttempts).mock.calls[0]?.[2]),
		).not.toMatch(/provider|modelId|cost|credential|secret/i);
		expect(result).toEqual({
			items: [
				{
					ids: { attemptId: "attempt_1", jobId: "job_1", reservationId: "reservation_1" },
					selection: {
						productKey: "image-nano-banana-2-lite",
						skuKey: "nano-banana-2-lite-1k",
						aspectRatio: "auto",
					},
					status: { attempt: "NEEDS_RECONCILIATION", job: "NEEDS_RECONCILIATION" },
					timestamps: {
						createdAt: "2026-08-23T00:00:00.000Z",
						updatedAt: "2026-08-23T00:01:00.000Z",
						submittedAt: "2026-08-23T00:00:10.000Z",
						completedAt: null,
						lastProviderEventAt: null,
						nextReconcileAt: null,
					},
					retryCount: 2,
					reservationStatus: "ACTIVE",
					reasonCode: "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
				},
			],
		});
		expect(JSON.stringify(result)).not.toMatch(
			/"route":|"provider":|providerModelId|providerTaskId|providerStatusUrl|responseSnapshot|signature|token|secret|costMicros|marginMicros/i,
		);
	});

	it("paginates audit records without exposing before, after, or metadata JSON", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "admin_1", role: "admin" },
			session: { id: "session_1" },
		} as never);
		vi.mocked(listAdminMediaAudit).mockResolvedValue({
			items: [
				{
					id: "audit_1",
					actorUserId: "admin_1",
					action: "MEDIA_EVENT_REPLAYED",
					targetType: "PAYMENT_EVENT",
					targetId: "event_1",
					createdAt: "2026-08-14T00:00:00.000Z",
				},
			],
			nextCursor: null,
		} as never);

		const result = await call(listMediaAuditLog, { limit: 20 }, context);
		expect(result.items[0]).toEqual({
			id: "audit_1",
			actorUserId: "admin_1",
			action: "MEDIA_EVENT_REPLAYED",
			targetType: "PAYMENT_EVENT",
			targetId: "event_1",
			createdAt: "2026-08-14T00:00:00.000Z",
		});
		expect(JSON.stringify(result)).not.toMatch(/metadata|before|after|prompt/i);
	});
});

describe("media administration mutations", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "admin_1", role: "admin" },
			session: { id: "session_1" },
		} as never);
	});

	it("passes an idempotency key and actor to safe persisted-event replay", async () => {
		vi.mocked(replayPersistedMediaEvent).mockResolvedValue({
			replayed: false,
			eventId: "event_1",
		} as never);
		await call(
			replayMediaEvent,
			{
				eventKind: "PAYMENT",
				eventId: "event_1",
				idempotencyKey: "operation-123",
				reason: "Retry after dependency recovery",
			},
			context,
		);
		expect(replayPersistedMediaEvent).toHaveBeenCalledWith(
			expect.objectContaining({ actorUserId: "admin_1", idempotencyKey: "operation-123" }),
			expect.anything(),
		);
	});

	it("requeues verification through the audited generation-aware database command", async () => {
		vi.mocked(requeueAdminMediaVerification).mockResolvedValue({
			assetId: "asset_1",
			generation: 3,
			replayed: false,
		});

		await call(
			requeueMediaVerification,
			{
				assetId: "asset_1",
				idempotencyKey: "moderation-operation-123",
				reason: "Re-run the failed asset with the current moderation policy",
			},
			context,
		);

		expect(requeueAdminMediaVerification).toHaveBeenCalledWith(
			expect.objectContaining({
				assetId: "asset_1",
				actorUserId: "admin_1",
				idempotencyKey: "moderation-operation-123",
				currentVerification: {
					provider: process.env.MEDIA_SAFETY_ADAPTER ?? "test",
					ruleVersion: expect.stringMatching(/^media-safety-/),
					policyVersion: expect.stringMatching(/^media-policy-/),
				},
			}),
			expect.anything(),
		);
	});

	it("only accepts explicitly safe job stages", async () => {
		vi.mocked(retryAdminMediaJobStage).mockResolvedValue({
			replayed: false,
			jobId: "job_1",
			stage: "FINALIZE",
		} as never);
		await expect(
			call(
				retryMediaJobStage,
				{
					jobId: "job_1",
					stage: "SUBMIT_PROVIDER" as never,
					idempotencyKey: "operation-123",
					reason: "Unsafe duplicate submission",
				},
				context,
			),
		).rejects.toBeDefined();
		expect(retryAdminMediaJobStage).not.toHaveBeenCalled();
	});

	it("requires provider evidence and a task ID before accepting uncertain submissions", async () => {
		await expect(
			call(
				resolveUncertainSubmission,
				{
					attemptId: "attempt_1",
					resolution: "ACCEPTED",
					providerEvidenceReference: "provider-case-12345",
					idempotencyKey: "operation-123",
					reason: "Provider confirmed the uncertain submission",
				},
				context,
			),
		).rejects.toBeDefined();
		expect(resolveAdminUncertainSubmission).not.toHaveBeenCalled();

		vi.mocked(resolveAdminUncertainSubmission).mockResolvedValue({ replayed: false } as never);
		await call(
			resolveUncertainSubmission,
			{
				attemptId: "attempt_1",
				resolution: "ACCEPTED",
				providerTaskId: "provider-task-1",
				providerEvidenceReference: "provider-case-12345",
				idempotencyKey: "operation-124",
				reason: "Provider confirmed the uncertain submission",
			},
			context,
		);
		expect(resolveAdminUncertainSubmission).toHaveBeenCalledWith(
			expect.objectContaining({
				actorUserId: "admin_1",
				providerTaskId: "provider-task-1",
				resolution: "ACCEPTED",
			}),
			expect.anything(),
		);
	});

	const pause = {
		enabled: false,
		idempotencyKey: "operation-123",
		reason: "Pause new generation requests",
	};
	it.each([
		["GLOBAL", undefined, "media.generation.enabled"],
		["VIDEO", undefined, "media.video.enabled"],
		["VIDEO_ACCESS", undefined, "media.video.authenticated.enabled"],
		["MODEL", "video-seedance-2-6", "media.model.video-seedance-2-6.enabled"],
	] as const)("maps %s to a known switch", async (scope, productKey, configKey) => {
		await call(setMediaRuntimeOverride, { ...pause, scope, productKey }, context);
		expect(setAdminMediaRuntimeOverride).toHaveBeenCalledWith(
			expect.objectContaining({ configKey, value: false, actorUserId: "admin_1" }),
			expect.anything(),
		);
	});
	it.each([
		["VIDEO", "video-seedance-2-6"],
		["MODEL", undefined],
		["MODEL", "video-nonexistent"],
		["MODEL", "video-seedance-1-5-pro"],
		["MODEL", "video-minimax-h3-turbo"],
	] as const)("rejects unsupported %s switch %s", async (scope, productKey) => {
		await expect(
			call(setMediaRuntimeOverride, { ...pause, scope, productKey }, context),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(setAdminMediaRuntimeOverride).not.toHaveBeenCalled();
	});
	it("denies non-admin changes to the video audience", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "user_1", role: "user" },
			session: { id: "session_1" },
		} as never);
		await expect(
			call(setMediaRuntimeOverride, { ...pause, scope: "VIDEO_ACCESS" }, context),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(setAdminMediaRuntimeOverride).not.toHaveBeenCalled();
	});
	it("uses logical product keys for model overrides", async () => {
		vi.mocked(setAdminMediaRuntimeOverride).mockResolvedValue({
			id: "override_1",
			version: 2,
			replayed: false,
		} as never);
		await call(
			setMediaRuntimeOverride,
			{
				scope: "MODEL",
				productKey: "image-fast",
				enabled: false,
				idempotencyKey: "operation-123",
				reason: "Provider error rate exceeded threshold",
			},
			context,
		);
		expect(setAdminMediaRuntimeOverride).toHaveBeenCalledWith(
			expect.objectContaining({ configKey: "media.model.image-fast.enabled", value: false }),
			expect.anything(),
		);
	});
});
