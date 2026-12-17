import { call } from "@orpc/server";
import { PrismaPg } from "@prisma/adapter-pg";
import {
	GUEST_TRIAL_ALLOWANCE_HEADER,
	GUEST_TRIAL_PRODUCT_KEYS,
	GUEST_UPLOAD_PATH,
} from "@repo/config/guest-trial";
import { guestAbuseHmacKeyIdentity } from "@repo/config/server";
import { releaseInterruptedGuestUpload } from "@repo/database";
import {
	createLazyDatabaseClient,
	createSnapshotReader,
	runWithDatabaseClient,
} from "@repo/database/client";
import { PrismaClient } from "@repo/database/generated-client";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import {
	afterAll,
	afterEach,
	aroundEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

const mocks = vi.hoisted(() => ({ put: vi.fn(), dispatch: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@repo/storage", async (original) => ({
	...(await original<typeof import("@repo/storage")>()),
	putGuestReference: mocks.put,
}));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: mocks.dispatch }));
import { uploadGuestReference } from "./guest-upload";
import { currentMediaAssetVerificationBoundary } from "./lib/asset-authorization";
import { ensureGuestBrowserSubject, guestUploadIdentity } from "./lib/guest-browser";
import { loadGuestCapability } from "./lib/guest-capability";
import { completeGuestDraftUpload } from "./procedures/complete-guest-upload";
import { getGuestCapability } from "./procedures/get-guest-capability";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const DATABASE_URL = process.env.DATABASE_URL;
const abuseSecret = "database-drift-independent-abuse-secret-32-bytes";
const abuseKeyVersion = "launch-key-v1";
const saasOrigin = "https://saas.test";

let client: PrismaClient;

