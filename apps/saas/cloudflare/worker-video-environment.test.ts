import { VIDEO_RUNTIME_ENVIRONMENT_KEYS } from "@repo/config/video-runtime-environment";
import {
	getVideoWorkflowBinding,
	getVideoWorkflowReadinessBindings,
} from "@repo/jobs/video-v1/workflow-binding";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	remote: vi.fn((operation: () => unknown, _bucket?: unknown) => operation()),
	fetch: vi.fn(),
	createProcessor: vi.fn(),
	disconnect: vi.fn(),
	callback: vi.fn(),
	observeConstruction: vi.fn((_observe: unknown, operation: () => unknown) => operation()),
	createDatabase: vi.fn(),
	lazyDatabase: vi.fn((_create: () => unknown) => ({ $disconnect: async () => {} })),
}));

// Vitest resolves this alias even before OpenNext generates its Worker artifact.
vi.mock("./.open-next/worker.js", () => ({
	default: { fetch: mocks.fetch },
	DOQueueHandler: class {},
	DOShardedTagCache: class {},
}));
vi.mock("@repo/database/client", () => ({
	createLazyDatabaseClient: (create: () => unknown) => {
		mocks.lazyDatabase(create);
		return { $disconnect: mocks.disconnect };
	},
	createRuntimeDatabaseClient: mocks.createDatabase,
	runWithDatabaseClient: (_client: unknown, operation: () => unknown) => operation(),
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
	runWithCloudflareRemoteMedia: mocks.remote,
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
		expect(mocks.remote).toHaveBeenCalledWith(expect.any(Function), bindings.VIDEO_MEDIA_BUCKET);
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
			["https://ezpic.example/api/analytics/policy", 200],
			["http://ezpic.example/icon.png", 308],
			["https://wrong.example/favicon.ico", 421],
		] as const) {
			const response = await worker.fetch(new Request(url), bindings, context);
			expect(response.status).toBe(status);
			await response.text();
		}
		expect(readPolicy).not.toHaveBeenCalled();
		expect(mocks.lazyDatabase).not.toHaveBeenCalled();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("selects the two-connection pool on the normal admin diagnostics RPC entry", async () => {
		const pending: Promise<unknown>[] = [];
		const response = await worker.fetch(
			new Request("https://ezpic.example/api/rpc/media/adminMediaHealth", { method: "POST" }),
			environment(),
			{ waitUntil: (promise) => pending.push(promise), passThroughOnException: vi.fn() },
		);
		mocks.lazyDatabase.mock.calls[0]![0]();
		expect(mocks.createDatabase).toHaveBeenCalledWith("test-only", undefined, {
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

	it.each(["/api/webhooks/ai/kie", "/api/webhooks/moderation/seeapi-image"])(
		"handles %s in the request scope without entering OpenNext or reading the signed body twice",
		async (path) => {
			const rawBody = '{ "spacing": "must stay intact" }';
			const url = `https://ezpic.example${path}?token=private-callback-proof`;
			mocks.callback.mockImplementation(async (request: Request) => {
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
			expect(mocks.observeConstruction).toHaveBeenCalledOnce();
			expect(mocks.disconnect).toHaveBeenCalledOnce();
		},
	);

	it.each([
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
		expect(mocks.callback).not.toHaveBeenCalled();
	});

	it("retains the canonical origin boundary before invoking a callback", async () => {
		const { response } = await invoke(
			new Request("https://alternate.example/api/webhooks/ai/kie", {
				method: "POST",
				body: "{}",
			}),
		);
		expect(response.status).toBe(421);
		expect(mocks.callback).not.toHaveBeenCalled();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("answers /health before OpenNext and matches the edge homepage to the installed Worker version", async () => {
		const entries = new Map<string, Response>();
		vi.stubGlobal("caches", {
			default: {
				async match(request: Request) {
					const found = entries.get(request.url);
					return found ? found.clone() : undefined;
				},
				async put(request: Request, response: Response) {
					entries.set(request.url, response.clone());
				},
			},
		});
		try {
			const health = await invoke(new Request("https://ezpic.example/health"));
			expect(health.response.status).toBe(200);
			expect(health.response.headers.get("location")).toBeNull();
			expect(JSON.parse(health.body)).toEqual({ status: "alive" });
			const head = await invoke(new Request("https://ezpic.example/fr/health", { method: "HEAD" }));
			expect(head.response.status).toBe(200);
			expect(head.response.headers.get("location")).toBeNull();
			expect(head.body).toBe("");
			expect(mocks.fetch).not.toHaveBeenCalled();

			mocks.fetch.mockImplementation(async (_request: Request, bindings: Environment) => {
				const version = bindings.WEBSITE_VERSION as { id: string };
				return new Response(`<html>anonymous-home-${version.id}</html>`, {
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			});
			const releaseA = environment({ WEBSITE_VERSION: { id: "release-a" } });
			const releaseB = environment({ WEBSITE_VERSION: { id: "release-b" } });
			const first = await invoke(new Request("https://ezpic.example/"), releaseA);
			expect(first.response.headers.get("x-edge-cache")).toBe("MISS");
			expect(first.response.headers.get("cache-control")).toBe("private, no-store");
			expect(first.body).toContain("anonymous-home-release-a");
			const second = await invoke(new Request("https://ezpic.example/"), releaseA);
			expect(second.response.headers.get("x-edge-cache")).toBe("HIT");
			expect(second.body).toContain("anonymous-home-release-a");
			const installed = await invoke(new Request("https://ezpic.example/"), releaseB);
			expect(installed.response.headers.get("x-edge-cache")).toBe("MISS");
			expect(installed.body).toContain("anonymous-home-release-b");
			const rollback = await invoke(new Request("https://ezpic.example/"), releaseA);
			expect(rollback.response.headers.get("x-edge-cache")).toBe("HIT");
			expect(rollback.body).toContain("anonymous-home-release-a");
			const signedIn = await invoke(
				new Request("https://ezpic.example/", {
					headers: { cookie: "better-auth.session_token=account" },
				}),
				releaseB,
			);
			expect(signedIn.response.headers.get("x-edge-cache")).toBeNull();
			expect(signedIn.body).toContain("anonymous-home-release-b");
			expect(mocks.fetch).toHaveBeenCalledTimes(3);
		} finally {
			vi.unstubAllGlobals();
		}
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
