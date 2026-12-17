import { createHash, randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { PrismaClient, type Prisma } from "../../generated/client";
import { executeAdminContentCleanup, previewAdminContentCleanup } from "./admin-content-cleanup";
import { expireGenerationDrafts, finalizeGuestDraftFromReadyUploadTransaction } from "./drafts";
import type { MediaTransactionClient } from "./types";

let db: PrismaClient;
const statements: string[] = [];
const prefix = `guest-completion-cleanup-${randomUUID()}`;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

beforeAll(async () => {
	const connectionString = process.env.TEST_DATABASE_URL;
	if (!connectionString || connectionString === process.env.DATABASE_URL)
		throw new Error("UNSAFE_TEST_DATABASE");
	const url = new URL(connectionString);
	if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || !/test/i.test(url.pathname))
		throw new Error("UNSAFE_TEST_DATABASE");
	const client = new PrismaClient({
		adapter: new PrismaPg({ connectionString }),
		log: [{ emit: "event", level: "query" }],
	});
	client.$on("query", ({ query }) => statements.push(query));
	db = client;
	await db.$connect();
});

afterAll(async () => {
	// Unique fixtures retain immutable proof rows in the explicitly isolated test database.
	await db?.$disconnect();
});

async function fixture() {
	const id = `${prefix}-${randomUUID()}`;
	const ownerId = `${id}-owner`;
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 60_000);
	const checksum = hash(id);
	await db.mediaAsset.create({
		data: {
			id,
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			status: "VERIFYING",
			retentionClass: "GUEST_TRIAL",
			objectKey: `test/${id}.png`,
			byteSize: 512n,
			mimeType: "image/png",
			checksum,
			finalizedAt: now,
			deleteAfter: expiresAt,
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "seeapi",
			verificationProviderTaskId: id,
			verificationRuleVersion: "test-rule",
			verificationPolicyVersion: "test-policy",
			verificationValidUntil: expiresAt,
		},
	});
	await db.assetModerationResult.create({
		data: {
			assetId: id,
			assetChecksum: checksum,
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "INPUT",
			provider: "seeapi",
			providerTaskId: id,
			ruleVersion: "test-rule",
			policyVersion: "test-policy",
			status: "APPROVED",
			reasonCode: "ALLOW",
			categories: [],
			rawEnvelope: { fixture: true },
			validUntil: expiresAt,
		},
	});
	await db.mediaAsset.update({ where: { id }, data: { status: "READY" } });
	const input: Parameters<typeof finalizeGuestDraftFromReadyUploadTransaction>[0] = {
		sessionId: `${id}-session`,
		assetId: id,
		ownerId,
		originHash: hash(`${id}-origin`),
		expectedSha256: checksum,
		completionTokenHash: hash(`${id}-completion`),
		consumedTokenHash: hash(`${id}-consumed`),
		claimTokenHash: hash(`${id}-claim`),
		capabilityVersion: "test-v1",
		promotionPeriod: prefix,
		maximumOutstandingBootstraps: 100,
		productKey: "image-minimax-h3",
		skuKey: "minimax-h3-1k",
		prompt: "Preserve this photo",
		expiresAt,
		verification: {
			provider: "seeapi",
			ruleVersion: "test-rule",
			policyVersion: "test-policy",
			now,
		},
	};
	return {
		id,
		input,
		createCompletedSession: (sessionExpiresAt: Date) =>
			db.mediaUploadSession.create({
				data: {
					id: input.sessionId,
					assetId: id,
					tokenHash: input.completionTokenHash,
					status: "COMPLETED",
					expectedBytes: 512n,
					completedAt: now,
					expiresAt: sessionExpiresAt,
					guestCapabilityVersion: input.capabilityVersion,
					guestOriginHash: input.originHash,
					guestExpectedSha256: checksum,
				},
			}),
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

/** Pause after a real database write while its actual PostgreSQL locks remain held. */
function pauseWriter(model: "mediaAsset" | "generationDraft") {
	const entered = deferred<number>();
	const release = deferred<void>();
	const started = deferred<number>();
	const client = {
		$transaction: <T>(
			operation: (tx: Prisma.TransactionClient) => Promise<T>,
			options?: { isolationLevel?: Prisma.TransactionIsolationLevel },
		) =>
			db.$transaction(
				async (tx) => {
					const [backend] = await tx.$queryRaw<
						Array<{ pid: number }>
					>`SELECT pg_backend_pid() AS pid`;
					started.resolve(backend!.pid);
					const pause = async (value: unknown) => {
						entered.resolve(backend!.pid);
						await release.promise;
						return value;
					};
					const wrapped = new Proxy(tx, {
						get(target, key) {
							const value = Reflect.get(target, key);
							if (model === "generationDraft" && key === "$queryRaw") {
								return async (sql: TemplateStringsArray, ...args: unknown[]) => {
									const result = await Reflect.apply(value, target, [sql, ...args]);
									return sql.join("?").includes("INSERT INTO generation_draft")
										? pause(result)
										: result;
								};
							}
							if (key !== model) return typeof value === "function" ? value.bind(target) : value;
							return new Proxy(value, {
								get(delegate, action) {
									const call = Reflect.get(delegate, action);
									if (action !== "update")
										return typeof call === "function" ? call.bind(delegate) : call;
									return async (...args: unknown[]) => {
										return pause(await Reflect.apply(call, delegate, args));
									};
								},
							});
						},
					});
					return operation(wrapped);
				},
				{ ...options, timeout: 10_000 },
			),
	} as MediaTransactionClient;
	return {
		client,
		entered: entered.promise,
		started: started.promise,
		release: () => release.resolve(),
	};
}

async function waitUntilBlocked(pid: number) {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const [row] = await db.$queryRaw<
			Array<{ blockers: number }>
		>`SELECT cardinality(pg_blocking_pids(${pid}::integer))::integer AS blockers`;
		if (row!.blockers > 0) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("EXPECTED_REAL_DATABASE_LOCK_WAIT");
}

function preview(assetId: string) {
	return previewAdminContentCleanup(
		{
			assetIds: [assetId],
			includeExpiredInternalDiagnostics: false,
			reason: "Delete exact concurrency fixture",
		},
		`${prefix}-admin`,
		db,
	);
}
function execute(plan: Awaited<ReturnType<typeof preview>>, client: MediaTransactionClient) {
	return executeAdminContentCleanup(
		{ planId: plan.planId, planHash: plan.planHash, confirmation: plan.confirmation },
		`${prefix}-admin`,
		client,
	);
}

describe("guest draft expiry", () => {
	afterEach(() => vi.unstubAllEnvs());

	it.each([
		["scheduled", true],
		["parked", true],
		["missing", false],
		["wrong object", false],
		["wrong asset", false],
		["wrong event", false],
		["wrong deadline", false],
		["dead letter", false],
	] as const)("keeps one valid cleanup for a paused guest image (%s)", async (scenario, reuse) => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "false");
		const item = await fixture();
		await item.createCompletedSession(item.input.expiresAt);
		const draft = await finalizeGuestDraftFromReadyUploadTransaction(item.input, db);
		const parked = scenario === "parked";
		const deadline = new Date(Date.now() + (parked ? -60_000 : 86_400_000));
		const asset = await db.mediaAsset.update({
			where: { id: item.id },
			data: { deleteAfter: deadline },
		});
		const existing =
			scenario === "missing"
				? undefined
				: await db.outboxEvent.create({
						data: {
							eventType: scenario === "wrong event" ? "MEDIA_ASSET_VERIFY" : "MEDIA_OBJECT_DELETE",
							aggregateType: "MEDIA_ASSET",
							aggregateId: asset.id,
							dedupeKey: `guest-media-deadline-cleanup:${asset.id}`,
							availableAt: parked || scenario === "wrong deadline" ? new Date() : deadline,
							status: scenario === "dead letter" ? "DEAD_LETTER" : "PENDING",
							lastError: parked ? "MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED" : null,
							payload: {
								assetId: scenario === "wrong asset" ? randomUUID() : asset.id,
								objectKey: scenario === "wrong object" ? "different.png" : asset.objectKey,
								cleanupObjectKeys: ["staging.png"],
							},
						},
					});
		const expire = () => expireGenerationDrafts(new Date(Date.now() + 120_000), db, [draft.id]);
		expect(await expire()).toEqual({ expiredDrafts: 1, cleanupDue: false });
		expect(await expire()).toEqual({ expiredDrafts: 0, cleanupDue: false });
		expect(await db.generationDraft.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({
			status: "EXPIRED",
		});
		expect(await db.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).toEqual(asset);
		if (existing)
			expect(await db.outboxEvent.findUniqueOrThrow({ where: { id: existing.id } })).toEqual(
				existing,
			);
		const created = await db.outboxEvent.findUnique({
			where: { dedupeKey: `media-draft-expire-cleanup:${draft.id}` },
		});
		if (reuse) expect(created).toBeNull();
		else
			expect(created).toMatchObject({
				availableAt: deadline,
				status: "PENDING",
				eventType: "MEDIA_OBJECT_DELETE",
				payload: { assetId: asset.id, objectKey: asset.objectKey },
			});
	});
	it("still schedules a due cleanup if the upload deadline is missing and the image has expired", async () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "false");
		const item = await fixture();
		await item.createCompletedSession(item.input.expiresAt);
		const draft = await finalizeGuestDraftFromReadyUploadTransaction(item.input, db);
		const retained = await db.mediaAsset.update({
			where: { id: item.id },
			data: { deleteAfter: new Date(Date.now() - 60_000) },
		});
		expect(await expireGenerationDrafts(new Date(Date.now() + 120_000), db, [draft.id])).toEqual({
			expiredDrafts: 1,
			cleanupDue: true,
		});
		expect(await db.mediaAsset.findUniqueOrThrow({ where: { id: item.id } })).toEqual(retained);
	});
});

