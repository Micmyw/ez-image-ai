import { VIDEO_RUNTIME_ENVIRONMENT_KEYS } from "@repo/config/video-runtime-environment";
import {
	getVideoWorkflowBinding,
	getVideoWorkflowReadinessBindings,
} from "@repo/jobs/video-v1/workflow-binding";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	fetch: vi.fn(),
	api: vi.fn(),
	createProcessor: vi.fn(),
	remoteMedia: vi.fn((operation: () => unknown, _bucket: unknown, _access: string) => operation()),
	disconnect: vi.fn(),
	callback: vi.fn(),
	observeConstruction: vi.fn((_observe: unknown, operation: () => unknown) => operation()),
	createDatabase: vi.fn(),
}));

// Vitest resolves this alias even before OpenNext generates its Worker artifact.
vi.mock("./.open-next/worker.js", () => ({
	default: { fetch: mocks.fetch },
	DOQueueHandler: class {},
	DOShardedTagCache: class {},
}));
vi.mock("@repo/api/app", () => ({ app: { fetch: mocks.api } }));
vi.mock("@repo/api/editor", () => ({ editor: { fetch: mocks.api } }));
vi.mock("@repo/database/client", () => ({
	createWorkerDatabaseScope: (...args: unknown[]) => {
		mocks.createDatabase(...args);
		return { dispose: mocks.disconnect, run: (operation: () => unknown) => operation() };
	},
	runWithDatabaseClientConstructionObserver: mocks.observeConstruction,
}));
vi.mock("@repo/api/modules/media/webhooks/kie-callback", () => ({
	createKieCallbackHandler: () => mocks.callback,
}));
vi.mock("@repo/api/modules/media/webhooks/image-moderation-callback", () => ({
	createImageModerationCallbackHandler: () => mocks.callback,
}));
vi.mock("@repo/storage/image-processing/cloudflare-images", () => ({
	createCloudflareImagesProcessor: mocks.createProcessor,
}));
vi.mock("@repo/storage/image-processing/context", () => ({
	runWithImageProcessor: (_processor: unknown, operation: () => unknown) => operation(),
}));
vi.mock("@repo/storage/lib/cloudflare-remote-media", () => ({
	runWithCloudflareRemoteMedia: mocks.remoteMedia,
}));

import worker from "../cloudflare-worker";

const ownedKeys = [...VIDEO_RUNTIME_ENVIRONMENT_KEYS, "VIDEO_RUNTIME_CONFIG", "VIDEO_V1_ENABLED"];
type Environment = Parameters<typeof worker.fetch>[1] & Record<string, unknown>;

function environment(overrides: Record<string, unknown> = {}): Environment {
	return {
		CANONICAL_ORIGIN: "https://ezpic.example",
		HYPERDRIVE: { connectionString: "test-only" },
		IMAGES: {} as Environment["IMAGES"],
		VIDEO_WORKFLOW: { create: vi.fn(), get: vi.fn() },
		VIDEO_MEDIA_BUCKET: {},
		...overrides,
	};
}

async function imageRequest(bindings: Environment) {
	const pending: Promise<unknown>[] = [];
	const response = await worker.fetch(new Request("https://ezpic.example/api/images"), bindings, {
		waitUntil: (promise) => pending.push(promise),
		passThroughOnException: vi.fn(),
	});
	const body = await response.text();
	await Promise.all(pending);
	return { response, body };
}

