import { createHash } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import {
	FalProviderAdapter,
	GeminiProviderAdapter,
	KieProviderAdapter,
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
	ReplicateProviderAdapter,
	TestMediaSafetyAdapter,
	createRouteGraphSnapshot,
	type ProviderKey,
} from "@repo/ai";
import {
	DEFAULT_PRODUCT_CONFIG,
	KIE_GOOGLE_REJECTION_MESSAGE,
	LEGACY_OUTPUT_MODERATION_BILLING_POLICY,
	OUTPUT_MODERATION_BILLING_POLICY,
} from "@repo/config";
import {
	beginGuestLinkIntentTransaction,
	claimOutputModerationGraceInTransaction,
	runSerializable,
	completeGuestLinkIntentTransaction,
	createCreditGrant,
	createGenerationJobTransaction,
	createRuntimeConfigOverride,
	revertRuntimeConfigOverride,
	resolveAdminUncertainSubmission,
	resolveAdminKieZeroCostRejection,
	wakeKieGenerationAttempt,
	claimOutboxBatch,
	completeOutboxEvent,
	releaseOutboxEvent,
	deferOutboxEvent,
	getSubmittedGenerationContinuation,
} from "@repo/database";
import { PrismaClient, type Prisma } from "@repo/database/generated-client";
import { hasOwnedHeldKiePolicyRejection } from "@repo/database/media-job-status";
import { MediaValidationError } from "@repo/storage";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isExplicitGuestVerificationTarget } from "../../../../tests/load/guest-verification-target";
import { isExplicitVideoVerificationTarget } from "../../../../tests/load/video-verification-target";
import { providerCapacityForTestRequests } from "../../../database/test-support/provider-dispatch-capacity";
import { DispatchAdmissionBlockedError, ProviderEventPhaseHeldError } from "../contracts";
import {
	createDatabaseDispatchStore,
	createFinalizationDependencies,
	createDatabaseFinalizationStore,
	createDatabaseProviderEventStore,
	createDatabaseReconciliationStore,
	createDatabaseSettlementStore,
	createDatabaseVerifyUploadDependencies,
	resolveDatabaseDispatchRoute,
	stageRetrievedKieFailure,
	type DispatchRuntimeOptions,
} from "../runtime";
import { deliverOutboxEvent } from "./deliver-outbox-event";
import { dispatchGeneration } from "./dispatch-generation";
import { dispatchOutbox } from "./dispatch-outbox";
import { finalizeMedia } from "./finalize-media";
import { reconcileGenerations } from "./reconcile-generations";
import { settleGeneration } from "./settle-generation";
import { verifyUpload } from "./verify-upload";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_EXECUTABLE_PROVIDERS = new Set<ProviderKey>(["replicate", "fal", "kie", "gemini"]);
// This suite intentionally replays immutable pre-Kie quote snapshots to protect historical job
// recovery. New jobs are covered by the current Kie SKU fixtures in the focused runtime tests.
const LEGACY_CATALOG_VERSION = "2026-08-13.1";
const LEGACY_PRICING_VERSION = "2026-08-13.1";
let client: PrismaClient;
let observedQueries: string[] = [];
let mockProviderConcurrency: string;

function createTestDispatchStore(options: Omit<DispatchRuntimeOptions, "enabledProviders"> = {}) {
	return createDatabaseDispatchStore(client, {
		createSignedReadUrl: async () => "https://private.example/runtime-input.png",
		...options,
		// A bounded simulated-provider budget above the existing test rows; historical
		// uncertain attempts stay intact. This is never a production quota default.
		environment: {
			...process.env,
			...options.environment,
			VIDEO_RUNTIME_CONFIG: undefined,
			VIDEO_V1_PROVIDER_CONCURRENCY: mockProviderConcurrency,
		},
		enabledProviders: TEST_EXECUTABLE_PROVIDERS,
	});
}