describe("guest completion and administrator cleanup locking", () => {
	it("commits exactly one draft and bootstrap after a slow approved upload transaction", async () => {
		const item = await fixture();
		await item.createCompletedSession(item.input.expiresAt);
		let attempts = 0;
		const delayed = {
			$transaction: <T>(
				operation: (tx: Prisma.TransactionClient) => Promise<T>,
				options?: { isolationLevel?: Prisma.TransactionIsolationLevel; timeout?: number },
			) =>
				db.$transaction(async (tx) => {
					attempts++;
					// Spend most of the budget inside the real PostgreSQL transaction.
					await tx.$executeRaw`SELECT pg_sleep(6.1)`;
					statements.length = 0;
					const result = await operation(tx);
					// Excludes the artificial delay and transaction setup/commit.
					expect(statements.length).toBeLessThanOrEqual(6);
					return result;
				}, options),
		} as MediaTransactionClient;

		const completed = await finalizeGuestDraftFromReadyUploadTransaction(item.input, delayed);
		expect(attempts).toBe(1);
		expect(await db.generationDraft.count({ where: { assetId: item.id } })).toBe(1);
		expect(
			await db.guestSessionBootstrap.count({
				where: { sourceAssetId: item.id, claimedDraftId: completed.id },
			}),
		).toBe(1);
		expect(
			await db.mediaUploadSession.findUniqueOrThrow({
				where: { id: item.input.sessionId },
			}),
		).toMatchObject({
			tokenHash: item.input.consumedTokenHash,
			guestCompletionConsumedAt: expect.any(Date),
		});
	}, 20_000);
	it("rejects the original completion after cleanup commits a tombstone and consumes no claim", async () => {
		const item = await fixture();
		const expiredAt = new Date(Date.now() - 1000);
		await item.createCompletedSession(expiredAt);
		// A stale ingress clock used to keep this expired session admissible.
		item.input.verification.now = new Date(expiredAt.getTime() - 1000);
		const plan = await preview(item.id);
		expect(plan.assetCount).toBe(1);
		const cleanup = pauseWriter("mediaAsset");
		const completion = pauseWriter("generationDraft");
		const deleting = execute(plan, cleanup.client);
		await cleanup.entered;
		const completing = finalizeGuestDraftFromReadyUploadTransaction(item.input, completion.client);
		const rejected = expect(completing).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		try {
			await waitUntilBlocked(await completion.started);
		} finally {
			cleanup.release();
			completion.release();
			await Promise.allSettled([deleting, completing]);
		}
		await rejected;
		expect((await deleting).queuedAssets).toBe(1);
		expect(await db.generationDraft.count({ where: { assetId: item.id } })).toBe(0);
		expect(await db.guestSessionBootstrap.count({ where: { sourceAssetId: item.id } })).toBe(0);
		expect(
			await db.mediaUploadSession.findUnique({ where: { id: item.input.sessionId } }),
		).toMatchObject({ tokenHash: item.input.completionTokenHash, guestCompletionConsumedAt: null });
		expect((await db.mediaAsset.findUniqueOrThrow({ where: { id: item.id } })).status).toBe(
			"DELETED",
		);
	});

	it("lets completion create one active draft before cleanup rechecks and rolls its plan back", async () => {
		const item = await fixture();
		// The valid preview predates the new completion session; execution must recheck it.
		const plan = await preview(item.id);
		expect(plan.assetCount).toBe(1);
		await item.createCompletedSession(item.input.expiresAt);
		const completion = pauseWriter("generationDraft");
		const cleanup = pauseWriter("mediaAsset");
		const completing = finalizeGuestDraftFromReadyUploadTransaction(item.input, completion.client);
		await completion.entered;
		const deleting = execute(plan, cleanup.client);
		const rejected = expect(deleting).rejects.toThrow("ADMIN_CLEANUP_PLAN_STALE");
		try {
			await waitUntilBlocked(await cleanup.started);
		} finally {
			completion.release();
			cleanup.release();
			await Promise.allSettled([completing, deleting]);
		}
		await rejected;
		const draft = await completing;
		expect(
			await db.generationDraft.count({
				where: { id: draft.id, assetId: item.id, status: "ACTIVE" },
			}),
		).toBe(1);
		expect(await db.guestSessionBootstrap.count({ where: { claimedDraftId: draft.id } })).toBe(1);
		expect(
			await db.mediaUploadSession.findUnique({ where: { id: item.input.sessionId } }),
		).toMatchObject({
			tokenHash: item.input.consumedTokenHash,
			guestCompletionConsumedAt: expect.any(Date),
		});
		expect(
			await db.outboxEvent.count({
				where: { aggregateId: item.id, eventType: "MEDIA_OBJECT_DELETE" },
			}),
		).toBe(0);
		expect((await db.mediaAsset.findUniqueOrThrow({ where: { id: item.id } })).status).toBe(
			"READY",
		);
		expect((await preview(item.id)).assets[0]?.blocked).toContain("ACTIVE_DRAFT");
	});
});
