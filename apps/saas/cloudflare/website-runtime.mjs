import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { text as readBodyText } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

export const app = fileURLToPath(new URL("../", import.meta.url));
export const output = path.join(app, "dist/worker");
export const assets = path.join(app, ".open-next/assets");
export const smokeOrigin = "https://website-artifact-smoke.invalid";
export const paymentOrigin = "https://website-artifact-smoke.account.workers.dev";
export const callbackSecret = "artifact-callback-only-secret-00000000";
export const seeapiKey = "whsec_artifact_callback_only_signing_key";
const wranglerRequire = createRequire(
	realpathSync(path.join(app, "node_modules/wrangler/package.json")),
);
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire("miniflare");
const configuration = JSON.parse(await readFile(path.join(app, "wrangler.jsonc"), "utf8"));

// Both build-time rendering and the artifact smoke use the exact deployment
// modules, dummy credentials and a local-only HTTP transport. No external fetch.
export async function createWebsiteRuntime({ origin = smokeOrigin, checkDatabase = false } = {}) {
	const connectionString = process.env.TEST_DATABASE_URL;
	if (checkDatabase) {
		const database = new URL(connectionString ?? "");
		assert(["postgres:", "postgresql:"].includes(database.protocol));
		assert(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname));
		assert.equal(database.port, "55432", "Use the disposable integration PostgreSQL port");
		assert.match(database.pathname, /test|testing/i);
	}

	const files = await readdir(output);
	const blockedOutboundOrigins = [];
	const runtime = new Miniflare(
		convertV4MiniflareOptions({
			host: "127.0.0.1",
			port: 0,
			inspectorPort: 0,
			name: "website-artifact-smoke",
			compatibilityDate: "2026-09-10",
			compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
			modulesRoot: output,
			modules: [
				{ type: "ESModule", path: path.join(output, "cloudflare-worker.js") },
				...files
					.filter((file) => file.endsWith(".wasm"))
					.map((file) => ({ type: "CompiledWasm", path: path.join(output, file) })),
				...files
					.filter((file) => file.endsWith(".bin"))
					.map((file) => ({ type: "Data", path: path.join(output, file) })),
			],
			assets: {
				directory: assets,
				binding: "ASSETS",
				routerConfig: { has_user_worker: true },
				run_worker_first: configuration.assets.run_worker_first,
			},
			images: { binding: "IMAGES" },
			r2Buckets: ["NEXT_INC_CACHE_R2_BUCKET", "VIDEO_MEDIA_BUCKET"],
			durableObjects: {
				NEXT_CACHE_DO_QUEUE: { className: "DOQueueHandler", useSQLite: true },
				NEXT_TAG_CACHE_DO_SHARDED: { className: "DOShardedTagCache", useSQLite: true },
			},
			serviceBindings: { WORKER_SELF_REFERENCE: "website-artifact-smoke" },
			outboundService: (request) => {
				blockedOutboundOrigins.push(new URL(request.url).origin);
				return new Response("Outbound HTTP is disabled for artifact smoke", { status: 502 });
			},
			hyperdrives: {
				HYPERDRIVE: checkDatabase ? connectionString : "postgresql://build:build@127.0.0.1:1/build",
			},
			// Deliberately omit DATABASE_URL: deployed Workers only receive Hyperdrive.
			bindings: {
				CANONICAL_ORIGIN: origin,
				PAYMENT_WEBHOOK_INGRESS_ORIGIN: paymentOrigin,
				WEBSITE_VERSION: { id: "artifact-smoke-version" },
				EZPIC_RUNTIME: "workers",
				EZPIC_DATABASE_BINDING: "hyperdrive",
				NODE_ENV: "production",
				BETTER_AUTH_SECRET: "artifact-smoke-only-32-character-secret",
				NEXT_PUBLIC_SAAS_URL: origin,
				RESEND_API_KEY: "re_artifact_smoke_only_placeholder",
				MEDIA_PROVIDER_ADAPTER: "kie",
				MEDIA_SAFETY_ADAPTER: "configured",
				MEDIA_ALLOW_TEST_SAFETY_ADAPTER: "false",
				MEDIA_GENERATION_ENABLED: "false",
				MEDIA_TRUSTED_PROXY_PROVIDER: "cloudflare",
				WORKFLOWS_DISPATCH_SECRET: callbackSecret,
				SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({ whkey_artifact: seeapiKey }),
			},
		}),
	);

	function artifactFetch(endpoint, { headers, method, body, base = origin } = {}) {
		return runtime.dispatchFetch(`${base}${endpoint}`, {
			headers,
			method,
			body,
			redirect: "manual",
			signal: AbortSignal.timeout(30_000),
		});
	}

	async function request(endpoint, { status = 200, ...options } = {}) {
		const response = await artifactFetch(endpoint, options);
		const body = await response.text();
		assert.equal(response.status, status, `${endpoint}: ${body.slice(0, 300)}`);
		return { response, body };
	}

	async function requestDocument(endpoint, { headers, method = "GET" } = {}) {
		const url = new URL(endpoint, await runtime.ready);
		const canonical = new URL(endpoint, origin);
		// Miniflare dispatchFetch uses Undici, which replaces Sec-Fetch-Mode with cors.
		const message = await new Promise((resolve, reject) => {
			httpGet(
				url,
				{
					method,
					headers: {
						accept: "text/html",
						"sec-fetch-mode": "navigate",
						"sec-fetch-dest": "document",
						...headers,
						host: canonical.host,
						"MF-Original-URL": canonical.href,
					},
					signal: AbortSignal.timeout(30_000),
				},
				resolve,
			).once("error", reject);
		});
		const body = await readBodyText(message);
		assert.equal(message.statusCode, 200, `${endpoint}: ${body.slice(0, 300)}`);
		return { response: { headers: new Headers(message.headers) }, body };
	}

	return { runtime, blockedOutboundOrigins, artifactFetch, request, requestDocument };
}
