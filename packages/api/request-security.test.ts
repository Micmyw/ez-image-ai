/* oxlint-disable typescript/unbound-method -- assertions configure Vitest-mocked dependency methods */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@repo/auth", () => ({ auth: { handler: vi.fn(), api: { getSession: vi.fn() } } }));
vi.mock("@repo/config/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/config/server")>()),
	validateEzPicLaunchEnvironment: vi.fn(),
	validateServerEnvironment: vi.fn(),
}));
vi.mock("@repo/database/client", () => {
	const db = { $queryRaw: vi.fn() };
	return { db, getSnapshotReader: () => db };
});
vi.mock("@repo/jobs", () => ({
	createProviderRegistry: () => ({ get: vi.fn() }),
	createProviderWebhookVerifierRegistry: () => ({ get: vi.fn(() => null) }),
}));
vi.mock("@repo/storage", () => ({
	checkStorageMetadataAccess: vi.fn(),
	putTemporaryReferenceObject: vi.fn(),
	MAX_AVATAR_UPLOAD_BYTES: 2_000_000,
}));
vi.mock("@repo/payments", () => ({
	paymentProviderNames: ["stripe", "paypal", "waffo"] as const,
	webhookHandler: vi.fn(() => new Response(null, { status: 204 })),
}));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: vi.fn(), wakeJob: vi.fn() }));

import { auth } from "@repo/auth";
import { validateEzPicLaunchEnvironment, validateServerEnvironment } from "@repo/config/server";
import { db } from "@repo/database/client";
import { logger } from "@repo/logs";
import { checkStorageMetadataAccess } from "@repo/storage";

import { editor } from "./editor";
import { app } from "./index";

const withSession = { headers: { cookie: "better-auth.session_token=fixture" } };

interface NodeStreamRequestInit extends RequestInit {
	duplex: "half";
}

