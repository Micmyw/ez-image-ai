import { createHash } from "node:crypto";

import { call } from "@orpc/server";
import { EZPIC_PRODUCT_KEYS } from "@repo/config";
import * as guestConfig from "@repo/config/guest-media";
import { SqlConnectionTimeout } from "@repo/database/transaction-errors";
import { runWithMediaJobEvents, type MediaJobHub } from "@repo/jobs/realtime/context";
import { jobEventsFixture } from "@repo/jobs/realtime/job-events.fixture";
import { logger } from "@repo/logs";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const databaseMocks = vi.hoisted(() => ({
	snapshots: { $queryRaw: vi.fn() },
	getSession: vi.fn(),
	authHandler: vi.fn(),
	consume: vi.fn(),
	claim: vi.fn(),
	finalizeDraft: vi.fn(),
	recoverDraft: vi.fn(),
	review: vi.fn(),
	resolveOverride: vi.fn(),
}));
vi.mock("@repo/auth", () => ({
	auth: { handler: databaseMocks.authHandler, api: { getSession: databaseMocks.getSession } },
}));
vi.mock("@repo/database/media-guest-runtime", () => ({
	readGuestRuntimeSwitches: databaseMocks.resolveOverride,
	readGuestUploadReview: databaseMocks.review,
}));
vi.mock("@repo/database/analytics", () => ({ recordGrowthEvent: vi.fn() }));
vi.mock("@repo/database/media-editor", () => ({
	consumeGuestBootstrap: databaseMocks.consume,
	claimGuestGenerationDraftTransaction: databaseMocks.claim,
	finalizeGuestDraftFromReadyUploadTransaction: databaseMocks.finalizeDraft,
	canRecoverGuestDraftClaim: databaseMocks.recoverDraft,
}));
vi.mock("@repo/database/client", () => ({
	db: {},
	getSnapshotReader: () => databaseMocks.snapshots,
	getRequestSqlDatabase: () => databaseMocks.snapshots,
}));

import { completeGuestDraftUpload } from "../procedures/complete-guest-upload";
import { ensureGuestBrowserSubject, guestUploadIdentity } from "./guest-browser";
import {
	assertGuestCapabilityVersion,
	loadGuestCapability,
	assertGuestProductAvailable,
} from "./guest-capability";

const enabledEnvironment = {
	NODE_ENV: "development",
	MEDIA_GENERATION_ENABLED: "true",
	MEDIA_ENABLED_PROVIDERS: "kie",
	MEDIA_KIE_IMAGE_CERTIFIED_CATALOG_VERSIONS: "2026-09-14.1",
	KIE_API_KEY: "test-kie-key",
	GUEST_MEDIA_ENABLED: "true",
	GUEST_PROMOTION_PERIOD: "2026-launch",
	BETTER_AUTH_SECRET: "test-browser-signing-secret-at-least-32-chars",
	GUEST_ABUSE_HMAC_SECRET: "independent-guest-abuse-secret-at-least-32-bytes",
	GUEST_ABUSE_HMAC_VERSION: "launch-key-v1",
	MEDIA_TRUSTED_PROXY_PROVIDER: "cloudflare",
};
const capabilityOverride = {
	enabled: true as const,
	version: 17,
	createdAt: new Date("2026-06-01T00:00:00.000Z"),
	abuseHmacKeyVersion: enabledEnvironment.GUEST_ABUSE_HMAC_VERSION,
	abuseHmacKeyIdentity: createHash("sha256")
		.update(`guest-abuse-hmac-key\0${enabledEnvironment.GUEST_ABUSE_HMAC_SECRET}`, "utf8")
		.digest("hex"),
};

async function loadGuestCapabilitySnapshot(environment: Record<string, unknown>) {
	return (await loadGuestCapability(environment)).snapshot;
}

const prohibitedCapabilityFields = [
	"abuseHmac",
	"apiKey",
	"bucketName",
	"costEvidenceId",
	"costMicros",
	"hardBudgetMicros",
	"keyIdentity",
	"modelId",
	"provider",
	"providerCostMicros",
	"providerModelId",
	"routes",
	"secretKey",
	"siteKey",
	"storageObjectKey",
	"trustedProxyPolicy",
	"weight",
] as const;

function collectCapabilityKeys(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(collectCapabilityKeys);
	if (!value || typeof value !== "object") return [];
	return Object.entries(value).flatMap(([key, nested]) => [key, ...collectCapabilityKeys(nested)]);
}

function collectCapabilityStrings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(collectCapabilityStrings);
	if (!value || typeof value !== "object") return [];
	return Object.values(value).flatMap(collectCapabilityStrings);
}

function expectNoPrivateCapabilityData(
	value: unknown,
	privateValues: readonly string[] = [],
): void {
	const keys = collectCapabilityKeys(value);
	const strings = collectCapabilityStrings(value).map((entry) => entry.toLowerCase());
	const serialized = JSON.stringify(value);

	for (const field of prohibitedCapabilityFields) expect(keys).not.toContain(field);
	for (const provider of ["kie", "openrouter", "replicate", "gemini"]) {
		expect(strings).not.toContain(provider);
	}
	for (const privateValue of privateValues) expect(serialized).not.toContain(privateValue);
}

