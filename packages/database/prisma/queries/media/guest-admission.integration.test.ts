import { createHash, randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { VIDEO_OUTPUT_MAX_BYTES, createVideoAudioSafetyPolicy } from "@repo/config/video-output";
import { createVideoVisualSafetyProfile } from "@repo/config/video-safety";
import { createVideoTextSafetyProfile } from "@repo/config/video-text-safety";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
	createLazyDatabaseClient,
	createSnapshotReader,
	getRequestSqlDatabase,
	runWithDatabaseClient,
} from "../../client";
import { PrismaClient } from "../../generated/client";
import { getAdminMediaDiagnostics } from "./admin-diagnostics";
import { completeMediaUploadSessionTransaction } from "./assets";
import { recordBlockedPromptAttempt } from "./blocked-prompt";
import { createCreditGrant, hasMatchingCreditGrant, reserveCredits } from "./credits";
import {
	claimGuestSubmission,
	findGuestSubmission,
	releaseGuestSubmission,
	createGuestGenerationTransaction,
	recordGuestAdmissionDenial,
} from "./guest-admission";
import {
	consumeGuestTurnstileTokenHash,
	createGuestMediaUploadIntentTransaction,
} from "./guest-bootstrap";
import { getGuestJobSnapshot } from "./guest-job-status";
import { expireGuestJobBeforeProvider } from "./guest-retention";
import { readGuestRuntimeSwitches } from "./guest-runtime";
import { guestJobSubscriptionExpiry } from "./job-notifications";
import { createGenerationJobTransaction } from "./jobs";
import {
	createModeratedGenerationQuote,
	fingerprintGenerationQuoteSecurityPayload,
} from "./quotes";
import { createVideoJobRecord, createVideoQuoteRecord } from "./video-v1";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const DATABASE_URL = process.env.DATABASE_URL;

let client: PrismaClient;

const guestAdmissionTestDay = new Date();
guestAdmissionTestDay.setUTCDate(guestAdmissionTestDay.getUTCDate() + 1);
guestAdmissionTestDay.setUTCHours(3, 0, 0, 0);

function guestAdmissionTestTime(minutesAfterThreeUtc: number): Date {
	return new Date(guestAdmissionTestDay.getTime() + minutesAfterThreeUtc * 60_000);
}