describe("API request security", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		process.env.NEXT_PUBLIC_SAAS_URL = "https://app.example.com";
		vi.mocked(db.$queryRaw).mockResolvedValue([] as never);
		vi.mocked(checkStorageMetadataAccess).mockResolvedValue(undefined);
		vi.mocked(auth.api.getSession).mockResolvedValue(null);
	});

	afterEach(() => vi.unstubAllEnvs());

	it.each([
		["application", app],
		["editor", editor],
	] as const)(
		"checks readiness on %s without auth initialization for a public request",
		async (_, api) => {
			vi.stubEnv("NODE_ENV", "test");
			vi.stubEnv("WORKFLOWS_DISPATCH_URL", "https://jobs.ezpic.ai/internal/dispatch");
			vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "workflows-dispatch-test-secret-32-characters");
			const response = await api.request("/api/ready");
			expect(await response.json()).toEqual({ status: "ready" });
			expect(response.headers.get("cache-control")).toBe("private, no-store");
			expect(auth.api.getSession).not.toHaveBeenCalled();
			expect(db.$queryRaw).toHaveBeenCalledOnce();
			expect(checkStorageMetadataAccess).toHaveBeenCalledOnce();
		},
	);
	it("keeps the failing readiness check private from regular and anonymous sessions", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("WORKFLOWS_DISPATCH_URL", undefined);
		for (const user of [{ role: "user" }, { role: "admin", isAnonymous: true }]) {
			vi.mocked(auth.api.getSession).mockResolvedValueOnce({ user } as never);
			const response = await editor.request("/api/ready", withSession);
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({ status: "not_ready" });
		}
		expect(auth.api.getSession).toHaveBeenCalledTimes(2);
		expect(auth.api.getSession).toHaveBeenCalledWith(
			expect.objectContaining({ query: { disableCookieCache: true } }),
		);
	});

	it("reports Workflows readiness without any Trigger configuration", async () => {
		vi.stubEnv("NODE_ENV", "test");
		vi.stubEnv("TRIGGER_PROJECT_REF", undefined);
		vi.stubEnv("TRIGGER_SECRET_KEY", undefined);
		vi.stubEnv("WORKFLOWS_DISPATCH_URL", "https://jobs.ezpic.ai/internal/dispatch");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "workflows-dispatch-test-secret-32-characters");
		vi.mocked(auth.api.getSession).mockResolvedValueOnce({ user: { role: "admin" } } as never);

		const response = await app.request("/api/ready", withSession);
		const payload = await response.json();

		expect(response.status).toBe(200);
		expect(payload).toMatchObject({
			status: "ready",
			checks: expect.arrayContaining([{ name: "workflows", ok: true }]),
		});
		expect(JSON.stringify(payload)).not.toContain("workflows-dispatch-test-secret");
	});

	it.each([
		{ url: undefined, secret: "workflows-dispatch-test-secret-32-characters" },
		{
			url: "http://jobs.ezpic.ai/internal/dispatch",
			secret: "workflows-dispatch-test-secret-32-characters",
		},
		{
			url: "https://jobs.ezpic.ai/internal/dispatch?private=value",
			secret: "workflows-dispatch-test-secret-32-characters",
		},
		{ url: "https://jobs.ezpic.ai/internal/dispatch", secret: "short-private-secret" },
	])(
		"fails Workflows readiness safely for invalid production configuration",
		async ({ url, secret }) => {
			vi.stubEnv("NODE_ENV", "production");
			vi.stubEnv("WORKFLOWS_DISPATCH_URL", url);
			vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", secret);
			vi.mocked(auth.api.getSession).mockResolvedValueOnce({ user: { role: "admin" } } as never);

			const response = await app.request("/api/ready", withSession);
			const payload = await response.json();

			expect(response.status).toBe(503);
			expect(payload).toMatchObject({
				status: "not_ready",
				checks: expect.arrayContaining([
					{ name: "workflows", ok: false, error: "Readiness check failed" },
				]),
			});
			expect(JSON.stringify(payload)).not.toMatch(/jobs\.ezpic\.ai|private|WORKFLOWS_/);
		},
	);

	it("rejects oversized ordinary API bodies before parsing", async () => {
		const response = await app.request("/api/rpc/media/quote", {
			method: "POST",
			headers: { "content-type": "application/json", "content-length": "1048577" },
			body: "{}",
		});

		expect(response.status).toBe(413);
		expect(await response.json()).toEqual({ code: "PAYLOAD_TOO_LARGE" });
	});

	it.each([
		"/api/media/drafts",
		"/api/rpc/media/createGenerationDraft",
		"/api/media/generations",
		"/api/rpc/media/createGeneration",
		"/api/media/guest-drafts/claim",
		"/api/rpc/media/claimGuestDraft",
		"/api/rpc/media/claimGenerationDraft",
	])("does not serve the retired image API at %s", async (path) => {
		const response = await app.request(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		expect(response.status).toBe(404);
	});

	it("does not exempt retired drafts from the normal body limit", async () => {
		const response = await app.request("/api/media/drafts", {
			method: "POST",
			headers: {
				origin: "https://app.example.com",
				"content-type": "application/json",
				"content-length": "1048577",
			},
			body: "{}",
		});

		expect(response.status).toBe(413);
	});

	it("reads an undeclared streamed body without relying on a realm-bound getter", async () => {
		const requestInit: NodeStreamRequestInit = {
			method: "POST",
			duplex: "half",
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("bounded body"));
					controller.close();
				},
			}),
		};
		const response = await app.request("/api/health", requestInit);

		expect(response.status).toBe(404);
	});

	it("limits payment and provider raw webhook bodies before verification", async () => {
		for (const path of ["/api/webhooks/payments", "/api/webhooks/ai/replicate"]) {
			const response = await app.request(path, {
				method: "POST",
				headers: { "content-type": "application/json", "content-length": "1048577" },
				body: "{}",
			});
			expect(response.status, path).toBe(413);
		}
	});

	it("returns and preserves request correlation headers without trusting arbitrary values", async () => {
		const invalid = await app.request("/api/health", {
			headers: { "x-request-id": "private value with spaces", traceparent: "invalid" },
		});
		expect(invalid.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
		expect(invalid.headers.get("x-trace-id")).toMatch(/^[0-9a-f]{32}$/);

		const valid = await app.request("/api/health", {
			headers: {
				"x-request-id": "request_0123456789abcdef",
				traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
			},
		});
		expect(valid.headers.get("x-request-id")).toBe("request_0123456789abcdef");
		expect(valid.headers.get("x-trace-id")).toBe("0123456789abcdef0123456789abcdef");
	});

	it("includes the EzPic launch contract in production readiness and fails closed", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("WORKFLOWS_DISPATCH_URL", "https://jobs.ezpic.ai/internal/dispatch");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "workflows-dispatch-test-secret-32-characters");
		vi.mocked(validateEzPicLaunchEnvironment).mockImplementationOnce(() => {
			throw new Error("MEDIA_ALERT_CHANNEL_ID is required");
		});

		const response = await app.request("/api/ready");

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ status: "not_ready" });
		expect(validateEzPicLaunchEnvironment).toHaveBeenCalledWith(process.env, {
			requireProviderCredentials: false,
		});
	});

	it.each([
		["MEDIA_ALERT_CHANNEL_ID is required", "MEDIA_ALERT_CHANNEL_ID"],
		["MEDIA_ALERT_SECRET PRIVATE_TOKEN", "launch"],
	] as const)("limits launch diagnostics to known fields (%s)", async (message, field) => {
		vi.stubEnv("NODE_ENV", "production");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			vi.mocked(validateEzPicLaunchEnvironment).mockImplementationOnce(() => {
				throw new Error(message);
			});
			const response = await app.request("/api/ready");
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({ status: "not_ready" });
			expect(warn).toHaveBeenCalledWith(
				"readiness.launch.failed",
				{ field },
				expect.objectContaining({ context: expect.any(Object) }),
			);
			expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE_TOKEN");
		} finally {
			warn.mockRestore();
		}
	});

	it("keeps invalid configuration values out of logs and public readiness", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			vi.mocked(validateServerEnvironment).mockImplementationOnce(() => {
				throw new Error("Invalid server environment: S3_REGION, PRIVATE_TOKEN");
			});
			const response = await app.request("/api/ready");
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({ status: "not_ready" });
			expect(warn).toHaveBeenCalledWith(
				"readiness.configuration.failed",
				{ field: "S3_REGION" },
				expect.objectContaining({ context: expect.any(Object) }),
			);
			expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE_TOKEN");
		} finally {
			warn.mockRestore();
		}
	});

	it("never returns a dependency error value from admin readiness", async () => {
		vi.stubEnv("NODE_ENV", "test");
		vi.stubEnv("WORKFLOWS_DISPATCH_URL", "https://jobs.ezpic.ai/internal/dispatch");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "workflows-dispatch-test-secret-32-characters");
		vi.mocked(db.$queryRaw).mockRejectedValueOnce(
			new Error(
				"connection failed for postgresql://operator:database-password@private.example/production",
			),
		);
		vi.mocked(auth.api.getSession).mockResolvedValueOnce({ user: { role: "admin" } } as never);

		const response = await app.request("/api/ready", withSession);
		const payload = (await response.json()) as {
			checks: Array<{ name: string; error?: string }>;
		};

		expect(response.status).toBe(503);
		expect(payload.checks.find((check) => check.name === "database")?.error).toBe(
			"Readiness check failed",
		);
		expect(JSON.stringify(payload)).not.toContain("database-password");
	});

	it("does not infer safe readiness diagnostics from dependency-provided uppercase values", async () => {
		vi.stubEnv("NODE_ENV", "test");
		vi.stubEnv("WORKFLOWS_DISPATCH_URL", "https://jobs.ezpic.ai/internal/dispatch");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "workflows-dispatch-test-secret-32-characters");
		vi.mocked(db.$queryRaw).mockRejectedValueOnce(
			new Error("dependency rejected MEDIA_PRIVATE_SECRET_VALUE_123"),
		);
		vi.mocked(auth.api.getSession).mockResolvedValueOnce({ user: { role: "admin" } } as never);

		const response = await app.request("/api/ready", withSession);
		const payload = (await response.json()) as {
			checks: Array<{ name: string; error?: string }>;
		};

		expect(response.status).toBe(503);
		expect(payload.checks.find((check) => check.name === "database")?.error).toBe(
			"Readiness check failed",
		);
		expect(JSON.stringify(payload)).not.toContain("MEDIA_PRIVATE_SECRET_VALUE_123");
	});
});
