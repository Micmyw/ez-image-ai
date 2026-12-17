import { PrismaPg } from "@prisma/adapter-pg";
import { SeeapiSafetyAdapter, TestMediaSafetyAdapter, type ModerationSubmission } from "@repo/ai";
import {
	createMediaUploadSessionTransaction,
	completeMediaUploadSessionTransaction,
	getImagePhaseOwner,
	prepareWorkflowOutboxDelivery,
	wakeImageModeration,
	type ImagePhaseOwner,
} from "@repo/database";
import {
	createWorkerDatabaseScope,
	getDatabaseClient,
	runWithDatabaseClient,
	runWithDatabaseClientConstructionObserver,
} from "@repo/database/client";
import { PrismaClient } from "@repo/database/generated-client";
import {
	recoverImageVerificationPersistence,
	readImageVerificationQueryRecovery,
} from "@repo/database/media-verification-persistence-recovery";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { parsePollingTickResult } from "../orchestration/contracts";
import { executeTask } from "../orchestration/executor";
import { verifyImageModerationCallbackUrl } from "../orchestration/image-moderation-callback-auth";
import { parseEventDeliveryResult } from "../orchestration/registry";
import {
	createDatabaseVerifyUploadDependencies,
	databaseVerifyUploadDependencies,
} from "../runtime";

type VerificationOptions = NonNullable<
	Parameters<typeof createDatabaseVerifyUploadDependencies>[1]
>;
const callbackEnvironment = {
	NEXT_PUBLIC_SAAS_URL: "https://verification-fixture.example",
	WORKFLOWS_DISPATCH_SECRET: "verification-fixture-secret-00000000000000",
	SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({ whkey_local: "whsec_local-fixture-key-00000000" }),
};

