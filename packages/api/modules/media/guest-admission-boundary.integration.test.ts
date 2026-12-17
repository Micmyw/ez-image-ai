import { createHash, randomUUID } from "node:crypto";

import { call } from "@orpc/server";
import { PrismaPg } from "@prisma/adapter-pg";
import { MEDIA_VERIFICATION_POLICY_VERSION, MEDIA_VERIFICATION_RULE_VERSION } from "@repo/ai";
import { GUEST_MEDIA_SPONSOR_CREDITS } from "@repo/config/server";
import { createGuestGenerationTransaction } from "@repo/database";
import {
	createLazyDatabaseClient,
	createSnapshotReader,
	runWithDatabaseClient,
} from "@repo/database/client";
import { PrismaClient } from "@repo/database/generated-client";
import { dispatchJob } from "@repo/jobs/orchestration/client";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@repo/jobs/orchestration/client", () => ({
	dispatchJob: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@repo/auth", () => ({
	auth: { api: { getSession: vi.fn() } },
}));

import { auth } from "@repo/auth";

import { guestAdmissionDependencies } from "./lib/guest-admission";
import { ensureGuestBrowserSubject } from "./lib/guest-browser";
import { verifyGuestTurnstileEvidence } from "./lib/turnstile";
import { submitGuestGeneration } from "./procedures/submit-guest-generation";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const DATABASE_URL = process.env.DATABASE_URL;

let client: PrismaClient;
const originalDependencies = { ...guestAdmissionDependencies };

// Replay and denial reads use the request client too, never a developer's default database.
function withGuestRequest<T>(work: () => Promise<T>) {
	return runWithDatabaseClient(client, () => runWithCloudflareFreeEligibility("US", work));
}

