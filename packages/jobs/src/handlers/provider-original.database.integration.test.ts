import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { PrismaPg } from "@prisma/adapter-pg";
import {
	TestMediaSafetyAdapter,
	SeeapiSafetyAdapter,
	MEDIA_VERIFICATION_RULE_VERSION,
	MEDIA_VERIFICATION_POLICY_VERSION,
	type ModerationDecision,
	type ModerationSubmission,
} from "@repo/ai";
import {
	bindFinalizationResults,
	createCreditGrant,
	reserveCredits,
	claimProviderOriginalArchive,
	reserveProviderOriginalArchive,
	completeProviderOriginalArchive,
	retryProviderOriginalArchive,
	recoverProviderOriginalArchives,
	prepareWorkflowOutboxDelivery,
	beginWorkflowOutboxExecution,
	completeWorkflowOutboxExecution,
	deferWorkflowOutboxExecution,
	failWorkflowOutboxExecution,
	getOwnedMediaAssetReadState,
	getGuestJobSnapshot,
	readStreamingImageFinalization,
} from "@repo/database";
import {
	createSnapshotReader,
	runWithDatabaseClient,
	createWorkerDatabaseScope,
	runWithDatabaseClientConstructionObserver,
	getDatabaseClient,
} from "@repo/database/client";
import { PrismaClient } from "@repo/database/generated-client";
import { persistApprovedImageResult } from "@repo/database/media-approved-image-result";
import {
	getImageResultAccess,
	getProviderOriginalAccess,
} from "@repo/database/media-image-result-access";
import { runWithImageProcessor } from "@repo/storage/image-processing/context";
import { createSharpImageProcessor } from "@repo/storage/image-processing/sharp";
import { runWithRemoteMediaTransport } from "@repo/storage/lib/remote-media-runtime";
import { openInspectedRemoteMedia } from "@repo/storage/lib/stream-copy";
import { runWithRequestDefer } from "@repo/utils/request-lifecycle";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { parseTaskContinuation } from "../orchestration/contracts";
import { executeTask } from "../orchestration/executor";
import { executePollingTick } from "../orchestration/polling";
import { runWithMediaJobEvents } from "../realtime/context";
import { imageResultAssetId, mergeImageResult } from "../realtime/image-result";
import { imageResultFixture } from "../realtime/image-result.fixture";
import { jobEventsFixture } from "../realtime/job-events.fixture";
import {
	createFinalizationDependencies,
	createDatabaseVerifyUploadDependencies,
	createDatabaseFinalizationStore,
	createDatabaseSettlementStore,
} from "../runtime";
import { archiveCapturedImage, archiveProviderOriginal } from "./archive-provider-original";
import { deliverCompletedProviderOriginal } from "./deliver-completed-original";
import { finalizeMedia } from "./finalize-media";
import { settleGeneration } from "./settle-generation";
import { executeTargetedEvent, prepareTargetedEvent } from "./targeted-event-delivery";

const mocks = vi.hoisted(() => ({ write: vi.fn(), open: vi.fn() }));
vi.mock("@repo/storage", async () => ({
	...(await vi.importActual<typeof import("@repo/storage")>("@repo/storage")),
	tryWriteImmutableGenerationImage: mocks.write,
	openInspectedRemoteMedia: mocks.open,
}));

let db: PrismaClient;
let queryCount = 0;
beforeAll(() => {
	const url = new URL(process.env.TEST_DATABASE_URL!);
	if (url.hostname !== "127.0.0.1" || !url.pathname.endsWith("_test") || Number(url.port) < 49152)
		throw new Error("ISOLATED_TEST_DATABASE_REQUIRED");
	const measured = new PrismaClient({
		adapter: new PrismaPg({ connectionString: url.toString(), max: 4 }),
		log: [{ level: "query", emit: "event" }],
	});
	measured.$on("query", () => {
		queryCount++;
	});
	db = measured;
});
afterAll(async () => db?.$disconnect());
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const verificationBoundary = () => ({
	provider: "test",
	ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
	policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
	now: new Date(),
});

const png = () =>
	Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAKAAAACgCAMAAAC8EZcfAAAAA1BMVEUAAP+KeNJXAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAL0lEQVR42u3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPBqZKAAAbE2mIIAAAAASUVORK5CYII=",
		"base64",
	);

const twoFrameGif = () =>
	Buffer.concat([
		Buffer.from("GIF89a"),
		Buffer.from([1, 0, 1, 0, 0x80, 0, 0, 255, 0, 0, 0, 0, 255]),
		...Array.from({ length: 2 }, (_, color) =>
			Buffer.from([
				0x21,
				0xf9,
				4,
				4,
				20,
				0,
				0,
				0,
				0x2c,
				0,
				0,
				0,
				0,
				1,
				0,
				1,
				0,
				0,
				2,
				2,
				4 + (color << 3) + 64,
				1,
				0,
			]),
		),
		Buffer.from([0x3b]),
	]);

function continuousReview(
	assetId: string,
	retrieveDecision: ModerationDecision["decision"] = "ALLOW",
	wait = vi.fn(async (_milliseconds: number) => {}),
) {
	const taskId = `continuous-${assetId}`;
	const retrieve = vi.fn(
		async (input: { ruleVersion: string }): Promise<ModerationDecision> => ({
			decision: retrieveDecision,
			reasonCode:
				retrieveDecision === "REVIEW"
					? "IMAGE_PROCESSING"
					: retrieveDecision === "REJECT"
						? "CONTENT_REJECTED"
						: "NO_POLICY_MATCH",
			ruleVersion: input.ruleVersion,
		}),
	);
	const submit = vi.fn(
		async (input: {
			idempotencyKey: string;
			ruleVersion: string;
		}): Promise<ModerationSubmission> => ({
			moderationTaskId: taskId,
			ruleVersion: input.ruleVersion,
			status: "RUNNING" as const,
			nonterminalState: "processing" as const,
			idempotency: { key: input.idempotencyKey, providerSupported: true, replayed: false },
		}),
	);
	const prepare = vi.fn(async () => ({
		assetUrl: "data:image/jpeg;base64,AA==",
		bytes: 32,
		checksum: "a".repeat(64),
	}));
	const review = createDatabaseVerifyUploadDependencies(db, {
		moderationProvider: "seeapi",
		safety: Object.assign(new TestMediaSafetyAdapter("ERROR"), {
			submitImage: submit,
			retrieveImage: retrieve,
		}),
		continuousOutputReview: { wait },
		prepareProviderImageModeration: prepare,
		environment: {
			...process.env,
			NEXT_PUBLIC_SAAS_URL: "https://app.test",
			WORKFLOWS_DISPATCH_SECRET: "fixture-only-secret-at-least-32-characters",
			SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({ whkey_test: `whsec_${"k".repeat(20)}` }),
		},
	});
	return { review, retrieve, submit, prepare, wait, taskId };
}

async function seedOriginal(guest = false) {
	const ownerId = `origin-${crypto.randomUUID()}`;
	const common = {
		ownerId,
		ownerType: "USER" as const,
		submittedByUserId: ownerId,
		productKey: "image-nano-banana-2-lite",
		catalogVersion: "test",
		pricingVersion: "test",
		inputSnapshot: {},
		pricingSnapshot: {
			settlementPolicy: { unitCredits: "5", requestedOutputCount: 1, maxCharge: "5" },
		},
	};
	const account = await db.creditAccount.create({ data: { ownerId, ownerType: "USER" } });
	await createCreditGrant(
		{ accountId: account.id, amount: 20n, referenceKey: `grant:${ownerId}` },
		db,
	);
	const quote = await db.generationQuote.create({
		data: { ...common, credits: 5n, costMicros: 1n, expiresAt: new Date(Date.now() + 60_000) },
	});
	const job = await db.generationJob.create({
		data: {
			...common,
			quoteId: quote.id,
			idempotencyKey: ownerId,
			creditsReserved: 5n,
			status: "FINALIZING",
		},
	});
	await reserveCredits(
		{ accountId: account.id, jobId: job.id, amount: 5n, referenceKey: `reserve:${ownerId}` },
		db,
	);
	if (guest) {
		const now = new Date();
		await db.user.create({
			data: {
				id: ownerId,
				name: "Guest fixture",
				email: `${ownerId}@anonymous.invalid`,
				emailVerified: false,
				isAnonymous: true,
				createdAt: now,
				updatedAt: now,
			},
		});
		const trial = await db.guestMediaTrial.create({
			data: {
				ownerId,
				promotionPeriod: `period:${ownerId}`,
				eligibility: "CONSUMED",
				sponsorCredits: 5n,
				sourceSessionHash: `session:${ownerId}`,
				deviceHash: `device:${ownerId}`,
				ipHash: `ip:${ownerId}`,
				subnetHash: `subnet:${ownerId}`,
				capabilityVersion: "test",
				idempotencyFingerprint: ownerId,
				abuseEvidenceExpiresAt: new Date(Date.now() + 86_400_000),
				frozenQuotedRiskMicros: 3_500n,
				riskState: "COMMITTED",
				projectedDispatchAt: now,
				estimateExpiresAt: new Date(Date.now() + 60_000),
				consumedJobId: job.id,
				providerBoundaryAt: now,
				consumedAt: now,
				expiresAt: new Date(Date.now() + 86_400_000),
			},
		});
		await db.generationJob.update({
			where: { id: job.id },
			data: { serviceClass: "GUEST_SLOW", guestTrialId: trial.id },
		});
	}
	const attempt = await db.generationAttempt.create({
		data: {
			jobId: job.id,
			attemptNumber: 1,
			provider: "kie",
			providerModelId: "nano-banana-2-lite",
			status: "SUCCEEDED",
			requestSnapshot: {},
		},
	});
	const output = {
		kind: "remote-url" as const,
		url: "https://tempfile.aiquickdraw.com/original.png",
		trust: "untrusted-transfer-candidate" as const,
	};
	await db.generationAttemptTransferEnvelope.create({
		data: { attemptId: attempt.id, payload: { version: 1, outputs: [output] } },
	});
	return { ownerId, job, attempt, output };
}

async function fixture(dispatchOverride?: (eventId: string) => Promise<void>, guest = false) {
	const { job, ownerId, output } = await seedOriginal(guest);
	const write = vi.fn(async () => {
		throw new Error("R2 must not gate finalization");
	});
	const dispatch = vi.fn(async (_eventId: string) => {});
	const deps = createFinalizationDependencies(
		{ ...process.env, MEDIA_PROVIDER_ORIGINAL_DELIVERY_ENABLED: "true" },
		{
			database: db,
			dispatchArchive: async (_task, payload) => {
				const [id] = payload.eventIds as [string];
				await (dispatchOverride ?? dispatch)(id);
			},
			storage: {
				openInspectedRemoteMedia: async () => ({
					contentType: "image/png",
					headers: { "content-length": "32" },
					status: 200,
					url: new URL(output.url),
					stream: Readable.from([Buffer.alloc(32)]),
				}),
				tryWriteImmutableGenerationImage: write,
			},
		},
	);
	const result = await finalizeMedia({ jobId: job.id, version: job.version }, deps);
	const asset = await db.mediaAsset.findFirstOrThrow({ where: { ownerId, kind: "OUTPUT" } });
	return { job, asset, result, dispatch, write, deps };
}