describe("guest generation admission", () => {
	beforeAll(async () => {
		client = new PrismaClient({
			adapter: new PrismaPg({ connectionString: safeTestDatabaseUrl() }),
		});
		await client.$connect();
	});

	beforeEach(async () => {
		await client.$executeRawUnsafe(
			'TRUNCATE TABLE "user", "guest_trial_entitlement", "guest_abuse_bucket", "guest_risk_budget_bucket", "outbox_event", "generation_quote" CASCADE',
		);
	});

	afterAll(async () => {
		await client?.$disconnect();
	});
	afterEach(() => vi.unstubAllEnvs());

	function claimInput(accepted: ReturnType<typeof guestAdmissionInput>) {
		return {
			...accepted.quote.inputSnapshot,
			ownerId: accepted.ownerId,
			idempotencyKey: accepted.idempotencyKey,
			productKey: accepted.quote.productKey,
			browserSubjectHash: accepted.browserSubjectHash,
			turnstileTokenHash: accepted.turnstile.tokenHash,
			subjectHash: hashFixture(`guest-submission:${accepted.ownerId}`),
			verification: accepted.assetModeration,
			now: accepted.now,
			promptPolicy: {
				provider: accepted.quote.moderation.provider,
				ruleVersion: accepted.quote.moderation.ruleVersion,
			},
		};
	}

	it("uses an exact guest refusal only for the current owner, browser, reference and policy", async () => {
		const fixture = await createGuestFixture("guest-refusal");
		const accepted = guestAdmissionInput(fixture, { idempotencyKey: "guest-refusal" });
		const request = claimInput(accepted);
		const verdict = {
			...accepted.quote.moderation,
			decision: "REJECT" as const,
			reasonCode: "BLOCKED",
		};
		const subject = {
			userId: request.ownerId,
			audience: "GUEST" as const,
			browserSubjectHash: request.browserSubjectHash,
			prompt: request.prompt,
			productKey: request.productKey,
			sourceAssetId: request.sourceAssetId,
		};
		const check = async (patch = {}) => {
			const result = await claimGuestSubmission({ ...request, ...patch }, [], client);
			if (!("leaseId" in result) || !result.leaseId) throw new Error("Expected a guest claim");
			await releaseGuestSubmission(result.leaseId, client);
			return result.recentRejection;
		};
		for (const change of [
			{ audience: "ACCOUNT" as const },
			{ userId: randomUUID() },
			{ sourceAssetId: "other-photo" },
			{ browserSubjectHash: undefined },
		])
			await recordBlockedPromptAttempt(verdict, { ...subject, ...change }, client);
		expect(await check()).toBeNull();

		await recordBlockedPromptAttempt(verdict, subject, client);
		expect(await check({ idempotencyKey: "another-attempt" })).toEqual(verdict);
		for (const patch of [
			{ prompt: request.prompt.replace(" ", "  ") },
			{ browserSubjectHash: hashFixture("other-browser") },
			{ browserSubjectHash: undefined },
			{ promptPolicy: { ...request.promptPolicy, provider: "other" } },
			{ promptPolicy: { ...request.promptPolicy, ruleVersion: "new" } },
		])
			expect(await check(patch)).toBeNull();
		await client.auditLog.updateMany({
			where: { actorUserId: request.ownerId, action: "MEDIA_TEXT_MODERATION_BLOCKED" },
			data: { createdAt: new Date(Date.now() - 11 * 60_000) },
		});
		expect(await check()).toBeNull();
		expect(await client.generationJob.count()).toBe(0);
		expect(await client.creditReservation.count()).toBe(0);
	});

	it("claims external guest checks once per owner and fences a stale release", async () => {
		const fixture = await createGuestFixture("guest-checks");
		const accepted = guestAdmissionInput(fixture, { idempotencyKey: "concurrent-claim" });
		const request = claimInput(accepted);
		const claim = (patch = {}) => claimGuestSubmission({ ...request, ...patch }, [], client);
		const scope = { action: "media:image-claim", subjectHash: request.subjectHash };
		expect(
			await claim({ verification: { ...request.verification, policyVersion: "old" } }),
		).toMatchObject({ leaseId: null, source: undefined });
		expect(await client.rateLimitBucket.count({ where: scope })).toBe(0);
		const results = await Promise.all(
			Array.from({ length: 8 }, (_, i) =>
				claim({
					idempotencyKey: `attempt-${i}`,
					turnstileTokenHash: hashFixture(`token-${i}`),
				}),
			),
		);
		expect(results.filter((row) => "busy" in row)).toHaveLength(7);
		const first = await client.rateLimitBucket.findFirstOrThrow({ where: scope });
		expect(results).toContainEqual(expect.objectContaining({ leaseId: first.id }));
		await client.rateLimitBucket.update({
			where: { id: first.id },
			data: { windowEnd: new Date(1_000) },
		});
		const next = await claim();
		if (!("leaseId" in next) || !next.leaseId)
			throw new Error("Expected an expired claim to be replaced");
		expect(next.leaseId).not.toBe(first.id);
		expect(await releaseGuestSubmission(first.id, client)).toBe(0);
		expect(await claim()).toEqual({ busy: true });
		const denial = {
			reason: "CONTENT" as const,
			subjectHash: accepted.denialSubjectHash,
			promotionPeriod: accepted.promotionPeriod,
			evidenceTtlMs: accepted.abuseEvidenceTtlMs,
			now: accepted.now,
		};
		await recordGuestAdmissionDenial({ ...denial, leaseId: first.id }, client);
		expect(await claim()).toEqual({ busy: true });
		await recordGuestAdmissionDenial({ ...denial, leaseId: next.leaseId }, client);
		expect(await claim()).toMatchObject({ leaseId: expect.any(String) });
		const job = await createGuestAdmission(accepted);
		expect(await claim()).toMatchObject({ jobId: job.jobId, created: false });
		expect(await findGuestSubmission(request, client)).toMatchObject({
			jobId: job.jobId,
			created: false,
		});
		await expect(
			findGuestSubmission({ ...request, prompt: "Another edit" }, client),
		).rejects.toThrow("IDEMPOTENCY_CONFLICT");
		expect(await findGuestSubmission({ ...request, ownerId: "other" }, client)).toBeNull();
	});

	it("admits a guest image while another owner's video occupies provider execution capacity", async () => {
		vi.stubEnv("VIDEO_V1_PROVIDER_CONCURRENCY", "1");
		const video = await videoAdmissionFixture();
		await createVideoJobRecord(video, client);
		const guest = await createGuestFixture("video-cap-full");
		await expect(
			createGuestAdmission(guestAdmissionInput(guest, { idempotencyKey: "capacity-full" })),
		).resolves.toMatchObject({ stage: "WAITING" });
		expect(await client.generationJob.count()).toBe(2);
		expect(await client.creditReservation.count({ where: { status: "ACTIVE" } })).toBe(2);
	});

	it("admits both a guest image and another owner's video while provider execution is full", async () => {
		vi.stubEnv("VIDEO_V1_PROVIDER_CONCURRENCY", "1");
		const video = await videoAdmissionFixture();
		const guest = await createGuestFixture("video-cap-race");
		const outcomes = await concurrentSettledBarrier([
			async () => {
				await createVideoJobRecord(video, client);
			},
			async () => {
				await createGuestAdmission(guestAdmissionInput(guest, { idempotencyKey: "capacity-race" }));
			},
		]);
		expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(2);
		expect(await client.generationJob.count()).toBe(2);
		expect(await client.creditReservation.count({ where: { status: "ACTIVE" } })).toBe(2);
	});

	it("admits a registered image while another owner's video is waiting for provider execution", async () => {
		vi.stubEnv("VIDEO_V1_PROVIDER_CONCURRENCY", "1");
		await createVideoJobRecord(await videoAdmissionFixture(), client);
		const imageOwner = await createGuestFixture("image-with-video");
		await client.user.update({ where: { id: imageOwner.ownerId }, data: { isAnonymous: false } });
		const input = guestAdmissionInput(imageOwner, { idempotencyKey: "image-with-video" });
		const quote = await createModeratedGenerationQuote(input.quote, client);
		const account = await client.creditAccount.create({
			data: { ownerType: "USER", ownerId: imageOwner.ownerId },
		});
		await createCreditGrant(
			{ accountId: account.id, amount: 5n, referenceKey: `admission:${account.id}` },
			client,
		);
		await expect(
			createGenerationJobTransaction(
				{
					ownerType: "USER",
					ownerId: imageOwner.ownerId,
					submittedByUserId: imageOwner.ownerId,
					quoteId: quote.id,
					idempotencyKey: "image-with-video",
					inputAssetIds: [],
					expectedModerationRuleVersion: input.quote.moderation.ruleVersion,
				},
				client,
			),
		).resolves.toMatchObject({ replayed: false });
		expect(await client.creditReservation.count({ where: { accountId: account.id } })).toBe(1);
	});

	it("keeps a guest replacement's reservation while admitting another owner's video", async () => {
		vi.stubEnv("VIDEO_V1_PROVIDER_CONCURRENCY", "1");
		const guest = await createGuestFixture("replacement-cap");
		const admitted = await createGuestAdmission(
			guestAdmissionInput(guest, { idempotencyKey: "replacement-cap" }),
		);
		const video = await videoAdmissionFixture();
		const [replacement, acceptedVideo] = await Promise.all([
			client.$transaction((tx) =>
				expireGuestJobBeforeProvider({ jobId: admitted.jobId, now: new Date() }, tx),
			),
			createVideoJobRecord(video, client),
		]);
		expect(replacement).toMatchObject({ outcome: "EXPIRED", replacementJobId: expect.any(String) });
		expect(acceptedVideo).toMatchObject({ replayed: false });
		expect(
			await client.generationJob.count({
				where: { status: { notIn: ["FAILED", "SUCCEEDED", "CANCELED"] } },
			}),
		).toBe(2);
		expect(await client.creditReservation.count({ where: { status: "ACTIVE" } })).toBe(2);
	});

	async function videoAdmissionFixture() {
		const ownerId = `video-capacity-${randomUUID()}`;
		const account = await client.creditAccount.create({ data: { ownerType: "USER", ownerId } });
		await createCreditGrant(
			{ accountId: account.id, amount: 7n, referenceKey: `video-capacity:${ownerId}` },
			client,
		);
		const request = {
			mode: "text-to-video" as const,
			prompt: "A slow lake panorama",
			duration: 5 as const,
			sound: false as const,
			aspectRatio: "16:9" as const,
		};
		const price = {
			credits: 7n,
			pricingVersion: "CAPACITY_TEST",
			providerCostMicros: 2n,
			moderationCostMicros: 1n,
			pricingBasis: "LOCAL_TEST_ONLY",
		};
		const visualSafetyProfile = createVideoVisualSafetyProfile("sightengine", request.duration);
		const quote = await createVideoQuoteRecord(
			{
				ownerId,
				request,
				price,
				visualSafetyProfile,
				textSafetyProfile: createVideoTextSafetyProfile(),
				audioSafetyPolicy: createVideoAudioSafetyPolicy(),
				maximumInputBytes: 10_000_000,
			},
			client,
		);
		return {
			ownerId,
			quoteId: quote.quoteId,
			idempotencyKey: randomUUID(),
			request,
			price,
			visualSafetyProfile,
			textSafetyProfile: createVideoTextSafetyProfile(),
			audioSafetyPolicy: createVideoAudioSafetyPolicy(),
			limits: {
				ownerConcurrency: 1,
				globalConcurrency: 5,
				providerConcurrency: 1,
				maximumStorageBytes: BigInt(VIDEO_OUTPUT_MAX_BYTES),
				maximumInputBytes: 10_000_000,
			},
		};
	}

	function guestUpload(browserSubjectHash: string) {
		const id = randomUUID();
		const now = new Date();
		return {
			assetId: `upload-asset-${id}`,
			sessionId: id,
			ownerType: "USER" as const,
			ownerId: `upload-owner-${id}`,
			kind: "INPUT" as const,
			objectKey: `test/${id}/final.png`,
			stagingObjectKey: `test/${id}/staging.png`,
			mimeType: "image/png",
			expectedBytes: 6n * 1024n * 1024n,
			completionTokenHash: hashFixture(id),
			expiresAt: new Date(now.getTime() + 30 * 60_000),
			multipartUploadId: null,
			limits: { maximumActiveSessions: 1, maximumReservedBytes: 10n * 1024n * 1024n },
			capabilityVersion: "test-upload-v1",
			promotionPeriod: "test-upload",
			originHash: hashFixture("origin"),
			expectedSha256: hashFixture(id),
			deleteAfter: new Date(now.getTime() + 86_400_000),
			finalizationToken: crypto.randomUUID(),
			abuseLimits: {
				maximumGlobalRequestsPerMinute: 100,
				maximumGlobalRequestsPerHour: 100,
			},
			browserSubjectHash,
		};
	}

	it("admits and seals the exact bytes through a single request pool without loading the query compiler", async ({
		onTestFinished,
	}) => {
		const reader = createSnapshotReader(safeTestDatabaseUrl());
		onTestFinished(() => reader.$disconnect());
		const input = guestUpload(hashFixture(randomUUID()));
		const token = {
			tokenHash: hashFixture(randomUUID()),
			challengeTimestamp: new Date(),
			expiresAt: input.expiresAt,
		};
		await runWithDatabaseClient(
			createLazyDatabaseClient(() => {
				throw new Error("unexpected Prisma initialization");
			}),
			async () => {
				const sql = getRequestSqlDatabase();
				await expect(consumeGuestTurnstileTokenHash(token, sql)).resolves.toBe(true);
				await expect(consumeGuestTurnstileTokenHash(token, sql)).resolves.toBe(false);
				await expect(createGuestMediaUploadIntentTransaction(input, sql)).resolves.toEqual({
					status: "CREATED",
					expiresAt: input.expiresAt,
				});
				await expect(createGuestMediaUploadIntentTransaction(input, sql)).resolves.toEqual({
					status: "EXISTS",
				});
				const lease = {
					guestAssetId: input.assetId,
					sessionId: input.sessionId,
					ownerId: input.ownerId,
					finalizationToken: input.finalizationToken,
					checksum: input.expectedSha256,
				};
				await expect(
					completeMediaUploadSessionTransaction({ ...lease, checksum: hashFixture("wrong") }, sql),
				).rejects.toThrow("GUEST_UPLOAD_METADATA_MISMATCH");
				const result = await completeMediaUploadSessionTransaction(lease, sql);
				expect(result).toMatchObject({
					id: input.assetId,
					byteSize: input.expectedBytes,
					checksum: input.expectedSha256,
					status: "VERIFYING",
					reviewEventId: expect.any(String),
				});
				await expect(
					completeMediaUploadSessionTransaction({ ...lease, finalizationToken: "old" }, sql),
				).resolves.toMatchObject({ id: input.assetId, checksum: input.expectedSha256 });
				await expect(
					completeMediaUploadSessionTransaction({ ...lease, ownerId: "different" }, sql),
				).rejects.toThrow("not found for owner");
			},
			reader,
		);
		expect(
			await client.storageUsageReservation.findUniqueOrThrow({
				where: { referenceKey: `media-upload:${input.sessionId}` },
			}),
		).toMatchObject({ bytes: input.expectedBytes, status: "COMMITTED" });
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: input.assetId, eventType: "MEDIA_ASSET_VERIFY" },
			}),
		).toBe(1);
	});

	it("keeps the original browser slot and retention deadlines after an interrupted session creation", async () => {
		const upload = guestUpload(hashFixture(randomUUID()));
		await expect(
			createGuestMediaUploadIntentTransaction(
				{ ...upload, limits: { ...upload.limits, maximumActiveSessions: 0 } },
				client,
			),
		).rejects.toThrow("ACTIVE_UPLOAD_SESSION_LIMIT_EXCEEDED");
		const retry = {
			...upload,
			expiresAt: new Date(+upload.expiresAt + 60_000),
			deleteAfter: new Date(+upload.deleteAfter + 60_000),
		};
		await expect(createGuestMediaUploadIntentTransaction(retry, client)).resolves.toEqual({
			status: "CREATED",
			expiresAt: upload.expiresAt,
		});
		const session = await client.mediaUploadSession.findUniqueOrThrow({
			where: { id: upload.sessionId },
			select: { expiresAt: true, asset: { select: { deleteAfter: true } } },
		});
		expect(session).toEqual({
			expiresAt: upload.expiresAt,
			asset: { deleteAfter: upload.deleteAfter },
		});
		const reservation = await client.storageUsageReservation.findUniqueOrThrow({
			where: { referenceKey: `media-upload:${upload.sessionId}` },
		});
		expect(reservation.expiresAt).toEqual(upload.expiresAt);
		const cleanup = await client.outboxEvent.findFirstOrThrow({
			where: { aggregateId: upload.assetId, eventType: "MEDIA_OBJECT_DELETE" },
		});
		expect(cleanup.availableAt).toEqual(upload.deleteAfter);
	});

	it("does not reopen an expired browser slot while its abuse evidence is retained", async () => {
		const upload = guestUpload(hashFixture(randomUUID()));
		await expect(
			createGuestMediaUploadIntentTransaction(
				{ ...upload, limits: { ...upload.limits, maximumActiveSessions: 0 } },
				client,
			),
		).rejects.toThrow("ACTIVE_UPLOAD_SESSION_LIMIT_EXCEEDED");
		const slot = {
			scope: `guest-upload-active:${upload.browserSubjectHash}`,
			subjectHash: upload.sessionId,
		};
		expect(
			await client.guestAbuseBucket.updateMany({
				where: slot,
				data: { windowEnd: new Date(Date.now() - 60_000) },
			}),
		).toEqual({ count: 1 });
		const probe = {
			sessionId: upload.sessionId,
			assetId: upload.assetId,
			completionTokenHash: upload.completionTokenHash,
			sha256: upload.expectedSha256,
			capabilityVersion: upload.capabilityVersion,
			bytes: upload.expectedBytes,
			mimeType: upload.mimeType,
			now: new Date(),
		};
		await expect(
			readGuestRuntimeSwitches(client, [], {
				...probe,
				probeBrowserSubjectHash: upload.browserSubjectHash,
			}),
		).resolves.toMatchObject({ expiredSlot: true });
		for (const probeBrowserSubjectHash of [undefined, hashFixture("unrelated-browser")])
			expect(
				await readGuestRuntimeSwitches(client, [], { ...probe, probeBrowserSubjectHash }),
			).not.toHaveProperty("expiredSlot");
		await expect(createGuestMediaUploadIntentTransaction(upload, client)).rejects.toThrow(
			"GUEST_UPLOAD_SESSION_EXPIRED",
		);
		expect(await client.guestAbuseBucket.findFirst({ where: slot })).toMatchObject({
			requestCount: 1n,
		});
		expect(await client.mediaUploadSession.count({ where: { id: upload.sessionId } })).toBe(0);
		expect(await client.storageUsageReservation.count({ where: { ownerId: upload.ownerId } })).toBe(
			0,
		);
		expect(await client.outboxEvent.count({ where: { aggregateId: upload.assetId } })).toBe(0);
	});

	it("grants one upload lease across racing callers, including after a committed counter without a session", async () => {
		const browser = hashFixture(randomUUID());
		const upload = guestUpload(browser);
		// Reject the storage write after the browser receipt committed.
		await expect(
			createGuestMediaUploadIntentTransaction(
				{ ...upload, limits: { ...upload.limits, maximumActiveSessions: 0 } },
				client,
			),
		).rejects.toThrow("ACTIVE_UPLOAD_SESSION_LIMIT_EXCEEDED");
		expect(await client.mediaUploadSession.count({ where: { id: upload.sessionId } })).toBe(0);
		expect(await client.guestAbuseBucket.count({ where: { subjectHash: upload.sessionId } })).toBe(
			1,
		);
		await expect(
			createGuestMediaUploadIntentTransaction(
				{ ...upload, expectedSha256: hashFixture("changed") },
				client,
			),
		).rejects.toThrow("GUEST_UPLOAD_REQUEST_CONFLICT");
		const attempts = Array.from({ length: 8 }, () => ({
			...upload,
			finalizationToken: randomUUID(),
		}));
		const results = await Promise.all(
			attempts.map((input) => createGuestMediaUploadIntentTransaction(input, client)),
		);
		expect(results.filter(({ status }) => status === "CREATED")).toHaveLength(1);
		expect(results.filter(({ status }) => status === "EXISTS")).toHaveLength(7);
		const winner = attempts[results.findIndex(({ status }) => status === "CREATED")]!;
		const session = await client.mediaUploadSession.findUniqueOrThrow({
			where: { id: upload.sessionId },
		});
		expect(session).toMatchObject({
			status: "FINALIZING",
			finalizationToken: winner.finalizationToken,
		});
		expect(await client.storageUsageReservation.count({ where: { ownerId: upload.ownerId } })).toBe(
			1,
		);
		expect(
			await client.auditLog.count({
				where: { targetId: upload.sessionId, action: "MEDIA_UPLOAD_SESSION_CREATED" },
			}),
		).toBe(1);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: upload.assetId, eventType: "MEDIA_OBJECT_DELETE" },
			}),
		).toBe(1);
		expect(
			await client.guestAbuseBucket.findFirst({
				where: { subjectHash: browser, scope: "guest-upload:browser:hour" },
			}),
		).toMatchObject({ requestCount: 1n });
		await expect(createGuestMediaUploadIntentTransaction(upload, client)).resolves.toEqual({
			status: "EXISTS",
		});
	});

	it("keeps guest replacement uploads bounded without pooling sealed image bytes", async () => {
		const browserSubjectHash = hashFixture(`upload-browser-${randomUUID()}`);
		const first = guestUpload(browserSubjectHash);
		const second = guestUpload(browserSubjectHash);
		const third = guestUpload(browserSubjectHash);
		await createGuestMediaUploadIntentTransaction(first, client);
		await createGuestMediaUploadIntentTransaction(second, client);
		await expect(createGuestMediaUploadIntentTransaction(third, client)).rejects.toThrow(
			"GUEST_UPLOAD_PREVIOUS_PENDING",
		);
		const started = await client.mediaUploadSession.findUniqueOrThrow({
			where: { id: second.sessionId },
		});
		expect(started).toMatchObject({
			status: "FINALIZING",
			finalizationToken: second.finalizationToken,
		});
		await completeMediaUploadSessionTransaction(
			{
				sessionId: second.sessionId,
				ownerId: second.ownerId,
				checksum: second.expectedSha256,
				finalizationToken: second.finalizationToken,
			},
			client,
		);
		await expect(createGuestMediaUploadIntentTransaction(third, client)).resolves.toBeDefined();
		const ownerIds = [first.ownerId, second.ownerId, third.ownerId];
		expect(
			await client.storageUsageReservation.aggregate({
				where: { ownerId: { in: ownerIds } },
				_sum: { bytes: true },
			}),
		).toMatchObject({ _sum: { bytes: 18n * 1024n * 1024n } });
		const replayInput = {
			sessionId: first.sessionId,
			assetId: first.assetId,
			completionTokenHash: first.completionTokenHash,
			sha256: first.expectedSha256,
			capabilityVersion: first.capabilityVersion,
			bytes: first.expectedBytes,
			mimeType: first.mimeType,
			now: new Date(),
		};
		await expect(readGuestRuntimeSwitches(client, [], replayInput)).resolves.toMatchObject({
			replay: { sessionId: first.sessionId, originHash: first.originHash, matches: true },
		});
		await expect(
			readGuestRuntimeSwitches(client, [], {
				...replayInput,
				sha256: hashFixture("different-bytes"),
			}),
		).resolves.toMatchObject({ replay: { matches: false } });
		await expect(
			createGuestMediaUploadIntentTransaction(
				{ ...first, expectedSha256: hashFixture("different-bytes") },
				client,
			),
		).rejects.toThrow("GUEST_UPLOAD_REQUEST_CONFLICT");
		const bucket = await client.guestAbuseBucket.findFirst({
			where: { scope: "guest-upload:browser:hour", subjectHash: browserSubjectHash },
		});
		expect(bucket?.requestCount).toBe(3n);
		const receipts = await client.guestAbuseBucket.findMany({
			where: { subjectHash: { in: [first.sessionId, second.sessionId, third.sessionId] } },
		});
		expect(receipts).toHaveLength(3);
		for (const receipt of receipts) {
			expect(receipt.scope).toBe(`guest-upload-active:${browserSubjectHash}`);
			expect(receipt.requestCount).toBe(1n);
		}
	});

	it("keeps one lifetime browser trial across sessions, dates, campaigns and abuse cleanup", async () => {
		const browserSubjectHash = hashFixture("durable-browser");
		const first = await createGuestFixture("lifetime-first");
		const input = guestAdmissionInput(first, {
			idempotencyKey: "lifetime-first",
			browserSubjectHash,
		});
		const admitted = await createGuestAdmission(input);
		await client.guestMediaTrial.update({
			where: { id: admitted.trialId },
			data: {
				sourceSessionHash: null,
				deviceHash: null,
				ipHash: null,
				subnetHash: null,
				abuseEvidenceDeletedAt: first.now,
			},
		});
		const tomorrow = new Date(first.now.getTime() + 86_400_000);
		const next = await createGuestFixture("lifetime-next", tomorrow, "new-campaign");
		await expect(
			createGuestAdmission(
				guestAdmissionInput(next, { idempotencyKey: "lifetime-next", browserSubjectHash }),
			),
		).rejects.toThrow("GUEST_TRIAL_UNAVAILABLE");
		expect(await client.guestTrialEntitlement.count()).toBe(2);
		expect(await client.generationJob.count()).toBe(1);
		expect(await client.creditReservation.count()).toBe(1);
	});

	it("limits guest event tickets to the exact owner, trial job and remaining lifetime", async () => {
		const fixture = await createGuestFixture("guest-events");
		const job = await createGuestAdmission(
			guestAdmissionInput(fixture, { idempotencyKey: "guest-events" }),
		);
		const expiry = (owner = fixture.ownerId, jobId = job.jobId) =>
			guestJobSubscriptionExpiry(owner, jobId, client);
		const trial = await client.guestMediaTrial.findUniqueOrThrow({ where: { id: job.trialId } });
		expect(await expiry()).toBe(trial.expiresAt.getTime());
		expect(await expiry(randomUUID())).toBeNull();
		expect(await expiry(fixture.ownerId, randomUUID())).toBeNull();
		await client.guestMediaTrial.update({
			where: { id: job.trialId },
			data: {
				createdAt: new Date(0),
				projectedDispatchAt: new Date(1),
				estimateExpiresAt: new Date(2),
				expiresAt: new Date(3),
			},
		});
		expect(await expiry()).toBeNull();
	});

	it("preserves same-owner lifetime issuance and admitted replay across region changes", async () => {
		const fixture = await createGuestFixture("lifetime-owner");
		const input = guestAdmissionInput(fixture, { idempotencyKey: "lifetime-owner-first" });
		const first = await createGuestAdmission(input);
		const replacement = { ...input.turnstile, tokenHash: hashFixture("fresh-replay-token") };
		await expect(createGuestAdmission({ ...input, turnstile: replacement })).resolves.toMatchObject(
			{
				jobId: first.jobId,
				created: false,
			},
		);
		expect(
			await client.guestAbuseBucket.count({
				where: { scope: "guest-turnstile-token", subjectHash: replacement.tokenHash },
			}),
		).toBe(0);
		const next = await createGuestFixture(
			"lifetime-owner-next",
			fixture.now,
			"other-campaign",
			fixture,
		);
		await expect(
			createGuestAdmission(
				guestAdmissionInput(next, {
					idempotencyKey: "lifetime-owner-next",
					browserSubjectHash: hashFixture("different-browser"),
				}),
			),
		).rejects.toThrow("GUEST_TRIAL_UNAVAILABLE");
		await expect(
			createGuestAdmission({ ...input, freeEligibility: "excluded" }),
		).resolves.toMatchObject({ jobId: first.jobId });
		await expect(
			createGuestAdmission({ ...input, freeEligibility: "unverified" }),
		).resolves.toMatchObject({ jobId: first.jobId });
		expect(
			await client.creditLedgerEntry.aggregate({
				where: { account: { ownerId: fixture.ownerId }, type: "GRANT" },
				_sum: { amount: true },
			}),
		).toMatchObject({ _sum: { amount: 5n } });
	});

	it("admits exactly one concurrent lifetime browser claimant without another sponsor graph", async () => {
		const browserSubjectHash = hashFixture("lifetime-concurrency");
		const fixtures = await Promise.all(
			Array.from({ length: 8 }, (_, index) => createGuestFixture(`lifetime-race-${index}`)),
		);
		const outcomes = await Promise.allSettled(
			fixtures.map((fixture, index) =>
				createGuestAdmission(
					guestAdmissionInput(fixture, {
						idempotencyKey: `lifetime-race-${index}`,
						browserSubjectHash,
					}),
				),
			),
		);
		expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(
			outcomes
				.filter((result) => result.status === "rejected")
				.every(
					(result) =>
						result.status === "rejected" && result.reason.message === "GUEST_TRIAL_UNAVAILABLE",
				),
		).toBe(true);
		expect(await client.guestTrialEntitlement.count()).toBe(2);
		expect(
			await client.creditLedgerEntry.count({
				where: {
					type: "GRANT",
					account: { ownerId: { in: fixtures.map((fixture) => fixture.ownerId) } },
				},
			}),
		).toBe(1);
		expect(await client.creditReservation.count()).toBe(1);
		expect(await client.outboxEvent.count({ where: { eventType: "GENERATION_DISPATCH" } })).toBe(1);
	});

	it.each(["excluded", "unverified"] as const)(
		"rejects a new lifetime trial with region %s without financial state",
		async (freeEligibility) => {
			const fixture = await createGuestFixture(`lifetime-${freeEligibility}`);
			const input = guestAdmissionInput(fixture, { idempotencyKey: `lifetime-${freeEligibility}` });
			await expect(createGuestAdmission({ ...input, freeEligibility })).rejects.toThrow(
				freeEligibility === "excluded" ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED",
			);
			expect(await client.guestTrialEntitlement.count()).toBe(0);
			expect(await client.creditAccount.count({ where: { ownerId: fixture.ownerId } })).toBe(0);
			expect(await client.generationJob.count()).toBe(0);
		},
	);

	it("admits H3 1K with the same five-credit lifetime funding and rejects high tiers", async () => {
		const fixture = await createGuestFixture("h3-lifetime");
		const input = guestAdmissionInput(fixture, { idempotencyKey: "h3-lifetime-one" });
		input.quote.productKey = "image-minimax-h3";
		input.quote.inputSnapshot.skuKey = "minimax-h3-1k";
		input.quote.moderation.inputFingerprint = fingerprintGenerationQuoteSecurityPayload(
			input.quote,
		);
		await expect(createGuestAdmission(input)).resolves.toMatchObject({ stage: "WAITING" });
		expect(await client.generationJob.findFirst()).toMatchObject({
			productKey: "image-minimax-h3",
			creditsReserved: 5n,
		});
		for (const skuKey of ["minimax-h3-2k", "minimax-h3-4k", "nano-banana-2-lite-1k"]) {
			const bad = {
				...input,
				quote: { ...input.quote, inputSnapshot: { ...input.quote.inputSnapshot, skuKey } },
			};
			await expect(createGuestAdmission(bad)).rejects.toThrow("GUEST_PRICE_CHANGED");
		}
	});

	it("commits one sponsored graph for 32 concurrent requests with distinct quote expiries", async () => {
		const fixture = await createGuestFixture("replay");
		const input = guestAdmissionInput(fixture, { idempotencyKey: "guest-replay-0001" });
		let nextMillis = fixture.now.getTime();
		const results = await concurrentBarrier(32, () => {
			const request = guestAdmissionInput(fixture, { idempotencyKey: input.idempotencyKey });
			request.now = new Date(nextMillis++);
			request.quote.expiresAt = new Date(request.now.getTime() + 10 * 60_000);
			request.quote.moderation.inputFingerprint = fingerprintGenerationQuoteSecurityPayload(
				request.quote,
			);
			return createGuestAdmission(request);
		});

		expect(new Set(results.map((result) => result.jobId)).size).toBe(1);
		const jobId = results[0]!.jobId;
		const winners = results.filter((r) => r.created);
		expect(winners).toHaveLength(1);
		expect(results.filter((r) => !r.created && "eventId" in r)).toHaveLength(0);
		const trial = await client.guestMediaTrial.findUniqueOrThrow({
			where: { currentJobId: jobId },
		});
		const account = await client.creditAccount.findUniqueOrThrow({
			where: { ownerType_ownerId: { ownerType: "USER", ownerId: fixture.ownerId } },
		});
		await expect(
			Promise.all([
				client.guestMediaTrial.count({ where: { ownerId: fixture.ownerId } }),
				client.generationQuote.count({ where: { ownerId: fixture.ownerId } }),
				client.generationJob.count({ where: { ownerId: fixture.ownerId } }),
				client.creditLedgerEntry.count({
					where: { accountId: account.id, type: "GRANT" },
				}),
				client.creditReservation.count({ where: { jobId } }),
				client.creditReservationAllocation.count({
					where: { reservation: { jobId } },
				}),
				client.generationJobAsset.count({ where: { jobId, role: "INPUT" } }),
				client.outboxEvent.count({
					where: { aggregateId: jobId, eventType: "GENERATION_DISPATCH" },
				}),
			]),
		).resolves.toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
		expect(trial).toMatchObject({
			currentJobId: jobId,
			eligibility: "IN_FLIGHT",
			riskState: "HELD",
			sponsorCredits: 5n,
		});
		expect(account).toMatchObject({ spendableCredits: 0n, reservedCredits: 5n });
		const job = await client.generationJob.findUniqueOrThrow({
			where: { id: jobId },
			include: { quote: true },
		});
		expect(job.inputSnapshot).toEqual(input.quote.inputSnapshot);
		expect(job.inputSnapshot).toEqual(job.quote.inputSnapshot);
		expect(job.pricingSnapshot).toEqual(job.quote.pricingSnapshot);
		expect(
			await client.auditLog.count({
				where: { targetId: job.quoteId, action: "MEDIA_TEXT_MODERATION_ALLOWED" },
			}),
		).toBe(1);
		await expect(
			client.outboxEvent.findFirstOrThrow({
				where: { aggregateId: jobId, eventType: "GENERATION_DISPATCH" },
			}),
		).resolves.toMatchObject({
			id: winners[0]!.eventId,
			status: "PENDING",
			payload: { jobId, version: 0 },
		});
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: jobId } }),
		).resolves.toMatchObject({
			status: "DISPATCH_QUEUED",
			version: 0,
			dispatchEligibleAt: null,
		});
		expect(await client.outboxEvent.count({ where: { aggregateId: jobId } })).toBe(1);
		expect(await client.generationAttempt.count({ where: { jobId } })).toBe(0);
	});

	it("binds raced replays to the original input, price and valid review fingerprint", async () => {
		const fixture = await createGuestFixture("quote-replay");
		const key = { idempotencyKey: "guest-quote-replay" };
		const original = guestAdmissionInput(fixture, key);
		const { jobId } = await createGuestAdmission(original);
		const retry = guestAdmissionInput(fixture, key);
		retry.quote.expiresAt = new Date(original.quote.expiresAt.getTime() + 17);
		await expect(createGuestAdmission(retry)).rejects.toThrow("IDEMPOTENCY_CONFLICT");
		retry.quote.moderation.inputFingerprint = fingerprintGenerationQuoteSecurityPayload(
			retry.quote,
		);
		await expect(createGuestAdmission(retry)).resolves.toMatchObject({ jobId, created: false });
		for (const change of [
			{ inputSnapshot: { ...retry.quote.inputSnapshot, prompt: "Make the sky green" } },
			{ costMicros: retry.quote.costMicros + 1n },
			{ pricingSnapshot: { settlementPolicy: { maxCharge: "10" } } },
		]) {
			const quote = { ...retry.quote, ...change, moderation: { ...original.quote.moderation } };
			await expect(createGuestAdmission({ ...retry, quote })).rejects.toThrow(
				"IDEMPOTENCY_CONFLICT",
			);
			quote.moderation.inputFingerprint = fingerprintGenerationQuoteSecurityPayload(quote);
			await expect(createGuestAdmission({ ...retry, quote })).rejects.toThrow(
				"IDEMPOTENCY_CONFLICT",
			);
		}
		expect(await client.generationQuote.findFirstOrThrow()).toMatchObject({
			expiresAt: original.quote.expiresAt,
			inputFingerprint: original.quote.moderation.inputFingerprint,
		});
		expect(await client.creditReservation.count()).toBe(1);
	});

	it.each(["draft", "quote", "challenge", "review"] as const)(
		"rolls back a trial when the %s expires at the last incident lock",
		async (kind) => {
			const [clock] = await client.$queryRaw<
				Array<{ deadline: Date }>
			>`SELECT clock_timestamp()+interval '1 second' AS deadline`;
			const deadline = clock!.deadline;
			const f = await createGuestFixture(
				"deadline-" + kind,
				new Date(deadline.getTime() - 1_000),
				undefined,
				undefined,
				kind === "review" ? deadline : undefined,
			);
			const input = guestAdmissionInput(f, { idempotencyKey: "deadline-" + kind });
			if (kind === "draft")
				await client.generationDraft.update({
					where: { id: f.draftId },
					data: { expiresAt: deadline },
				});
			if (kind === "challenge") input.turnstile.expiresAt = deadline;
			if (kind === "quote") {
				input.quote.expiresAt = deadline;
				input.quote.moderation.inputFingerprint = fingerprintGenerationQuoteSecurityPayload(
					input.quote,
				);
			}
			Object.assign(input.quote.moderation, {
				retry: {
					failures: 0,
					lastErrorCode: "",
					startedAt: f.now.toISOString(),
					lastFailureAt: f.now.toISOString(),
				},
			});
			const reader = createSnapshotReader(safeTestDatabaseUrl());
			let admission: ReturnType<typeof createGuestAdmission> | undefined;
			try {
				await client.$transaction(async (tx) => {
					await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('moderation-incident:test:TEXT',0))`;
					admission = runWithDatabaseClient(client, () => createGuestAdmission(input), reader);
					// Observe early failure without swallowing it when the test joins the contender.
					void admission.catch(() => undefined);
					for (;;) {
						const [state] = await tx.$queryRaw<Array<{ blocked: boolean; now: Date }>>`
                        SELECT clock_timestamp() AS now, EXISTS(
                           SELECT FROM pg_locks waiting JOIN pg_locks held USING (locktype,database,classid,objid,objsubid) WHERE held.pid=pg_backend_pid() AND held.granted AND NOT waiting.granted AND held.locktype='advisory'
                        ) AS blocked`;
						if (state!.blocked) break;
						if (state!.now >= deadline) throw new Error("GUEST_NOT_BLOCKED");
						await new Promise((resolve) => setTimeout(resolve, 10));
					}
					await tx.$executeRaw`SELECT pg_sleep(GREATEST(0,extract(epoch FROM ${deadline}::timestamptz-clock_timestamp()))+0.01)`;
				});
				await expect(admission).rejects.toThrow(
					kind === "quote"
						? "GUEST_CONFIGURATION_ERROR"
						: kind === "challenge"
							? "TURNSTILE_EXPIRED"
							: "GUEST_INPUT_UNAVAILABLE",
				);
			} finally {
				await Promise.allSettled([admission]);
				await reader.$disconnect();
			}
			expect(await countGuestBusinessGraph(f.ownerId)).toEqual(emptyGuestBusinessGraph());
			expect(await client.guestTrialEntitlement.count()).toBe(0);
			expect(await client.guestRiskBudgetBucket.count()).toBe(0);
		},
	);

	it.each(["new", "funded", "debt"] as const)(
		"preserves the credit contract for a %s guest account",
		async (kind) => {
			const f = await createGuestFixture(`sponsored-${kind}`);
			const input = guestAdmissionInput(f, { idempotencyKey: `sponsored-${kind}` });
			const identity = { ownerType: "USER" as const, ownerId: f.ownerId };
			const admit = async () => {
				const reader = createSnapshotReader(safeTestDatabaseUrl());
				const statements = vi.spyOn(reader.getPool(), "connect");
				try {
					const result = await runWithDatabaseClient(
						client,
						() => createGuestAdmission(input),
						reader,
					);
					expect(statements).toHaveBeenCalledOnce();
					return result;
				} finally {
					await reader.$disconnect();
				}
			};
			const account =
				kind !== "new"
					? await client.creditAccount.create({
							data: { ...identity, creditDebt: kind === "debt" ? 1n : 0n },
						})
					: null;
			if (kind === "debt") {
				await expect(admit()).rejects.toThrow("INSUFFICIENT_CREDITS");
				expect(
					await client.creditAccount.findUniqueOrThrow({ where: { id: account!.id } }),
				).toMatchObject({ creditDebt: 1n, spendableCredits: 0n, reservedCredits: 0n });
				expect(await client.creditLedgerEntry.count({ where: { accountId: account!.id } })).toBe(0);
				expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(0);
				expect(await client.generationQuote.count({ where: { ownerId: f.ownerId } })).toBe(0);
				expect(
					await client.auditLog.count({
						where: { actorUserId: f.ownerId, action: "MEDIA_TEXT_MODERATION_ALLOWED" },
					}),
				).toBe(0);
				expect(
					await client.outboxEvent.count({ where: { eventType: "GENERATION_DISPATCH" } }),
				).toBe(0);
				expect(
					await client.guestTrialEntitlement.count({ where: { subjectKey: `owner:${f.ownerId}` } }),
				).toBe(0);
				return;
			}
			if (account)
				await createCreditGrant(
					{ accountId: account.id, referenceKey: `independent-grant:${account.id}`, amount: 3n },
					client,
				);
			const { jobId, trialId, resultExpiresAt } = await admit();
			const reserved = await client.creditAccount.findUniqueOrThrow({
				where: { ownerType_ownerId: identity },
			});
			expect(reserved).toMatchObject({
				spendableCredits: account ? 3n : 0n,
				reservedCredits: 5n,
				creditDebt: 0n,
				freeGenerationCount: 0,
				version: account ? 3 : 2,
			});
			expect(
				await hasMatchingCreditGrant(
					{
						...identity,
						amount: 5n,
						referenceKey: `guest-trial:${trialId}:grant`,
						expiresAt: resultExpiresAt,
						metadata: { guestTrialId: trialId, promotionPeriod: input.promotionPeriod },
					},
					client,
				),
			).toBe(true);
			const reservation = await reserveCredits(
				{ accountId: reserved.id, jobId, amount: 5n, referenceKey: `job:${jobId}:reserve` },
				client,
			);
			expect(reservation).toMatchObject({ jobId, status: "ACTIVE", amount: 5n });
			expect(await client.creditLedgerEntry.count({ where: { accountId: reserved.id } })).toBe(
				account ? 3 : 2,
			);
			expect(
				await client.creditLot.findUniqueOrThrow({
					where: {
						accountId_grantReferenceKey: {
							accountId: reserved.id,
							grantReferenceKey: `guest-trial:${trialId}:grant`,
						},
					},
				}),
			).toMatchObject({
				grantedAmount: 5n,
				reservedAmount: 5n,
				remainingAmount: 0n,
				expiresAt: resultExpiresAt,
			});
		},
	);

	it("persists the immutable abuse-evidence expiry from the admission TTL", async () => {
		const fixture = await createGuestFixture("evidence-expiry");
		const abuseEvidenceTtlMs = 17 * 24 * 60 * 60_000;
		const admitted = await createGuestAdmission(
			guestAdmissionInput(fixture, {
				idempotencyKey: "guest-evidence-expiry",
				abuseEvidenceTtlMs,
			}),
		);

		const rows = await client.$queryRaw<
			Array<{ abuseEvidenceDeletedAt: Date | null; abuseEvidenceExpiresAt: Date | null }>
		>`
			SELECT
				(to_jsonb(trial)->>'abuseEvidenceExpiresAt')::timestamptz AS "abuseEvidenceExpiresAt",
				(to_jsonb(trial)->>'abuseEvidenceDeletedAt')::timestamptz AS "abuseEvidenceDeletedAt"
			FROM "guest_media_trial" trial
			WHERE trial."id" = ${admitted.trialId}
		`;

		expect(rows).toEqual([
			{
				abuseEvidenceExpiresAt: new Date(fixture.now.getTime() + abuseEvidenceTtlMs),
				abuseEvidenceDeletedAt: null,
			},
		]);
	});

	it("admits a complete second graph beyond the retired queue dimension", async () => {
		const admitted = await createGuestFixture("capacity-a");
		await createGuestAdmission(
			guestAdmissionInput(admitted, {
				idempotencyKey: "guest-capacity-a",
			}),
		);
		const rejected = await createGuestFixture("capacity-b");

		await expect(
			createGuestAdmission(
				guestAdmissionInput(rejected, {
					idempotencyKey: "guest-capacity-b",
				}),
			),
		).resolves.toMatchObject({ stage: "WAITING" });
		await expect(countGuestBusinessGraph(rejected.ownerId)).resolves.toMatchObject({
			trials: 1,
			jobs: 1,
			reservations: 1,
			outbox: 1,
		});
	});

	it("keeps old promotion queue and failures out of current admission and diagnostics", async () => {
		const fixtureNow = new Date();
		const oldFixture = await createGuestFixture("old-promotion", fixtureNow, "promotion-old");
		const oldAdmission = await createGuestAdmission(
			guestAdmissionInput(oldFixture, {
				idempotencyKey: "guest-old-promotion",
				// One 23k quote fits; two would breach this limit if promotion risk leaked.
				riskBudgetMicros: 30_000n,
			}),
		);
		await client.generationJob.update({
			where: { id: oldAdmission.jobId },
			data: { failureCode: "GUEST_WATERMARK_FAILED" },
		});
		await client.guestMediaTrial.update({
			where: { id: oldAdmission.trialId },
			data: { riskState: "COMMITTED", providerBoundaryAt: oldFixture.now },
		});
		await client.guestAbuseBucket.create({
			data: {
				scope: "guest-denial:promotion-old:QUEUE_CAPACITY",
				subjectHash: hashFixture("old-denial"),
				windowStart: new Date(0),
				windowEnd: new Date(1),
				rejectionCount: 1n,
				expiresAt: oldFixture.validUntil,
			},
		});

		const currentFixture = await createGuestFixture(
			"current-promotion",
			fixtureNow,
			"promotion-current",
		);
		await expect(
			createGuestAdmission(
				guestAdmissionInput(currentFixture, {
					idempotencyKey: "guest-current-promotion",
				}),
			),
		).resolves.toMatchObject({ stage: "WAITING" });

		const diagnostics = await getAdminMediaDiagnostics(client, {
			guestEnvironmentEnabled: true,
			guestPromotionPeriod: "promotion-current",
			guestRiskBudgetMicros: 350_000n,
		});
		expect(diagnostics.guest.watermark.failed).toBe(0);
		expect(diagnostics.guest.admission.deniedByReason).toEqual([]);
		expect(diagnostics.guest.admission.accepted).toBe(1);
		expect(diagnostics.guest.risk).toEqual({ utilizationPercent: 5.71, state: "OK" });
	});

	it("admits uncapped spend past the old ceiling and reserves each idempotent request once", async () => {
		const fixture = await createGuestFixture("unlimited-spend");
		const bucket = await client.guestRiskBudgetBucket.create({
			data: {
				promotionPeriod: fixture.promotionPeriod,
				subjectHash: "global",
				hardLimitMicros: null,
				consumedMicros: 10_000_000n,
				expiresAt: fixture.validUntil,
			},
		});
		const input = guestAdmissionInput(fixture, {
			idempotencyKey: "unlimited-spend",
			riskBudgetMicros: null,
		});
		const first = await createGuestAdmission(input);
		expect(first.projectedDispatchAt).toEqual(fixture.now);
		expect((await createGuestAdmission(input)).jobId).toBe(first.jobId);
		expect(
			await client.guestRiskBudgetBucket.findUniqueOrThrow({ where: { id: bucket.id } }),
		).toMatchObject({
			hardLimitMicros: null,
			consumedMicros: 10_000_000n,
			reservedMicros: 20_000n,
		});
		const diagnostics = await getAdminMediaDiagnostics(client, {
			guestEnvironmentEnabled: true,
			guestPromotionPeriod: fixture.promotionPeriod,
			guestRiskBudgetMicros: null,
		});
		expect(diagnostics.guest.risk).toEqual({ utilizationPercent: null, state: "UNLIMITED" });
		expect(diagnostics.guest.controls.automaticClosureReasons).not.toContain("RISK_BUDGET");
	});

	it("creates uncapped accounting for a new promotion without a numeric sentinel", async () => {
		const fixture = await createGuestFixture("unlimited-new");
		await createGuestAdmission(
			guestAdmissionInput(fixture, { idempotencyKey: "unlimited-new", riskBudgetMicros: null }),
		);
		expect(
			await client.guestRiskBudgetBucket.findUniqueOrThrow({
				where: {
					promotionPeriod_subjectHash: {
						promotionPeriod: fixture.promotionPeriod,
						subjectHash: "global",
					},
				},
			}),
		).toMatchObject({ hardLimitMicros: null, reservedMicros: 20_000n, consumedMicros: 0n });
	});

	it.each(["stored", "configured"] as const)(
		"retains a %s finite cap until both budget controls are uncapped",
		async (source) => {
			const fixture = await createGuestFixture(`unlimited-mixed-${source}`);
			await client.guestRiskBudgetBucket.create({
				data: {
					promotionPeriod: fixture.promotionPeriod,
					subjectHash: "global",
					hardLimitMicros: source === "stored" ? 200_000n : null,
					consumedMicros: 180_000n,
					expiresAt: fixture.validUntil,
				},
			});
			await expect(
				createGuestAdmission(
					guestAdmissionInput(fixture, {
						idempotencyKey: `unlimited-mixed-${source}`,
						riskBudgetMicros: source === "configured" ? 200_000n : null,
					}),
				),
			).rejects.toThrow("GUEST_RISK_CAPACITY");
			await expect(countGuestBusinessGraph(fixture.ownerId)).resolves.toEqual(
				emptyGuestBusinessGraph(),
			);
		},
	);

	it("doubles the queue estimate at 75 percent risk and rejects at 90 percent", async () => {
		const fixtureNow = new Date();
		const slowFixture = await createGuestFixture("risk-slow", fixtureNow, "promotion-slow");
		await client.guestRiskBudgetBucket.create({
			data: {
				promotionPeriod: slowFixture.promotionPeriod,
				subjectHash: "global",
				reservedMicros: 262_500n,
				hardLimitMicros: 350_000n,
				expiresAt: slowFixture.validUntil,
			},
		});
		const slow = await createGuestAdmission(
			guestAdmissionInput(slowFixture, { idempotencyKey: "guest-risk-slow" }),
		);
		expect(slow.projectedDispatchAt).toEqual(new Date(slowFixture.now.getTime() + 120_000));
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: slow.jobId } }),
		).resolves.toMatchObject({ status: "DISPATCH_QUEUED", dispatchEligibleAt: null });

		const closedFixture = await createGuestFixture("risk-closed", fixtureNow, "promotion-closed");
		await client.guestRiskBudgetBucket.create({
			data: {
				promotionPeriod: closedFixture.promotionPeriod,
				subjectHash: "global",
				reservedMicros: 315_000n,
				hardLimitMicros: 350_000n,
				expiresAt: closedFixture.validUntil,
			},
		});
		await expect(
			createGuestAdmission(
				guestAdmissionInput(closedFixture, { idempotencyKey: "guest-risk-closed" }),
			),
		).rejects.toThrow("GUEST_RISK_CAPACITY");
	});

	it("aggregates global-rate denials after the business transaction rolls back", async () => {
		const evidenceTtlMs = 17 * 24 * 60 * 60_000;
		const now = guestAdmissionTestTime(5);
		const first = await createGuestFixture("rate-first", now);
		await createGuestAdmission(
			guestAdmissionInput(first, {
				idempotencyKey: "guest-rate-first",
				maximumGlobalRequestsPerMinute: 1,
				abuseEvidenceTtlMs: evidenceTtlMs,
			}),
		);
		const denied = await createGuestFixture("rate-denied", now);
		const input = guestAdmissionInput(denied, {
			idempotencyKey: "guest-rate-denied",
			maximumGlobalRequestsPerMinute: 1,
			abuseEvidenceTtlMs: evidenceTtlMs,
		});

		await expect(createGuestAdmission(input)).rejects.toThrow("GUEST_GLOBAL_RATE_LIMIT");
		await expect(createGuestAdmission(input)).rejects.toThrow("GUEST_GLOBAL_RATE_LIMIT");
		await expect(
			client.guestAbuseBucket.aggregate({
				where: { scope: `guest-denial:${denied.promotionPeriod}:GLOBAL_RATE_LIMIT` },
				_sum: { rejectionCount: true },
			}),
		).resolves.toMatchObject({ _sum: { rejectionCount: 2n } });
		await expect(
			client.guestAbuseBucket.findUniqueOrThrow({
				where: {
					scope_subjectHash_windowStart: {
						scope: `guest-denial:${denied.promotionPeriod}:GLOBAL_RATE_LIMIT`,
						subjectHash: input.denialSubjectHash,
						windowStart: new Date(Math.floor(input.now.getTime() / 86_400_000) * 86_400_000),
					},
				},
			}),
		).resolves.toMatchObject({
			expiresAt: new Date(input.now.getTime() + evidenceTtlMs),
		});
	});

	it("aggregates concurrent daily denial counts without sliding retention or mixing owners", async () => {
		const now = new Date("2026-09-12T03:00:00.000Z");
		const input = {
			promotionPeriod: "denial-window-control",
			reason: "RISK_CAPACITY" as const,
			subjectHash: hashFixture("stable-owner-a"),
			now,
			evidenceTtlMs: 30 * 24 * 60 * 60_000,
		};
		await recordGuestAdmissionDenial(input, client);
		await concurrentBarrier(8, () =>
			recordGuestAdmissionDenial(
				{
					...input,
					now: new Date(now.getTime() + 60 * 60_000),
				},
				client,
			),
		);
		const row = await client.guestAbuseBucket.findFirstOrThrow({
			where: {
				scope: `guest-denial:${input.promotionPeriod}:RISK_CAPACITY`,
			},
		});
		expect(row).toMatchObject({
			rejectionCount: 9n,
			windowStart: new Date("2026-09-12T00:00:00.000Z"),
			windowEnd: new Date("2026-09-13T00:00:00.000Z"),
			expiresAt: new Date(now.getTime() + input.evidenceTtlMs),
		});
		await recordGuestAdmissionDenial(
			{ ...input, now: new Date(now.getTime() + 86_400_000) },
			client,
		);
		await recordGuestAdmissionDenial(
			{ ...input, subjectHash: hashFixture("stable-owner-b") },
			client,
		);
		await expect(client.guestAbuseBucket.count()).resolves.toBe(3);
	});

	it("aggregates post-transaction denials despite rotating idempotency fingerprints", async () => {
		const accepted = await createGuestFixture("denial-capacity");
		await createGuestAdmission(
			guestAdmissionInput(accepted, {
				idempotencyKey: "denial-capacity-control",
				riskBudgetMicros: 30_000n,
			}),
		);
		const fixture = await createGuestFixture("denial-cardinality");
		for (let index = 0; index < 8; index++) {
			await expect(
				createGuestAdmission(
					guestAdmissionInput(fixture, {
						idempotencyKey: `denied-${index}`,
						riskBudgetMicros: 30_000n,
					}),
				),
			).rejects.toThrow("GUEST_RISK_CAPACITY");
		}
		const denials = await client.guestAbuseBucket.findMany({
			where: { scope: `guest-denial:${fixture.promotionPeriod}:RISK_CAPACITY` },
		});
		expect(denials).toHaveLength(1);
		expect(denials[0]?.rejectionCount).toBe(8n);
		await expect(countGuestBusinessGraph(fixture.ownerId)).resolves.toEqual(
			emptyGuestBusinessGraph(),
		);
	});

	it("isolates generation IP and subnet evidence by promotion while sharing global capacity", async () => {
		const now = guestAdmissionTestTime(10);
		const sharedIpHash = hashFixture("promotion-isolation-ip");
		const sharedSubnetHash = hashFixture("promotion-isolation-subnet");
		const first = await createGuestFixture("promotion-isolation-a", now, "promotion-a");
		const second = await createGuestFixture("promotion-isolation-b", now, "promotion-b");
		const limits = {
			maximumGlobalRequestsPerMinute: 2,
			maximumGlobalRequestsPerHour: 2,
		};

		await expect(
			createGuestAdmission(
				guestAdmissionInput(first, {
					idempotencyKey: "guest-promotion-isolation-a",
					ipHash: sharedIpHash,
					subnetHash: sharedSubnetHash,
					...limits,
				}),
			),
		).resolves.toMatchObject({ stage: "WAITING" });
		await expect(
			createGuestAdmission(
				guestAdmissionInput(second, {
					idempotencyKey: "guest-promotion-isolation-b",
					ipHash: sharedIpHash,
					subnetHash: sharedSubnetHash,
					...limits,
				}),
			),
		).resolves.toMatchObject({ stage: "WAITING" });

		const scopes = await client.guestAbuseBucket.findMany({
			where: { subjectHash: { in: [sharedIpHash, sharedSubnetHash, "global"] } },
			select: { scope: true, subjectHash: true, requestCount: true },
		});
		expect(scopes.some(({ scope }) => scope === "guest-generate:global:day")).toBe(false);
		expect(scopes).toEqual(
			expect.arrayContaining([
				{
					scope: "guest-generate:global:minute",
					subjectHash: "global",
					requestCount: 2n,
				},
				{
					scope: "guest-generate:global:hour",
					subjectHash: "global",
					requestCount: 2n,
				},
			]),
		);
	});

	it("keeps generation global capacity cross-promotion without leaking a rejected graph", async () => {
		const now = guestAdmissionTestTime(20);
		const first = await createGuestFixture("global-capacity-a", now, "global-promotion-a");
		const rejected = await createGuestFixture("global-capacity-b", now, "global-promotion-b");

		await createGuestAdmission(
			guestAdmissionInput(first, {
				idempotencyKey: "guest-global-capacity-a",
				maximumGlobalRequestsPerMinute: 1,
			}),
		);
		await expect(
			createGuestAdmission(
				guestAdmissionInput(rejected, {
					idempotencyKey: "guest-global-capacity-b",
					maximumGlobalRequestsPerMinute: 1,
				}),
			),
		).rejects.toThrow("GUEST_GLOBAL_RATE_LIMIT");

		await expect(countGuestBusinessGraph(rejected.ownerId)).resolves.toEqual({
			trials: 0,
			quotes: 0,
			accounts: 0,
			lots: 0,
			ledgers: 0,
			reservations: 0,
			jobs: 0,
			outbox: 0,
			attempts: 0,
		});
		await expect(
			client.guestAbuseBucket.findFirst({
				where: { scope: "guest-generate:global:minute", subjectHash: "global" },
				select: { requestCount: true },
			}),
		).resolves.toEqual({ requestCount: 1n });
	});

	it("reserves only the available campaign budget under independent concurrent admissions", async () => {
		const now = guestAdmissionTestTime(25);
		const promotion = "concurrent-risk";
		const fixtures = await Promise.all(
			Array.from({ length: 8 }, (_, index) => createGuestFixture(`risk-${index}`, now, promotion)),
		);
		const outcomes = await concurrentSettledBarrier(
			fixtures.map(
				(fixture, index) => () =>
					createGuestAdmission(
						guestAdmissionInput(fixture, {
							idempotencyKey: `guest-risk-concurrent-${index}`,
							riskBudgetMicros: 50_000n,
						}),
					),
			),
		);
		const winners = outcomes.filter((result) => result.status === "fulfilled");
		// Two 20k holds fit below the 45k cutoff. A third must roll back completely.
		expect(winners).toHaveLength(2);
		for (const [index, outcome] of outcomes.entries()) {
			if (outcome.status === "fulfilled") continue;
			expect(outcome.reason).toMatchObject({ message: "GUEST_RISK_CAPACITY" });
			await expect(countGuestBusinessGraph(fixtures[index]!.ownerId)).resolves.toEqual(
				emptyGuestBusinessGraph(),
			);
		}
		await expect(
			client.guestRiskBudgetBucket.findFirst({
				where: { promotionPeriod: promotion, subjectHash: "global" },
			}),
		).resolves.toMatchObject({ reservedMicros: 40_000n, consumedMicros: 0n });
	});

	it("admits exactly N concurrent global requests across promotions", async () => {
		const now = guestAdmissionTestTime(25);
		const fixtures = await Promise.all(
			Array.from({ length: 8 }, (_, index) =>
				createGuestFixture(`global-concurrent-${index}`, now, `global-concurrent-${index}`),
			),
		);
		const results = await concurrentSettledBarrier(
			fixtures.map(
				(fixture, index) => () =>
					createGuestAdmission(
						guestAdmissionInput(fixture, {
							idempotencyKey: `guest-global-concurrent-${index}`,
							maximumGlobalRequestsPerMinute: 2,
						}),
					),
			),
		);

		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
		expect(results.filter((result) => result.status === "rejected")).toHaveLength(6);
		for (const [index, result] of results.entries()) {
			if (result.status === "fulfilled") continue;
			expect(result.reason).toEqual(
				expect.objectContaining({ message: "GUEST_GLOBAL_RATE_LIMIT" }),
			);
			await expect(countGuestBusinessGraph(fixtures[index]!.ownerId)).resolves.toEqual(
				emptyGuestBusinessGraph(),
			);
		}
		await expect(
			client.guestAbuseBucket.findFirst({
				where: { scope: "guest-generate:global:minute", subjectHash: "global" },
				select: { requestCount: true },
			}),
		).resolves.toEqual({ requestCount: 2n });
	});

	it("returns one stable domain rejection for concurrent admissions sharing a session", async () => {
		const now = guestAdmissionTestTime(30);
		const promotionPeriod = "shared-session-promotion";
		const sharedSessionHash = hashFixture("shared-session");
		const fixtures = await Promise.all([
			createGuestFixture("shared-session-a", now, promotionPeriod),
			createGuestFixture("shared-session-b", now, promotionPeriod),
		]);
		const results = await concurrentSettledBarrier(
			fixtures.map(
				(fixture, index) => () =>
					createGuestAdmission(
						guestAdmissionInput(fixture, {
							idempotencyKey: `guest-shared-session-${index}`,
							sourceSessionHash: sharedSessionHash,
							browserSubjectHash: sharedSessionHash,
						}),
					),
			),
		);

		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const rejected = results.find((result) => result.status === "rejected");
		expect(rejected).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: "GUEST_TRIAL_UNAVAILABLE" }),
		});
		await expect(
			client.guestMediaTrial.count({
				where: { promotionPeriod, sourceSessionHash: sharedSessionHash },
			}),
		).resolves.toBe(1);
		await expect(
			client.generationAttempt.count({ where: { job: { guestTrial: { promotionPeriod } } } }),
		).resolves.toBe(0);
		const rejectedIndex = results.findIndex((result) => result.status === "rejected");
		await expect(countGuestBusinessGraph(fixtures[rejectedIndex]!.ownerId)).resolves.toEqual(
			emptyGuestBusinessGraph(),
		);
	});

	it("enforces the production device-accepted invariant before a second active device graph", async () => {
		const promotionPeriod = `device-accepted-${randomUUID()}`;
		const sharedDeviceHash = hashFixture("device-accepted-shared");
		const first = await createGuestFixture("device-accepted-first", undefined, promotionPeriod);
		const rejected = await createGuestFixture(
			"device-accepted-rejected",
			undefined,
			promotionPeriod,
		);

		await createGuestAdmission(
			guestAdmissionInput(first, {
				idempotencyKey: "guest-device-accepted-first",
				browserSubjectHash: sharedDeviceHash,
				deviceHash: sharedDeviceHash,
			}),
		);
		await expect(
			createGuestAdmission(
				guestAdmissionInput(rejected, {
					idempotencyKey: "guest-device-accepted-rejected",
					browserSubjectHash: sharedDeviceHash,
					deviceHash: sharedDeviceHash,
				}),
			),
		).rejects.toThrow("GUEST_TRIAL_UNAVAILABLE");
		await expect(countGuestBusinessGraph(rejected.ownerId)).resolves.toEqual(
			emptyGuestBusinessGraph(),
		);
	});

	it("does not use a client device hash as the lifetime browser identity", async () => {
		const promotionPeriod = `device-active-${randomUUID()}`;
		const sharedDeviceHash = hashFixture("device-active-shared");
		const first = await createGuestFixture("device-active-first", undefined, promotionPeriod);
		const rejected = await createGuestFixture("device-active-rejected", undefined, promotionPeriod);
		const targetedLimits = {
			deviceHash: sharedDeviceHash,
		};

		await createGuestAdmission(
			guestAdmissionInput(first, {
				idempotencyKey: "guest-device-active-first",
				...targetedLimits,
			}),
		);
		await expect(
			createGuestAdmission(
				guestAdmissionInput(rejected, {
					idempotencyKey: "guest-device-active-rejected",
					...targetedLimits,
				}),
			),
		).resolves.toMatchObject({ stage: "WAITING" });
		await expect(countGuestBusinessGraph(rejected.ownerId)).resolves.toMatchObject({
			trials: 1,
			jobs: 1,
			reservations: 1,
			outbox: 1,
		});
		expect(
			await client.guestMediaTrial.count({
				where: { promotionPeriod, deviceHash: sharedDeviceHash },
			}),
		).toBe(2);
	});

	it("allows independent active guests from the same network despite retired network limits", async () => {
		const promotionPeriod = `ip-active-${randomUUID()}`;
		const sharedIpHash = hashFixture("ip-active-shared");
		const sharedSubnetHash = hashFixture("subnet-active-shared");
		for (const index of [0, 1, 2]) {
			const fixture = await createGuestFixture(`ip-active-${index}`, undefined, promotionPeriod);
			await expect(
				createGuestAdmission(
					guestAdmissionInput(fixture, {
						idempotencyKey: `guest-ip-active-${index}`,
						ipHash: sharedIpHash,
						subnetHash: sharedSubnetHash,
					}),
				),
			).resolves.toMatchObject({ stage: "WAITING" });
		}
		await expect(client.guestMediaTrial.count({ where: { promotionPeriod } })).resolves.toBe(3);
	});

	it("admits requests beyond the retired 600-second estimate and makes every request immediately eligible", async () => {
		const now = guestAdmissionTestTime(60);
		const promotionPeriod = `queue-age-${randomUUID()}`;
		for (let index = 0; index < 12; index++) {
			const fixture = await createGuestFixture(`queue-age-${index}`, now, promotionPeriod);
			const admitted = await createGuestAdmission(
				guestAdmissionInput(fixture, {
					idempotencyKey: `guest-queue-age-${index}`,
					queueCapacity: 1,
				}),
			);
			if (index === 11)
				expect(admitted.projectedDispatchAt).toEqual(new Date(now.getTime() + 660_000));
			await expect(
				client.generationJob.findUniqueOrThrow({ where: { id: admitted.jobId } }),
			).resolves.toMatchObject({ status: "DISPATCH_QUEUED", dispatchEligibleAt: null });
			await expect(
				client.outboxEvent.findFirstOrThrow({
					where: { aggregateId: admitted.jobId, eventType: "GENERATION_DISPATCH" },
				}),
			).resolves.toMatchObject({
				status: "PENDING",
				payload: { jobId: admitted.jobId, version: 0 },
			});
		}
		expect(await client.guestMediaTrial.count({ where: { promotionPeriod } })).toBe(12);
	}, 30_000);

	it("admits 32 independent guests beyond retired depth 25 without executing provider work", async () => {
		const now = guestAdmissionTestTime(80);
		const promotionPeriod = `queue-depth-${randomUUID()}`;
		const fixtures = await Promise.all(
			Array.from({ length: 32 }, (_, index) =>
				createGuestFixture(`queue-depth-${index}`, now, promotionPeriod),
			),
		);
		const outcomes = await concurrentSettledBarrier(
			fixtures.map(
				(fixture, index) => () =>
					createGuestAdmission(
						guestAdmissionInput(fixture, {
							idempotencyKey: `guest-queue-depth-${index}`,
							queueCapacity: 1,
							maximumGlobalRequestsPerMinute: 1000,
							maximumGlobalRequestsPerHour: 1000,
							riskBudgetMicros: null,
						}),
					),
			),
		);
		expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(32);
		expect(await client.guestMediaTrial.count({ where: { promotionPeriod } })).toBe(32);
		expect(
			await client.generationJob.count({
				where: {
					ownerId: { in: fixtures.map((fixture) => fixture.ownerId) },
					status: "DISPATCH_QUEUED",
					dispatchEligibleAt: null,
				},
			}),
		).toBe(32);
		expect(
			await client.creditReservation.count({
				where: {
					job: { ownerId: { in: fixtures.map((fixture) => fixture.ownerId) } },
					status: "ACTIVE",
				},
			}),
		).toBe(32);
		expect(
			await client.generationAttempt.count({
				where: { job: { ownerId: { in: fixtures.map((fixture) => fixture.ownerId) } } },
			}),
		).toBe(0);
	}, 30_000);

	it.each([
		["global hourly", "maximumGlobalRequestsPerHour", 30, "GUEST_GLOBAL_RATE_LIMIT", null],
	] as const)(
		"enforces the literal %s limit at N plus one with no rejected business graph",
		async (_label, limitName, limit, expectedCode, sharedField) => {
			const now = guestAdmissionTestTime(100);
			const promotionPeriod = `promotion-${limitName}-${randomUUID()}`;
			const sharedHash = hashFixture(`shared:${limitName}`);
			const isolationOverrides = {
				maximumGlobalRequestsPerMinute: limit + 1,
				queueCapacity: limit + 1,
				riskBudgetMicros: BigInt(limit + 1) * 35_000n,
				[limitName]: limit,
			};
			for (let index = 0; index < limit; index += 1) {
				const fixture = await createGuestFixture(
					`limit-${limitName}-${index}`,
					now,
					promotionPeriod,
				);
				await expect(
					createGuestAdmission(
						guestAdmissionInput(fixture, {
							idempotencyKey: `guest-${limitName}-${index}`,
							...isolationOverrides,
							...(sharedField ? { [sharedField]: sharedHash } : {}),
						}),
					),
				).resolves.toMatchObject({ stage: "WAITING" });
			}
			const rejected = await createGuestFixture(
				`limit-${limitName}-rejected`,
				now,
				promotionPeriod,
			);
			const rejectedInput = guestAdmissionInput(rejected, {
				idempotencyKey: `guest-${limitName}-rejected`,
				...isolationOverrides,
				...(sharedField ? { [sharedField]: sharedHash } : {}),
			});

			await expect(createGuestAdmission(rejectedInput)).rejects.toThrow(expectedCode);
			await expect(countGuestBusinessGraph(rejected.ownerId)).resolves.toEqual(
				emptyGuestBusinessGraph(),
			);
			await expect(client.guestMediaTrial.count({ where: { promotionPeriod } })).resolves.toBe(
				limit,
			);
		},
		120_000,
	);

	it("projects admission in capacity waves instead of multiplying every queued job", async () => {
		for (const label of ["wave-a", "wave-b", "wave-c"]) {
			const queued = await createGuestFixture(label);
			await createGuestAdmission(
				guestAdmissionInput(queued, {
					idempotencyKey: `guest-${label}`,
					queueCapacity: 2,
				}),
			);
		}
		const fixture = await createGuestFixture("wave-target");
		const result = await createGuestAdmission(
			guestAdmissionInput(fixture, {
				idempotencyKey: "guest-wave-target",
				queueCapacity: 2,
			}),
		);

		expect(result.projectedDispatchAt).toEqual(new Date(fixture.now.getTime() + 2 * 60_000));
		expect(result.estimateExpiresAt).toEqual(new Date(fixture.now.getTime() + 3 * 60_000));
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: result.jobId } }),
		).resolves.toMatchObject({ status: "DISPATCH_QUEUED", dispatchEligibleAt: null });
		await expect(
			client.outboxEvent.findFirstOrThrow({
				where: { aggregateId: result.jobId, eventType: "GENERATION_DISPATCH" },
			}),
		).resolves.toMatchObject({ status: "PENDING", payload: { jobId: result.jobId, version: 0 } });
	});

	it("omits immutable input on guest refresh without weakening owner and grant checks", async () => {
		const fixture = await createGuestFixture("status-refresh");
		const input = guestAdmissionInput(fixture, { idempotencyKey: "guest-status-refresh" });
		const { jobId } = await createGuestAdmission(input);
		const initial = {
			jobId,
			ownerId: fixture.ownerId,
			now: fixture.now,
			verification: input.assetModeration,
		};
		const first = await getGuestJobSnapshot(initial, client);
		expect(first?.inputPrompt).toBe(input.quote.inputSnapshot.prompt);
		const refresh = { ...initial, knownInput: true as const };
		const next = await getGuestJobSnapshot(refresh, client);
		expect(next).not.toHaveProperty("inputPrompt");
		expect(next).not.toHaveProperty("versionSelection");
		expect({
			...next,
			inputPrompt: first?.inputPrompt,
			versionSelection: first?.versionSelection,
		}).toEqual(first);
		expect(await getGuestJobSnapshot({ ...refresh, ownerId: randomUUID() }, client)).toBeNull();
		expect(
			await getGuestJobSnapshot(
				{
					jobId,
					now: fixture.now,
					knownInput: true,
					verification: input.assetModeration,
					registeredUserId: fixture.ownerId,
				},
				client,
			),
		).toBeNull();
	});

	it("only probes early delivery for the active signed guest attempt", async () => {
		const fixture = await createGuestFixture("direct-review");
		const input = guestAdmissionInput(fixture, { idempotencyKey: "guest-direct-review" });
		const { jobId } = await createGuestAdmission(input);
		const read = async () =>
			(
				await getGuestJobSnapshot(
					{
						ownerId: fixture.ownerId,
						jobId,
						now: fixture.now,
						verification: input.assetModeration,
					},
					client,
				)
			)?.directReview;
		const status = (
			status: "SUBMITTING" | "PROVIDER_RUNNING" | "FINALIZING" | "NEEDS_RECONCILIATION",
		) => client.generationJob.update({ where: { id: jobId }, data: { status } });
		const data = {
			jobId,
			provider: "kie",
			providerModelId: "test",
			requestSnapshot: { directOutputReview: true },
			status: "RUNNING" as const,
		};
		const attempt = await client.generationAttempt.create({ data: { ...data, attemptNumber: 1 } });
		expect(await read()).toBeUndefined();
		await status("SUBMITTING");
		expect(await read()).toBeUndefined();
		await status("PROVIDER_RUNNING");
		expect(await read()).toBeUndefined();
		await client.generationAttempt.update({
			where: { id: attempt.id },
			data: { providerTaskId: randomUUID() },
		});
		expect(await read()).toBe(true);
		await status("NEEDS_RECONCILIATION");
		expect(await read()).toBeUndefined();
		await status("FINALIZING");
		expect(await read()).toBe(true);
		await client.generationAttempt.create({
			data: { ...data, attemptNumber: 2, providerTaskId: randomUUID(), requestSnapshot: {} },
		});
		expect(await read()).toBeUndefined();
	});

	it("does not release or replace a guest attempt without a confirmed provider task", async () => {
		const fixture = await createGuestFixture("attempt-fence");
		const { jobId, trialId } = await createGuestAdmission(
			guestAdmissionInput(fixture, { idempotencyKey: "attempt-fence" }),
		);
		await client.generationAttempt.create({
			data: {
				jobId,
				attemptNumber: 1,
				provider: "test",
				providerModelId: "test",
				requestSnapshot: { submissionPhase: "pre_send" },
				status: "SUBMISSION_UNCERTAIN",
				uncertainSubmission: true,
			},
		});
		await expect(
			client.$transaction((tx) => expireGuestJobBeforeProvider({ jobId, now: fixture.now }, tx)),
		).resolves.toEqual({ outcome: "SKIPPED" });
		expect(await client.creditReservation.findUniqueOrThrow({ where: { jobId } })).toMatchObject({
			status: "ACTIVE",
			releasedAmount: 0n,
		});
		expect(
			await client.guestMediaTrial.findUniqueOrThrow({ where: { id: trialId } }),
		).toMatchObject({ currentJobId: jobId, riskState: "HELD", replacementCount: 0 });
	});

	it("rolls back expiry when the campaign hold is missing, then releases exactly once under contention", async () => {
		const fixture = await createGuestFixture("expiry-hold");
		const { jobId, trialId } = await createGuestAdmission(
			guestAdmissionInput(fixture, { idempotencyKey: "expiry-hold" }),
		);
		const expire = () =>
			client.$transaction((tx) =>
				expireGuestJobBeforeProvider({ jobId, now: fixture.now, createReplacement: false }, tx),
			);
		const where = { promotionPeriod: fixture.promotionPeriod, subjectHash: "global" };
		await client.guestRiskBudgetBucket.updateMany({ where, data: { reservedMicros: 0n } });
		await expect(expire()).rejects.toThrow("GUEST_RISK_RESERVATION_UNAVAILABLE");
		expect(await client.creditReservation.findUniqueOrThrow({ where: { jobId } })).toMatchObject({
			status: "ACTIVE",
			releasedAmount: 0n,
		});
		expect(await client.generationJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
			status: "DISPATCH_QUEUED",
		});
		await client.guestRiskBudgetBucket.updateMany({ where, data: { reservedMicros: 20_000n } });
		expect(await Promise.all([expire(), expire()])).toEqual(
			expect.arrayContaining([{ outcome: "EXPIRED", jobId }, { outcome: "SKIPPED" }]),
		);
		expect(
			await client.guestMediaTrial.findUniqueOrThrow({ where: { id: trialId } }),
		).toMatchObject({ currentJobId: null, riskState: "RELEASED", replacementCount: 0 });
		expect(await client.creditReservation.findUniqueOrThrow({ where: { jobId } })).toMatchObject({
			status: "RELEASED",
			releasedAmount: 5n,
		});
		expect(await client.guestTrialEntitlement.count({ where: { trialId } })).toBe(2);
		expect(await client.generationJob.count({ where: { ownerId: fixture.ownerId } })).toBe(1);
	});

	it("reprojects a pre-provider replacement from remaining queue capacity", async () => {
		const queued = await createGuestFixture("replacement-blocker");
		await createGuestAdmission(
			guestAdmissionInput(queued, { idempotencyKey: "guest-replacement-blocker" }),
		);
		const fixture = await createGuestFixture("replacement-target");
		const original = await createGuestAdmission(
			guestAdmissionInput(fixture, { idempotencyKey: "guest-replacement-target" }),
		);
		const replacementNow = new Date(fixture.now.getTime() + 10_000);

		const expired = await client.$transaction((tx) =>
			expireGuestJobBeforeProvider({ jobId: original.jobId, now: replacementNow }, tx),
		);
		if (expired.outcome !== "EXPIRED" || !expired.replacementJobId) {
			throw new Error("Expected one bounded guest replacement");
		}
		const [trial, replacement, event] = await Promise.all([
			client.guestMediaTrial.findUniqueOrThrow({ where: { id: original.trialId } }),
			client.generationJob.findUniqueOrThrow({ where: { id: expired.replacementJobId } }),
			client.outboxEvent.findFirstOrThrow({
				where: {
					aggregateId: expired.replacementJobId,
					eventType: "GENERATION_DISPATCH",
				},
			}),
		]);
		const projectedDispatchAt = new Date(replacementNow.getTime() + 60_000);
		expect(trial).toMatchObject({
			projectedDispatchAt,
			estimateExpiresAt: new Date(replacementNow.getTime() + 2 * 60_000),
		});
		const source = await client.generationJob.findUniqueOrThrow({ where: { id: original.jobId } });
		expect(replacement).toMatchObject({
			status: "DISPATCH_QUEUED",
			dispatchEligibleAt: null,
			inputSnapshot: source.inputSnapshot,
			pricingSnapshot: source.pricingSnapshot,
			creditsReserved: source.creditsReserved,
		});
		expect(await client.generationJobAsset.findMany({ where: { jobId: replacement.id } })).toEqual([
			expect.objectContaining({
				assetId: fixture.assetId,
				assetChecksum: fixture.checksum,
				role: "INPUT",
				position: 0,
			}),
		]);
		expect(
			await client.generationQuote.findUniqueOrThrow({ where: { id: replacement.quoteId } }),
		).toMatchObject({
			inputSnapshot: source.inputSnapshot,
			pricingSnapshot: source.pricingSnapshot,
			moderationDecision: "ALLOW",
			expiresAt: trial.expiresAt,
		});
		expect(event).toMatchObject({
			status: "PENDING",
			payload: { jobId: replacement.id, version: replacement.version },
		});
	});

	it("replaces a pre-provider job while its real expiry is still live despite an overlong display estimate", async () => {
		const queued = await createGuestFixture("replacement-expiry-blocker");
		await createGuestAdmission(
			guestAdmissionInput(queued, { idempotencyKey: "guest-replacement-expiry-blocker" }),
		);
		const fixture = await createGuestFixture("replacement-expiry-target");
		const original = await createGuestAdmission(
			guestAdmissionInput(fixture, { idempotencyKey: "guest-replacement-expiry-target" }),
		);
		const replacementNow = new Date(fixture.now.getTime() + 10_000);
		const nearExpiry = new Date(replacementNow.getTime() + 30_000);
		await client.guestMediaTrial.update({
			where: { id: original.trialId },
			data: {
				projectedDispatchAt: replacementNow,
				estimateExpiresAt: nearExpiry,
				expiresAt: nearExpiry,
			},
		});

		await expect(
			client.$transaction((tx) =>
				expireGuestJobBeforeProvider(
					{ jobId: original.jobId, now: replacementNow, serviceTimeMs: 60_000 },
					tx,
				),
			),
		).resolves.toMatchObject({
			outcome: "EXPIRED",
			jobId: original.jobId,
			replacementJobId: expect.any(String),
		});
		const [trial, job, reservation, riskBudget, jobCount, attemptCount] = await Promise.all([
			client.guestMediaTrial.findUniqueOrThrow({ where: { id: original.trialId } }),
			client.generationJob.findUniqueOrThrow({ where: { id: original.jobId } }),
			client.creditReservation.findUniqueOrThrow({ where: { jobId: original.jobId } }),
			client.guestRiskBudgetBucket.findUniqueOrThrow({
				where: {
					promotionPeriod_subjectHash: {
						promotionPeriod: fixture.promotionPeriod,
						subjectHash: "global",
					},
				},
			}),
			client.generationJob.count({ where: { ownerId: fixture.ownerId } }),
			client.generationAttempt.count({ where: { job: { ownerId: fixture.ownerId } } }),
		]);
		expect(trial).toMatchObject({
			currentJobId: expect.any(String),
			eligibility: "IN_FLIGHT",
			replacementCount: 1,
			riskState: "HELD",
			projectedDispatchAt: replacementNow,
			estimateExpiresAt: nearExpiry,
			expiresAt: nearExpiry,
			terminalAt: null,
		});
		expect(job).toMatchObject({
			status: "FAILED",
			failureCode: "GUEST_QUEUE_EXPIRED",
			terminalAt: replacementNow,
		});
		expect(reservation).toMatchObject({ status: "RELEASED", releasedAmount: 5n });
		// The blocker and replacement each retain their trial's existing risk hold.
		expect(riskBudget).toMatchObject({ reservedMicros: 40_000n });
		expect(jobCount).toBe(2);
		expect(attemptCount).toBe(0);
		await expect(
			client.generationJob.findUniqueOrThrow({ where: { id: trial.currentJobId! } }),
		).resolves.toMatchObject({ status: "DISPATCH_QUEUED", dispatchEligibleAt: null });
		await expect(
			client.creditReservation.count({
				where: { job: { ownerId: fixture.ownerId }, status: "ACTIVE" },
			}),
		).resolves.toBe(1);
	});

	it.each([
		["catalog version", { catalogVersion: "catalog-v2" }],
		["pricing version", { pricingVersion: "pricing-v2" }],
		["sponsor credits", { credits: 6n }],
		["maximum route cost", { costMicros: 4500n }],
		["route graph", { pricingSnapshot: { routeGraph: { graphFingerprint: "changed-at-commit" } } }],
	] as const)(
		"rolls back the entire graph when canonical %s changes after preflight",
		async (_label, canonicalOverride) => {
			const slug = _label.replaceAll(" ", "-");
			const fixture = await createGuestFixture(`stale-${slug}`);
			const input = guestAdmissionInput(fixture, { idempotencyKey: `guest-stale-${slug}` });
			const resolveCanonicalQuote = () => ({ ...input.quote, ...canonicalOverride });

			await expect(
				createGuestGenerationTransaction(input, client, resolveCanonicalQuote),
			).rejects.toThrow("GUEST_PRICE_CHANGED");
			await expect(
				Promise.all([
					client.guestAbuseBucket.count({ where: { scope: "guest-turnstile-token" } }),
					client.guestMediaTrial.count({ where: { ownerId: fixture.ownerId } }),
					client.generationQuote.count({ where: { ownerId: fixture.ownerId } }),
					client.generationJob.count({ where: { ownerId: fixture.ownerId } }),
					client.creditAccount.count({ where: { ownerId: fixture.ownerId } }),
				]),
			).resolves.toEqual([0, 0, 0, 0, 0]);
		},
	);

	it("extends aggregate risk expiry through the latest staggered hold", async () => {
		const fixtureNow = new Date();
		const firstFixture = await createGuestFixture("risk-expiry-first", fixtureNow);
		const first = await createGuestAdmission(
			guestAdmissionInput(firstFixture, { idempotencyKey: "guest-risk-expiry-first" }),
		);
		const laterFixture = await createGuestFixture(
			"risk-expiry-later",
			new Date(fixtureNow.getTime() + 60 * 60_000),
		);
		const later = await createGuestAdmission(
			guestAdmissionInput(laterFixture, { idempotencyKey: "guest-risk-expiry-later" }),
		);
		const bucket = await client.guestRiskBudgetBucket.findUniqueOrThrow({
			where: {
				promotionPeriod_subjectHash: {
					promotionPeriod: firstFixture.promotionPeriod,
					subjectHash: "global",
				},
			},
		});

		expect(later.resultExpiresAt.getTime()).toBeGreaterThan(first.resultExpiresAt.getTime());
		expect(bucket.expiresAt).toEqual(later.resultExpiresAt);
	});

	it("rechecks Turnstile expiry against the database clock without consuming the token", async () => {
		const fixture = await createGuestFixture("expired-token", new Date(Date.now() - 6 * 60_000));
		const input = guestAdmissionInput(fixture, { idempotencyKey: "expired-turnstile" });
		await expect(createGuestAdmission(input)).rejects.toThrow("TURNSTILE_EXPIRED");
		expect(await client.guestAbuseBucket.count({ where: { scope: "guest-turnstile-token" } })).toBe(
			0,
		);
		await expect(countGuestBusinessGraph(fixture.ownerId)).resolves.toEqual(
			emptyGuestBusinessGraph(),
		);
	});

	it.each(["expired-draft", "newer-denial"] as const)(
		"blocks admission after approval becomes unusable (%s)",
		async (reason) => {
			const fixture = await createGuestFixture(reason);
			if (reason === "expired-draft") {
				await client.generationDraft.update({
					where: { id: fixture.draftId },
					data: { expiresAt: new Date(0) },
				});
			} else {
				await client.assetModerationResult.create({
					data: {
						assetId: fixture.assetId,
						assetChecksum: fixture.checksum,
						verificationGeneration: 2,
						attemptNumber: 1,
						evidenceKind: "INPUT",
						provider: "test",
						providerTaskId: `rejected-${fixture.assetId}`,
						ruleVersion: "media-safety-rule-v1",
						policyVersion: "media-safety-policy-v1",
						status: "REJECTED",
						reasonCode: "POLICY_REJECTED",
						categories: {},
						rawEnvelope: {},
						createdAt: new Date(fixture.now.getTime() - 1),
					},
				});
			}
			await expect(
				createGuestAdmission(guestAdmissionInput(fixture, { idempotencyKey: reason })),
			).rejects.toThrow("GUEST_INPUT_UNAVAILABLE");
			await expect(countGuestBusinessGraph(fixture.ownerId)).resolves.toEqual(
				emptyGuestBusinessGraph(),
			);
		},
	);

	it("rejects a link-fenced draft without creating sponsor or job rows", async () => {
		const fixture = await createGuestFixture("link-fenced");
		await client.guestLinkIntent.create({
			data: {
				claimedDraftId: fixture.draftId,
				anonymousOwnerId: fixture.ownerId,
				promotionPeriod: fixture.promotionPeriod,
				sourceSessionHash: fixture.sourceSessionHash,
				deviceHash: fixture.deviceHash,
				returnPath: "/create",
				state: "LINKING",
				tokenHash: "1".repeat(64),
				idempotencyKey: "link-fenced-intent",
				expiresAt: new Date(fixture.now.getTime() + 15 * 60_000),
			},
		});

		await expect(
			createGuestAdmission(guestAdmissionInput(fixture, { idempotencyKey: "guest-link-fenced" })),
		).rejects.toThrow("GUEST_LINK_IN_PROGRESS");
		await expect(countGuestBusinessGraph(fixture.ownerId)).resolves.toEqual(
			emptyGuestBusinessGraph(),
		);
	});

	it.each([false, true])(
		"exposes a finalizing guest result only with approved watermarked evidence (rejected=%s)",
		async (rejected) => {
			const fixture = await createGuestFixture("early-approved-output");
			const input = guestAdmissionInput(fixture, { idempotencyKey: "guest-early-output" });
			const admitted = await createGuestAdmission(input);
			const assetId = await finalizeGuestAdmissionResultForReplay({
				fixture,
				jobId: admitted.jobId,
				resultExpiresAt: admitted.resultExpiresAt,
				outputVerification: {},
				appendRejectedEvidence: rejected,
			});
			await client.generationJob.update({
				where: { id: admitted.jobId },
				data: { status: "FINALIZING", terminalAt: null },
			});
			const accessInput = {
				ownerId: fixture.ownerId,
				jobId: admitted.jobId,
				assetId,
				now: fixture.now,
				verification: input.assetModeration,
			};
			const snapshot = await getGuestJobSnapshot(accessInput, client);
			expect(snapshot).toMatchObject({
				stage: rejected ? "FINISHING" : "READY",
				approvedResult: rejected ? null : { id: assetId },
			});
			const replay = await createGuestAdmission(input);
			expect(replay).toMatchObject({
				stage: rejected ? "FINISHING" : "READY",
				approvedResult: rejected ? null : { id: assetId },
			});
			const access = (await getGuestJobSnapshot({ ...accessInput, knownInput: true }, client))
				?.approvedResult;
			expect(access?.id ?? null).toBe(rejected ? null : assetId);
			expect(
				await client.generationJob.findUnique({
					where: { id: admitted.jobId },
					select: { status: true },
				}),
			).toEqual({ status: "FINALIZING" });
		},
	);

	it.each([
		["current approved", {}, false, "READY", true] as const,
		["stale provider", { provider: "stale-provider" }, false, "FINISHING", false] as const,
		["stale rule", { ruleVersion: "stale-rule" }, false, "FINISHING", false] as const,
		["stale policy", { policyVersion: "stale-policy" }, false, "FINISHING", false] as const,
		["latest rejected", {}, true, "FINISHING", false] as const,
	])(
		"replays a succeeded admission with %s result evidence",
		async (label, outputVerification, appendRejectedEvidence, expectedStage, expectedReady) => {
			const fixture = await createGuestFixture(`result-replay-${label.replaceAll(" ", "-")}`);
			const input = guestAdmissionInput(fixture, {
				idempotencyKey: `guest-result-replay-${label.replaceAll(" ", "-")}`,
			});
			const admitted = await createGuestAdmission(input);
			const resultAssetId = await finalizeGuestAdmissionResultForReplay({
				fixture,
				jobId: admitted.jobId,
				resultExpiresAt: admitted.resultExpiresAt,
				outputVerification,
				appendRejectedEvidence,
			});

			const replay = await createGuestAdmission(input);

			expect(replay).toMatchObject({
				jobId: admitted.jobId,
				trialId: admitted.trialId,
				stage: expectedStage,
				approvedResult: expectedReady ? { id: resultAssetId } : null,
			});
		},
	);

	async function createGuestFixture(
		label: string,
		now = new Date(),
		promotionPeriod = "launch-2026-08",
		existing?: GuestFixture,
		reviewDeadline?: Date,
	) {
		const suffix = `${label}-${randomUUID()}`;
		const ownerId = existing?.ownerId ?? `guest-${suffix}`;
		const sessionId = existing?.sessionId ?? `session-${suffix}`;
		const sourceSessionHash = existing?.sourceSessionHash ?? hashFixture(`session:${suffix}`);
		const deviceHash = existing?.deviceHash ?? hashFixture(`device:${suffix}`);
		const assetId = `asset-${suffix}`;
		const draftId = `draft-${suffix}`;
		const bootstrapId = `bootstrap-${suffix}`;
		const checksum = hashFixture(`asset:${suffix}`);
		const validUntil = new Date(now.getTime() + 24 * 60 * 60_000);
		if (!existing)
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
		if (!existing)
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
				verificationRuleVersion: "media-safety-rule-v1",
				verificationPolicyVersion: "media-safety-policy-v1",
				verificationValidUntil: reviewDeadline ?? validUntil,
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
				ruleVersion: "media-safety-rule-v1",
				policyVersion: "media-safety-policy-v1",
				status: "APPROVED",
				reasonCode: "ALLOW",
				categories: {},
				rawEnvelope: {},
				validUntil: reviewDeadline ?? validUntil,
				createdAt: now,
			},
		});
		await client.mediaAsset.update({
			where: { id: assetId },
			data: { status: "READY" },
		});
		await client.generationDraft.create({
			data: {
				id: draftId,
				ownerType: "USER",
				ownerId,
				submittedByUserId: ownerId,
				claimTokenHash: hashFixture(`claim:${suffix}`),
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
				id: bootstrapId,
				ownerId,
				promotionPeriod,
				claimHash: hashFixture(`bootstrap-claim:${suffix}`),
				idempotencyKey: `bootstrap-idempotency-${suffix}`,
				claimedDraftId: draftId,
				sourceAssetId: assetId,
				createdAt: now,
				expiresAt: validUntil,
				completedAt: now,
			},
		});
		return {
			assetId,
			bootstrapId,
			checksum,
			deviceHash,
			draftId,
			now,
			ownerId,
			promotionPeriod,
			sessionId,
			sourceSessionHash,
			validUntil,
		};
	}

	async function finalizeGuestAdmissionResultForReplay(input: {
		fixture: GuestFixture;
		jobId: string;
		resultExpiresAt: Date;
		outputVerification: Partial<{
			provider: string;
			ruleVersion: string;
			policyVersion: string;
		}>;
		appendRejectedEvidence: boolean;
	}) {
		const suffix = randomUUID();
		const assetId = `result-${suffix}`;
		const checksum = hashFixture(`result:${suffix}`);
		const provider = input.outputVerification.provider ?? "test";
		const ruleVersion = input.outputVerification.ruleVersion ?? "media-safety-rule-v1";
		const policyVersion = input.outputVerification.policyVersion ?? "media-safety-policy-v1";
		const providerTaskId = `moderation-${suffix}`;

		await client.mediaAsset.create({
			data: {
				id: assetId,
				ownerType: "USER",
				ownerId: input.fixture.ownerId,
				kind: "OUTPUT",
				status: "VERIFYING",
				retentionClass: "GUEST_TRIAL",
				deleteAfter: input.resultExpiresAt,
				watermarkVersion: "ezpic-watermark-v1",
				watermarkedAt: input.fixture.now,
				cleanStagingDeletedAt: input.fixture.now,
				objectKey: `users/${input.fixture.ownerId}/assets/${assetId}/watermarked.png`,
				mimeType: "image/png",
				byteSize: 1024n,
				checksum,
				finalizedAt: input.fixture.now,
				verificationGeneration: 1,
				verificationAttemptCount: 1,
				verificationProvider: provider,
				verificationProviderTaskId: providerTaskId,
				verificationRuleVersion: ruleVersion,
				verificationPolicyVersion: policyVersion,
				verificationValidUntil: input.resultExpiresAt,
			},
		});
		await client.assetModerationResult.create({
			data: {
				assetId,
				assetChecksum: checksum,
				verificationGeneration: 1,
				attemptNumber: 1,
				evidenceKind: "OUTPUT",
				provider,
				providerTaskId,
				ruleVersion,
				policyVersion,
				status: "APPROVED",
				reasonCode: "ALLOW",
				categories: {},
				rawEnvelope: {},
				validUntil: input.resultExpiresAt,
			},
		});
		await client.mediaAsset.update({ where: { id: assetId }, data: { status: "READY" } });
		if (input.appendRejectedEvidence) {
			await client.assetModerationResult.create({
				data: {
					assetId,
					assetChecksum: checksum,
					verificationGeneration: 1,
					attemptNumber: 2,
					evidenceKind: "OUTPUT",
					provider,
					providerTaskId: `${providerTaskId}-rejected`,
					ruleVersion,
					policyVersion,
					status: "REJECTED",
					reasonCode: "POLICY_REJECTED",
					categories: {},
					rawEnvelope: {},
					validUntil: null,
				},
			});
		}
		await client.generationJobAsset.create({
			data: {
				jobId: input.jobId,
				assetId,
				assetChecksum: checksum,
				role: "OUTPUT",
				position: 0,
			},
		});
		await client.generationJob.update({
			where: { id: input.jobId },
			data: { status: "SUCCEEDED", terminalAt: input.fixture.now },
		});
		await client.guestMediaTrial.update({
			where: { currentJobId: input.jobId },
			data: {
				eligibility: "CONSUMED",
				currentJobId: null,
				consumedJobId: input.jobId,
				riskState: "COMMITTED",
				providerBoundaryAt: input.fixture.now,
				consumedAt: input.fixture.now,
				terminalAt: input.fixture.now,
			},
		});
		return assetId;
	}
});

interface GuestFixture {
	assetId: string;
	bootstrapId: string;
	checksum: string;
	deviceHash: string;
	draftId: string;
	now: Date;
	ownerId: string;
	promotionPeriod: string;
	sessionId: string;
	sourceSessionHash: string;
	validUntil: Date;
}

function guestAdmissionInput(
	fixture: GuestFixture,
	overrides: {
		idempotencyKey: string;
		browserSubjectHash?: string;
		abuseEvidenceTtlMs?: number;
		maximumGlobalRequestsPerMinute?: number;
		queueCapacity?: number;
		riskBudgetMicros?: bigint | null;
		sourceSessionHash?: string;
		deviceHash?: string;
		ipHash?: string;
		subnetHash?: string;
		maximumGlobalRequestsPerHour?: number;
	},
) {
	const quoteBase = {
		ownerType: "USER" as const,
		ownerId: fixture.ownerId,
		submittedByUserId: fixture.ownerId,
		productKey: "image-nano-banana-2-lite",
		catalogVersion: "2026-09-07.2",
		pricingVersion: "2026-09-07.2",
		credits: 5n,
		costMicros: 20_000n,
		inputSnapshot: {
			kind: "image-to-image",
			prompt: "Make the sky violet",
			sourceAssetId: fixture.assetId,
			skuKey: "nano-banana-2-lite-1k",
		},
		pricingSnapshot: { settlementPolicy: { maxCharge: "5" } },
		expiresAt: new Date(fixture.now.getTime() + 10 * 60_000),
	};
	return {
		ownerId: fixture.ownerId,
		browserSubjectHash: overrides.browserSubjectHash ?? fixture.deviceHash,
		freeEligibility: "eligible" as "eligible" | "excluded" | "unverified",
		promotionPeriod: fixture.promotionPeriod,
		capabilityVersion: "guest-v7",
		sourceSessionHash: overrides.sourceSessionHash ?? fixture.sourceSessionHash,
		deviceHash: overrides.deviceHash ?? fixture.deviceHash,
		ipHash: overrides.ipHash ?? hashFixture(`ip:${fixture.ownerId}`),
		subnetHash: overrides.subnetHash ?? hashFixture(`subnet:${fixture.ownerId}`),
		idempotencyKey: overrides.idempotencyKey,
		idempotencyFingerprint: hashFixture(`admission:${overrides.idempotencyKey}`),
		denialSubjectHash: hashFixture(`denial-owner:${fixture.ownerId}`),
		turnstile: {
			tokenHash: hashFixture(`turnstile:${overrides.idempotencyKey}`),
			challengeTimestamp: fixture.now,
			expiresAt: new Date(fixture.now.getTime() + 5 * 60_000),
		},
		sourceDraftId: fixture.draftId,
		sourceBootstrapId: fixture.bootstrapId,
		sourceAssetId: fixture.assetId,
		sourceAssetChecksum: fixture.checksum,
		now: fixture.now,
		retentionMs: 24 * 60 * 60_000,
		serviceTimeMs: 60_000,
		queueCapacity: overrides.queueCapacity ?? 1,
		maximumBytes: 10 * 1024 * 1024,
		maximumGlobalRequestsPerMinute: overrides.maximumGlobalRequestsPerMinute ?? 100,
		maximumGlobalRequestsPerHour: overrides.maximumGlobalRequestsPerHour ?? 100,
		abuseEvidenceTtlMs: overrides.abuseEvidenceTtlMs ?? 30 * 24 * 60 * 60_000,
		riskBudgetMicros:
			overrides.riskBudgetMicros === undefined ? 2_300_000n : overrides.riskBudgetMicros,
		sponsorCredits: 5n,
		assetModeration: {
			provider: "test",
			ruleVersion: "media-safety-rule-v1",
			policyVersion: "media-safety-policy-v1",
		},
		quote: {
			...quoteBase,
			moderation: {
				decision: "ALLOW" as const,
				provider: "test",
				ruleVersion: "text-safety-2026-08-14.1",
				reasonCode: "ALLOW",
				inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quoteBase),
			},
		},
	};
}

function createGuestAdmission(input: ReturnType<typeof guestAdmissionInput>) {
	return createGuestGenerationTransaction(input, client, () => ({
		productKey: input.quote.productKey,
		catalogVersion: input.quote.catalogVersion,
		pricingVersion: input.quote.pricingVersion,
		credits: input.quote.credits,
		costMicros: input.quote.costMicros,
		pricingSnapshot: input.quote.pricingSnapshot,
	}));
}

async function countGuestBusinessGraph(ownerId: string) {
	const account = await client.creditAccount.findUnique({
		where: { ownerType_ownerId: { ownerType: "USER", ownerId } },
		select: { id: true },
	});
	const jobIds = (
		await client.generationJob.findMany({ where: { ownerId }, select: { id: true } })
	).map((job) => job.id);
	const [trials, quotes, accounts, lots, ledgers, reservations, jobs, outbox, attempts] =
		await Promise.all([
			client.guestMediaTrial.count({ where: { ownerId } }),
			client.generationQuote.count({ where: { ownerId } }),
			client.creditAccount.count({ where: { ownerId } }),
			account ? client.creditLot.count({ where: { accountId: account.id } }) : 0,
			account ? client.creditLedgerEntry.count({ where: { accountId: account.id } }) : 0,
			jobIds.length ? client.creditReservation.count({ where: { jobId: { in: jobIds } } }) : 0,
			client.generationJob.count({ where: { ownerId } }),
			jobIds.length ? client.outboxEvent.count({ where: { aggregateId: { in: jobIds } } }) : 0,
			client.generationAttempt.count({ where: { job: { ownerId } } }),
		]);
	return { trials, quotes, accounts, lots, ledgers, reservations, jobs, outbox, attempts };
}

function emptyGuestBusinessGraph() {
	return {
		trials: 0,
		quotes: 0,
		accounts: 0,
		lots: 0,
		ledgers: 0,
		reservations: 0,
		jobs: 0,
		outbox: 0,
		attempts: 0,
	};
}

async function concurrentSettledBarrier<T>(operations: Array<() => Promise<T>>) {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const contenders = operations.map(async (operation) => {
		await gate;
		return operation();
	});
	release();
	return Promise.allSettled(contenders);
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

function hashFixture(value: string): string {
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