describe("guest admission real boundary", () => {
	beforeAll(async () => {
		vi.stubEnv("BETTER_AUTH_SECRET", "test-only-guest-browser-signing-secret-32-bytes");
		client = new PrismaClient({
			adapter: new PrismaPg({ connectionString: safeTestDatabaseUrl() }),
		});
		await client.$connect();
		await client.$executeRawUnsafe(
			'TRUNCATE TABLE "user", "guest_abuse_bucket", "guest_risk_budget_bucket", "outbox_event", "generation_quote" CASCADE',
		);
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		Object.assign(guestAdmissionDependencies, originalDependencies);
		await client?.$disconnect();
	});

	async function setupRequest(label: string) {
		vi.mocked(dispatchJob).mockClear();
		const fixture = await createGuestFixture(label);
		const siteverify = strictSingleUseSiteverify("app.ezpic.test", fixture.now);
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: fixture.ownerId, isAnonymous: true },
			session: { id: fixture.sessionId, userId: fixture.ownerId },
		} as never);
		configureAdmissionDependencies(fixture, siteverify.verify);

		const responseHeaders = new Headers();
		ensureGuestBrowserSubject(new Headers(), responseHeaders);
		const headers = new Headers({
			origin: "https://app.ezpic.test",
			"x-vercel-forwarded-for": "203.0.113.42",
			cookie: responseHeaders.get("set-cookie")!.split(";")[0]!,
		});
		const input = {
			capabilityVersion: "guest-v7",
			productKey: "image-nano-banana-2-lite" as const,
			skuKey: "nano-banana-2-lite-1k" as const,
			sourceAssetId: fixture.assetId,
			prompt: "Make the sky violet",
			aspectRatio: "auto" as const,
			idempotencyKey: "guest-full-boundary-replay-0001",
			deviceId: randomUUID(),
			turnstileToken: "one-time-turnstile-token",
		};
		return { fixture, siteverify, headers, input };
	}

	it("canonicalizes a 32-way Turnstile replay through oRPC and the anonymous auth boundary", () =>
		withGuestRequest(async () => {
			const { fixture, siteverify, headers, input } = await setupRequest("full-boundary-replay");
			await expect(
				call(
					submitGuestGeneration,
					{ ...input, capabilityVersion: "changed" },
					{ context: { headers } },
				),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(
				await client.rateLimitBucket.count({
					where: {
						action: "media:image-claim",
						subjectHash: sha256(`guest-submission:${fixture.ownerId}`),
					},
				}),
			).toBe(0);
			const review = vi.spyOn(guestAdmissionDependencies, "createAdapter");
			const results = await concurrentBarrier(32, () =>
				call(submitGuestGeneration, input, { context: { headers } }),
			);

			expect(new Set(results.map((result) => JSON.stringify(result))).size).toBe(1);
			expect(results[0]?.versionSelection).toEqual({
				productKey: input.productKey,
				skuKey: input.skuKey,
				aspectRatio: input.aspectRatio,
			});
			expect(dispatchJob).toHaveBeenCalledOnce();
			expect(siteverify.providerConsumptions()).toBe(1);
			expect(siteverify.verify).toHaveBeenCalledOnce();
			expect(review).toHaveBeenCalledOnce();
			review.mockRestore();
			const idempotencyKeys = siteverify.verify.mock.calls.map(
				([request]) => request.idempotencyKey,
			);
			expect(new Set(idempotencyKeys).size).toBe(1);
			expect(idempotencyKeys[0]).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
			const jobId = results[0]!.jobId;
			// A lost response must recover even after travel. Neither this read nor a
			// denied fresh request needs a write client, a second challenge or a dispatch.
			const reader = createSnapshotReader(safeTestDatabaseUrl());
			const prisma = vi.fn(() => client);
			const attempts = siteverify.verify.mock.calls.length;
			try {
				await runWithDatabaseClient(
					createLazyDatabaseClient(prisma),
					() =>
						runWithCloudflareFreeEligibility("IN", async () => {
							await expect(
								call(submitGuestGeneration, input, { context: { headers } }),
							).resolves.toMatchObject({ jobId });
							await expect(
								call(
									submitGuestGeneration,
									{ ...input, idempotencyKey: "guest-denied-region-0001" },
									{ context: { headers } },
								),
							).rejects.toMatchObject({ code: "FORBIDDEN", data: { code: "REGION_EXCLUDED" } });
						}),
					reader,
				);
			} finally {
				await reader.$disconnect();
			}
			expect(prisma).not.toHaveBeenCalled();
			expect(siteverify.verify).toHaveBeenCalledTimes(attempts);
			expect(dispatchJob).toHaveBeenCalledOnce();
			const account = await client.creditAccount.findUniqueOrThrow({
				where: { ownerType_ownerId: { ownerType: "USER", ownerId: fixture.ownerId } },
			});
			await expect(
				Promise.all([
					client.guestAbuseBucket.count({
						where: {
							scope: "guest-turnstile-token",
							subjectHash: sha256(input.turnstileToken),
						},
					}),
					client.guestMediaTrial.count({ where: { ownerId: fixture.ownerId } }),
					client.generationQuote.count({ where: { ownerId: fixture.ownerId } }),
					client.generationJob.count({ where: { ownerId: fixture.ownerId } }),
					client.creditLedgerEntry.count({
						where: { accountId: account.id, type: "GRANT" },
					}),
					client.creditReservation.count({ where: { jobId } }),
					client.creditReservationAllocation.count({ where: { reservation: { jobId } } }),
					client.generationJobAsset.count({ where: { jobId, role: "INPUT" } }),
					client.outboxEvent.count({
						where: { aggregateId: jobId, eventType: "GENERATION_DISPATCH" },
					}),
				]),
			).resolves.toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1]);

			await expect(
				call(
					submitGuestGeneration,
					{ ...input, idempotencyKey: "guest-different-semantics-0001", prompt: "Make it green" },
					{ context: { headers } },
				),
			).rejects.toThrow("TURNSTILE_REPLAYED");

			const anotherAttempt = {
				...input,
				idempotencyKey: "guest-second-attempt-0001",
				turnstileToken: "new-unused-siteverify-token",
			};
			await expect(
				call(submitGuestGeneration, anotherAttempt, { context: { headers } }),
			).rejects.toMatchObject({ code: "CONFLICT", data: { code: "GUEST_TRIAL_UNAVAILABLE" } });

			const otherFixture = await createGuestFixture("other-owner-replay");
			vi.mocked(auth.api.getSession).mockResolvedValue({
				user: { id: otherFixture.ownerId, isAnonymous: true },
				session: { id: otherFixture.sessionId, userId: otherFixture.ownerId },
			} as never);
			configureAdmissionDependencies(otherFixture, siteverify.verify);
			await expect(
				call(
					submitGuestGeneration,
					{
						...input,
						sourceAssetId: otherFixture.assetId,
						idempotencyKey: "guest-other-owner-replay-0001",
					},
					{ context: { headers } },
				),
			).rejects.toThrow("TURNSTILE_REPLAYED");
			// A browser receipt forbids another free edit, never grants its owner's job.
			await expect(
				call(
					submitGuestGeneration,
					{ ...anotherAttempt, sourceAssetId: otherFixture.assetId },
					{ context: { headers } },
				),
			).rejects.toMatchObject({ code: "CONFLICT", data: { code: "GUEST_TRIAL_UNAVAILABLE" } });
			expect(siteverify.verify).toHaveBeenCalledTimes(attempts);
			expect(siteverify.providerConsumptions()).toBe(1);
			await expect(
				Promise.all([
					client.guestMediaTrial.count({ where: { ownerId: otherFixture.ownerId } }),
					client.generationJob.count({ where: { ownerId: otherFixture.ownerId } }),
				]),
			).resolves.toEqual([0, 0]);
		}));

	it("checks each challenge but scans a refused prompt again only after editing it", () =>
		withGuestRequest(async () => {
			const { fixture, siteverify, headers, input } = await setupRequest("refused-guest");
			const review = vi.spyOn(guestAdmissionDependencies, "createAdapter").mockReturnValueOnce({
				provider: "test",
				adapter: {
					moderateText: async ({ ruleVersion }) => ({
						decision: "REJECT",
						ruleVersion,
						reasonCode: "GRAPHIC_CONTENT",
					}),
				},
			});
			const attempt = (prompt: string) =>
				call(
					submitGuestGeneration,
					{ ...input, prompt, idempotencyKey: randomUUID(), turnstileToken: randomUUID() },
					{ context: { headers } },
				);
			try {
				for (let i = 0; i < 2; i++)
					await expect(attempt(input.prompt)).rejects.toMatchObject({
						code: "BAD_REQUEST",
						data: { code: "CONTENT_NOT_ALLOWED", moderationReason: "violence" },
					});
				expect(siteverify.providerConsumptions()).toBe(2);
				expect(review).toHaveBeenCalledOnce();
				expect(dispatchJob).not.toHaveBeenCalled();
				const ownerId = fixture.ownerId;
				expect(
					await client.auditLog.count({
						where: { actorUserId: ownerId, action: "MEDIA_TEXT_MODERATION_BLOCKED" },
					}),
				).toBe(1);
				expect(await client.generationJob.count({ where: { ownerId } })).toBe(0);
				expect(await client.guestMediaTrial.count({ where: { ownerId } })).toBe(0);
				expect(
					await client.rateLimitBucket.count({
						where: {
							action: "media:image-claim",
							subjectHash: sha256(`guest-submission:${ownerId}`),
						},
					}),
				).toBe(0);

				await expect(attempt("Make the sky green")).resolves.toMatchObject({
					jobId: expect.any(String),
				});
				expect(siteverify.providerConsumptions()).toBe(3);
				expect(review).toHaveBeenCalledTimes(2);
				expect(dispatchJob).toHaveBeenCalledOnce();
			} finally {
				review.mockRestore();
			}
		}));
});