describe("website video runtime environment", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		for (const key of ownedKeys) vi.stubEnv(key, undefined);
		mocks.createProcessor.mockReturnValue({});
		mocks.disconnect.mockResolvedValue(undefined);
		mocks.fetch.mockResolvedValue(new Response("image route executed"));
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("passes the current media bucket to the website request context", async () => {
		const bindings = environment();
		await imageRequest(bindings);
		expect(mocks.remoteMedia).toHaveBeenCalledExactlyOnceWith(
			expect.any(Function),
			bindings.VIDEO_MEDIA_BUCKET,
			"read",
		);
	});
	it("answers public shortcuts and origin redirects without initializing video or database bindings", async () => {
		const bindings = environment();
		const readPolicy = vi.fn(() => {
			throw new Error("unexpected video configuration read");
		});
		Object.defineProperty(bindings, "VIDEO_RUNTIME_CONFIG", { get: readPolicy });
		const context = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };
		for (const [url, status] of [
			["https://ezpic.example/health", 200],
			["https://ezpic.example/.env.staging", 404],
			["https://wrong.example/.env.staging", 421],
			["https://wrong.example/api/health", 421],
			["https://ezpic.example/api/analytics/policy", 200],
			["http://ezpic.example/icon.png", 308],
			["https://wrong.example/favicon.ico", 421],
		] as const) {
			const response = await worker.fetch(new Request(url), bindings, context);
			expect(response.status).toBe(status);
			await response.text();
		}
		expect(readPolicy).not.toHaveBeenCalled();
		expect(mocks.createDatabase).not.toHaveBeenCalled();
		expect(mocks.remoteMedia).not.toHaveBeenCalled();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it.each(["GET", "HEAD"])(
		"keeps %s API liveness inside Hono without opening a database",
		async (method) => {
			const context = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };
			mocks.api.mockResolvedValueOnce(new Response(null, { headers: { "x-request-id": "trace" } }));
			const response = await worker.fetch(
				new Request("https://ezpic.example/api/health", { method }),
				environment(),
				context,
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("x-request-id")).toBe("trace");
			expect(response.headers.get("cache-control")).toBe("private, no-store");
			expect(mocks.api).toHaveBeenCalledOnce();
			expect(mocks.createDatabase).not.toHaveBeenCalled();
			expect(mocks.fetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		"/?job=owned",
		"/create?asset=one&parentJob=two",
		"/create?mode=video",
		"/onboarding?redirectTo=%2Fcreate",
		"/image-to-image",
		"/gta-6-wallpaper",
		"/models/gpt-image-2",
		"/ai-svg-generator",
		"/blog/sheru-bhai-ai-photo",
		"/assets",
		"/history",
		"/history/job-one",
		"/edits",
		"/edits/session-one",
	])(
		"shares the request reader with the dynamic editor without bypassing OpenNext: %s",
		async (path) => {
			const pending: Promise<unknown>[] = [];
			const response = await worker.fetch(
				new Request("https://ezpic.example" + path, {
					headers: { cookie: "__Secure-better-auth.session_token=test" },
				}),
				environment(),
				{ waitUntil: (promise) => pending.push(promise), passThroughOnException: vi.fn() },
			);
			await response.text();
			await Promise.all(pending);
			expect(mocks.createDatabase).toHaveBeenCalledExactlyOnceWith("test-only", {
				direct: true,
				maxConnections: 1,
			});
			expect(mocks.api).not.toHaveBeenCalled();
			expect(mocks.remoteMedia.mock.calls[0]?.[2]).toBe("read");
			expect(mocks.fetch).toHaveBeenCalledTimes(1);
			expect(mocks.disconnect).toHaveBeenCalledTimes(1);
		},
	);
	it.each([
		["GET", "/assets/other"],
		["GET", "/history/a/b"],
		["GET", "/edits-other"],
		["GET", "/blog/unrelated"],
		["GET", "/settings/general"],
		["GET", "/onboarding/extra"],
		["POST", "/onboarding"],
		["POST", "/create"],
	])("does not expand image reads to %s %s", async (method, path) => {
		const pending: Promise<unknown>[] = [];
		const response = await worker.fetch(
			new Request("https://ezpic.example" + path, { method }),
			environment(),
			{ waitUntil: (promise) => pending.push(promise), passThroughOnException: vi.fn() },
		);
		await response.text();
		await Promise.all(pending);
		expect(mocks.createDatabase).toHaveBeenCalledExactlyOnceWith("test-only", {
			direct: false,
			maxConnections: 1,
		});
		expect(mocks.disconnect).toHaveBeenCalledTimes(1);
	});
	it("selects the two-connection pool on the normal admin diagnostics RPC entry", async () => {
		const pending: Promise<unknown>[] = [];
		const response = await worker.fetch(
			new Request("https://ezpic.example/api/rpc/media/adminMediaHealth", { method: "POST" }),
			environment(),
			{ waitUntil: (promise) => pending.push(promise), passThroughOnException: vi.fn() },
		);
		expect(mocks.createDatabase).toHaveBeenCalledWith("test-only", {
			direct: false,
			maxConnections: 2,
		});
		await response.text();
		await Promise.all(pending);
	});

	it("hydrates packed video values before consumers and passes the expanded snapshot to OpenNext", async () => {
		const bindings = environment({
			VIDEO_V1_ENABLED: "true",
			VIDEO_RUNTIME_CONFIG: JSON.stringify({
				VIDEO_V1_UPLOAD_CORS_READY: "true",
				VIDEO_V1_PROVIDER_CONCURRENCY: "3",
			}),
		});
		mocks.createProcessor.mockImplementation(() => {
			expect(process.env.VIDEO_V1_PROVIDER_CONCURRENCY).toBe("3");
			expect(process.env.VIDEO_V1_UPLOAD_CORS_READY).toBe("true");
			return {};
		});
		mocks.fetch.mockImplementation(async (_request: Request, snapshot: Environment) => {
			expect(snapshot).not.toBe(bindings);
			expect(snapshot.VIDEO_V1_PROVIDER_CONCURRENCY).toBe("3");
			expect(snapshot.VIDEO_V1_UPLOAD_CORS_READY).toBe("true");
			expect(snapshot.VIDEO_V1_ENABLED).toBe("true");
			expect(getVideoWorkflowBinding()).toBe(bindings.VIDEO_WORKFLOW);
			expect(getVideoWorkflowReadinessBindings()).toEqual({
				workflow: true,
				r2: true,
				hyperdrive: true,
				uploadCors: true,
			});
			return new Response("image route executed");
		});

		const { response, body } = await imageRequest(bindings);
		expect(response.status).toBe(200);
		expect(body).toBe("image route executed");
		expect(bindings.VIDEO_V1_UPLOAD_CORS_READY).toBeUndefined();
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		expect(mocks.disconnect).toHaveBeenCalledTimes(1);
		expect(getVideoWorkflowBinding()).toBeUndefined();
	});

	it.each([
		["malformed", { VIDEO_RUNTIME_CONFIG: "{" }],
		[
			"conflicting",
			{
				VIDEO_RUNTIME_CONFIG: JSON.stringify({ VIDEO_V1_UPLOAD_CORS_READY: "true" }),
				VIDEO_V1_UPLOAD_CORS_READY: "false",
			},
		],
	])(
		"keeps image handling available with %s video policy and sanitizes the OpenNext snapshot",
		async (_name, invalid) => {
			process.env.VIDEO_V1_PROVIDER_CONCURRENCY = "9";
			process.env.VIDEO_V1_ENABLED = "true";
			vi.stubEnv("MEDIA_IMAGE_TEST_SETTING", "preserved");
			const bindings = environment({ VIDEO_V1_ENABLED: "true", ...invalid });
			mocks.fetch.mockImplementation(async (_request: Request, snapshot: Environment) => {
				expect(snapshot.VIDEO_V1_ENABLED).toBe("false");
				expect(snapshot.VIDEO_RUNTIME_CONFIG).toBeUndefined();
				for (const key of VIDEO_RUNTIME_ENVIRONMENT_KEYS) {
					expect(snapshot[key]).toBeUndefined();
					expect(process.env[key]).toBeUndefined();
				}
				expect(process.env.VIDEO_V1_ENABLED).toBe("false");
				expect(process.env.VIDEO_RUNTIME_CONFIG).toBeUndefined();
				expect(process.env.MEDIA_IMAGE_TEST_SETTING).toBe("preserved");
				expect(snapshot.IMAGES).toBe(bindings.IMAGES);
				expect(getVideoWorkflowReadinessBindings().uploadCors).toBe(false);
				return new Response("image route executed");
			});

			const { response, body } = await imageRequest(bindings);
			expect(response.status).toBe(200);
			expect(body).toBe("image route executed");
			expect(mocks.fetch).toHaveBeenCalledTimes(1);
		},
	);

	it("clears owned video settings when the next invocation has no video policy", async () => {
		mocks.fetch.mockImplementation(async () => new Response("image route executed"));
		await imageRequest(
			environment({
				VIDEO_V1_ENABLED: "true",
				VIDEO_RUNTIME_CONFIG: JSON.stringify({
					VIDEO_V1_UPLOAD_CORS_READY: "true",
					VIDEO_V1_PROVIDER_CONCURRENCY: "3",
				}),
			}),
		);
		expect(process.env.VIDEO_V1_ENABLED).toBe("true");
		expect(process.env.VIDEO_V1_PROVIDER_CONCURRENCY).toBe("3");
		mocks.fetch.mockImplementation(async (_request: Request, snapshot: Environment) => {
			expect(snapshot.VIDEO_V1_ENABLED).toBe("false");
			expect(process.env.VIDEO_V1_ENABLED).toBe("false");
			expect(snapshot.VIDEO_RUNTIME_CONFIG).toBeUndefined();
			expect(process.env.VIDEO_RUNTIME_CONFIG).toBeUndefined();
			for (const key of VIDEO_RUNTIME_ENVIRONMENT_KEYS) {
				expect(snapshot[key]).toBeUndefined();
				expect(process.env[key]).toBeUndefined();
			}
			expect(getVideoWorkflowReadinessBindings().uploadCors).toBe(false);
			return new Response("image route executed");
		});

		const { response, body } = await imageRequest(environment());
		expect(response.status).toBe(200);
		expect(body).toBe("image route executed");
		expect(mocks.fetch).toHaveBeenCalledTimes(2);
	});
});