describe("approved callback result import", () => {
	async function reviewed(guest = false) {
		const seed = await seedOriginal(guest);
		const receipt = imageResultFixture();
		receipt.context = {
			...receipt.context,
			jobId: seed.job.id,
			ownerId: seed.ownerId,
			attemptId: seed.attempt.id,
			guest,
		};
		receipt.assetId = imageResultAssetId(seed.job.id, seed.attempt.id);
		receipt.completion.outputUrl = seed.output.url;
		receipt.submission.moderationTaskId = `review-${seed.attempt.id}`;
		receipt.submission.idempotency.key = `request-${seed.attempt.id}`;
		receipt.decision!.evidence!.requestId = receipt.submission.moderationTaskId;
		receipt.decision!.evidence!.seeapi!.taskId = receipt.submission.moderationTaskId;
		await db.generationAttempt.update({
			where: { id: seed.attempt.id },
			data: { providerTaskId: (receipt.completion.providerTaskId = `remote-${seed.attempt.id}`) },
		});
		return { ...seed, receipt };
	}
	async function pendingArchive(guest: boolean) {
		const { receipt, job } = await reviewed(guest);
		const body = png();
		const checksum = createHash("sha256").update(body).digest("hex");
		const committed = await persistApprovedImageResult(
			{ receipt, checksum, bytes: body.length, policyVersion: MEDIA_VERIFICATION_POLICY_VERSION },
			db,
		);
		const eventId = committed!.archiveEventId!;
		expect(eventId).toEqual(expect.any(String));
		return { receipt, job, body, checksum, eventId };
	}
	it.for([true, false])(
		"projects only the original bound to this URL, task, checksum and retention class (guest=%s)",
		async (guest, { onTestFinished }) => {
			const reader = createSnapshotReader(process.env.TEST_DATABASE_URL!);
			onTestFinished(() => reader.$disconnect());
			const { receipt, job, body, checksum, eventId } = await pendingArchive(guest);
			const { assetId } = receipt;
			const read = (source = receipt) =>
				getImageResultAccess(
					job.id,
					assetId,
					reader,
					receipt.context.ownerId,
					{ ...verificationBoundary(), provider: "seeapi" },
					source,
				);
			const key = `provider-original-v1/users/${receipt.context.ownerId}/assets/${assetId}/original.png`;
			const stored = () => getProviderOriginalAccess(key, reader);
			expect(
				(await read({ ...receipt, context: { ...receipt.context, guest: !guest } }))?.original,
			).toBeNull();
			expect((await stored())?.customerReadable).toBe(true);
			expect((await read())?.original).toEqual({ key, bytes: body.length, archived: false });
			mocks.write.mockResolvedValueOnce({
				bytes: body.length,
				sha256: checksum,
				etag: "immutable",
				versionId: null,
			});
			await archiveCapturedImage(eventId, receipt, body, checksum, db);
			expect(await read()).toMatchObject({
				checksum,
				approvedTaskId: receipt.submission.moderationTaskId,
				original: { key, bytes: body.length, archived: true },
			});
			expect(
				(
					await read({
						...receipt,
						completion: {
							...receipt.completion,
							outputUrl: receipt.completion.outputUrl + ".other",
						},
					})
				)?.original,
			).toBeNull();
			await db.mediaOutputOrigin.update({
				where: { assetId },
				data: { archiveChecksum: "a".repeat(64) },
			});
			expect((await read())?.original?.archived).toBe(false);
			if (guest) {
				await db.mediaAsset.update({ where: { id: assetId }, data: { watermarkVersion: null } });
				expect(await read()).toMatchObject({ original: null, approvedTaskId: null });
				expect((await stored())?.customerReadable).toBe(false);
				await db.mediaAsset.update({
					where: { id: assetId },
					data: { watermarkVersion: "ezpic-guest-origin-v1" },
				});
				expect((await stored())?.customerReadable).toBe(true);
			}
			await db.generationJobAsset.updateMany({
				where: { assetId },
				data: { assetChecksum: "f".repeat(64) },
			});
			expect(await read()).toBeNull();
			if (guest) expect((await stored())?.customerReadable).toBe(false);
		},
	);
	it("rechecks the exact guest grant, watermark and trial after signing", async () => {
		const { receipt, job } = await pendingArchive(true);
		const { assetId } = receipt;
		const { objectKey } = await db.mediaAsset.findUniqueOrThrow({ where: { id: assetId } });
		const trial = await db.guestMediaTrial.findUniqueOrThrow({ where: { consumedJobId: job.id } });
		const user = await db.user.create({
			data: {
				name: "Registered reader",
				emailVerified: true,
				email: `${crypto.randomUUID()}@example.test`,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		const grant = await db.guestResultAccessGrant.create({
			data: {
				trialId: trial.id,
				guestJobId: job.id,
				registeredUserId: user.id,
				grantTokenHash: crypto.randomUUID(),
				expiresAt: trial.expiresAt,
			},
		});
		const stored = async (id?: string) =>
			(await getProviderOriginalAccess(objectKey, db, id))?.customerReadable;
		expect(await stored(grant.id)).toBe(true);
		expect(await stored("other")).toBe(false);
		await db.guestResultAccessGrant.update({
			where: { id: grant.id },
			data: { expiresAt: new Date(trial.expiresAt.getTime() - 1000) },
		});
		expect(await stored(grant.id)).toBe(false);
		expect(await stored()).toBe(true);
		await db.guestResultAccessGrant.delete({ where: { id: grant.id } });
		expect(await stored(grant.id)).toBe(false);
		await db.guestMediaTrial.update({
			where: { id: trial.id },
			data: {
				createdAt: new Date(Date.now() - 60_000),
				projectedDispatchAt: new Date(Date.now() - 30_000),
				estimateExpiresAt: new Date(Date.now() - 5_000),
				expiresAt: new Date(Date.now() - 1_000),
			},
		});
		expect(await stored()).toBe(false);
		expect(await getImageResultAccess(job.id, assetId, db, receipt.context.ownerId)).toBeNull();
	});
	it.each([false, true])(
		"fences both original links after prompt withdrawal (guest=%s)",
		async (guest) => {
			const { receipt, job } = await pendingArchive(guest);
			const { objectKey } = await db.mediaAsset.findUniqueOrThrow({
				where: { id: receipt.assetId },
			});
			expect((await getProviderOriginalAccess(objectKey, db))?.customerReadable).toBe(true);
			await db.moderationReview.create({
				data: {
					targetType: "QUOTE",
					targetId: job.quoteId!,
					provider: "test",
					stage: "PROMPT",
					status: "BLOCKED",
					attemptEpoch: crypto.randomUUID(),
					lastErrorCode: "BLOCKED",
					firstFailureAt: new Date(),
					lastFailureAt: new Date(),
				},
			});
			expect((await getProviderOriginalAccess(objectKey, db))?.customerReadable).toBe(false);
			expect(
				(await getImageResultAccess(job.id, receipt.assetId, db, receipt.context.ownerId))
					?.promptRejected,
			).toBe(true);
		},
	);
	it.each([true, false])(
		"commits one captured archive under competing consumers (guest=%s)",
		async (guest) => {
			const { receipt, job, body, checksum, eventId } = await pendingArchive(guest);
			const { assetId } = receipt;
			mocks.open.mockClear();
			mocks.write.mockClear().mockResolvedValueOnce({
				bytes: body.length,
				sha256: checksum,
				etag: "immutable",
				versionId: null,
			});
			const run = () => archiveCapturedImage(eventId, receipt, body, checksum, db);
			expect(await Promise.all([run(), run()])).toEqual([undefined, undefined]);
			expect(await run()).toBeUndefined();
			expect(mocks.open).not.toHaveBeenCalled();
			expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					body,
					expectedBodySha256: checksum,
					freshClaim: true,
					streamingOnly: false,
				}),
			);
			expect(await db.outboxEvent.findUnique({ where: { id: eventId } })).toMatchObject({
				status: "PROCESSED",
				attempts: 1,
				leaseToken: null,
				lastError: null,
			});
			expect(await db.mediaOutputOrigin.findUnique({ where: { assetId } })).toMatchObject({
				archiveState: "ARCHIVED",
				attempts: 1,
				archiveChecksum: checksum,
				archiveBytes: BigInt(body.length),
			});
			expect(
				await db.storageUsageReservation.findUnique({
					where: { referenceKey: `generation-output:${assetId}` },
				}),
			).toMatchObject({ status: "COMMITTED", bytes: BigInt(body.length) });
			expect(await db.creditReservation.findUnique({ where: { jobId: job.id } })).toMatchObject({
				status: "ACTIVE",
			});
		},
	);
	it.each(["task", "owner", "guest", "length", "sha", "write"] as const)(
		"queues only an archive retry when the captured output cannot commit (%s)",
		async (reason) => {
			const { receipt, body, checksum, eventId } = await pendingArchive(true);
			if (reason === "task") receipt.submission.moderationTaskId += "-changed";
			if (reason === "owner") receipt.context.ownerId += "-changed";
			if (reason === "guest") receipt.context.guest = false;
			mocks.write.mockClear();
			if (reason === "write") mocks.write.mockRejectedValueOnce(new Error("R2 unavailable"));
			const retry = await archiveCapturedImage(
				eventId,
				receipt,
				reason === "length" ? body.subarray(1) : body,
				reason === "sha" ? "f".repeat(64) : checksum,
				db,
			);
			expect(mocks.write).toHaveBeenCalledTimes(reason === "write" ? 1 : 0);
			expect(retry).toEqual(expect.any(String));
			expect(
				await db.outboxEvent.findMany({
					where: { aggregateId: receipt.assetId, status: "PENDING" },
				}),
			).toMatchObject([{ id: retry, eventType: "MEDIA_OUTPUT_ARCHIVE", attempts: 0 }]);
			expect(await db.mediaAsset.findUnique({ where: { id: receipt.assetId } })).toMatchObject({
				status: "READY",
				checksum,
			});
			expect(
				await db.mediaOutputOrigin.findUnique({ where: { assetId: receipt.assetId } }),
			).toMatchObject({ archiveState: "PENDING", attempts: 1, leaseToken: null });
		},
	);
	it.each([false, true])(
		"registers, reviews and archives in SQL-only Worker requests including late writes (deleted=%s)",
		async (deleted) => {
			const {
				createProviderOriginal,
				readProviderOriginalReview,
				getProviderOriginalArchiveSource,
			} = await import("@repo/database");
			const f = await reviewed();
			const assetId = f.receipt.assetId,
				ownerId = f.ownerId;
			const input = {
				assetId,
				jobId: f.job.id,
				ownerId,
				objectKey: `provider-original-v1/users/${ownerId}/assets/${assetId}/original.png`,
				mimeType: "image/png",
				candidateKey: `${f.attempt.id}:0`,
				url: f.output.url,
			};
			const created = vi.fn();
			async function request<T>(work: (client: PrismaClient) => Promise<T>) {
				const scope = createWorkerDatabaseScope(process.env.TEST_DATABASE_URL!, { direct: true });
				try {
					return await runWithDatabaseClientConstructionObserver(created, () =>
						scope.run(() => work(getDatabaseClient())),
					);
				} finally {
					await scope.dispose();
				}
			}
			const first = await request((client) => createProviderOriginal(input, client));
			expect(await request((client) => createProviderOriginal(input, client))).toEqual(first);
			expect(await request((client) => readProviderOriginalReview(assetId, client))).toMatchObject({
				jobId: f.job.id,
				url: f.output.url,
			});
			const source = (await request((client) =>
				getProviderOriginalArchiveSource(assetId, client),
			))!;
			const claim = (await request((client) =>
				claimProviderOriginalArchive(assetId, client, {
					...source,
					bytes: 32,
					maximumStorageBytes: 1000000n,
				}),
			))!;
			expect(claim.reservedBytes).toBe(32);
			if (deleted)
				await db.mediaAsset.update({
					where: { id: assetId },
					data: { deletedAt: new Date(), status: "DELETED" },
				});
			await request((client) =>
				completeProviderOriginalArchive(
					{
						assetId,
						ownerId,
						token: claim.token,
						bytes: 32,
						checksum: "b".repeat(64),
						etag: null,
						versionId: null,
					},
					client,
				),
			);
			const stored = await db.mediaOutputOrigin.findUniqueOrThrow({ where: { assetId } });
			expect(stored).toMatchObject({ archiveState: "ARCHIVED", archiveBytes: 32n, attempts: 1 });
			expect(
				await db.storageUsageReservation.findUnique({
					where: { referenceKey: `generation-output:${assetId}` },
				}),
			).toMatchObject({ ownerId, bytes: 32n, status: "COMMITTED" });
			expect(
				await db.outboxEvent.count({
					where: { aggregateId: assetId, eventType: "MEDIA_OBJECT_DELETE" },
				}),
			).toBe(deleted ? 1 : 0);
			expect(created).not.toHaveBeenCalled();
		},
	);
	it("registers one original and both intents in four statements, preserving a leased replay", async () => {
		const { createProviderOriginal, readProviderOriginalReview } = await import("@repo/database");
		const f = await reviewed();
		const assetId = f.receipt.assetId;
		const input = {
			assetId,
			jobId: f.job.id,
			ownerId: f.ownerId,
			objectKey: `provider-original-v1/users/${f.ownerId}/assets/${assetId}/original.png`,
			mimeType: "image/png",
			candidateKey: `${f.attempt.id}:0`,
			url: f.output.url,
		};
		await db.generationJob.update({
			where: { id: f.job.id },
			data: {
				inputSnapshot: { prompt: "private", skuKey: "nano-banana-2-lite-1k", aspectRatio: "1:1" },
			},
		});
		queryCount = 0;
		const first = await createProviderOriginal(input, db);
		expect(queryCount).toBeLessThanOrEqual(6); // four statements plus transaction boundaries
		expect(first.status).toBe("VERIFYING");
		expect(first.reviewEventId).not.toBe(first.archiveEventId);
		const leaseToken = crypto.randomUUID();
		const leased = await db.outboxEvent.update({
			where: { id: first.reviewEventId },
			data: {
				status: "LEASED",
				leaseOwner: "review",
				leaseToken,
				leasedUntil: new Date(Date.now() + 60_000),
			},
		});
		expect(await createProviderOriginal(input, db)).toEqual(first);
		expect(await db.outboxEvent.findUnique({ where: { id: leased.id } })).toEqual(leased);
		expect(await db.outboxEvent.count({ where: { aggregateId: assetId } })).toBe(2);
		await expect(
			createProviderOriginal({ ...input, url: input.url + "?other" }, db),
		).rejects.toThrow("GENERATION_OUTPUT_ORIGIN_CONFLICT");
		await expect(
			createProviderOriginal({ ...input, objectKey: input.objectKey + "x" }, db),
		).rejects.toThrow("GENERATION_OUTPUT_ASSET_CONFLICT");
		queryCount = 0;
		const review = await readProviderOriginalReview(assetId, db);
		expect(queryCount).toBe(1);
		expect(review).toMatchObject({
			jobId: f.job.id,
			attemptId: f.attempt.id,
			url: input.url,
			providerTaskId: f.receipt.completion.providerTaskId,
		});
		expect(review.inputSnapshot).toEqual({ skuKey: "nano-banana-2-lite-1k", aspectRatio: "1:1" });
	});
	it("rolls back a mismatched event and never updates bytes under a stale lease", async () => {
		const { createProviderOriginal, commitProviderOriginalIdentity } =
			await import("@repo/database");
		const f = await reviewed();
		const assetId = f.receipt.assetId;
		const input = {
			assetId,
			jobId: f.job.id,
			ownerId: f.ownerId,
			objectKey: `provider-original-v1/users/${f.ownerId}/assets/${assetId}/original.png`,
			mimeType: "image/png",
			candidateKey: `${f.attempt.id}:0`,
			url: f.output.url,
		};
		const wrong = await db.outboxEvent.create({
			data: {
				dedupeKey: `provider-original-review:${assetId}`,
				aggregateType: "MEDIA_ASSET",
				aggregateId: assetId,
				eventType: "MEDIA_ASSET_VERIFY",
				payload: { assetId: "other" },
			},
		});
		await expect(createProviderOriginal(input, db)).rejects.toThrow(
			"GENERATION_OUTPUT_EVENT_CONFLICT",
		);
		expect(await db.mediaAsset.findUnique({ where: { id: assetId } })).toBeNull();
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId } })).toBeNull();
		await db.outboxEvent.delete({ where: { id: wrong.id } });
		await createProviderOriginal(input, db);
		const leaseToken = crypto.randomUUID();
		await db.mediaAsset.update({
			where: { id: assetId },
			data: {
				verificationLeaseToken: leaseToken,
				verificationGeneration: 1,
				verificationLeasedUntil: new Date(Date.now() - 10),
			},
		});
		const identity = {
			assetId,
			leaseToken,
			generation: 1,
			checksum: "a".repeat(64),
			bytes: 42,
			guest: false,
		};
		expect(await commitProviderOriginalIdentity(identity, db)).toBe(false);
		await db.mediaAsset.update({
			where: { id: assetId },
			data: { verificationLeasedUntil: new Date(Date.now() + 60_000) },
		});
		expect(await commitProviderOriginalIdentity({ ...identity, guest: true }, db)).toBe(false);
		expect(await db.mediaAsset.findUnique({ where: { id: assetId } })).toMatchObject({
			checksum: null,
			byteSize: 0n,
		});
		expect(await commitProviderOriginalIdentity(identity, db)).toBe(true);
		expect(
			await commitProviderOriginalIdentity({ ...identity, checksum: "b".repeat(64) }, db),
		).toBe(false);
		expect(
			await db.generationJobAsset.findFirst({ where: { assetId, role: "OUTPUT" } }),
		).toMatchObject({ assetChecksum: identity.checksum });
	});
	it.each([false, true])(
		"atomically imports approved metadata and archive intent, keeping credit reservation active (guest=%s)",
		async (guest) => {
			const f = await reviewed(guest);
			const input = {
				receipt: f.receipt,
				checksum: "b".repeat(64),
				bytes: 256,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			};
			queryCount = 0;
			expect(await persistApprovedImageResult(input, db)).toEqual({
				archiveEventId: expect.any(String),
			});
			expect(queryCount).toBeLessThanOrEqual(7);
			queryCount = 0;
			expect(await persistApprovedImageResult(input, db)).toEqual({ archiveEventId: null });
			expect(queryCount).toBeLessThanOrEqual(5);
			expect(
				await persistApprovedImageResult({ ...input, checksum: "c".repeat(64) }, db),
			).toBeNull();
			expect(await persistApprovedImageResult({ ...input, bytes: 255 }, db)).toBeNull();
			const asset = await db.mediaAsset.findUniqueOrThrow({ where: { id: f.receipt.assetId } });
			expect(asset.status).toBe("READY");
			expect(await db.assetModerationResult.count({ where: { assetId: asset.id } })).toBe(1);
			expect(
				await db.generationJobAsset.count({ where: { jobId: f.job.id, assetId: asset.id } }),
			).toBe(1);
			expect(
				(await db.creditReservation.findUniqueOrThrow({ where: { jobId: f.job.id } })).status,
			).toBe("ACTIVE");
			expect(
				(await db.mediaOutputOrigin.findUniqueOrThrow({ where: { assetId: asset.id } }))
					.archiveState,
			).toBe("PENDING");
			expect(
				await db.outboxEvent.count({
					where: { dedupeKey: `provider-original-archive:${asset.id}:0` },
				}),
			).toBe(1);
			expect(
				(
					await getOwnedMediaAssetReadState(
						{
							assetId: asset.id,
							ownerId: f.ownerId,
							verification: { ...verificationBoundary(), provider: "seeapi" },
						},
						db,
					)
				)?.readable,
			).toBe(true);
			expect((await getImageResultAccess(f.job.id, asset.id, db))?.attemptId).toBe(f.attempt.id);
			if (!guest) {
				vi.stubEnv("MEDIA_SAFETY_ADAPTER", "configured");
				vi.stubEnv("MODERATION_IMAGE_SEEAPI_ENABLED", "true");
				const store = createDatabaseSettlementStore(db);
				await settleGeneration({ jobId: f.job.id, version: f.job.version }, { store });
				await settleGeneration({ jobId: f.job.id, version: f.job.version }, { store });
				expect(
					(await db.creditReservation.findUniqueOrThrow({ where: { jobId: f.job.id } }))
						.settledAmount,
				).toBe(5n);
			}
		},
	);
	it.each([false, true])(
		"serializes a simultaneous edit and duplicate imports on one original (guest=%s)",
		async (guest) => {
			const { job, receipt } = await reviewed(guest);
			const { assetId } = receipt;
			const input = {
				receipt,
				checksum: "e".repeat(64),
				bytes: 128,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			};
			const results = await Promise.all(
				(["callback", "edit", "callback", "edit"] as const).map((source) =>
					persistApprovedImageResult({ ...input, source }, db),
				),
			);
			const archive = await db.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `provider-original-archive:${assetId}:0` },
			});
			expect(results.filter((row) => row?.archiveEventId)).toEqual([
				{ archiveEventId: archive.id },
			]);
			expect(results.filter((row) => row?.archiveEventId === null)).toHaveLength(3);
			expect(await db.assetModerationResult.findMany({ where: { assetId } })).toMatchObject([
				{
					status: "APPROVED",
					assetChecksum: input.checksum,
					providerTaskId: receipt.submission.moderationTaskId,
				},
			]);
			expect(
				await db.generationJobAsset.findMany({ where: { jobId: job.id, role: "OUTPUT" } }),
			).toMatchObject([{ assetId, assetChecksum: input.checksum, position: 0 }]);
			expect(
				await db.outboxEvent.count({
					where: { aggregateId: assetId, eventType: "MEDIA_OUTPUT_ARCHIVE" },
				}),
			).toBe(1);
			expect(await db.creditReservation.findUnique({ where: { jobId: job.id } })).toMatchObject({
				status: "ACTIVE",
			});
		},
	);
	it("keeps leased, guarded and future receipts, and rolls back inline completion with settlement", async () => {
		const { job, receipt, attempt } = await reviewed();
		await persistApprovedImageResult(
			{
				receipt,
				checksum: "a".repeat(64),
				bytes: 24,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			},
			db,
		);
		const assetId = receipt.assetId;
		const key = "generation-finalize:" + job.id + ":" + attempt.id;
		const common = {
			aggregateType: "GENERATION_JOB",
			aggregateId: job.id,
			payload: { jobId: job.id },
		};
		await db.outboxEvent.createMany({
			data: [
				{
					...common,
					eventType: "GENERATION_FINALIZE",
					dedupeKey: key,
					status: "LEASED",
					leaseOwner: "another",
					leaseToken: crypto.randomUUID(),
					leasedUntil: new Date(Date.now() + 120_000),
				},
				{
					...common,
					eventType: "GENERATION_FINALIZE_RETRY",
					dedupeKey:
						"generation-finalize-after-output-verification:" + job.id + ":" + assetId + ":g1",
					availableAt: new Date(Date.now() + 120_000),
				},
				{
					eventType: "MEDIA_ASSET_VERIFY",
					aggregateType: "MEDIA_ASSET",
					aggregateId: assetId,
					payload: { assetId },
					dedupeKey: "provider-original-review:" + assetId,
					attempts: 1,
					lastError: "RECOVERY_REQUIRED",
				},
			],
		});
		const read = () =>
			db.outboxEvent.findMany({
				where: { aggregateId: { in: [assetId, job.id] }, eventType: { not: "GENERATION_SETTLE" } },
				orderBy: { id: "asc" },
			});
		const before = await read();
		const candidateKey = attempt.id + ":0";
		const finalize = (abort: boolean) =>
			db.$transaction(
				async (tx) => {
					await bindFinalizationResults(
						tx,
						{
							jobId: job.id,
							ownerId: receipt.context.ownerId,
							candidates: [{ key: candidateKey }],
						},
						[{ assetId, approved: true, candidateKey }],
						{ kind: "SETTLE", directAttemptId: attempt.id },
					);
					if (abort) {
						expect(await tx.outboxEvent.findUnique({ where: { dedupeKey: key } })).toMatchObject({
							status: "PROCESSED",
						});
						throw new Error("AFTER_RECEIPT");
					}
				},
				{ isolationLevel: "Serializable" },
			);
		await finalize(false);
		expect(await read()).toEqual(before);
		await db.outboxEvent.delete({ where: { dedupeKey: "generation-settle:" + job.id } });
		await db.outboxEvent.update({
			where: { dedupeKey: key },
			data: { status: "PENDING", leasedUntil: null, leaseToken: null, leaseOwner: null },
		});
		await expect(finalize(true)).rejects.toThrow("AFTER_RECEIPT");
		expect(await db.outboxEvent.findUnique({ where: { dedupeKey: key } })).toMatchObject({
			status: "PENDING",
			processedAt: null,
		});
		expect(
			await db.outboxEvent.findUnique({ where: { dedupeKey: "generation-settle:" + job.id } }),
		).toBeNull();
	});

	it("reads fresh callback approval before and after import and rejects stale evidence without a job update", async ({
		onTestFinished,
	}) => {
		const reader = createSnapshotReader(process.env.TEST_DATABASE_URL!);
		onTestFinished(() => reader.$disconnect());
		const f = await reviewed();
		const boundary = { ...verificationBoundary(), provider: "seeapi" };
		const read = async () => {
			const access = await getImageResultAccess(
				f.job.id,
				f.receipt.assetId,
				reader,
				f.ownerId,
				boundary,
			);
			expect(access).toEqual(
				await getImageResultAccess(f.job.id, f.receipt.assetId, db, f.ownerId, boundary),
			);
			return access;
		};
		expect(await read()).toMatchObject({ assetStatus: null, approvedTaskId: null });
		expect(
			await persistApprovedImageResult(
				{
					receipt: f.receipt,
					checksum: "b".repeat(64),
					bytes: 256,
					policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				},
				db,
			),
		).toEqual({ archiveEventId: expect.any(String) });
		expect(await read()).toMatchObject({
			assetStatus: "READY",
			approvedTaskId: f.receipt.submission.moderationTaskId,
			latestReviewStatus: "APPROVED",
		});
		const { objectKey } = await db.mediaAsset.findUniqueOrThrow({
			where: { id: f.receipt.assetId },
		});
		const asset = await getProviderOriginalAccess(objectKey, reader);
		expect(asset?.byteSize).toBe(256n);
		expect(asset).toEqual(await getProviderOriginalAccess(objectKey, db));
		expect(
			(
				await getImageResultAccess(f.job.id, f.receipt.assetId, reader, f.ownerId, {
					...boundary,
					policyVersion: "new-policy",
				})
			)?.approvedTaskId,
		).toBeNull();
		await db.assetModerationResult.create({
			data: {
				assetId: f.receipt.assetId,
				assetChecksum: "b".repeat(64),
				verificationGeneration: 1,
				attemptNumber: 2,
				evidenceKind: "OUTPUT",
				status: "REJECTED",
				provider: "seeapi",
				providerTaskId: `new-review-${f.attempt.id}`,
				policyVersion: boundary.policyVersion,
				ruleVersion: boundary.ruleVersion,
				reasonCode: "SEEAPI_CONTENT_NOT_ALLOWED",
				categories: {},
				rawEnvelope: {},
			},
		});
		expect(await read()).toMatchObject({
			assetStatus: "READY",
			approvedTaskId: null,
			latestReviewStatus: "REJECTED",
		});
	});
	it("refuses altered task identity and cannot resurrect a deleted output", async () => {
		const f = await reviewed();
		const input = {
			receipt: f.receipt,
			checksum: "c".repeat(64),
			bytes: 32,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
		};
		expect(
			await persistApprovedImageResult(
				{
					...input,
					receipt: {
						...f.receipt,
						completion: { ...f.receipt.completion, providerTaskId: "another-task" },
					},
				},
				db,
			),
		).toBeNull();
		expect(await persistApprovedImageResult(input, db)).toEqual({
			archiveEventId: expect.any(String),
		});
		await db.mediaAsset.update({
			where: { id: f.receipt.assetId },
			data: { status: "DELETED", deletedAt: new Date() },
		});
		expect(await persistApprovedImageResult(input, db)).toBeNull();
	});
	it("can complete the same pending output after publication without resubmitting review", async () => {
		const f = await reviewed();
		const { createProviderOriginal } = await import("@repo/database");
		await createProviderOriginal(
			{
				jobId: f.job.id,
				ownerId: f.ownerId,
				assetId: f.receipt.assetId,
				objectKey: `provider-original-v1/users/${f.ownerId}/assets/${f.receipt.assetId}/original.png`,
				mimeType: "image/png",
				candidateKey: `${f.attempt.id}:0`,
				url: f.output.url,
			},
			db,
		);
		expect(
			await persistApprovedImageResult(
				{
					receipt: f.receipt,
					checksum: "d".repeat(64),
					bytes: 32,
					policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
					source: "callback",
				},
				db,
			),
		).toBeNull();
		expect(
			await persistApprovedImageResult(
				{
					receipt: f.receipt,
					checksum: "d".repeat(64),
					bytes: 32,
					policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				},
				db,
			),
		).toEqual({ archiveEventId: null });
		expect(
			(await db.mediaAsset.findUniqueOrThrow({ where: { id: f.receipt.assetId } })).status,
		).toBe("READY");
	});
	it("hashes the V2 finalizer's inspected stream without another source or review request", async () => {
		const f = await reviewed();
		await db.generationAttempt.update({
			where: { id: f.attempt.id },
			data: { requestSnapshot: { directOutputReview: true } },
		});
		vi.stubEnv("MEDIA_SAFETY_ADAPTER", "configured");
		vi.stubEnv("MODERATION_IMAGE_SEEAPI_ENABLED", "true");
		const body = png();
		const stream = Readable.from([body.subarray(0, 8), body.subarray(8)]);
		const request = vi.fn(async () => ({
			status: 200,
			headers: { "content-length": String(body.length) },
			stream,
		}));
		const unexpectedReview = vi.fn(async () => {
			throw new Error("The private receipt already has the final ALLOW decision");
		});
		const dependencies = createFinalizationDependencies(
			{ ...process.env, MEDIA_PROVIDER_ORIGINAL_DELIVERY_ENABLED: "true" },
			{
				database: db,
				directOriginalReview: true,
				storage: { openInspectedRemoteMedia },
				safety: Object.assign(new TestMediaSafetyAdapter(), {
					submitImage: unexpectedReview,
					retrieveImage: unexpectedReview,
				}),
				dispatchArchive: async () => {},
			},
		);
		const result = await runWithRemoteMediaTransport(
			{
				exactHostsOnly: true,
				resolve: async () => [{ family: 4, address: "8.8.8.8" }],
				request,
			},
			() =>
				runWithMediaJobEvents(
					jobEventsFixture({
						imageResult: async (jobId, action) => {
							expect(jobId).toBe(f.job.id);
							expect(action).toEqual({ read: "recovery" });
							return { status: 200, receipt: f.receipt };
						},
					}),
					() => finalizeMedia({ jobId: f.job.id, version: f.job.version }, dependencies),
				),
		);
		expect(request).toHaveBeenCalledOnce();
		expect(stream.destroyed).toBe(true);
		expect(unexpectedReview).not.toHaveBeenCalled();
		expect(result).toMatchObject({ outcome: "FINALIZED", readyOutputs: 1 });
		expect(
			await db.mediaAsset.findUniqueOrThrow({ where: { id: f.receipt.assetId } }),
		).toMatchObject({
			status: "READY",
			byteSize: BigInt(body.length),
			checksum: createHash("sha256").update(body).digest("hex"),
			verificationProviderTaskId: f.receipt.submission.moderationTaskId,
		});
		expect(
			await db.mediaOutputOrigin.findUniqueOrThrow({ where: { assetId: f.receipt.assetId } }),
		).toMatchObject({
			archiveState: "PENDING",
		});
	});
	it.each(["new", "accepted", "interrupted", "converted"])(
		"recovers a %s direct review using the accepted task without another POST",
		async (state) => {
			const f = await reviewed();
			const { createProviderOriginal } = await import("@repo/database");
			await createProviderOriginal(
				{
					jobId: f.job.id,
					ownerId: f.ownerId,
					assetId: f.receipt.assetId,
					objectKey: `provider-original-v1/users/${f.ownerId}/assets/${f.receipt.assetId}/original.png`,
					mimeType: "image/png",
					candidateKey: `${f.attempt.id}:0`,
					url: f.output.url,
				},
				db,
			);
			await db.generationAttempt.update({
				where: { id: f.attempt.id },
				data: { requestSnapshot: { directOutputReview: true } },
			});
			await db.mediaAsset.update({
				where: { id: f.receipt.assetId },
				data: {
					checksum: "a".repeat(64),
					byteSize: 32n,
					finalizedAt: new Date(),
					verificationGeneration: 1,
					verificationProvider: "seeapi",
					verificationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
					verificationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
					...(state === "new"
						? {}
						: {
								verificationSubmissionToken: f.receipt.submission.idempotency.key,
								verificationSubmissionUncertain: state === "interrupted",
								verificationSubmittedAt: new Date(),
								verificationProviderTaskId:
									state === "accepted" ? f.receipt.submission.moderationTaskId : null,
							}),
				},
			});
			const approved = f.receipt.decision!;
			if (state === "converted") {
				f.receipt.priorReview = {
					moderationTaskId: f.receipt.submission.moderationTaskId,
					idempotencyKey: f.receipt.submission.idempotency.key,
					decision: {
						decision: "ERROR",
						reasonCode: "MODERATION_MEDIA_INVALID",
						ruleVersion: f.receipt.submission.ruleVersion,
						evidence: {
							requestId: f.receipt.submission.moderationTaskId,
							models: ["nsfw-filter-2"],
							operations: 1,
							scores: {},
							seeapiFailure: {
								taskId: f.receipt.submission.moderationTaskId,
								status: "failed",
								code: "MEDIA_INVALID",
							},
						},
					},
				};
				await db.mediaAsset.update({
					where: { id: f.receipt.assetId },
					data: { verificationProviderTaskId: f.receipt.submission.moderationTaskId },
				});
				f.receipt.submission = {
					...f.receipt.submission,
					moderationTaskId: `converted-${f.attempt.id}`,
					idempotency: {
						...f.receipt.submission.idempotency,
						key: `converted-key-${f.attempt.id}`,
					},
				};
				approved.evidence!.requestId = f.receipt.submission.moderationTaskId;
				approved.evidence!.seeapi!.taskId = f.receipt.submission.moderationTaskId;
			}
			let saved = {
				...f.receipt,
				reviewInput: "thumbnail" as const,
				decision: undefined as typeof f.receipt.decision,
				approvedAt: undefined as number | undefined,
				preparedIdentity: { checksum: "a".repeat(64), bytes: 32 },
			};
			const publishedStates: string[] = [];
			const submit = vi.fn(async () => {
				throw new Error("Must adopt the accepted SeeAPI task");
			});
			const retrieve = vi.fn(async () => approved);
			const review = createDatabaseVerifyUploadDependencies(db, {
				moderationProvider: "seeapi",
				safety: Object.assign(new TestMediaSafetyAdapter(), {
					submitImage: submit,
					retrieveImage: retrieve,
				}),
				onVerificationError: (error) => {
					throw error;
				},
			});
			await runWithMediaJobEvents(
				jobEventsFixture({
					imageResult: async (jobId, body) => {
						expect(jobId).toBe(f.job.id);
						if ("query" in body) {
							expect(body.query).toEqual({
								taskId: saved.submission.moderationTaskId,
								due: saved.nextQueryAt,
							});
							expect(saved.decision).toBeUndefined();
							return { status: 204 };
						}
						if ("receipt" in body) {
							saved = mergeImageResult(saved, body.receipt) as typeof saved;
							if (body.receipt.decision?.decision === "ALLOW")
								publishedStates.push(
									(await db.mediaAsset.findUniqueOrThrow({ where: { id: f.receipt.assetId } }))
										.status,
								);
						}
						if ("read" in body) expect(body.read).toBe("recovery");
						return { status: 200, receipt: saved };
					},
				}),
				() => review.verify(f.receipt.assetId),
			);
			expect(submit).not.toHaveBeenCalled();
			expect(retrieve).toHaveBeenCalledOnce();
			expect(publishedStates.length).toBeGreaterThan(0);
			expect(publishedStates.every((value) => value === "VERIFYING")).toBe(true);
			expect(await db.mediaAsset.findUnique({ where: { id: f.receipt.assetId } })).toMatchObject({
				status: "READY",
				verificationProviderTaskId: f.receipt.submission.moderationTaskId,
				verificationSubmissionUncertain: false,
			});
		},
	);
	it("requires the exact registered guest grant and its current trial expiry before import", async () => {
		const f = await reviewed(true);
		const trial = await db.guestMediaTrial.findFirstOrThrow({ where: { consumedJobId: f.job.id } });
		const user = await db.user.create({
			data: {
				name: "Registered fixture",
				emailVerified: true,
				email: `${crypto.randomUUID()}@example.test`,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		const grant = await db.guestResultAccessGrant.create({
			data: {
				trialId: trial.id,
				guestJobId: f.job.id,
				registeredUserId: user.id,
				grantTokenHash: crypto.randomUUID(),
				expiresAt: trial.expiresAt,
			},
		});
		expect(
			(await getImageResultAccess(f.job.id, f.receipt.assetId, db, user.id))?.grantedUserId,
		).toBe(user.id);
		expect(
			(await getImageResultAccess(f.job.id, f.receipt.assetId, db, "other"))?.grantedUserId,
		).toBeNull();
		await db.guestResultAccessGrant.update({
			where: { id: grant.id },
			data: { expiresAt: new Date(trial.expiresAt.getTime() - 1_000) },
		});
		expect(
			(await getImageResultAccess(f.job.id, f.receipt.assetId, db, user.id))?.grantedUserId,
		).toBeNull();
		expect(await db.mediaAsset.findUnique({ where: { id: f.receipt.assetId } })).toBeNull();
	});
});

async function approve(assetId: string) {
	const review = createDatabaseVerifyUploadDependencies(db, {
		safety: new TestMediaSafetyAdapter("ALLOW"),
		moderationProvider: "test",
		prepareProviderImageModeration: async () => ({
			assetUrl: "data:image/jpeg;base64,AA==",
			bytes: 32,
			checksum: "a".repeat(64),
		}),
		headObject: async () => {
			throw new Error("R2 HEAD must not run");
		},
	});
	await review.verify(assetId);
}

async function preparedArchive(f: Awaited<ReturnType<typeof fixture>>) {
	return (
		await prepareTargetedEvent(
			{ eventId: f.dispatch.mock.calls[0]![0], workerId: `archive:${f.asset.id}` },
			{
				prepare: (input) => prepareWorkflowOutboxDelivery(input, db),
				resolve: async () => null,
				complete: (input) => completeWorkflowOutboxExecution(input, db),
			},
		)
	).preparedEvent!;
}

function archiveDelivery() {
	return {
		begin: (input: Parameters<typeof beginWorkflowOutboxExecution>[0]) =>
			beginWorkflowOutboxExecution(input, db),
		complete: (input: Parameters<typeof completeWorkflowOutboxExecution>[0]) =>
			completeWorkflowOutboxExecution(input, db),
		defer: (input: Parameters<typeof deferWorkflowOutboxExecution>[0]) =>
			deferWorkflowOutboxExecution(input, db),
		fail: (input: Parameters<typeof failWorkflowOutboxExecution>[0]) =>
			failWorkflowOutboxExecution(input, db),
		execute: (task: { payload: Record<string, unknown> }) =>
			archiveProviderOriginal(task.payload.assetId as string, db),
		recover: async () => ({ continuation: { eventIds: [] } }),
	};
}

describe("approved provider originals independent of archival", () => {
	it.each(["svg", "gif"] as const)(
		"keeps an invalid %s original private before any detector submission",
		async (format) => {
			const f = await seedOriginal();
			await db.generationJob.update({
				where: { id: f.job.id },
				data: {
					productKey: "image-gpt-image-2-6-flare",
					inputSnapshot: {
						skuKey: "gpt-image-2-6-flare-1k",
						aspectRatio: "1:1",
						outputFormat: format,
						...(format === "gif" ? { frameCount: 3, frameDurationMs: 200 } : {}),
					},
				},
			});
			const bytes =
				format === "gif"
					? twoFrameGif()
					: Buffer.from(
							'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><script>alert(1)</script></svg>',
						);
			const safety = new TestMediaSafetyAdapter("ALLOW");
			const submitted = vi.spyOn(safety, "moderateImage");
			const write = vi.fn(async () => {
				throw new Error("R2 must not gate review");
			});
			const dependencies = createFinalizationDependencies(
				{ ...process.env, MEDIA_PROVIDER_ORIGINAL_DELIVERY_ENABLED: "true" },
				{
					database: db,
					safety,
					directOriginalReview: true,
					dispatchArchive: async () => {},
					storage: {
						openInspectedRemoteMedia: async () => ({
							contentType: format === "gif" ? "image/gif" : "image/svg+xml",
							headers: { "content-length": String(bytes.length) },
							status: 200,
							url: new URL(f.output.url),
							stream: Readable.from([bytes]),
						}),
						tryWriteImmutableGenerationImage: write,
					},
				},
			);
			await finalizeMedia({ jobId: f.job.id, version: f.job.version }, dependencies);
			const asset = await db.mediaAsset.findFirstOrThrow({
				where: { ownerId: f.ownerId, kind: "OUTPUT" },
			});
			expect(asset.status).not.toBe("READY");
			expect(asset.verificationLastErrorCode).toBe(
				format === "gif" ? "OUTPUT_MEDIA_TYPE_MISMATCH" : "OUTPUT_MEDIA_TYPE_UNSUPPORTED",
			);
			expect(submitted).not.toHaveBeenCalled();
			expect(write).not.toHaveBeenCalled();
			expect(
				await db.assetModerationResult.count({ where: { assetId: asset.id, status: "APPROVED" } }),
			).toBe(0);
		},
	);
	it.each([
		[false, "image-nano-banana-2-lite", "png"],
		[true, "image-nano-banana-2-lite", "png"],
		[false, "image-gpt-image-2-6-flare", "png"],
		[false, "image-gpt-image-2-6-flare", "svg"],
		[false, "image-gpt-image-2-6-flare", "gif"],
	] as const)(
		"delivers the completed model output to READY in the same poll without an R2 write (guest=%s, product=%s, format=%s)",
		async (guest, productKey, format) => {
			const f = await seedOriginal(guest);
			if (productKey === "image-gpt-image-2-6-flare")
				await db.generationJob.update({
					where: { id: f.job.id },
					data: {
						productKey,
						inputSnapshot: {
							skuKey: "gpt-image-2-6-flare-1k",
							aspectRatio: "1:1",
							outputFormat: format,
							...(format === "gif" ? { frameCount: 2, frameDurationMs: 200 } : {}),
						},
					},
				});
			await db.outboxEvent.create({
				data: {
					aggregateType: "GENERATION_JOB",
					aggregateId: f.job.id,
					eventType: "GENERATION_FINALIZE",
					dedupeKey: `generation-finalize:${f.job.id}:${f.attempt.id}`,
					payload: { jobId: f.job.id, version: 0 },
				},
			});
			const bytes =
				format === "svg"
					? Buffer.from(
							'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="red"/></svg>',
						)
					: format === "gif"
						? twoFrameGif()
						: png();
			mocks.open.mockReset().mockImplementation(async () => ({
				contentType: format === "svg" ? "image/svg+xml" : `image/${format}`,
				headers: { "content-length": String(bytes.length) },
				status: 200,
				url: new URL(f.output.url),
				stream: Readable.from([bytes]),
			}));
			mocks.write.mockClear();
			vi.stubEnv("MEDIA_PROVIDER_ORIGINAL_DELIVERY_ENABLED", "true");
			// Exercise the deployed processor predicate with local deterministic bytes;
			// the real Cloudflare Images service is not invoked by this database test.
			const deliver = () =>
				runWithDatabaseClient(db, () =>
					runWithImageProcessor(
						{ ...createSharpImageProcessor(), key: guest ? "cloudflare-images" : "sharp" },
						() =>
							executePollingTick({ attemptId: f.attempt.id }, undefined, {
								workflowId: `workflow-${f.job.id}`,
							}),
					),
				);
			const delivered = await deliver();
			expect(delivered).toMatchObject({ done: true });
			expect(mocks.open).toHaveBeenCalledOnce();
			expect(mocks.write).not.toHaveBeenCalled();
			const asset = await db.mediaAsset.findFirstOrThrow({
				where: { ownerId: f.ownerId, kind: "OUTPUT" },
			});
			expect(asset).toMatchObject({ status: "READY", verificationAttemptCount: 1 });
			expect(await db.mediaOutputOrigin.findUnique({ where: { assetId: asset.id } })).toMatchObject(
				{ archiveState: "PENDING" },
			);
			expect(await db.creditReservation.findUnique({ where: { jobId: f.job.id } })).toMatchObject({
				status: "ACTIVE",
			});
			if (guest)
				expect(
					await getGuestJobSnapshot(
						{
							jobId: f.job.id,
							ownerId: f.ownerId,
							now: new Date(),
							verification: verificationBoundary(),
						},
						db,
					),
				).toMatchObject({ stage: "READY", approvedResult: { id: asset.id } });
			else
				expect(
					await getOwnedMediaAssetReadState(
						{ assetId: asset.id, ownerId: f.ownerId, verification: verificationBoundary() },
						db,
					),
				).toMatchObject({ readable: true });
			await deliver();
			expect(mocks.open).toHaveBeenCalledOnce();
			expect(await db.mediaAsset.count({ where: { ownerId: f.ownerId, kind: "OUTPUT" } })).toBe(1);
			// Direct completion retired the original and verification intents atomically.
			// The only remaining action is settlement, even after a lost poll response.
			const settlementEvent = await db.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `generation-settle:${f.job.id}` },
			});
			expect(delivered.continuation).toEqual({ eventIds: [settlementEvent.id] });
			const receipts = await db.outboxEvent.findMany({
				where: {
					aggregateId: { in: [f.job.id, asset.id] },
					eventType: {
						in: ["GENERATION_FINALIZE", "GENERATION_FINALIZE_RETRY", "MEDIA_ASSET_VERIFY"],
					},
				},
			});
			expect(receipts.map((e) => e.eventType).sort()).toEqual([
				"GENERATION_FINALIZE",
				"GENERATION_FINALIZE_RETRY",
				"MEDIA_ASSET_VERIFY",
			]);
			for (const receipt of receipts)
				expect(receipt).toMatchObject({
					status: "PROCESSED",
					processedAt: expect.any(Date),
					attempts: 0,
				});
			// No scanner or newly dispatched Workflow is used by this test.
			const events = [...delivered.continuation!.eventIds];
			const seen = new Set<string>();
			while (events.length) {
				const eventId = events.shift()!;
				if (seen.has(eventId)) continue;
				seen.add(eventId);
				expect(seen.size).toBeLessThan(10);
				const { preparedEvent: task } = await prepareTargetedEvent(
					{ eventId, workerId: `test:${f.job.id}` },
					{
						prepare: (input) => prepareWorkflowOutboxDelivery(input, db),
						resolve: async () => null,
						complete: (input) => completeWorkflowOutboxExecution(input, db),
					},
				);
				if (!task) continue;
				const result = (await runWithDatabaseClient(db, () =>
					executeTask(task, {
						attempt: 1,
						maxAttempts: 3,
						runId: `workflow-${f.job.id}`,
						workflowId: `workflow-${f.job.id}`,
					}),
				)) as { continuation?: unknown };
				events.push(...(parseTaskContinuation(result.continuation)?.eventIds ?? []));
			}
			expect(
				await db.outboxEvent.count({
					where: {
						aggregateId: { in: [f.job.id, asset.id] },
						eventType: {
							in: [
								"GENERATION_FINALIZE",
								"GENERATION_FINALIZE_RETRY",
								"GENERATION_SETTLE",
								"MEDIA_ASSET_VERIFY",
							],
						},
						status: { in: ["PENDING", "LEASED"] },
					},
				}),
			).toBe(0);
			expect(mocks.open).toHaveBeenCalledOnce();
			const settlement = { store: createDatabaseSettlementStore(db) };
			await settleGeneration({ jobId: f.job.id, version: 0 }, settlement);
			await settleGeneration({ jobId: f.job.id, version: 0 }, settlement);
			expect(await db.creditReservation.findUnique({ where: { jobId: f.job.id } })).toMatchObject({
				settledAmount: 5n,
			});
		},
	);

	it("finishes a short accepted SeeAPI review under one lease without writing a PENDING verdict", async () => {
		const f = await fixture();
		const { review, submit, retrieve, wait, taskId } = continuousReview(f.asset.id);
		await review.verify(f.asset.id);
		expect(submit).toHaveBeenCalledOnce();
		expect(retrieve).toHaveBeenCalledOnce();
		expect(wait).toHaveBeenCalledWith(1000);
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "READY",
			verificationAttemptCount: 1,
			verificationProviderTaskId: taskId,
		});
		expect(
			(
				await db.assetModerationResult.findMany({
					where: { assetId: f.asset.id },
					select: { status: true },
				})
			).map((row) => row.status),
		).toEqual(["APPROVED"]);
		// The approval transaction only queues finalization; it does not prepare settlement.
		expect(
			await db.outboxEvent.findUnique({ where: { dedupeKey: `generation-settle:${f.job.id}` } }),
		).toBeNull();
		expect(
			await db.outboxEvent.findFirst({
				where: { aggregateId: f.job.id, eventType: "GENERATION_FINALIZE_RETRY", status: "PENDING" },
			}),
		).not.toBeNull();
	});

	it("honors the two-second acceptance hint, then queries at one second without a further hint", async () => {
		const f = await fixture();
		const c = continuousReview(f.asset.id);
		const submit = c.submit.getMockImplementation()!;
		c.submit.mockImplementation(async (input) => ({
			...(await submit(input)),
			retryAfterMs: 2_000,
		}));
		c.retrieve.mockResolvedValueOnce({
			decision: "REVIEW",
			reasonCode: "IMAGE_PROCESSING",
			ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
		});
		await c.review.verify(f.asset.id);
		expect(c.wait.mock.calls.map(([delay]) => delay)).toEqual([2_000, 1_000]);
		expect(c.submit).toHaveBeenCalledOnce();
		expect(c.retrieve).toHaveBeenCalledTimes(2);
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "READY",
		});
	});
	it("persists a provider delay beyond the short-review budget without querying early", async () => {
		const f = await fixture();
		const c = continuousReview(f.asset.id);
		const submit = c.submit.getMockImplementation()!;
		c.submit.mockImplementation(async (input) => ({
			...(await submit(input)),
			retryAfterMs: 30_000,
		}));
		const before = Date.now();
		await c.review.verify(f.asset.id);
		expect(c.wait).not.toHaveBeenCalled();
		expect(c.retrieve).not.toHaveBeenCalled();
		expect(c.submit).toHaveBeenCalledOnce();
		const asset = await db.mediaAsset.findUniqueOrThrow({ where: { id: f.asset.id } });
		expect(asset).toMatchObject({
			status: "VERIFYING",
			verificationProviderTaskId: c.taskId,
			verificationLeaseToken: null,
		});
		expect(asset.verificationNextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before + 30_000);
	});
	it("returns to durable polling when a delayed timer exhausts the fifteen-second budget", async () => {
		const f = await fixture();
		const realNow = Date.now.bind(Date);
		let elapsed = 0;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + elapsed);
		try {
			const c = continuousReview(
				f.asset.id,
				"ALLOW",
				vi.fn(async () => {
					elapsed = 16_000;
				}),
			);
			await c.review.verify(f.asset.id);
			expect(c.retrieve).not.toHaveBeenCalled();
			expect(c.submit).toHaveBeenCalledOnce();
			expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
				status: "VERIFYING",
				verificationProviderTaskId: c.taskId,
				verificationLeaseToken: null,
			});
		} finally {
			clock.mockRestore();
		}
	});
	it("returns a slow review to durable polling and never resubmits its accepted task", async () => {
		const f = await fixture();
		const c = continuousReview(f.asset.id, "REVIEW");
		await c.review.verify(f.asset.id);
		expect(c.submit).toHaveBeenCalledOnce();
		expect(c.retrieve).toHaveBeenCalledTimes(15);
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "VERIFYING",
			verificationProviderTaskId: c.taskId,
			verificationLeaseToken: null,
		});
		c.retrieve.mockImplementationOnce(async ({ ruleVersion }) => ({
			decision: "ALLOW",
			reasonCode: "NO_POLICY_MATCH",
			ruleVersion,
		}));
		await db.mediaAsset.update({
			where: { id: f.asset.id },
			data: { verificationNextAttemptAt: new Date(0) },
		});
		await c.review.verify(f.asset.id, { queryOnly: true });
		expect(c.submit).toHaveBeenCalledOnce();
		expect(c.prepare).toHaveBeenCalledOnce();
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "READY",
		});
	});

	it("stops short polling when the verification lease is lost, retaining the task for query-only recovery", async () => {
		const f = await fixture();
		const wait = vi.fn(async () => {
			await db.mediaAsset.update({
				where: { id: f.asset.id },
				data: { verificationLeasedUntil: new Date(0) },
			});
		});
		const c = continuousReview(f.asset.id, "ALLOW", wait);
		expect(await c.review.verify(f.asset.id, { workflowId: `review-${f.job.id}` })).toMatchObject({
			phaseOwnershipLost: true,
		});
		expect(c.submit).toHaveBeenCalledOnce();
		expect(c.retrieve).not.toHaveBeenCalled();
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "VERIFYING",
			verificationProviderTaskId: c.taskId,
		});
	});

	it("keeps a rejected continuous review private", async () => {
		const f = await fixture();
		const c = continuousReview(f.asset.id, "REJECT");
		await c.review.verify(f.asset.id);
		expect(c.retrieve).toHaveBeenCalledOnce();
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "QUARANTINED",
		});
		expect(
			await getOwnedMediaAssetReadState(
				{
					assetId: f.asset.id,
					ownerId: f.job.ownerId,
					verification: { ...verificationBoundary(), provider: "seeapi" },
				},
				db,
			),
		).toMatchObject({ readable: false });
	});

	it("reads only the latest certain Kie success and its owner-bound guest expiration", async () => {
		const { job, attempt } = await seedOriginal(true);
		const read = () => readStreamingImageFinalization({ attemptId: attempt.id }, db);
		const trial = await db.guestMediaTrial.findUniqueOrThrow({ where: { consumedJobId: job.id } });
		expect(await read()).toMatchObject({
			jobId: job.id,
			attemptId: attempt.id,
			guestTrialId: trial.id,
			guestExpiresAt: trial.expiresAt,
		});
		await db.generationAttempt.update({
			where: { id: attempt.id },
			data: { uncertainSubmission: true },
		});
		expect(await read()).toBeNull();
		await db.generationAttempt.update({
			where: { id: attempt.id },
			data: { uncertainSubmission: false },
		});
		await db.generationAttempt.create({
			data: {
				jobId: job.id,
				attemptNumber: 2,
				provider: "kie",
				providerModelId: "nano-banana-2-lite",
				status: "SUCCEEDED",
				requestSnapshot: {},
			},
		});
		expect(await read()).toBeNull();
	});
	it.each([
		"outputTransferToken",
		"outputTransferLeaseExpiresAt",
		"outputStagingObjectKey",
		"outputPromotionMultipartUploadId",
	])("keeps %s recovery on the guarded transfer path", async (field) => {
		const { job, attempt, ownerId } = await seedOriginal();
		const assetId = imageResultAssetId(job.id, attempt.id);
		const key = `${attempt.id}:0`;
		const store = createDatabaseFinalizationStore(db);
		await db.mediaAsset.create({
			data: {
				id: assetId,
				ownerType: "USER",
				ownerId,
				kind: "OUTPUT",
				status: "VERIFYING",
				objectKey: `users/${ownerId}/assets/${assetId}/original.png`,
				mimeType: "image/png",
				byteSize: 0n,
				sourceUrl: `provider-output:${key}`,
				[field]: field === "outputTransferLeaseExpiresAt" ? new Date() : crypto.randomUUID(),
			},
		});
		expect(await store.inspectCandidate(job.id, key)).toMatchObject({
			assetId,
			placeholder: { transferInProgress: true },
		});
		await db.mediaAsset.update({ where: { id: assetId }, data: { ownerId: crypto.randomUUID() } });
		await expect(store.inspectCandidate(job.id, key)).rejects.toThrow(
			"OUTPUT_CANDIDATE_IDENTITY_CONFLICT",
		);
	});
	it("reads the output contract without the prompt or reference data", async () => {
		const { job, attempt } = await seedOriginal();
		const input = {
			skuKey: "gpt-image-2-6-flare-1k",
			aspectRatio: "1:1",
			outputFormat: "gif",
			frameCount: 4,
			frameDurationMs: 200,
		};
		await db.generationJob.update({
			where: { id: job.id },
			data: {
				productKey: "image-gpt-image-2-6-flare",
				inputSnapshot: { ...input, prompt: "private", references: ["private"] },
			},
		});
		const store = createDatabaseFinalizationStore(db);
		const target = await store.inspectCandidate(job.id, `${attempt.id}:0`);
		expect("inputSnapshot" in target && target.inputSnapshot).toEqual(input);
	});
	it("does not switch to storage transfer after an unknown original-source failure", async () => {
		const f = await seedOriginal();
		let queriesBeforeOpen = 0;
		const start = queryCount;
		mocks.open.mockReset().mockImplementation(async () => {
			queriesBeforeOpen = queryCount - start;
			throw new Error("unknown source transport failure");
		});
		mocks.write.mockClear();
		const continuation = await deliverCompletedProviderOriginal(
			f.attempt.id,
			db,
			{ workflowId: `workflow-${f.job.id}` },
			{ ...process.env, MEDIA_PROVIDER_ORIGINAL_DELIVERY_ENABLED: "true" },
		);
		expect(continuation).not.toBeNull();
		expect(queriesBeforeOpen).toBe(2);
		expect(mocks.open).toHaveBeenCalledOnce();
		expect(mocks.write).not.toHaveBeenCalled();
		expect(await db.mediaAsset.count({ where: { ownerId: f.ownerId, kind: "OUTPUT" } })).toBe(0);
		expect(await db.creditReservation.findUnique({ where: { jobId: f.job.id } })).toMatchObject({
			status: "ACTIVE",
		});
	});

	it("submits SeeAPI before archival and retrieves the same accepted task without preparing or submitting twice", async () => {
		const f = await fixture();
		const taskId = `review_${f.asset.id}`;
		const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
			const pending = init?.method === "POST";
			return Response.json({
				id: taskId,
				object: "inference",
				model: "nsfw-filter-2",
				endpoint: "image-moderation",
				provider: "seeapi",
				status: pending ? "processing" : "succeeded",
				result: pending
					? null
					: { type: "json", data: { flagged: false, categories: { nsfw: [], special_care: [] } } },
				error: null,
			});
		});
		const adapter = new SeeapiSafetyAdapter({ apiKey: "fixture-only", fetch: fetcher });
		const prepare = vi.fn(async () => ({
			assetUrl: "data:image/jpeg;base64,AA==",
			bytes: 32,
			checksum: "a".repeat(64),
		}));
		const review = createDatabaseVerifyUploadDependencies(db, {
			moderationProvider: "seeapi",
			safety: Object.assign(new TestMediaSafetyAdapter("ERROR"), {
				imageInputProfile: "seeapi-nsfw-filter-2" as const,
				submitImage: adapter.submitImage.bind(adapter),
				retrieveImage: adapter.retrieveImage.bind(adapter),
			}),
			prepareProviderImageModeration: prepare,
			environment: {
				...process.env,
				NEXT_PUBLIC_SAAS_URL: "https://app.test",
				WORKFLOWS_DISPATCH_SECRET: "fixture-only-secret-at-least-32-characters",
				SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({ whkey_test: `whsec_${"k".repeat(20)}` }),
			},
		});
		await review.verify(f.asset.id);
		expect(fetcher).toHaveBeenCalledOnce();
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "VERIFYING",
			verificationProviderTaskId: taskId,
		});
		await db.mediaAsset.update({
			where: { id: f.asset.id },
			data: { verificationNextAttemptAt: new Date(0) },
		});
		await review.verify(f.asset.id, { queryOnly: true });
		expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET"]);
		expect(prepare).toHaveBeenCalledOnce();
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "READY",
		});
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId: f.asset.id } })).toMatchObject(
			{ archiveState: "PENDING" },
		);
	});

	it("makes the guest watermarked result ready without a clean R2 staging object", async () => {
		// Exercise the Workers-only producer predicate; external image bytes are
		// covered separately by the storage test, not claimed as a live Images test.
		const f = await runWithImageProcessor(
			{ ...createSharpImageProcessor(), key: "cloudflare-images" },
			() => fixture(undefined, true),
		);
		expect(f.write).not.toHaveBeenCalled();
		await approve(f.asset.id);
		const asset = await db.mediaAsset.findUniqueOrThrow({ where: { id: f.asset.id } });
		expect(asset).toMatchObject({
			status: "READY",
			retentionClass: "GUEST_TRIAL",
			watermarkVersion: "ezpic-guest-origin-v1",
			cleanStagingDeletedAt: null,
			outputStagingObjectKey: null,
		});
		expect(asset.watermarkedAt).toBeInstanceOf(Date);
		const attempt = await db.generationAttempt.findFirstOrThrow({ where: { jobId: f.job.id } });
		expect(
			await createDatabaseFinalizationStore(db).inspectCandidate(f.job.id, `${attempt.id}:0`),
		).toMatchObject({ approved: true });
		await settleGeneration(
			{ jobId: f.job.id, version: f.job.version },
			{ store: createDatabaseSettlementStore(db) },
		);
		expect(await db.generationJob.findUnique({ where: { id: f.job.id } })).toMatchObject({
			status: "SUCCEEDED",
		});
	});

	it("continues to review while the managed archive wake is still in flight", async () => {
		let finish!: () => void;
		const pending: Promise<unknown>[] = [];
		const f = await runWithRequestDefer(
			(work) => {
				pending.push(work);
			},
			() =>
				fixture(
					() =>
						new Promise<void>((resolve) => {
							finish = resolve;
						}),
				),
		);
		try {
			expect(pending).toHaveLength(1);
			await approve(f.asset.id);
			expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
				status: "READY",
			});
		} finally {
			finish();
			await Promise.all(pending);
		}
	});

	it("completes review and settlement while a receipt-bound R2 write is stalled, then ACKs the same archive once", async () => {
		const f = await fixture();
		const task = await preparedArchive(f);
		let finish!: () => void;
		mocks.write.mockImplementationOnce(async (input: { reserve(bytes: number): Promise<void> }) => {
			await input.reserve(32);
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
			return { bytes: 32, sha256: "a".repeat(64), etag: '"stored"', versionId: null };
		});
		const running = executeTargetedEvent(task, archiveDelivery());
		try {
			await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
			await approve(f.asset.id);
			await settleGeneration(
				{ jobId: f.job.id, version: f.job.version },
				{ store: createDatabaseSettlementStore(db) },
			);
			expect(await db.generationJob.findUnique({ where: { id: f.job.id } })).toMatchObject({
				status: "SUCCEEDED",
			});
			expect(
				await db.mediaOutputOrigin.findUnique({ where: { assetId: f.asset.id } }),
			).toMatchObject({ archiveState: "PENDING" });
		} finally {
			finish?.();
			await running;
		}
		expect(
			await db.outboxEvent.findUnique({ where: { id: task.outboxReceipt!.eventId } }),
		).toMatchObject({ status: "PROCESSED" });
		const count = mocks.write.mock.calls.length;
		await executeTargetedEvent(task, archiveDelivery());
		expect(mocks.write).toHaveBeenCalledTimes(count);
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId: f.asset.id } })).toMatchObject(
			{ archiveState: "ARCHIVED" },
		);
	});

	it("recovers a lost begin/preflight before an archive lease exists without reopening paid work", async () => {
		const f = await fixture();
		const task = await preparedArchive(f);
		await beginWorkflowOutboxExecution({ ...task.outboxReceipt!, timeoutSeconds: 900 }, db);
		await recoverProviderOriginalArchives(db);
		expect(
			await db.outboxEvent.findUnique({ where: { id: task.outboxReceipt!.eventId } }),
		).toMatchObject({ status: "LEASED" });
		await db.outboxEvent.update({
			where: { id: task.outboxReceipt!.eventId },
			data: { leasedUntil: new Date(0) },
		});
		await recoverProviderOriginalArchives(db);
		expect(
			await db.outboxEvent.findUnique({ where: { id: task.outboxReceipt!.eventId } }),
		).toMatchObject({ status: "PENDING", lastError: null, leaseToken: null });
		expect(await preparedArchive(f)).toMatchObject({
			taskId: "media-archive-output",
			payload: { assetId: f.asset.id },
		});
	});

	it("retains successful output when archival fails and queues only an archival retry", async () => {
		const f = await fixture();
		await approve(f.asset.id);
		await settleGeneration(
			{ jobId: f.job.id, version: f.job.version },
			{ store: createDatabaseSettlementStore(db) },
		);
		mocks.write.mockRejectedValueOnce(new Error("R2 unavailable"));
		const result = (await executeTargetedEvent(await preparedArchive(f), archiveDelivery())) as {
			continuation: { eventIds: string[] };
		};
		expect(result.continuation.eventIds).toHaveLength(1);
		expect(
			await db.outboxEvent.findUnique({ where: { id: result.continuation.eventIds[0] } }),
		).toMatchObject({ eventType: "MEDIA_OUTPUT_ARCHIVE" });
		expect(await db.generationJob.findUnique({ where: { id: f.job.id } })).toMatchObject({
			status: "SUCCEEDED",
		});
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "READY",
		});
	});

	it("recovers a scanned enqueue whose Workflow died before claiming storage", async () => {
		const f = await fixture();
		const eventId = f.dispatch.mock.calls[0]![0];
		await db.outboxEvent.update({
			where: { id: eventId },
			data: { status: "PROCESSED", createdAt: new Date(0) },
		});
		await db.generationJob.update({ where: { id: f.job.id }, data: { status: "SUCCEEDED" } });
		await recoverProviderOriginalArchives(db);
		await recoverProviderOriginalArchives(db);
		const pending = await db.outboxEvent.findMany({
			where: { eventType: "MEDIA_OUTPUT_ARCHIVE", aggregateId: f.asset.id, status: "PENDING" },
		});
		expect(pending).toHaveLength(1);
		expect(pending[0]!.id).not.toBe(eventId);
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId: f.asset.id } })).toMatchObject(
			{ attempts: 1, lastErrorCode: "ORIGINAL_ARCHIVE_EXECUTION_LOST" },
		);
	});

	it("streams one inspected original using one preflight and one clocked read per locked transaction", async () => {
		const f = await fixture();
		const statements: string[] = [];
		const client = new PrismaClient({
			adapter: new PrismaPg({ connectionString: process.env.TEST_DATABASE_URL!, max: 1 }),
			log: [{ level: "query", emit: "event" }],
		});
		client.$on("query", ({ query }) => statements.push(query));
		const bytes = png();
		const checksum = createHash("sha256").update(bytes).digest("hex");
		const stream = Readable.from([bytes]);
		mocks.open.mockResolvedValueOnce({
			contentType: "image/png",
			headers: { "content-length": String(bytes.length) },
			stream,
		});
		mocks.write.mockImplementationOnce(async (input: { reserve(bytes: number): Promise<void> }) => {
			await input.reserve(bytes.length);
			return { bytes: bytes.length, sha256: checksum, etag: '"stored"', versionId: null };
		});
		try {
			expect(await archiveProviderOriginal(f.asset.id, client, process.env, "stream")).toEqual({
				continuation: { eventIds: [] },
			});
			expect(stream.destroyed).toBe(true);
			const reads = statements.filter((sql) =>
				/FROM "media_asset" a JOIN "media_output_origin" o/.test(sql),
			);
			expect(reads).toHaveLength(3);
			expect(reads.filter((sql) => sql.includes('o."url"'))).toHaveLength(2);
			expect(reads.slice(1).every((sql) => sql.includes('clock_timestamp() AS "now"'))).toBe(true);
			const locks = statements.filter((sql) => sql.includes("FOR UPDATE OF o"));
			expect(locks).toHaveLength(2);
			expect(statements.filter((sql) => sql === "COMMIT")).toHaveLength(2);
			expect(statements.some((sql) => sql.includes("FROM subscription"))).toBe(false);
			expect(mocks.write).toHaveBeenCalledWith(expect.objectContaining({ freshClaim: true }));
			expect(
				await db.mediaOutputOrigin.findUnique({ where: { assetId: f.asset.id } }),
			).toMatchObject({
				archiveState: "ARCHIVED",
				archiveChecksum: checksum,
				archiveBytes: BigInt(bytes.length),
				leaseToken: null,
				leasedUntil: null,
				attempts: 1,
			});
			expect(
				await db.storageUsageReservation.findUnique({
					where: { referenceKey: `generation-output:${f.asset.id}` },
				}),
			).toMatchObject({ status: "COMMITTED", bytes: BigInt(bytes.length) });
		} finally {
			await client.$disconnect();
		}
	});

	it.each(["quota", "source", "type", "owner", "guest", "retry"] as const)(
		"does not pre-reserve an ineligible stream (%s)",
		async (reason) => {
			const f = await fixture();
			const assetId = f.asset.id;
			if (reason === "guest")
				await db.mediaAsset.update({
					where: { id: assetId },
					data: { retentionClass: "GUEST_TRIAL" },
				});
			if (reason === "retry")
				await db.mediaOutputOrigin.update({ where: { assetId }, data: { attempts: 1 } });
			const { url } = await db.mediaOutputOrigin.findUniqueOrThrow({ where: { assetId } });
			const claim = await claimProviderOriginalArchive(assetId, db, {
				bytes: 32,
				maximumStorageBytes: reason === "quota" ? 1n : 1_000_000n,
				url: reason === "source" ? "different" : url,
				ownerId: reason === "owner" ? "different" : f.job.ownerId,
				mimeType: reason === "type" ? "image/jpeg" : f.asset.mimeType,
			});
			expect(claim?.token).toBeTruthy();
			expect(claim?.reservedBytes).toBeUndefined();
			expect(
				await db.storageUsageReservation.count({
					where: { referenceKey: `generation-output:${assetId}` },
				}),
			).toBe(0);
			expect(await retryProviderOriginalArchive(assetId, claim!.token, db)).toBeTruthy();
		},
	);

	it("rejects another owner's reservation and an expired completion, then resumes only the recovered lease", async () => {
		const f = await fixture();
		const assetId = f.asset.id;
		const claim = (await claimProviderOriginalArchive(assetId, db))!;
		const input = { assetId, ownerId: f.job.ownerId, token: claim.token, bytes: 32 };
		const reserve = { ...input, maximumStorageBytes: 1_000_000n };
		const complete = { ...input, checksum: "a".repeat(64), etag: null, versionId: null };
		await expect(claimProviderOriginalArchive(assetId, db)).rejects.toThrow(
			"ORIGINAL_ARCHIVE_LEASE_HELD",
		);
		await expect(
			reserveProviderOriginalArchive({ ...reserve, ownerId: "other" }, db),
		).rejects.toThrow("ORIGINAL_ARCHIVE_FENCE_LOST");
		await expect(completeProviderOriginalArchive(complete, db)).rejects.toThrow(
			"ORIGINAL_ARCHIVE_RESERVATION_LOST",
		);
		await reserveProviderOriginalArchive(reserve, db);
		await expect(completeProviderOriginalArchive({ ...complete, bytes: 33 }, db)).rejects.toThrow(
			"ORIGINAL_ARCHIVE_RESERVATION_LOST",
		);
		await expect(
			completeProviderOriginalArchive({ ...complete, ownerId: "other" }, db),
		).rejects.toThrow("ORIGINAL_ARCHIVE_FENCE_LOST");
		await db.mediaOutputOrigin.update({ where: { assetId }, data: { leasedUntil: new Date(0) } });
		await expect(reserveProviderOriginalArchive(reserve, db)).rejects.toThrow(
			"ORIGINAL_ARCHIVE_FENCE_LOST",
		);
		await expect(completeProviderOriginalArchive(complete, db)).rejects.toThrow(
			"ORIGINAL_ARCHIVE_FENCE_LOST",
		);
		expect(
			await db.storageUsageReservation.findUnique({
				where: { referenceKey: `generation-output:${assetId}` },
			}),
		).toMatchObject({ status: "ACTIVE", bytes: 32n });
		const next = (await claimProviderOriginalArchive(assetId, db))!;
		expect(next.token).not.toBe(claim.token);
		await expect(completeProviderOriginalArchive(complete, db)).rejects.toThrow(
			"ORIGINAL_ARCHIVE_FENCE_LOST",
		);
		await reserveProviderOriginalArchive({ ...reserve, token: next.token }, db);
		await completeProviderOriginalArchive({ ...complete, token: next.token }, db);
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId } })).toMatchObject({
			archiveState: "ARCHIVED",
			archiveChecksum: complete.checksum,
			attempts: 2,
		});
	});

	it("marks an archive-first checksum mismatch without approving the different archived copy", async () => {
		const f = await fixture();
		const claim = (await claimProviderOriginalArchive(f.asset.id, db))!;
		await reserveProviderOriginalArchive(
			{
				assetId: f.asset.id,
				ownerId: f.job.ownerId,
				token: claim.token,
				bytes: 32,
				maximumStorageBytes: 1_000_000n,
			},
			db,
		);
		await completeProviderOriginalArchive(
			{
				assetId: f.asset.id,
				ownerId: f.job.ownerId,
				token: claim.token,
				bytes: 32,
				checksum: "b".repeat(64),
				etag: null,
				versionId: null,
			},
			db,
		);
		await approve(f.asset.id);
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId: f.asset.id } })).toMatchObject(
			{ archiveState: "FAILED", lastErrorCode: "ORIGINAL_ARCHIVE_IDENTITY_CHANGED" },
		);
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "READY",
			checksum: "a".repeat(64),
		});
	});

	it("meters a write that finishes after deletion and durably queues its exact cleanup", async () => {
		const f = await fixture();
		const claim = (await claimProviderOriginalArchive(f.asset.id, db))!;
		await reserveProviderOriginalArchive(
			{
				assetId: f.asset.id,
				ownerId: f.job.ownerId,
				token: claim.token,
				bytes: 32,
				maximumStorageBytes: 1_000_000n,
			},
			db,
		);
		await db.mediaAsset.update({
			where: { id: f.asset.id },
			data: { status: "DELETED", deletedAt: new Date() },
		});
		await db.storageUsageReservation.update({
			where: { referenceKey: `generation-output:${f.asset.id}` },
			data: { status: "RELEASED", releasedAt: new Date() },
		});
		await db.mediaOutputOrigin.update({
			where: { assetId: f.asset.id },
			data: { leaseToken: null, leasedUntil: null },
		});
		await completeProviderOriginalArchive(
			{
				assetId: f.asset.id,
				ownerId: f.job.ownerId,
				token: claim.token,
				bytes: 32,
				checksum: "a".repeat(64),
				etag: null,
				versionId: null,
			},
			db,
		);
		expect(
			await db.storageUsageReservation.findUnique({
				where: { referenceKey: `generation-output:${f.asset.id}` },
			}),
		).toMatchObject({ status: "COMMITTED", bytes: 32n });
		expect(
			await db.outboxEvent.findFirst({
				where: { aggregateId: f.asset.id, eventType: "MEDIA_OBJECT_DELETE" },
			}),
		).toMatchObject({ payload: { objectKey: f.asset.objectKey } });
		expect(await claimProviderOriginalArchive(f.asset.id, db)).toBeNull();
	});

	it("starts review without a storage PUT and settles exactly once while R2 remains pending", async () => {
		const f = await fixture();
		expect(f.result.outcome).toBe("WAITING_MODERATION");
		expect(f.write).not.toHaveBeenCalled();
		expect(f.dispatch).toHaveBeenCalledOnce();
		const archiveId = f.dispatch.mock.calls[0]![0];
		expect(
			await prepareWorkflowOutboxDelivery({ eventId: archiveId, workerId: "archive-test" }, db),
		).toMatchObject({ event: { eventType: "MEDIA_OUTPUT_ARCHIVE" } });
		const review = createDatabaseVerifyUploadDependencies(db, {
			safety: new TestMediaSafetyAdapter("ALLOW"),
			moderationProvider: "test",
			prepareProviderImageModeration: async () => ({
				assetUrl: "data:image/jpeg;base64,AA==",
				bytes: 32,
				checksum: "a".repeat(64),
			}),
			headObject: async () => {
				throw new Error("R2 HEAD must not run");
			},
			inspectPrivateMediaObject: async () => {
				throw new Error("R2 inspection must not run");
			},
		});
		await review.verify(f.asset.id);
		const ready = await db.mediaAsset.findUniqueOrThrow({ where: { id: f.asset.id } });
		expect(ready.status).toBe("READY");
		expect(ready.checksum).toBe("a".repeat(64));
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId: f.asset.id } })).toMatchObject(
			{ archiveState: "PENDING", archivedAt: null },
		);
		const finalizer = createDatabaseFinalizationStore(db);
		expect(
			await finalizer.inspectCandidate(
				f.job.id,
				`${(await db.generationAttempt.findFirstOrThrow({ where: { jobId: f.job.id } })).id}:0`,
			),
		).toMatchObject({ approved: true });
		const store = createDatabaseSettlementStore(db);
		await settleGeneration({ jobId: f.job.id, version: f.job.version }, { store });
		await settleGeneration({ jobId: f.job.id, version: f.job.version }, { store });
		expect(await db.generationJob.findUnique({ where: { id: f.job.id } })).toMatchObject({
			status: "SUCCEEDED",
		});
		expect(await db.creditReservation.findUnique({ where: { jobId: f.job.id } })).toMatchObject({
			settledAmount: 5n,
		});
	});

	it("archives independently, retains the detector identity, and recovers expired leases after job success", async () => {
		const f = await fixture();
		const claim = await claimProviderOriginalArchive(f.asset.id, db);
		expect(claim).not.toBeNull();
		await reserveProviderOriginalArchive(
			{
				assetId: f.asset.id,
				ownerId: f.job.ownerId,
				token: claim!.token,
				bytes: 32,
				maximumStorageBytes: 1_000_000n,
			},
			db,
		);
		await db.mediaAsset.update({ where: { id: f.asset.id }, data: { checksum: "a".repeat(64) } });
		await completeProviderOriginalArchive(
			{
				assetId: f.asset.id,
				ownerId: f.job.ownerId,
				token: claim!.token,
				bytes: 32,
				checksum: "b".repeat(64),
				etag: null,
				versionId: null,
			},
			db,
		);
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			checksum: "a".repeat(64),
			status: "VERIFYING",
		});
		expect(await db.mediaOutputOrigin.findUnique({ where: { assetId: f.asset.id } })).toMatchObject(
			{ archiveChecksum: "b".repeat(64) },
		);
		const other = await fixture();
		const lease = await claimProviderOriginalArchive(other.asset.id, db);
		await db.generationJob.update({ where: { id: other.job.id }, data: { status: "SUCCEEDED" } });
		await db.mediaOutputOrigin.update({
			where: { assetId: other.asset.id },
			data: { leasedUntil: new Date(0) },
		});
		await recoverProviderOriginalArchives(db);
		expect(
			await db.mediaOutputOrigin.findUnique({ where: { assetId: other.asset.id } }),
		).toMatchObject({ leaseToken: null, archiveState: "PENDING" });
		expect(await retryProviderOriginalArchive(other.asset.id, lease!.token, db)).toBeNull();
	});

	it("keeps rejected output private even when the R2 copy is complete", async () => {
		const f = await fixture();
		const review = createDatabaseVerifyUploadDependencies(db, {
			safety: new TestMediaSafetyAdapter("REJECT"),
			moderationProvider: "test",
			prepareProviderImageModeration: async () => ({
				assetUrl: "data:image/jpeg;base64,AA==",
				bytes: 32,
				checksum: "c".repeat(64),
			}),
		});
		await review.verify(f.asset.id);
		expect(await db.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({
			status: "QUARANTINED",
		});
	});
});