describe("production media runtime stores", () => {
	beforeAll(async () => {
		assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
		const observed = new PrismaClient({
			adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL! }),
			log: [{ level: "query", emit: "event" }],
		});
		observed.$on("query", ({ query }) => observedQueries.push(query));
		client = observed;
		// Fewer than 64 Kie sends are created by this suite's mocked-provider cases.
		mockProviderConcurrency = await providerCapacityForTestRequests(client, 64);
	});

	afterAll(async () => client?.$disconnect());

	it.each(["provider-response", undefined] as const)(
		"persists provider diagnostic for rejected submission origin %s",
		async (messageOrigin) => {
			const seeded = await seedReservedJob("image-nano-banana-2-lite");
			const store = createTestDispatchStore();
			const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
			if (!claim || "deferred" in claim || "phaseOwnershipLost" in claim)
				throw new Error("Expected dispatch claim");
			await store.recordRejectedSubmission(claim.attemptId, {
				code: "HTTP_400",
				retryable: false,
				messageOrigin,
				message:
					'Unsupported image parameters {"authorization":"opaque-secret"} https://private.invalid/input?signature=hidden',
			});
			const attempt = await client.generationAttempt.findUniqueOrThrow({
				where: { id: claim.attemptId },
			});
			expect(attempt).toMatchObject({
				status: "FAILED",
				uncertainSubmission: false,
				errorSnapshot: {
					code: "HTTP_400",
					retryable: false,
					providerDiagnostic: {
						version: 1,
						attemptId: attempt.id,
						provider: "kie",
						source: messageOrigin ? "AUTHENTICATED_SUBMISSION" : "INTERNAL_DIAGNOSTIC",
						message: expect.stringContaining("Unsupported image parameters"),
					},
				},
			});
			expect(JSON.stringify(attempt.errorSnapshot)).not.toMatch(
				/opaque-secret|private\.invalid|signature=hidden/,
			);
			expect(
				await client.generationJob.findUniqueOrThrow({
					where: { id: seeded.jobId },
					include: { reservation: true },
				}),
			).toMatchObject({
				status: "FINALIZING",
				failureCode: "PROVIDER_UNAVAILABLE",
				reservation: { status: "ACTIVE" },
			});
		},
	);

	it.each(["ACCEPTED", "REJECTED"] as const)(
		"retains provider diagnostic across uncertain submission retry and manual recovery %s",
		async (resolution) => {
			const seeded = await seedReservedJob("image-nano-banana-2-lite");
			const dispatch = createTestDispatchStore();
			const claim = await dispatch.claimDispatch({ jobId: seeded.jobId, version: 0 });
			if (!claim || "deferred" in claim || "phaseOwnershipLost" in claim)
				throw new Error("Expected dispatch claim");
			await dispatch.recordUncertainSubmission(claim.attemptId, {
				classification: "ambiguous_http",
				phase: "post_send",
				statusCode: 503,
				failure: {
					code: "HTTP_503",
					message: "Upstream capacity exhausted",
					retryable: false,
					messageOrigin: "provider-response",
				},
			});
			await client.generationAttempt.update({
				where: { id: claim.attemptId },
				data: { nextReconcileAt: new Date(0), submittedAt: new Date(Date.now() - 40 * 60_000) },
			});
			const store = createDatabaseReconciliationStore(client);
			const [lease] = await store.claimStale({
				attemptId: claim.attemptId,
				limit: 1,
				leaseSeconds: 60,
				now: new Date(),
			});
			expect(lease).toBeDefined();
			await store.releaseReconciliationLease(lease!, "PROVIDER_QUERY_UNAVAILABLE", new Date(0));
			const [retry] = await store.claimStale({
				attemptId: claim.attemptId,
				limit: 1,
				leaseSeconds: 60,
				now: new Date(),
			});
			expect(retry).toBeDefined();
			await store.markUncertainForManualReconciliation(retry!);
			expect(
				await client.generationAttempt.findUniqueOrThrow({ where: { id: claim.attemptId } }),
			).toMatchObject({
				status: "NEEDS_RECONCILIATION",
				uncertainSubmission: true,
				errorSnapshot: {
					providerDiagnostic: {
						source: "AUTHENTICATED_SUBMISSION",
						message: "Upstream capacity exhausted",
					},
				},
			});
			expect(
				await client.generationJob.findUniqueOrThrow({
					where: { id: seeded.jobId },
					include: { reservation: true },
				}),
			).toMatchObject({ status: "NEEDS_RECONCILIATION", reservation: { status: "ACTIVE" } });
			await resolveAdminUncertainSubmission(
				{
					attemptId: claim.attemptId,
					resolution,
					...(resolution === "ACCEPTED"
						? { providerTaskId: `recovered-${crypto.randomUUID()}` }
						: {}),
					providerEvidenceReference: "Diagnostic fixture provider dashboard evidence",
					actorUserId: "diagnostic-test-admin",
					idempotencyKey: `diagnostic-${crypto.randomUUID()}`,
					reason: "Authenticated provider dashboard confirms the original task status",
				},
				client,
			);
			expect(
				await client.generationAttempt.findUniqueOrThrow({ where: { id: claim.attemptId } }),
			).toMatchObject({
				status: resolution === "ACCEPTED" ? "SUBMITTED" : "FAILED",
				uncertainSubmission: false,
				errorSnapshot: {
					providerDiagnostic: {
						source: "AUTHENTICATED_SUBMISSION",
						message: "Upstream capacity exhausted",
					},
				},
			});
		},
	);

	it.each([false, true])(
		"persists authenticated provider diagnostic with manual hold already present %s",
		async (alreadyHeld) => {
			const seeded = await seedPendingProviderJob("image-nano-banana-2-lite");
			await client.generationAttempt.update({
				where: { id: seeded.attemptId },
				data: { nextReconcileAt: new Date(0) },
			});
			const store = createDatabaseReconciliationStore(client);
			const [lease] = await store.claimStale({
				attemptId: seeded.attemptId,
				limit: 1,
				leaseSeconds: 60,
				now: new Date(),
			});
			expect(lease).toBeDefined();
			if (alreadyHeld) {
				await client.generationAttempt.update({
					where: { id: seeded.attemptId },
					data: { status: "NEEDS_RECONCILIATION", uncertainSubmission: true },
				});
				await client.generationJob.update({
					where: { id: seeded.jobId },
					data: { status: "NEEDS_RECONCILIATION" },
				});
			}
			const adapter = new KieProviderAdapter({
				apiKey: "opaque-provider-secret",
				fetch: responseFetch(200, {
					code: 200,
					data: {
						taskId: seeded.providerTaskId,
						state: "fail",
						failCode: "422",
						failMsg:
							"Upstream capacity exhausted opaque-provider-secret https://private.invalid/input?signature=hidden",
					},
				}),
			});
			const snapshot = await adapter.retrieve({
				providerTaskId: seeded.providerTaskId,
				statusUrl: `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${seeded.providerTaskId}`,
			});
			await store.recordReconciled(lease!, snapshot, await adapter.normalizeResult(snapshot));
			const attempt = await client.generationAttempt.findUniqueOrThrow({
				where: { id: seeded.attemptId },
			});
			expect(attempt).toMatchObject({
				status: alreadyHeld ? "NEEDS_RECONCILIATION" : "FAILED",
				uncertainSubmission: alreadyHeld,
				errorSnapshot: {
					providerDiagnostic: {
						attemptId: seeded.attemptId,
						provider: "kie",
						providerTaskId: seeded.providerTaskId,
						source: "AUTHENTICATED_RETRIEVAL",
						observedAt: snapshot.retrieval!.observedAt,
						message: expect.stringContaining("Upstream capacity exhausted"),
					},
				},
			});
			expect(JSON.stringify(attempt.errorSnapshot)).not.toMatch(
				/opaque-provider-secret|private\.invalid|signature=hidden/,
			);
			expect(
				await client.generationJob.findUniqueOrThrow({
					where: { id: seeded.jobId },
					include: { reservation: true },
				}),
			).toMatchObject({
				status: alreadyHeld ? "NEEDS_RECONCILIATION" : "FINALIZING",
				reservation: { status: "ACTIVE" },
			});
			expect(
				await client.creditLedgerEntry.count({ where: { referenceKey: `settle:${seeded.jobId}` } }),
			).toBe(0);
			const event = await createProviderEvent(
				"kie",
				seeded.providerTaskId,
				"failed",
				new Date(),
				1n,
			);
			const callbackStore = createDatabaseProviderEventStore(client);
			const claim = await callbackStore.claimProviderEvent(event.id);
			if (!alreadyHeld) {
				expect(claim).toBeNull();
				expect(
					await client.outboxEvent.count({
						where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
					}),
				).toBe(1);
				return;
			}
			expect(claim).not.toBeNull();
			await callbackStore.recordProviderProgress(claim!, {
				outputs: [],
				progress: null,
				providerCostMicros: null,
				providerCharged: false,
				retryable: false,
				failure: { code: "PROVIDER_REJECTED", message: "Later callback text", retryable: false },
			});
			expect(
				(await client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }))
					.errorSnapshot,
			).toEqual(attempt.errorSnapshot);
		},
	);

	it("stores callback provider diagnostic without authenticating payload source labels or settling", async () => {
		const seeded = await seedPendingProviderJob("image-nano-banana-2-lite");
		const event = await createProviderEvent("kie", seeded.providerTaskId, "failed", new Date(), 1n);
		const store = createDatabaseProviderEventStore(client);
		const claim = await store.claimProviderEvent(event.id);
		expect(claim).toBeDefined();
		claim!.snapshot.retrieval = { source: "kie-record-info", observedAt: new Date().toISOString() };
		await store.recordProviderProgress(claim!, {
			outputs: [],
			progress: null,
			providerCostMicros: null,
			providerCharged: false,
			retryable: false,
			failure: {
				code: "PROVIDER_REJECTED",
				message: 'Callback rendering error {"api_key":"opaque-secret"}',
				retryable: false,
			},
		});
		const attempt = await client.generationAttempt.findUniqueOrThrow({
			where: { id: seeded.attemptId },
		});
		expect(attempt).toMatchObject({
			status: "SUBMITTED",
			uncertainSubmission: false,
			errorSnapshot: {
				providerDiagnostic: {
					source: "CALLBACK_DIAGNOSTIC",
					attemptId: seeded.attemptId,
					providerTaskId: seeded.providerTaskId,
				},
			},
		});
		expect(JSON.stringify(attempt.errorSnapshot)).not.toContain("opaque-secret");
		expect(JSON.stringify(attempt.responseSnapshot)).not.toContain("providerTerminalEvidence");
		expect(
			await client.generationJob.findUniqueOrThrow({
				where: { id: seeded.jobId },
				include: { reservation: true },
			}),
		).toMatchObject({ status: "PROVIDER_PENDING", reservation: { status: "ACTIVE" } });
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(0);
	});

	it("does not persist provider diagnostic from a mismatched authenticated task", async () => {
		const seeded = await seedPendingProviderJob("image-nano-banana-2-lite");
		await client.generationAttempt.update({
			where: { id: seeded.attemptId },
			data: { nextReconcileAt: new Date(0) },
		});
		const store = createDatabaseReconciliationStore(client);
		const [lease] = await store.claimStale({
			attemptId: seeded.attemptId,
			limit: 1,
			leaseSeconds: 60,
			now: new Date(),
		});
		const { snapshot, result } = await zeroCostRejectionResult("wrong-task");
		await expect(store.recordReconciled(lease!, snapshot, result)).rejects.toThrow(
			"RECONCILIATION_TASK_MISMATCH",
		);
		const attempt = await client.generationAttempt.findUniqueOrThrow({
			where: { id: seeded.attemptId },
		});
		expect(attempt).toMatchObject({ status: "SUBMITTED", providerTaskId: seeded.providerTaskId });
		expect(JSON.stringify(attempt.errorSnapshot)).not.toContain("providerDiagnostic");
	});

	it("recovers a committed verification event after a crash before wake-up, even when duplicate verification is a no-op", async () => {
		const seeded = await seedFinalizingJob();
		const output = await seedBoundOutputAsset(seeded.jobId, "VERIFYING");
		const verification = createOutputVerificationDependencies("ALLOW");
		const changed = await verifyUpload({ assetId: output.assetId }, verification);
		const event = await client.outboxEvent.findFirstOrThrow({
			where: { aggregateId: seeded.jobId, eventType: "GENERATION_FINALIZE_RETRY" },
		});
		const verifiedAsset = await client.mediaAsset.findUniqueOrThrow({
			where: { id: output.assetId },
		});
		expect(changed).toEqual({
			outboxCommitted: true,
			verificationCommit: {
				assetId: output.assetId,
				generation: verifiedAsset.verificationGeneration,
				status: "READY",
				eventIds: [event.id],
			},
		});
		// Simulate process death: never deliver the returned wake-up signal.
		expect(await verifyUpload({ assetId: output.assetId }, verification)).toEqual({
			outboxCommitted: false,
		});
		const workerId = `crash-recovery:${event.id}`;
		const recovered = await claimFixtureOutboxEvent(event.id, workerId, await databaseNow());
		expect(recovered).toMatchObject({
			id: event.id,
			aggregateId: seeded.jobId,
			payload: event.payload,
			availableAt: event.availableAt,
		});
		const trigger = vi.fn(async () => undefined);
		await deliverOutboxEvent(recovered, { trigger, resolveDispatchRoute: vi.fn() });
		expect(trigger).toHaveBeenCalledExactlyOnceWith("media-finalize-generation", {
			jobId: seeded.jobId,
			version: seeded.version,
		});
		await completeOutboxEvent(event.id, workerId, recovered.leaseToken, client);
		expect(await client.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({
			status: "PROCESSED",
		});
	});

	it("re-delivers the same committed event after lost acceptance without another provider attempt", async () => {
		const seeded = await seedReservedJob("image-nano-banana-2-lite");
		const event = await client.outboxEvent.findFirstOrThrow({
			where: { aggregateId: seeded.jobId, eventType: "GENERATION_DISPATCH" },
		});
		let now = await databaseNow();
		let loseResponse = true;
		const submit = vi.fn(async () => ({
			providerTaskId: `mock-kie-${seeded.jobId}`,
			status: "QUEUED" as const,
			outcome: "accepted" as const,
			idempotency: { key: seeded.jobId, providerSupported: false, replayed: false },
			reconciliation: { submissionToken: seeded.jobId },
		}));
		const provider = {
			provider: "kie" as const,
			submit,
			retrieve: vi.fn(),
			normalizeResult: vi.fn(),
		};
		const store = createTestDispatchStore();
		const deliveredIds: string[] = [];
		const dependencies = {
			now: () => now,
			store: {
				claimBatch: async ({ workerId }: { workerId: string }) => [
					await claimFixtureOutboxEvent(event.id, workerId, now),
				],
				complete: async (id: string, workerId: string, leaseToken: string) => {
					await completeOutboxEvent(id, workerId, leaseToken, client);
				},
				defer: async (input: {
					id: string;
					workerId: string;
					leaseToken: string;
					retryAt: Date;
				}) => {
					await deferOutboxEvent({ ...input, now }, client);
				},
				release: async (input: {
					id: string;
					workerId: string;
					leaseToken: string;
					errorCode: string;
					retryAt: Date;
				}) => {
					await releaseOutboxEvent({ ...input, error: input.errorCode, maxAttempts: 12 }, client);
				},
			},
			deliver: async (leased: Awaited<ReturnType<typeof claimFixtureOutboxEvent>>) => {
				deliveredIds.push(leased.id);
				await deliverOutboxEvent(leased, {
					resolveDispatchRoute: (jobId) =>
						resolveDatabaseDispatchRoute(jobId, {
							database: client,
							enabledProviders: TEST_EXECUTABLE_PROVIDERS,
						}),
					trigger: async (_taskId, payload) => {
						await dispatchGeneration(
							{ jobId: payload.jobId as string, version: payload.version as number },
							{ store, getProvider: () => provider },
						);
						if (loseResponse) {
							loseResponse = false;
							throw new Error("simulated lost acceptance response");
						}
					},
				});
			},
		};
		expect(
			await dispatchOutbox({ scope: "recovery", workerId: "lost-response-1" }, dependencies),
		).toEqual({
			claimed: 1,
			delivered: 0,
		});
		const retry = await client.outboxEvent.findUniqueOrThrow({ where: { id: event.id } });
		expect(retry).toMatchObject({ status: "PENDING", attempts: 0 });
		now = new Date(retry.availableAt.getTime() + 1);
		expect(
			await dispatchOutbox({ scope: "recovery", workerId: "lost-response-2" }, dependencies),
		).toEqual({
			claimed: 1,
			delivered: 1,
		});
		expect(deliveredIds).toEqual([event.id, event.id]);
		expect(submit).toHaveBeenCalledOnce();
		expect(await client.generationAttempt.count({ where: { jobId: seeded.jobId } })).toBe(1);
		expect(
			await client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).toMatchObject({ status: "ACTIVE", amount: seeded.credits });
	});

	it("claims independent image owners while another claim holds its input authorization transaction", async () => {
		const first = await seedReservedJob("image-nano-banana-2-lite");
		const second = await seedReservedJob("image-nano-banana-2-lite");
		let releaseAuthorization!: () => void;
		let authorizationReached = false;
		const released = new Promise<void>((resolve) => {
			releaseAuthorization = resolve;
		});
		const firstClaim = createTestDispatchStore({
			afterInputAuthorization: async () => {
				authorizationReached = true;
				await released;
			},
		}).claimDispatch({ jobId: first.jobId, version: 0 });
		void firstClaim.catch(() => undefined);
		let secondClaim: typeof firstClaim | undefined;
		try {
			await expect.poll(() => authorizationReached, { timeout: 2_000 }).toBe(true);
			let independentCommitted = false;
			secondClaim = createTestDispatchStore()
				.claimDispatch({ jobId: second.jobId, version: 0 })
				.then((claim) => {
					independentCommitted = true;
					return claim;
				});
			void secondClaim.catch(() => undefined);
			// The first transaction still owns its job and asset locks. Another owner
			// must commit without waiting for that transaction to release them.
			await expect.poll(() => independentCommitted, { timeout: 2_000 }).toBe(true);
			releaseAuthorization();
			const claims = await Promise.all([firstClaim, secondClaim]);
			for (const [index, claim] of claims.entries()) {
				const seeded = [first, second][index]!;
				expect(claim).toMatchObject({ provider: "kie", attemptNumber: 1 });
				const job = await client.generationJob.findUniqueOrThrow({
					where: { id: seeded.jobId },
					include: { attempts: true, reservation: true },
				});
				expect(job).toMatchObject({ status: "SUBMITTING", version: 1 });
				expect(job.attempts).toMatchObject([
					{ provider: "kie", status: "SUBMISSION_UNCERTAIN", uncertainSubmission: true },
				]);
				expect(job.attempts).toHaveLength(1);
				expect(job.reservation).toMatchObject({ status: "ACTIVE", amount: seeded.credits });
			}
		} finally {
			releaseAuthorization();
			await Promise.allSettled([firstClaim, ...(secondClaim ? [secondClaim] : [])]);
		}
	});

	it("submits the same image job once when twenty workers race without a provider lock", async () => {
		const seeded = await seedReservedJob("image-nano-banana-2-lite");
		const submit = vi.fn(async () => ({
			providerTaskId: `mock-kie-${seeded.jobId}`,
			status: "QUEUED" as const,
			outcome: "accepted" as const,
			idempotency: { key: seeded.jobId, providerSupported: false, replayed: false },
			reconciliation: { submissionToken: seeded.jobId },
		}));
		const provider = {
			provider: "kie" as const,
			submit,
			retrieve: vi.fn(),
			normalizeResult: vi.fn(),
		};
		const store = createTestDispatchStore();
		const outcomes = await Promise.all(
			Array.from({ length: 20 }, () =>
				dispatchGeneration(
					{ jobId: seeded.jobId, version: 0 },
					{ store, getProvider: () => provider },
				),
			),
		);
		expect(outcomes.filter(({ outcome }) => outcome === "SUBMITTED")).toHaveLength(1);
		expect(outcomes.filter(({ outcome }) => outcome === "SKIPPED")).toHaveLength(19);
		expect(submit).toHaveBeenCalledOnce();
		const job = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
			include: { attempts: true, reservation: true },
		});
		expect(job).toMatchObject({ status: "PROVIDER_PENDING" });
		expect(job.attempts).toHaveLength(1);
		expect(job.attempts[0]).toMatchObject({
			provider: "kie",
			providerTaskId: `mock-kie-${seeded.jobId}`,
			uncertainSubmission: false,
		});
		expect(job.reservation).toMatchObject({ status: "ACTIVE", amount: seeded.credits });
	});

	it("never replays an uncertain image submission after removing the provider lock", async () => {
		const seeded = await seedReservedJob("image-nano-banana-2-lite");
		const submit = vi.fn(async () => {
			throw new DOMException("provider response lost after sending", "AbortError");
		});
		const provider = {
			provider: "kie" as const,
			submit,
			retrieve: vi.fn(),
			normalizeResult: vi.fn(),
		};
		const store = createTestDispatchStore();
		const dependencies = { store, getProvider: () => provider };
		expect(await dispatchGeneration({ jobId: seeded.jobId, version: 0 }, dependencies)).toEqual({
			outcome: "RECONCILE",
		});
		const uncertain = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
			include: { attempts: true },
		});
		expect(uncertain).toMatchObject({ status: "PROVIDER_PENDING" });
		expect(uncertain.attempts).toHaveLength(1);
		expect(uncertain.attempts[0]).toMatchObject({
			status: "SUBMISSION_UNCERTAIN",
			uncertainSubmission: true,
			providerTaskId: null,
		});
		const replay = () =>
			Promise.all(
				[0, uncertain.version].map((version) =>
					dispatchGeneration({ jobId: seeded.jobId, version }, dependencies),
				),
			);
		expect(await replay()).toEqual([{ outcome: "SKIPPED" }, { outcome: "SKIPPED" }]);
		// A historical recovery write may put the job back into a claimable state;
		// the persisted attempt's send evidence must still prevent another send.
		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: { status: "DISPATCH_QUEUED" },
		});
		expect(await replay()).toEqual([{ outcome: "SKIPPED" }, { outcome: "SKIPPED" }]);
		expect(submit).toHaveBeenCalledOnce();
		expect(await client.generationAttempt.count({ where: { jobId: seeded.jobId } })).toBe(1);
		expect(
			await client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		expect(
			await client.creditAccount.findUniqueOrThrow({ where: { id: seeded.accountId } }),
		).toMatchObject({ reservedCredits: seeded.credits });
		expect(
			await client.creditLedgerEntry.count({
				where: { referenceKey: `settle:${seeded.jobId}` },
			}),
		).toBe(0);
	});

	it("shares the lifetime waiver within a team independently of the personal account", async () => {
		const ownerId = `moderation-team-${crypto.randomUUID()}`;
		const team = await client.creditAccount.create({
			data: { ownerType: "ORGANIZATION", ownerId },
		});
		const personal = await client.creditAccount.create({ data: { ownerType: "USER", ownerId } });
		const claims = await Promise.all(
			["job-a", "job-b"].map((jobId) =>
				runSerializable(client, (tx) =>
					claimOutputModerationGraceInTransaction({ accountId: team.id, jobId }, tx),
				),
			),
		);
		expect(claims.filter(Boolean)).toHaveLength(1);
		expect(
			await runSerializable(client, (tx) =>
				claimOutputModerationGraceInTransaction({ accountId: team.id, jobId: "job-c" }, tx),
			),
		).toBe(false);
		expect(
			await runSerializable(client, (tx) =>
				claimOutputModerationGraceInTransaction({ accountId: personal.id, jobId: "job-d" }, tx),
			),
		).toBe(true);
	});

	it("persists an asynchronous image check and polls the same task without submitting twice", async () => {
		const seeded = await seedFinalizingJob();
		const { assetId } = await seedBoundOutputAsset(seeded.jobId, "VERIFYING");
		const finalizationStore = createDatabaseFinalizationStore(client);
		const claim = await finalizationStore.claimFinalization(seeded);
		if (!claim) throw new Error("Expected finalization claim");
		await client.mediaAsset.update({
			where: { id: assetId },
			data: { sourceUrl: `provider-output:${claim.candidates[0]!.key}` },
		});
		await finalizationStore.recordFinalizationRetry(claim, {
			stage: "MODERATION",
			code: "MODERATION_RETRYABLE",
			retryable: true,
		});
		const submitImage = vi.fn(async (input: { idempotencyKey: string; ruleVersion: string }) => ({
			moderationTaskId: "task-seeapi-durable",
			status: "QUEUED" as const,
			ruleVersion: input.ruleVersion,
			idempotency: { key: input.idempotencyKey, providerSupported: true, replayed: false },
		}));
		let pending = true;
		const retrieveImage = vi.fn(async (input: { ruleVersion: string }) => ({
			decision: pending ? ("REVIEW" as const) : ("ALLOW" as const),
			reasonCode: pending ? "IMAGE_PROCESSING" : "NO_POLICY_MATCH",
			ruleVersion: input.ruleVersion,
		}));
		const safety = Object.assign(new TestMediaSafetyAdapter("ERROR"), {
			submitImage,
			retrieveImage,
		});
		const dependencies = createOutputVerificationDependencies("ALLOW", undefined, safety, "seeapi");
		await dependencies.verify(assetId);
		const pendingAsset = await client.mediaAsset.findUniqueOrThrow({ where: { id: assetId } });
		expect(pendingAsset).toMatchObject({
			status: "VERIFYING",
			verificationProviderTaskId: "task-seeapi-durable",
			verificationSubmissionUncertain: false,
		});
		const pollingWake = await client.outboxEvent.findFirstOrThrow({
			where: { aggregateId: assetId, eventType: "MEDIA_ASSET_VERIFY" },
		});
		// The finalizer's immediate Outbox pass must be able to start polling now.
		// The persisted due time, rather than delayed dispatch/cron, throttles SeeAPI reads.
		expect
			.soft(pollingWake.availableAt.getTime())
			.toBeLessThanOrEqual((await databaseNow()).getTime());
		const pollingPayload = pollingWake.payload as { originalDueAt: number };
		expect(pollingPayload.originalDueAt).toEqual(expect.any(Number));
		expect
			.soft(pendingAsset.verificationNextAttemptAt!.getTime() - pollingPayload.originalDueAt)
			.toBe(5_000);
		await client.mediaAsset.update({
			where: { id: assetId },
			data: { verificationNextAttemptAt: new Date(0) },
		});
		await dependencies.verify(assetId);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: assetId, eventType: "MEDIA_ASSET_VERIFY" },
			}),
		).toBe(1);
		pending = false;
		await client.mediaAsset.update({
			where: { id: assetId },
			data: { verificationNextAttemptAt: new Date(0) },
		});
		await dependencies.verify(assetId);
		expect(submitImage).toHaveBeenCalledTimes(1);
		expect(retrieveImage).toHaveBeenCalledTimes(3);
		expect(await client.mediaAsset.findUniqueOrThrow({ where: { id: assetId } })).toMatchObject({
			status: "READY",
			verificationProviderTaskId: "task-seeapi-durable",
		});
		const wake = await client.outboxEvent.findFirst({
			where: {
				aggregateId: seeded.jobId,
				eventType: "GENERATION_FINALIZE_RETRY",
				availableAt: { lte: await databaseNow() },
			},
		});
		expect(wake).not.toBeNull();
		const persistCandidate = vi.fn();
		await expect(
			finalizeMedia(seeded, { store: finalizationStore, persistCandidate }),
		).resolves.toMatchObject({ outcome: "FINALIZED", readyOutputs: 1 });
		expect(persistCandidate).not.toHaveBeenCalled();
		vi.stubEnv("MEDIA_SAFETY_ADAPTER", "configured");
		vi.stubEnv("MODERATION_IMAGE_SEEAPI_ENABLED", "true");
		vi.stubEnv("MODERATION_IMAGE_SIGHTENGINE_ENABLED", "false");
		try {
			const settlement = { store: createDatabaseSettlementStore(client) };
			await expect(settleGeneration(seeded, settlement)).resolves.toMatchObject({
				outcome: "SETTLED",
			});
			await expect(settleGeneration(seeded, settlement)).resolves.toMatchObject({
				outcome: "SKIPPED",
			});
		} finally {
			vi.unstubAllEnvs();
		}
		expect(
			await client.creditLedgerEntry.count({ where: { referenceKey: `settle:${seeded.jobId}` } }),
		).toBe(1);
	});

	it.each([false, true])(
		"charges the first output rejection under the new policy, fresh-read %s",
		async (fresh) => {
			vi.stubEnv("MEDIA_SETTLEMENT_FRESH_READ_ENABLED", fresh ? "true" : "false");
			try {
				const seeded = await seedFinalizingJob("image-quality", {
					pricingSnapshot: {
						credits: "10",
						outputModerationBillingPolicy: OUTPUT_MODERATION_BILLING_POLICY,
						settlementPolicy: { unitCredits: "10", requestedOutputCount: 1, maxCharge: "10" },
					},
				});
				await seedRejectedOutputAsset(seeded.jobId, "SEEAPI_CONTENT_NOT_ALLOWED");
				const store = createDatabaseSettlementStore(client);
				await settleGeneration(seeded, { store });
				await settleGeneration(seeded, { store });
				expect(
					await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
				).toMatchObject({ status: "FAILED", failureCode: "OUTPUT_CONTENT_BLOCKED_CHARGED" });
				expect(
					await client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
				).toMatchObject({ settledAmount: 10n, releasedAmount: 0n });
				expect(
					await client.creditAccount.findUniqueOrThrow({ where: { id: seeded.accountId } }),
				).toMatchObject({ outputModerationGraceJobId: null });
				expect(
					await client.creditLedgerEntry.count({
						where: { referenceKey: `settle:${seeded.jobId}` },
					}),
				).toBe(1);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("waives only one lifetime output content rejection across concurrent jobs and settlement replays", async () => {
		const ownerId = `moderation-grace-${crypto.randomUUID()}`;
		const pricingSnapshot = {
			credits: "10",
			outputModerationBillingPolicy: LEGACY_OUTPUT_MODERATION_BILLING_POLICY,
			settlementPolicy: { unitCredits: "10", requestedOutputCount: 1, maxCharge: "10" },
		};
		const first = await seedFinalizingJob("image-quality", { ownerId, pricingSnapshot });
		const second = await seedFinalizingJob("image-quality", { ownerId, pricingSnapshot });
		await seedRejectedOutputAsset(first.jobId, "SEEAPI_CONTENT_NOT_ALLOWED");
		await seedRejectedOutputAsset(second.jobId, "SEXUAL_CONTENT");
		const store = createDatabaseSettlementStore(client);
		const settle = () => Promise.all([first, second].map((job) => store.settleForJob(job.jobId)));
		expect(await settle()).toEqual([{ outcome: "SETTLED" }, { outcome: "SETTLED" }]);
		expect(await settle()).toEqual([{ outcome: "SKIPPED" }, { outcome: "SKIPPED" }]);
		const jobs = await client.generationJob.findMany({
			where: { id: { in: [first.jobId, second.jobId] } },
			include: { reservation: true },
		});
		expect(
			jobs.map((job) => job.failureCode).sort((a, b) => (a ?? "").localeCompare(b ?? "")),
		).toEqual(["OUTPUT_CONTENT_BLOCKED_CHARGED", "OUTPUT_CONTENT_BLOCKED_WAIVED"]);
		expect(jobs.map((job) => job.reservation!.settledAmount).sort((a, b) => Number(a - b))).toEqual(
			[0n, 10n],
		);
		expect(
			jobs.map((job) => job.reservation!.releasedAmount).sort((a, b) => Number(a - b)),
		).toEqual([0n, 10n]);
		const account = await client.creditAccount.findUniqueOrThrow({
			where: { id: first.accountId },
		});
		expect(account.outputModerationGraceJobId).toBe(
			jobs.find((job) => job.failureCode === "OUTPUT_CONTENT_BLOCKED_WAIVED")!.id,
		);
		expect(
			await client.creditLedgerEntry.count({
				where: { referenceKey: { in: [first, second].map((job) => `settle:${job.jobId}`) } },
			}),
		).toBe(2);
		const third = await seedFinalizingJob("image-quality", { ownerId, pricingSnapshot });
		await seedRejectedOutputAsset(third.jobId, "SEEAPI_CONTENT_NOT_ALLOWED");
		await settleGeneration({ jobId: third.jobId, version: third.version }, { store });
		expect(
			await client.creditReservation.findUniqueOrThrow({ where: { id: third.reservationId } }),
		).toMatchObject({ settledAmount: 10n, releasedAmount: 0n });
	});

	it.each(["legacy", "inspection", "review", "stale", "guest"])(
		"does not charge or consume output grace for %s results",
		async (scenario) => {
			const pricingSnapshot = {
				credits: "10",
				outputModerationBillingPolicy: OUTPUT_MODERATION_BILLING_POLICY,
				settlementPolicy: { unitCredits: "10", requestedOutputCount: 1, maxCharge: "10" },
			};
			const seeded =
				scenario === "guest"
					? await seedGuestFinalizingJob()
					: await seedFinalizingJob(
							"image-quality",
							scenario === "legacy" ? undefined : { pricingSnapshot },
						);
			if (scenario === "guest")
				await client.generationJob.update({
					where: { id: seeded.jobId },
					data: {
						pricingSnapshot: {
							...pricingSnapshot,
							credits: "4",
							settlementPolicy: { unitCredits: "4", requestedOutputCount: 1, maxCharge: "4" },
						},
					},
				});
			const assetId = await seedRejectedOutputAsset(
				seeded.jobId,
				scenario === "inspection" ? "UPLOAD_INSPECTION_FAILED" : "SEEAPI_CONTENT_NOT_ALLOWED",
				scenario === "review" ? "REVIEW" : "REJECTED",
			);
			if (scenario === "stale")
				await client.mediaAsset.update({
					where: { id: assetId },
					data: { verificationGeneration: { increment: 1 } },
				});
			await settleGeneration(
				{ jobId: seeded.jobId, version: seeded.version },
				{ store: createDatabaseSettlementStore(client) },
			);
			expect(
				await client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			).toMatchObject({ settledAmount: 0n, releasedAmount: seeded.credits });
			expect(
				await client.creditAccount.findUniqueOrThrow({ where: { id: seeded.accountId } }),
			).toMatchObject({ outputModerationGraceJobId: null });
		},
	);

	it("active polling leases only the requested attempt and excludes a concurrent duplicate", async () => {
		const target = await seedPendingProviderJob();
		const other = await seedPendingProviderJob();
		await client.generationAttempt.updateMany({
			where: { id: { in: [target.attemptId, other.attemptId] } },
			data: { nextReconcileAt: new Date(0) },
		});
		const store = createDatabaseReconciliationStore(client);
		const now = new Date();
		const claims = await Promise.all(
			[1, 2].map(() =>
				store.claimStale({ attemptId: target.attemptId, limit: 1, leaseSeconds: 60, now }),
			),
		);
		expect(claims.flat().map((lease) => lease.attemptId)).toEqual([target.attemptId]);
		const attempts = await client.generationAttempt.findMany({
			where: { id: { in: [target.attemptId, other.attemptId] } },
		});
		expect(attempts.find((attempt) => attempt.id === target.attemptId)).toMatchObject({
			reconciliationCount: 0,
		});
		expect(attempts.find((attempt) => attempt.id === other.attemptId)).toMatchObject({
			reconcileLeaseToken: null,
			reconciliationCount: 0,
		});
		expect((await store.getPollingState(target.attemptId))?.pollAt.getTime()).toBeGreaterThan(
			now.getTime(),
		);
	});

	it("Kie completion wakes only the bound active task and preserves an existing lease and credit hold", async () => {
		const target = await seedPendingProviderJob();
		const leaseToken = crypto.randomUUID();
		const attempt = await client.generationAttempt.update({
			where: { id: target.attemptId },
			data: {
				provider: "kie",
				reconcileLeaseToken: leaseToken,
				reconcileLeasedUntil: new Date(Date.now() + 60_000),
				nextReconcileAt: new Date(Date.now() + 120_000),
			},
		});
		const before = await client.creditReservation.findFirstOrThrow({
			where: { jobId: target.jobId },
		});
		expect(
			await wakeKieGenerationAttempt(
				{ attemptId: target.attemptId, providerTaskId: "wrong-task" },
				client,
			),
		).toEqual({ status: "invalid" });
		expect(
			await wakeKieGenerationAttempt(
				{ attemptId: target.attemptId, providerTaskId: attempt.providerTaskId! },
				client,
			),
		).toEqual({ status: "ready" });
		const after = await client.generationAttempt.findUniqueOrThrow({
			where: { id: target.attemptId },
		});
		expect(after.nextReconcileAt!.getTime()).toBeLessThanOrEqual(Date.now());
		expect(after.reconcileLeaseToken).toBe(leaseToken);
		expect(after.reconcileLeasedUntil).toEqual(attempt.reconcileLeasedUntil);
		expect(after.status).toBe(attempt.status);
		expect(await client.creditReservation.findUnique({ where: { id: before.id } })).toEqual(before);
		await client.generationJob.update({ where: { id: target.jobId }, data: { status: "FAILED" } });
		expect(
			await wakeKieGenerationAttempt(
				{ attemptId: target.attemptId, providerTaskId: attempt.providerTaskId! },
				client,
			),
		).toEqual({ status: "terminal" });
	});

	it("active polling becomes due promptly and stops for terminal or manual-recovery jobs", async () => {
		const started = Date.now();
		const target = await seedPendingProviderJob();
		const store = createDatabaseReconciliationStore(client);
		const state = await store.getPollingState(target.attemptId);
		expect(state?.pollAt.getTime()).toBeGreaterThanOrEqual(started + 10_000);
		expect(state?.pollAt.getTime()).toBeLessThanOrEqual(Date.now() + 10_000);
		await client.generationJob.update({
			where: { id: target.jobId },
			data: { status: "NEEDS_RECONCILIATION" },
		});
		expect(await store.getPollingState(target.attemptId)).toBeNull();
		await client.generationAttempt.update({
			where: { id: target.attemptId },
			data: { status: "SUCCEEDED" },
		});
		expect(await store.getPollingState(target.attemptId)).toBeNull();
	});

	it("active polling refuses a blank scope and never retrieves uncertain work without a Provider task ID", async () => {
		const target = await seedPendingProviderJob();
		const store = createDatabaseReconciliationStore(client);
		await expect(
			store.claimStale({ attemptId: "", limit: 25, leaseSeconds: 60, now: new Date() }),
		).rejects.toThrow("INVALID_GENERATION_ATTEMPT_ID");
		await client.generationAttempt.update({
			where: { id: target.attemptId },
			data: { status: "SUBMISSION_UNCERTAIN", providerTaskId: null, uncertainSubmission: true },
		});
		expect(await store.getPollingState(target.attemptId)).toBeNull();
	});

	it("queues a catalog-approved route after a retryable rejected submission", async () => {
		const seeded = await seedReservedJob("image-fast");
		const store = createTestDispatchStore();
		const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
		if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
			throw new Error("Expected available provider capacity");
		expect(claim).not.toBeNull();

		await store.recordRejectedSubmission(claim!.attemptId, {
			code: "PROVIDER_TEMPORARY",
			message: "temporary rejection",
			retryable: true,
		});

		const job = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
			include: { attempts: { orderBy: { attemptNumber: "asc" } }, reservation: true },
		});
		expect(job.status).toBe("DISPATCH_QUEUED");
		expect(job.reservation?.status).toBe("ACTIVE");
		expect(job.attempts[0]).toMatchObject({
			status: "FAILED",
			provider: claim!.provider,
			attemptNumber: 1,
		});
		expect(job.attempts[1]).toMatchObject({ status: "CREATED", attemptNumber: 2 });
		expect(job.attempts[1]?.provider).not.toBe(claim!.provider);
		expect(
			await client.outboxEvent.count({
				where: {
					aggregateId: seeded.jobId,
					eventType: "GENERATION_DISPATCH",
					dedupeKey: `generation-dispatch:${seeded.jobId}:2`,
				},
			}),
		).toBe(1);
	});

	it("atomically closes an unavailable Outbox route into manual reconciliation", async () => {
		const seeded = await seedReservedJob("image-fast");
		const options = {
			database: client,
			enabledProviders: new Set<ProviderKey>(),
			environment: { MEDIA_GENERATION_ENABLED: "true" },
		} as DispatchRuntimeOptions & { database: PrismaClient };

		await expect(resolveDatabaseDispatchRoute(seeded.jobId, options)).resolves.toBeNull();
		const [job, reservation, audits] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			client.auditLog.count({
				where: { action: "MEDIA_DISPATCH_ROUTE_UNAVAILABLE", targetId: seeded.jobId },
			}),
		]);
		expect(job).toMatchObject({ status: "NEEDS_RECONCILIATION" });
		expect(reservation).toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		expect(audits).toBe(1);
	});

	it("resolves an API dispatch route from configured providers without worker credentials", async () => {
		const seeded = await seedReservedJob("image-fast");

		await expect(
			resolveDatabaseDispatchRoute(seeded.jobId, {
				database: client,
				environment: {
					MEDIA_GENERATION_ENABLED: "true",
					MEDIA_ENABLED_PROVIDERS: "replicate",
				},
			}),
		).resolves.toMatchObject({ provider: "replicate" });

		const [job, attemptCount, auditCount] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.generationAttempt.count({ where: { jobId: seeded.jobId } }),
			client.auditLog.count({
				where: { action: "MEDIA_DISPATCH_ROUTE_UNAVAILABLE", targetId: seeded.jobId },
			}),
		]);
		expect(job.status).toBe("RESERVED");
		expect(attemptCount).toBe(0);
		expect(auditCount).toBe(0);
	});

	it.each(["changed", "missing"])(
		"rejects a %s frozen route under the dispatch lock even after a valid executor hint",
		async (condition) => {
			const { jobId } = await seedReservedJob("image-nano-banana-2-lite");
			const intent = await client.outboxEvent.findFirstOrThrow({
				where: { aggregateId: jobId, eventType: "GENERATION_DISPATCH" },
			});
			const [event] = await claimOutboxBatch(
				{
					eventIds: [intent.id],
					workerId: "route-projection",
					limit: 1,
					leaseSeconds: 90,
					now: new Date(intent.availableAt.getTime() + 1),
				},
				client,
			);
			expect(event?.dispatchHint).toEqual(["kie", "nano-banana-2-lite"]);
			expect(event?.payload).toEqual({ jobId, version: 0 });
			const resolveDispatchRoute = vi.fn(async () => null);
			const trigger = vi.fn(async (_taskId: string, _payload: Record<string, unknown>) => {});
			await deliverOutboxEvent(event!, { trigger, resolveDispatchRoute });
			expect(resolveDispatchRoute).not.toHaveBeenCalled();
			const pinned = {
				jobId,
				version: 0,
				provider: "kie" as const,
				providerModelId: "nano-banana-2-lite",
			};
			expect(trigger).toHaveBeenCalledExactlyOnceWith(
				"media-dispatch-image-kie-nano-banana-2-lite",
				pinned,
			);
			if (condition === "missing") {
				await client.$executeRaw`UPDATE generation_job SET "pricingSnapshot"="pricingSnapshot"-'routeGraph' WHERE id=${jobId}`;
			} else {
				await client.$executeRaw`UPDATE generation_job SET "pricingSnapshot"=jsonb_set("pricingSnapshot",'{routeGraph,graphFingerprint}','"changed"'::jsonb) WHERE id=${jobId}`;
			}
			expect(await createTestDispatchStore().claimDispatch(pinned)).toBeNull();
			expect(await client.generationAttempt.findMany({ where: { jobId } })).toMatchObject([
				{
					status: "NEEDS_RECONCILIATION",
					submittedAt: null,
					uncertainSubmission: false,
					providerTaskId: null,
					requestSnapshot: { routeUnavailable: true },
				},
			]);
			expect(await client.creditReservation.findUniqueOrThrow({ where: { jobId } })).toMatchObject({
				status: "ACTIVE",
			});
			expect(await client.generationJob.findUnique({ where: { id: jobId } })).toMatchObject({
				status: "NEEDS_RECONCILIATION",
				failureCode: "QUOTED_ROUTE_UNAVAILABLE",
			});
		},
	);

	it.each(["approved", "swapped-before-claim", "swapped-before-send"])(
		"dispatches a reference pair only in the frozen quote order (%s)",
		async (state) => {
			const { jobId } = await seedReservedJob("image-nano-banana-2-lite", { pair: true });
			const job = await client.generationJob.findUniqueOrThrow({
				where: { id: jobId },
				include: {
					assets: {
						where: { role: "INPUT" },
						orderBy: { position: "asc" },
						include: { asset: true },
					},
					quote: true,
				},
			});
			const { sourceAssetId, referenceAssetId } = job.quote.inputSnapshot as Record<string, string>;
			expect(job.assets).toMatchObject([
				{ position: 0, assetId: sourceAssetId },
				{ position: 1, assetId: referenceAssetId },
			]);
			const swap = () =>
				client.$executeRaw`UPDATE generation_job_asset SET position=1-position WHERE "jobId"=${jobId} AND role='INPUT'`;
			const sign = vi.fn(async ({ key }: { key: string }) => "https://private.example/" + key);
			const store = createTestDispatchStore({ createSignedReadUrl: sign });
			if (state === "swapped-before-claim") {
				// Change the job and its bindings together. Only the quote still
				// records which image this owner chose as the subject.
				await swap();
				await client.$executeRaw`UPDATE generation_job SET "inputSnapshot"="inputSnapshot"||
					jsonb_build_object('sourceAssetId',"inputSnapshot"->'referenceAssetId',
						'referenceAssetId',"inputSnapshot"->'sourceAssetId') WHERE id=${jobId}`;
				await expect(store.claimDispatch({ jobId, version: 0 })).rejects.toThrow(
					"Input asset is not ready",
				);
				expect(sign).not.toHaveBeenCalled();
				expect(await client.generationAttempt.count({ where: { jobId } })).toBe(0);
				return;
			}
			const claim = await store.claimDispatch({ jobId, version: 0 });
			if (!claim || !("attemptId" in claim)) throw new Error("Expected a dispatch claim");
			expect(claim.input).toMatchObject({
				sourceAsset: {
					assetId: sourceAssetId,
					transferUrl: "https://private.example/" + job.assets[0]!.asset.objectKey,
				},
				referenceAsset: {
					assetId: referenceAssetId,
					transferUrl: "https://private.example/" + job.assets[1]!.asset.objectKey,
				},
			});
			expect(sign).toHaveBeenCalledTimes(2);
			if (state === "swapped-before-send") await swap();
			await expect(store.consumeSubmissionPermit(claim)).resolves.toBe(state === "approved");
			await expect(store.consumeSubmissionPermit(claim)).resolves.toBe(false);
		},
	);

	it("refuses a job edited during input authorization even when timestamps and public version are unchanged", async () => {
		const { jobId } = await seedReservedJob("image-nano-banana-2-lite");
		const workflowId = crypto.randomUUID();
		const store = createTestDispatchStore({
			workflowId,
			afterInputAuthorization: async () => {
				await client.$executeRaw`UPDATE generation_job SET "inputSnapshot"=jsonb_set("inputSnapshot",'{prompt}','"changed"'::jsonb) WHERE id=${jobId}`;
			},
		});
		await expect(store.claimDispatch({ jobId, version: 0 })).rejects.toThrow(
			"GENERATION_SUBMISSION_PREPARATION_CHANGED",
		);
		expect(await client.generationAttempt.count({ where: { jobId } })).toBe(0);
		expect(await client.mediaWorkflowPhaseOwner.count({ where: { workflowId } })).toBe(0);
		expect(await client.generationJob.findUnique({ where: { id: jobId } })).toMatchObject({
			version: 0,
			status: "RESERVED",
		});
	});

	it("rolls the prepared attempt and owner back when the guest campaign is disabled before consumption", async () => {
		const guest = await seedGuestDispatchJob();
		const workflowId = crypto.randomUUID();
		const store = createTestDispatchStore({
			workflowId,
			environment: guest.environment,
			afterInputAuthorization: async () => {
				await revertRuntimeConfigOverride(guest.overrideId, "task4-guest-test", client);
			},
		});
		await expect(store.claimDispatch({ jobId: guest.jobId, version: 0 })).rejects.toThrow(
			"GUEST_RISK_COMMIT_FAILED",
		);
		expect(await client.generationAttempt.count({ where: { jobId: guest.jobId } })).toBe(0);
		expect(await client.mediaWorkflowPhaseOwner.count({ where: { workflowId } })).toBe(0);
		expect(await client.generationJob.findUnique({ where: { id: guest.jobId } })).toMatchObject({
			version: 0,
			status: "DISPATCH_QUEUED",
		});
		expect(await client.guestMediaTrial.findUnique({ where: { id: guest.trialId } })).toMatchObject(
			{ riskState: "HELD", consumedJobId: null },
		);
		expect(
			await client.guestRiskBudgetBucket.findFirst({
				where: { promotionPeriod: guest.promotionPeriod },
			}),
		).toMatchObject({ reservedMicros: 20_000n, consumedMicros: 0n });
	});

	it("persists a stable pre-send fingerprint without signed input material", async () => {
		const seeded = await seedReservedImageEditJob();
		const signedUrl =
			"https://private.example/input.png?X-Amz-Credential=temporary&X-Amz-Signature=secret";
		const store = createTestDispatchStore({ createSignedReadUrl: async () => signedUrl });
		const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
		if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
			throw new Error("Expected available provider capacity");
		if (!claim) throw new Error("Expected a dispatch claim");
		const before = await client.generationAttempt.findUniqueOrThrow({
			where: { id: claim.attemptId },
			select: { requestSnapshot: true },
		});
		await expect(store.consumeSubmissionPermit(claim)).resolves.toBe(true);
		await expect(store.consumeSubmissionPermit(claim)).resolves.toBe(false);
		const after = await client.generationAttempt.findUniqueOrThrow({
			where: { id: claim.attemptId },
			select: { requestSnapshot: true },
		});
		const requestSnapshot = after.requestSnapshot as Record<string, unknown>;

		expect(requestSnapshot).toMatchObject({
			attemptNumber: 1,
			provider: claim.provider,
			providerModelId: claim.providerModelId,
			submissionPhase: "pre_send",
		});
		expect(requestSnapshot.requestFingerprint).toMatch(/^[a-f0-9]{64}$/);
		expect(after.requestSnapshot).toEqual(before.requestSnapshot);
		expect(JSON.stringify(after.requestSnapshot)).not.toContain("X-Amz-Signature");
		expect(JSON.stringify(after.requestSnapshot)).not.toContain(signedUrl);
	});

	it("ignores the retired daily provider budget for a funded bounded guest promotion", async () => {
		const guest = await seedGuestDispatchJob();
		const store = createTestDispatchStore({
			environment: { ...guest.environment, MEDIA_DAILY_PROVIDER_COST_BUDGET_MICROS: "1" },
		});
		try {
			await expect(store.claimDispatch({ jobId: guest.jobId, version: 0 })).resolves.toMatchObject({
				attemptId: expect.any(String),
			});
			expect(await client.generationAttempt.count({ where: { jobId: guest.jobId } })).toBe(1);
			expect(
				await client.guestRiskBudgetBucket.findUniqueOrThrow({
					where: {
						promotionPeriod_subjectHash: {
							promotionPeriod: guest.promotionPeriod,
							subjectHash: "global",
						},
					},
				}),
			).toMatchObject({ reservedMicros: 0n, consumedMicros: 20_000n });
		} finally {
			await client.generationJob.update({
				where: { id: guest.jobId },
				data: { status: "FAILED", terminalAt: new Date() },
			});
			await revertRuntimeConfigOverride(guest.overrideId, "task4-guest-test", client);
		}
	});

	it.each([false, true])(
		"allows racing workers to submit a guest trial only once (unlimited=%s)",
		async (unlimited) => {
			const guest = await seedGuestDispatchJob();
			if (unlimited) {
				await client.guestRiskBudgetBucket.update({
					where: {
						promotionPeriod_subjectHash: {
							promotionPeriod: guest.promotionPeriod,
							subjectHash: "global",
						},
					},
					data: { hardLimitMicros: null, consumedMicros: 10_000_000n },
				});
			}
			const submit = vi.fn(async () => ({
				providerTaskId: `guest-provider-${crypto.randomUUID()}`,
				status: "QUEUED" as const,
				outcome: "accepted" as const,
				idempotency: { key: guest.jobId, providerSupported: false, replayed: false },
				reconciliation: { submissionToken: guest.jobId },
			}));
			const provider = {
				provider: "kie" as const,
				submit,
				retrieve: vi.fn(),
				normalizeResult: vi.fn(),
			};
			const store = createTestDispatchStore({
				environment: {
					...guest.environment,
					...(unlimited
						? {
								GUEST_RISK_BUDGET_MICROS: "unlimited",
								GUEST_HARD_BUDGET_MICROS: "unlimited",
								MEDIA_DAILY_PROVIDER_COST_BUDGET_MICROS: "1",
							}
						: {}),
				},
			});
			try {
				await Promise.all([
					dispatchGeneration(
						{ jobId: guest.jobId, version: 0 },
						{ store, getProvider: () => provider },
					),
					dispatchGeneration(
						{ jobId: guest.jobId, version: 0 },
						{ store, getProvider: () => provider },
					),
				]);

				expect(submit).toHaveBeenCalledTimes(1);
				expect(
					await client.guestRiskBudgetBucket.findUniqueOrThrow({
						where: {
							promotionPeriod_subjectHash: {
								promotionPeriod: guest.promotionPeriod,
								subjectHash: "global",
							},
						},
					}),
				).toMatchObject({
					reservedMicros: 0n,
					consumedMicros: unlimited ? 10_020_000n : 20_000n,
					hardLimitMicros: unlimited ? null : 250_000n,
				});
				expect(await client.generationAttempt.count({ where: { jobId: guest.jobId } })).toBe(1);
				await expect(
					client.generationJob.findUniqueOrThrow({ where: { id: guest.jobId } }),
				).resolves.toMatchObject({ status: "PROVIDER_PENDING", serviceClass: "GUEST_SLOW" });
				await expect(
					client.guestMediaTrial.findUniqueOrThrow({ where: { id: guest.trialId } }),
				).resolves.toMatchObject({
					eligibility: "CONSUMED",
					riskState: "COMMITTED",
					consumedJobId: guest.jobId,
				});
			} finally {
				await client.generationJob.updateMany({
					where: { id: guest.jobId },
					data: { status: "FAILED", terminalAt: new Date() },
				});
				await revertRuntimeConfigOverride(guest.overrideId, "task4-guest-test", client);
			}
		},
	);

	it("admits another guest without turning its public estimate into a concurrency gate", async () => {
		await client.$executeRawUnsafe(
			'TRUNCATE TABLE "user", "guest_abuse_bucket", "guest_risk_budget_bucket", "outbox_event", "generation_quote" CASCADE',
		);
		const active = await seedGuestDispatchJob();
		const waiting = await seedGuestDispatchJob();
		const store = createTestDispatchStore({ environment: waiting.environment });
		try {
			await expect(
				store.claimDispatch({ jobId: waiting.jobId, version: 0 }),
			).resolves.toMatchObject({
				provider: "kie",
				attemptNumber: 1,
			});
			await expect(store.claimDispatch({ jobId: waiting.jobId, version: 0 })).resolves.toBeNull();
			await expect(
				client.guestMediaTrial.findUniqueOrThrow({ where: { id: waiting.trialId } }),
			).resolves.toMatchObject({
				projectedDispatchAt: waiting.now,
				estimateExpiresAt: new Date(waiting.now.getTime() + 30_000),
			});
			await expect(
				client.generationJob.findUniqueOrThrow({ where: { id: waiting.jobId } }),
			).resolves.toMatchObject({
				dispatchEligibleAt: waiting.now,
			});
		} finally {
			await client.generationJob.updateMany({
				where: { id: { in: [active.jobId, waiting.jobId] } },
				data: { status: "FAILED", terminalAt: new Date() },
			});
			await Promise.all([
				revertRuntimeConfigOverride(active.overrideId, "task4-guest-test", client),
				revertRuntimeConfigOverride(waiting.overrideId, "task4-guest-test", client),
			]);
		}
	});

	it("keeps a waiting guest job admissible while its account link is in progress", async () => {
		await client.$executeRawUnsafe(
			'TRUNCATE TABLE "user", "guest_abuse_bucket", "guest_risk_budget_bucket", "outbox_event", "generation_quote" CASCADE',
		);
		const guest = await seedGuestDispatchJob();
		const trial = await client.guestMediaTrial.findUniqueOrThrow({ where: { id: guest.trialId } });
		if (trial.ownerId === null) throw new Error("Active guest trial owner is required");
		await client.guestLinkIntent.create({
			data: {
				trialId: guest.trialId,
				anonymousOwnerId: trial.ownerId,
				promotionPeriod: trial.promotionPeriod,
				sourceSessionHash: guest.sourceSessionHash,
				deviceHash: guest.deviceHash,
				returnPath: "/try",
				state: "LINKING",
				tokenHash: createHash("sha256").update(`link:${guest.jobId}`).digest("hex"),
				idempotencyKey: `link:${guest.jobId}`,
				expiresAt: trial.expiresAt,
			},
		});
		const store = createTestDispatchStore({ environment: guest.environment });
		try {
			await expect(store.claimDispatch({ jobId: guest.jobId, version: 0 })).resolves.toMatchObject({
				provider: "kie",
				attemptNumber: 1,
			});
			await expect(
				client.generationJob.findUniqueOrThrow({ where: { id: guest.jobId } }),
			).resolves.toMatchObject({ status: "SUBMITTING", failureCode: null });
		} finally {
			await client.generationJob.updateMany({
				where: { id: guest.jobId },
				data: { status: "FAILED", terminalAt: new Date() },
			});
			await revertRuntimeConfigOverride(guest.overrideId, "task4-guest-test", client);
		}
	});

	it.each(["link-then-dispatch", "dispatch-then-link", "concurrent"] as const)(
		"%s preserves one canonical guest job and one Provider attempt",
		async (ordering) => {
			const fixture = await seedGuestLinkDispatchFixture(ordering);
			try {
				const { claim, linked } = await runGuestLinkDispatchOrdering(fixture, ordering);

				expect(claim).not.toBeNull();
				expect(linked).toMatchObject({ mode: "RESULT", jobId: fixture.jobId });
				await expect(fixture.completeLink("replay")).resolves.toMatchObject({
					mode: "RESULT",
					jobId: fixture.jobId,
				});
				await expect(fixture.claimDispatch()).resolves.toBeNull();

				const [job, trial, grants, attempt, registeredGraph, guestAccounts] = await Promise.all([
					client.generationJob.findUniqueOrThrow({
						where: { id: fixture.jobId },
						include: { attempts: true, quote: true },
					}),
					client.guestMediaTrial.findUniqueOrThrow({ where: { id: fixture.trialId } }),
					client.guestResultAccessGrant.findMany({
						where: {
							guestJobId: fixture.jobId,
							registeredUserId: fixture.registeredUserId,
						},
					}),
					client.generationAttempt.findUniqueOrThrow({ where: { id: claim!.attemptId } }),
					Promise.all([
						client.creditAccount.count({ where: { ownerId: fixture.registeredUserId } }),
						client.creditLot.count({
							where: { account: { ownerId: fixture.registeredUserId } },
						}),
						client.creditLedgerEntry.count({
							where: { account: { ownerId: fixture.registeredUserId } },
						}),
						client.generationQuote.count({ where: { ownerId: fixture.registeredUserId } }),
						client.generationJob.count({ where: { ownerId: fixture.registeredUserId } }),
						client.mediaAsset.count({ where: { ownerId: fixture.registeredUserId } }),
					]),
					client.creditAccount.count({ where: { ownerId: fixture.ownerId } }),
				]);

				expect(job).toMatchObject({
					ownerId: fixture.ownerId,
					status: "SUBMITTING",
					failureCode: null,
				});
				expect(job.quote.ownerId).toBe(fixture.ownerId);
				expect(job.attempts).toHaveLength(1);
				expect(attempt).toMatchObject({ jobId: fixture.jobId, attemptNumber: 1 });
				expect(trial).toMatchObject({
					ownerId: fixture.ownerId,
					currentJobId: null,
					consumedJobId: fixture.jobId,
					eligibility: "CONSUMED",
					riskState: "COMMITTED",
				});
				expect(trial.providerBoundaryAt).not.toBeNull();
				expect(grants).toHaveLength(1);
				expect(grants[0]).toMatchObject({
					trialId: fixture.trialId,
					guestJobId: fixture.jobId,
					registeredUserId: fixture.registeredUserId,
					expiresAt: trial.expiresAt,
				});
				expect(registeredGraph).toEqual([0, 0, 0, 0, 0, 0]);
				expect(guestAccounts).toBe(1);
			} finally {
				await cleanupGuestLinkDispatchFixture(fixture);
			}
		},
	);

	it("rejects both linking and final dispatch after immutable guest expiry", async () => {
		const fixture = await seedGuestLinkDispatchFixture("expired");
		const expiredAt = new Date(Date.now() - 1_000);
		const createdAt = new Date(expiredAt.getTime() - 10 * 60_000);
		try {
			await client.guestMediaTrial.update({
				where: { id: fixture.trialId },
				data: {
					createdAt,
					projectedDispatchAt: createdAt,
					estimateExpiresAt: expiredAt,
					expiresAt: expiredAt,
				},
			});

			await expect(fixture.completeLink("expired", new Date())).rejects.toThrow(
				"GUEST_LINK_UNAVAILABLE",
			);
			await expect(fixture.claimDispatch()).resolves.toBeNull();
			await expect(
				Promise.all([
					client.generationJob.findUniqueOrThrow({ where: { id: fixture.jobId } }),
					client.guestMediaTrial.findUniqueOrThrow({ where: { id: fixture.trialId } }),
					client.generationAttempt.count({ where: { jobId: fixture.jobId } }),
					client.guestResultAccessGrant.count({ where: { guestJobId: fixture.jobId } }),
				]),
			).resolves.toEqual([
				expect.objectContaining({ status: "FAILED", failureCode: "GUEST_QUEUE_EXPIRED" }),
				expect.objectContaining({
					currentJobId: null,
					consumedJobId: null,
					eligibility: "EXPIRED",
					riskState: "RELEASED",
				}),
				0,
				0,
			]);
		} finally {
			await cleanupGuestLinkDispatchFixture(fixture);
		}
	});

	it("preserves a guest request and its reservations while its real expiry is still in the future", async () => {
		await client.$executeRawUnsafe(
			'TRUNCATE TABLE "user", "guest_abuse_bucket", "guest_risk_budget_bucket", "outbox_event", "generation_quote" CASCADE',
		);
		const active = await seedGuestDispatchJob();
		const waiting = await seedGuestDispatchJob();
		const nearExpiry = new Date(waiting.now.getTime() + 30_000);
		await client.generationJob.update({
			where: { id: waiting.jobId },
			data: { dispatchEligibleAt: new Date(waiting.now.getTime() + 15_000) },
		});
		await client.guestMediaTrial.update({
			where: { id: waiting.trialId },
			data: {
				projectedDispatchAt: waiting.now,
				estimateExpiresAt: nearExpiry,
				expiresAt: nearExpiry,
			},
		});
		const store = createTestDispatchStore({ environment: waiting.environment });
		try {
			await expect(
				store.claimDispatch({ jobId: waiting.jobId, version: 0 }),
			).resolves.toMatchObject({ deferred: true });
			const trial = await client.guestMediaTrial.findUniqueOrThrow({
				where: { id: waiting.trialId },
			});
			if (trial.ownerId === null) throw new Error("Active guest trial owner is required");
			await expect(
				Promise.all([
					client.generationJob.findUniqueOrThrow({ where: { id: waiting.jobId } }),
					client.creditReservation.findUniqueOrThrow({ where: { jobId: waiting.jobId } }),
					client.guestRiskBudgetBucket.findUniqueOrThrow({
						where: {
							promotionPeriod_subjectHash: {
								promotionPeriod: trial.promotionPeriod,
								subjectHash: "global",
							},
						},
					}),
					client.generationJob.count({ where: { ownerId: trial.ownerId } }),
					client.generationAttempt.count(),
				]),
			).resolves.toEqual([
				expect.objectContaining({
					status: "DISPATCH_QUEUED",
					failureCode: null,
					terminalAt: null,
				}),
				expect.objectContaining({
					status: "ACTIVE",
					releasedAmount: 0n,
				}),
				expect.objectContaining({ reservedMicros: 20_000n }),
				1,
				0,
			]);
			expect(trial).toMatchObject({
				currentJobId: waiting.jobId,
				eligibility: "IN_FLIGHT",
				riskState: "HELD",
				projectedDispatchAt: waiting.now,
				estimateExpiresAt: nearExpiry,
				expiresAt: nearExpiry,
				terminalAt: null,
			});
		} finally {
			await client.generationJob.updateMany({
				where: { id: { in: [active.jobId, waiting.jobId] } },
				data: { status: "FAILED", terminalAt: new Date() },
			});
			await Promise.all([
				revertRuntimeConfigOverride(active.overrideId, "task4-guest-test", client),
				revertRuntimeConfigOverride(waiting.overrideId, "task4-guest-test", client),
			]);
		}
	});

	it("rejects changes to an approved input's identity and refuses to sign it after expiry", async () => {
		const seeded = await seedReservedImageEditJob();
		const where = { id: seeded.assetId };
		await expect(
			client.mediaAsset.update({ where, data: { ownerId: crypto.randomUUID() } }),
		).rejects.toThrow("content identity is immutable");
		await expect(
			client.mediaAsset.update({ where, data: { verificationEngine: "video-workflow-v1" } }),
		).rejects.toThrow("verification engine is immutable");
		await client.mediaAsset.update({ where, data: { deleteAfter: new Date(0) } });
		const sign = vi.fn();
		const store = createTestDispatchStore({ createSignedReadUrl: sign });
		await expect(store.claimDispatch({ jobId: seeded.jobId, version: 0 })).rejects.toThrow(
			"Input asset is not ready",
		);
		expect(sign).not.toHaveBeenCalled();
		expect(await client.generationAttempt.count({ where: { jobId: seeded.jobId } })).toBe(0);
	});

	it("rejects dispatch when a ready input no longer matches the job-bound checksum", async () => {
		const seeded = await seedReservedImageEditJob();
		const replacementChecksum = "b".repeat(64);
		await client.generationJobAsset.updateMany({
			where: { jobId: seeded.jobId, assetId: seeded.assetId, role: "INPUT" },
			data: { assetChecksum: replacementChecksum },
		});

		const store = createDatabaseDispatchStore(client);
		await expect(store.claimDispatch({ jobId: seeded.jobId, version: 0 })).rejects.toThrow(
			"Input asset checksum no longer matches job binding",
		);
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({ status: "RESERVED", version: 0 });
	});

	it("rejects dispatch when later moderation evidence supersedes the approval", async () => {
		const seeded = await seedReservedImageEditJob();
		const asset = await client.mediaAsset.findUniqueOrThrow({ where: { id: seeded.assetId } });
		await client.assetModerationResult.create({
			data: {
				assetId: asset.id,
				assetChecksum: asset.checksum,
				verificationGeneration: asset.verificationGeneration,
				attemptNumber: asset.verificationAttemptCount + 1,
				evidenceKind: asset.kind,
				provider: asset.verificationProvider!,
				providerTaskId: asset.verificationProviderTaskId,
				ruleVersion: asset.verificationRuleVersion!,
				policyVersion: asset.verificationPolicyVersion!,
				status: "ERROR",
				reasonCode: "LATER_MODERATION_FAILURE",
				categories: {},
				rawEnvelope: { decision: "ERROR" },
			},
		});

		const store = createDatabaseDispatchStore(client);
		await expect(store.claimDispatch({ jobId: seeded.jobId, version: 0 })).rejects.toThrow(
			"Input asset moderation evidence is stale",
		);
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({ status: "RESERVED", version: 0 });
	});

	it("serializes input authorization with stale-asset reverification", async () => {
		const seeded = await seedReservedImageEditJob(1_000);
		let releaseAuthorization!: () => void;
		let authorizationReached!: () => void;
		const reached = new Promise<void>((resolve) => {
			authorizationReached = resolve;
		});
		const released = new Promise<void>((resolve) => {
			releaseAuthorization = resolve;
		});
		const store = createDatabaseDispatchStore(client, {
			createSignedReadUrl: async () => "https://private.example/input.png",
			afterInputAuthorization: async () => {
				authorizationReached();
				await released;
			},
		});

		const dispatching = store.claimDispatch({ jobId: seeded.jobId, version: 0 });
		await reached;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(seeded.verificationValidUntil.getTime() + 25));
		try {
			let verificationFinished = false;
			let verificationError: unknown;
			const verifying = verifyUpload(
				{ assetId: seeded.assetId },
				createOutputVerificationDependencies("ALLOW", (error) => {
					verificationError = error;
				}),
			).then(() => {
				verificationFinished = true;
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(verificationFinished).toBe(false);

			releaseAuthorization();
			await expect(dispatching).resolves.not.toBeNull();
			await verifying;
			expect(verificationError).toBeUndefined();
			await expect(
				client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			).resolves.toMatchObject({ status: "SUBMITTING", version: 1 });
			await expect(
				client.mediaAsset.findUniqueOrThrow({ where: { id: seeded.assetId } }),
			).resolves.toMatchObject({ status: "READY", verificationGeneration: 2 });
		} finally {
			releaseAuthorization();
			vi.useRealTimers();
		}
	});

	it.each([429, 503])(
		"preserves HTTP %i submission ambiguity through the handler and production store",
		async (status) => {
			const seeded = await seedReservedJobWithRoute("replicate");
			const outcome = await dispatchGeneration(
				{ jobId: seeded.jobId, version: 0 },
				{
					store: createTestDispatchStore(),
					getProvider: () =>
						new ReplicateProviderAdapter({
							apiToken: "test",
							fetch: responseFetch(status, { detail: "temporarily unavailable" }),
						}),
				},
			);
			expect(outcome.outcome).toBe("RECONCILE");
			const job = await client.generationJob.findUniqueOrThrow({
				where: { id: seeded.jobId },
				include: { attempts: { orderBy: { attemptNumber: "asc" } } },
			});
			expect(job.status).toBe("PROVIDER_PENDING");
			expect(job.attempts).toMatchObject([
				{ provider: "replicate", status: "SUBMISSION_UNCERTAIN", uncertainSubmission: true },
			]);
		},
	);

	it("does not claim a job for provider submission when the database kill switch is active", async () => {
		const seeded = await seedReservedJob("image-fast");
		const override = await createRuntimeConfigOverride(
			{
				configKey: "media.generation.enabled",
				value: false,
				reason: "test worker kill switch",
				createdByUserId: "admin-test",
			},
			client,
		);
		try {
			await expect(
				createTestDispatchStore().claimDispatch({
					jobId: seeded.jobId,
					version: 0,
				}),
			).rejects.toBeInstanceOf(DispatchAdmissionBlockedError);
			const job = await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } });
			expect(job).toMatchObject({ status: "RESERVED", version: 1 });
			expect(await client.generationAttempt.count({ where: { jobId: seeded.jobId } })).toBe(0);
			expect(
				await client.outboxEvent.findUniqueOrThrow({
					where: { dedupeKey: `generation-dispatch-kill-switch:${seeded.jobId}:1` },
				}),
			).toMatchObject({
				eventType: "GENERATION_DISPATCH",
				aggregateId: seeded.jobId,
				payload: { jobId: seeded.jobId, version: 1 },
			});
		} finally {
			await revertRuntimeConfigOverride(override.id, "admin-test", client);
		}
	});

	it("finalizes a non-retryable rejection and releases the entire reservation", async () => {
		const seeded = await seedReservedJob("image-fast");
		const dispatchStore = createTestDispatchStore();
		const claim = await dispatchStore.claimDispatch({ jobId: seeded.jobId, version: 0 });
		if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
			throw new Error("Expected available provider capacity");

		await dispatchStore.recordRejectedSubmission(claim!.attemptId, {
			code: "PROVIDER_REJECTED",
			message: "terminal rejection",
			retryable: false,
		});

		const finalizing = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
			include: { reservation: true },
		});
		expect(finalizing.status).toBe("FINALIZING");
		expect(finalizing.reservation?.status).toBe("ACTIVE");
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(1);

		await settleGeneration(
			{ jobId: seeded.jobId, version: finalizing.version },
			{ store: createDatabaseSettlementStore(client) },
		);

		const [job, reservation, account] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			client.creditAccount.findUniqueOrThrow({ where: { id: seeded.accountId } }),
		]);
		expect(job).toMatchObject({ status: "FAILED", failureCode: "PROVIDER_UNAVAILABLE" });
		expect(reservation.releasedAmount).toBe(reservation.amount);
		expect(account.reservedCredits).toBe(0n);
		expect(
			await client.creditLedgerEntry.count({
				where: { referenceKey: `settle:${seeded.jobId}`, type: "SETTLE", amount: 0n },
			}),
		).toBe(1);
	});

	it("routes a real HTTP 400 adapter rejection through zero-charge settlement", async () => {
		const seeded = await seedReservedJobWithRoute("fal");
		const outcome = await dispatchGeneration(
			{ jobId: seeded.jobId, version: 0 },
			{
				store: createTestDispatchStore(),
				getProvider: () =>
					new FalProviderAdapter({
						apiKey: "test",
						fetch: responseFetch(400, { detail: "invalid request" }),
					}),
			},
		);
		expect(outcome.outcome).toBe("REJECTED");
		const finalizing = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
		});
		expect(finalizing.status).toBe("FINALIZING");
		await settleGeneration(
			{ jobId: seeded.jobId, version: finalizing.version },
			{ store: createDatabaseSettlementStore(client) },
		);
		const [job, reservation] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		]);
		expect(job).toMatchObject({ status: "FAILED", failureCode: "PROVIDER_UNAVAILABLE" });
		expect(reservation).toMatchObject({
			status: "SETTLED",
			settledAmount: 0n,
			releasedAmount: reservation.amount,
		});
	});

	it("uses database elapsed time to preserve unconfirmed Gemini funding for recovery", async () => {
		const seeded = await seedReservedJob("image-quality");
		const outcome = await dispatchGeneration(
			{ jobId: seeded.jobId, version: 0 },
			{
				store: createTestDispatchStore(),
				getProvider: () =>
					new GeminiProviderAdapter({
						apiKey: "test",
						fetch: async () => {
							throw new DOMException("timed out", "AbortError");
						},
					}),
			},
		);
		expect(outcome.outcome).toBe("RECONCILE");
		const uncertain = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
			include: { attempts: true },
		});
		expect(uncertain.status).toBe("PROVIDER_PENDING");
		expect(uncertain.attempts).toMatchObject([
			{
				provider: "gemini",
				providerTaskId: null,
				status: "SUBMISSION_UNCERTAIN",
				uncertainSubmission: true,
			},
		]);
		expect(uncertain.attempts).toHaveLength(1);

		await client.generationAttempt.update({
			where: { id: uncertain.attempts[0]!.id },
			data: { reconciliationCount: 100, nextReconcileAt: new Date(0) },
		});
		await reconcileGenerations(
			{ limit: 100 },
			{
				store: createDatabaseReconciliationStore(client),
				getProvider: () =>
					new GeminiProviderAdapter({ apiKey: "unused", fetch: responseFetch(200, {}) }),
				now: () => new Date("2099-01-01T00:00:00.000Z"),
			},
		);
		// Neither retry count nor an application clock far ahead is an elapsed database deadline.
		expect(
			(
				await client.generationAttempt.findUniqueOrThrow({
					where: { id: uncertain.attempts[0]!.id },
				})
			).status,
		).toBe("SUBMISSION_UNCERTAIN");
		await client.$executeRaw`UPDATE "generation_attempt" SET "submittedAt" = clock_timestamp() - INTERVAL '31 minutes', "nextReconcileAt" = '1970-01-01' WHERE "id" = ${uncertain.attempts[0]!.id}`;
		await reconcileGenerations(
			{ limit: 100 },
			{
				store: createDatabaseReconciliationStore(client),
				getProvider: () =>
					new GeminiProviderAdapter({ apiKey: "unused", fetch: responseFetch(200, {}) }),
			},
		);
		const held = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
			include: { attempts: true },
		});
		expect(held).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			failureCode: "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
		});
		expect(held.attempts[0]).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			uncertainSubmission: true,
			nextReconcileAt: null,
		});
		expect(
			await client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(0);
		expect(
			await client.auditLog.count({
				where: { targetId: held.attempts[0]!.id, action: "MEDIA_SUBMISSION_NEEDS_RECONCILIATION" },
			}),
		).toBe(1);
	});

	it("freezes accepted work when the recovery provider is unavailable", async () => {
		const seeded = await seedPendingProviderJob();
		const recoveryNow = new Date("2000-01-01T00:00:00.000Z");
		const dueAt = new Date("1999-12-31T23:00:00.000Z");
		await client.generationAttempt.update({
			where: { id: seeded.attemptId },
			data: { nextReconcileAt: dueAt, updatedAt: dueAt },
		});

		await expect(
			reconcileGenerations(
				{ limit: 1 },
				{
					store: createDatabaseReconciliationStore(client),
					getProvider: () => {
						throw new Error("Provider recovery credentials are unavailable");
					},
					now: () => recoveryNow,
				},
			),
		).resolves.toEqual({ claimed: 1, reconciled: 0, outboxCommitted: false });

		const [job, attempt, reservation, settlementCount, audit] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
			client.creditReservation.findUniqueOrThrow({ where: { jobId: seeded.jobId } }),
			client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
			client.auditLog.findFirstOrThrow({
				where: {
					targetId: seeded.attemptId,
					action: "MEDIA_PROVIDER_RECOVERY_UNAVAILABLE",
				},
			}),
		]);
		expect(job).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			failureCode: "PROVIDER_RECOVERY_UNAVAILABLE",
		});
		expect(attempt).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			providerTaskId: seeded.providerTaskId,
			nextReconcileAt: null,
			reconcileLeaseToken: null,
			reconcileLeasedUntil: null,
			errorSnapshot: {
				code: "PROVIDER_RECOVERY_UNAVAILABLE",
				retryable: false,
				manualResolution: true,
			},
		});
		expect(reservation).toMatchObject({
			status: "ACTIVE",
			settledAmount: 0n,
			releasedAmount: 0n,
		});
		expect(settlementCount).toBe(0);
		expect(audit.metadata).toMatchObject({
			jobId: seeded.jobId,
			code: "PROVIDER_RECOVERY_UNAVAILABLE",
			creditsFrozen: true,
			pageAdmin: true,
		});
	});

	it("settles a provider-confirmed rejection at zero credits and preserves the decision", async () => {
		const seeded = await seedReservedJob("image-fast");
		const attempt = await client.generationAttempt.create({
			data: {
				jobId: seeded.jobId,
				attemptNumber: 1,
				provider: "replicate",
				providerModelId: "test-model",
				status: "NEEDS_RECONCILIATION",
				uncertainSubmission: true,
				requestSnapshot: {},
			},
		});
		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: {
				status: "NEEDS_RECONCILIATION",
				failureCode: "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
			},
		});
		await resolveAdminUncertainSubmission(
			{
				attemptId: attempt.id,
				resolution: "REJECTED",
				providerEvidenceReference: "provider-dashboard-rejection-123",
				actorUserId: "admin-reconciliation",
				idempotencyKey: `reject-${crypto.randomUUID()}`,
				reason: "Provider confirmed that no task was created",
			},
			client,
		);
		const finalizing = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
		});
		await settleGeneration(
			{ jobId: seeded.jobId, version: finalizing.version },
			{ store: createDatabaseSettlementStore(client) },
		);

		const [job, reservation, account, ledgerCount] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			client.creditAccount.findUniqueOrThrow({ where: { id: seeded.accountId } }),
			client.creditLedgerEntry.count({
				where: { referenceKey: `settle:${seeded.jobId}`, type: "SETTLE", amount: 0n },
			}),
		]);
		expect(job).toMatchObject({
			status: "FAILED",
			failureCode: "SUBMISSION_REJECTED_CONFIRMED",
		});
		expect(reservation).toMatchObject({
			status: "SETTLED",
			settledAmount: 0n,
			releasedAmount: seeded.credits,
		});
		expect(account.reservedCredits).toBe(0n);
		expect(ledgerCount).toBe(1);
	});

	it("persists typed Fal reconciliation endpoints without inventing provider task IDs", async () => {
		const seeded = await seedReservedJob("video-fast");
		const providerTaskId = `fal-real-task-${crypto.randomUUID()}`;
		const store = createTestDispatchStore();
		const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
		if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
			throw new Error("Expected available provider capacity");

		await store.recordSubmission(claim!.attemptId, {
			providerTaskId,
			status: "QUEUED",
			outcome: "accepted",
			idempotency: { key: claim!.attemptId, providerSupported: true, replayed: false },
			reconciliation: {
				statusUrl: `https://queue.fal.run/${providerTaskId}/status`,
				resultUrl: `https://queue.fal.run/${providerTaskId}/result`,
				submissionToken: claim!.attemptId,
			},
		});

		const attempt = await client.generationAttempt.findUniqueOrThrow({
			where: { id: claim!.attemptId },
		});
		expect(attempt).toMatchObject({
			providerTaskId,
			providerStatusUrl: `https://queue.fal.run/${providerTaskId}/status`,
			providerResultUrl: `https://queue.fal.run/${providerTaskId}/result`,
			submissionToken: claim!.attemptId,
		});
	});

	it("persists only the task-bound Kie common-job status URL", async () => {
		const seeded = await seedReservedJob("image-fast");
		const store = createTestDispatchStore();
		const providerTaskId = `kie/task ${crypto.randomUUID()}`;
		const statusUrl = `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(providerTaskId)}`;
		const acceptedAttempt = await client.generationAttempt.create({
			data: {
				jobId: seeded.jobId,
				attemptNumber: 1,
				provider: "kie",
				providerModelId: "nano-banana-2-lite",
				requestSnapshot: { catalogRoute: "kie" },
			},
		});

		await store.recordSubmission(acceptedAttempt.id, {
			providerTaskId,
			status: "QUEUED",
			outcome: "accepted",
			idempotency: { key: acceptedAttempt.id, providerSupported: false, replayed: false },
			reconciliation: {
				statusUrl,
				resultUrl: statusUrl,
				submissionToken: acceptedAttempt.id,
			},
		});

		await expect(
			client.generationAttempt.findUniqueOrThrow({ where: { id: acceptedAttempt.id } }),
		).resolves.toMatchObject({
			providerTaskId,
			providerStatusUrl: statusUrl,
			providerResultUrl: null,
		});

		const rejectedStatusUrls = [
			[
				"another host",
				(taskId: string) =>
					`https://attacker.test/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
			],
			[
				"credentials",
				(taskId: string) =>
					`https://user:secret@api.kie.ai/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
			],
			[
				"a port",
				(taskId: string) =>
					`https://api.kie.ai:443/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
			],
			[
				"the legacy Veo path",
				(taskId: string) =>
					`https://api.kie.ai/api/v1/veo/record-info?taskId=${encodeURIComponent(taskId)}`,
			],
			["another task ID", () => "https://api.kie.ai/api/v1/jobs/recordInfo?taskId=different-task"],
			[
				"an extra query parameter",
				(taskId: string) =>
					`https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}&redirect=https%3A%2F%2Fattacker.test`,
			],
			[
				"a fragment",
				(taskId: string) =>
					`https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}#secret`,
			],
			[
				"surrounding whitespace",
				(taskId: string) =>
					` https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
			],
		] as const;

		for (const [index, [reason, buildRejectedStatusUrl]] of rejectedStatusUrls.entries()) {
			const rejectedProviderTaskId = `kie-rejected-${index}-${crypto.randomUUID()}`;
			const rejectedAttempt = await client.generationAttempt.create({
				data: {
					jobId: seeded.jobId,
					attemptNumber: index + 2,
					provider: "kie",
					providerModelId: "nano-banana-2-lite",
					requestSnapshot: { catalogRoute: "kie", rejectedBecause: reason },
				},
			});
			await store.recordSubmission(rejectedAttempt.id, {
				providerTaskId: rejectedProviderTaskId,
				status: "QUEUED",
				outcome: "accepted",
				idempotency: { key: rejectedAttempt.id, providerSupported: false, replayed: false },
				reconciliation: {
					statusUrl: buildRejectedStatusUrl(rejectedProviderTaskId),
					submissionToken: rejectedAttempt.id,
				},
			});
			const recorded = await client.generationAttempt.findUniqueOrThrow({
				where: { id: rejectedAttempt.id },
			});
			expect(recorded.providerStatusUrl, reason).toBeNull();
		}
	});

	it("does not expose the Gemini finalization outbox before normalized outputs commit", async () => {
		const seeded = await seedReservedJob("image-quality");
		let releaseCommit!: () => void;
		let reachedBarrier!: () => void;
		const barrierReached = new Promise<void>((resolve) => {
			reachedBarrier = resolve;
		});
		const commitReleased = new Promise<void>((resolve) => {
			releaseCommit = resolve;
		});
		const store = createTestDispatchStore({
			beforeSynchronousCommit: async () => {
				reachedBarrier();
				await commitReleased;
			},
		});
		const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
		if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
			throw new Error("Expected available provider capacity");
		const submission = {
			providerTaskId: claim!.attemptId,
			status: "SUCCEEDED" as const,
			outcome: "accepted" as const,
			idempotency: { key: claim!.attemptId, providerSupported: true, replayed: false },
			reconciliation: { submissionToken: claim!.attemptId },
		};
		const result = {
			outputs: [
				{
					kind: "inline-base64" as const,
					mimeType: "image/png",
					data: "aGVsbG8=",
					trust: "untrusted-transfer-candidate" as const,
				},
			],
			progress: 100,
			providerCostMicros: 8_000,
			failure: null,
			retryable: false,
			providerCharged: true,
		};
		const completing = store.recordSubmission(claim!.attemptId, submission, result);
		let returned = false;
		void completing.then(() => {
			returned = true;
		});
		await barrierReached;
		expect(returned).toBe(false);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_FINALIZE" },
			}),
		).toBe(0);
		releaseCommit();
		const continuation = await completing;
		const persisted = await client.outboxEvent.findUniqueOrThrow({
			where: { dedupeKey: `generation-finalize:${seeded.jobId}:${claim!.attemptId}` },
		});
		expect(continuation).toEqual({ eventIds: [persisted.id] });
		const [attempt, transferEnvelope, outboxCount] = await Promise.all([
			client.generationAttempt.findUniqueOrThrow({ where: { id: claim!.attemptId } }),
			client.generationAttemptTransferEnvelope.findUniqueOrThrow({
				where: { attemptId: claim!.attemptId },
			}),
			client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_FINALIZE" },
			}),
		]);
		expect(attempt.responseSnapshot).toEqual({ providerCharged: true, outputCount: 1 });
		expect(transferEnvelope.payload).toEqual({
			version: 1,
			outputs: [{ kind: "inline-base64", mimeType: "image/png", data: "aGVsbG8=" }],
		});
		expect(outboxCount).toBe(1);
	});

	it.each([false, true])(
		"returns persisted submission continuation and preserves post-commit recovery (terminal=%s)",
		async (terminal) => {
			const seeded = await seedReservedJob("image-nano-banana-2-lite");
			const store = createTestDispatchStore();
			const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
			if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
				throw new Error("Expected available provider capacity");
			const dedupeKey = `generation-finalize:${seeded.jobId}:${claim!.attemptId}`;
			const existing = terminal
				? await client.outboxEvent.create({
						data: {
							eventType: "GENERATION_FINALIZE",
							aggregateType: "GENERATION_JOB",
							aggregateId: seeded.jobId,
							dedupeKey,
							payload: { jobId: seeded.jobId },
						},
					})
				: undefined;
			observedQueries = [];
			const continuation = await store.recordSubmission(
				claim!.attemptId,
				{
					outcome: "accepted",
					status: terminal ? "SUCCEEDED" : "RUNNING",
					providerTaskId: `c6-${claim!.attemptId}`,
					idempotency: { providerSupported: false, replayed: false },
					reconciliation: { submissionToken: claim!.attemptId },
				},
				terminal ? normalizedResult("confirmed") : undefined,
			);
			expect(continuation).toEqual(
				terminal ? { eventIds: [existing!.id] } : { eventIds: [], pollAttemptId: claim!.attemptId },
			);
			const readStatements = observedQueries.filter((s) => /^\s*SELECT/i.test(s));
			expect(readStatements[0]).toMatch(/generation_attempt.*FOR UPDATE/);
			expect(readStatements[1]).toContain('AS "callbackPending"');
			if (!terminal) expect(readStatements).toHaveLength(2);
			// Discarding the returned value simulates a crash after commit; recovery still finds it.
			observedQueries = [];
			const recovered = await getSubmittedGenerationContinuation(seeded.jobId, client);
			const recoverySqlCount = observedQueries.length;
			if (terminal) expect(recovered.eventIds).toContain(existing!.id);
			else expect(recovered).toEqual(continuation);
			console.info(
				"C6_ISOLATED_DB_CONTINUATION_SQL",
				JSON.stringify({ terminal, n: 1, before: recoverySqlCount, after: 0 }),
			);
			const read = () =>
				client.generationAttempt.findUniqueOrThrow({ where: { id: claim!.attemptId } });
			const before = await read();
			observedQueries = [];
			// Duplicate acknowledgements and unknown commit outcomes cannot mutate the winner.
			await expect(
				store.recordSubmission(claim!.attemptId, {
					outcome: "accepted",
					status: terminal ? "SUCCEEDED" : "RUNNING",
					providerTaskId: `c6-${claim!.attemptId}`,
					idempotency: { providerSupported: false, replayed: true },
					reconciliation: { submissionToken: claim!.attemptId },
				}),
			).resolves.toEqual(recovered);
			await store.recordUncertainSubmission(claim!.attemptId, {
				classification: "transport",
				phase: "post_send",
				providerTaskId: before.providerTaskId!,
			});
			await expect(
				store.recordSubmission(claim!.attemptId, {
					outcome: "accepted",
					status: "RUNNING",
					providerTaskId: "another-task",
					idempotency: { providerSupported: false, replayed: true },
					reconciliation: { submissionToken: claim!.attemptId },
				}),
			).rejects.toThrow("PROVIDER_SUBMISSION_TASK_MISMATCH");
			expect(observedQueries.some((s) => /^\s*(UPDATE|INSERT|DELETE)/i.test(s))).toBe(false);
			expect(await read()).toEqual(before);
			expect(await client.creditReservation.count({ where: { jobId: seeded.jobId } })).toBe(1);
		},
	);

	it("queries a success ACK without a result immediately, without dispatching an empty transfer", async () => {
		const { jobId } = await seedReservedJob("image-quality");
		const store = createTestDispatchStore();
		const claim = await store.claimDispatch({ jobId, version: 0 });
		if (!claim || !("attemptId" in claim)) throw new Error("Expected available provider capacity");
		const { attemptId } = claim;
		const ack = {
			outcome: "accepted",
			status: "SUCCEEDED",
			providerTaskId: attemptId,
			idempotency: { providerSupported: true, replayed: false },
			reconciliation: { submissionToken: attemptId },
		} as const;
		const expected = { eventIds: [], pollAttemptId: attemptId };
		await expect(store.recordSubmission(attemptId, ack)).resolves.toEqual(expected);
		await expect(store.recordSubmission(attemptId, ack)).resolves.toEqual(expected);
		const attempt = await client.generationAttempt.findUniqueOrThrow({ where: { id: attemptId } });
		expect(attempt).toMatchObject({
			providerTaskId: attemptId,
			status: "SUBMITTED",
			completedAt: null,
		});
		expect(attempt.nextReconcileAt).toEqual(attempt.submittedAt);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: jobId, eventType: "GENERATION_FINALIZE" },
			}),
		).toBe(0);
		expect((await client.creditReservation.findUniqueOrThrow({ where: { jobId } })).status).toBe(
			"ACTIVE",
		);
	});

	it.each(["matching", "different", "wrong-event", "processed"] as const)(
		"reuses only a matching original and a live event for the same job (%s)",
		async (prior) => {
			const { jobId } = await seedReservedJob("image-quality");
			const store = createTestDispatchStore();
			const claim = await store.claimDispatch({ jobId, version: 0 });
			if (!claim || !("attemptId" in claim))
				throw new Error("Expected available provider capacity");
			const { attemptId } = claim;
			const dedupeKey = `generation-finalize:${jobId}:${attemptId}`;
			const payload = {
				version: 1,
				outputs: [{ kind: "remote-url", url: "https://replicate.delivery/first.png" }],
			};
			if (prior === "matching" || prior === "different")
				await client.generationAttemptTransferEnvelope.create({ data: { attemptId, payload } });
			else
				await client.outboxEvent.create({
					data: {
						eventType: "GENERATION_FINALIZE",
						aggregateType: "GENERATION_JOB",
						aggregateId: jobId,
						dedupeKey,
						payload: { jobId: prior === "wrong-event" ? "unrelated" : jobId },
						status: prior === "processed" ? "PROCESSED" : "PENDING",
					},
				});
			const before = await client.generationAttempt.findUniqueOrThrow({ where: { id: attemptId } });
			const submit = (key: string) =>
				store.recordSubmission(
					attemptId,
					{
						outcome: "accepted",
						status: "SUCCEEDED",
						providerTaskId: attemptId,
						idempotency: { providerSupported: true, replayed: false },
						reconciliation: { submissionToken: attemptId },
					},
					normalizedResult(key),
				);
			if (prior === "matching") {
				const continuation = await submit("first");
				expect(continuation).toEqual({ eventIds: [expect.any(String)] });
				await expect(submit("second")).resolves.toEqual(continuation);
			} else {
				await expect(submit("second")).rejects.toThrow("GENERATION_OUTPUT_STATE_CONFLICT");
				expect(
					await client.generationAttempt.findUniqueOrThrow({ where: { id: attemptId } }),
				).toEqual(before);
				expect(
					(await client.generationJob.findUniqueOrThrow({ where: { id: jobId } })).status,
				).toBe("SUBMITTING");
			}
			const saved = await client.generationAttemptTransferEnvelope.findUnique({
				where: { attemptId },
			});
			expect(saved?.payload).toEqual(
				prior === "matching" || prior === "different" ? payload : undefined,
			);
			expect(await client.outboxEvent.count({ where: { dedupeKey } })).toBe(
				prior === "different" ? 0 : 1,
			);
			expect((await client.creditReservation.findUniqueOrThrow({ where: { jobId } })).status).toBe(
				"ACTIVE",
			);
		},
	);

	it.each([false, true])(
		"returns the winning synchronous event only after commit and rolls back on failure (%s)",
		async (rollback) => {
			const seeded = await seedReservedJob("image-quality");
			const store = createTestDispatchStore({
				beforeSynchronousCommit: async () => {
					if (rollback) throw new Error("C6_TEST_ROLLBACK");
				},
			});
			const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
			if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
				throw new Error("Expected available provider capacity");
			const dedupeKey = `generation-finalize:${seeded.jobId}:${claim!.attemptId}`;
			const existing = rollback
				? undefined
				: await client.outboxEvent.create({
						data: {
							eventType: "GENERATION_FINALIZE",
							aggregateType: "GENERATION_JOB",
							aggregateId: seeded.jobId,
							dedupeKey,
							payload: { jobId: seeded.jobId },
						},
					});
			const completing = store.recordSubmission(
				claim!.attemptId,
				{
					outcome: "accepted",
					status: "SUCCEEDED",
					providerTaskId: claim!.attemptId,
					idempotency: { providerSupported: true, replayed: false },
					reconciliation: { submissionToken: claim!.attemptId },
				},
				{
					outputs: [
						{
							kind: "inline-base64",
							mimeType: "image/png",
							data: "aGVsbG8=",
							trust: "untrusted-transfer-candidate",
						},
					],
					progress: 100,
					providerCostMicros: 8_000,
					failure: null,
					retryable: false,
					providerCharged: true,
				},
			);
			if (rollback) {
				await expect(completing).rejects.toThrow("C6_TEST_ROLLBACK");
				expect(await client.outboxEvent.count({ where: { dedupeKey } })).toBe(0);
				expect(
					await client.generationAttemptTransferEnvelope.count({
						where: { attemptId: claim!.attemptId },
					}),
				).toBe(0);
				expect(
					(await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } })).status,
				).toBe("SUBMITTING");
			} else {
				await expect(completing).resolves.toEqual({ eventIds: [existing!.id] });
				expect(await client.outboxEvent.count({ where: { dedupeKey } })).toBe(1);
			}
			expect(
				(await client.creditReservation.findUniqueOrThrow({ where: { jobId: seeded.jobId } }))
					.status,
			).toBe("ACTIVE");
		},
	);

	it("returns explicit empty continuation for synchronous success without usable outputs while credits stay frozen", async () => {
		const seeded = await seedReservedJob("image-quality");
		const store = createTestDispatchStore();
		const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
		if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
			throw new Error("Expected available provider capacity");
		await expect(
			store.recordSubmission(
				claim!.attemptId,
				{
					outcome: "accepted",
					status: "SUCCEEDED",
					providerTaskId: claim!.attemptId,
					idempotency: { providerSupported: true, replayed: false },
					reconciliation: { submissionToken: claim!.attemptId },
				},
				{
					outputs: [],
					progress: 100,
					providerCostMicros: 8_000,
					failure: null,
					retryable: false,
					providerCharged: true,
				},
			),
		).resolves.toEqual({ eventIds: [] });
		expect(
			(await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } })).status,
		).toBe("NEEDS_RECONCILIATION");
		expect(
			(await client.creditReservation.findUniqueOrThrow({ where: { jobId: seeded.jobId } })).status,
		).toBe("ACTIVE");
		expect(
			await client.outboxEvent.count({
				where: {
					aggregateId: seeded.jobId,
					eventType: { in: ["GENERATION_FINALIZE", "GENERATION_SETTLE"] },
				},
			}),
		).toBe(0);
	});

	it("never transfers a diagnostic URL without an envelope, scrubs the URL and holds the reservation", async () => {
		const seeded = await seedFinalizingJob();
		const attempt = await client.generationAttempt.findFirstOrThrow({
			where: { jobId: seeded.jobId, status: "SUCCEEDED" },
		});
		await client.$transaction([
			client.generationAttemptTransferEnvelope.delete({ where: { attemptId: attempt.id } }),
			client.generationAttempt.update({
				where: { id: attempt.id },
				data: {
					responseSnapshot: {
						providerCharged: true,
						outputs: [
							{
								kind: "remote-url",
								url: "https://replicate.delivery/legacy-signed.png?signature=secret",
								trust: "untrusted-transfer-candidate",
							},
						],
					},
				},
			}),
		]);

		const claim = await createDatabaseFinalizationStore(client).claimFinalization({
			jobId: seeded.jobId,
			version: seeded.version,
		});
		expect(claim).toBeNull();
		const [job, updated, envelope, reservation] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.generationAttempt.findUniqueOrThrow({ where: { id: attempt.id } }),
			client.generationAttemptTransferEnvelope.findUnique({ where: { attemptId: attempt.id } }),
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		]);
		expect(job).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			failureCode: "TRANSFER_ENVELOPE_INVALID",
		});
		expect(updated.responseSnapshot).toEqual({ providerCharged: true, outputCount: 1 });
		expect(updated.uncertainSubmission).toBe(true);
		expect(envelope).toBeNull();
		expect(reservation).toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
	});

	it("keeps the guest reservation active if the transfer envelope is missing", async () => {
		const seeded = await seedGuestFinalizingJob();
		const attempt = await client.generationAttempt.findFirstOrThrow({
			where: { jobId: seeded.jobId, status: "SUCCEEDED" },
		});
		await client.generationAttemptTransferEnvelope.delete({ where: { attemptId: attempt.id } });
		await expect(
			createDatabaseFinalizationStore(client).claimFinalization({
				jobId: seeded.jobId,
				version: seeded.version,
			}),
		).resolves.toBeNull();
		expect(
			await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).toMatchObject({ status: "NEEDS_RECONCILIATION", failureCode: "TRANSFER_ENVELOPE_INVALID" });
		expect(
			await client.creditReservation.findUniqueOrThrow({ where: { jobId: seeded.jobId } }),
		).toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(0);
	});

	it("settles a guest success with zero outputs without publishing media", async () => {
		const seeded = await seedGuestFinalizingJob();
		await replaceFinalizationOutputs(seeded.jobId, []);

		await expect(
			createDatabaseFinalizationStore(client).claimFinalization({
				jobId: seeded.jobId,
				version: seeded.version,
			}),
		).resolves.toBeNull();

		const [failedJob, attempt, outputCount, settlementEvents] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.generationAttempt.findFirstOrThrow({ where: { jobId: seeded.jobId } }),
			client.generationJobAsset.count({ where: { jobId: seeded.jobId, role: "OUTPUT" } }),
			client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		]);
		expect(failedJob).toMatchObject({
			status: "FINALIZING",
			failureCode: "GUEST_OUTPUT_CARDINALITY_INVALID",
		});
		expect(attempt).toMatchObject({
			status: "SUCCEEDED",
			errorSnapshot: expect.objectContaining({ code: "GUEST_OUTPUT_CARDINALITY_INVALID" }),
		});
		expect(outputCount).toBe(0);
		expect(settlementEvents).toBe(1);

		await expect(
			settleGeneration(
				{ jobId: seeded.jobId, version: failedJob.version },
				{ store: createDatabaseSettlementStore(client) },
			),
		).resolves.toEqual({ outcome: "SETTLED" });
		await expect(
			Promise.all([
				client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
				client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			]),
		).resolves.toEqual([
			expect.objectContaining({
				status: "FAILED",
				failureCode: "GUEST_OUTPUT_CARDINALITY_INVALID",
			}),
			expect.objectContaining({ status: "SETTLED", settledAmount: 0n, releasedAmount: 4n }),
		]);
	});

	it("settles a guest success with multiple outputs without publishing media", async () => {
		const seeded = await seedGuestFinalizingJob();
		await replaceFinalizationOutputs(seeded.jobId, [
			{
				kind: "remote-url",
				url: "https://replicate.delivery/guest-output-1.png",
			},
			{
				kind: "remote-url",
				url: "https://replicate.delivery/guest-output-2.png",
			},
		]);

		await expect(
			createDatabaseFinalizationStore(client).claimFinalization({
				jobId: seeded.jobId,
				version: seeded.version,
			}),
		).resolves.toBeNull();
		const failedJob = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
		});
		await expect(
			Promise.all([
				client.generationJobAsset.count({ where: { jobId: seeded.jobId, role: "OUTPUT" } }),
				client.outboxEvent.count({
					where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
				}),
			]),
		).resolves.toEqual([0, 1]);

		await settleGeneration(
			{ jobId: seeded.jobId, version: failedJob.version },
			{ store: createDatabaseSettlementStore(client) },
		);
		await expect(
			Promise.all([
				client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
				client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			]),
		).resolves.toEqual([
			expect.objectContaining({
				status: "FAILED",
				failureCode: "GUEST_OUTPUT_CARDINALITY_INVALID",
			}),
			expect.objectContaining({ status: "SETTLED", settledAmount: 0n, releasedAmount: 4n }),
		]);
	});

	it("preserves multiple registered outputs as finalization candidates", async () => {
		const seeded = await seedFinalizingJob();
		await replaceFinalizationOutputs(seeded.jobId, [
			{
				kind: "remote-url",
				url: "https://replicate.delivery/registered-output-1.png",
			},
			{
				kind: "remote-url",
				url: "https://replicate.delivery/registered-output-2.png",
			},
		]);

		const claim = await createDatabaseFinalizationStore(client).claimFinalization({
			jobId: seeded.jobId,
			version: seeded.version,
		});

		expect(claim?.candidates).toHaveLength(2);
		expect(claim?.candidates.map((candidate) => candidate.output)).toEqual([
			expect.objectContaining({ url: "https://replicate.delivery/registered-output-1.png" }),
			expect.objectContaining({ url: "https://replicate.delivery/registered-output-2.png" }),
		]);
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({ status: "FINALIZING", failureCode: null });
	});

	it("freezes an invalid persisted transfer envelope without releasing credits", async () => {
		const seeded = await seedFinalizingJob();
		const attempt = await client.generationAttempt.findFirstOrThrow({
			where: { jobId: seeded.jobId, status: "SUCCEEDED" },
		});
		await client.generationAttemptTransferEnvelope.update({
			where: { attemptId: attempt.id },
			data: {
				payload: {
					version: 1,
					outputs: [{ kind: "remote-url", url: "http://unsafe.example/output.png" }],
				},
			},
		});

		await expect(
			createDatabaseFinalizationStore(client).claimFinalization({
				jobId: seeded.jobId,
				version: seeded.version,
			}),
		).resolves.toBeNull();
		const [job, updatedAttempt, reservation] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.generationAttempt.findUniqueOrThrow({ where: { id: attempt.id } }),
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		]);
		expect(job).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			failureCode: "TRANSFER_ENVELOPE_INVALID",
		});
		expect(updatedAttempt).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			uncertainSubmission: true,
		});
		expect(reservation).toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
	});

	it("keeps finalization pending and queues retry when transfer fails transiently", async () => {
		const seeded = await seedFinalizingJob();
		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: { finalizationStage: "MODERATION", finalizationRetryCount: 4 },
		});
		const outcome = await finalizeMedia(
			{ jobId: seeded.jobId, version: seeded.version },
			{
				store: createDatabaseFinalizationStore(client),
				persistCandidate: async () => {
					throw Object.assign(new Error("temporary storage timeout"), {
						code: "STORAGE_TRANSFER_RETRYABLE",
						stage: "TRANSFER",
						retryable: true,
					});
				},
			},
		);
		expect(outcome).toMatchObject({ outcome: "RETRY_SCHEDULED", readyOutputs: 0 });
		const [job] = await client.$queryRaw<
			Array<{
				status: string;
				finalizationStage: string | null;
				finalizationRetryCount: number;
				finalizationErrorCode: string | null;
				nextFinalizeAt: Date | null;
			}>
		>`SELECT "status", "finalizationStage", "finalizationRetryCount",
		          "finalizationErrorCode", "nextFinalizeAt"
		   FROM "generation_job" WHERE "id" = ${seeded.jobId}`;
		expect(job).toMatchObject({
			status: "FINALIZING",
			finalizationStage: "TRANSFER",
			finalizationRetryCount: 1,
			finalizationErrorCode: "STORAGE_TRANSFER_RETRYABLE",
		});
		expect(job?.nextFinalizeAt).toBeInstanceOf(Date);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(0);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_FINALIZE_RETRY" },
			}),
		).toBe(1);
	});

	it("retries finalization after terminalizing an exhausted output transfer before settlement", async () => {
		const seeded = await seedFinalizingJob();
		const store = createDatabaseFinalizationStore(client);
		const claim = await store.claimFinalization({ jobId: seeded.jobId, version: seeded.version });
		if (!claim?.candidates[0]) throw new Error("Expected a finalization candidate");
		const candidate = claim.candidates[0];
		const assetId = `asset_${createHash("sha256")
			.update(`${seeded.jobId}:${candidate.key}`)
			.digest("base64url")
			.slice(0, 32)}`;
		const transferToken = crypto.randomUUID();
		const transferLeaseExpiresAt = new Date(Date.now() + 60_000);
		const stagingObjectKey = `users/${claim.ownerId}/staging/${assetId}/${transferToken}.png`;
		const objectKey = `users/${claim.ownerId}/assets/${assetId}/original.png`;
		await client.$transaction([
			client.generationJob.update({
				where: { id: seeded.jobId },
				data: {
					finalizationStage: "TRANSFER",
					finalizationRetryCount: 4,
					finalizationErrorCode: "STORAGE_TRANSFER_RETRYABLE",
				},
			}),
			client.mediaAsset.create({
				data: {
					id: assetId,
					ownerType: "USER",
					ownerId: claim.ownerId,
					kind: "OUTPUT",
					status: "VERIFYING",
					objectKey,
					mimeType: "image/png",
					byteSize: 0n,
					sourceUrl: `provider-output:${candidate.key}`,
					outputTransferToken: transferToken,
					outputTransferLeaseExpiresAt: transferLeaseExpiresAt,
					outputStagingObjectKey: stagingObjectKey,
					outputPromotionMultipartUploadId: `promotion-${assetId}`,
				},
			}),
			client.generationJobAsset.create({
				data: { jobId: seeded.jobId, assetId, assetChecksum: "", role: "OUTPUT" },
			}),
		]);
		await expect(store.inspectCandidate(seeded.jobId, candidate.key)).resolves.toMatchObject({
			assetId,
			placeholder: { transferInProgress: true },
		});

		const failure = {
			code: "STORAGE_TRANSFER_RETRYABLE",
			stage: "TRANSFER" as const,
			retryable: true,
			assetId,
			transferToken,
			candidateKey: candidate.key,
		};
		await Promise.all([
			store.recordFinalizationRetry(claim, failure),
			store.recordFinalizationRetry(claim, failure),
		]);

		await expect(
			client.mediaAsset.findUniqueOrThrow({ where: { id: assetId } }),
		).resolves.toMatchObject({
			status: "VERIFICATION_FAILED",
			verificationLastErrorCode: "STORAGE_TRANSFER_EXHAUSTED",
			outputTransferToken: null,
			outputTransferLeaseExpiresAt: null,
			outputStagingObjectKey: null,
			outputPromotionMultipartUploadId: null,
		});
		await expect(store.inspectCandidate(seeded.jobId, candidate.key)).resolves.toMatchObject({
			assetId,
			placeholder: { exhausted: true },
		});
		await expect(
			createFinalizationDependencies(
				{ MEDIA_SAFETY_ADAPTER: "test" },
				{ store, safety: new TestMediaSafetyAdapter("ALLOW"), database: client },
			).persistCandidate(claim, candidate),
		).rejects.toMatchObject({
			code: "STORAGE_TRANSFER_EXHAUSTED",
			stage: "TRANSFER",
			retryable: false,
		});
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({
			status: "FINALIZING",
			finalizationStage: "TRANSFER",
			finalizationRetryCount: 5,
			finalizationErrorCode: "STORAGE_TRANSFER_EXHAUSTED",
			nextFinalizeAt: expect.any(Date),
		});
		await expect(
			client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_FINALIZE_RETRY" },
			}),
		).resolves.toBe(1);
		await expect(
			client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).resolves.toBe(0);
		await expect(client.outboxEvent.findMany({ where: { aggregateId: assetId } })).resolves.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					eventType: "MEDIA_UPLOAD_CLEANUP",
					payload: expect.objectContaining({
						objectKey: stagingObjectKey,
						promotionObjectKey: objectKey,
						promotionMultipartUploadId: `promotion-${assetId}`,
						storageReservationReferenceKey: `generation-output:${assetId}`,
					}),
				}),
			]),
		);
		const cleanup = await client.outboxEvent.findUniqueOrThrow({
			where: { dedupeKey: `generation-output-terminal-cleanup:${assetId}:${transferToken}` },
		});
		expect(cleanup.availableAt.getTime()).toBeGreaterThanOrEqual(transferLeaseExpiresAt.getTime());
		const siblingWaitAt = new Date(Date.now() + 60_000);
		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: {
				finalizationErrorCode: "OUTPUT_TRANSFER_IN_PROGRESS",
				nextFinalizeAt: siblingWaitAt,
			},
		});
		await store.recordFinalizationRetry(claim, failure);
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({
			finalizationRetryCount: 5,
			finalizationErrorCode: "OUTPUT_TRANSFER_IN_PROGRESS",
			nextFinalizeAt: siblingWaitAt,
		});
		const finalizationDependencies = createFinalizationDependencies(
			{ MEDIA_SAFETY_ADAPTER: "test" },
			{ store, safety: new TestMediaSafetyAdapter("ALLOW"), database: client },
		);

		await expect(
			finalizeMedia(
				{ jobId: seeded.jobId, version: seeded.version },
				{
					store,
					persistCandidate: (candidateClaim, candidateToPersist) =>
						finalizationDependencies.persistCandidate(candidateClaim, candidateToPersist),
				},
			),
		).resolves.toEqual({ outcome: "FINALIZED", readyOutputs: 0 });
		await expect(
			client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).resolves.toBe(1);

		await settleGeneration(
			{ jobId: seeded.jobId, version: seeded.version },
			{ store: createDatabaseSettlementStore(client) },
		);
		await expect(
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).resolves.toMatchObject({
			status: "SETTLED",
			settledAmount: 0n,
			releasedAmount: seeded.credits,
		});
	});

	it("does not count an in-progress transfer or terminalize its expired token", async () => {
		const seeded = await seedFinalizingJob();
		const store = createDatabaseFinalizationStore(client);
		const claim = await store.claimFinalization({ jobId: seeded.jobId, version: seeded.version });
		if (!claim?.candidates[0]) throw new Error("Expected a finalization candidate");
		const candidate = claim.candidates[0];
		const assetId = `asset_${createHash("sha256")
			.update(`${seeded.jobId}:${candidate.key}`)
			.digest("base64url")
			.slice(0, 32)}`;
		const transferToken = crypto.randomUUID();
		await client.$transaction([
			client.generationJob.update({
				where: { id: seeded.jobId },
				data: {
					finalizationStage: "MODERATION",
					finalizationRetryCount: 4,
					finalizationErrorCode: "MODERATION_RETRYABLE",
				},
			}),
			client.mediaAsset.create({
				data: {
					id: assetId,
					ownerType: "USER",
					ownerId: claim.ownerId,
					kind: "OUTPUT",
					status: "VERIFYING",
					objectKey: `users/${claim.ownerId}/assets/${assetId}/original.png`,
					mimeType: "image/png",
					byteSize: 0n,
					sourceUrl: `provider-output:${candidate.key}`,
					outputTransferToken: transferToken,
					outputTransferLeaseExpiresAt: new Date(Date.now() + 60_000),
					outputStagingObjectKey: `users/${claim.ownerId}/staging/${assetId}/${transferToken}.png`,
				},
			}),
			client.generationJobAsset.create({
				data: { jobId: seeded.jobId, assetId, assetChecksum: "", role: "OUTPUT" },
			}),
		]);

		await expect(
			createFinalizationDependencies(
				{ MEDIA_SAFETY_ADAPTER: "test" },
				{ store, safety: new TestMediaSafetyAdapter("ALLOW"), database: client },
			).persistCandidate(claim, candidate),
		).rejects.toMatchObject({
			code: "OUTPUT_TRANSFER_IN_PROGRESS",
			stage: "TRANSFER",
			retryable: true,
		});
		const inProgress = {
			code: "OUTPUT_TRANSFER_IN_PROGRESS",
			stage: "TRANSFER" as const,
			retryable: true,
		};
		await Promise.all([
			store.recordFinalizationRetry(claim, inProgress),
			store.recordFinalizationRetry(claim, inProgress),
		]);
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({
			finalizationStage: "TRANSFER",
			finalizationRetryCount: 0,
			finalizationErrorCode: "OUTPUT_TRANSFER_IN_PROGRESS",
			nextFinalizeAt: expect.any(Date),
		});
		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: {
				finalizationStage: "TRANSFER",
				finalizationRetryCount: 4,
				finalizationErrorCode: "STORAGE_TRANSFER_RETRYABLE",
			},
		});
		await store.recordFinalizationRetry(claim, {
			code: "STORAGE_TRANSFER_RETRYABLE",
			stage: "TRANSFER",
			retryable: true,
			assetId,
			transferToken: crypto.randomUUID(),
			candidateKey: candidate.key,
		});
		await expect(
			client.mediaAsset.findUniqueOrThrow({ where: { id: assetId } }),
		).resolves.toMatchObject({
			status: "VERIFYING",
			outputTransferToken: transferToken,
		});
		await client.mediaAsset.update({
			where: { id: assetId },
			data: { outputTransferLeaseExpiresAt: new Date(Date.now() - 60_000) },
		});

		await store.recordFinalizationRetry(claim, {
			code: "STORAGE_TRANSFER_RETRYABLE",
			stage: "TRANSFER",
			retryable: true,
			assetId,
			transferToken,
			candidateKey: candidate.key,
		});

		await expect(
			client.mediaAsset.findUniqueOrThrow({ where: { id: assetId } }),
		).resolves.toMatchObject({
			status: "VERIFYING",
			outputTransferToken: transferToken,
		});
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({
			finalizationRetryCount: 6,
			finalizationErrorCode: "STORAGE_TRANSFER_RETRYABLE",
			nextFinalizeAt: expect.any(Date),
		});
		await expect(
			client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).resolves.toBe(0);
	});

	it("re-arms a transfer wait after each expired transfer token loses its fence", async () => {
		const seeded = await seedFinalizingJob();
		const store = createDatabaseFinalizationStore(client);
		const claim = await store.claimFinalization({ jobId: seeded.jobId, version: seeded.version });
		if (!claim?.candidates[0]) throw new Error("Expected a finalization candidate");
		const candidate = claim.candidates[0];
		const assetId = createHash("sha256")
			.update(`${seeded.jobId}:${candidate.key}`)
			.digest("base64url")
			.slice(0, 32);
		const activeToken = crypto.randomUUID();
		await client.$transaction([
			client.mediaAsset.create({
				data: {
					id: assetId,
					ownerType: "USER",
					ownerId: claim.ownerId,
					kind: "OUTPUT",
					status: "VERIFYING",
					objectKey: `users/${claim.ownerId}/assets/${assetId}/original.png`,
					mimeType: "image/png",
					byteSize: 0n,
					sourceUrl: `provider-output:${candidate.key}`,
					outputTransferToken: activeToken,
					outputTransferLeaseExpiresAt: new Date(Date.now() + 60_000),
					outputStagingObjectKey: `users/${claim.ownerId}/staging/${assetId}/${activeToken}.png`,
				},
			}),
			client.generationJobAsset.create({
				data: { jobId: seeded.jobId, assetId, assetChecksum: "", role: "OUTPUT" },
			}),
		]);
		const waitEvents = {
			aggregateId: seeded.jobId,
			eventType: "GENERATION_FINALIZE_RETRY",
			dedupeKey: { startsWith: `generation-finalize-transfer-wait:${seeded.jobId}:` },
		} as const;

		await store.recordFinalizationRetry(claim, {
			code: "OUTPUT_TRANSFER_FENCE_LOST",
			stage: "TRANSFER",
			retryable: true,
			assetId,
			transferToken: activeToken,
			candidateKey: candidate.key,
		});
		await expect(client.outboxEvent.count({ where: waitEvents })).resolves.toBe(1);
		await client.outboxEvent.updateMany({
			where: { ...waitEvents, status: "PENDING" },
			data: { status: "PROCESSED", processedAt: new Date() },
		});

		const expiredTokenA = crypto.randomUUID();
		await client.mediaAsset.update({
			where: { id: assetId },
			data: {
				outputTransferToken: expiredTokenA,
				outputTransferLeaseExpiresAt: new Date(Date.now() - 60_000),
			},
		});
		await store.recordFinalizationRetry(claim, {
			code: "OUTPUT_TRANSFER_FENCE_LOST",
			stage: "TRANSFER",
			retryable: true,
			assetId,
			transferToken: expiredTokenA,
			candidateKey: candidate.key,
		});
		await expect(client.outboxEvent.count({ where: waitEvents })).resolves.toBe(2);
		await client.outboxEvent.updateMany({
			where: { ...waitEvents, status: "PENDING" },
			data: { status: "PROCESSED", processedAt: new Date() },
		});

		const expiredTokenB = crypto.randomUUID();
		await client.mediaAsset.update({
			where: { id: assetId },
			data: { outputTransferToken: expiredTokenB },
		});
		await store.recordFinalizationRetry(claim, {
			code: "OUTPUT_TRANSFER_FENCE_LOST",
			stage: "TRANSFER",
			retryable: true,
			assetId,
			transferToken: expiredTokenB,
			candidateKey: candidate.key,
		});

		await expect(client.outboxEvent.count({ where: waitEvents })).resolves.toBe(3);
		await expect(
			client.outboxEvent.count({ where: { ...waitEvents, status: "PENDING" } }),
		).resolves.toBe(1);
	});

	it("does not settle a moderation ERROR and keeps REVIEW assets non-ready", async () => {
		const errorSeed = await seedFinalizingJob();
		const errorOutcome = await finalizeMedia(
			{ jobId: errorSeed.jobId, version: errorSeed.version },
			{
				store: createDatabaseFinalizationStore(client),
				persistCandidate: async () => {
					throw {
						code: "MODERATION_RETRYABLE",
						stage: "MODERATION",
						retryable: true,
					};
				},
			},
		);
		expect(errorOutcome.outcome).toBe("RETRY_SCHEDULED");
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: errorSeed.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(0);

		const reviewSeed = await seedFinalizingJob();
		const reviewAttempt = await client.generationAttempt.findFirstOrThrow({
			where: { jobId: reviewSeed.jobId, status: "SUCCEEDED" },
			select: { id: true, job: { select: { ownerId: true } } },
		});
		const reviewChecksum = "b".repeat(64);
		const reviewAsset = await client.mediaAsset.create({
			data: {
				ownerType: "USER",
				ownerId: reviewAttempt.job.ownerId,
				sourceUrl: `provider-output:${reviewAttempt.id}:0`,
				kind: "OUTPUT",
				status: "QUARANTINED",
				objectKey: `review/${crypto.randomUUID()}.png`,
				mimeType: "image/png",
				byteSize: 1n,
				checksum: reviewChecksum,
				verificationGeneration: 1,
				verificationAttemptCount: 1,
				verificationProvider: "test",
				verificationRuleVersion: "test-rule-v1",
				verificationPolicyVersion: "test-policy-v1",
			},
		});
		await client.assetModerationResult.create({
			data: {
				assetId: reviewAsset.id,
				assetChecksum: reviewChecksum,
				verificationGeneration: 1,
				attemptNumber: 1,
				evidenceKind: "OUTPUT",
				provider: "test",
				ruleVersion: "test-rule-v1",
				policyVersion: "test-policy-v1",
				status: "REVIEW",
				reasonCode: "MANUAL_REVIEW",
				categories: { reason: "manual" },
				rawEnvelope: { decision: "REVIEW" },
			},
		});
		const reviewOutcome = await finalizeMedia(
			{ jobId: reviewSeed.jobId, version: reviewSeed.version },
			{
				store: createDatabaseFinalizationStore(client),
				persistCandidate: async () => ({ assetId: reviewAsset.id, approved: false }),
			},
		);
		expect(reviewOutcome).toMatchObject({ outcome: "FINALIZED", readyOutputs: 0 });
		expect(
			await client.mediaAsset.findUniqueOrThrow({ where: { id: reviewAsset.id } }),
		).toMatchObject({ status: "QUARANTINED" });
		const reviewFinalizing = await client.generationJob.findUniqueOrThrow({
			where: { id: reviewSeed.jobId },
		});
		await settleGeneration(
			{ jobId: reviewSeed.jobId, version: reviewFinalizing.version },
			{ store: createDatabaseSettlementStore(client) },
		);
		const [reviewJob, reviewReservation, reviewLedger] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: reviewSeed.jobId } }),
			client.creditReservation.findUniqueOrThrow({ where: { id: reviewSeed.reservationId } }),
			client.creditLedgerEntry.findUniqueOrThrow({
				where: { referenceKey: `settle:${reviewSeed.jobId}` },
			}),
		]);
		expect(reviewJob).toMatchObject({ status: "FAILED", failureCode: "NO_USABLE_OUTPUT" });
		expect(reviewReservation).toMatchObject({
			status: "SETTLED",
			settledAmount: 0n,
			releasedAmount: reviewSeed.credits,
		});
		expect(reviewLedger).toMatchObject({ type: "SETTLE", amount: 0n });
	});

	it("preserves the provider candidate position when an earlier output is rejected", async () => {
		const seeded = await seedFinalizingJob();
		const job = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
			include: { attempts: { where: { status: "SUCCEEDED" }, take: 1 } },
		});
		const attempt = job.attempts[0]!;
		await client.$transaction([
			client.generationAttempt.update({
				where: { id: attempt.id },
				data: { responseSnapshot: { providerCharged: true, outputCount: 2 } },
			}),
			client.generationAttemptTransferEnvelope.upsert({
				where: { attemptId: attempt.id },
				create: {
					attemptId: attempt.id,
					payload: {
						version: 1,
						outputs: [
							{
								kind: "remote-url",
								url: "https://replicate.delivery/rejected.png",
							},
							{
								kind: "remote-url",
								url: "https://replicate.delivery/approved.png",
							},
						],
					},
				},
				update: {
					payload: {
						version: 1,
						outputs: [
							{ kind: "remote-url", url: "https://replicate.delivery/rejected.png" },
							{ kind: "remote-url", url: "https://replicate.delivery/approved.png" },
						],
					},
				},
			}),
		]);

		const checksum = "d".repeat(64);
		const verificationValidUntil = new Date(Date.now() + 60_000);
		const approvedAsset = await client.mediaAsset.create({
			data: {
				ownerType: job.ownerType,
				ownerId: job.ownerId,
				sourceUrl: `provider-output:${attempt.id}:1`,
				kind: "OUTPUT",
				status: "VERIFYING",
				objectKey: `users/${job.ownerId}/generated/${crypto.randomUUID()}.png`,
				mimeType: "image/png",
				byteSize: 16n,
				checksum,
				finalizedAt: new Date(),
				verificationGeneration: 1,
				verificationAttemptCount: 1,
				verificationProvider: "test",
				verificationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				verificationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				verificationValidUntil,
			},
		});
		await client.assetModerationResult.create({
			data: {
				assetId: approvedAsset.id,
				assetChecksum: checksum,
				verificationGeneration: 1,
				attemptNumber: 1,
				evidenceKind: "OUTPUT",
				provider: "test",
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				status: "APPROVED",
				reasonCode: "TEST_ALLOW_POSITION",
				categories: {},
				rawEnvelope: { decision: "ALLOW" },
				validUntil: verificationValidUntil,
			},
		});
		await client.mediaAsset.update({
			where: { id: approvedAsset.id },
			data: { status: "READY" },
		});

		await finalizeMedia(
			{ jobId: seeded.jobId, version: seeded.version },
			{
				store: createDatabaseFinalizationStore(client),
				persistCandidate: async (_claim, candidate) => {
					if (candidate.key.endsWith(":0")) {
						throw new MediaValidationError(
							"OUTPUT_MEDIA_TYPE_MISMATCH",
							"The first provider output is invalid",
						);
					}
					return { assetId: approvedAsset.id, approved: true };
				},
			},
		);

		await expect(
			client.generationJobAsset.findUniqueOrThrow({
				where: {
					jobId_assetId_role: {
						jobId: seeded.jobId,
						assetId: approvedAsset.id,
						role: "OUTPUT",
					},
				},
			}),
		).resolves.toMatchObject({ position: 1, assetChecksum: checksum });
	});

	it.each(["ALLOW", "REJECT"] as const)(
		"returns the one untouched settlement after %s and never creates a second delivery",
		async (decision) => {
			const seeded = await seedFinalizingJob();
			const output = await seedBoundOutputAsset(seeded.jobId, "VERIFYING");
			const event = await client.outboxEvent.create({
				data: {
					eventType: "GENERATION_SETTLE",
					aggregateType: "GENERATION_JOB",
					aggregateId: seeded.jobId,
					dedupeKey: `generation-settle:${seeded.jobId}`,
					payload: { jobId: seeded.jobId, version: seeded.version },
				},
			});
			const check = () =>
				verifyUpload({ assetId: output.assetId }, createOutputVerificationDependencies(decision));
			expect(await check()).toMatchObject({
				outboxCommitted: true,
				verificationCommit: {
					status: decision === "ALLOW" ? "READY" : "QUARANTINED",
					eventIds: [event.id],
				},
			});
			expect(await check()).toEqual({ outboxCommitted: false });
			expect(
				await client.outboxEvent.findMany({
					where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
				}),
			).toEqual([event]);
			expect(
				await client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			).toMatchObject({
				status: "ACTIVE",
				settledAmount: 0n,
				releasedAmount: 0n,
			});
			await settleGeneration(
				{ jobId: seeded.jobId, version: seeded.version },
				{ store: createDatabaseSettlementStore(client) },
			);
			expect(
				await client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			).toMatchObject({
				settledAmount: decision === "ALLOW" ? seeded.credits : 0n,
				releasedAmount: decision === "ALLOW" ? 0n : seeded.credits,
			});
		},
	);

	it("waits for a bound output verification and charges only after approval", async () => {
		const seeded = await seedFinalizingJob();
		const output = await seedBoundOutputAsset(seeded.jobId, "VERIFYING");

		const premature = await settleGeneration(
			{ jobId: seeded.jobId, version: seeded.version },
			{ store: createDatabaseSettlementStore(client) },
		);
		expect(premature.outcome).toBe("SKIPPED");
		await expect(
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).resolves.toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		await expect(
			client.creditLedgerEntry.count({ where: { referenceKey: `settle:${seeded.jobId}` } }),
		).resolves.toBe(0);

		await recordCompletedFinalizationScan(seeded.jobId);
		await verifyUpload({ assetId: output.assetId }, createOutputVerificationDependencies("ALLOW"));
		await expect(
			client.mediaAsset.findUniqueOrThrow({ where: { id: output.assetId } }),
		).resolves.toMatchObject({ status: "READY" });
		await expect(
			client.outboxEvent.count({
				where: {
					aggregateId: seeded.jobId,
					eventType: "GENERATION_SETTLE",
					dedupeKey: { startsWith: "generation-settle-after-output-verification:" },
				},
			}),
		).resolves.toBe(1);

		const finalizing = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
		});
		const settled = await settleGeneration(
			{ jobId: seeded.jobId, version: finalizing.version },
			{ store: createDatabaseSettlementStore(client) },
		);
		expect(settled.outcome).toBe("SETTLED");
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({ status: "SUCCEEDED", failureCode: null });
		await expect(
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).resolves.toMatchObject({
			status: "SETTLED",
			settledAmount: seeded.credits,
			releasedAmount: 0n,
		});
	});

	it.each(["ALLOW", "REJECT"] as const)(
		"wakes finalization after %s without settling an incomplete scan",
		async (decision) => {
			const seeded = await seedFinalizingJob();
			const output = await seedBoundOutputAsset(seeded.jobId, "VERIFYING");
			const sibling = await seedBoundOutputAsset(seeded.jobId, "VERIFYING");

			const changed = await verifyUpload(
				{ assetId: output.assetId },
				createOutputVerificationDependencies(decision),
			);
			const duplicate = await verifyUpload(
				{ assetId: output.assetId },
				createOutputVerificationDependencies(decision),
			);
			expect(duplicate).toEqual({ outboxCommitted: false });
			const wakes = await client.outboxEvent.findMany({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_FINALIZE_RETRY" },
			});
			expect(wakes).toHaveLength(1);
			const verifiedAsset = await client.mediaAsset.findUniqueOrThrow({
				where: { id: output.assetId },
			});
			expect(changed).toEqual({
				outboxCommitted: true,
				verificationCommit: {
					assetId: output.assetId,
					generation: verifiedAsset.verificationGeneration,
					status: decision === "ALLOW" ? "READY" : "QUARANTINED",
					eventIds: [wakes[0]!.id],
				},
			});
			expect(wakes[0]!.availableAt.getTime()).toBeLessThanOrEqual((await databaseNow()).getTime());
			await expect(
				client.mediaAsset.findUniqueOrThrow({ where: { id: sibling.assetId } }),
			).resolves.toMatchObject({ status: "VERIFYING" });
			await expect(
				client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			).resolves.toMatchObject({ status: "ACTIVE", settledAmount: 0n });

			await expect(
				client.outboxEvent.count({
					where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
				}),
			).resolves.toBe(0);
		},
	);

	it("charges only approved output units and releases the rejected-output remainder", async () => {
		const seeded = await seedReservedJob("image-fast", {
			credits: 8n,
			pricingSnapshot: {
				credits: "8",
				settlementPolicy: {
					unitCredits: "4",
					requestedOutputCount: 2,
					maxCharge: "8",
				},
			},
		});
		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: { status: "FINALIZING" },
		});
		await seedBoundOutputAsset(seeded.jobId, "READY");
		await seedRejectedOutputAsset(seeded.jobId);

		const first = await settleGeneration(
			{ jobId: seeded.jobId, version: 0 },
			{ store: createDatabaseSettlementStore(client) },
		);
		const replay = await settleGeneration(
			{ jobId: seeded.jobId, version: 0 },
			{ store: createDatabaseSettlementStore(client) },
		);

		expect(first.outcome).toBe("SETTLED");
		expect(replay.outcome).toBe("SKIPPED");
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({ status: "SUCCEEDED", failureCode: null });
		await expect(
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).resolves.toMatchObject({
			status: "SETTLED",
			settledAmount: 4n,
			releasedAmount: 4n,
		});
		await expect(
			client.creditLedgerEntry.count({ where: { referenceKey: `settle:${seeded.jobId}` } }),
		).resolves.toBe(1);
	});

	it("fails closed on a changed settlement policy inside the transaction", async () => {
		const seeded = await seedReservedJob("image-fast", {
			credits: 8n,
			pricingSnapshot: {
				credits: "8",
				settlementPolicy: {
					unitCredits: "4",
					requestedOutputCount: 2,
					maxCharge: "8",
				},
			},
		});
		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: { status: "FINALIZING" },
		});
		await seedBoundOutputAsset(seeded.jobId, "READY");
		const store = createDatabaseSettlementStore(client);

		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: {
				pricingSnapshot: {
					credits: "8",
					settlementPolicy: {
						unitCredits: "4",
						requestedOutputCount: 2,
						maxCharge: "7",
					},
				},
			},
		});

		await expect(store.settleForJob(seeded.jobId)).rejects.toThrow("INVALID_SETTLEMENT_POLICY");
		await expect(
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).resolves.toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		await expect(
			client.creditLedgerEntry.count({ where: { referenceKey: `settle:${seeded.jobId}` } }),
		).resolves.toBe(0);
	});

	it("does not release a canceled zero-output reservation with a malformed pricing snapshot", async () => {
		const seeded = await seedReservedJob("image-fast");
		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: { status: "CANCELED", pricingSnapshot: [] },
		});
		const store = createDatabaseSettlementStore(client);

		await expect(settleGeneration({ jobId: seeded.jobId, version: 0 }, { store })).rejects.toThrow(
			"INVALID_SETTLEMENT_POLICY",
		);
		await expect(
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).resolves.toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		await expect(
			client.creditLedgerEntry.count({ where: { referenceKey: `settle:${seeded.jobId}` } }),
		).resolves.toBe(0);
	});

	it("settles at zero only after a bound output verification rejects the asset", async () => {
		const seeded = await seedFinalizingJob();
		const output = await seedBoundOutputAsset(seeded.jobId, "VERIFYING");

		await recordCompletedFinalizationScan(seeded.jobId);
		await verifyUpload({ assetId: output.assetId }, createOutputVerificationDependencies("REJECT"));
		await expect(
			client.mediaAsset.findUniqueOrThrow({ where: { id: output.assetId } }),
		).resolves.toMatchObject({ status: "QUARANTINED" });
		await expect(
			client.outboxEvent.count({
				where: {
					aggregateId: seeded.jobId,
					eventType: "GENERATION_SETTLE",
					dedupeKey: { startsWith: "generation-settle-after-output-verification:" },
				},
			}),
		).resolves.toBe(1);

		const finalizing = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
		});
		await settleGeneration(
			{ jobId: seeded.jobId, version: finalizing.version },
			{ store: createDatabaseSettlementStore(client) },
		);
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).resolves.toMatchObject({ status: "FAILED", failureCode: "NO_USABLE_OUTPUT" });
		await expect(
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).resolves.toMatchObject({
			status: "SETTLED",
			settledAmount: 0n,
			releasedAmount: seeded.credits,
		});
	});

	it("does not charge a bound READY output after its moderation evidence expires", async () => {
		const seeded = await seedFinalizingJob();
		const output = await seedBoundOutputAsset(seeded.jobId, "READY", 1_000);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(output.verificationValidUntil.getTime() + 25));
		try {
			const outcome = await settleGeneration(
				{ jobId: seeded.jobId, version: seeded.version },
				{ store: createDatabaseSettlementStore(client) },
			);
			expect(outcome.outcome).toBe("SKIPPED");
			await expect(
				client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			).resolves.toMatchObject({ status: "FINALIZING" });
			await expect(
				client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			).resolves.toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		} finally {
			vi.useRealTimers();
		}
	});
	it("settles a completed historical Sightengine approval after retirement without rewriting evidence", async () => {
		const seeded = await seedFinalizingJob();
		const output = await seedBoundOutputAsset(seeded.jobId, "READY", 60_000, "sightengine");
		const before = await client.mediaAsset.findUniqueOrThrow({
			where: { id: output.assetId },
			include: { moderationResults: true },
		});
		vi.stubEnv("MEDIA_SAFETY_ADAPTER", "configured");
		vi.stubEnv("MODERATION_IMAGE_SEEAPI_ENABLED", "true");
		try {
			await settleGeneration(
				{ jobId: seeded.jobId, version: seeded.version },
				{ store: createDatabaseSettlementStore(client) },
			);
			expect(
				await client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			).toMatchObject({ status: "SETTLED", settledAmount: seeded.credits });
			expect(
				await client.mediaAsset.findUniqueOrThrow({
					where: { id: output.assetId },
					include: { moderationResults: true },
				}),
			).toEqual(before);
		} finally {
			vi.unstubAllEnvs();
		}
	});
	it.each(["sightengine", "seeapi+sightengine"])(
		"preserves first-block-free billing for historical %s rejections after retirement",
		async (provider) => {
			const ownerId = `retired-rejection-${crypto.randomUUID()}`;
			let graceJobId = "";
			for (const chargeCredits of [0n, 10n]) {
				const seeded = await seedFinalizingJob("image-quality", {
					ownerId,
					pricingSnapshot: {
						outputModerationBillingPolicy: LEGACY_OUTPUT_MODERATION_BILLING_POLICY,
						credits: "10",
						settlementPolicy: { unitCredits: "10", requestedOutputCount: 1, maxCharge: "10" },
					},
				});
				const output = await seedBoundOutputAsset(seeded.jobId, "QUARANTINED", 60_000, provider);
				const before = await client.mediaAsset.findUniqueOrThrow({
					where: { id: output.assetId },
					include: { moderationResults: true },
				});
				vi.stubEnv("MEDIA_SAFETY_ADAPTER", "configured");
				vi.stubEnv("MODERATION_IMAGE_SEEAPI_ENABLED", "true");
				try {
					await settleGeneration(
						{ jobId: seeded.jobId, version: seeded.version },
						{ store: createDatabaseSettlementStore(client) },
					);
					expect(
						await client.creditReservation.findUniqueOrThrow({
							where: { id: seeded.reservationId },
						}),
					).toMatchObject({ status: "SETTLED", settledAmount: chargeCredits });
					if (chargeCredits === 0n) graceJobId = seeded.jobId;
					expect(
						await client.creditAccount.findUniqueOrThrow({ where: { id: seeded.accountId } }),
					).toMatchObject({ outputModerationGraceJobId: graceJobId });
					expect(
						await client.mediaAsset.findUniqueOrThrow({
							where: { id: output.assetId },
							include: { moderationResults: true },
						}),
					).toEqual(before);
				} finally {
					vi.unstubAllEnvs();
				}
			}
		},
	);

	it("neither releases nor charges a held output when a verification task is replayed", async () => {
		const seeded = await seedFinalizingJob();
		const output = await seedBoundOutputAsset(seeded.jobId, "READY");
		await client.mediaAsset.update({
			where: { id: output.assetId },
			data: {
				status: "QUARANTINED",
				verificationLastErrorCode: "LEGACY_EVIDENCE_UNTRUSTED",
			},
		});

		const premature = await settleGeneration(
			{ jobId: seeded.jobId, version: seeded.version },
			{ store: createDatabaseSettlementStore(client) },
		);
		expect(premature.outcome).toBe("SKIPPED");
		await expect(
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).resolves.toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });

		await verifyUpload({ assetId: output.assetId }, createOutputVerificationDependencies("ALLOW"));
		await expect(
			client.mediaAsset.findUniqueOrThrow({ where: { id: output.assetId } }),
		).resolves.toMatchObject({
			status: "QUARANTINED",
			verificationLastErrorCode: "LEGACY_EVIDENCE_UNTRUSTED",
		});
		await expect(
			client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
		).resolves.toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
	});

	it("revalidates output authorization atomically when provider-change reverification wins the settle race", async () => {
		const seeded = await seedFinalizingJob();
		const output = await seedBoundOutputAsset(seeded.jobId, "READY", 1_000);
		const store = createDatabaseSettlementStore(client);

		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(output.verificationValidUntil.getTime() + 25));

		let moderationReached!: () => void;
		let releaseModeration!: () => void;
		const reached = new Promise<void>((resolve) => {
			moderationReached = resolve;
		});
		const released = new Promise<void>((resolve) => {
			releaseModeration = resolve;
		});
		class BlockingRejectSafetyAdapter extends TestMediaSafetyAdapter {
			override async moderateImage(input: { assetUrl: string; ruleVersion: string }) {
				moderationReached();
				await released;
				return super.moderateImage(input);
			}
		}
		try {
			const verifying = verifyUpload(
				{ assetId: output.assetId },
				createOutputVerificationDependencies(
					"REJECT",
					undefined,
					new BlockingRejectSafetyAdapter("REJECT"),
					"changed-test-provider",
				),
			);
			await reached;
			await store.settleForJob(seeded.jobId);
			await expect(
				client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			).resolves.toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
			await expect(
				client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			).resolves.toMatchObject({ status: "FINALIZING" });

			releaseModeration();
			await verifying;
			const finalizing = await client.generationJob.findUniqueOrThrow({
				where: { id: seeded.jobId },
			});
			await settleGeneration({ jobId: seeded.jobId, version: finalizing.version }, { store });
			await expect(
				client.creditReservation.findUniqueOrThrow({ where: { id: seeded.reservationId } }),
			).resolves.toMatchObject({
				status: "SETTLED",
				settledAmount: 0n,
				releasedAmount: seeded.credits,
			});
			await expect(
				client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			).resolves.toMatchObject({ status: "FAILED", failureCode: "NO_USABLE_OUTPUT" });
		} finally {
			releaseModeration();
			vi.useRealTimers();
		}
	});

	it("claims one webhook worker and keeps the first terminal response canonical", async () => {
		const seeded = await seedPendingProviderJob();
		const store = createDatabaseProviderEventStore(client);
		const occurredAt = new Date("2026-08-13T12:00:00.000Z");
		const success = await createProviderEvent(
			seeded.provider,
			seeded.providerTaskId,
			"succeeded",
			occurredAt,
			20n,
		);
		const results = await Promise.allSettled([
			store.claimProviderEvent(success.id),
			store.claimProviderEvent(success.id),
		]);
		const winners = results.filter((result) => result.status === "fulfilled");
		const held = results.filter((result) => result.status === "rejected");
		expect(winners).toHaveLength(1);
		expect(held).toHaveLength(1);
		expect(held[0]!.reason).toBeInstanceOf(ProviderEventPhaseHeldError);
		expect(held[0]!.reason.code).toBe("PROVIDER_EVENT_PHASE_HELD");
		expect(held[0]!.reason.retryAfterMs).toBeGreaterThan(0);
		const claimed = winners[0]!.value;
		if (!claimed) throw new Error("EXPECTED_PROVIDER_EVENT_CLAIM");
		expect(
			await client.providerWebhookEvent.findUniqueOrThrow({ where: { id: success.id } }),
		).toMatchObject({
			status: "PROCESSING",
			processingToken: claimed.processingToken,
		});
		await store.recordProviderProgress(claimed, normalizedResult("canonical-output"));

		const laterFailure = await createProviderEvent(
			seeded.provider,
			seeded.providerTaskId,
			"failed",
			new Date("2026-08-13T12:05:00.000Z"),
			21n,
		);
		expect(await store.claimProviderEvent(laterFailure.id)).toBeNull();
		const staleSuccess = await createProviderEvent(
			seeded.provider,
			seeded.providerTaskId,
			"succeeded",
			new Date("2026-08-13T11:00:00.000Z"),
			19n,
		);
		expect(await store.claimProviderEvent(staleSuccess.id)).toBeNull();

		const [attempt, transferEnvelope] = await Promise.all([
			client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
			client.generationAttemptTransferEnvelope.findUniqueOrThrow({
				where: { attemptId: seeded.attemptId },
			}),
		]);
		expect(attempt.status).toBe("SUCCEEDED");
		expect(attempt.responseSnapshot).toEqual({ providerCharged: true, outputCount: 1 });
		expect(transferEnvelope.payload).toMatchObject({
			outputs: [
				expect.objectContaining({ url: "https://replicate.delivery/canonical-output.png" }),
			],
		});
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_FINALIZE" },
			}),
		).toBe(1);
	});

	it("recovers a late verified success from manual reconciliation without a second submission", async () => {
		const seeded = await seedPendingProviderJob();
		await client.$transaction([
			client.generationAttempt.update({
				where: { id: seeded.attemptId },
				data: {
					status: "NEEDS_RECONCILIATION",
					uncertainSubmission: true,
					nextReconcileAt: null,
				},
			}),
			client.generationJob.update({
				where: { id: seeded.jobId },
				data: {
					status: "NEEDS_RECONCILIATION",
					failureCode: "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
				},
			}),
		]);
		const event = await createProviderEvent(
			seeded.provider,
			seeded.providerTaskId,
			"succeeded",
			new Date("2026-08-13T13:00:00.000Z"),
			40n,
		);
		const store = createDatabaseProviderEventStore(client);
		const claim = await store.claimProviderEvent(event.id);
		expect(claim).not.toBeNull();
		await store.recordProviderProgress(claim!, normalizedResult("late-recovered-success"));

		const [job, attempt, transferEnvelope, reservation, auditCount] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
			client.generationAttemptTransferEnvelope.findUniqueOrThrow({
				where: { attemptId: seeded.attemptId },
			}),
			client.creditReservation.findUniqueOrThrow({ where: { jobId: seeded.jobId } }),
			client.auditLog.count({
				where: { action: "MEDIA_PROVIDER_SUCCESS_RECOVERED", targetId: seeded.attemptId },
			}),
		]);
		expect(job).toMatchObject({ status: "FINALIZING", failureCode: null });
		expect(attempt).toMatchObject({
			status: "SUCCEEDED",
			uncertainSubmission: false,
			responseSnapshot: { providerCharged: true, outputCount: 1 },
		});
		expect(transferEnvelope.payload).toMatchObject({
			outputs: [
				expect.objectContaining({ url: expect.stringContaining("late-recovered-success") }),
			],
		});
		expect(reservation.status).toBe("ACTIVE");
		expect(auditCount).toBe(1);
	});

	it("persists provider cancellation as terminal and prevents later progress from reviving it", async () => {
		const seeded = await seedPendingProviderJob();
		const store = createDatabaseProviderEventStore(client);
		const canceled = await createProviderEvent(
			seeded.provider,
			seeded.providerTaskId,
			"cancelled",
			new Date("2026-08-13T12:00:00.000Z"),
			20n,
		);
		const canceledClaim = await store.claimProviderEvent(canceled.id);
		expect(canceledClaim).not.toBeNull();
		await store.recordProviderProgress(canceledClaim!, {
			outputs: [],
			progress: null,
			providerCostMicros: null,
			failure: null,
			retryable: false,
			providerCharged: false,
		});

		const laterRunning = await createProviderEvent(
			seeded.provider,
			seeded.providerTaskId,
			"processing",
			new Date("2026-08-13T12:05:00.000Z"),
			21n,
		);
		expect(await store.claimProviderEvent(laterRunning.id)).toBeNull();

		expect(
			await client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
		).toMatchObject({ status: "CANCELED" });
		expect(
			await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).toMatchObject({ status: "FINALIZING" });
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(1);
	});

	it("serializes different provider events and ignores an older event after newer success", async () => {
		const seeded = await seedPendingProviderJob();
		let releaseNewer!: () => void;
		let newerLocked!: () => void;
		const newerHasLock = new Promise<void>((resolve) => {
			newerLocked = resolve;
		});
		const allowNewerCommit = new Promise<void>((resolve) => {
			releaseNewer = resolve;
		});
		const newer = await createProviderEvent(
			seeded.provider,
			seeded.providerTaskId,
			"succeeded",
			new Date("2026-08-13T13:00:00.000Z"),
			30n,
		);
		const older = await createProviderEvent(
			seeded.provider,
			seeded.providerTaskId,
			"failed",
			new Date("2026-08-13T12:00:00.000Z"),
			29n,
		);
		const store = createDatabaseProviderEventStore(client, {
			afterAttemptLock: async (claim) => {
				if (claim.eventId === newer.id) {
					newerLocked();
					await allowNewerCommit;
				}
			},
		});
		const [newerClaim, olderClaim] = await Promise.all([
			store.claimProviderEvent(newer.id),
			store.claimProviderEvent(older.id),
		]);
		expect(newerClaim).not.toBeNull();
		expect(olderClaim).not.toBeNull();

		const newerWrite = store.recordProviderProgress(newerClaim!, normalizedResult("newer-success"));
		await newerHasLock;
		const olderWrite = store.recordProviderProgress(olderClaim!, {
			outputs: [],
			progress: 100,
			providerCostMicros: null,
			failure: { code: "OLDER_FAILURE", message: "older", retryable: false },
			retryable: false,
			providerCharged: false,
		});
		releaseNewer();
		await Promise.all([newerWrite, olderWrite]);

		const [attempt, transferEnvelope, olderEvent, finalizeCount, settleCount] = await Promise.all([
			client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
			client.generationAttemptTransferEnvelope.findUniqueOrThrow({
				where: { attemptId: seeded.attemptId },
			}),
			client.providerWebhookEvent.findUniqueOrThrow({ where: { id: older.id } }),
			client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_FINALIZE" },
			}),
			client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		]);
		expect(attempt).toMatchObject({
			status: "SUCCEEDED",
			lastProviderSequence: 30n,
			responseSnapshot: { providerCharged: true, outputCount: 1 },
		});
		expect(transferEnvelope.payload).toMatchObject({
			outputs: [expect.objectContaining({ url: "https://replicate.delivery/newer-success.png" })],
		});
		expect(olderEvent).toMatchObject({
			status: "PROCESSED",
			failureReason: "STALE_EVENT_IGNORED",
		});
		expect(finalizeCount).toBe(1);
		expect(settleCount).toBe(0);
	});

	it("applies a terminal event when local arrival order is inverted and provider ordering is absent", async () => {
		const seeded = await seedPendingProviderJob();
		const completion = await client.providerWebhookEvent.create({
			data: {
				provider: seeded.provider,
				providerEventId: `completion-${crypto.randomUUID()}`,
				providerTaskId: seeded.providerTaskId,
				verifiedAt: new Date("2026-08-14T10:00:00.000Z"),
				receivedAt: new Date("2026-08-14T10:00:00.000Z"),
				envelope: { id: seeded.providerTaskId, status: "succeeded" },
			},
		});
		const running = await client.providerWebhookEvent.create({
			data: {
				provider: seeded.provider,
				providerEventId: `running-${crypto.randomUUID()}`,
				providerTaskId: seeded.providerTaskId,
				verifiedAt: new Date("2026-08-14T10:00:05.000Z"),
				receivedAt: new Date("2026-08-14T10:00:05.000Z"),
				envelope: { id: seeded.providerTaskId, status: "processing" },
			},
		});
		const store = createDatabaseProviderEventStore(client);
		const completionClaim = await store.claimProviderEvent(completion.id);
		const runningClaim = await store.claimProviderEvent(running.id);
		expect(completionClaim).not.toBeNull();
		expect(runningClaim).not.toBeNull();

		await store.recordProviderProgress(runningClaim!, {
			...normalizedResult("running"),
			outputs: [],
			progress: 40,
		});
		await store.recordProviderProgress(completionClaim!, normalizedResult("terminal-wins"));

		const [attempt, transferEnvelope] = await Promise.all([
			client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
			client.generationAttemptTransferEnvelope.findUniqueOrThrow({
				where: { attemptId: seeded.attemptId },
			}),
		]);
		expect(attempt).toMatchObject({
			status: "SUCCEEDED",
			responseSnapshot: { providerCharged: true, outputCount: 1 },
		});
		expect(transferEnvelope.payload).toMatchObject({
			outputs: [expect.objectContaining({ url: expect.stringContaining("terminal-wins") })],
		});
		expect(
			await client.providerWebhookEvent.findUniqueOrThrow({ where: { id: completion.id } }),
		).toMatchObject({ status: "PROCESSED", failureReason: null });
	});

	it.each([0, 5, undefined])(
		"settles a confirmed Kie timeout once with consumption %s and ignores late success",
		async (creditsConsumed) => {
			const seeded = await seedPendingProviderJob();
			await client.generationAttempt.update({
				where: { id: seeded.attemptId },
				data: { provider: "kie", nextReconcileAt: new Date(0) },
			});
			const adapter = new KieProviderAdapter({
				apiKey: "test",
				fetch: responseFetch(200, {
					code: 200,
					data: {
						taskId: seeded.providerTaskId,
						state: "fail",
						failCode: "524",
						failMsg: "generate task timeout.",
						creditsConsumed,
					},
				}),
			});
			const snapshot = await adapter.retrieve({
				providerTaskId: seeded.providerTaskId,
				statusUrl: `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${seeded.providerTaskId}`,
			});
			const result = await adapter.normalizeResult(snapshot);
			const store = createDatabaseReconciliationStore(client);
			const [lease] = await store.claimStale({
				attemptId: seeded.attemptId,
				limit: 1,
				leaseSeconds: 60,
				now: new Date(),
			});
			expect(lease).toBeDefined();
			await store.recordReconciled(lease!, snapshot, result);
			await store.recordReconciled(lease!, snapshot, result);
			expect(
				await client.outboxEvent.count({
					where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
				}),
			).toBe(1);
			const settlement = { store: createDatabaseSettlementStore(client) };
			await Promise.all([
				settleGeneration({ ...seeded, version: 0 }, settlement),
				settleGeneration({ ...seeded, version: 0 }, settlement),
			]);
			const job = await client.generationJob.findUniqueOrThrow({
				where: { id: seeded.jobId },
				include: { reservation: true, attempts: true },
			});
			expect(job).toMatchObject({ status: "FAILED", failureCode: "GENERATION_TIMEOUT" });
			expect(job.reservation).toMatchObject({
				status: "SETTLED",
				settledAmount: 0n,
				releasedAmount: job.creditsReserved,
			});
			expect(job.attempts[0]).toMatchObject({
				status: "FAILED",
				uncertainSubmission: false,
				completedAt: expect.any(Date),
				errorSnapshot: { code: "GENERATION_TIMEOUT" },
				responseSnapshot: { failureCode: "GENERATION_TIMEOUT" },
			});
			expect(
				await client.creditLedgerEntry.count({ where: { referenceKey: `settle:${seeded.jobId}` } }),
			).toBe(1);
			expect(
				await client.creditAccount.findUniqueOrThrow({ where: { id: job.reservation!.accountId } }),
			).toMatchObject({ outputModerationGraceJobId: null });
			const late = await createProviderEvent(
				"kie",
				seeded.providerTaskId,
				"succeeded",
				new Date(),
				1n,
			);
			expect(await createDatabaseProviderEventStore(client).claimProviderEvent(late.id)).toBeNull();
			expect(
				await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			).toMatchObject({ status: "FAILED" });
			expect(
				await client.creditLedgerEntry.count({ where: { referenceKey: `settle:${seeded.jobId}` } }),
			).toBe(1);
		},
	);

	it("preserves a confirmed timeout reason through provider-event settlement", async () => {
		const seeded = await seedPendingProviderJob();
		const event = await createProviderEvent(
			seeded.provider,
			seeded.providerTaskId,
			"failed",
			new Date(),
			1n,
		);
		const store = createDatabaseProviderEventStore(client);
		const claim = await store.claimProviderEvent(event.id);
		expect(claim).not.toBeNull();
		await store.recordProviderProgress(claim!, {
			outputs: [],
			progress: null,
			providerCostMicros: null,
			providerCharged: false,
			retryable: true,
			failure: { code: "PROVIDER_TEMPORARY", message: "timeout", retryable: true },
			confirmedTechnicalFailure: "GENERATION_TIMEOUT",
		});
		await settleGeneration(
			{ ...seeded, version: 0 },
			{ store: createDatabaseSettlementStore(client) },
		);
		expect(
			await client.generationJob.findUniqueOrThrow({
				where: { id: seeded.jobId },
				include: { reservation: true },
			}),
		).toMatchObject({
			status: "FAILED",
			failureCode: "GENERATION_TIMEOUT",
			reservation: { status: "SETTLED", settledAmount: 0n },
		});
	});

	it.each(["false", "true"])(
		"charges a new quoted Kie sensitive rejection once with fresh reads %s while provider consumption stays zero",
		async (freshReads) => {
			const previous = process.env.MEDIA_SETTLEMENT_FRESH_READ_ENABLED;
			process.env.MEDIA_SETTLEMENT_FRESH_READ_ENABLED = freshReads;
			try {
				const seeded = await seedPendingProviderJob("image-nano-banana-2-lite", {
					pricingSnapshot: {
						credits: "5",
						kiePolicyRejectionBillingPolicy: "charge-quoted-credits-v1",
						settlementPolicy: { unitCredits: "5", requestedOutputCount: 1, maxCharge: "5" },
					},
				});
				await client.generationAttempt.update({
					where: { id: seeded.attemptId },
					data: { nextReconcileAt: new Date(0) },
				});
				const { snapshot, result } = await zeroCostRejectionResult(seeded.providerTaskId);
				const store = createDatabaseReconciliationStore(client);
				const [lease] = await store.claimStale({
					attemptId: seeded.attemptId,
					limit: 1,
					leaseSeconds: 60,
					now: new Date(),
				});
				expect(lease).toBeDefined();
				await store.recordReconciled(lease!, snapshot, result);
				await store.recordReconciled(lease!, snapshot, result);
				const settlement = { store: createDatabaseSettlementStore(client) };
				await Promise.all([
					settleGeneration({ ...seeded, version: 0 }, settlement),
					settleGeneration({ ...seeded, version: 0 }, settlement),
				]);
				const job = await client.generationJob.findUniqueOrThrow({
					where: { id: seeded.jobId },
					include: { reservation: { include: { account: true } }, attempts: true },
				});
				expect(job).toMatchObject({
					status: "FAILED",
					failureCode: "PROVIDER_POLICY_REJECTED_CHARGED",
					reservation: {
						status: "SETTLED",
						settledAmount: 5n,
						releasedAmount: 0n,
						account: {
							spendableCredits: 95n,
							reservedCredits: 0n,
							creditDebt: 0n,
							outputModerationGraceJobId: null,
						},
					},
				});
				expect(job.attempts[0]).toMatchObject({
					providerCostMicros: 0n,
					responseSnapshot: {
						providerCharged: false,
						confirmedZeroCostRejection: result.confirmedZeroCostRejection,
					},
				});
				expect(
					await client.creditLedgerEntry.count({
						where: { referenceKey: `settle:${seeded.jobId}`, amount: 5n },
					}),
				).toBe(1);
				expect(
					await client.creditLedgerEntry.count({
						where: { referenceKey: `settle:${seeded.jobId}:release` },
					}),
				).toBe(0);
			} finally {
				if (previous === undefined) delete process.env.MEDIA_SETTLEMENT_FRESH_READ_ENABLED;
				else process.env.MEDIA_SETTLEMENT_FRESH_READ_ENABLED = previous;
			}
		},
	);
	it("uses the frozen charge policy for an audited Kie rejection recovery", async () => {
		const fixture = await seedHeldKieRejection(false, {
			pricingSnapshot: {
				credits: "5",
				kiePolicyRejectionBillingPolicy: "charge-quoted-credits-v1",
				settlementPolicy: { unitCredits: "5", requestedOutputCount: 1, maxCharge: "5" },
			},
		});
		const providerDiagnostic = {
			version: 1,
			attemptId: fixture.attemptId,
			provider: "kie",
			providerTaskId: fixture.providerTaskId,
			message: "The input or output was flagged as sensitive.",
			source: "AUTHENTICATED_RETRIEVAL",
			observedAt: new Date().toISOString(),
		};
		await client.generationAttempt.update({
			where: { id: fixture.attemptId },
			data: { errorSnapshot: { providerDiagnostic } },
		});
		await resolveAdminKieZeroCostRejection(fixture.repair, client);
		await settleGeneration(
			{ ...fixture, version: 0 },
			{ store: createDatabaseSettlementStore(client) },
		);
		expect(
			await client.generationJob.findUniqueOrThrow({
				where: { id: fixture.jobId },
				include: { reservation: true },
			}),
		).toMatchObject({
			status: "FAILED",
			failureCode: "PROVIDER_POLICY_REJECTED_CHARGED",
			reservation: { settledAmount: 5n, releasedAmount: 0n },
		});
		expect(
			await client.generationAttempt.findUniqueOrThrow({ where: { id: fixture.attemptId } }),
		).toMatchObject({ errorSnapshot: { providerDiagnostic } });
	});
	it("settles only a proven zero-cost Kie rejection once and preserves its evidence", async () => {
		const seeded = await seedPendingProviderJob();
		await client.generationAttempt.update({
			where: { id: seeded.attemptId },
			data: { provider: "kie", nextReconcileAt: new Date(0) },
		});
		const adapter = new KieProviderAdapter({
			apiKey: "test",
			fetch: responseFetch(200, {
				code: 200,
				data: {
					taskId: seeded.providerTaskId,
					state: "fail",
					failCode: "400",
					creditsConsumed: 0,
					failMsg:
						"The input or output was flagged as sensitive. Please try again with different inputs.",
				},
			}),
		});
		const snapshot = await adapter.retrieve({
			providerTaskId: seeded.providerTaskId,
			statusUrl: `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${seeded.providerTaskId}`,
		});
		const result = await adapter.normalizeResult(snapshot);
		const store = createDatabaseReconciliationStore(client);
		const [lease] = await store.claimStale({
			attemptId: seeded.attemptId,
			limit: 1,
			leaseSeconds: 60,
			now: new Date(),
		});
		expect(lease).toBeDefined();
		await store.recordReconciled(lease!, snapshot, result);
		await store.recordReconciled(lease!, snapshot, result);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(1);
		const settlement = { store: createDatabaseSettlementStore(client) };
		await Promise.all([
			settleGeneration({ ...seeded, version: 0 }, settlement),
			settleGeneration({ ...seeded, version: 0 }, settlement),
		]);
		expect(
			await client.generationJob.findUniqueOrThrow({
				where: { id: seeded.jobId },
				include: { reservation: true },
			}),
		).toMatchObject({
			status: "FAILED",
			failureCode: "PROVIDER_POLICY_REJECTED_NO_CHARGE",
			terminalAt: expect.any(Date),
			reservation: { status: "SETTLED", settledAmount: 0n, releasedAmount: 4n },
		});
		expect(
			await client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
		).toMatchObject({
			status: "FAILED",
			uncertainSubmission: false,
			responseSnapshot: { confirmedZeroCostRejection: result.confirmedZeroCostRejection },
			errorSnapshot: {
				providerDiagnostic: {
					source: "AUTHENTICATED_RETRIEVAL",
					message: result.failure!.message,
					providerTaskId: seeded.providerTaskId,
				},
			},
		});
		expect(
			await client.creditLedgerEntry.count({
				where: { referenceKey: `settle:${seeded.jobId}:release` },
			}),
		).toBe(1);
	});

	it("audits duplicate zero-cost repairs once, settles each owner's five credits once, and clears capacity", async () => {
		// Admission is fixture setup here. Keep its serializable reservations apart;
		// the duplicate repair and settlement operations below remain concurrent.
		const fixtures = [await seedHeldKieRejection(), await seedHeldKieRejection()];
		for (const fixture of fixtures) {
			const [first, second] = await Promise.all([
				resolveAdminKieZeroCostRejection(fixture.repair, client),
				resolveAdminKieZeroCostRejection(fixture.repair, client),
			]);
			expect([first.replayed, second.replayed].sort((a, b) => Number(a) - Number(b))).toEqual([
				false,
				true,
			]);
			expect(first.reservedCredits).toBe("5");
			const settlement = { store: createDatabaseSettlementStore(client) };
			await Promise.all([
				settleGeneration({ ...fixture, version: 0 }, settlement),
				settleGeneration({ ...fixture, version: 0 }, settlement),
			]);
			const job = await client.generationJob.findUniqueOrThrow({
				where: { id: fixture.jobId },
				include: { reservation: { include: { account: true } } },
			});
			expect(job).toMatchObject({
				status: "FAILED",
				failureCode: "PROVIDER_POLICY_REJECTED_NO_CHARGE",
				reservation: {
					status: "SETTLED",
					settledAmount: 0n,
					releasedAmount: 5n,
					account: {
						spendableCredits: 100n,
						reservedCredits: 0n,
						creditDebt: 0n,
						outputModerationGraceJobId: null,
					},
				},
			});
			expect(
				await client.creditLedgerEntry.findMany({
					where: { reservationId: job.reservation!.id, type: "RELEASE" },
				}),
			).toMatchObject([{ amount: 5n, referenceKey: `settle:${job.id}:release` }]);
			const audits = await client.auditLog.findMany({
				where: {
					targetType: "ADMIN_MEDIA_OPERATION",
					targetId: `operation:${fixture.repair.idempotencyKey}`,
				},
			});
			expect(audits).toHaveLength(1);
			expect(audits[0]).toMatchObject({
				actorUserId: fixture.repair.actorUserId,
				before: { responseSnapshot: { providerCharged: false, outputCount: 0 } },
				metadata: {
					evidence: fixture.repair.evidence,
					providerEvidenceReference: fixture.repair.providerEvidenceReference,
				},
			});
			await expect(
				resolveAdminKieZeroCostRejection(
					{ ...fixture.repair, reason: "A different command under the same key" },
					client,
				),
			).rejects.toThrow("IDEMPOTENCY_CONFLICT");
			await expect(
				resolveAdminKieZeroCostRejection(
					{ ...fixture.repair, idempotencyKey: crypto.randomUUID() },
					client,
				),
			).rejects.toThrow("ATTEMPT_NOT_AWAITING_TERMINAL_RECONCILIATION");
		}
		expect(
			await client.generationJob.count({
				where: {
					id: { in: fixtures.map((item) => item.jobId) },
					status: { notIn: ["SUCCEEDED", "FAILED", "CANCELED"] },
				},
			}),
		).toBe(0);
	});

	it.each([
		"task",
		"model",
		"provider",
		"cost",
		"charged",
		"output-count",
		"legacy-output",
		"malformed-output",
		"transfer",
		"output-asset",
		"second-attempt",
		"stale",
	])("blocks zero-cost administrator recovery with conflicting %s evidence", async (conflict) => {
		const fixture = await seedHeldKieRejection();
		if (conflict === "task") fixture.repair.evidence.taskId = "different-task";
		if (conflict === "model") fixture.repair.evidence.model = "different-model";
		if (conflict === "provider")
			await client.generationAttempt.update({
				where: { id: fixture.attemptId },
				data: { provider: "fal" },
			});
		if (conflict === "cost")
			await client.generationAttempt.update({
				where: { id: fixture.attemptId },
				data: { providerCostMicros: 5_000n },
			});
		if (conflict === "charged")
			await client.generationAttempt.update({
				where: { id: fixture.attemptId },
				data: { responseSnapshot: { providerCharged: true, outputCount: 0 } },
			});
		if (conflict === "output-count")
			await client.generationAttempt.update({
				where: { id: fixture.attemptId },
				data: { responseSnapshot: { providerCharged: false, outputCount: 1 } },
			});
		if (conflict === "legacy-output" || conflict === "malformed-output")
			await client.generationAttempt.update({
				where: { id: fixture.attemptId },
				data: {
					responseSnapshot: {
						outputs:
							conflict === "legacy-output" ? [{ url: "https://cdn.test/old.png" }] : "unrecognized",
					},
				},
			});
		if (conflict === "transfer")
			await client.generationAttemptTransferEnvelope.create({
				data: {
					attemptId: fixture.attemptId,
					payload: {
						version: 1,
						outputs: [{ kind: "remote-url", url: "https://cdn.test/output.png" }],
					},
				},
			});
		if (conflict === "output-asset") await seedBoundOutputAsset(fixture.jobId, "VERIFYING");
		if (conflict === "second-attempt")
			await client.generationAttempt.create({
				data: {
					jobId: fixture.jobId,
					attemptNumber: 2,
					provider: "kie",
					providerModelId: "nano-banana-2-lite",
					requestSnapshot: {},
					status: "FAILED",
					providerCostMicros: 0n,
				},
			});
		if (conflict === "stale")
			fixture.repair.evidence.observedAt = new Date(Date.now() - 16 * 60_000).toISOString();
		await expect(resolveAdminKieZeroCostRejection(fixture.repair, client)).rejects.toThrow();
		expect(
			await client.creditReservation.findUniqueOrThrow({ where: { jobId: fixture.jobId } }),
		).toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: fixture.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(0);
	});

	it("zero-cost repair does not restore expired lots to spendable credits", async () => {
		const fixture = await seedHeldKieRejection();
		const reservation = await client.creditReservation.findUniqueOrThrow({
			where: { jobId: fixture.jobId },
		});
		await client.creditLot.updateMany({
			where: { accountId: reservation.accountId },
			data: { expiresAt: new Date(Date.now() - 60_000) },
		});
		await resolveAdminKieZeroCostRejection(fixture.repair, client);
		await settleGeneration(
			{ ...fixture, version: 0 },
			{ store: createDatabaseSettlementStore(client) },
		);
		expect(
			await client.creditAccount.findUniqueOrThrow({ where: { id: reservation.accountId } }),
		).toMatchObject({ spendableCredits: 0n, reservedCredits: 0n, creditDebt: 0n });
		expect(
			await client.creditReservation.findUniqueOrThrow({ where: { id: reservation.id } }),
		).toMatchObject({ releasedAmount: 5n, settledAmount: 0n });
	});

	it("zero-cost repair fences a previously claimed poll and callback", async () => {
		const fixture = await seedHeldKieRejection();
		const leaseToken = crypto.randomUUID();
		await client.generationAttempt.update({
			where: { id: fixture.attemptId },
			data: {
				reconcileLeaseToken: leaseToken,
				reconcileLeasedUntil: new Date(Date.now() + 60_000),
			},
		});
		const event = await createProviderEvent(
			"kie",
			fixture.providerTaskId,
			"succeeded",
			new Date(),
			1n,
		);
		const eventStore = createDatabaseProviderEventStore(client);
		const claim = await eventStore.claimProviderEvent(event.id);
		expect(claim).not.toBeNull();
		let unblock!: () => void;
		let read!: () => void;
		const readBarrier = new Promise<void>((resolve) => {
			read = resolve;
		});
		const resume = new Promise<void>((resolve) => {
			unblock = resolve;
		});
		const store = createDatabaseReconciliationStore(client, {
			afterAttemptRead: async () => {
				read();
				await resume;
			},
		});
		const poll = store.recordReconciled(
			{ ...fixture, provider: "kie", leaseToken, repairCount: 1, staleAgeMinutes: 1, version: 0 },
			{ providerTaskId: fixture.providerTaskId, status: "SUCCEEDED", raw: {} },
			normalizedResult("late-poll"),
		);
		await readBarrier;
		await resolveAdminKieZeroCostRejection(fixture.repair, client);
		unblock();
		await poll;
		await eventStore.recordProviderProgress(claim!, normalizedResult("late-callback"));
		await settleGeneration(
			{ ...fixture, version: 0 },
			{ store: createDatabaseSettlementStore(client) },
		);
		expect(
			await client.generationJob.findUniqueOrThrow({ where: { id: fixture.jobId } }),
		).toMatchObject({ status: "FAILED" });
		expect(
			await client.generationAttemptTransferEnvelope.count({
				where: { attemptId: fixture.attemptId },
			}),
		).toBe(0);
		expect(
			await client.creditLedgerEntry.count({
				where: { referenceKey: `settle:${fixture.jobId}:release` },
			}),
		).toBe(1);
	});

	it("retains a success that reaches the held task before zero-cost repair", async () => {
		const fixture = await seedHeldKieRejection();
		const event = await createProviderEvent(
			"kie",
			fixture.providerTaskId,
			"succeeded",
			new Date(),
			1n,
		);
		const store = createDatabaseProviderEventStore(client);
		const claim = await store.claimProviderEvent(event.id);
		expect(claim).not.toBeNull();
		await store.recordProviderProgress(claim!, normalizedResult("success-before-repair"));
		await expect(resolveAdminKieZeroCostRejection(fixture.repair, client)).rejects.toThrow(
			"ATTEMPT_NOT_AWAITING_TERMINAL_RECONCILIATION",
		);
		expect(
			await client.creditReservation.findUniqueOrThrow({ where: { jobId: fixture.jobId } }),
		).toMatchObject({ status: "ACTIVE", releasedAmount: 0n });
		expect(
			await client.generationAttemptTransferEnvelope.count({
				where: { attemptId: fixture.attemptId },
			}),
		).toBe(1);
	});

	it.each([
		["poll", KIE_GOOGLE_REJECTION_MESSAGE, 0, 5n],
		["held-recheck", KIE_GOOGLE_REJECTION_MESSAGE, 0, 5n],
		[
			"poll",
			"Google declined to generate an image for this request. Please adjust the prompt and try again.",
			0,
			0n,
		],
		[
			"held-recheck",
			"Google declined to generate an image for this request. Please adjust the prompt and try again.",
			0,
			0n,
		],
		["poll", "Unknown server failure", 3, 0n],
		["poll", "Unknown server failure", undefined, 0n],
	] as const)(
		"settles %s failure with historical supplier charge once: %s (%s)",
		async (mode, failMsg, consumed, charged) => {
			const pending = mode === "poll";
			const seeded = await seedHeldKieRejection(pending, {
				pricingSnapshot: {
					credits: "5",
					kiePolicyRejectionBillingPolicy: "charge-quoted-credits-v1",
					settlementPolicy: { unitCredits: "5", requestedOutputCount: 1, maxCharge: "5" },
				},
			});
			const terminal = {
				version: 1,
				provider: "kie",
				source: "kie-record-info",
				attemptId: seeded.attemptId,
				providerTaskId: seeded.providerTaskId,
				status: "FAILED",
				verifiedAt: new Date().toISOString(),
			};
			await client.generationAttempt.update({
				where: { id: seeded.attemptId },
				data: {
					providerCostMicros: 15_000n,
					nextReconcileAt: pending ? new Date(0) : null,
					responseSnapshot: {
						providerCharged: true,
						outputCount: 0,
						zeroCostRejectionConflict: true,
						...(!pending ? { providerTerminalEvidence: terminal } : {}),
					},
				},
			});
			const { snapshot, result } = await zeroCostRejectionResult(seeded.providerTaskId, {
				model: "nano-banana-2-lite",
				failMsg,
				creditsConsumed: consumed,
			});
			if (pending) {
				const store = createDatabaseReconciliationStore(client);
				const [lease] = await store.claimStale({
					attemptId: seeded.attemptId,
					limit: 1,
					leaseSeconds: 60,
					now: new Date(),
				});
				await store.recordReconciled(lease!, snapshot, result);
				expect(await store.recordReconciled(lease!, snapshot, result)).toMatchObject({
					outboxCommitted: false,
				});
			} else {
				const recheck = () =>
					client.$transaction(async (tx) => {
						await tx.$queryRaw`SELECT id FROM generation_attempt WHERE id=${seeded.attemptId} FOR UPDATE`;
						const attempt = await tx.generationAttempt.findUniqueOrThrow({
							where: { id: seeded.attemptId },
						});
						return stageRetrievedKieFailure(tx, attempt, snapshot, result, "held-recheck");
					});
				expect(await recheck()).toEqual({ outboxCommitted: true });
				expect(await recheck()).toBeNull();
			}
			const settlement = { store: createDatabaseSettlementStore(client) };
			await Promise.all([
				settleGeneration({ ...seeded, version: 0 }, settlement),
				settleGeneration({ ...seeded, version: 0 }, settlement),
			]);
			const job = await client.generationJob.findUniqueOrThrow({
				where: { id: seeded.jobId },
				include: { attempts: true, reservation: { include: { account: true } } },
			});
			expect(job).toMatchObject({
				status: "FAILED",
				failureCode: charged ? "PROVIDER_POLICY_REJECTED_CHARGED" : "KIE_IMAGE_FAILED_NO_OUTPUT",
				reservation: {
					status: "SETTLED",
					settledAmount: charged,
					releasedAmount: 5n - charged,
					account: { spendableCredits: 100n - charged, reservedCredits: 0n },
				},
				attempts: [
					{
						status: "FAILED",
						providerCostMicros: 15_000n,
						uncertainSubmission: false,
						responseSnapshot: {
							providerCharged: true,
							confirmedKieFailure: { consumedCredits: consumed ?? null },
						},
					},
				],
			});
			expect(
				await client.creditLedgerEntry.count({
					where: { reservationId: job.reservation!.id, type: "SETTLE" },
				}),
			).toBe(1);
			expect(
				await client.creditLedgerEntry.count({
					where: { reservationId: job.reservation!.id, type: "RELEASE" },
				}),
			).toBe(charged ? 0 : 1);
			if (consumed === 0)
				expect(
					await client.auditLog.findMany({
						where: { targetId: seeded.attemptId, action: "MEDIA_KIE_SUPPLIER_COST_REVIEW" },
					}),
				).toMatchObject([
					{
						metadata: {
							previousProviderCostMicros: "15000",
							terminalProviderCostMicros: 0,
							heldRecheck: !pending,
						},
					},
				]);
		},
	);

	it.each([
		"wrong-model",
		"prior-output",
		"prior-success",
		"signed-success",
		"transfer",
		"extra-attempt",
		"unknown-shape",
	] as const)("does not settle a retrieved failure with %s evidence", async (conflict) => {
		const seeded = await seedPendingProviderJob("image-nano-banana-2-lite");
		const { snapshot, result } = await zeroCostRejectionResult(seeded.providerTaskId, {
			model: conflict === "wrong-model" ? "other-model" : "nano-banana-2-lite",
			failMsg: "Ambiguous decline",
		});
		await client.generationAttempt.update({
			where: { id: seeded.attemptId },
			data: {
				nextReconcileAt: new Date(0),
				providerCostMicros: 15_000n,
				responseSnapshot: {
					providerCharged: true,
					outputCount: conflict === "prior-output" ? 1 : 0,
					...(conflict === "prior-success"
						? { providerTerminalEvidence: { status: "SUCCEEDED" } }
						: {}),
					...(conflict === "unknown-shape" ? { kieOutputConflict: true } : {}),
				},
			},
		});
		const attempt = await client.generationAttempt.findUniqueOrThrow({
			where: { id: seeded.attemptId },
		});
		if (conflict === "extra-attempt")
			await client.generationAttempt.create({
				data: {
					jobId: seeded.jobId,
					attemptNumber: attempt.attemptNumber + 1,
					provider: "kie",
					providerModelId: "nano-banana-2-lite",
					requestSnapshot: {},
				},
			});
		if (conflict === "transfer")
			await client.generationAttemptTransferEnvelope.create({
				data: { attemptId: seeded.attemptId, payload: { outputs: [] } },
			});
		const store = createDatabaseReconciliationStore(client);
		const [lease] = await store.claimStale({
			attemptId: seeded.attemptId,
			limit: 1,
			leaseSeconds: 60,
			now: new Date(),
		});
		if (conflict === "signed-success")
			await client.providerWebhookEvent.create({
				data: {
					provider: "kie-image-completion-notice",
					providerTaskId: seeded.providerTaskId,
					providerEventId: `image-completion-v1:${seeded.attemptId}:${seeded.providerTaskId}`,
					envelope: { completion: { providerTaskId: seeded.providerTaskId } },
					verifiedAt: new Date(),
				},
			});
		await store.recordReconciled(lease!, snapshot, result);
		expect(
			await client.generationJob.findUniqueOrThrow({
				where: { id: seeded.jobId },
				include: { reservation: true },
			}),
		).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			reservation: { status: "ACTIVE", releasedAmount: 0n, settledAmount: 0n },
		});
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(0);
	});

	it("holds conflicting supplier costs when the retrieved model is missing", async () => {
		const seeded = await seedPendingProviderJob("image-nano-banana-2-lite");
		await client.generationAttempt.update({
			where: { id: seeded.attemptId },
			data: {
				providerCostMicros: 5_000n,
				responseSnapshot: { providerCharged: true },
				nextReconcileAt: new Date(0),
			},
		});
		const adapter = new KieProviderAdapter({
			apiKey: "test",
			fetch: responseFetch(200, {
				code: 200,
				data: {
					taskId: seeded.providerTaskId,
					state: "fail",
					failCode: "400",
					failMsg:
						"The input or output was flagged as sensitive. Please try again with different inputs.",
					creditsConsumed: 0,
				},
			}),
		});
		const snapshot = await adapter.retrieve({
			providerTaskId: seeded.providerTaskId,
			statusUrl: `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${seeded.providerTaskId}`,
		});
		const store = createDatabaseReconciliationStore(client);
		const [lease] = await store.claimStale({
			attemptId: seeded.attemptId,
			limit: 1,
			leaseSeconds: 60,
			now: new Date(),
		});
		await store.recordReconciled(lease!, snapshot, await adapter.normalizeResult(snapshot));
		expect(
			await client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
		).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			providerCostMicros: 5_000n,
			responseSnapshot: { providerCharged: true, outputCount: 0 },
		});
		expect(
			await client.creditReservation.findUniqueOrThrow({ where: { jobId: seeded.jobId } }),
		).toMatchObject({ status: "ACTIVE", releasedAmount: 0n });
		const { ownerId } = await client.generationJob.findUniqueOrThrow({
			where: { id: seeded.jobId },
			select: { ownerId: true },
		});
		const held = () => hasOwnedHeldKiePolicyRejection(seeded.jobId, ownerId, client);
		expect(await held()).toBe(true);
		expect(await hasOwnedHeldKiePolicyRejection(seeded.jobId, "other-owner", client)).toBe(false);
		expect(
			await client.auditLog.findFirst({
				where: { targetId: seeded.attemptId, action: "MEDIA_KIE_ZERO_COST_REJECTION_CONFLICT" },
			}),
		).toMatchObject({
			metadata: {
				kieRejection: {
					previousProviderCostMicros: "5000",
					evidence: {
						source: "record-info",
						consumedCredits: 0,
						outputCount: 0,
						taskId: seeded.providerTaskId,
					},
				},
			},
		});
		const { errorSnapshot, responseSnapshot } = await client.generationAttempt.findUniqueOrThrow({
			where: { id: seeded.attemptId },
		});
		const previous = responseSnapshot as Prisma.InputJsonObject;
		const { outputCount, ...legacy } = previous;
		expect(outputCount).toBe(0);
		for (const [outputs, visible] of [
			[[], true],
			[["previous-output"], false],
		] as const) {
			await client.generationAttempt.update({
				where: { id: seeded.attemptId },
				data: { responseSnapshot: { ...legacy, outputs: [...outputs] } },
			});
			expect(await held()).toBe(visible);
		}
		await client.generationAttempt.update({
			where: { id: seeded.attemptId },
			data: { responseSnapshot: previous },
		});
		const diagnostic = (errorSnapshot as { providerDiagnostic: Record<string, string> })
			.providerDiagnostic;
		for (const override of [
			{ source: "CALLBACK_DIAGNOSTIC" },
			{ providerTaskId: "wrong-task" },
			{ providerTaskId: undefined },
			{ observedAt: "2026-01-01T00:00:00.000Z" },
			{ message: "Unspecified failure" },
		]) {
			await client.generationAttempt.update({
				where: { id: seeded.attemptId },
				data: { errorSnapshot: { providerDiagnostic: { ...diagnostic, ...override } } },
			});
			expect(await held()).toBe(false);
		}
	});

	it.each(["unknown-terminal", "running-poll", "running-callback"] as const)(
		"preserves earlier Kie conflicts through %s before a zero-cost repair",
		async (intermediate) => {
			for (const conflict of [
				"cost",
				"charged",
				"legacy-output",
				"malformed-output",
				"malformed-snapshot",
			] as const) {
				const fixture = await seedHeldKieRejection(true);
				await client.generationAttempt.update({
					where: { id: fixture.attemptId },
					data: {
						providerCostMicros: conflict === "cost" ? 5_000n : 0n,
						responseSnapshot:
							conflict === "charged"
								? { providerCharged: true }
								: conflict === "legacy-output"
									? { outputs: [{ url: "https://cdn.test/old.png" }] }
									: conflict === "malformed-output"
										? { outputs: "unrecognized" }
										: conflict === "malformed-snapshot"
											? "unrecognized"
											: {},
						nextReconcileAt: new Date(0),
					},
				});
				const store = createDatabaseReconciliationStore(client);
				const weakerResult = {
					outputs: [],
					progress: null,
					providerCostMicros: 0,
					providerCharged: false,
					retryable: false,
					failure: null,
				};
				if (intermediate === "running-callback") {
					const event = await createProviderEvent(
						"kie",
						fixture.providerTaskId,
						"processing",
						new Date(),
						1n,
					);
					const eventStore = createDatabaseProviderEventStore(client);
					const claim = await eventStore.claimProviderEvent(event.id);
					await eventStore.recordProviderProgress(claim!, weakerResult);
				} else {
					const [lease] = await store.claimStale({
						attemptId: fixture.attemptId,
						limit: 1,
						leaseSeconds: 60,
						now: new Date(),
					});
					await store.recordReconciled(
						lease!,
						{
							providerTaskId: fixture.providerTaskId,
							status: intermediate === "unknown-terminal" ? "FAILED" : "RUNNING",
							raw: {},
						},
						weakerResult,
					);
				}
				if (intermediate !== "unknown-terminal") {
					await client.generationAttempt.update({
						where: { id: fixture.attemptId },
						data: { nextReconcileAt: new Date(0) },
					});
					const [lease] = await store.claimStale({
						attemptId: fixture.attemptId,
						limit: 1,
						leaseSeconds: 60,
						now: new Date(),
					});
					const { snapshot, result } = await zeroCostRejectionResult(fixture.providerTaskId);
					await store.recordReconciled(lease!, snapshot, result);
				}
				await expect(resolveAdminKieZeroCostRejection(fixture.repair, client)).rejects.toThrow(
					"KIE_REJECTION_EVIDENCE_CONFLICT",
				);
				const attempt = await client.generationAttempt.findUniqueOrThrow({
					where: { id: fixture.attemptId },
				});
				expect(attempt.status).toBe("NEEDS_RECONCILIATION");
				if (conflict === "cost") expect(attempt.providerCostMicros).toBe(5_000n);
				else expect(attempt.responseSnapshot).toMatchObject({ zeroCostRejectionConflict: true });
				expect(
					await client.creditReservation.findUniqueOrThrow({ where: { jobId: fixture.jobId } }),
				).toMatchObject({ status: "ACTIVE", releasedAmount: 0n });
			}
		},
	);

	it("fences a stale successful poll after a new lease settles a running Kie rejection", async () => {
		const fixture = await seedHeldKieRejection(true);
		await client.generationAttempt.update({
			where: { id: fixture.attemptId },
			data: { status: "RUNNING", nextReconcileAt: new Date(0) },
		});
		const store = createDatabaseReconciliationStore(client);
		const [oldLease] = await store.claimStale({
			attemptId: fixture.attemptId,
			limit: 1,
			leaseSeconds: 60,
			now: new Date(),
		});
		let unblock!: () => void;
		let read!: () => void;
		const readBarrier = new Promise<void>((resolve) => {
			read = resolve;
		});
		const resume = new Promise<void>((resolve) => {
			unblock = resolve;
		});
		const oldStore = createDatabaseReconciliationStore(client, {
			afterAttemptRead: async () => {
				read();
				await resume;
			},
		});
		const oldPoll = oldStore.recordReconciled(
			oldLease!,
			{ providerTaskId: fixture.providerTaskId, status: "SUCCEEDED", raw: {} },
			normalizedResult("stale-success"),
		);
		await readBarrier;
		try {
			await client.generationAttempt.update({
				where: { id: fixture.attemptId },
				data: { reconcileLeasedUntil: new Date(0), nextReconcileAt: new Date(0) },
			});
			const [newLease] = await store.claimStale({
				attemptId: fixture.attemptId,
				limit: 1,
				leaseSeconds: 60,
				now: new Date(),
			});
			expect(newLease!.leaseToken).not.toBe(oldLease!.leaseToken);
			const { snapshot, result } = await zeroCostRejectionResult(fixture.providerTaskId);
			await store.recordReconciled(newLease!, snapshot, result);
			await settleGeneration(
				{ ...fixture, version: 0 },
				{ store: createDatabaseSettlementStore(client) },
			);
		} finally {
			unblock();
		}
		expect(await oldPoll).toEqual({ outboxCommitted: false });
		expect(
			await client.generationAttemptTransferEnvelope.count({
				where: { attemptId: fixture.attemptId },
			}),
		).toBe(0);
		expect(
			await client.generationJob.findUniqueOrThrow({ where: { id: fixture.jobId } }),
		).toMatchObject({ status: "FAILED", failureCode: "PROVIDER_POLICY_REJECTED_NO_CHARGE" });
		expect(
			await client.creditLedgerEntry.count({
				where: { referenceKey: `settle:${fixture.jobId}:release` },
			}),
		).toBe(1);
	});

	it("zero-cost callback assertions only wake retrieval and cannot settle a reservation", async () => {
		const seeded = await seedPendingProviderJob("image-nano-banana-2-lite");
		const event = await createProviderEvent("kie", seeded.providerTaskId, "failed", new Date(), 1n);
		const store = createDatabaseProviderEventStore(client);
		const claim = await store.claimProviderEvent(event.id);
		expect(claim).not.toBeNull();
		await store.recordProviderProgress(claim!, {
			outputs: [],
			progress: null,
			providerCostMicros: 0,
			providerCharged: false,
			retryable: false,
			failure: { code: "400", message: "rejected", retryable: false },
		});
		expect(
			await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
		).toMatchObject({ status: "PROVIDER_PENDING" });
		expect(
			await client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
		).toMatchObject({ status: "SUBMITTED", nextReconcileAt: expect.any(Date) });
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(0);
	});

	it("freezes an unverified terminal reconciliation without settling credits", async () => {
		const seeded = await seedPendingProviderJob();
		await client.generationAttempt.update({
			where: { id: seeded.attemptId },
			data: { nextReconcileAt: new Date(0) },
		});
		const store = createDatabaseReconciliationStore(client);
		const leases = await store.claimStale({ limit: 100, leaseSeconds: 60, now: new Date() });
		const lease = leases.find((candidate) => candidate.attemptId === seeded.attemptId);
		expect(lease).toBeDefined();
		await store.recordReconciled(
			lease!,
			{ providerTaskId: seeded.providerTaskId, status: "FAILED", raw: { error: "terminal" } },
			{
				outputs: [],
				progress: null,
				providerCostMicros: null,
				failure: { code: "PROVIDER_REJECTED", message: "terminal", retryable: false },
				retryable: false,
				providerCharged: false,
			},
		);
		const [job, attempt, reservation] = await Promise.all([
			client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } }),
			client.generationAttempt.findUniqueOrThrow({ where: { id: seeded.attemptId } }),
			client.creditReservation.findUniqueOrThrow({ where: { jobId: seeded.jobId } }),
		]);
		expect(job).toMatchObject({
			status: "NEEDS_RECONCILIATION",
			failureCode: "RECONCILIATION_TERMINAL_UNVERIFIED",
		});
		expect(attempt).toMatchObject({ status: "NEEDS_RECONCILIATION", uncertainSubmission: true });
		expect(reservation).toMatchObject({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: seeded.jobId, eventType: "GENERATION_SETTLE" },
			}),
		).toBe(0);
	});
});

async function seedGuestDispatchJob() {
	const seeded = await seedReservedJob("image-nano-banana-2-lite");
	const job = await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } });
	const suffix = crypto.randomUUID();
	const promotionPeriod = `task4-${suffix}`;
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000);
	await client.user.create({
		data: {
			id: job.ownerId,
			name: "Guest",
			email: `${suffix}@anonymous.invalid`,
			emailVerified: false,
			isAnonymous: true,
			createdAt: now,
			updatedAt: now,
		},
	});
	await client.guestRiskBudgetBucket.create({
		data: {
			promotionPeriod,
			subjectHash: "global",
			reservedMicros: 20_000n,
			consumedMicros: 0n,
			hardLimitMicros: 250_000n,
			expiresAt,
		},
	});
	const sourceSessionHash = createHash("sha256").update(`session-${suffix}`).digest("hex");
	const deviceHash = createHash("sha256").update(`device-${suffix}`).digest("hex");
	const trial = await client.guestMediaTrial.create({
		data: {
			ownerId: job.ownerId,
			promotionPeriod,
			eligibility: "IN_FLIGHT",
			sponsorCredits: 5n,
			sourceSessionHash,
			deviceHash,
			ipHash: `ip-${suffix}`,
			subnetHash: `subnet-${suffix}`,
			capabilityVersion: "task4-guest-dispatch-v1",
			idempotencyFingerprint: `fingerprint-${suffix}`,
			abuseEvidenceExpiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60_000),
			frozenQuotedRiskMicros: 20_000n,
			riskState: "HELD",
			projectedDispatchAt: now,
			estimateExpiresAt: new Date(now.getTime() + 30_000),
			currentJobId: job.id,
			expiresAt,
		},
	});
	await client.generationJob.update({
		where: { id: job.id },
		data: {
			status: "DISPATCH_QUEUED",
			serviceClass: "GUEST_SLOW",
			dispatchEligibleAt: now,
			guestTrialId: trial.id,
		},
	});
	const override = await createRuntimeConfigOverride(
		{
			configKey: "media.guestGeneration.enabled",
			value: true,
			reason: "task4 guest dispatch integration test",
			createdByUserId: "task4-guest-test",
		},
		client,
	);
	return {
		jobId: job.id,
		trialId: trial.id,
		ownerId: job.ownerId,
		promotionPeriod,
		sourceSessionHash,
		deviceHash,
		expiresAt,
		overrideId: override.id,
		now,
		environment: {
			NODE_ENV: "test",
			MEDIA_SAFETY_ADAPTER: "test",
			MEDIA_ALLOW_TEST_SAFETY_ADAPTER: "true",
			MEDIA_GENERATION_ENABLED: "true",
			MEDIA_ENABLED_PROVIDERS: "kie",
			GUEST_MEDIA_ENABLED: "true",
			GUEST_PROMOTION_PERIOD: promotionPeriod,
			GUEST_RISK_BUDGET_MICROS: "250000",
		},
	};
}

async function seedGuestLinkDispatchFixture(label: string) {
	const guest = await seedGuestDispatchJob();
	const suffix = `${label}-${crypto.randomUUID()}`;
	const registeredUserId = `task1-registered-${suffix}`;
	const tokenHash = createHash("sha256").update(`link:${suffix}`).digest("hex");
	await client.user.create({
		data: {
			id: registeredUserId,
			name: "Registered",
			email: `${registeredUserId}@example.test`,
			emailVerified: true,
			isAnonymous: false,
			createdAt: guest.now,
			updatedAt: guest.now,
		},
	});
	await beginGuestLinkIntentTransaction(
		{
			anonymousOwnerId: guest.ownerId,
			promotionPeriod: guest.promotionPeriod,
			sourceSessionHash: guest.sourceSessionHash,
			deviceHash: guest.deviceHash,
			returnPath: "/try",
			idempotencyKey: `task1-link:${suffix}`,
			tokenHash,
			now: guest.now,
			expiresAt: new Date(guest.now.getTime() + 15 * 60_000),
		},
		client,
	);
	const store = createTestDispatchStore({ environment: guest.environment });
	return {
		...guest,
		registeredUserId,
		claimDispatch: () => store.claimDispatch({ jobId: guest.jobId, version: 0 }),
		completeLink: (replayLabel = "initial", now = guest.now) =>
			completeGuestLinkIntentTransaction(
				{
					tokenHash,
					registeredUserId,
					grantTokenHash: createHash("sha256")
						.update(`grant:${suffix}:${replayLabel}`)
						.digest("hex"),
					now,
				},
				client,
			),
	};
}

type GuestLinkDispatchFixture = Awaited<ReturnType<typeof seedGuestLinkDispatchFixture>>;

async function runGuestLinkDispatchOrdering(
	fixture: GuestLinkDispatchFixture,
	ordering: "link-then-dispatch" | "dispatch-then-link" | "concurrent",
) {
	if (ordering === "link-then-dispatch") {
		const linked = await fixture.completeLink();
		const claim = await fixture.claimDispatch();
		if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
			throw new Error("Expected available provider capacity");
		return { claim, linked };
	}
	if (ordering === "dispatch-then-link") {
		const claim = await fixture.claimDispatch();
		if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
			throw new Error("Expected available provider capacity");
		const linked = await fixture.completeLink();
		return { claim, linked };
	}

	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const dispatching = (async () => {
		await gate;
		return fixture.claimDispatch();
	})();
	const linking = (async () => {
		await gate;
		return fixture.completeLink();
	})();
	release();
	const [claim, linked] = await Promise.all([dispatching, linking]);
	if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
		throw new Error("Expected available provider capacity");
	return { claim, linked };
}

async function cleanupGuestLinkDispatchFixture(fixture: GuestLinkDispatchFixture) {
	await client.generationJob.updateMany({
		where: { id: fixture.jobId },
		data: { status: "FAILED", terminalAt: new Date() },
	});
	await revertRuntimeConfigOverride(fixture.overrideId, "task4-guest-test", client);
}

async function databaseNow(): Promise<Date> {
	const [clock] = await client.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
	if (!clock) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
	return clock.now;
}

async function claimFixtureOutboxEvent(id: string, workerId: string, now: Date) {
	// Other fixtures can leave older durable events. Use the real ordered recovery
	// claim until this test's event is reached; never deliver another fixture's work.
	for (let batch = 0; batch < 30; batch++) {
		const events = await claimOutboxBatch(
			{ scope: "recovery", workerId, limit: 100, leaseSeconds: 90, now },
			client,
		);
		const event = events.find((candidate) => candidate.id === id);
		if (event) return event;
		if (events.length === 0) break;
	}
	throw new Error("EXPECTED_RECOVERABLE_FIXTURE_EVENT");
}

async function seedReservedJob(
	productKey: "image-fast" | "image-quality" | "image-nano-banana-2-lite" | "video-fast",
	options?: {
		pair?: boolean;
		ownerId?: string;
		credits?: bigint;
		pricingSnapshot?: {
			outputModerationBillingPolicy?: string;
			kiePolicyRejectionBillingPolicy?: string;
			credits: string;
			settlementPolicy: {
				unitCredits: string;
				requestedOutputCount: number;
				maxCharge: string;
			};
		};
	},
) {
	const suffix = crypto.randomUUID();
	const ownerId = options?.ownerId ?? `task4-runtime-${suffix}`;
	const inputAssetId = productKey.startsWith("video")
		? undefined
		: await seedReadyImageInput(ownerId, suffix);
	const referenceAssetId = options?.pair
		? await seedReadyImageInput(ownerId, crypto.randomUUID())
		: undefined;
	const edit = referenceAssetId ? { kind: "ROOT" as const, rootAssetId: inputAssetId! } : undefined;
	const account = await client.creditAccount.upsert({
		where: { ownerType_ownerId: { ownerType: "USER", ownerId } },
		create: { ownerType: "USER", ownerId },
		update: {},
	});
	await createCreditGrant(
		{ accountId: account.id, amount: 100n, referenceKey: `task4-runtime-grant:${suffix}` },
		client,
	);
	const inputSnapshot = productKey.startsWith("video")
		? { kind: "text-to-video", prompt: "test" }
		: productKey === "image-nano-banana-2-lite"
			? {
					kind: "image-to-image",
					prompt: "test",
					sourceAssetId: inputAssetId!,
					...(edit && referenceAssetId ? { referenceAssetId, editContext: edit } : {}),
					skuKey: "nano-banana-2-lite-1k",
					aspectRatio: "auto",
				}
			: { kind: "image-to-image", prompt: "test", sourceAssetId: inputAssetId! };
	const credits =
		options?.credits ??
		(productKey.startsWith("video")
			? 25n
			: productKey === "image-quality"
				? 10n
				: productKey === "image-nano-banana-2-lite"
					? 5n
					: 4n);
	const costMicros =
		productKey === "video-fast"
			? 100_000n
			: productKey === "image-quality"
				? 8_000n
				: productKey === "image-nano-banana-2-lite"
					? 20_000n
					: 3_500n;
	const currentProduct = productKey === "image-nano-banana-2-lite";
	const quoteInput = {
		ownerType: "USER",
		ownerId,
		submittedByUserId: ownerId,
		productKey,
		catalogVersion: currentProduct ? DEFAULT_PRODUCT_CONFIG.catalogVersion : LEGACY_CATALOG_VERSION,
		pricingVersion: currentProduct ? DEFAULT_PRODUCT_CONFIG.pricingVersion : LEGACY_PRICING_VERSION,
		credits,
		costMicros,
		inputSnapshot,
		pricingSnapshot: {
			...(currentProduct ? { skuKey: "nano-banana-2-lite-1k" } : {}),
			...(options?.pricingSnapshot ?? { credits: credits.toString() }),
			routeGraph: currentProduct ? currentNanoRouteGraph() : legacyRouteGraph(productKey),
		},
		expiresAt: new Date(Date.now() + 60_000),
	} as const;
	const { createModeratedGenerationQuoteTransaction, fingerprintGenerationQuoteSecurityPayload } =
		await import("@repo/database");
	const quote = await createModeratedGenerationQuoteTransaction(
		{
			...quoteInput,
			moderation: {
				decision: "ALLOW",
				provider: "test",
				ruleVersion: "TEST_ALLOW_RUNTIME_STORES_V1",
				reasonCode: "TEST_ALLOW_RUNTIME_STORES",
				inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quoteInput),
			},
		},
		client,
	);
	const created = await createGenerationJobTransaction(
		{
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			quoteId: quote.id,
			idempotencyKey: `task4-runtime:${suffix}`,
			inputAssetIds: referenceAssetId
				? [inputAssetId!, referenceAssetId]
				: inputAssetId
					? [inputAssetId]
					: [],
			...(edit ? { edit, expectedAssetModerationProvider: "test" } : {}),
			expectedModerationRuleVersion: "TEST_ALLOW_RUNTIME_STORES_V1",
			...(inputAssetId
				? {
						expectedAssetModerationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
						expectedAssetModerationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
					}
				: {}),
		},
		client,
	);
	return {
		jobId: created.job.id,
		reservationId: created.reservation.id,
		accountId: account.id,
		credits,
	};
}

function currentNanoRouteGraph() {
	const snapshot = createRouteGraphSnapshot({
		productKey: "image-nano-banana-2-lite",
		catalogVersion: DEFAULT_PRODUCT_CONFIG.catalogVersion,
		pricingVersion: DEFAULT_PRODUCT_CONFIG.pricingVersion,
		routes: [
			{
				provider: "kie",
				providerModelId: "nano-banana-2-lite",
				providerCostMicros: 20_000,
				weight: 100,
			},
		],
	});
	return {
		allowedRoutes: snapshot.allowedRoutes.map((route) => ({ ...route })),
		graphFingerprint: snapshot.graphFingerprint,
		maximumRouteCostMicros: snapshot.maximumRouteCostMicros,
	};
}

async function seedReadyImageInput(ownerId: string, suffix: string): Promise<string> {
	const checksum = createHash("sha256").update(`runtime-input:${suffix}`).digest("hex");
	const verificationValidUntil = new Date(Date.now() + 60_000);
	const asset = await client.mediaAsset.create({
		data: {
			id: `asset_${suffix}`,
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			status: "VERIFYING",
			objectKey: `users/${ownerId}/assets/${suffix}/original.png`,
			mimeType: "image/png",
			byteSize: 16n,
			checksum,
			finalizedAt: new Date(),
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "test",
			verificationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			verificationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			verificationValidUntil,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId: asset.id,
			assetChecksum: checksum,
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "INPUT",
			provider: "test",
			ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			status: "APPROVED",
			reasonCode: "TEST_ALLOW",
			categories: {},
			rawEnvelope: { decision: "ALLOW" },
			validUntil: verificationValidUntil,
		},
	});
	await client.mediaAsset.update({ where: { id: asset.id }, data: { status: "READY" } });
	return asset.id;
}

async function seedReservedImageEditJob(validForMs = 60_000) {
	const suffix = crypto.randomUUID();
	const ownerId = `task4-runtime-edit-${suffix}`;
	const checksum = "a".repeat(64);
	const [databaseClock] = await client.$queryRaw<Array<{ now: Date }>>`
		SELECT CURRENT_TIMESTAMP AS "now"`;
	if (!databaseClock) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
	const verificationValidUntil = new Date(databaseClock.now.getTime() + validForMs);
	const assetId = `asset_${suffix}`;
	const asset = await client.mediaAsset.create({
		data: {
			id: assetId,
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			status: "VERIFYING",
			objectKey: `users/${ownerId}/assets/${suffix}/original.png`,
			mimeType: "image/png",
			byteSize: 16n,
			checksum,
			finalizedAt: new Date(),
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "test",
			verificationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			verificationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			verificationValidUntil,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId: asset.id,
			assetChecksum: checksum,
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "INPUT",
			provider: "test",
			ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			status: "APPROVED",
			reasonCode: "TEST_ALLOW",
			categories: {},
			rawEnvelope: { decision: "ALLOW" },
			validUntil: verificationValidUntil,
		},
	});
	await client.mediaAsset.update({ where: { id: asset.id }, data: { status: "READY" } });
	const account = await client.creditAccount.create({ data: { ownerType: "USER", ownerId } });
	await createCreditGrant(
		{ accountId: account.id, amount: 100n, referenceKey: `task4-runtime-edit-grant:${suffix}` },
		client,
	);
	const quoteInput = {
		ownerType: "USER",
		ownerId,
		submittedByUserId: ownerId,
		productKey: "image-fast",
		catalogVersion: LEGACY_CATALOG_VERSION,
		pricingVersion: LEGACY_PRICING_VERSION,
		credits: 4n,
		costMicros: 3_500n,
		inputSnapshot: { kind: "image-to-image", prompt: "test", sourceAssetId: asset.id },
		pricingSnapshot: {
			credits: "4",
			routeGraph: legacyRouteGraph("image-fast"),
		},
		expiresAt: new Date(Date.now() + 60_000),
	} as const;
	const { createModeratedGenerationQuoteTransaction, fingerprintGenerationQuoteSecurityPayload } =
		await import("@repo/database");
	const quote = await createModeratedGenerationQuoteTransaction(
		{
			...quoteInput,
			moderation: {
				decision: "ALLOW",
				provider: "test",
				ruleVersion: "TEST_ALLOW_RUNTIME_STORES_V1",
				reasonCode: "TEST_ALLOW_RUNTIME_STORES",
				inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quoteInput),
			},
		},
		client,
	);
	const created = await createGenerationJobTransaction(
		{
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			quoteId: quote.id,
			idempotencyKey: `task4-runtime-edit:${suffix}`,
			inputAssetIds: [asset.id],
			expectedModerationRuleVersion: "TEST_ALLOW_RUNTIME_STORES_V1",
			expectedAssetModerationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			expectedAssetModerationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
		},
		client,
	);
	return { jobId: created.job.id, assetId: asset.id, verificationValidUntil };
}

async function seedReservedJobWithRoute(provider: "replicate" | "fal") {
	const seeded = await seedReservedJob("image-fast");
	await client.generationAttempt.create({
		data: {
			jobId: seeded.jobId,
			attemptNumber: 1,
			provider,
			providerModelId:
				provider === "replicate" ? "black-forest-labs/flux-schnell" : "fal-ai/flux/schnell",
			requestSnapshot: { catalogRoute: provider },
		},
	});
	return seeded;
}

function responseFetch(status: number, body: unknown): typeof fetch {
	return (async () =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		})) as typeof fetch;
}

async function seedFinalizingJob(
	productKey: "image-fast" | "image-quality" | "video-fast" = "image-quality",
	options?: Parameters<typeof seedReservedJob>[1],
) {
	const seeded = await seedReservedJob(productKey, options);
	// Settlement fixtures start after any free-credit wait. Keep the real dispatch
	// claim, but make this synthetic job's existing deadline elapsed.
	await client.generationJob.updateMany({
		where: { id: seeded.jobId, dispatchEligibleAt: { not: null } },
		data: { dispatchEligibleAt: new Date(0) },
	});
	const store = createTestDispatchStore();
	const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
	if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
		throw new Error("Expected available provider capacity");
	await store.recordSubmission(
		claim!.attemptId,
		{
			providerTaskId: claim!.attemptId,
			status: "SUCCEEDED",
			outcome: "accepted",
			idempotency: { key: claim!.attemptId, providerSupported: true, replayed: false },
			reconciliation: { submissionToken: claim!.attemptId },
		},
		{
			outputs: [
				{
					kind: "remote-url",
					url: "https://replicate.delivery/transient.png",
					trust: "untrusted-transfer-candidate",
				},
			],
			progress: 100,
			providerCostMicros: 8_000,
			failure: null,
			retryable: false,
			providerCharged: true,
		},
	);
	const job = await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } });
	return { ...seeded, jobId: job.id, version: job.version };
}

async function seedGuestFinalizingJob() {
	const seeded = await seedFinalizingJob("image-fast");
	const job = await client.generationJob.findUniqueOrThrow({ where: { id: seeded.jobId } });
	const suffix = crypto.randomUUID();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000);
	await client.user.create({
		data: {
			id: job.ownerId,
			name: "Guest",
			email: `${suffix}@anonymous.invalid`,
			emailVerified: false,
			isAnonymous: true,
			createdAt: now,
			updatedAt: now,
		},
	});
	const trial = await client.guestMediaTrial.create({
		data: {
			ownerId: job.ownerId,
			promotionPeriod: `task4-finalization-${suffix}`,
			eligibility: "CONSUMED",
			sponsorCredits: 4n,
			sourceSessionHash: `session-${suffix}`,
			deviceHash: `device-${suffix}`,
			ipHash: `ip-${suffix}`,
			subnetHash: `subnet-${suffix}`,
			capabilityVersion: "task4-guest-finalization-v1",
			idempotencyFingerprint: `fingerprint-${suffix}`,
			abuseEvidenceExpiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60_000),
			frozenQuotedRiskMicros: 3_500n,
			riskState: "COMMITTED",
			projectedDispatchAt: now,
			estimateExpiresAt: new Date(now.getTime() + 60_000),
			consumedJobId: job.id,
			providerBoundaryAt: now,
			consumedAt: now,
			expiresAt,
		},
	});
	await client.generationJob.update({
		where: { id: job.id },
		data: { serviceClass: "GUEST_SLOW", guestTrialId: trial.id },
	});
	return seeded;
}

async function replaceFinalizationOutputs(
	jobId: string,
	outputs: Array<{ kind: "remote-url"; url: string }>,
) {
	const attempt = await client.generationAttempt.findFirstOrThrow({
		where: { jobId, status: "SUCCEEDED" },
	});
	await client.generationAttemptTransferEnvelope.update({
		where: { attemptId: attempt.id },
		data: { payload: { version: 1, outputs } },
	});
}

async function seedBoundOutputAsset(
	jobId: string,
	status: "VERIFYING" | "READY" | "QUARANTINED",
	validForMs = 60_000,
	provider = "test",
) {
	const job = await client.generationJob.findUniqueOrThrow({ where: { id: jobId } });
	const suffix = crypto.randomUUID();
	const checksum = "c".repeat(64);
	const [databaseClock] = await client.$queryRaw<Array<{ now: Date }>>`
		SELECT CURRENT_TIMESTAMP AS "now"`;
	if (!databaseClock) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
	const verificationValidUntil = new Date(databaseClock.now.getTime() + validForMs);
	const asset = await client.mediaAsset.create({
		data: {
			ownerType: job.ownerType,
			ownerId: job.ownerId,
			kind: "OUTPUT",
			status: "VERIFYING",
			objectKey: `users/${job.ownerId}/generated/${suffix}.png`,
			mimeType: "image/png",
			byteSize: 16n,
			checksum,
			finalizedAt: new Date(),
			verificationGeneration: 1,
			verificationAttemptCount: status !== "VERIFYING" ? 1 : 0,
			verificationProvider: status !== "VERIFYING" ? provider : null,
			verificationRuleVersion: status !== "VERIFYING" ? MEDIA_VERIFICATION_RULE_VERSION : null,
			verificationPolicyVersion: status !== "VERIFYING" ? MEDIA_VERIFICATION_POLICY_VERSION : null,
			verificationValidUntil: status === "READY" ? verificationValidUntil : null,
		},
	});
	if (status !== "VERIFYING") {
		await client.assetModerationResult.create({
			data: {
				assetId: asset.id,
				assetChecksum: checksum,
				verificationGeneration: 1,
				attemptNumber: 1,
				evidenceKind: "OUTPUT",
				provider,
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				status: status === "READY" ? "APPROVED" : "REJECTED",
				reasonCode: status === "READY" ? "TEST_ALLOW" : "SEXUAL_CONTENT",
				categories: {},
				rawEnvelope: { decision: status === "READY" ? "ALLOW" : "REJECT" },
				validUntil: status === "READY" ? verificationValidUntil : null,
			},
		});
		await client.mediaAsset.update({ where: { id: asset.id }, data: { status } });
	}
	await client.generationJobAsset.create({
		data: { jobId, assetId: asset.id, assetChecksum: checksum, role: "OUTPUT" },
	});
	return { assetId: asset.id, checksum, verificationValidUntil };
}

async function seedRejectedOutputAsset(
	jobId: string,
	reasonCode = "TEST_REJECT",
	status: "REJECTED" | "REVIEW" = "REJECTED",
) {
	const job = await client.generationJob.findUniqueOrThrow({ where: { id: jobId } });
	const suffix = crypto.randomUUID();
	const checksum = "d".repeat(64);
	const asset = await client.mediaAsset.create({
		data: {
			ownerType: job.ownerType,
			ownerId: job.ownerId,
			kind: "OUTPUT",
			status: "QUARANTINED",
			objectKey: `users/${job.ownerId}/generated/${suffix}.png`,
			mimeType: "image/png",
			byteSize: 16n,
			checksum,
			finalizedAt: new Date(),
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "test",
			verificationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			verificationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId: asset.id,
			assetChecksum: checksum,
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "OUTPUT",
			provider: "test",
			ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			status,
			reasonCode,
			categories: {},
			rawEnvelope: { decision: "REJECT" },
		},
	});
	await client.generationJobAsset.create({
		data: { jobId, assetId: asset.id, assetChecksum: checksum, role: "OUTPUT" },
	});
	return asset.id;
}

async function recordCompletedFinalizationScan(jobId: string) {
	await client.outboxEvent.create({
		data: {
			eventType: "GENERATION_SETTLE",
			aggregateType: "GENERATION_JOB",
			aggregateId: jobId,
			dedupeKey: `generation-settle:${jobId}`,
			payload: { jobId },
			status: "PROCESSED",
			processedAt: new Date(),
		},
	});
}

function createOutputVerificationDependencies(
	decision: "ALLOW" | "REJECT",
	onVerificationError?: (error: unknown) => void,
	safety: TestMediaSafetyAdapter = new TestMediaSafetyAdapter(decision),
	moderationProvider = "test",
) {
	return createDatabaseVerifyUploadDependencies(client, {
		headObject: async () => ({
			contentLength: 16,
			contentType: "image/png",
			etag: '"output-etag"',
			metadata: {},
		}),
		readMediaHeader: async () => Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
		inspectPrivateMediaObject: async () => ({
			bytes: 16,
			sha256: "c".repeat(64),
			etag: '"output-etag"',
			versionId: "output-version",
		}),
		createSignedReadUrl: async () => "https://private.example/generated-output.png",
		safety,
		moderationProvider,
		onVerificationError,
	});
}

async function seedPendingProviderJob(
	productKey: "image-fast" | "image-nano-banana-2-lite" = "image-fast",
	options?: Parameters<typeof seedReservedJob>[1],
) {
	const seeded = await seedReservedJob(productKey, options);
	const store = createTestDispatchStore();
	const claim = await store.claimDispatch({ jobId: seeded.jobId, version: 0 });
	if (claim && ("deferred" in claim || "phaseOwnershipLost" in claim))
		throw new Error("Expected available provider capacity");
	if (!claim || claim.provider === "openrouter") {
		throw new Error("EXPECTED_WEBHOOK_PROVIDER_CLAIM");
	}
	const providerTaskId = `provider-${crypto.randomUUID()}`;
	await store.recordSubmission(claim.attemptId, {
		providerTaskId,
		status: "QUEUED",
		outcome: "accepted",
		idempotency: { key: claim.attemptId, providerSupported: true, replayed: false },
		reconciliation: { submissionToken: claim.attemptId },
	});
	return {
		jobId: seeded.jobId,
		attemptId: claim.attemptId,
		provider: claim.provider,
		providerTaskId,
	};
}

async function seedHeldKieRejection(
	active = false,
	options?: Parameters<typeof seedReservedJob>[1],
) {
	const seeded = await seedPendingProviderJob("image-nano-banana-2-lite", options);
	if (!active) {
		await client.generationAttempt.update({
			where: { id: seeded.attemptId },
			data: {
				status: "NEEDS_RECONCILIATION",
				uncertainSubmission: true,
				providerCostMicros: 0n,
				nextReconcileAt: null,
				responseSnapshot: { providerCharged: false, outputCount: 0 },
			},
		});
		await client.generationJob.update({
			where: { id: seeded.jobId },
			data: { status: "NEEDS_RECONCILIATION", failureCode: "RECONCILIATION_TERMINAL_UNVERIFIED" },
		});
	}
	return {
		...seeded,
		repair: {
			attemptId: seeded.attemptId,
			actorUserId: "rejection-repair-test-admin",
			idempotencyKey: crypto.randomUUID(),
			reason: "Verified zero consumption and no output in authenticated provider dashboard",
			providerEvidenceReference: `Kie dashboard record ${seeded.providerTaskId}`,
			evidence: {
				version: 1 as const,
				provider: "kie" as const,
				source: "dashboard-log" as const,
				taskId: seeded.providerTaskId,
				model: "nano-banana-2-lite",
				state: "fail" as const,
				failCode: "400" as const,
				failMsg:
					"The input or output was flagged as sensitive. Please try again with different inputs." as const,
				consumptionField: "consumeCredits" as const,
				consumedCredits: 0 as const,
				outputCount: 0 as const,
				observedAt: new Date().toISOString(),
			},
		},
	};
}

async function zeroCostRejectionResult(
	providerTaskId: string,
	overrides: Record<string, unknown> = {},
) {
	const adapter = new KieProviderAdapter({
		apiKey: "test",
		fetch: responseFetch(200, {
			code: 200,
			data: {
				taskId: providerTaskId,
				state: "fail",
				failCode: "400",
				creditsConsumed: 0,
				failMsg:
					"The input or output was flagged as sensitive. Please try again with different inputs.",
				...overrides,
			},
		}),
	});
	const snapshot = await adapter.retrieve({
		providerTaskId,
		statusUrl: `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${providerTaskId}`,
	});
	return { snapshot, result: await adapter.normalizeResult(snapshot) };
}

async function createProviderEvent(
	provider: "replicate" | "fal" | "kie" | "gemini",
	providerTaskId: string,
	status: "succeeded" | "failed" | "cancelled" | "processing",
	providerOccurredAt: Date,
	providerSequence: bigint,
) {
	return client.providerWebhookEvent.create({
		data: {
			provider,
			providerEventId: `provider-event-${crypto.randomUUID()}`,
			providerTaskId,
			verifiedAt: new Date(),
			providerOccurredAt,
			providerSequence,
			envelope: { id: providerTaskId, status },
		},
	});
}

function normalizedResult(outputKey: string) {
	return {
		outputs: [
			{
				kind: "remote-url" as const,
				url: `https://replicate.delivery/${outputKey}.png`,
				trust: "untrusted-transfer-candidate" as const,
			},
		],
		progress: 100,
		providerCostMicros: 3_000,
		failure: null,
		retryable: false,
		providerCharged: true,
	};
}