function configureAdmissionDependencies(
	fixture: GuestFixture,
	verifySiteverify: (request: SiteverifyRequest) => Promise<SiteverifyEvidence>,
): void {
	const resolveQuote = () => ({
		productKey: "image-nano-banana-2-lite",
		catalogVersion: "catalog-v1",
		pricingVersion: "pricing-v1",
		credits: GUEST_MEDIA_SPONSOR_CREDITS,
		costMicros: 20_000n,
		pricingSnapshot: {
			skuKey: "nano-banana-2-lite-1k",
			settlementPolicy: { maxCharge: GUEST_MEDIA_SPONSOR_CREDITS.toString() },
		},
	});
	let nextMillis = fixture.now.getTime();
	Object.assign(guestAdmissionDependencies, {
		now: () => new Date(nextMillis++),
		saasOrigin: "https://app.ezpic.test",
		loadAdmission: async (...args: Parameters<typeof originalDependencies.loadAdmission>) => {
			const result = await originalDependencies.loadAdmission(...args);
			if (!result || "jobId" in result) return result;
			return {
				...result,
				capability: () => ({
					snapshot: { version: "guest-v7", disabledProducts: [] },
					config: {
						enabled: true,
						promotionPeriod: fixture.promotionPeriod,
						productKey: "image-nano-banana-2-lite",
						skuKey: "nano-banana-2-lite-1k",
						sponsorCredits: GUEST_MEDIA_SPONSOR_CREDITS,
						maximumBytes: 10 * 1024 * 1024,
						mimeTypes: ["image/jpeg", "image/png", "image/webp"],
						retentionMs: 24 * 60 * 60_000,
						abuseEvidenceTtlMs: 30 * 24 * 60 * 60_000,
						limits: {
							maximumGlobalRequestsPerMinute: 100,
							maximumGlobalRequestsPerHour: 100,
						},
						riskBudgetMicros: 350_000n,
						abuseHmac: {
							secretKey: "independent-guest-abuse-secret",
							keyVersion: "launch-key-v1",
						},
						turnstile: { required: false, secretKey: null },
					},
				}),
			};
		},
		resolveIdentity: () => ({ ip: "203.0.113.42", subnet: "203.0.113.0/24" }),
		verifyTurnstile: async ({ token, hostname, clientIp, now }: TurnstileBoundaryInput) =>
			verifyGuestTurnstileEvidence(
				{ token, action: "guest_generate", hostname, clientIp, now },
				{ verify: verifySiteverify },
			),
		buildQuote: resolveQuote,
		createAdapter: () => ({
			provider: "test",
			adapter: {
				moderateText: async ({ ruleVersion }: { ruleVersion: string }) => ({
					decision: "ALLOW",
					ruleVersion,
					reasonCode: "ALLOW",
				}),
			},
		}),
		createTransaction: (input: Parameters<typeof createGuestGenerationTransaction>[0]) =>
			createGuestGenerationTransaction(input, client, resolveQuote),
	});
}