describe("guest capability database drift fence", () => {
	beforeAll(async () => {
		client = new PrismaClient({
			adapter: new PrismaPg({ connectionString: safeTestDatabaseUrl() }),
		});
		await client.$connect();
	});

	// Route every handler and its auth hooks to the disposable fixture database.
	// Requests testing the lazy reader override this scope with their own client.
	aroundEach((runTest) => runWithDatabaseClient(client, runTest));

	beforeEach(async () => {
		await client.$executeRawUnsafe(
			'TRUNCATE TABLE "runtime_config_override", "guest_abuse_bucket", "media_upload_session", "media_asset", "generation_draft", "guest_session_bootstrap" CASCADE',
		);
		vi.stubEnv("NODE_ENV", "test");
		vi.stubEnv("BETTER_AUTH_SECRET", "test-only-guest-browser-signing-secret-32-bytes");
		vi.stubEnv("GUEST_MEDIA_ENABLED", "true");
		vi.stubEnv("GUEST_PROMOTION_PERIOD", "promotion-a");
		vi.stubEnv("GUEST_RISK_BUDGET_MICROS", "350000");
		vi.stubEnv("GUEST_HARD_BUDGET_MICROS", "350000");
		vi.stubEnv("MEDIA_GENERATION_ENABLED", "true");
		vi.stubEnv("MEDIA_SAFETY_ADAPTER", "test");
		vi.stubEnv("MEDIA_ALLOW_TEST_SAFETY_ADAPTER", "true");
		vi.stubEnv("MEDIA_ENABLED_PROVIDERS", "kie");
		vi.stubEnv("MEDIA_KIE_IMAGE_CERTIFIED_CATALOG_VERSIONS", "2026-09-14.1");
		vi.stubEnv("MEDIA_NANO_BANANA_2_LITE_ENABLED", "true");
		vi.stubEnv("GUEST_ABUSE_HMAC_SECRET", abuseSecret);
		vi.stubEnv("GUEST_ABUSE_HMAC_VERSION", abuseKeyVersion);
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", saasOrigin);
		vi.stubEnv("MEDIA_TRUSTED_PROXY_PROVIDER", "cloudflare");
		await client.runtimeConfigOverride.create({
			data: {
				configKey: "media.guestGeneration.enabled",
				version: 17,
				value: {
					enabled: true,
					abuseHmacKeyVersion: abuseKeyVersion,
					abuseHmacKeyIdentity: guestAbuseHmacKeyIdentity(abuseSecret),
				},
				reason: "database capability drift test",
				createdByUserId: "test:capability-drift",
				createdAt: new Date("2026-06-01T00:00:00.000Z"),
			},
		});
		vi.clearAllMocks();
		mocks.put.mockImplementation(async ({ expectedSha256 }) => ({
			etag: "local-etag",
			sha256: expectedSha256,
		}));
	});
	afterEach(() => vi.unstubAllEnvs());
	afterAll(async () => {
		await client?.$disconnect();
	});

	async function fixture() {
		const capability = (await loadGuestCapability(process.env)).snapshot;
		expect(capability.enabled).toBe(true);
		const responseHeaders = new Headers();
		const browser = ensureGuestBrowserSubject(new Headers(), responseHeaders);
		const headers = new Headers({
			origin: saasOrigin,
			"cf-connecting-ip": "203.0.113.9",
			cookie: responseHeaders.get("set-cookie")!.split(";")[0]!,
		});
		const input = {
			requestId: crypto.randomUUID(),
			capabilityVersion: capability.version,
			productKey: "image-nano-banana-2-lite",
			sha256: "a".repeat(64),
		};
		const { assetId, sessionId, ownerId } = guestUploadIdentity(browser, input.requestId);
		const send = (probe = false, patch: object = {}) => {
			const requestHeaders = new Headers(headers);
			requestHeaders.set(
				"x-ezpic-upload",
				JSON.stringify({ ...input, contentType: "image/png", bytes: 8, ...patch }),
			);
			if (probe) requestHeaders.set("x-ezpic-upload-status", "1");
			else {
				requestHeaders.set("content-type", "image/png");
				requestHeaders.set("x-turnstile-token", crypto.randomUUID());
			}
			return uploadGuestReference(
				new Request(saasOrigin + GUEST_UPLOAD_PATH, {
					method: "POST",
					headers: requestHeaders,
					body: probe ? undefined : new Uint8Array(8),
				}),
			);
		};
		const submission = {
			...input,
			skuKey: "nano-banana-2-lite-1k" as const,
			prompt: "Replace the background",
			aspectRatio: "auto" as const,
		};
		const complete = (patch: object = {}) =>
			call(
				completeGuestDraftUpload,
				{ ...submission, ...patch },
				{ context: { headers, responseHeaders: new Headers() } },
			);
		const completeHttp = async () => {
			const { editor } = await import("../../editor");
			const requestHeaders = new Headers(headers);
			requestHeaders.set("Content-Type", "application/json");
			return editor.request(saasOrigin + "/api/media/guest-drafts/upload-completions", {
				method: "POST",
				headers: requestHeaders,
				body: JSON.stringify({ ...submission, returnTo: "/blog/1980s-ai-photo?preset=portrait" }),
			});
		};
		async function approve() {
			const verification = currentMediaAssetVerificationBoundary();
			const validUntil = new Date(Date.now() + 3600000);
			const providerTaskId = crypto.randomUUID();
			await client.mediaAsset.update({
				where: { id: assetId },
				data: {
					verificationGeneration: 1,
					verificationAttemptCount: 1,
					verificationProvider: verification.provider,
					verificationProviderTaskId: providerTaskId,
					verificationRuleVersion: verification.ruleVersion,
					verificationPolicyVersion: verification.policyVersion,
					verificationValidUntil: validUntil,
				},
			});
			await client.assetModerationResult.create({
				data: {
					assetId,
					assetChecksum: input.sha256,
					verificationGeneration: 1,
					attemptNumber: 1,
					evidenceKind: "INPUT",
					provider: verification.provider,
					providerTaskId,
					ruleVersion: verification.ruleVersion,
					policyVersion: verification.policyVersion,
					status: "APPROVED",
					reasonCode: "ALLOW",
					categories: {},
					rawEnvelope: {},
					validUntil,
					createdAt: verification.now,
				},
			});
			await client.mediaAsset.update({ where: { id: assetId }, data: { status: "READY" } });
		}
		const requestBody = JSON.stringify({
			json: {
				productKey: submission.productKey,
				skuKey: submission.skuKey,
				prompt: submission.prompt,
				aspectRatio: submission.aspectRatio,
				sourceAssetId: assetId,
				capabilityVersion: input.capabilityVersion,
				idempotencyKey: crypto.randomUUID(),
				deviceId: crypto.randomUUID(),
				turnstileToken: crypto.randomUUID(),
			},
		});
		const generate = async () => {
			const { editor } = await import("../../editor");
			const requestHeaders = new Headers(headers);
			requestHeaders.set("Content-Type", "application/json");
			return runWithCloudflareFreeEligibility("US", () =>
				editor.request(saasOrigin + "/api/rpc/media/submitGuestGeneration", {
					method: "POST",
					headers: requestHeaders,
					body: requestBody,
				}),
			);
		};
		return {
			headers,
			input,
			assetId,
			sessionId,
			ownerId,
			send,
			complete,
			completeHttp,
			approve,
			generate,
		};
	}

	// Model the Worker lifetime. Every request gets a separate pool.
	async function editorRequest<T>(request: () => Promise<T>) {
		const reader = createSnapshotReader(safeTestDatabaseUrl());
		const initialize = vi.fn(() => client);
		try {
			const result = await runWithDatabaseClient(
				createLazyDatabaseClient(initialize),
				request,
				reader,
			);
			expect(initialize).not.toHaveBeenCalled();
			return result;
		} finally {
			await reader.$disconnect();
		}
	}

	it("reads live browser eligibility and shutdowns without initializing the full editor database client", async () => {
		const request = () =>
			editorRequest(() =>
				runWithCloudflareFreeEligibility("US", () =>
					call(getGuestCapability, undefined, {
						context: {
							headers: new Headers({ [GUEST_TRIAL_ALLOWANCE_HEADER]: "1" }),
							responseHeaders: new Headers(),
						},
					}),
				),
			);
		const expected = (await loadGuestCapability(process.env)).snapshot;
		expect(expected.enabled).toBe(true);
		await expect(request()).resolves.toMatchObject({
			enabled: true,
			reason: "TRIAL_AVAILABLE",
			version: expected.version,
		});
		await client.runtimeConfigOverride.createMany({
			data: GUEST_TRIAL_PRODUCT_KEYS.map((productKey, index) => ({
				configKey: `media.model.${productKey}.enabled`,
				active: true,
				version: 19 + index,
				value: false,
				reason: "disable new trials for all three products",
				createdByUserId: "test:capability-drift",
			})),
		});
		await expect(request()).resolves.toMatchObject({
			enabled: true,
			reason: "ACCOUNT_REQUIRED",
			disabledProducts: expect.arrayContaining(GUEST_TRIAL_PRODUCT_KEYS),
		});
		await client.runtimeConfigOverride.create({
			data: {
				configKey: "media.generation.enabled",
				active: true,
				version: 18,
				value: false,
				reason: "disable generation",
				createdByUserId: "test:capability-drift",
			},
		});
		const disabled = await request();
		expect(disabled.enabled).toBe(false);
		expect(disabled.version).not.toBe(expected.version);
	});

	it("hints a full upload window on the existing trial check without touching a sealed upload", async () => {
		const f = await fixture();
		const original = await f.send();
		expect(original.status).toBe(200);
		const check = (trial = true) =>
			editorRequest(async () => {
				const { editor } = await import("../../editor");
				const headers = new Headers(f.headers);
				if (trial) headers.set(GUEST_TRIAL_ALLOWANCE_HEADER, "1");
				return runWithCloudflareFreeEligibility("US", () =>
					editor.request(saasOrigin + "/api/media/guest-capability", { headers }),
				);
			});
		const hint = "x-ezpic-upload-retry-after";
		const open = await check();
		expect(open.headers.has(hint)).toBe(false);
		const publicCapability = await open.json();
		expect(publicCapability).toMatchObject({
			reason: "TRIAL_AVAILABLE",
			version: f.input.capabilityVersion,
		});
		const { limits } = (await loadGuestCapability()).config;
		// Cover an hour rollover between the real upload and the HTTP checks.
		await client.$executeRaw`INSERT INTO guest_abuse_bucket
			(id, scope, "subjectHash", "windowStart", "windowEnd", "expiresAt", "updatedAt")
			SELECT gen_random_uuid()::text, scope, "subjectHash", "windowEnd",
				"windowEnd" + interval '1 hour', "expiresAt" + interval '1 hour', now()
			FROM guest_abuse_bucket WHERE scope='guest-upload:global:hour'`;
		await client.guestAbuseBucket.updateMany({
			where: { scope: "guest-upload:global:hour" },
			data: { requestCount: BigInt(limits.maximumGlobalRequestsPerHour) },
		});
		const full = await check();
		expect(full.status).toBe(200);
		expect(full.headers.get("cache-control")).toContain("no-store");
		expect(Number(full.headers.get(hint))).toBeGreaterThan(0);
		expect(Number(full.headers.get(hint))).toBeLessThanOrEqual(3600);
		expect(await full.json()).toEqual(publicCapability);
		expect((await check(false)).headers.has(hint)).toBe(false);
		const ignored = await f.send(false, { requestId: crypto.randomUUID() });
		expect(ignored.status).toBe(429);
		expect(await (await f.send(true)).json()).toEqual(await original.json());
		expect(mocks.put).toHaveBeenCalledOnce();
		expect(await client.mediaUploadSession.count()).toBe(1);
		await client.guestAbuseBucket.updateMany({
			where: { scope: "guest-upload:global:hour" },
			data: { requestCount: BigInt(limits.maximumGlobalRequestsPerHour - 1) },
		});
		expect((await check()).headers.has(hint)).toBe(false);
	});

	it("writes and schedules once, rejects mismatches, and returns one bound claim after a reviewed upload", async () => {
		const f = await fixture();
		await expect((await f.send(true)).json()).resolves.toEqual({ status: "RETRY" });
		const response = await f.send();
		expect(response.status).toBe(200);
		const receipt = await response.json();
		expect(receipt).toEqual({
			assetId: f.assetId,
			status: "SEALED",
			expiresAt: expect.any(String),
		});
		await expect((await f.send(true)).json()).resolves.toEqual(receipt);
		await expect((await f.send()).json()).resolves.toEqual(receipt);
		expect((await f.send(true, { sha256: "b".repeat(64) })).status).toBe(409);
		expect(mocks.put).toHaveBeenCalledOnce();
		expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
			"media-deliver-events",
			{ eventIds: [expect.any(String)] },
			expect.anything(),
		);
		expect(await client.mediaUploadSession.count()).toBe(1);
		expect(
			await client.storageUsageReservation.count({
				where: { referenceKey: "media-upload:" + f.sessionId },
			}),
		).toBe(1);
		// A quick first read can spend only 150 ms of the wait budget. The
		// remaining delay varies with PostgreSQL time and is capped at 1 second.
		const pending = await f.complete();
		expect(pending).toEqual({ status: "PENDING", retryAfterMs: expect.any(Number) });
		if (pending.status !== "PENDING") throw new Error("EXPECTED_PENDING_UPLOAD");
		expect(Number.isInteger(pending.retryAfterMs)).toBe(true);
		expect(pending.retryAfterMs).toBeGreaterThanOrEqual(500);
		expect(pending.retryAfterMs).toBeLessThanOrEqual(1000);
		expect(await client.generationDraft.count()).toBe(0);
		await f.approve();
		const [first, replay] = await Promise.all([
			editorRequest(() => f.complete()),
			editorRequest(() => f.complete()),
		]);
		expect(first).toEqual({ status: "READY", handoff: "LOGIN_REQUIRED" });
		expect(replay).toEqual(first);
		const http = await f.completeHttp();
		expect(http.status).toBe(200);
		expect(await http.json()).toEqual(first);
		expect(http.headers.get("cache-control")).toContain("no-store");
		const claimCookies = http.headers.getSetCookie();
		expect(claimCookies).toHaveLength(2);
		const token = claimCookies[0]!.split(";")[0]!.split("=")[1]!;
		expect(claimCookies[0]).toContain(
			"media_draft_claim=" + token + "; HttpOnly; SameSite=Lax; Path=/draft/continue",
		);
		expect(claimCookies[1]).toContain(
			"media_effect_return=%2Fblog%2F1980s-ai-photo%3Fpreset%3Dportrait;",
		);
		expect((await f.completeHttp()).headers.getSetCookie()).toEqual(claimCookies);
		await expect(f.complete({ prompt: "different" })).rejects.toThrow();
		await expect(f.complete({ sha256: "c".repeat(64) })).rejects.toThrow();
		const cookies = new Headers();
		ensureGuestBrowserSubject(new Headers(), cookies);
		f.headers.set("cookie", cookies.get("set-cookie")!.split(";")[0]!);
		await expect(f.complete()).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		const wrongBrowser = await f.completeHttp();
		expect(wrongBrowser.status).toBe(410);
		expect(wrongBrowser.headers.getSetCookie()).toEqual([]);
		await expect((await f.send(true)).json()).resolves.toEqual({ status: "RETRY" });
		expect(await client.generationDraft.count()).toBe(1);
		expect(await client.guestSessionBootstrap.count()).toBe(1);
	}, 15000);

	it("creates a real Better Auth guest only after approval and reuses only that exact session", async () => {
		const f = await fixture();
		expect((await editorRequest(() => f.send())).status).toBe(200);
		await f.approve();
		const request = () =>
			editorRequest(() => runWithCloudflareFreeEligibility("US", () => f.completeHttp()));
		const response = await request();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "READY", handoff: "SESSION_READY" });
		const cookies = response.headers.getSetCookie();
		const sessionCookie = cookies.find((c) => c.includes("better-auth.session_token="));
		expect(sessionCookie).toContain("HttpOnly");
		expect(cookies.join(";")).not.toContain("media_draft_claim");
		expect(cookies.join(";")).not.toContain("media_guest_bootstrap");
		const bootstrap = await client.guestSessionBootstrap.findUniqueOrThrow({
			where: { sourceAssetId: f.assetId },
			include: { owner: true },
		});
		expect(bootstrap.owner).toMatchObject({
			isAnonymous: true,
			emailVerified: false,
			role: "user",
			banned: false,
			twoFactorEnabled: false,
			onboardingComplete: false,
			email: expect.stringMatching(/^guest-[0-9a-f]{48}@anonymous\.invalid$/),
		});
		expect(bootstrap.completedAt).not.toBeNull();
		const denied = await request();
		expect(denied.status).toBe(410);
		expect(denied.headers.getSetCookie()).toEqual([]);
		f.headers.set("cookie", f.headers.get("cookie") + "; " + sessionCookie!.split(";")[0]);
		const replay = await request();
		expect(await replay.json()).toEqual({ status: "READY", handoff: "SESSION_READY" });
		expect(replay.headers.getSetCookie().join(";")).not.toContain("media_draft_claim");
		expect(
			replay.headers.getSetCookie().some((c) => c.includes("better-auth.session_token=")),
		).toBe(false);
		const userId = bootstrap.ownerId!;
		expect(await client.session.count({ where: { userId } })).toBe(1);
		const draft = await client.generationDraft.findUniqueOrThrow({
			where: { id: bootstrap.claimedDraftId! },
		});
		expect(draft).toMatchObject({
			status: "SUBMITTED",
			ownerId: userId,
			submittedByUserId: userId,
			assetId: f.assetId,
			productKey: f.input.productKey,
		});
		expect(
			await client.mediaAsset.findUnique({
				where: { id: f.assetId },
				select: { ownerId: true, status: true },
			}),
		).toEqual({ ownerId: userId, status: "READY" });
		expect(
			await client.creditAccount.count({ where: { ownerType: "USER", ownerId: userId } }),
		).toBe(0);
		expect(await client.generationDraft.count()).toBe(1);

		// Keep real Better Auth, admission, quote, evidence and PostgreSQL.
		// No provider calls: the local test adapter handles prompt review.
		const admitted = await editorRequest(f.generate);
		expect(admitted.status).toBe(200);
		const snapshot = (await admitted.json()) as { json: { jobId: string; stage: string } };
		expect(snapshot.json.stage).toBe("WAITING");
		const accepted = await editorRequest(f.generate);
		expect(accepted.status).toBe(200);
		expect(await accepted.json()).toMatchObject({ json: { jobId: snapshot.json.jobId } });
		expect(await client.generationJob.count({ where: { ownerId: userId } })).toBe(1);
		expect(await client.creditReservation.count({ where: { account: { ownerId: userId } } })).toBe(
			1,
		);
		expect(await client.guestMediaTrial.count({ where: { sourceBootstrapId: bootstrap.id } })).toBe(
			1,
		);
		expect(await client.creditLedgerEntry.count({ where: { account: { ownerId: userId } } })).toBe(
			2,
		);
		expect((await request()).status).toBe(410);
	}, 15000);

	it("keeps a broken stream on the same reservation and lets only its writer shorten the lease", async () => {
		const f = await fixture();
		const where = { id: f.sessionId };
		const read = () =>
			client.mediaUploadSession.findUniqueOrThrow({
				where,
				select: {
					status: true,
					finalizationLeaseExpiresAt: true,
					finalizationToken: true,
					assetId: true,
				},
			});
		mocks.put.mockRejectedValueOnce(new Error("client disconnected"));
		const start = Date.now();
		expect((await f.send()).status).toBe(503);
		const interrupted = await read();
		expect(interrupted.status).toBe("FINALIZING");
		expect(interrupted.finalizationLeaseExpiresAt!.getTime()).toBeGreaterThan(start);
		expect(interrupted.finalizationLeaseExpiresAt!.getTime()).toBeLessThanOrEqual(
			Date.now() + 2100,
		);
		expect(mocks.dispatch).not.toHaveBeenCalled();

		const nextLease = new Date(Date.now() + 30000);
		await client.mediaUploadSession.update({
			where,
			data: { finalizationLeaseExpiresAt: nextLease },
		});
		for (const [ownerId, finalizationToken] of [
			[f.ownerId, crypto.randomUUID()],
			["different", interrupted.finalizationToken!],
		] as const) {
			await releaseInterruptedGuestUpload(
				{ sessionId: f.sessionId, ownerId, finalizationToken },
				client,
			);
		}
		expect((await read()).finalizationLeaseExpiresAt).toEqual(nextLease);
		await expect((await f.send(true)).json()).resolves.toMatchObject({ status: "PENDING" });
		await expect((await f.send()).json()).resolves.toMatchObject({ status: "PENDING" });
		expect(mocks.put).toHaveBeenCalledOnce();
		await client.mediaUploadSession.update({
			where,
			data: { finalizationLeaseExpiresAt: new Date(0) },
		});
		await expect((await f.send(true)).json()).resolves.toEqual({ status: "RETRY" });
		await expect((await f.send()).json()).resolves.toMatchObject({
			status: "SEALED",
			assetId: f.assetId,
		});
		expect(mocks.put).toHaveBeenCalledTimes(2);
		expect(mocks.dispatch).toHaveBeenCalledOnce();
		expect((await read()).status).toBe("COMPLETED");
		expect(await client.mediaUploadSession.count()).toBe(1);
		expect(
			await client.storageUsageReservation.count({
				where: { referenceKey: "media-upload:" + f.sessionId },
			}),
		).toBe(1);
	});

	it("rejects promotion drift without consuming a reviewed upload", async () => {
		const f = await fixture();
		expect((await f.send()).status).toBe(200);
		await f.approve();
		const read = () =>
			client.mediaUploadSession.findUniqueOrThrow({
				where: { id: f.sessionId },
				select: { tokenHash: true, guestCompletionConsumedAt: true },
			});
		const before = await read();
		vi.stubEnv("GUEST_PROMOTION_PERIOD", "promotion-b");
		await expect(f.complete()).rejects.toThrow("GUEST_CAPABILITY_CHANGED");
		expect(await read()).toEqual(before);
		expect(before.guestCompletionConsumedAt).toBeNull();
		expect(
			await Promise.all([client.generationDraft.count(), client.guestSessionBootstrap.count()]),
		).toEqual([0, 0]);
	});
});

function safeTestDatabaseUrl(): string {
	if (!TEST_DATABASE_URL) throw new Error("BLOCKED_BY_ENVIRONMENT: TEST_DATABASE_URL is required");
	if (!DATABASE_URL || TEST_DATABASE_URL === DATABASE_URL) {
		throw new Error("UNSAFE_TEST_DATABASE: DATABASE_URL must be distinct from TEST_DATABASE_URL");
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