describe("website image callback ingress", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.createProcessor.mockReturnValue({});
		mocks.disconnect.mockResolvedValue(undefined);
		mocks.callback.mockResolvedValue(Response.json({ accepted: true }, { status: 202 }));
		mocks.fetch.mockImplementation(async () => new Response("regular website route"));
	});
	afterEach(() => vi.unstubAllEnvs());

	async function invoke(request: Request, bindings = environment()) {
		const pending: Promise<unknown>[] = [];
		const response = await worker.fetch(request, bindings, {
			waitUntil: (task) => pending.push(task),
			passThroughOnException: vi.fn(),
		});
		const body = await response.text();
		await Promise.all(pending);
		return { response, body };
	}

	it.each([
		["GET", "/api/auth/get-session"],
		["GET", "/api/media/guest-capability"],
		["POST", "/api/analytics/traffic"],
		["POST", "/api/analytics/events"],
		["POST", "/api/rpc/analytics/syncPvuvConsent"],
		["POST", "/api/rpc/media/createQuote"],
		["POST", "/api/rpc/payments/getImagePassOffer"],
		["POST", "/api/rpc/payments/getCreditPackProviderAvailability"],
		["POST", "/api/rpc/payments/getProviderAvailability"],
		["POST", "/api/rpc/payments/getPendingSubscriptionCheckout"],
		["POST", "/api/rpc/payments/getSubscriptionCompensation"],
		["POST", "/api/rpc/media/getDailyCheckIn"],
		["POST", "/api/rpc/media/getInviteRewards"],
		["POST", "/api/rpc/media/createInviteLink"],
		["POST", "/api/rpc/payments/listPurchases"],
		["POST", "/api/rpc/notifications/unreadCount"],
		["POST", "/api/rpc/media/submitGeneration"],
		["POST", "/api/rpc/media/getJob"],
		["POST", "/api/rpc/media/getEditSession"],
		["POST", "/api/rpc/media/listEditSessions"],
		["POST", "/api/rpc/media/renameEditSession"],
		["POST", "/api/rpc/media/getGuestJob"],
		["POST", "/api/rpc/media/saveReferencePrompt"],
		["POST", "/api/media/temporary-references"],
		["POST", "/api/media/guest-drafts/upload"],
		["POST", "/api/media/guest-drafts/upload-completions"],
		["POST", "/api/auth/sign-in/anonymous"],
		["POST", "/api/auth/update-user"],
		["POST", "/api/auth/sign-in/email"],
		["POST", "/api/auth/sign-in/social"],
		["POST", "/api/auth/one-tap/callback"],
		["POST", "/api/rpc/portraitPacks/status"],
		["POST", "/api/rpc/portraitPacks/open"],
		["POST", "/api/rpc/media/submitGuestGeneration"],
	])(
		"sends exactly one canonical %s %s to Hono and retains privacy and cookies",
		async (method, path) => {
			const bindings = environment();
			const readPolicy = vi.fn(() => "{}");
			Object.defineProperty(bindings, "VIDEO_RUNTIME_CONFIG", {
				get: readPolicy,
				enumerable: true,
			});
			const body = method === "GET" ? undefined : '{"json":{"mock":"unchanged"}}';
			mocks.api.mockImplementationOnce(async (request: Request) => {
				expect(getVideoWorkflowBinding()).toBeUndefined();
				expect(request.url).toBe(`https://ezpic.example${path}?step=1`);
				expect(request.method).toBe(method);
				expect(request.headers.get("origin")).toBe("https://ezpic.example");
				expect(request.headers.get("cookie")).toBe("media_draft_claim=token");
				expect(request.headers.get("x-forwarded-for")).toBe("192.0.2.3");
				expect(request.headers.get("forwarded")).toBeNull();
				expect(await request.text()).toBe(body ?? "");
				expect(mocks.disconnect).not.toHaveBeenCalled();
				const response = Response.json({ accepted: true }, { status: 202 });
				response.headers.append("Set-Cookie", "one=1; HttpOnly; Path=/");
				response.headers.append("Set-Cookie", "two=2; HttpOnly; Path=/draft/continue");
				return response;
			});
			const { response } = await invoke(
				new Request(`https://ezpic.example${path}?step=1`, {
					method,
					body,
					headers: {
						origin: "https://ezpic.example",
						cookie: "media_draft_claim=token",
						"cf-connecting-ip": "192.0.2.3",
						"x-forwarded-for": "203.0.113.1",
						forwarded: "for=203.0.113.3",
					},
				}),
				bindings,
			);
			expect(readPolicy).not.toHaveBeenCalled();
			expect(mocks.remoteMedia).toHaveBeenCalledExactlyOnceWith(
				expect.any(Function),
				bindings.VIDEO_MEDIA_BUCKET,
				path === "/api/media/guest-drafts/upload" || path === "/api/media/temporary-references"
					? "image-write"
					: "read",
			);
			expect(response.status).toBe(202);
			expect(response.headers.get("cache-control")).toContain("no-store");
			expect(response.headers.get("cdn-cache-control")).toBe("no-store");
			expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
			expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
			expect(response.headers.get("strict-transport-security")).toContain("includeSubDomains");
			expect(response.headers.getSetCookie()).toEqual([
				"one=1; HttpOnly; Path=/",
				"two=2; HttpOnly; Path=/draft/continue",
			]);
			expect(mocks.api).toHaveBeenCalledOnce();
			expect(mocks.fetch).not.toHaveBeenCalled();
			expect(mocks.disconnect).toHaveBeenCalledOnce();
			expect(mocks.createDatabase).toHaveBeenCalledWith("test-only", {
				direct: true,
				maxConnections: 1,
			});
		},
	);

	it("rejects a different origin and never replays a failed submission through Next", async () => {
		const path = "/api/rpc/media/submitGeneration";
		const badOrigin = await invoke(new Request("https://wrong.example" + path, { method: "POST" }));
		expect(badOrigin.response.status).toBe(421);
		expect(mocks.api).not.toHaveBeenCalled();
		mocks.api.mockRejectedValueOnce(new Error("lost confirmation"));
		const result = await invoke(new Request("https://ezpic.example" + path, { method: "POST" }));
		expect(result.response.status).toBe(503);
		expect(mocks.api).toHaveBeenCalledOnce();
		expect(mocks.fetch).not.toHaveBeenCalled();
		expect(mocks.disconnect).toHaveBeenCalledOnce();
	});

	it.each(["/api/webhooks/ai/kie", "/api/webhooks/moderation/seeapi-image"])(
		"handles %s in the request scope without entering OpenNext or reading the signed body twice",
		async (path) => {
			const rawBody = '{ "spacing": "must stay intact" }';
			const url = `https://ezpic.example${path}?token=private-callback-proof`;
			mocks.callback.mockImplementation(async (request: Request) => {
				expect(getVideoWorkflowBinding()).toBeUndefined();
				expect(request.url).toBe(url);
				expect(request.bodyUsed).toBe(false);
				expect(await request.text()).toBe(rawBody);
				expect(request.headers.get("X-SEEAPI-Signature")).toBe("exact-signature");
				expect(mocks.disconnect).not.toHaveBeenCalled();
				return Response.json({ accepted: true }, { status: 202 });
			});
			const { response } = await invoke(
				new Request(url, {
					method: "POST",
					body: rawBody,
					headers: { "X-SEEAPI-Signature": "exact-signature" },
				}),
			);
			expect(response.status).toBe(202);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("x-request-id")).toMatch(/^[\w-]{36}$/);
			expect(mocks.fetch).not.toHaveBeenCalled();
			expect(mocks.callback).toHaveBeenCalledOnce();
			expect(mocks.remoteMedia.mock.calls[0]?.[2]).toBe(
				path === "/api/webhooks/ai/kie" ? "image-write" : "read",
			);
			expect(mocks.observeConstruction).toHaveBeenCalledOnce();
			expect(mocks.disconnect).toHaveBeenCalledOnce();
		},
	);

	it.each([
		["POST", "/api/ready"],
		["GET", "/api/ready/"],
		["OPTIONS", "/api/ready"],
		["GET", "/api/auth/update-user"],
		["POST", "/api/auth/update-user/"],
		["POST", "/api/auth/sign-in/email/extra"],
		["GET", "/api/auth/callback/google"],
		["GET", "/api/auth/one-tap/callback"],
		["POST", "/api/auth/admin/ban-user"],
		["POST", "/api/rpc/portraitPacks/status/extra"],
		["POST", "/api/health"],
		["OPTIONS", "/api/health"],
		["GET", "/api/health/extra"],
		["GET", "/api/rpc/media/submitGeneration"],
		["GET", "/api/rpc/videoV1/availability"],
		["POST", "/api/rpc/videoV1/availability/"],
		["POST", "/api/rpc/videoV1/catalog"],
		["POST", "/api/rpc/notifications/unreadCountExtra"],
		["GET", "/api/rpc/media/submitGuestGeneration"],
		["OPTIONS", "/api/media/guest-drafts/upload"],
		["GET", "/api/media/guest-drafts/upload"],
		["POST", "/api/media/guest-drafts/upload/"],
		["GET", "/api/media/temporary-references"],
		["POST", "/api/media/temporary-references/"],
		["GET", "/magi-2/clips/clip.mp4"],
		["GET", "/api/analytics/traffic"],
		["POST", "/api/analytics/events/"],
		["POST", "/api/rpc/analytics/syncPvuvConsentExtra"],
		["POST", "/api/rpc/media/submitGuestGeneration/"],
		["POST", "/api/rpc/media/adminMediaHealth"],
		["POST", "/api/media/guest-drafts/upload-completions-later"],
		["GET", "/api/docs"],
		["GET", "/api/webhooks/ai/kie"],
		["OPTIONS", "/api/webhooks/moderation/seeapi-image"],
		["POST", "/api/webhooks/ai/kie/"],
		["POST", "/api/webhooks/ai/kie/extra"],
		["POST", "/api/webhooks/ai/other"],
		["POST", "/api/webhooks/video/kie/attempt"],
		["POST", "/api/webhooks/payments"],
	])("retains normal routing for %s %s", async (method, path) => {
		const { response } = await invoke(new Request(`https://ezpic.example${path}`, { method }));
		expect(response.status).toBe(200);
		expect(mocks.fetch).toHaveBeenCalledOnce();
		expect(mocks.remoteMedia.mock.calls[0]?.[2]).toBe("read");
		expect(mocks.callback).not.toHaveBeenCalled();
	});

	it.each([
		["POST", "/api/rpc/videoV1/availability"],
		["GET", "/api/ready"],
		["HEAD", "/api/ready"],
	])(
		"keeps workflow bindings, the live policy and request reader on %s %s",
		async (method, path) => {
			const bindings = environment({
				VIDEO_RUNTIME_CONFIG: JSON.stringify({ VIDEO_V1_UPLOAD_CORS_READY: "true" }),
			});
			mocks.api.mockImplementationOnce(async () => {
				expect(getVideoWorkflowBinding()).toBe(bindings.VIDEO_WORKFLOW);
				expect(getVideoWorkflowReadinessBindings()).toEqual({
					workflow: true,
					r2: true,
					hyperdrive: true,
					uploadCors: true,
				});
				return Response.json({ available: true });
			});
			const { response } = await invoke(
				new Request("https://ezpic.example" + path, { method }),
				bindings,
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toContain("no-store");
			expect(mocks.createDatabase).toHaveBeenCalledExactlyOnceWith("test-only", {
				direct: true,
				maxConnections: 1,
			});
			expect(mocks.api).toHaveBeenCalledOnce();
			expect(mocks.fetch).not.toHaveBeenCalled();
			expect(mocks.disconnect).toHaveBeenCalledOnce();
		},
	);

	it("retains the canonical origin boundary before invoking a callback", async () => {
		const { response } = await invoke(
			new Request("https://alternate.example/api/webhooks/ai/kie", {
				method: "POST",
				body: "{}",
			}),
		);
		expect(response.status).toBe(421);
		expect(mocks.callback).not.toHaveBeenCalled();
		expect(mocks.remoteMedia).not.toHaveBeenCalled();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("answers /health before OpenNext and matches the edge homepage to the installed Worker version", async () => {
		const health = await invoke(new Request("https://ezpic.example/health"));
		expect(health.response.status).toBe(200);
		expect(health.response.headers.get("location")).toBeNull();
		expect(JSON.parse(health.body)).toEqual({ status: "alive" });
		const head = await invoke(new Request("https://ezpic.example/fr/health", { method: "HEAD" }));
		expect(head.response.status).toBe(200);
		expect(head.response.headers.get("location")).toBeNull();
		expect(head.body).toBe("");
		expect(mocks.fetch).not.toHaveBeenCalled();

		const release = (id: string) =>
			environment({
				WEBSITE_VERSION: { id },
				ASSETS: {
					fetch: async (request: Request) =>
						new Response(id, {
							headers: {
								"x-editor-origin": new URL(request.url).origin,
								"content-type": "application/octet-stream",
								"content-security-policy": "default-src 'self'",
								"strict-transport-security": "max-age=60",
								"x-frame-options": "DENY",
								"x-content-type-options": "nosniff",
							},
						}),
				},
			});
		for (const version of ["release-a", "release-b", "release-a"]) {
			const page = await invoke(new Request("https://ezpic.example/"), release(version));
			expect(page.response.headers.get("x-edge-cache")).toBe("STATIC");
			expect(page.response.headers.get("cache-control")).toBe("private, no-store");
			expect(page.body).toBe(version);
		}
		expect(mocks.fetch).not.toHaveBeenCalled();
		expect(mocks.createDatabase).not.toHaveBeenCalled();
		const signedIn = await invoke(
			new Request("https://ezpic.example/", {
				headers: { cookie: "better-auth.session_token=account" },
			}),
			release("release-b"),
		);
		expect(signedIn.response.headers.get("x-edge-cache")).toBeNull();
		expect(signedIn.body).toBe("regular website route");
		expect(mocks.fetch).toHaveBeenCalledOnce();
	});

	it("does not replay a failed or uncertain callback through OpenNext", async () => {
		mocks.callback.mockRejectedValue(new Error("unknown database acknowledgement"));
		const { response } = await invoke(
			new Request("https://ezpic.example/api/webhooks/ai/kie", {
				method: "POST",
				body: "{}",
			}),
		);
		expect(response.status).toBe(503);
		expect(mocks.callback).toHaveBeenCalledOnce();
		expect(mocks.fetch).not.toHaveBeenCalled();
		expect(mocks.disconnect).toHaveBeenCalledOnce();
	});
});