async function createGuestFixture(label: string): Promise<GuestFixture> {
	const suffix = `${label}-${randomUUID()}`;
	const now = new Date();
	const ownerId = `guest-${suffix}`;
	const sessionId = `session-${suffix}`;
	const assetId = `asset-${suffix}`;
	const draftId = `draft-${suffix}`;
	const checksum = sha256(`asset:${suffix}`);
	const promotionPeriod = "launch-2026-08";
	const validUntil = new Date(now.getTime() + 24 * 60 * 60_000);
	await client.user.create({
		data: {
			id: ownerId,
			name: "Guest",
			email: `${suffix}@anonymous.invalid`,
			emailVerified: false,
			isAnonymous: true,
			createdAt: now,
			updatedAt: now,
		},
	});
	await client.session.create({
		data: {
			id: sessionId,
			token: `token-${suffix}`,
			userId: ownerId,
			expiresAt: validUntil,
			createdAt: now,
			updatedAt: now,
		},
	});
	await client.mediaAsset.create({
		data: {
			id: assetId,
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			status: "VERIFYING",
			retentionClass: "GUEST_TRIAL",
			deleteAfter: validUntil,
			objectKey: `users/${ownerId}/assets/${assetId}/original.png`,
			mimeType: "image/png",
			byteSize: 1024n,
			checksum,
			finalizedAt: now,
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "test",
			verificationProviderTaskId: `moderation-${suffix}`,
			verificationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			verificationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			verificationValidUntil: validUntil,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId,
			assetChecksum: checksum,
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "INPUT",
			provider: "test",
			providerTaskId: `moderation-${suffix}`,
			ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			status: "APPROVED",
			reasonCode: "ALLOW",
			categories: {},
			rawEnvelope: {},
			validUntil,
			createdAt: now,
		},
	});
	await client.mediaAsset.update({ where: { id: assetId }, data: { status: "READY" } });
	await client.generationDraft.create({
		data: {
			id: draftId,
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			claimTokenHash: sha256(`claim:${suffix}`),
			assetId,
			productKey: "image-nano-banana-2-lite",
			inputSnapshot: {
				kind: "image-to-image",
				prompt: "Make the sky violet",
				skuKey: "nano-banana-2-lite-1k",
				aspectRatio: "auto",
			},
			status: "SUBMITTED",
			expiresAt: validUntil,
		},
	});
	await client.guestSessionBootstrap.create({
		data: {
			ownerId,
			promotionPeriod,
			claimHash: sha256(`bootstrap-claim:${suffix}`),
			idempotencyKey: `bootstrap-idempotency-${suffix}`,
			claimedDraftId: draftId,
			sourceAssetId: assetId,
			createdAt: now,
			expiresAt: validUntil,
			completedAt: now,
		},
	});
	return { assetId, now, ownerId, promotionPeriod, sessionId };
}