describe("verification submission fast path with real PostgreSQL", () => {
	let client: PrismaClient;
	let databaseReady = false;
	const assetIds: string[] = [];
	const jobIds: string[] = [];
	const providerNames: string[] = [];

	beforeAll(async () => {
		const connectionString = process.env.TEST_DATABASE_URL;
		if (!connectionString) throw new Error("EXPLICIT_TEST_DATABASE_REQUIRED");
		const url = new URL(connectionString);
		if (
			!["postgres:", "postgresql:"].includes(url.protocol) ||
			url.hostname !== "127.0.0.1" ||
			url.port !== "55432" ||
			url.search ||
			url.hash ||
			(url.pathname !== "/scanless_phase_owner_migration_test" &&
				url.pathname !== "/ai_media_foundation_test" &&
				!/^\/ezpic_[a-z0-9_]+_test$/.test(url.pathname))
		)
			throw new Error("UNSAFE_TEST_DATABASE");
		client = new PrismaClient({ adapter: new PrismaPg({ connectionString, max: 6 }) });
		await client.$queryRaw`SELECT 1`;
		databaseReady = true;
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
	afterAll(async () => {
		if (!client) return;
		try {
			if (!databaseReady) return;
			const incidents = await client.moderationIncident.findMany({
				where: { provider: { in: providerNames } },
				select: { id: true },
			});
			await client.mediaWorkflowPhaseOwner.deleteMany({ where: { subjectId: { in: assetIds } } });
			await client.outboxEvent.deleteMany({
				where: { aggregateId: { in: [...assetIds, ...jobIds, ...incidents.map(({ id }) => id)] } },
			});
			// Evidence remains append-only; approved/error fixtures stay in this disposable database.
			await client.mediaAsset.deleteMany({
				where: {
					id: { in: assetIds },
					moderationResults: { none: {} },
					jobBindings: { none: {} },
				},
			});
		} finally {
			await client.$disconnect();
		}
	});

	async function fixture(
		input: {
			kind?: "INPUT" | "OUTPUT";
			guest?: boolean;
			callback?: boolean;
			status?: "queued" | "processing" | "succeeded" | "unknown";
			legacyAdapter?: boolean;
			provider?: "isolated";
		} = {},
	) {
		const assetId = crypto.randomUUID();
		const taskId = `moderation-${assetId}`;
		const provider = input.provider === "isolated" ? `fast-path-${assetId}` : "seeapi";
		assetIds.push(assetId);
		if (provider !== "seeapi") providerNames.push(provider);
		if (input.guest) {
			const ownerId = "owner-" + assetId;
			const sessionId = crypto.randomUUID();
			const token = crypto.randomUUID();
			const checksum = "a".repeat(64);
			await createMediaUploadSessionTransaction(
				{
					assetId,
					sessionId,
					ownerType: "USER",
					ownerId,
					kind: "INPUT",
					verificationEngine: "legacy",
					objectKey: `users/${ownerId}/assets/${assetId}/original.png`,
					stagingObjectKey: `users/${ownerId}/staging/${sessionId}/nonce.png`,
					mimeType: "image/png",
					expectedBytes: 16n,
					tokenHash: crypto.randomUUID(),
					expiresAt: new Date(Date.now() + 60_000),
					multipartUploadId: null,
					limits: { maximumActiveSessions: 5, maximumReservedBytes: 1_000_000n },
					guest: {
						finalizationToken: token,
						capabilityVersion: "test",
						browserSubjectHash: "f".repeat(64),
						originHash: "b".repeat(64),
						expectedSha256: checksum,
						deleteAfter: new Date(Date.now() + 120_000),
					},
				},
				client,
			);
			await completeMediaUploadSessionTransaction(
				{ sessionId, ownerId, checksum, finalizationToken: token, storageEtag: "fixture" },
				client,
			);
		} else
			await client.mediaAsset.create({
				data: {
					id: assetId,
					ownerType: "USER",
					ownerId: `fast-path-owner-${assetId}`,
					kind: input.kind ?? "OUTPUT",
					status: "VERIFYING",
					objectKey: `users/fast-path/assets/${assetId}/original.png`,
					mimeType: "image/png",
					byteSize: 16n,
					checksum: "a".repeat(64),
					finalizedAt: new Date(),
				},
			});
		let onPost: ((callbackUrl: string | undefined) => Promise<void>) | undefined;
		let getStatus: "processing" | "succeeded" = "processing";
		let getFlagged = false;
		const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			const post = init?.method === "POST";
			if (post) {
				if (typeof init?.body !== "string") throw new Error("EXPECTED_JSON_FIXTURE_BODY");
				const body = JSON.parse(init.body) as { callback_url?: string };
				await onPost?.(body.callback_url);
			}
			const status = post ? (input.status ?? "processing") : getStatus;
			return Response.json({
				id: taskId,
				object: "inference",
				model: "nsfw-filter-2",
				endpoint: "image-moderation",
				provider: "seeapi",
				status,
				error: null,
				result:
					status === "succeeded"
						? {
								type: "json",
								data: {
									flagged: post ? false : getFlagged,
									categories: { nsfw: getFlagged ? ["nudity"] : [], special_care: [] },
								},
							}
						: null,
			});
		});
		const adapter = new SeeapiSafetyAdapter({ apiKey: "local-fixture", fetch: fetcher });
		const submit = vi.fn(
			async (...args: Parameters<typeof adapter.submitImage>): Promise<ModerationSubmission> => {
				const submitted = await adapter.submitImage(...args);
				if (!input.legacyAdapter) return submitted;
				const legacy = { ...submitted };
				delete legacy.nonterminalState;
				return legacy;
			},
		);
		const retrieve = vi.fn(adapter.retrieveImage.bind(adapter));
		const environment = input.callback === false ? {} : callbackEnvironment;
		const options: VerificationOptions = {
			environment,
			moderationProvider: provider,
			safety: Object.assign(new TestMediaSafetyAdapter("ERROR"), {
				submitImage: submit,
				retrieveImage: retrieve,
			}),
			createSignedReadUrl: async () => "https://private.example/fast-path.png",
		};
		const phase = { kind: "verification", assetId, generation: 1 } as const;
		return {
			assetId,
			taskId,
			provider,
			phase,
			options,
			submit,
			retrieve,
			fetcher,
			read: () => client.mediaAsset.findUniqueOrThrow({ where: { id: assetId } }),
			dependencies: (overrides: VerificationOptions = {}) =>
				createDatabaseVerifyUploadDependencies(client, { ...options, ...overrides }),
			onPost: (callback: NonNullable<typeof onPost>) => {
				onPost = callback;
			},
			completeOnGet: (flagged = false) => {
				getStatus = "succeeded";
				getFlagged = flagged;
			},
		};
	}

	async function currentOwner(assetId: string): Promise<ImagePhaseOwner> {
		const owner = await getImagePhaseOwner(
			{ kind: "verification", assetId, generation: 1 },
			client,
		);
		if (!owner) throw new Error("MISSING_FIXTURE_PHASE_OWNER");
		return owner;
	}

	it.each([
		["INPUT", false],
		["OUTPUT", false],
		["GUEST", false],
		["INPUT", true],
		["GUEST", true],
		["OUTPUT", true],
	] as const)(
		"handles signed %s (flagged=%s) and duplicate retrieval with SQL only",
		async (kind, flagged) => {
			const f = await fixture(kind === "GUEST" ? { kind: "INPUT", guest: true } : { kind });
			const job = flagged && kind === "INPUT" ? await bindWaitingJob(f) : undefined;
			if (job)
				await client.outboxEvent.create({
					data: {
						eventType: "GENERATION_DISPATCH",
						aggregateType: "GENERATION_JOB",
						aggregateId: job.id,
						dedupeKey: `generation-dispatch:${job.id}:0`,
						payload: { jobId: job.id, version: 0 },
					},
				});
			const head = vi.fn(async () => ({
				contentLength: 16,
				contentType: "image/png",
				etag: "fixture",
				metadata: {},
			}));
			const header = vi.fn(async () => Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
			const prepare = vi.fn(async () => "https://private.example/fast-path.png");
			if (kind === "GUEST")
				Object.assign(f.options.safety!, { imageInputProfile: "seeapi-nsfw-filter-2" });
			const workflowId = "sql-" + f.assetId;
			const created = vi.fn();
			f.onPost(async (url) => {
				const identity = verifyImageModerationCallbackUrl(url!, callbackEnvironment)!;
				expect(await wakeImageModeration(identity, client)).toMatchObject({ status: "recorded" });
			});
			const run = async (owner?: ImagePhaseOwner) => {
				const scope = createWorkerDatabaseScope(process.env.TEST_DATABASE_URL!, { direct: true });
				try {
					return await runWithDatabaseClientConstructionObserver(created, () =>
						scope.run(async () => {
							const db = getDatabaseClient();
							const deps = createDatabaseVerifyUploadDependencies(db, {
								...f.options,
								headObject: head,
								readMediaHeader: header,
								prepareImageModeration: prepare,
								onVerificationError: (error) => {
									throw error;
								},
							});
							vi.spyOn(databaseVerifyUploadDependencies, "verify").mockImplementation(deps.verify);
							return parsePollingTickResult(
								await executeTask(
									{
										taskId: "media-verify-upload",
										payload: { assetId: f.assetId, ...(owner ? { queryOnly: true } : {}) },
									},
									{
										runId: workflowId,
										workflowId,
										attempt: 1,
										maxAttempts: 1,
										...(owner ? { phaseOwner: owner } : {}),
									},
								),
							);
						}),
					);
				} finally {
					await scope.dispose();
				}
			};
			expect(await run()).toMatchObject({
				done: false,
				queryOnly: true,
				waitSeconds: 0,
				retryImmediately: true,
			});
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).not.toHaveBeenCalled();
			const owner = await currentOwner(f.assetId);
			f.completeOnGet(flagged);
			expect(await run(owner)).toMatchObject({ done: true });
			expect(await run(owner)).toMatchObject({ done: true });
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).toHaveBeenCalledOnce();
			const completed = await f.read();
			expect(completed).toMatchObject({
				status: flagged ? "QUARANTINED" : "READY",
				verificationProviderTaskId: f.taskId,
				verificationLeaseToken: null,
				verificationAttemptCount: 2,
			});
			expect(
				await client.assetModerationResult.findMany({
					where: { assetId: f.assetId },
					orderBy: { attemptNumber: "asc" },
				}),
			).toMatchObject([
				{ status: "PENDING", attemptNumber: 1, providerTaskId: f.taskId },
				{ status: flagged ? "REJECTED" : "APPROVED", attemptNumber: 2, providerTaskId: f.taskId },
			]);
			const identity = verifyImageModerationCallbackUrl(
				f.submit.mock.calls[0]![0].callbackUrl!,
				callbackEnvironment,
			)!;
			const stages: string[] = [];
			expect(
				await wakeImageModeration(identity, client, {
					onTiming: (stage) => stages.push(stage),
				}),
			).toEqual({ status: "terminal" });
			expect(stages).toEqual(["read"]);
			expect(await f.read()).toEqual(completed);
			expect(created).not.toHaveBeenCalled();
			if (job) {
				expect(
					await client.generationJob.findUniqueOrThrow({ where: { id: job.id } }),
				).toMatchObject({
					status: "FINALIZING",
					version: 1,
					failureCode: "INPUT_REVERIFICATION_REJECTED",
				});
				expect(
					await client.outboxEvent.findMany({
						where: { aggregateId: job.id },
						orderBy: { eventType: "asc" },
					}),
				).toMatchObject([
					{
						eventType: "GENERATION_DISPATCH",
						status: "PROCESSED",
						attempts: 0,
						processedAt: expect.any(Date),
					},
					{
						eventType: "GENERATION_SETTLE",
						status: "PENDING",
						payload: { jobId: job.id, version: 1 },
					},
				]);
			}
			expect(head).toHaveBeenCalledTimes(kind === "INPUT" ? 2 : 0);
			expect(header).toHaveBeenCalledTimes(kind === "INPUT" ? 2 : 0);
			if (kind === "GUEST")
				expect(prepare).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						checksum: "a".repeat(64),
						storageEtag: "fixture",
						objectKey: (await f.read()).objectKey,
					}),
				);
		},
	);

	it.each([false, true])(
		"recovers a rolled-back pending commit without overriding flagged=%s",
		async (flagged) => {
			let injected = false;
			const interrupted = client.$extends({
				query: {
					async $queryRaw({ args, query }) {
						const result = await query(args);
						if (
							!injected &&
							args.sql.includes("INSERT INTO asset_moderation_result") &&
							args.values.includes("PENDING")
						) {
							injected = true;
							// Roll back the combined evidence, lease release and poll event after the binding committed.
							throw Object.assign(new Error("fixture transaction expired"), { code: "P2028" });
						}
						return result;
					},
				},
			}) as unknown as PrismaClient;
			const f = await inputContinuationFixture("processing", interrupted);
			const workflowId = `persistence-${f.assetId}`;
			f.onPost(async (callbackUrl) => {
				const identity = verifyImageModerationCallbackUrl(callbackUrl!, callbackEnvironment)!;
				expect(await wakeImageModeration(identity, client)).toMatchObject({
					status: "recorded",
				});
			});
			const result = await f.deps.verify(f.assetId, { workflowId });
			expect(injected).toBe(true);
			expect(result).toMatchObject({ queryOnly: true, outboxCommitted: true });
			expect(await f.read()).toMatchObject({
				status: "VERIFYING",
				verificationProviderTaskId: f.taskId,
				verificationSubmissionUncertain: false,
				verificationLeaseToken: null,
			});
			expect(await client.assetModerationResult.count({ where: { assetId: f.assetId } })).toBe(0);
			f.completeOnGet(flagged);
			// The production poller waits for the persisted due time across host/DB clocks.
			const due = (await f.read()).verificationNextAttemptAt!;
			await new Promise((resolve) =>
				setTimeout(resolve, Math.max(0, due.getTime() - Date.now()) + 100),
			);
			await f.deps.verify(f.assetId, {
				workflowId,
				queryOnly: true,
				phaseOwner: result.phaseOwner,
			});
			await f.deps.verify(f.assetId, {
				workflowId,
				queryOnly: true,
				phaseOwner: result.phaseOwner,
			});
			expect((await f.read()).status).toBe(flagged ? "QUARANTINED" : "READY");
			expect(
				await client.outboxEvent.count({
					where: { eventType: "GENERATION_DISPATCH", aggregateId: f.job.id },
				}),
			).toBe(flagged ? 0 : 1);
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).toHaveBeenCalledOnce();
			expect(f.retrieve.mock.calls[0]![0].moderationTaskId).toBe(f.taskId);
		},
	);

	it("recovers a held fused receipt read-only and retains all query and deadline fences", async () => {
		const f = await fixture();
		const workflowId = `held-${f.assetId}`;
		await f.dependencies().verify(f.assetId, { workflowId });
		const event = await client.outboxEvent.findUniqueOrThrow({
			where: { dedupeKey: `media-asset-verify:${f.assetId}:g1:poll` },
		});
		const workerId = `workflow:${workflowId}:event:${event.id}`;
		const prepared = await prepareWorkflowOutboxDelivery({ eventId: event.id, workerId }, client);
		await client.outboxEvent.update({
			where: { id: event.id },
			data: { lastError: "RECOVERY_REQUIRED" },
		});
		const input = { eventId: event.id, workflowId };
		expect(await readImageVerificationQueryRecovery(input, client)).toMatchObject({
			assetId: f.assetId,
			leaseToken: prepared.event!.leaseToken,
		});
		const result = await runWithDatabaseClient(client, () =>
			executeTask(
				{ taskId: "media-execute-event", payload: { eventId: event.id, recoverOnly: true } },
				{ runId: workflowId, workflowId, attempt: 1, maxAttempts: 1 },
			),
		);
		expect(result).toMatchObject({
			preparedEvent: {
				taskId: "media-verify-upload",
				payload: { queryOnly: true },
				outboxReceipt: { eventId: event.id },
			},
		});
		expect(await client.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({
			status: "LEASED",
			lastError: "RECOVERY_REQUIRED",
		});
		for (const override of [
			{ verificationSubmissionUncertain: true },
			{ status: "QUARANTINED" as const },
			{ verificationDeadlineAt: new Date(0) },
			{ deleteAfter: new Date(0) },
			{
				verificationLeaseToken: crypto.randomUUID(),
				verificationLeasedUntil: new Date(Date.now() + 60_000),
			},
		]) {
			const original = await f.read();
			await client.mediaAsset.update({ where: { id: f.assetId }, data: override });
			expect(await readImageVerificationQueryRecovery(input, client)).toBeUndefined();
			await client.mediaAsset.update({
				where: { id: f.assetId },
				data: {
					verificationSubmissionUncertain: original.verificationSubmissionUncertain,
					status: original.status,
					verificationDeadlineAt: original.verificationDeadlineAt,
					deleteAfter: original.deleteAfter,
					verificationLeaseToken: original.verificationLeaseToken,
					verificationLeasedUntil: original.verificationLeasedUntil,
				},
			});
		}
		expect(
			await readImageVerificationQueryRecovery({ ...input, workflowId: "other" }, client),
		).toBeUndefined();
		await client.outboxEvent.update({
			where: { id: event.id },
			data: { lastError: `EXECUTION_IN_PROGRESS:${crypto.randomUUID()}` },
		});
		expect(await readImageVerificationQueryRecovery(input, client)).toBeUndefined();
		expect(f.submit).toHaveBeenCalledOnce();
		expect(f.retrieve).not.toHaveBeenCalled();
		await client.outboxEvent.update({
			where: { id: event.id },
			data: { lastError: "RECOVERY_REQUIRED" },
		});
		const pendingAsset = await f.read();
		await wakeImageModeration(
			{
				assetId: f.assetId,
				generation: 1,
				submissionToken: pendingAsset.verificationSubmissionToken!,
			},
			client,
		);
		const due = (await f.read()).verificationNextAttemptAt!;
		await new Promise((resolve) =>
			setTimeout(resolve, Math.max(0, due.getTime() - Date.now()) + 20),
		);
		f.completeOnGet();
		vi.spyOn(databaseVerifyUploadDependencies, "verify").mockImplementation(
			f.dependencies().verify,
		);
		const query = parseEventDeliveryResult(
			{ taskId: "media-execute-event", payload: { eventId: event.id, recoverOnly: true } },
			result,
		).preparedEvent!;
		const context = { runId: workflowId, workflowId, attempt: 1, maxAttempts: 1 };
		await expect(
			runWithDatabaseClient(client, () => executeTask(query, context)),
		).resolves.toMatchObject({ done: true, deliveryState: "completed" });
		await runWithDatabaseClient(client, () => executeTask(query, context));
		expect((await f.read()).status).toBe("READY");
		expect(f.submit).toHaveBeenCalledOnce();
		expect(f.retrieve).toHaveBeenCalledOnce();
		expect(await client.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({
			status: "PROCESSED",
		});
	});

	it("bounds persistence recovery and refuses stale claim, task, epoch, expiry and uncertainty", async () => {
		const f = await fixture();
		const workflowId = `fences-${f.assetId}`;
		await f.dependencies().verify(f.assetId, { workflowId });
		const asset = await f.read();
		const leaseToken = crypto.randomUUID();
		const phaseOwner = await currentOwner(f.assetId);
		const input = {
			assetId: f.assetId,
			generation: 1,
			leaseToken,
			providerTaskId: f.taskId,
			ruleVersion: asset.verificationRuleVersion!,
			policyVersion: asset.verificationPolicyVersion!,
			objectKey: asset.objectKey,
			checksum: asset.checksum,
			phaseOwner,
		};
		await client.mediaAsset.update({
			where: { id: f.assetId },
			data: {
				verificationLeaseToken: leaseToken,
				verificationLeasedUntil: new Date(Date.now() + 60_000),
			},
		});
		for (const override of [
			{ leaseToken: "stale" },
			{ providerTaskId: "other" },
			{ checksum: "b".repeat(64) },
			{ phaseOwner: { ...phaseOwner, epoch: 2 } },
			{ generation: 2 },
		])
			expect(await recoverImageVerificationPersistence({ ...input, ...override }, client)).toBe(
				false,
			);
		for (const override of [
			{ verificationSubmissionUncertain: true },
			{ verificationDeadlineAt: new Date(0) },
			{ deleteAfter: new Date(0) },
			{ status: "QUARANTINED" as const },
		]) {
			await client.mediaAsset.update({ where: { id: f.assetId }, data: override });
			expect(await recoverImageVerificationPersistence(input, client)).toBe(false);
			await client.mediaAsset.update({
				where: { id: f.assetId },
				data: {
					verificationSubmissionUncertain: false,
					verificationDeadlineAt: asset.verificationDeadlineAt,
					deleteAfter: asset.deleteAfter,
					status: "VERIFYING",
				},
			});
		}
		for (let attempt = 0; attempt < 4; attempt++) {
			await client.mediaAsset.update({
				where: { id: f.assetId },
				data: {
					verificationLeaseToken: leaseToken,
					verificationLeasedUntil: new Date(Date.now() + 60_000),
				},
			});
			expect(await recoverImageVerificationPersistence(input, client)).toBe(attempt < 3);
			expect(await recoverImageVerificationPersistence(input, client)).toBe(false);
		}
		expect(
			await client.assetModerationResult.count({
				where: { assetId: f.assetId, status: "APPROVED" },
			}),
		).toBe(0);
	});

	it("prepares 2.0 input before submission and queries the same task without preparing again", async () => {
		const f = await fixture({ callback: false });
		f.options.safety!.imageInputProfile = "seeapi-nsfw-filter-2";
		const prepareImageModeration = vi.fn(async () => {
			expect((await f.read()).verificationSubmissionUncertain).toBe(false);
			return "data:image/jpeg;base64,cHJlcGFyZWQ=";
		});
		const deps = f.dependencies({ prepareImageModeration });
		await deps.verify(f.assetId);
		f.completeOnGet();
		await client.mediaAsset.update({
			where: { id: f.assetId },
			data: { verificationNextAttemptAt: null },
		});
		await deps.verify(f.assetId);
		expect(prepareImageModeration).toHaveBeenCalledOnce();
		expect(f.submit).toHaveBeenCalledOnce();
		expect(f.submit.mock.calls[0]![0].assetUrl).toMatch(/^data:image\/jpeg;base64,/);
		expect((await f.read()).status).toBe("READY");
	});
	it("records preparation failure before the provider uncertainty fence", async () => {
		const f = await fixture();
		f.options.safety!.imageInputProfile = "seeapi-nsfw-filter-2";
		await f
			.dependencies({
				prepareImageModeration: async () => {
					throw new Error("local preparation failed");
				},
			})
			.verify(f.assetId);
		expect(f.submit).not.toHaveBeenCalled();
		expect((await f.read()).verificationSubmissionUncertain).toBe(false);
	});
	it("does not prepare or submit again while the first request is uncertain", async () => {
		const f = await fixture({ status: "unknown" });
		await f.dependencies().verify(f.assetId);
		expect((await f.read()).verificationSubmissionUncertain).toBe(true);
		f.options.safety!.imageInputProfile = "seeapi-nsfw-filter-2";
		const prepareImageModeration = vi.fn();
		await client.mediaAsset.update({
			where: { id: f.assetId },
			data: { verificationNextAttemptAt: null },
		});
		await f.dependencies({ prepareImageModeration }).verify(f.assetId);
		expect(prepareImageModeration).not.toHaveBeenCalled();
		expect(f.submit).toHaveBeenCalledOnce();
		expect((await f.read()).verificationSubmissionUncertain).toBe(true);
	});

	async function bindWaitingJob(f: Awaited<ReturnType<typeof fixture>>) {
		const asset = await f.read();
		const identity = {
			ownerType: "USER" as const,
			ownerId: asset.ownerId,
			submittedByUserId: asset.ownerId,
			productKey: "image-nano-banana-2-lite",
			catalogVersion: "verification-clock-test",
			pricingVersion: "test",
			inputSnapshot: {},
			pricingSnapshot: {},
		};
		const job = await client.generationJob.create({
			data: {
				...identity,
				idempotencyKey: f.assetId,
				creditsReserved: 5n,
				status: "RESERVED",
				quote: { create: { ...identity, credits: 5n, costMicros: 10n, expiresAt: new Date() } },
				assets: { create: { assetId: f.assetId, role: "INPUT", assetChecksum: asset.checksum! } },
			},
		});
		jobIds.push(job.id);
		return job;
	}

	async function inputContinuationFixture(
		status: "succeeded" | "processing" = "succeeded",
		database = client,
	) {
		const f = await fixture({ kind: "INPUT", status });
		const job = await bindWaitingJob(f);
		const deps = createDatabaseVerifyUploadDependencies(database, {
			...f.options,
			headObject: async () => ({
				contentLength: 16,
				contentType: "image/png",
				etag: "fixture",
				metadata: {},
			}),
			readMediaHeader: async () => Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
		});
		return { ...f, job, deps };
	}

	it.each([
		[undefined, 5_000],
		[500, 5_000],
		[2_000, 5_000],
		[7_000, 7_000],
	] as const)(
		"skips an early input GET and honors a longer Retry-After %s on the same task",
		async (retryAfterMs, firstWait) => {
			const f = await inputContinuationFixture("processing");
			const submit = f.submit.getMockImplementation()!;
			f.submit.mockImplementationOnce(async (input) => ({
				...(await submit(input)),
				retryAfterMs,
			}));
			const workflowId = `input-pacing-${f.assetId}`;
			vi.useFakeTimers({ toFake: ["Date"] });
			const start = Date.now();
			const first = await f.deps.verify(f.assetId, { workflowId });
			expect(first.queryOnly).toBe(true);
			expect((await f.read()).verificationNextAttemptAt?.getTime()).toBe(start + firstWait);
			const query = () =>
				f.deps.verify(f.assetId, { workflowId, queryOnly: true, phaseOwner: first.phaseOwner });
			vi.setSystemTime(start + firstWait - 1);
			await query();
			expect(f.retrieve).not.toHaveBeenCalled();
			vi.setSystemTime(start + firstWait);
			expect((await query()).queryOnly).toBe(true);
			expect((await f.read()).verificationNextAttemptAt?.getTime()).toBe(start + firstWait + 5_000);
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).toHaveBeenCalledOnce();
			expect(f.retrieve.mock.calls[0]![0].moderationTaskId).toBe(f.taskId);
		},
	);

	it.each(["queued", "processing"] as const)(
		"persists authenticated %s as pending without an initial GET when callback delivery is configured",
		async (status) => {
			const f = await fixture({ status });
			const result = await f.dependencies().verify(f.assetId, { workflowId: `fast-${f.assetId}` });
			expect(result).toMatchObject({
				queryOnly: true,
				outboxCommitted: true,
				phaseOwner: { epoch: 1 },
			});
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).not.toHaveBeenCalled();
			expect(f.fetcher).toHaveBeenCalledOnce();
			expect(
				verifyImageModerationCallbackUrl(
					f.submit.mock.calls[0]![0].callbackUrl!,
					callbackEnvironment,
				),
			).toMatchObject({ assetId: f.assetId, generation: 1 });
			const asset = await f.read();
			expect(asset).toMatchObject({
				status: "VERIFYING",
				verificationProviderTaskId: f.taskId,
				verificationSubmissionUncertain: false,
				verificationLeaseToken: null,
				verificationLeasedUntil: null,
			});
			expect(asset.verificationNextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
			expect(
				await client.assetModerationResult.count({
					where: { assetId: f.assetId, status: "APPROVED" },
				}),
			).toBe(0);
			expect(
				await client.outboxEvent.findUniqueOrThrow({
					where: { dedupeKey: `media-asset-verify:${f.assetId}:g1:poll` },
				}),
			).toMatchObject({ status: "PENDING" });
		},
	);

	it.each([
		["no callback", { callback: false }],
		["legacy adapter", { legacyAdapter: true }],
	] as const)(
		"retains first retrieval and legacy no-owner behavior with %s",
		async (_name, options) => {
			const f = await fixture(options);
			await f.dependencies().verify(f.assetId);
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).toHaveBeenCalledOnce();
			expect(await getImagePhaseOwner(f.phase, client)).toBeUndefined();
			expect(await f.read()).toMatchObject({
				status: "VERIFYING",
				verificationProviderTaskId: f.taskId,
				verificationSubmissionUncertain: false,
			});
		},
	);

	it.each([-30_000, 30_000])(
		"makes a pending image poll event immediately due on the database clock with host skew %i ms",
		async (skew) => {
			const f = await fixture();
			const [before] = await client.$queryRaw<Array<{ now: Date }>>`
				SELECT clock_timestamp() AS "now"`;
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date(before!.now.getTime() + skew));
			const result = await f
				.dependencies()
				.verify(f.assetId, { workflowId: `poll-clock-${f.assetId}` });
			const event = await client.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `media-asset-verify:${f.assetId}:g1:poll` },
			});
			expect(result).toMatchObject({ outputReviewEventId: event.id, queryOnly: true });
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).not.toHaveBeenCalled();
			expect((await f.read()).verificationNextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
			const [stored] = await client.$queryRaw<Array<{ availableAt: Date; databaseNow: Date }>>`
				SELECT "availableAt", clock_timestamp() AS "databaseNow"
				FROM "outbox_event" WHERE "id" = ${event.id}`;
			expect.soft(stored!.availableAt.getTime()).toBeGreaterThanOrEqual(before!.now.getTime() - 1);
			expect
				.soft(stored!.availableAt.getTime())
				.toBeLessThanOrEqual(stored!.databaseNow.getTime() + 1);
			expect(
				await prepareWorkflowOutboxDelivery(
					{ eventId: event.id, workerId: `poll-clock-consumer-${f.assetId}` },
					client,
				),
			).toMatchObject({ event: { id: event.id, eventType: "MEDIA_ASSET_VERIFY", attempts: 1 } });
		},
	);

	it("retains a nonpending retry's explicit future due time instead of applying the immediate default", async () => {
		const f = await fixture({ status: "unknown", provider: "isolated" });
		const [clock] = await client.$queryRaw<Array<{ now: Date }>>`
			SELECT clock_timestamp() AS "now"`;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(clock!.now.getTime() + 90_000));
		await f.dependencies().verify(f.assetId);
		const asset = await f.read();
		expect(asset.verificationSubmissionUncertain).toBe(true);
		const event = await client.outboxEvent.findUniqueOrThrow({
			where: { dedupeKey: `media-asset-verify:${f.assetId}:g1:a2` },
		});
		expect(event.availableAt).toEqual(asset.verificationNextAttemptAt);
		expect(event.availableAt.getTime()).toBeGreaterThan(Date.now());
		const prepared = await prepareWorkflowOutboxDelivery(
			{ eventId: event.id, workerId: `future-retry-consumer-${f.assetId}` },
			client,
		);
		expect(prepared.event).toBeNull();
		expect(prepared.retryAfterMs).toBeGreaterThan(85_000);
		expect(await client.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({
			status: "PENDING",
			attempts: 0,
			leaseToken: null,
		});
		expect(f.submit).toHaveBeenCalledOnce();
		expect(f.retrieve).not.toHaveBeenCalled();
	});

	it("consumes a synchronous complete response after binding without any GET", async () => {
		const f = await fixture({ status: "succeeded" });
		await f.dependencies().verify(f.assetId, { workflowId: `completed-${f.assetId}` });
		expect(f.submit).toHaveBeenCalledOnce();
		expect(f.retrieve).not.toHaveBeenCalled();
		expect(await f.read()).toMatchObject({
			status: "READY",
			verificationProviderTaskId: f.taskId,
			verificationSubmissionUncertain: false,
		});
		expect(
			await client.assetModerationResult.count({
				where: { assetId: f.assetId, status: "APPROVED" },
			}),
		).toBe(1);
	});

	it.each([-30_000, 30_000])(
		"makes the final input review dispatch immediately due on the database clock with host skew %i ms",
		async (skew) => {
			const f = await inputContinuationFixture();
			const [before] = await client.$queryRaw<Array<{ now: Date }>>`
				SELECT clock_timestamp() AS "now"`;
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date(before!.now.getTime() + skew));
			const result = await f.deps.verify(f.assetId, { workflowId: `clock-${f.assetId}` });
			const event = await client.outboxEvent.findUniqueOrThrow({
				where: {
					dedupeKey: `generation-dispatch-after-verification:${f.job.id}:${f.assetId}:g1`,
				},
			});
			expect(result.verificationCommit).toEqual({
				assetId: f.assetId,
				generation: 1,
				status: "READY",
				eventIds: [event.id],
			});
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).not.toHaveBeenCalled();
			const [stored] = await client.$queryRaw<Array<{ availableAt: Date; databaseNow: Date }>>`
				SELECT "availableAt", clock_timestamp() AS "databaseNow"
				FROM "outbox_event" WHERE "id" = ${event.id}`;
			// This bracket proves the event was timestamped by PostgreSQL, including
			// a slow host clock that would otherwise still make an incorrect row due.
			expect.soft(stored!.availableAt.getTime()).toBeGreaterThanOrEqual(before!.now.getTime() - 1);
			expect
				.soft(stored!.availableAt.getTime())
				.toBeLessThanOrEqual(stored!.databaseNow.getTime() + 1);
			const prepared = await prepareWorkflowOutboxDelivery(
				{ eventId: event.id, workerId: `clock-consumer-${f.assetId}` },
				client,
			);
			expect(prepared).toMatchObject({
				event: { id: event.id, eventType: "GENERATION_DISPATCH", attempts: 1 },
			});
			expect(prepared.retryAfterMs).toBeUndefined();
		},
	);

	it("preserves an explicitly future dispatch when final review reuses its durable identity", async () => {
		const f = await inputContinuationFixture();
		const [clock] = await client.$queryRaw<Array<{ now: Date; due: Date }>>`
			SELECT clock_timestamp() AS "now", clock_timestamp() + INTERVAL '1 minute' AS "due"`;
		const existing = await client.outboxEvent.create({
			data: {
				eventType: "GENERATION_DISPATCH",
				aggregateType: "GENERATION_JOB",
				aggregateId: f.job.id,
				dedupeKey: `generation-dispatch-after-verification:${f.job.id}:${f.assetId}:g1`,
				payload: { jobId: f.job.id, version: f.job.version },
				availableAt: clock!.due,
			},
		});
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(clock!.now.getTime() + 90_000));
		const result = await f.deps.verify(f.assetId, { workflowId: `future-${f.assetId}` });
		expect(result.verificationCommit?.eventIds).toEqual([existing.id]);
		const prepared = await prepareWorkflowOutboxDelivery(
			{ eventId: existing.id, workerId: `future-consumer-${f.assetId}` },
			client,
		);
		expect(prepared.event).toBeNull();
		expect(prepared.retryAfterMs).toBeGreaterThan(50_000);
		expect(prepared.retryAfterMs).toBeLessThanOrEqual(60_000);
		expect(
			await client.outboxEvent.findUniqueOrThrow({ where: { id: existing.id } }),
		).toMatchObject({
			availableAt: existing.availableAt,
			status: "PENDING",
			attempts: 0,
			leaseToken: null,
		});
		expect(await client.outboxEvent.count({ where: { dedupeKey: existing.dedupeKey } })).toBe(1);
	});

	it("commits an early callback before query-only immediate continuation of the same task", async () => {
		const f = await fixture();
		let callbackStatus: string | undefined;
		f.onPost(async (callbackUrl) => {
			const identity = verifyImageModerationCallbackUrl(callbackUrl!, callbackEnvironment);
			if (!identity) throw new Error("MISSING_SIGNED_FIXTURE_CALLBACK");
			callbackStatus = (await wakeImageModeration(identity, client)).status;
		});
		const deps = f.dependencies();
		vi.spyOn(databaseVerifyUploadDependencies, "verify").mockImplementation(deps.verify);
		const workflowId = `early-${f.assetId}`;
		const context = { runId: workflowId, workflowId, attempt: 1, maxAttempts: 1 };
		const first = await runWithDatabaseClient(client, async () =>
			parsePollingTickResult(
				await executeTask(
					{ taskId: "media-verify-upload", payload: { assetId: f.assetId } },
					context,
				),
			),
		);
		expect(callbackStatus).toBe("recorded");
		expect(first).toMatchObject({
			done: false,
			queryOnly: true,
			waitSeconds: 0,
			retryImmediately: true,
		});
		expect(f.retrieve).not.toHaveBeenCalled();
		const pending = await f.read();
		expect(pending.verificationCallbackReceivedAt).toBeInstanceOf(Date);
		expect(pending.verificationNextAttemptAt!.getTime()).toBeLessThanOrEqual(Date.now());
		f.completeOnGet();
		const owner = await currentOwner(f.assetId);
		const second = await runWithDatabaseClient(client, async () =>
			parsePollingTickResult(
				await executeTask(
					{ taskId: "media-verify-upload", payload: { assetId: f.assetId, queryOnly: true } },
					{ ...context, phaseOwner: owner },
				),
			),
		);
		expect(second.done).toBe(true);
		expect(f.submit).toHaveBeenCalledOnce();
		expect(f.retrieve).toHaveBeenCalledOnce();
		expect(await f.read()).toMatchObject({ status: "READY", verificationProviderTaskId: f.taskId });
	});

	it.each(["foreign", "stale-epoch", "expired"] as const)(
		"does not begin a paid review after its %s owner fence changes",
		async (change) => {
			const f = await fixture();
			const deps = f.dependencies({
				createSignedReadUrl: async () => {
					const owner = await currentOwner(f.assetId);
					// Inject a concurrent ownership change after the runtime claim and before
					// the submission fence, independently of the still-live business lease.
					await client.mediaWorkflowPhaseOwner.update({
						where: { phaseKey: owner.phaseKey },
						data:
							change === "foreign"
								? { workflowId: "foreign-workflow" }
								: change === "stale-epoch"
									? { epoch: { increment: 1 } }
									: { leasedUntil: new Date(0) },
					});
					return "https://private.example/fenced.png";
				},
			});
			await expect(
				deps.verify(f.assetId, { workflowId: `original-${f.assetId}` }),
			).resolves.toMatchObject({ phaseOwnershipLost: true });
			expect(f.submit).not.toHaveBeenCalled();
			expect(f.retrieve).not.toHaveBeenCalled();
			expect(await f.read()).toMatchObject({
				verificationSubmissionUncertain: false,
				verificationSubmissionToken: null,
				verificationProviderTaskId: null,
			});
		},
	);

	it("blocks a legacy no-owner submit when a live workflow owner appears after its claim", async () => {
		const f = await fixture({ callback: false });
		const deps = f.dependencies({
			createSignedReadUrl: async () => {
				// Exercise the no-context branch of the fused UPDATE after admission.
				await client.mediaWorkflowPhaseOwner.create({
					data: {
						phaseKey: crypto.randomUUID(),
						phaseKind: "verification",
						subjectId: f.assetId,
						generation: 1,
						workflowId: "new-workflow-owner",
						epoch: 1,
						leasedUntil: new Date(Date.now() + 600_000),
					},
				});
				return "https://private.example/legacy-fenced.png";
			},
		});
		await expect(deps.verify(f.assetId)).resolves.toMatchObject({ phaseOwnershipLost: true });
		expect(f.submit).not.toHaveBeenCalled();
		expect(f.retrieve).not.toHaveBeenCalled();
		expect(await f.read()).toMatchObject({
			verificationSubmissionUncertain: false,
			verificationSubmissionToken: null,
			verificationProviderTaskId: null,
		});
	});

	it("rereads owner changes committed while submission waits for its advisory lock", async () => {
		const f = await fixture();
		let signalHeld!: () => void;
		const held = new Promise<void>((resolve) => {
			signalHeld = resolve;
		});
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let holder: Promise<void> | undefined;
		let holderPid = 0;
		const deps = f.dependencies({
			createSignedReadUrl: async () => {
				const owner = await currentOwner(f.assetId);
				holder = client.$transaction(
					async (tx) => {
						await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${f.assetId}`}, 0))`;
						const [backend] = await tx.$queryRaw<
							Array<{ pid: number }>
						>`SELECT pg_backend_pid() AS pid`;
						holderPid = backend!.pid;
						await tx.mediaWorkflowPhaseOwner.update({
							where: { phaseKey: owner.phaseKey },
							data: { epoch: { increment: 1 } },
						});
						signalHeld();
						await released;
					},
					{ timeout: 10_000 },
				);
				await held;
				return "https://private.example/waited.png";
			},
		});
		const verification = deps.verify(f.assetId, { workflowId: `waiting-${f.assetId}` });
		await held;
		try {
			let blocked = false;
			for (let i = 0; i < 100; i++) {
				const [row] = await client.$queryRaw<
					Array<{ blocked: boolean }>
				>`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${holderPid}::integer = ANY(pg_blocking_pids(pid))) AS blocked`;
				if (row?.blocked) {
					blocked = true;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(blocked).toBe(true);
		} finally {
			release();
			await holder;
		}
		await expect(verification).resolves.toMatchObject({ phaseOwnershipLost: true });
		expect(f.submit).not.toHaveBeenCalled();
		expect((await f.read()).verificationSubmissionToken).toBeNull();
	});

	it.each(["owner", "business-lease"] as const)(
		"persists late accepted task identity after losing the %s without another call",
		async (loss) => {
			const f = await fixture();
			const deps = f.dependencies({
				afterVideoSubmission: async () => {
					if (loss === "owner") {
						const owner = await currentOwner(f.assetId);
						await client.mediaWorkflowPhaseOwner.update({
							where: { phaseKey: owner.phaseKey },
							data: { epoch: { increment: 1 } },
						});
					} else {
						await client.mediaAsset.update({
							where: { id: f.assetId },
							data: { verificationLeasedUntil: new Date(0) },
						});
					}
				},
			});
			await expect(
				deps.verify(f.assetId, { workflowId: `late-${f.assetId}` }),
			).resolves.toMatchObject({ phaseOwnershipLost: true });
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).not.toHaveBeenCalled();
			expect(await f.read()).toMatchObject({
				status: "VERIFYING",
				verificationProviderTaskId: f.taskId,
				verificationSubmissionUncertain: false,
			});
			if (loss === "business-lease") {
				await client.mediaAsset.update({
					where: { id: f.assetId },
					data: { verificationNextAttemptAt: new Date(0) },
				});
				await deps.verify(f.assetId, {
					workflowId: `late-${f.assetId}`,
					phaseOwner: await currentOwner(f.assetId),
					queryOnly: true,
				});
				expect(f.submit).toHaveBeenCalledOnce();
				expect(f.retrieve).toHaveBeenCalledOnce();
			}
		},
	);

	it.each(["unknown-response", "idempotency-token"] as const)(
		"retains uncertainty without resubmission after %s",
		async (fault) => {
			const f = await fixture({
				status: fault === "unknown-response" ? "unknown" : "processing",
				provider: "isolated",
			});
			if (fault === "idempotency-token") {
				const submit = f.submit.getMockImplementation()!;
				f.submit.mockImplementation(async (...args) => {
					const result = await submit(...args);
					return {
						...result,
						idempotency: { ...result.idempotency, key: "wrong-submission-token" },
					};
				});
			}
			const deps = f.dependencies();
			await deps.verify(f.assetId);
			expect(await f.read()).toMatchObject({
				verificationSubmissionUncertain: true,
				verificationProviderTaskId: null,
			});
			await client.mediaAsset.update({
				where: { id: f.assetId },
				data: { verificationNextAttemptAt: new Date(0) },
			});
			await deps.verify(f.assetId);
			expect(f.submit).toHaveBeenCalledOnce();
			expect(f.retrieve).not.toHaveBeenCalled();
		},
	);
});
