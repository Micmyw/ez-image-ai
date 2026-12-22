import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";

import { assertCompactWorker } from "./compact-worker.mjs";
import {
	documentVariants,
	editorBuildOrigin,
	editorDocumentCount,
	verifyEditorDocument,
} from "./editor-documents.mjs";
import { prerenderedMetadata, publicIcons, webManifestPaths } from "./public-metadata-paths.mjs";
import {
	app,
	assets,
	output,
	smokeOrigin as origin,
	paymentOrigin,
	seeapiKey,
	callbackSecret,
	createWebsiteRuntime,
} from "./website-runtime.mjs";
import { openWorkerMemoryProbe } from "./worker-memory.mjs";

const checkDatabase = process.argv.includes("--database");
// Execute Wrangler's final output so this catches conditional export and WASM
// errors that source-transform tests and a build-only dry-run cannot detect.
const source = await readFile(path.join(output, "cloudflare-worker.js"), "utf8");
assertCompactWorker(source);
// Minification removes source-path comments, and upstream source maps can name
// original TypeScript files. Check esbuild's actual included inputs instead.
const metadata = JSON.parse(await readFile(path.join(output, "bundle-meta.json"), "utf8"));
const bundledSources = Object.values(metadata.outputs).flatMap((entry) =>
	Object.entries(entry.inputs ?? {})
		.filter(([, details]) => details.bytesInOutput > 0)
		.map(([file]) => file.replaceAll("\\", "/")),
);
assert(bundledSources.some((file) => file.endsWith("/runtime/wasm-compiler-edge.mjs")));
for (const forbidden of ["/runtime/client.mjs", "/sharp/lib/", "/remote-media-node.ts"])
	assert(
		!bundledSources.some((file) => file.includes(forbidden)),
		`Forbidden Worker source: ${forbidden}`,
	);
assert(!source.includes("/runtime/client.mjs"), "Node Prisma runtime leaked into the Worker");
assert(!source.includes("/sharp/lib/"), "Native Sharp leaked into the Worker");
assert(!source.includes("/remote-media-node.ts"), "Node media transport leaked into the Worker");
const routeManifest = JSON.parse(
	await readFile(path.join(app, ".next/server/app-paths-manifest.json"), "utf8"),
);
assert(!Object.keys(routeManifest).some((route) => route.includes("/chatbot/")));
assert(!source.includes("This is an example chatbot built with the OpenAI API"));
const files = await readdir(output);
assert(files.some((file) => file.endsWith("query_compiler_small_bg.wasm")));
const staticFile = (await readdir(path.join(assets, "_next/static"), { recursive: true })).find(
	(file) => file.endsWith(".js"),
);
assert(staticFile, "Expected a built Next.js static asset");
async function verifyStaticDocuments() {
	const canonical = await editorBuildOrigin();
	const site = await createWebsiteRuntime({ origin: canonical });
	try {
		let count = 0;
		for (const entry of documentVariants()) {
			const page = await site.requestDocument(entry.endpoint, {
				headers: { "user-agent": entry.agent, cookie: entry.cookie },
			});
			assert.equal(page.response.headers.get("x-edge-cache"), "STATIC", entry.filename);
			verifyEditorDocument(page, entry, canonical);
			count++;
		}
		assert.equal(count, editorDocumentCount);
		for (const path of ["/", "/create"]) {
			const bare = await site.request(path, {
				headers: { accept: "*/*", "sec-fetch-mode": "cors" },
			});
			assert.equal(bare.response.headers.get("x-edge-cache"), "STATIC");
			assert.equal(bare.response.headers.get("cache-control"), "private, no-store");
			assert.equal(bare.response.headers.has("set-cookie"), false);
			assert.equal(bare.response.headers.has("access-control-allow-origin"), false);
			assert.equal(bare.body, (await site.requestDocument(path)).body);
			const clean = await site.requestDocument(path + "?lang=fr");
			const campaign = await site.requestDocument(
				path + "?utm_source=search&utm_campaign=editor-launch&ref=search&gclid=ad&lang=fr",
				{ headers: { "sec-purpose": "prefetch" } },
			);
			assert.equal(campaign.response.headers.get("x-edge-cache"), "STATIC");
			assert.equal(campaign.body, clean.body);
			assert.equal(campaign.response.headers.has("set-cookie"), false);
			assert.equal(campaign.response.headers.has("location"), false);
			const returning = await site.requestDocument(path + "?lang=fr", {
				headers: { cookie: "__Host-ezpic_guest=browser-only" },
			});
			assert.equal(returning.response.headers.get("x-edge-cache"), "STATIC");
			assert.equal(returning.body, clean.body);
			assert.equal(returning.response.headers.has("set-cookie"), false);
		}
		const reload = await site.requestDocument("/create", {
			headers: { "cache-control": "no-cache" },
		});
		assert.equal(reload.response.headers.get("x-edge-cache"), "STATIC");
		assert.doesNotMatch(reload.body, /<section\b[^>]*\bid="quick-start"/);
		const head = await site.requestDocument("/create", { method: "HEAD" });
		assert.equal(head.body, "");
		assert.equal(head.response.headers.get("x-edge-cache"), "STATIC");
		const example = await site.requestDocument("/create?example=origamiKoi", {
			headers: { "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT" },
		});
		assert.equal(example.response.headers.get("x-edge-cache"), "STATIC");
		assert.ok(example.body.includes("example=origamiKoi"));
		assert.match(example.body, /<textarea\b[^>]*>[^<]+<\/textarea>/);
		assert.notEqual(example.body, reload.body);
		for (const [url, headers] of [
			["/?job=private", {}],
			["/create?utm_source=search&job=private", {}],
			["/create?example=origamiKoi&job=private", {}],
			[
				"/create?ref=search",
				{ cookie: "__Secure-better-auth.session_token=invalid", "sec-purpose": "prefetch" },
			],
			["/create", { cookie: "__Secure-better-auth.session_token=invalid" }],
			["/", { cookie: "__Host-ezpic_guest=browser; __Secure-better-auth.session_token=invalid" }],
			["/create?guestAsset=private", { cookie: "__Host-ezpic_guest=browser" }],
			["/create", { authorization: "Bearer invalid" }],
		]) {
			const page = await site.requestDocument(url, { headers });
			assert.notEqual(page.response.headers.get("x-edge-cache"), "STATIC", url);
			assert.match(page.response.headers.get("cache-control") ?? "", /private.*no-store/);
		}
		await site.request("/_editor-documents/home-en-undecided-browser.bin", { status: 404 });
		assert.deepEqual(site.blockedOutboundOrigins, []);
	} finally {
		await site.runtime.dispose();
	}
}

