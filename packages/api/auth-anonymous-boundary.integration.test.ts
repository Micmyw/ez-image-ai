/* oxlint-disable typescript/unbound-method -- assertions configure Vitest-mocked dependency methods */
import { createHash, createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const databaseMocks = vi.hoisted(() => ({
	consumeGuestBootstrap: vi.fn(),
	ingestProviderEvent: vi.fn(),
	resolveGuestRuntimeConfigOverride: vi.fn(),
}));

const linkMocks = vi.hoisted(() => ({
	hasActiveGuestLinkIntent: vi.fn(),
	reader: { $queryRaw: vi.fn() },
}));
vi.mock("@repo/database/media-guest-runtime", () => ({
	hasActiveGuestLinkIntent: linkMocks.hasActiveGuestLinkIntent,
}));

vi.mock("@repo/auth", () => ({
	auth: { handler: vi.fn(), api: { getSession: vi.fn() } },
}));
vi.mock("@repo/config/server", () => ({
	isLocalProductionBuildE2EEnvironment: vi.fn(() => false),
	validateEzPicLaunchEnvironment: vi.fn(),
	validateServerEnvironment: vi.fn(),
}));
vi.mock("@repo/database", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/database")>()),
	...databaseMocks,
}));
vi.mock("@repo/database/client", () => ({
	db: linkMocks.reader,
	getSnapshotReader: () => linkMocks.reader,
}));
vi.mock("@repo/jobs", () => ({
	createProviderWebhookVerifierRegistry: () => ({ get: vi.fn(() => null) }),
}));
vi.mock("@repo/storage", () => ({
	checkStorageMetadataAccess: vi.fn(),
	putTemporaryReferenceObject: vi.fn(),
	MAX_AVATAR_UPLOAD_BYTES: 2_000_000,
}));
vi.mock("@repo/payments", () => ({
	paymentProviderNames: ["stripe", "paypal", "waffo"] as const,
	webhookHandler: vi.fn(),
}));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: vi.fn(), wakeJob: vi.fn() }));

import { auth } from "@repo/auth";

import { editor } from "./editor";
import { app, createApiApp } from "./index";

const createOpenBoundaryDependencies = () => ({
	hasGuestLinkIntent: vi.fn().mockResolvedValue(true),
});