describe("guest capability snapshot", () => {
	beforeEach(() => {
		vi.clearAllMocks();

		databaseMocks.resolveOverride.mockResolvedValue({
			override: capabilityOverride,
			disabledKeys: [],
		});
	});

	it("requires both the environment gate and active literal-true database override", async () => {
		const enabled = await loadGuestCapabilitySnapshot(enabledEnvironment);
		expect(enabled).toMatchObject({
			enabled: true,
			reason: null,
		});
		expect(enabled.disabledProducts).not.toContain("image-gpt-image-2");
		expect(enabled.disabledProducts).toContain("image-minimax-h3");

		databaseMocks.resolveOverride.mockResolvedValue({ override: null, disabledKeys: [] });
		await expect(loadGuestCapabilitySnapshot(enabledEnvironment)).resolves.toMatchObject({
			enabled: false,
			reason: "GUEST_RUNTIME_DISABLED",
		});
	});

	it.each(["", "fal", "kie,unknown"])(
		"closes upload when there is no usable image provider (%s)",
		async (providers) => {
			const before = await loadGuestCapabilitySnapshot(enabledEnvironment);
			const snapshot = await loadGuestCapabilitySnapshot({
				...enabledEnvironment,
				MEDIA_ENABLED_PROVIDERS: providers,
			});
			expect(snapshot).toMatchObject({
				enabled: false,
				reason: "GUEST_PRODUCTS_UNAVAILABLE",
				disabledProducts: EZPIC_PRODUCT_KEYS,
			});
			expect(snapshot.version).not.toBe(before.version);
			expectNoPrivateCapabilityData(snapshot, [enabledEnvironment.KIE_API_KEY]);
		},
	);

	it("enables paid upload choices without exposing a second model or price list", async () => {
		const before = await loadGuestCapabilitySnapshot(enabledEnvironment);
		const snapshot = await loadGuestCapabilitySnapshot({
			...enabledEnvironment,
			MEDIA_GPT_IMAGE_2_5_FLARE_ENABLED: "true",
			MEDIA_GPT_IMAGE_2_5_SUNBURST_ENABLED: "true",
			MEDIA_SEEDREAM_4_ENABLED: "true",
		});
		for (const key of [
			"image-gpt-image-2-5-flare",
			"image-gpt-image-2-5-sunburst",
			"image-seedream-4",
		]) {
			expect(() => assertGuestProductAvailable(before, key)).toThrow("GUEST_PRODUCT_UNAVAILABLE");
			expect(assertGuestProductAvailable(snapshot, key)).toBe(key);
		}
		expect(() => assertGuestProductAvailable(snapshot, "toString")).toThrow(
			"GUEST_PRODUCT_UNAVAILABLE",
		);
		expect(snapshot.version).not.toBe(before.version);
		expect(snapshot).not.toHaveProperty("products");
		expectNoPrivateCapabilityData(snapshot, [enabledEnvironment.KIE_API_KEY]);
	});

	it("uses the last full upload window without changing eligibility or publishing counts", async () => {
		const {
			snapshot,
			config: { limits },
		} = await loadGuestCapability(enabledEnvironment);
		const minute = {
			unit: "minute",
			used: limits.maximumGlobalRequestsPerMinute,
			until: Date.now() + 20_000,
		};
		const hour = {
			unit: "hour",
			used: limits.maximumGlobalRequestsPerHour,
			until: Date.now() + 300_000,
		};
		for (const fullHour of [false, true]) {
			databaseMocks.resolveOverride.mockResolvedValueOnce({
				override: capabilityOverride,
				disabledKeys: [],
				trialUsed: false,
				uploadWindows: [{ ...hour, used: fullHour ? hour.used : hour.used - 1 }, minute],
			});
			const next = await loadGuestCapability(enabledEnvironment, {
				browserSubjectHash: "a".repeat(64),
			});
			expect(next.uploadRetryAt).toBe(fullHour ? hour.until : minute.until);
			expect(next.snapshot).toEqual(snapshot);
		}
	});

	it("rechecks both live sources and never caches eligibility across requests", async () => {
		const first = await loadGuestCapability(enabledEnvironment);

		const second = await loadGuestCapability(enabledEnvironment);
		expect(second.snapshot).not.toBe(first.snapshot);
		expect(second.config).not.toBe(first.config);
		expect(second.snapshot.disabledProducts).toEqual(first.snapshot.disabledProducts);
		expect(Object.isFrozen(second.snapshot.disabledProducts)).toBe(true);
		expect(second.snapshot.version).toBe(first.snapshot.version);

		databaseMocks.resolveOverride.mockRejectedValueOnce(new Error("database unavailable"));
		const failed = await loadGuestCapability(enabledEnvironment);
		expect(failed.snapshot).toMatchObject({ enabled: false, disabledProducts: EZPIC_PRODUCT_KEYS });
		expect(failed.snapshot.version).not.toBe(first.snapshot.version);
		expect(databaseMocks.resolveOverride).toHaveBeenCalledTimes(3);
		expect(databaseMocks.resolveOverride).toHaveBeenCalledWith(
			expect.anything(),
			expect.arrayContaining(["media.generation.enabled", "media.model.image-gpt-image-2.enabled"]),
			undefined,
		);
	});
	it("rechecks sponsorship and restores the same version when the policy returns", async () => {
		const first = await loadGuestCapabilitySnapshot(enabledEnvironment);
		const original = guestConfig.getGuestMediaConfig;
		const read = vi.spyOn(guestConfig, "getGuestMediaConfig");
		try {
			read.mockImplementationOnce((...args) => ({
				...original(...args),
				sponsorCredits: 1n,
			}));
			const invalid = await loadGuestCapabilitySnapshot(enabledEnvironment);
			expect(invalid).toMatchObject({ enabled: false, disabledProducts: EZPIC_PRODUCT_KEYS });
			expect(invalid.version).not.toBe(first.version);
			expect((await loadGuestCapabilitySnapshot(enabledEnvironment)).version).toBe(first.version);
		} finally {
			read.mockRestore();
		}
	});
	it("removes a runtime-disabled tier from the same executable catalog used by quotes", async () => {
		const before = await loadGuestCapabilitySnapshot(enabledEnvironment);
		databaseMocks.resolveOverride.mockResolvedValue({
			override: capabilityOverride,
			disabledKeys: ["media.model.image-gpt-image-2.enabled"],
		});
		const snapshot = await loadGuestCapabilitySnapshot(enabledEnvironment);

		expect(snapshot.version).not.toBe(before.version);
		expect(snapshot.disabledProducts).toContain("image-gpt-image-2");
		expect(snapshot.disabledProducts.filter((key) => key !== "image-gpt-image-2")).toEqual(
			before.disabledProducts,
		);
	});

	it("fails closed when the runtime source throws and exposes only the public contract", async () => {
		databaseMocks.resolveOverride.mockRejectedValue(new Error("database unavailable"));
		const snapshot = await loadGuestCapabilitySnapshot({
			...enabledEnvironment,
			GUEST_TURNSTILE_SECRET_KEY: "private-turnstile-secret",
			GUEST_HARD_BUDGET_MICROS: "1000000",
			GUEST_COST_EVIDENCE_ID: "private-provider-evidence",
		});
		expect(snapshot.enabled).toBe(false);
		expectNoPrivateCapabilityData(snapshot, [
			enabledEnvironment.KIE_API_KEY,
			enabledEnvironment.GUEST_ABUSE_HMAC_SECRET,
			capabilityOverride.abuseHmacKeyIdentity,
			"private-turnstile-secret",
			"private-provider-evidence",
			"1000000",
		]);
		expect(Object.keys(snapshot).sort()).toEqual([
			"disabledProducts",
			"enabled",
			"reason",
			"version",
		]);
	});

	it("fails closed when the selected and completed capability versions differ", () => {
		expect(() => assertGuestCapabilityVersion("guest-v17", "guest-v16")).toThrow(
			"GUEST_CAPABILITY_CHANGED",
		);
	});

	it("binds promotion, effective security configuration, and abuse-key identity into the version", async () => {
		const baseline = await loadGuestCapabilitySnapshot(enabledEnvironment);
		const unlimited = await loadGuestCapabilitySnapshot({
			...enabledEnvironment,
			GUEST_RISK_BUDGET_MICROS: "unlimited",
			GUEST_HARD_BUDGET_MICROS: "unlimited",
		});
		expect(unlimited.enabled).toBe(true);
		expectNoPrivateCapabilityData(unlimited, ["unlimited"]);
		const changedPromotion = await loadGuestCapabilitySnapshot({
			...enabledEnvironment,
			GUEST_PROMOTION_PERIOD: "2026-launch-b",
		});
		const changedRiskBudget = await loadGuestCapabilitySnapshot({
			...enabledEnvironment,
			GUEST_RISK_BUDGET_MICROS: "349999",
		});
		const changedSecret = await loadGuestCapabilitySnapshot({
			...enabledEnvironment,
			GUEST_ABUSE_HMAC_SECRET: "rotated-independent-guest-abuse-secret-32-bytes",
		});
		const changedKeyVersion = await loadGuestCapabilitySnapshot({
			...enabledEnvironment,
			GUEST_ABUSE_HMAC_VERSION: "launch-key-v2",
		});

		expect(baseline.version).toMatch(/^guest-v17-[a-f0-9]{64}$/);
		expect(
			new Set([
				baseline.version,
				unlimited.version,
				changedPromotion.version,
				changedRiskBudget.version,
				changedSecret.version,
				changedKeyVersion.version,
			]),
		).toHaveLength(6);
	});

	it("keeps capability identity stable across irrelevant environment and object-key ordering", async () => {
		const baseline = await loadGuestCapabilitySnapshot(enabledEnvironment);
		const reorderedWithNoise = Object.fromEntries([
			["UNRELATED_RUNTIME_NOISE", "ignored"],
			...Object.entries(enabledEnvironment).reverse(),
		]);

		await expect(loadGuestCapabilitySnapshot(reorderedWithNoise)).resolves.toMatchObject({
			version: baseline.version,
		});
	});

	it("accepts an open guest upload after changing only the presented default model", async () => {
		const getConfig = guestConfig.getGuestMediaConfig;
		const legacyDefault = { productKey: "image-minimax-h3", skuKey: "minimax-h3-1k" };
		const config = vi.spyOn(guestConfig, "getGuestMediaConfig");
		try {
			config.mockImplementationOnce(
				(...args) =>
					({
						...getConfig(...args),
						...legacyDefault,
					}) as ReturnType<typeof getConfig>,
			);
			const openDraft = await loadGuestCapabilitySnapshot(enabledEnvironment);
			const current = await loadGuestCapabilitySnapshot(enabledEnvironment);
			expect(() => assertGuestCapabilityVersion(openDraft.version, current.version)).not.toThrow();
		} finally {
			config.mockRestore();
		}
	});

	it("never serializes raw abuse or Turnstile secrets or their private identities", async () => {
		const snapshot = await loadGuestCapabilitySnapshot({
			...enabledEnvironment,
			GUEST_TURNSTILE_SECRET_KEY: "private-turnstile-secret",
		});
		const serialized = JSON.stringify(snapshot);

		expect(serialized).not.toContain(enabledEnvironment.GUEST_ABUSE_HMAC_SECRET);
		expect(serialized).not.toContain(capabilityOverride.abuseHmacKeyIdentity);
		expect(serialized).not.toContain("private-turnstile-secret");
		expect(Object.keys(snapshot).sort()).toEqual([
			"disabledProducts",
			"enabled",
			"reason",
			"version",
		]);
	});
});