interface GuestFixture {
	assetId: string;
	now: Date;
	ownerId: string;
	promotionPeriod: string;
	sessionId: string;
}

interface TurnstileBoundaryInput {
	token: string;
	hostname: string;
	clientIp: string;
	now: Date;
}

interface SiteverifyRequest {
	token: string;
	clientIp: string;
	idempotencyKey?: string;
}

interface SiteverifyEvidence {
	success: boolean;
	hostname?: string;
	action?: string;
	challengeTimestamp?: string;
}

function strictSingleUseSiteverify(hostname: string, now: Date) {
	const accepted = new Map<
		string,
		{ idempotencyKey: string | null; evidence: SiteverifyEvidence }
	>();
	let providerConsumptions = 0;
	const verify = vi.fn(async (request: SiteverifyRequest): Promise<SiteverifyEvidence> => {
		const existing = accepted.get(request.token);
		if (existing) {
			return request.idempotencyKey && request.idempotencyKey === existing.idempotencyKey
				? existing.evidence
				: { success: false };
		}
		providerConsumptions += 1;
		const evidence = {
			success: true,
			hostname,
			action: "guest_generate",
			challengeTimestamp: now.toISOString(),
		};
		accepted.set(request.token, {
			idempotencyKey: request.idempotencyKey ?? null,
			evidence,
		});
		return evidence;
	});
	return { verify, providerConsumptions: () => providerConsumptions };
}

async function concurrentBarrier<T>(count: number, operation: () => Promise<T>): Promise<T[]> {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const contenders = Array.from({ length: count }, async () => {
		await gate;
		return operation();
	});
	release();
	return Promise.all(contenders);
}

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeTestDatabaseUrl(): string {
	if (!TEST_DATABASE_URL) throw new Error("BLOCKED_BY_ENVIRONMENT: TEST_DATABASE_URL is required");
	if (DATABASE_URL && TEST_DATABASE_URL === DATABASE_URL) {
		throw new Error("UNSAFE_TEST_DATABASE: TEST_DATABASE_URL must not equal DATABASE_URL");
	}
	const parsed = new URL(TEST_DATABASE_URL);
	const databaseName = parsed.pathname.slice(1).toLowerCase();
	if (
		!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname) ||
		!/(^|[_-])(test|testing)([_-]|$)/.test(databaseName)
	) {
		throw new Error("UNSAFE_TEST_DATABASE: expected a disposable loopback test database");
	}
	return TEST_DATABASE_URL;
}