describe("anonymous Better Auth wildcard boundary", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("GUEST_ABUSE_HMAC_SECRET", "independent-guest-abuse-secret");
		vi.stubEnv("GUEST_ABUSE_HMAC_VERSION", "launch-key-v1");
		databaseMocks.resolveGuestRuntimeConfigOverride.mockResolvedValue(null);
		linkMocks.hasActiveGuestLinkIntent.mockResolvedValue(false);
		vi.mocked(auth.api.getSession).mockResolvedValue(null);
		vi.mocked(auth.handler).mockImplementation(async () =>
			Promise.resolve(new Response("handled", { status: 200 })),
		);
	});

	afterEach(() => vi.unstubAllEnvs());

	it.each(["/api/webhooks/video/moderation", "/api/webhooks/moderation/sightengine"])(
		"retires %s without accepting a callback or waking work",
		async (path) => {
			const response = await app.request(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: '{"status":"approved","taskId":"untrusted"}',
			});
			expect(response.status).toBe(410);
			expect(await response.json()).toEqual({ code: "MODERATION_PROVIDER_RETIRED" });
			expect(databaseMocks.ingestProviderEvent).not.toHaveBeenCalled();
		},
	);

	it.each(["POST", "GET"])(
		"never issues a session through the public %s anonymous sign-in path",
		async (method) => {
			databaseMocks.resolveGuestRuntimeConfigOverride.mockResolvedValue({ enabled: true });
			for (const target of [app, editor]) {
				const response = await target.request("/api/auth/sign-in/anonymous", {
					method,
					headers: { cookie: `media_guest_bootstrap=${"a".repeat(43)}` },
				});
				expect(response.status).toBe(404);
				expect(response.headers.getSetCookie()).toEqual([]);
			}
			expect(databaseMocks.consumeGuestBootstrap).not.toHaveBeenCalled();
			expect(databaseMocks.resolveGuestRuntimeConfigOverride).not.toHaveBeenCalled();
			expect(auth.handler).not.toHaveBeenCalled();
			expect(auth.api.getSession).not.toHaveBeenCalled();
		},
	);

	it.each([
		["POST", "/api/auth/sign-in/email"],
		["POST", "/api/auth/sign-up/email"],
		["POST", "/api/auth/sign-in/magic-link"],
		["GET", "/api/auth/magic-link/verify"],
		["POST", "/api/auth/sign-in/social"],
		["POST", "/api/auth/one-tap/callback"],
		["GET", "/api/auth/callback/google"],
		["GET", "/api/auth/callback/github"],
		["GET", "/api/auth/verify-email"],
	] as const)(
		"allows canonical guest linking route %s %s with durable intent",
		async (method, path) => {
			vi.mocked(auth.api.getSession).mockResolvedValue({
				user: { id: "guest", isAnonymous: true },
				session: { id: "guest-session" },
			} as never);
			const dependencies = createOpenBoundaryDependencies();

			const response = await createApiApp(dependencies).request(path, { method });

			expect(response.status).toBe(200);
			expect(dependencies.hasGuestLinkIntent).toHaveBeenCalledOnce();
		},
	);

	it.each(["/api/auth/sign-in/email", "/api/auth/one-tap/callback"])(
		"requires durable link intent before a guest reaches %s",
		async (path) => {
			vi.mocked(auth.api.getSession).mockResolvedValue({
				user: { id: "guest", isAnonymous: true },
				session: { id: "guest-session" },
			} as never);
			const dependencies = createOpenBoundaryDependencies();
			dependencies.hasGuestLinkIntent.mockResolvedValue(false);

			const response = await createApiApp(dependencies).request(path, {
				method: "POST",
			});

			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ code: "GUEST_LINK_INTENT_REQUIRED" });
			expect(auth.handler).not.toHaveBeenCalled();
		},
	);

	it.each([
		["app", app],
		["editor", editor],
	] as const)(
		"checks the durable LINKING intent for the exact anonymous owner and session in %s",
		async (_, api) => {
			vi.stubEnv("GUEST_ABUSE_HMAC_SECRET", "independent-link-secret");
			vi.stubEnv("GUEST_PROMOTION_PERIOD", "2026-launch");
			vi.mocked(auth.api.getSession).mockResolvedValue({
				user: { id: "guest", isAnonymous: true },
				session: { id: "guest-session" },
			} as never);
			linkMocks.hasActiveGuestLinkIntent.mockResolvedValue(true);
			const token = "a".repeat(43);

			const response = await api.request("/api/auth/sign-in/email", {
				method: "POST",
				headers: { cookie: `media_guest_link_intent=${token}` },
			});

			expect(response.status).toBe(200);
			expect(linkMocks.hasActiveGuestLinkIntent).toHaveBeenCalledExactlyOnceWith(
				{
					tokenHash: createHash("sha256").update(token, "utf8").digest("hex"),
					anonymousOwnerId: "guest",
					promotionPeriod: "2026-launch",
					sourceSessionHash: createHmac("sha256", "independent-link-secret")
						.update("launch-key-v1:guest-source-session:guest-session", "utf8")
						.digest("hex"),
				},
				linkMocks.reader,
			);
			expect(databaseMocks.resolveGuestRuntimeConfigOverride).not.toHaveBeenCalled();
			expect(auth.handler).toHaveBeenCalledOnce();
		},
	);

	it("maps a malformed percent-encoded link cookie to the stable generic denial", async () => {
		vi.stubEnv("GUEST_ABUSE_HMAC_SECRET", "independent-link-secret");
		vi.stubEnv("GUEST_PROMOTION_PERIOD", "2026-launch");
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "guest", isAnonymous: true },
			session: { id: "guest-session" },
		} as never);

		const response = await app.request("/api/auth/sign-in/email", {
			method: "POST",
			headers: { cookie: "media_guest_link_intent=%E0%A4%A" },
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ code: "GUEST_LINK_INTENT_REQUIRED" });
		expect(auth.handler).not.toHaveBeenCalled();
	});

	it.each([
		["missing cookie", undefined],
		["malformed cookie", "short"],
	] as const)("fails closed for a %s on a real guest link route", async (_label, token) => {
		vi.stubEnv("GUEST_ABUSE_HMAC_SECRET", "independent-link-secret");
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "guest", isAnonymous: true },
			session: { id: "guest-session" },
		} as never);

		const response = await app.request("/api/auth/sign-in/email", {
			method: "POST",
			headers: token ? { cookie: `media_guest_link_intent=${token}` } : undefined,
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ code: "GUEST_LINK_INTENT_REQUIRED" });
		expect(linkMocks.hasActiveGuestLinkIntent).not.toHaveBeenCalled();
		expect(auth.handler).not.toHaveBeenCalled();
	});

	it("keeps a database failure private and denies the link", async () => {
		vi.stubEnv("GUEST_PROMOTION_PERIOD", "2026-launch");
		vi.stubEnv("GUEST_ABUSE_HMAC_SECRET", "independent-link-secret");
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "guest", isAnonymous: true },
			session: { id: "guest-session" },
		} as never);
		linkMocks.hasActiveGuestLinkIntent.mockRejectedValue(
			new Error("database unavailable: do-not-expose"),
		);

		const response = await app.request("/api/auth/sign-in/email", {
			method: "POST",
			headers: { cookie: `media_guest_link_intent=${"a".repeat(43)}` },
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ code: "GUEST_LINK_INTENT_REQUIRED" });
		expect(auth.handler).not.toHaveBeenCalled();
	});

	it.each([
		["GUEST_PROMOTION_PERIOD", "invalid!"],
		["GUEST_ABUSE_HMAC_SECRET", ""],
		["GUEST_ABUSE_HMAC_VERSION", "bad version"],
	] as const)(
		"rejects an invalid deployment binding %s before reading a link",
		async (name, value) => {
			vi.stubEnv("GUEST_PROMOTION_PERIOD", "active-period");
			vi.stubEnv(name, value);
			vi.mocked(auth.api.getSession).mockResolvedValue({
				user: { id: "guest", isAnonymous: true },
				session: { id: "guest-session" },
			} as never);
			const response = await editor.request("/api/auth/sign-in/email", {
				method: "POST",
				headers: { cookie: `media_guest_link_intent=${"a".repeat(43)}` },
			});
			expect(response.status).toBe(403);
			expect(linkMocks.hasActiveGuestLinkIntent).not.toHaveBeenCalled();
			expect(auth.handler).not.toHaveBeenCalled();
		},
	);

	it.each([
		["app", app],
		["editor", editor],
	] as const)(
		"denies guest profile writes and anonymous transitions without a link intent in %s",
		async (_, api) => {
			vi.mocked(auth.api.getSession).mockResolvedValue({
				user: { id: "guest", isAnonymous: true },
				session: { id: "guest-session" },
			} as never);
			for (const path of [
				"/update-user",
				"/sign-in/email",
				"/sign-in/social",
				"/one-tap/callback",
			]) {
				const response = await api.request("/api/auth" + path, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				});
				expect(response.status).toBe(403);
				expect(await response.json()).toEqual({
					code:
						path === "/update-user"
							? "ANONYMOUS_AUTH_ROUTE_FORBIDDEN"
							: "GUEST_LINK_INTENT_REQUIRED",
				});
			}
			expect(auth.handler).not.toHaveBeenCalled();
		},
	);
	it("forwards the profile body once and preserves every session cookie and cooldown", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "member" },
			session: { id: "current" },
		} as never);
		const payload = JSON.stringify({ name: "Customer", onboardingComplete: true });
		const cookies = ["session_token=renewed; HttpOnly; Path=/", "session_data=; Max-Age=0; Path=/"];
		vi.mocked(auth.handler).mockImplementationOnce(async (request) => {
			expect(await request.text()).toBe(payload);
			expect(request.headers.get("origin")).toBe("https://app.example.com");
			const headers = new Headers({ "X-Retry-After": "10" });
			for (const cookie of cookies) headers.append("Set-Cookie", cookie);
			return new Response("Cooldown", { status: 429, headers });
		});
		const result = await editor.request("/api/auth/update-user", {
			method: "POST",
			headers: {
				origin: "https://app.example.com",
				"content-type": "application/json",
				cookie: "better-auth.session_token=member",
			},
			body: payload,
		});
		expect(auth.handler).toHaveBeenCalledOnce();
		expect(auth.api.getSession).toHaveBeenCalledOnce();
		expect(result.status).toBe(429);
		expect(result.headers.getSetCookie()).toEqual(cookies);
		expect(result.headers.get("x-retry-after")).toBe("10");
		expect(await result.text()).toBe("Cooldown");
	});
	it.each([
		["POST", "/api/auth/passkey/verify-authentication"],
		["POST", "/api/auth/phone-number/verify"],
		["POST", "/api/auth/two-factor/verify-totp"],
		["POST", "/api/auth/organization/create"],
		["POST", "/api/auth/get-session"],
		["HEAD", "/api/auth/get-session"],
		["GET", "/api/auth/get-session/"],
		["GET", "/api/auth/get-session/extra"],
		["GET", "/api/auth/admin/list-users"],
		["GET", "/api/auth/callback/attacker"],
		["GET", "/api/auth/callback/google/extra"],
		["GET", "/api/auth/oauth2/callback/google"],
		["GET", "/api/auth/sign-in/email"],
	] as const)("denies noncanonical guest auth route %s %s", async (method, path) => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "guest", isAnonymous: true },
			session: { id: "guest-session" },
		} as never);

		const response = await createApiApp(createOpenBoundaryDependencies()).request(path, {
			method,
		});

		expect(response.status).toBe(403);
		expect(auth.api.getSession).toHaveBeenCalledOnce();
		expect(auth.handler).not.toHaveBeenCalled();
	});

	it.each([
		["GET", "/api/auth/get-session", 0],
		["GET", "/api/auth/get-session?disableCookieCache=true", 0],
		["GET", "/api/auth/%67et-session", 1],
		["POST", "/api/auth/sign-out", 1],
	] as const)(
		"allows the minimal guest session route %s %s without link intent",
		async (method, path, outsideSessionReads) => {
			vi.mocked(auth.api.getSession).mockResolvedValue({
				user: { id: "guest", isAnonymous: true },
				session: { id: "guest-session" },
			} as never);
			const dependencies = createOpenBoundaryDependencies();
			dependencies.hasGuestLinkIntent.mockResolvedValue(false);

			const response = await createApiApp(dependencies).request(path, { method });

			expect(response.status).toBe(200);
			expect(auth.api.getSession).toHaveBeenCalledTimes(outsideSessionReads);
			expect(auth.handler).toHaveBeenCalledOnce();
			expect(dependencies.hasGuestLinkIntent).not.toHaveBeenCalled();
		},
	);

	it("forwards the exact session request and preserves Better Auth's cookies and rate-limit response", async () => {
		const request = new Request(
			"https://example.com/api/auth/get-session?disableCookieCache=true",
			{
				headers: { Cookie: "better-auth.session_token=test-token" },
			},
		);
		const expiredCookies = [
			"session_token=; Max-Age=0; Path=/",
			"session_data=; Max-Age=0; Path=/",
		];
		const headers = new Headers({ "Retry-After": "10" });
		for (const cookie of expiredCookies) headers.append("Set-Cookie", cookie);
		vi.mocked(auth.handler).mockResolvedValueOnce(
			new Response("Too Many Requests", { status: 429, headers }),
		);

		const response = await app.request(request);

		expect(auth.api.getSession).not.toHaveBeenCalled();
		expect(auth.handler).toHaveBeenCalledExactlyOnceWith(request);
		expect(response.status).toBe(429);
		expect(response.headers.get("Retry-After")).toBe("10");
		expect(response.headers.getSetCookie()).toEqual(expiredCookies);
		expect(await response.text()).toBe("Too Many Requests");
	});
});