function legacyRouteGraph(productKey: "image-fast" | "image-quality" | "video-fast") {
	const routes =
		productKey === "image-fast"
			? [
					{
						provider: "replicate" as const,
						providerModelId: "black-forest-labs/flux-schnell",
						providerCostMicros: 3_000,
						weight: 80,
					},
					{
						provider: "fal" as const,
						providerModelId: "fal-ai/flux/schnell",
						providerCostMicros: 3_500,
						weight: 20,
					},
				]
			: productKey === "image-quality"
				? [
						{
							provider: "gemini" as const,
							providerModelId: "gemini-2.5-flash-image",
							providerCostMicros: 8_000,
							weight: 100,
						},
					]
				: [
						{
							provider: "fal" as const,
							providerModelId: "fal-ai/fast-video",
							providerCostMicros: 100_000,
							weight: 100,
						},
					];
	const snapshot = createRouteGraphSnapshot({
		productKey,
		catalogVersion: LEGACY_CATALOG_VERSION,
		pricingVersion: LEGACY_PRICING_VERSION,
		routes,
	});
	return {
		allowedRoutes: snapshot.allowedRoutes.map((route) => ({
			provider: route.provider,
			providerModelId: route.providerModelId,
			providerCostMicros: route.providerCostMicros,
			weight: route.weight,
		})),
		graphFingerprint: snapshot.graphFingerprint,
		maximumRouteCostMicros: snapshot.maximumRouteCostMicros,
	};
}

function assertSafeTestDatabaseUrl(value: string | undefined): void {
	if (!value) throw new Error("TEST_DATABASE_URL is required");
	const parsed = new URL(value);
	if (isExplicitGuestVerificationTarget(parsed)) return;
	const safeDatabase =
		parsed.pathname === "/ai_media_foundation_test" ||
		parsed.pathname === "/scanless_phase_owner_migration_test" ||
		/^\/ezpic_[a-z0-9_]+_test(?:ing)?$/.test(parsed.pathname);
	const explicitImageTarget =
		process.env.MEDIA_IMAGE_TEST_DATABASE_URL === value &&
		parsed.port !== "5432" &&
		Boolean(parsed.port);
	if (
		parsed.hostname !== "127.0.0.1" ||
		(parsed.port !== "55432" &&
			!isExplicitVideoVerificationTarget(parsed) &&
			!explicitImageTarget) ||
		!safeDatabase
	) {
		throw new Error(
			"TEST_DATABASE_URL must target loopback ai_media_foundation_test, scanless_phase_owner_migration_test or a dedicated ezpic_*_test database",
		);
	}
}