await verifyStaticDocuments();

const { runtime, blockedOutboundOrigins, artifactFetch, request, requestDocument } =
	await createWebsiteRuntime({ checkDatabase });

// The independent smoke origin must never reuse canonical-origin assets.
async function verifyDynamicDocuments(headers) {
	const home = await requestDocument("/", { headers });
	const create = await requestDocument("/create", { headers });
	const head = await requestDocument("/create", { headers, method: "HEAD" });
	assert.equal(head.body, "");
	for (const { response } of [home, create, head]) {
		assert.equal(response.headers.get("x-edge-cache"), "MISS");
		assert.equal(response.headers.get("cache-control"), "private, no-store");
		assert.equal(response.headers.get("cdn-cache-control"), "no-store");
		assert.equal(response.headers.get("set-cookie"), null);
		assert.equal(response.headers.get("x-robots-tag"), null);
	}
	const homeSection = /<section\b[^>]*\bid="quick-start"/;
	assert.match(home.body, homeSection);
	assert.doesNotMatch(create.body, homeSection);

	const homeTask = await requestDocument("/?job=artifact-private-image", { headers });
	assert.equal(homeTask.response.headers.get("x-robots-tag"), "noindex, nofollow");
	const task = await requestDocument("/create?videoJob=artifact-private-job", { headers });
	assert.equal(task.response.headers.get("x-robots-tag"), "noindex, nofollow");
	assert.match(
		task.body,
		/<meta\b(?=[^>]*\bname="robots")(?=[^>]*\bcontent="noindex,\s*nofollow")[^>]*>/,
	);
	// An invalid signature exercises the session-cookie bypass without a database session.
	const sessionCookie = await requestDocument("/create", {
		headers: {
			...headers,
			cookie: `${headers.cookie}; __Secure-better-auth.session_token=artifact-invalid-session`,
		},
	});
	const programmatic = await requestDocument("/create", {
		headers: { ...headers, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
	});
	for (const [label, { response }] of Object.entries({
		"homepage private job": homeTask,
		"/create private job": task,
		"/create session cookie": sessionCookie,
		"/create programmatic request": programmatic,
	})) {
		assert.equal(response.headers.get("x-edge-cache"), null, label);
		assert.match(response.headers.get("cache-control") ?? "", /private.*no-store/, label);
	}
}

function assertDirectDataSecurity(response, endpoint) {
	const headers = response.headers;
	assert.match(headers.get("content-security-policy") ?? "", /default-src 'none'/, endpoint);
	assert.match(headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, endpoint);
	assert.equal(headers.get("x-content-type-options"), "nosniff", endpoint);
	assert.equal(headers.get("x-frame-options"), "DENY", endpoint);
	assert.equal(headers.get("referrer-policy"), "strict-origin-when-cross-origin", endpoint);
	assert.equal(
		headers.get("permissions-policy"),
		"camera=(), microphone=(), geolocation=(), payment=()",
		endpoint,
	);
	assert.equal(
		headers.get("strict-transport-security"),
		"max-age=63072000; includeSubDomains; preload",
		endpoint,
	);
}

async function verifyEditorRoutes() {
	const headers = { origin, "content-type": "application/json" };
	for (const [endpoint, status, body, expected] of [
		["/api/auth/get-session", 200, undefined, null],
		["/api/auth/update-user", 413, " ".repeat(1024 * 1024 + 1)],
		["/api/rpc/portraitPacks/open", 400, '{"json":{"requestId":"invalid"}}'],
		["/api/rpc/payments/getImagePassOffer", 200, "{}", { json: { available: false } }],
		["/api/rpc/payments/listPurchases", 401, '{"json":{}}'],
		[
			"/api/rpc/payments/getCreditPackProviderAvailability",
			200,
			'{"json":{}}',
			{ json: { providers: [] } },
		],
		[
			"/api/rpc/payments/getCreditPackProviderAvailability",
			400,
			'{"json":{"packKey":"credits-1500"}}',
		],
		[
			"/api/rpc/payments/getProviderAvailability",
			401,
			'{"json":{"planId":"creator","interval":"year"}}',
		],
		["/api/rpc/payments/getPendingSubscriptionCheckout", 401, '{"json":{}}'],
		["/api/rpc/payments/getSubscriptionCompensation", 401, '{"json":{}}'],
		["/api/rpc/media/getDailyCheckIn", 401, '{"json":{"expectedOwnerId":"test"}}'],
		["/api/rpc/media/getInviteRewards", 401, '{"json":{"expectedOwnerId":"test"}}'],
		["/api/rpc/media/createInviteLink", 401, '{"json":{"expectedOwnerId":"test"}}'],
		["/api/rpc/notifications/unreadCount", 401, '{"json":{}}'],
		["/api/rpc/videoV1/availability", 401, "{}"],
		["/api/rpc/media/getEditSession", 401, JSON.stringify({ json: { sessionId: "no-session" } })],
		["/api/rpc/media/listEditSessions", 401, JSON.stringify({ json: { limit: 1 } })],
		[
			"/api/rpc/media/renameEditSession",
			401,
			JSON.stringify({ json: { sessionId: "no-session", title: "New" } }),
		],
		["/api/rpc/media/getJob", 401, JSON.stringify({ json: { jobId: "no-session" } })],
		["/api/rpc/media/submitGuestGeneration", 401, '{"json":{}}'],
		[
			"/api/rpc/analytics/syncPvuvConsent",
			401,
			'{"json":{"allowed":false,"expectedUserId":"no-session"}}',
		],
		["/api/analytics/events", 400, "{}"],
		["/api/analytics/traffic", 400, "{}"],
		["/api/media/guest-drafts/upload", 400, "{}"],
		["/api/media/guest-drafts/upload-completions", 413, " ".repeat(1024 * 1024 + 1)],
	]) {
		const result = await request(endpoint, {
			headers,
			status,
			method: body ? "POST" : "GET",
			body,
		});
		assertDirectDataSecurity(result.response, endpoint);
		const h = result.response.headers;
		assert.equal(h.get("cache-control"), "private, no-store", endpoint);
		assert.equal(h.get("cdn-cache-control"), "no-store", endpoint);
		assert.equal(h.get("x-robots-tag"), "noindex, nofollow", endpoint);
		assert(h.get("x-request-id"), endpoint);
		if (status !== 413) assert.equal(h.get("access-control-allow-origin"), origin, endpoint);
		if (status === 200) assert.deepEqual(JSON.parse(result.body), expected, endpoint);
		if (status === 401) assert.equal(JSON.parse(result.body).json.code, "UNAUTHORIZED");
	}
	const traffic = { method: "POST", body: JSON.stringify({ path: "/create", source: "direct" }) };
	for (const signal of [{ dnt: "1" }, { "sec-gpc": "1" }, { cookie: "session=ignored" }]) {
		const denied = await request("/api/analytics/traffic", {
			...traffic,
			headers: { ...headers, ...signal },
		});
		assert.deepEqual(JSON.parse(denied.body), { accepted: false });
		assert.equal(denied.response.headers.get("set-cookie"), null);
		assertDirectDataSecurity(denied.response, "anonymous counter");
	}
	await request("/api/analytics/traffic", {
		...traffic,
		headers: { ...headers, origin: paymentOrigin },
		status: 403,
	});
	const foreign = await request("/api/auth/get-session", { headers: { origin: paymentOrigin } });
	assert(!foreign.response.headers.has("access-control-allow-origin"));
	await request("/api/media/catalog", { status: 404 });
	await request("/api/media/guest-result-grants/obsolete", { status: 404 });
	for (const path of [
		"media/upload-sessions",
		"media/upload-sessions/obsolete/parts",
		"media/upload-sessions/obsolete/complete",
		"media/upload-sessions/obsolete/abort",
		"rpc/media/createUploadSession",
		"rpc/media/createMultipartPartUrl",
		"rpc/media/completeUploadSession",
		"rpc/media/abortUploadSession",
		"media/guest-drafts/upload-intents",
		"media/guest-drafts/upload-preparations",
		"media/guest-drafts/claim",
		"media/drafts",
		"media/generations",
		"rpc/media/getPublicCatalog",
		"rpc/media/getGrantedGuestJob",
		"rpc/media/checkDuplicatePrompt",
		"media/prompt-match",
		"rpc/media/createGuestDraftUploadIntent",
		"rpc/media/prepareGuestDraftUpload",
		"rpc/media/claimGuestDraft",
		"rpc/media/createGenerationDraft",
		"rpc/media/createGeneration",
	]) {
		const rejected = await request("/api/" + path, {
			method: "POST",
			headers,
			body: "{}",
			status: 404,
		});
		assert.equal(rejected.response.headers.has("set-cookie"), false, path);
	}
	await request("/draft/continue", { method: "POST", headers, body: "{}", status: 405 });
}

async function verifyPublicMetadata() {
	const bodies = {};
	for (const [endpoint, contentType] of Object.entries(prerenderedMetadata)) {
		const expected = await readFile(path.join(app, `.next/server/app${endpoint}.body`));
		const served = await artifactFetch(endpoint + "?v=artifact");
		assert.equal(served.status, 200, endpoint);
		assert.equal(served.headers.get("content-type"), contentType, endpoint);
		assert.equal(
			served.headers.get("cache-control"),
			"public, max-age=0, must-revalidate",
			endpoint,
		);
		assertDirectDataSecurity(served, endpoint);
		const etag = served.headers.get("etag");
		assert(etag, `${endpoint}: expected an asset ETag`);
		bodies[endpoint] = Buffer.from(await served.arrayBuffer());
		assert.deepEqual(bodies[endpoint], expected, endpoint);

		const head = await request(endpoint, { method: "HEAD" });
		assert.equal(head.body, "", endpoint);
		assert.equal(head.response.headers.get("etag"), etag, endpoint);
		assert.equal(head.response.headers.get("content-type"), contentType, endpoint);
		assertDirectDataSecurity(head.response, endpoint);
		const conditional = await request(endpoint, {
			headers: { "if-none-match": etag },
			status: 304,
		});
		assert.equal(conditional.body, "", endpoint);
		assert.equal(conditional.response.headers.get("etag"), etag, endpoint);
		assertDirectDataSecurity(conditional.response, endpoint);
	}

	const robots = bodies["/robots.txt"].toString("utf8");
	const maps = [...robots.matchAll(/^Sitemap: (\S+)$/gm)].map((match) => new URL(match[1]));
	assert.deepEqual(
		maps.map((url) => url.pathname),
		["/sitemap.xml", "/sitemap-images.xml"],
	);
	const builtOrigins = new Set(maps.map((url) => url.origin));
	assert.equal(builtOrigins.size, 1);
	for (const endpoint of ["/sitemap.xml", "/sitemap-images.xml"]) {
		const xml = bodies[endpoint].toString("utf8");
		assert.match(xml, /<urlset\b/);
		assert.match(xml, /<loc>https?:\/\/[^<]+<\/loc>/);
		for (const [, url] of xml.matchAll(/<(?:image:)?loc>([^<]+)<\/(?:image:)?loc>/g))
			assert(builtOrigins.has(new URL(url).origin), endpoint);
	}
	assert.match(bodies["/sitemap.xml"].toString("utf8"), /hreflang="x-default"/);
	assert.match(bodies["/sitemap.xml"].toString("utf8"), /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
	assert.match(
		bodies["/sitemap-images.xml"].toString("utf8"),
		/<image:loc>[^<]+\/images\/landing\/variants\//,
	);
	assert.deepEqual(bodies["/icon.png"], await readFile(path.join(app, "app/icon.png")));

	const fileRequests = {
		"/favicon.ico": { type: "image/x-icon", dest: "image" },
		"/apple-touch-icon.png": { type: "image/png", dest: "image" },
		"/apple-touch-icon-precomposed.png": { type: "image/png", dest: "image" },
	};
	for (const [endpoint, { type, dest }] of Object.entries(fileRequests)) {
		const headers = {
			"sec-fetch-dest": dest,
			accept: "image/*,*/*;q=0.8",
			cookie: "__Secure-better-auth.session_token=artifact-session-cookie",
		};
		const response = await artifactFetch(endpoint, { headers });
		assert.equal(response.status, 200, endpoint);
		assert.equal(response.headers.get("content-type"), type, endpoint);
		assertDirectDataSecurity(response, endpoint);
		const body = Buffer.from(await response.arrayBuffer());
		assert.deepEqual(body, await readFile(path.join(assets, publicIcons[endpoint].slice(1))));
		if (endpoint === "/favicon.ico") {
			assert.deepEqual(body.subarray(0, 4), Buffer.from([0, 0, 1, 0]));
			assert.equal(body.readUInt16LE(4), 3);
		} else {
			assert.deepEqual(body.subarray(0, 8), Buffer.from("89504e470d0a1a0a", "hex"));
			assert.equal(body.readUInt32BE(16), 180);
			assert.equal(body.readUInt32BE(20), 180);
		}
		const head = await request(endpoint, { method: "HEAD" });
		assert.equal(head.body, "", endpoint);
		assert.equal(head.response.headers.get("etag"), response.headers.get("etag"), endpoint);
		assertDirectDataSecurity(head.response, endpoint);
		const conditional = await request(endpoint, {
			headers: { "if-none-match": response.headers.get("etag") },
			status: 304,
		});
		assert.equal(conditional.body, "", endpoint);
		assertDirectDataSecurity(conditional.response, endpoint);
	}

	for (const endpoint of [
		...webManifestPaths,
		"/manager/html",
		"/wp-admin/install.php",
		"/.well-known/traffic-advice",
		"/.env.production.local",
		"/service_account.json",
	]) {
		for (const method of ["GET", "HEAD"]) {
			const missing = await request(endpoint + "?v=artifact", { method, status: 404 });
			assert.equal(missing.response.headers.get("location"), null, endpoint);
			assert.equal(
				missing.response.headers.get("content-type"),
				"text/plain; charset=utf-8",
				endpoint,
			);
			assert.equal(missing.body, method === "GET" ? "Not found" : "", endpoint);
			assertDirectDataSecurity(missing.response, endpoint);
		}
	}

	for (const endpoint of [
		...Object.keys(prerenderedMetadata),
		...Object.keys(publicIcons),
		...webManifestPaths,
	]) {
		const { response: slash } = await request(endpoint + "/?v=artifact", { status: 308 });
		assert.equal(
			new URL(slash.headers.get("location"), origin).href,
			origin + endpoint + "?v=artifact",
		);
		assertDirectDataSecurity(slash, endpoint);
		const { response: redirected } = await request(endpoint + "?v=artifact", {
			base: origin.replace("https:", "http:"),
			status: 308,
		});
		assert.equal(redirected.headers.get("location"), origin + endpoint + "?v=artifact");
		await request(endpoint, { base: paymentOrigin, status: 421 });
	}

	const webhook = await request("/api/webhooks/payments", {
		base: paymentOrigin,
		method: "POST",
		headers: { "stripe-signature": "t=0,v1=artifact-invalid-signature" },
		body: "{}",
		status: 400,
	});
	assert.equal(webhook.body, "Invalid request.");
	const ordinary404 = await request("/missing-public-page/nested", { status: 404 });
	assert.match(ordinary404.response.headers.get("content-type"), /text\/html/);
	assert.match(ordinary404.body, /noindex/);
	const organization = await request("/example.team", { status: 307 });
	assert.equal(
		new URL(organization.response.headers.get("location"), origin).href,
		origin + "/login",
	);
}

async function verifyAnalyticsPolicy() {
	const path = "/api/analytics/policy";
	for (const [headers, policy] of [
		[{ "cf-ipcountry": "US" }, [false, false, true]],
		[{ "cf-ipcountry": "DE" }, [true, false, false]],
		[{}, [true, false, false]],
		[{ "cf-ipcountry": "DE", cookie: "consent=true; consent_version=2" }, [true, false, true]],
		[{ "cf-ipcountry": "DE", cookie: "consent=true; consent_version=1" }, [true, false, false]],
		[{ "cf-ipcountry": "US", cookie: "consent=false" }, [false, false, false]],
		[{ "cf-ipcountry": "US", "sec-gpc": "1" }, [false, true, false]],
		[{ "cf-ipcountry": "US", dnt: "1" }, [false, true, false]],
	]) {
		const [requiresOptIn, privacySignal, analyticsAllowed] = policy;
		const edge = await request(path, { headers });
		const legacy = await request(path + "?contract=legacy", { headers });
		assert.deepEqual(JSON.parse(edge.body), { requiresOptIn, privacySignal, analyticsAllowed });
		assert.deepEqual(JSON.parse(edge.body), JSON.parse(legacy.body));
		assertDirectDataSecurity(edge.response, path);
		for (const { response } of [edge, legacy]) {
			assert.equal(response.headers.get("cache-control"), "private, no-store");
			assert.equal(response.headers.get("set-cookie"), null);
			for (const key of [
				"cookie",
				"cf-ipcountry",
				"x-vercel-ip-country",
				"sec-gpc",
				"dnt",
				"origin",
			])
				assert(response.headers.get("vary")?.toLowerCase().split(/,\s*/).includes(key));
		}
	}
	const sameOrigin = await request(path, { headers: { origin } });
	assert.equal(sameOrigin.response.headers.get("access-control-allow-origin"), origin);
	assert.equal(sameOrigin.response.headers.get("access-control-expose-headers"), "Content-Length");
	assert.equal(sameOrigin.response.headers.get("access-control-allow-credentials"), null);
	const foreignOrigin = await request(path, {
		headers: { origin: "https://foreign.example.test" },
	});
	assert.equal(foreignOrigin.response.headers.get("access-control-allow-origin"), null);
	await request(path, { method: "HEAD", status: 404 });
	await request(path, { method: "OPTIONS", status: 204 });
}

let memoryProbe;
try {
	await runtime.ready;
	memoryProbe = await openWorkerMemoryProbe(runtime, "website-artifact-smoke");
	await memoryProbe.measure("website.loaded", 64);
	// Locale cookies are deliberately present, but no authentication cookie is sent.
	// These anonymous routes return before any account/organization/database queries.
	const publicHeaders = { cookie: "NEXT_LOCALE=fr" };
	const [health, edgeHealth, login, asset, home, create, video] = await Promise.all([
		request("/api/health"),
		request("/health", { headers: publicHeaders }),
		request("/login"),
		request(`/_next/static/${staticFile.replaceAll(path.sep, "/")}`),
		requestDocument("/", { headers: publicHeaders }),
		requestDocument("/create?lang=es", { headers: publicHeaders }),
		request("/video", { status: 307 }),
	]);
	assert.deepEqual(JSON.parse(health.body), { status: "alive" });
	assert.ok(health.response.headers.get("x-request-id"));
	assert.equal(health.response.headers.get("cache-control"), "private, no-store");
	assert.equal((await request("/api/health", { method: "HEAD" })).body, "");
	assert.deepEqual(JSON.parse(edgeHealth.body), { status: "alive" });
	assert.equal(edgeHealth.response.headers.get("location"), null);
	assert.equal(edgeHealth.response.headers.get("cache-control"), "no-store");
	const localeHealth = await request("/de/health", { method: "HEAD" });
	assert.equal(localeHealth.response.headers.get("location"), null);
	assert.equal(localeHealth.body, "");
	assert.equal(home.response.headers.get("x-edge-cache"), "MISS");
	assert.equal(home.response.headers.get("cache-control"), "private, no-store");
	assert.match(login.response.headers.get("content-type"), /text\/html/);
	assert.match(login.response.headers.get("cache-control"), /private.*no-store/);
	assert.equal(login.response.headers.get("x-edge-cache"), null, "/login");
	assert.match(asset.response.headers.get("cache-control"), /immutable/);
	// Unlike /login and /api/health, these paths exercise OpenNext's compiled
	// Node proxy adapter and its request-header forwarding into next-intl.
	assert.match(home.body, /<html\b[^>]*\blang="en"/);
	const homepageGzipBytes = gzipSync(home.body).length;
	assert(
		homepageGzipBytes < 75 * 1024,
		`Homepage document exceeds 75 KiB gzip: ${homepageGzipBytes}`,
	);
	assert.match(create.body, /<html\b[^>]*\blang="es"/);
	for (const [endpoint, page] of Object.entries({ "/": home, "/create?lang=es": create })) {
		assert.match(page.response.headers.get("content-type"), /text\/html/);
		assert.match(page.response.headers.get("content-security-policy") ?? "", /default-src 'self'/);
		assert.equal(page.response.headers.get("x-robots-tag"), null, endpoint);
		assert.match(
			page.body,
			/<meta\b(?=[^>]*\bname="robots")(?=[^>]*\bcontent="index,\s*follow")[^>]*>/,
			`${endpoint}: public indexing metadata`,
		);
	}
	await verifyDynamicDocuments(publicHeaders);
	// Workers Assets returns the full file for a Range request without the sample handler.
	const { assets: assetPolicy } = JSON.parse(
		await readFile(path.join(app, "wrangler.jsonc"), "utf8"),
	);
	const clips = assetPolicy.run_worker_first.filter((p) => p.startsWith("/videos/"));
	assert.equal(clips.length, 7);
	for (const clip of clips) {
		const raw = await readFile(path.join(assets, clip));
		const start = raw.byteLength - 32;
		const response = await artifactFetch(clip, { headers: { range: "bytes=-32" } });
		assert.equal(response.status, 206, clip);
		assert.equal(
			response.headers.get("content-range"),
			"bytes " + start + "-" + (raw.byteLength - 1) + "/" + raw.byteLength,
			clip,
		);
		assert.equal(response.headers.get("content-length"), "32", clip);
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), raw.subarray(start), clip);
	}

	// Inspect the original response: following redirects could hide a lost auth
	// boundary or the private route's proxy headers behind a successful login page.
	const videoLocation = video.response.headers.get("location");
	assert(videoLocation, "Anonymous /video must redirect to login");
	assert.equal(new URL(videoLocation, origin).href, `${origin}/login`);
	assert.equal(video.response.headers.get("x-robots-tag"), "noindex, nofollow");
	// next-themes serializes a server function into browser JavaScript. Execute
	// the actual rendered script to catch bundler helpers escaping that function.
	const themeScript = [...login.body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
		.map((match) => match[1])
		.find((script) => script.includes("localStorage.getItem") && script.includes("colorScheme"));
	assert(themeScript, "Expected the inline theme initializer");
	const classes = new Set(["light"]);
	const style = { colorScheme: "light" };
	runInNewContext(
		themeScript,
		{
			document: {
				documentElement: {
					classList: {
						remove: (...values) => values.forEach((value) => classes.delete(value)),
						add: (...values) => values.forEach((value) => classes.add(value)),
					},
					style,
				},
			},
			localStorage: { getItem: () => "dark" },
			window: { matchMedia: () => ({ matches: false }) },
		},
		{ timeout: 1000 },
	);
	assert.deepEqual([...classes], ["dark"]);
	assert.equal(style.colorScheme, "dark");
	// Exercise the real outer Worker callback route, signatures and conditional
	// database imports; these probes never submit generation or moderation work.
	for (const endpoint of ["/api/webhooks/ai/kie", "/api/webhooks/moderation/seeapi-image"]) {
		const rejected = await request(endpoint, { method: "POST", body: "{}", status: 401 });
		assert.equal(JSON.parse(rejected.body).code, "WEBHOOK_VERIFICATION_FAILED");
		assert.equal(rejected.response.headers.get("cache-control"), "no-store");
	}
	for (const endpoint of ["/api/ai/stream", "/api/rpc/ai/stream"])
		await request(endpoint, { method: "POST", body: "{}", status: 404 });
	await memoryProbe.measure("website.public-retained", 112, { retained: true });
	await verifyPublicMetadata();
	await verifyAnalyticsPolicy();
	await verifyEditorRoutes();
	if (checkDatabase) {
		const checks = await Promise.all(
			Array.from({ length: 3 }, () => request("/api/media/guest-capability")),
		);
		for (const result of checks) {
			const data = JSON.parse(result.body);
			assert.deepEqual(Object.keys(data).sort(), [
				"disabledProducts",
				"enabled",
				"reason",
				"version",
			]);
			assert.equal(data.enabled, false);
			assert.equal(result.response.headers.has("set-cookie"), false);
		}
		const signIn = await request("/api/auth/sign-in/anonymous", {
			status: 404,
			method: "POST",
			headers: { origin, "content-type": "application/json" },
			body: "{}",
		});
		assert.equal(signIn.response.headers.has("set-cookie"), false);
		const missingAttempt = "artifact-smoke-missing-attempt";
		const kie = new URL("/api/webhooks/ai/kie", origin);
		kie.searchParams.set("attempt", missingAttempt);
		kie.searchParams.set(
			"token",
			createHmac("sha256", callbackSecret)
				.update(`kie-completion:v2:${missingAttempt}:`)
				.digest("base64url"),
		);
		const missingAsset = "artifact-smoke-missing-asset";
		const submission = "artifact-smoke-missing-submission";
		const seeapi = new URL("/api/webhooks/moderation/seeapi-image", origin);
		seeapi.searchParams.set("asset", missingAsset);
		seeapi.searchParams.set("generation", "1");
		seeapi.searchParams.set("submission", submission);
		seeapi.searchParams.set(
			"token",
			createHmac("sha256", callbackSecret)
				.update(JSON.stringify(["ezpic:image-moderation-callback:v1", missingAsset, 1, submission]))
				.digest("base64url"),
		);
		const timestamp = String(Math.floor(Date.now() / 1000));
		const rawBody = '{ "taskId": "ignored", "verdict": "ALLOW", "detail": "原始字节" }';
		const unknownCallbacks = await Promise.all([
			request(kie.pathname + kie.search, {
				method: "POST",
				status: 400,
				body: JSON.stringify({ data: { taskId: "artifact-missing-provider-task" } }),
			}),
			request(seeapi.pathname + seeapi.search, {
				method: "POST",
				status: 400,
				body: rawBody,
				headers: {
					"X-SEEAPI-Timestamp": timestamp,
					"X-SEEAPI-Signing-Key": "whkey_artifact",
					"X-SEEAPI-Signature": `v1=${createHmac("sha256", seeapiKey).update(`${timestamp}.${rawBody}`).digest("hex")}`,
				},
			}),
		]);
		for (const result of unknownCallbacks) {
			assert.equal(JSON.parse(result.body).code, "WEBHOOK_INVALID");
			assert.equal(result.response.headers.get("cache-control"), "no-store");
		}
	}
	assert.deepEqual(blockedOutboundOrigins, [], "Artifact probes must not request external HTTP");
	process.stdout.write(
		JSON.stringify({
			artifact: "dist/worker/cloudflare-worker.js",
			startedInWorkerd: true,
			liveness: true,
			dynamicLoginPage: true,
			publicProxyLocales: true,
			publicIndexingHeaders: true,
			anonymousEditorDocuments: 72,
			editorHttpGuards: true,
			anonymousVideoLoginRedirect: true,
			privateVideoNoindex: true,
			externalHttpRequests: blockedOutboundOrigins.length,
			inlineThemeInitialization: true,
			staticAssetCaching: true,
			publicMetadataAndOriginChecks: true,
			analyticsPolicyParity: true,
			concurrentLocalPostgresQueries: checkDatabase,
			imageCallbackSignatureRejection: true,
			localIsolateMemoryBudget: true,
			imageCallbackUnknownIdentityPostgresChecks: checkDatabase,
			liveCloudflareVerified: false,
		}) + "\n",
	);
} finally {
	memoryProbe?.close();
	await runtime.dispose();
	process.stdout.write("Website artifact workerd runtime disposed\n");
}