describe("guest draft claims", () => {
	const requestId = crypto.randomUUID();
	const origin = "https://saas.test";
	let headers: Headers;
	let responseHeaders: Headers;
	let capabilityVersion: string;
	let binding: ReturnType<typeof guestUploadIdentity>;
	const input = () => ({
		requestId,
		capabilityVersion,
		productKey: "image-gpt-image-2",
		skuKey: "gpt-image-2-1k" as const,
		sha256: "a".repeat(64),
		prompt: "Replace the background",
		aspectRatio: "5:4" as const,
		background: "transparent" as const,
	});
	const invoke = (patch: object = {}, signal?: AbortSignal) =>
		call(
			completeGuestDraftUpload,
			{ ...input(), ...patch },
			{
				context: { headers, responseHeaders, requestId: "req-test" },
				signal,
			},
		);

	beforeEach(async () => {
		vi.resetAllMocks();
		for (const [name, value] of Object.entries(enabledEnvironment)) vi.stubEnv(name, value);
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", origin);
		const cookies = new Headers();
		responseHeaders = new Headers();
		binding = guestUploadIdentity(ensureGuestBrowserSubject(new Headers(), cookies), requestId);
		headers = new Headers({
			origin,
			"cf-connecting-ip": "203.0.113.10",
			cookie: cookies.get("set-cookie")!.split(";")[0]!,
		});
		databaseMocks.resolveOverride.mockResolvedValue({
			override: capabilityOverride,
			disabledKeys: [],
		});
		capabilityVersion = (await loadGuestCapabilitySnapshot(process.env)).version;
		databaseMocks.resolveOverride.mockClear();
		databaseMocks.consume.mockImplementation(async (input, createPrincipal) => {
			const created = await createPrincipal({ email: input.principalEmail });
			return created;
		});
		databaseMocks.authHandler.mockImplementation(async () =>
			Response.json(
				{ token: "secret-token", user: { id: "guest-id", isAnonymous: true } },
				{ headers: { "set-cookie": "better-auth.session_token=fake; Path=/; HttpOnly" } },
			),
		);
		databaseMocks.review.mockResolvedValue({
			state: "DECIDED",
			switches: { override: capabilityOverride, disabledKeys: [] },
		});
		databaseMocks.finalizeDraft.mockResolvedValue({ id: "draft" });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it("binds one immutable session to the signed browser, stores the controls and never logs the prompt or secrets", async () => {
		using log = vi.spyOn(logger, "info").mockImplementation(() => {});
		const result = await runWithCloudflareFreeEligibility("US", () => invoke());
		expect(result).toEqual({ status: "READY", handoff: "SESSION_READY" });
		expect(databaseMocks.consume).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				claimHash: databaseMocks.finalizeDraft.mock.calls[0]![0].claimTokenHash,
				promotionPeriod: enabledEnvironment.GUEST_PROMOTION_PERIOD,
				origin,
				expectedOrigin: origin,
				principalEmail: expect.stringMatching(/^guest-[a-f0-9]+@anonymous\.invalid$/),
			}),
			expect.any(Function),
			expect.anything(),
		);
		expect(databaseMocks.authHandler).toHaveBeenCalledOnce();
		const signIn = databaseMocks.authHandler.mock.calls[0]![0] as Request;
		expect(signIn.url).toBe(origin + "/api/auth/sign-in/anonymous");
		expect(signIn.headers.get("origin")).toBe(origin);
		expect(signIn.headers.get("cf-connecting-ip")).toBe("203.0.113.10");
		expect(signIn.headers.has("content-length")).toBe(false);
		expect(await signIn.text()).toBe("{}");
		expect(databaseMocks.getSession).not.toHaveBeenCalled();
		const cookies = responseHeaders.getSetCookie();
		expect(cookies).toEqual(["better-auth.session_token=fake; Path=/; HttpOnly"]);
		const token = databaseMocks.finalizeDraft.mock.calls[0]![0].claimTokenHash;
		expect(databaseMocks.claim).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				claimTokenHash: token,
				userId: "guest-id",
				expectedAssetId: binding.assetId,
				allowedProductKeys: [input().productKey],
				selection: expect.objectContaining({
					productKey: input().productKey,
					input: expect.objectContaining({ skuKey: input().skuKey, prompt: input().prompt }),
				}),
			}),
			expect.anything(),
			expect.any(Function),
		);
		expect(databaseMocks.review).toHaveBeenCalledWith(
			expect.objectContaining({
				ownerId: binding.ownerId,
				assetId: binding.assetId,
				sessionId: binding.sessionId,
				completionTokenHash: binding.completionTokenHash,
				expectedSha256: input().sha256,
				capabilityVersion,
			}),
			databaseMocks.snapshots,
			expect.arrayContaining(["media.generation.enabled"]),
		);
		expect(databaseMocks.finalizeDraft).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				sessionId: binding.sessionId,
				completionTokenHash: binding.completionTokenHash,
				prompt: input().prompt,
				aspectRatio: "5:4",
				background: "transparent",
				skuKey: input().skuKey,
				productKey: input().productKey,
			}),
			expect.anything(),
		);
		expect(log).toHaveBeenCalledWith(
			"media.flow.timing",
			expect.objectContaining({
				requestId: "req-test",
				assetId: binding.assetId,
				stage: "guest.upload.draft-created",
			}),
		);
		for (const value of [
			binding.completionTokenHash,
			input().prompt,
			token,
			"secret-token",
			"better-auth.session_token",
		])
			expect(JSON.stringify(log.mock.calls)).not.toContain(value);
	});

	it.each(["IN", null, "BR"])(
		"uses login without creating a trial principal for region %s",
		async (region) => {
			expect(await runWithCloudflareFreeEligibility(region, () => invoke())).toEqual({
				status: "READY",
				handoff: "LOGIN_REQUIRED",
			});
			expect(databaseMocks.consume).not.toHaveBeenCalled();
			expect(responseHeaders.getSetCookie()).toHaveLength(1);
		},
	);
	it.each([
		["GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED", "GUEST_CAPACITY_UNAVAILABLE"],
		["GUEST_BOOTSTRAP_LEASE_LOST", "GUEST_BOOTSTRAP_UNAVAILABLE"],
		["GUEST_BOOTSTRAP_IN_PROGRESS", "GUEST_BOOTSTRAP_UNAVAILABLE"],
		["GUEST_BOOTSTRAP_UNAVAILABLE", "GUEST_BOOTSTRAP_UNAVAILABLE"],
		["database private error", "GUEST_BOOTSTRAP_FAILED"],
	] as const)("does not expose a session or claim on %s", async (cause, code) => {
		databaseMocks.consume.mockRejectedValueOnce(new Error(cause));
		await expect(runWithCloudflareFreeEligibility("CA", () => invoke())).rejects.toThrow(code);
		expect(databaseMocks.authHandler).not.toHaveBeenCalled();
		expect(responseHeaders.getSetCookie()).toEqual([]);
	});
	it("waits for cleanup without forwarding Better Auth error details or cookies", async () => {
		let finished = false;
		databaseMocks.authHandler.mockResolvedValueOnce(
			new Response("private", { status: 403, headers: { "set-cookie": "bad=value" } }),
		);
		databaseMocks.consume.mockImplementationOnce(async (input, createPrincipal) => {
			try {
				return await createPrincipal({ email: input.principalEmail });
			} finally {
				await Promise.resolve();
				finished = true;
			}
		});
		await expect(runWithCloudflareFreeEligibility("DE", () => invoke())).rejects.toThrow(
			"GUEST_BOOTSTRAP_FAILED",
		);
		expect(finished).toBe(true);
		expect(responseHeaders.getSetCookie()).toEqual([]);
	});
	it("holds even valid auth cookies until the lease commits", async () => {
		databaseMocks.consume.mockImplementationOnce(async (input, createPrincipal) => {
			await createPrincipal({ email: input.principalEmail });
			throw new Error("GUEST_BOOTSTRAP_LEASE_LOST");
		});
		await expect(runWithCloudflareFreeEligibility("DE", () => invoke())).rejects.toThrow(
			"GUEST_BOOTSTRAP_UNAVAILABLE",
		);
		expect(responseHeaders.getSetCookie()).toEqual([]);
	});
	describe("private input review hints", () => {
		const pending = { state: "VERIFYING", retryAfterMs: 500 };
		function connection() {
			const socket = Object.assign(new EventTarget(), { accept: vi.fn(), close: vi.fn() });
			const fetch = vi.fn(async () => ({ status: 101, webSocket: socket }) as unknown as Response);
			return { socket, fetch };
		}
		const complete = (fetch: MediaJobHub["fetch"], signal?: AbortSignal) =>
			runWithMediaJobEvents(jobEventsFixture({ fetch }), () => invoke({}, signal));
		beforeEach(() => {
			vi.useFakeTimers();
			vi.stubEnv("MEDIA_JOB_EVENTS_ENABLED", "true");
		});

		it("wakes once, rechecks the same identity and never accepts a hint as approval", async () => {
			const { socket, fetch } = connection();
			databaseMocks.review.mockResolvedValueOnce(pending).mockResolvedValueOnce(pending);
			const result = complete(fetch);
			await vi.advanceTimersByTimeAsync(790);
			expect(databaseMocks.review).toHaveBeenCalledOnce();
			expect(socket.accept).toHaveBeenCalledOnce();
			socket.dispatchEvent(new Event("close"));
			await vi.advanceTimersByTimeAsync(0);
			expect(databaseMocks.review).toHaveBeenCalledTimes(2);
			expect(databaseMocks.review.mock.calls[1]).toEqual(databaseMocks.review.mock.calls[0]);
			expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(500);
			await expect(result).resolves.toMatchObject({ status: "READY" });
			expect(fetch).toHaveBeenCalledOnce();
			expect(fetch).toHaveBeenCalledWith(
				expect.objectContaining({
					method: "GET",
					url: `https://hub/guest-review?assetId=${binding.assetId}`,
				}),
			);
			expect(socket.close).toHaveBeenCalledOnce();
			expect(databaseMocks.finalizeDraft).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});

		it("covers a racing commit but still rejects a revoked upload", async () => {
			databaseMocks.review
				.mockResolvedValueOnce(pending)
				.mockRejectedValueOnce(new Error("REVOKED"));
			const fetch = vi.fn(async () => new Response(null, { status: 204 }));
			await expect(complete(fetch)).rejects.toThrow("REVOKED");
			expect(fetch).toHaveBeenCalledOnce();
			expect(databaseMocks.review).toHaveBeenCalledTimes(2);
			expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		});

		it("never opens a socket on failed identity, terminal state or when disabled", async () => {
			const { fetch } = connection();
			databaseMocks.review.mockRejectedValueOnce(new Error("GUEST_UPLOAD_UNAVAILABLE"));
			await expect(complete(fetch)).rejects.toThrow();
			await expect(complete(fetch)).resolves.toMatchObject({ status: "READY" });
			vi.stubEnv("MEDIA_JOB_EVENTS_ENABLED", "false");
			databaseMocks.review.mockResolvedValueOnce(pending);
			const result = complete(fetch);
			await vi.advanceTimersByTimeAsync(500);
			await expect(result).resolves.toMatchObject({ status: "READY" });
			expect(fetch).not.toHaveBeenCalled();
		});

		it("bounds a lost hint and closes the one socket even when still verifying", async () => {
			const { socket, fetch } = connection();
			databaseMocks.review.mockResolvedValue(pending);
			const result = complete(fetch);
			await vi.advanceTimersByTimeAsync(10_000);
			await expect(result).resolves.toEqual({ status: "PENDING", retryAfterMs: 500 });
			expect(databaseMocks.review).toHaveBeenCalledTimes(6);
			expect(fetch).toHaveBeenCalledOnce();
			expect(socket.close).toHaveBeenCalledOnce();
			expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		});

		it("uses the safety read if the notification is lost and releases the listener", async () => {
			const { socket, fetch } = connection();
			databaseMocks.review.mockResolvedValueOnce(pending);
			const result = complete(fetch);
			await vi.advanceTimersByTimeAsync(1999);
			expect(databaseMocks.review).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1);
			await expect(result).resolves.toMatchObject({ status: "READY" });
			expect(databaseMocks.review).toHaveBeenCalledTimes(2);
			expect(socket.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});

		it("rechecks a close during an in-flight read without waiting for the next interval", async () => {
			const { socket, fetch } = connection();
			databaseMocks.review.mockResolvedValueOnce(pending).mockImplementationOnce(async () => {
				socket.dispatchEvent(new Event("close"));
				return pending;
			});
			const result = complete(fetch);
			await vi.advanceTimersByTimeAsync(2000);
			await expect(result).resolves.toMatchObject({ status: "READY" });
			expect(databaseMocks.review).toHaveBeenCalledTimes(3);
			expect(socket.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});

		it.each([
			["DECIDED", { status: "READY" }],
			["BLOCKED", { status: "FAILED", code: "GUEST_UPLOAD_CONTENT_REJECTED" }],
			["VERIFYING", { status: "PENDING", retryAfterMs: 500 }],
			["disconnected", null],
		] as const)(
			"handles a wake racing the final pending read once (%s)",
			async (state, expected) => {
				const { socket, fetch } = connection();
				const owner = new AbortController();
				for (let i = 0; i < 5; i++) databaseMocks.review.mockResolvedValueOnce(pending);
				databaseMocks.review.mockImplementationOnce(async () => {
					if (state === "disconnected") owner.abort();
					socket.dispatchEvent(new Event("close"));
					socket.dispatchEvent(new Event("error"));
					return pending;
				});
				if (state === "VERIFYING") databaseMocks.review.mockResolvedValueOnce(pending);
				if (state === "BLOCKED") {
					databaseMocks.review.mockResolvedValueOnce({
						state,
						switches: { override: capabilityOverride, disabledKeys: [] },
					});
					databaseMocks.finalizeDraft.mockRejectedValueOnce(
						new Error("GUEST_UPLOAD_CONTENT_REJECTED"),
					);
				}
				const result = complete(fetch, owner.signal);
				await Promise.all([
					expected
						? expect(result).resolves.toMatchObject(expected)
						: expect(result).rejects.toThrow(),
					vi.advanceTimersByTimeAsync(10_000),
				]);
				expect(databaseMocks.review).toHaveBeenCalledTimes(state === "disconnected" ? 6 : 7);
				expect(databaseMocks.review.mock.calls.at(-1)).toEqual(databaseMocks.review.mock.calls[0]);
				expect(databaseMocks.finalizeDraft).toHaveBeenCalledTimes(
					state === "DECIDED" || state === "BLOCKED" ? 1 : 0,
				);
				if (state !== "DECIDED") expect(responseHeaders.getSetCookie()).toEqual([]);
				expect(fetch).toHaveBeenCalledOnce();
				expect(socket.close).toHaveBeenCalledOnce();
				expect(vi.getTimerCount()).toBe(0);
			},
		);

		it("cancels the timer and listener on disconnect before further reads", async () => {
			const { socket, fetch } = connection();
			const owner = new AbortController();
			databaseMocks.review.mockResolvedValueOnce(pending);
			const result = expect(complete(fetch, owner.signal)).rejects.toThrow();
			await vi.advanceTimersByTimeAsync(10);
			owner.abort();
			await result;
			expect(socket.close).toHaveBeenCalledOnce();
			expect(databaseMocks.review).toHaveBeenCalledOnce();
			expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		});

		it.each(["unavailable", "capacity", "timeout", "unresponsive"])(
			"respects the original poll when the upgrade fails (%s)",
			async (mode) => {
				const fetch = vi.fn(async (request: Request) => {
					if (mode === "capacity") return new Response(null, { status: 429 });
					if (mode === "unresponsive") return new Promise<Response>(() => {});
					if (mode === "timeout")
						await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
					throw new Error("unavailable");
				});
				databaseMocks.review.mockResolvedValueOnce(pending);
				const result = complete(fetch);
				await vi.advanceTimersByTimeAsync(499);
				expect(databaseMocks.review).toHaveBeenCalledOnce();
				await vi.advanceTimersByTimeAsync(1);
				await expect(result).resolves.toMatchObject({ status: "READY" });
				expect(fetch).toHaveBeenCalledOnce();
				expect(databaseMocks.review).toHaveBeenCalledTimes(2);
				expect(vi.getTimerCount()).toBe(0);
			},
		);
	});

	it("uses the committed next review time while keeping an early callback within one second", async () => {
		vi.useFakeTimers();
		databaseMocks.review.mockResolvedValue({ state: "VERIFYING", retryAfterMs: 1000 });
		const result = invoke();
		await vi.advanceTimersByTimeAsync(3000);
		await expect(result).resolves.toEqual({ status: "PENDING", retryAfterMs: 1000 });
		expect(databaseMocks.review).toHaveBeenCalledTimes(4);
		expect(databaseMocks.resolveOverride).not.toHaveBeenCalled();
		expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
	});

	it("receives fresh switches with the terminal decision without a second lookup", async () => {
		vi.useFakeTimers();
		const pending = { state: "VERIFYING", retryAfterMs: 500 };
		databaseMocks.review.mockResolvedValueOnce(pending).mockResolvedValueOnce(pending);
		const result = invoke();
		await vi.advanceTimersByTimeAsync(999);
		expect(databaseMocks.review).toHaveBeenCalledTimes(2);
		expect(databaseMocks.resolveOverride).not.toHaveBeenCalled();
		expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await expect(result).resolves.toMatchObject({ status: "READY" });
		expect(databaseMocks.review).toHaveBeenCalledTimes(3);
		expect(databaseMocks.resolveOverride).not.toHaveBeenCalled();
		expect(databaseMocks.finalizeDraft).toHaveBeenCalledOnce();
	});

	it("rechecks an early signal without authorizing it or increasing the sustained read budget", async () => {
		vi.useFakeTimers();
		const early = { state: "VERIFYING", retryAfterMs: 150 };
		databaseMocks.review.mockResolvedValueOnce(early);
		const fast = invoke();
		await vi.advanceTimersByTimeAsync(149);
		expect(databaseMocks.review).toHaveBeenCalledOnce();
		expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await expect(fast).resolves.toMatchObject({ status: "READY" });
		expect(databaseMocks.review).toHaveBeenCalledTimes(2);
		databaseMocks.review
			.mockClear()
			.mockResolvedValueOnce(early)
			.mockResolvedValue({ state: "VERIFYING", retryAfterMs: 500 });
		const slow = invoke();
		await vi.advanceTimersByTimeAsync(2150);
		await expect(slow).resolves.toEqual({ status: "PENDING", retryAfterMs: 850 });
		expect(databaseMocks.review).toHaveBeenCalledTimes(6);
		expect(databaseMocks.finalizeDraft).toHaveBeenCalledOnce();
	});

	it("bounds the wait and stops reads if the client disconnects", async () => {
		vi.useFakeTimers();
		databaseMocks.review.mockResolvedValue({ state: "VERIFYING", retryAfterMs: 500 });
		const result = invoke();
		await vi.advanceTimersByTimeAsync(3000);
		await expect(result).resolves.toEqual({ status: "PENDING", retryAfterMs: 500 });
		expect(databaseMocks.review).toHaveBeenCalledTimes(6);
		const controller = new AbortController();
		const interrupted = expect(invoke({}, controller.signal)).rejects.toThrow();
		await vi.advanceTimersByTimeAsync(5);
		controller.abort();
		await vi.advanceTimersByTimeAsync(1000);
		await interrupted;
		expect(databaseMocks.review).toHaveBeenCalledTimes(7);
		expect(databaseMocks.resolveOverride).not.toHaveBeenCalled();
		expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
	});

	it.each([
		[true, false, "SESSION_READY"],
		[false, false, "ACCOUNT_READY"],
		[true, true, "LOGIN_REQUIRED"],
		[false, true, "ACCOUNT_READY"],
		[null, true, "LOGIN_REQUIRED"],
	] as const)(
		"resolves session anonymous=%s accountOnly=%s at completion without exposing a claim",
		async (isAnonymous, accountOnly, handoff) => {
			headers.set("cookie", headers.get("cookie") + "; better-auth.session_token=credential");
			databaseMocks.getSession.mockResolvedValue(
				isAnonymous === null ? null : { user: { id: "existing-owner", isAnonymous } },
			);
			const returnTo = "/blog/1980s-ai-photo?preset=portrait";
			expect(
				await runWithCloudflareFreeEligibility("US", () =>
					invoke({ returnTo, ...(accountOnly && { accountOnly }) }),
				),
			).toEqual({
				status: "READY",
				handoff,
			});
			expect(databaseMocks.getSession).toHaveBeenCalledOnce();
			expect(databaseMocks.consume).not.toHaveBeenCalled();
			expect(databaseMocks.claim).toHaveBeenCalledTimes(handoff === "SESSION_READY" ? 1 : 0);
			expect(responseHeaders.getSetCookie()).toHaveLength(handoff === "SESSION_READY" ? 1 : 2);
			expect(responseHeaders.getSetCookie().at(-1)).toContain(
				"media_effect_return=" + encodeURIComponent(returnTo) + "; Path=/; HttpOnly;",
			);
		},
	);
	it("does not let stale return hints, external paths or failed reviews set credentials", async () => {
		for (const returnTo of [
			"//foreign.test",
			"https://foreign.test",
			"/blog/../login",
			"/tool?x=%0D%0A",
			"/tool\\path",
		]) {
			await expect(invoke({ returnTo })).rejects.toThrow();
		}
		expect(responseHeaders.getSetCookie()).toEqual([]);
		headers.set("cookie", headers.get("cookie") + "; media_effect_return=stale");
		databaseMocks.finalizeDraft.mockRejectedValueOnce(new Error("GUEST_UPLOAD_CONTENT_REJECTED"));
		await expect(invoke()).resolves.toMatchObject({ status: "FAILED" });
		expect(responseHeaders.getSetCookie()).toEqual([]);
		await invoke();
		expect(responseHeaders.getSetCookie()[1]).toContain("Max-Age=0");
	});
	it("checks origin and browser before reading private evidence", async () => {
		headers.set("origin", "https://foreign.test");
		await expect(invoke()).rejects.toThrow("FORBIDDEN_ORIGIN");
		headers.set("origin", origin);
		headers.delete("cookie");
		await expect(invoke()).rejects.toMatchObject({
			status: 410,
			message: "GUEST_UPLOAD_UNAVAILABLE",
		});
		expect(databaseMocks.review).not.toHaveBeenCalled();
	});

	it("rechecks current policy and allowed SKU before creating a claim", async () => {
		databaseMocks.review.mockResolvedValueOnce({
			state: "DECIDED",
			switches: { override: null, disabledKeys: [] },
		});
		await expect(invoke()).rejects.toThrow("GUEST_CAPABILITY_DISABLED");
		await expect(invoke({ capabilityVersion: "stale" })).rejects.toThrow(
			"GUEST_CAPABILITY_CHANGED",
		);
		await expect(invoke({ skuKey: "gpt-image-2-2k" })).rejects.toThrow("GUEST_PRODUCT_UNAVAILABLE");
		expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
	});

	it("only checks a blocked upload against the server's browser binding after current policy and SKU validation", async () => {
		databaseMocks.review.mockResolvedValue({
			state: "BLOCKED",
			switches: { override: capabilityOverride, disabledKeys: [] },
		});
		await expect(invoke({ capabilityVersion: "stale" })).rejects.toThrow(
			"GUEST_CAPABILITY_CHANGED",
		);
		await expect(invoke({ skuKey: "gpt-image-2-2k" })).rejects.toThrow("GUEST_PRODUCT_UNAVAILABLE");
		await expect(invoke({ blocked: false })).rejects.toThrow();
		expect(databaseMocks.finalizeDraft).not.toHaveBeenCalled();
		databaseMocks.finalizeDraft.mockRejectedValueOnce(
			Object.assign(new Error("GUEST_UPLOAD_CONTENT_REJECTED"), {
				moderationReason: "sexualContent",
			}),
		);
		await expect(invoke()).resolves.toEqual({
			status: "FAILED",
			code: "GUEST_UPLOAD_CONTENT_REJECTED",
			moderationReason: "sexualContent",
		});
		expect(databaseMocks.finalizeDraft).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ ...databaseMocks.review.mock.calls.at(-1)![0], blocked: true }),
			expect.anything(),
		);
		expect(databaseMocks.getSession).not.toHaveBeenCalled();
		expect(databaseMocks.authHandler).not.toHaveBeenCalled();
		expect(databaseMocks.consume).not.toHaveBeenCalled();
		expect(databaseMocks.claim).not.toHaveBeenCalled();
		expect(responseHeaders.getSetCookie()).toEqual([]);
	});

	it("only recovers the same unclaimed receipt after an interrupted response or a concurrent claim", async () => {
		const result = await invoke();
		const hash = databaseMocks.finalizeDraft.mock.calls[0]![0].claimTokenHash;
		databaseMocks.recoverDraft.mockImplementation(
			async (value) => value.claimTokenHash === hash && value.prompt === input().prompt,
		);
		databaseMocks.review.mockResolvedValue({
			state: "CONSUMED",
			switches: { override: capabilityOverride, disabledKeys: [] },
		});
		await expect(invoke()).resolves.toEqual(result);
		await expect(invoke({ prompt: "New instructions" })).rejects.toThrow();
		await expect(invoke({ requestId: crypto.randomUUID() })).rejects.toThrow();
		expect(databaseMocks.finalizeDraft).toHaveBeenCalledOnce();
		databaseMocks.review.mockResolvedValue({
			state: "DECIDED",
			switches: { override: capabilityOverride, disabledKeys: [] },
		});
		databaseMocks.finalizeDraft.mockRejectedValueOnce(new Error("GUEST_COMPLETION_REPLAYED"));
		await expect(invoke()).resolves.toEqual(result);
		expect(databaseMocks.recoverDraft).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: binding.sessionId,
				assetId: binding.assetId,
				ownerId: binding.ownerId,
				expectedSha256: input().sha256,
				skuKey: input().skuKey,
			}),
			expect.anything(),
		);
	});

	const startTimeout = Object.assign(
		new Error("Transaction API error: Unable to start a transaction in the given time."),
		{ code: "P2028" },
	);
	it.each([new Error("GUEST_UPLOAD_NOT_READY"), startTimeout, new SqlConnectionTimeout()])(
		"keeps the same upload retryable after %s",
		async (error) => {
			databaseMocks.finalizeDraft.mockRejectedValueOnce(error);
			await expect(invoke()).resolves.toEqual({ status: "PENDING", retryAfterMs: 500 });
			await expect(invoke()).resolves.toMatchObject({ status: "READY" });
			expect(databaseMocks.finalizeDraft.mock.calls[0]![0].completionTokenHash).toBe(
				databaseMocks.finalizeDraft.mock.calls[1]![0].completionTokenHash,
			);
		},
	);
	it.each([
		Object.assign(new Error("Unknown commit"), { code: "P2028" }),
		new Error("SQL_CONNECTION_TIMEOUT"),
		new Error("Unknown commit outcome", { cause: new SqlConnectionTimeout() }),
		Object.assign(new Error(startTimeout.message), { code: "P2010" }),
		new Error("Unknown commit outcome", { cause: startTimeout }),
	])("never retries a different transaction error", async (error) => {
		databaseMocks.finalizeDraft.mockRejectedValueOnce(error);
		await expect(invoke()).rejects.toBe(error);
		expect(databaseMocks.finalizeDraft).toHaveBeenCalledOnce();
	});
	it.each([
		"GUEST_UPLOAD_CONTENT_REJECTED",
		"GUEST_UPLOAD_REVIEW_REQUIRED",
		"GUEST_UPLOAD_SAFETY_UNAVAILABLE",
	])("never claims a blocked %s", async (code) => {
		databaseMocks.finalizeDraft.mockRejectedValueOnce(new Error(code));
		await expect(invoke()).resolves.toEqual({ status: "FAILED", code });
	});
	it("maps a capacity failure without issuing a claim", async () => {
		databaseMocks.finalizeDraft.mockRejectedValueOnce(
			new Error("GUEST_OUTSTANDING_BOOTSTRAP_CAP_EXCEEDED"),
		);
		await expect(invoke()).rejects.toMatchObject({
			status: 429,
			message: "GUEST_CAPACITY_UNAVAILABLE",
		});
	});
});
