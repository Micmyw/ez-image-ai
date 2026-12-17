import { describe, expect, it, vi } from "vitest";

import { publicHealthResponse, serveAnonymousDocument } from "./public-edge";
import type { WorkerExecutionContext } from "./request-scope";

function context() {
	const pending: Promise<unknown>[] = [];
	const execution: WorkerExecutionContext = {
		waitUntil(promise) {
			pending.push(promise);
		},
		passThroughOnException() {},
	};
	return { execution, flush: () => Promise.all(pending) };
}

function html(body = "rendered", extra?: Record<string, string>) {
	return new Response(body, { headers: { "content-type": "text/html", ...extra } });
}

describe("built anonymous editor documents", () => {
	const url = "https://ezimageai.com/create?lang=fr";
	function asset(extra: Record<string, string> = {}) {
		return new Response("static", {
			headers: {
				"x-editor-origin": "https://ezimageai.com",
				"content-type": "application/octet-stream",
				"content-security-policy": "default-src 'self'",
				"strict-transport-security": "max-age=60",
				"x-frame-options": "DENY",
				"x-content-type-options": "nosniff",
				"x-robots-tag": "noindex",
				"x-private": "internal-only",
				...extra,
			},
		});
	}

	it("streams a versioned asset with only allowlisted public headers, never forwarding browser credentials", async () => {
		const fetch = vi.fn(async (request: Request) => {
			expect(new URL(request.url).pathname).toBe(
				"/_editor-documents/create-fr-accepted-browser.bin",
			);
			expect([...request.headers]).toEqual([]);
			return asset();
		});
		const render = vi.fn(async () => html());
		const result = await serveAnonymousDocument(
			new Request(url, {
				headers: {
					cookie: "consent=true; consent_version=2; __Host-ezpic_guest=private-browser-id",
				},
			}),
			context().execution,
			render,
			{ version: "release", assets: { fetch } },
		);
		expect(await result.text()).toBe("static");
		expect(result.headers.get("x-edge-cache")).toBe("STATIC");
		expect(result.headers.get("cache-control")).toBe("private, no-store");
		for (const header of ["x-private", "x-robots-tag", "x-editor-origin", "set-cookie"])
			expect(result.headers.has(header)).toBe(false);
		expect(fetch).toHaveBeenCalledOnce();
		expect(render).not.toHaveBeenCalled();
	});

	it.each(["/", "/create"])("keeps campaign parameters in the browser only on %s", async (path) => {
		const query =
			"utm_source=search&utm_medium=cpc&utm_campaign=winter&utm_term=gift&utm_content=tile&ref=site&gclid=ad&fbclid=social&msclkid=paid&gbraid=g&wbraid=w&gad_source=1&gad_campaignid=c&srsltid=s";
		const request = new Request(`https://ezimageai.com${path}?${query}&lang=de`, {
			headers: { cookie: "consent=false" },
		});
		const fetch = vi.fn(async (_request: Request) => asset());
		const render = vi.fn(async () => html());
		const result = await serveAnonymousDocument(request, context().execution, render, {
			version: "release",
			assets: { fetch },
		});
		const name = path === "/" ? "home" : "create";
		expect(fetch.mock.calls[0]?.[0].url).toBe(
			`https://ezimageai.com/_editor-documents/${name}-de-declined-browser.bin`,
		);
		expect(request.url).toContain(query);
		expect(result.headers.has("location")).toBe(false);
		expect(await result.text()).toBe("static");
		expect(render).not.toHaveBeenCalled();
	});

	it.each(["/", "/create"])(
		"serves a real browser navigation prefetch of %s without forwarding visitor headers",
		async (path) => {
			const render = vi.fn(async () => html());
			const fetch = vi.fn(async (_request: Request) => asset());
			const headers = {
				"sec-fetch-mode": "navigate",
				"sec-fetch-dest": "document",
				"sec-purpose": "prefetch",
				accept: "text/html",
				"if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT",
			};
			const request = new Request(`https://ezimageai.com${path}?ref=test`, { headers });
			const options = { version: "release", assets: { fetch } };
			const result = await serveAnonymousDocument(request, context().execution, render, options);
			expect(result.status).toBe(200);
			expect(result.headers.get("cache-control")).toBe("private, no-store");
			expect(await result.text()).toBe("static");
			const internal = fetch.mock.calls[0]![0];
			expect([...internal.headers]).toEqual([]);
			expect(new URL(internal.url).search).toBe("");
			for (const [key, value] of [
				["cookie", "better-auth.session_token=user"],
				["rsc", "1"],
				["next-router-prefetch", "1"],
				["sec-fetch-dest", "empty"],
				["accept", "text/x-component, text/html"],
			] as const) {
				await serveAnonymousDocument(
					new Request(request, { headers: { ...headers, [key]: value } }),
					context().execution,
					render,
					options,
				);
			}
			expect(fetch).toHaveBeenCalledOnce();
			expect(render).toHaveBeenCalledTimes(5);
		},
	);

	it.each(["/", "/create"])("reuses anonymous HTML for bare server fetches of %s", async (path) => {
		const fetch = vi.fn(async (_request: Request) => asset());
		const render = vi.fn(async () => html("origin"));
		const options = { version: "release", assets: { fetch } };
		const get = (extra: Record<string, string>, search = "") =>
			serveAnonymousDocument(
				new Request(`https://ezimageai.com${path}${search}`, {
					headers: { "sec-fetch-mode": "cors", accept: "*/*", ...extra },
				}),
				context().execution,
				render,
				options,
			);
		const bare = await get({});
		expect(bare.headers.get("x-edge-cache")).toBe("STATIC");
		expect(bare.headers.get("cache-control")).toBe("private, no-store");
		expect(bare.headers.has("access-control-allow-origin")).toBe(false);
		expect(await bare.text()).toBe("static");
		expect(await (await get({ accept: "text/html", "user-agent": "Googlebot" })).text()).toBe(
			"static",
		);
		const base = path === "/" ? "home" : "create";
		expect(fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
			`/_editor-documents/${base}-en-undecided-browser.bin`,
			`/_editor-documents/${base}-en-undecided-dom.bin`,
		]);
		for (const [request] of fetch.mock.calls) expect([...request.headers]).toEqual([]);
		expect(render).not.toHaveBeenCalled();
		for (const name of [
			"origin",
			"cookie",
			"authorization",
			"range",
			"purpose",
			"sec-purpose",
			"sec-fetch-dest",
			"sec-fetch-site",
			"sec-fetch-user",
			"x-requested-with",
			"rsc",
			"next-router-prefetch",
		]) {
			expect(await (await get({ [name]: "present" })).text(), name).toBe("origin");
		}
		for (const query of ["?ref=link", "?lang=de", "?job=private", "?_rsc=1"])
			expect(await (await get({}, query)).text()).toBe("origin");
		for (const accept of ["text/x-component, */*", "application/json", "image/*, */*"])
			expect(await (await get({ accept })).text()).toBe("origin");
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("selects only the pre-rendered example and its own crawler variant", async () => {
		const fetch = vi.fn(async (_request: Request) => asset());
		const render = vi.fn(async () => html("origin"));
		const get = (query: string, cookie = "") =>
			serveAnonymousDocument(
				new Request("https://ezimageai.com" + query, {
					headers: { cookie, "user-agent": "Googlebot" },
				}),
				context().execution,
				render,
				{ version: "release", assets: { fetch } },
			);
		expect(await (await get("/create?example=origamiKoi&ref=card")).text()).toBe("static");
		expect(fetch.mock.calls[0]?.[0].url).toBe(
			"https://ezimageai.com/_editor-documents/create-en-undecided-dom-origamiKoi.bin",
		);
		for (const suffix of ["&lang=fr", "&job=private", "&example=cobalt", "&_rsc=1", "&mode=video"])
			expect(await (await get("/create?example=origamiKoi" + suffix)).text()).toBe("origin");
		for (const cookie of [
			"consent=true; consent_version=2",
			"consent=false",
			"better-auth.session_token=user",
		])
			expect(await (await get("/create?example=cobalt", cookie)).text()).toBe("origin");
		for (const path of [
			"/?example=cobalt",
			"/create?example=shared-watercolor",
			"/create?example=../home",
			"/create?example=constructor",
		])
			expect(await (await get(path)).text()).toBe("origin");
		expect(fetch).toHaveBeenCalledOnce();
	});

	it.each<Record<string, string>>([
		{ "x-editor-origin": "https://other.test" },
		{ "set-cookie": "private=a" },
		{ "content-type": "text/html" },
		{ "content-security-policy": "none" },
		{ "content-range": "bytes 0-5/7" },
		{ location: "/login" },
		{ "x-frame-options": "ALLOW" },
	])("discards incompatible assets before normal rendering %s", async (extra) => {
		const fetch = vi.fn(async () => asset(extra));
		const render = vi.fn(async () => html("rendered"));
		const result = await serveAnonymousDocument(new Request(url), context().execution, render, {
			version: "release",
			assets: { fetch },
		});
		expect(await result.text()).toBe("rendered");
		expect(fetch).toHaveBeenCalledOnce();
		expect(render).toHaveBeenCalledOnce();
	});
	it("falls back on asset failure, skipping asset access on private requests, bypass and unversioned releases", async () => {
		const fetch = vi.fn(async () => {
			throw new Error("assets unavailable");
		});
		const render = vi.fn(async () => html("rendered"));
		for (const [request, version] of [
			[new Request(url), "release"],
			[new Request(url), undefined],
			[new Request(url + "&job=123"), "release"],
			[new Request(url, { headers: { rsc: "1" } }), "release"],
			[new Request(url, { headers: { authorization: "Bearer secret" } }), "release"],
			[new Request(url, { headers: { cookie: "__next_preview_data=preview" } }), "release"],
		] as const) {
			const result = await serveAnonymousDocument(request, context().execution, render, {
				assets: { fetch },
				version,
			});
			expect(await result.text()).toBe("rendered");
		}
		expect(fetch).toHaveBeenCalledOnce();
	});

	it.each(["/", "/create"])(
		"passes private and non-document requests through untouched on %s",
		async (path) => {
			const url = `https://ezimageai.com${path}`;
			const queries = [
				"?job=private",
				"?videoJob=private",
				"?guestAsset=private",
				"?authDraft=private",
				"?mode=video",
				"?resume",
				"?utm_source=campaign&job=private",
				"?ref=site&authDraft=private",
				"?fbclid=ad&guestJob=private",
				"?utm_medium=social&mode=video",
				"?utm_content=tile&example=special",
				"?utm_job=private",
				"?utm_source=campaign&_rsc=router",
				"?lang=de&lang=es",
				"?lang=unknown",
				"?_rsc=app-router",
			];
			const requestHeaders: HeadersInit[] = [
				{ cookie: "NEXT_LOCALE=fr; better-auth.session_token=account" },
				{ cookie: "__Secure-better-auth.session_token=guest-session" },
				{ cookie: "consent=true; __Secure-better-auth-session_token=legacy" },
				{ cookie: "__Host-better-auth.session_token=guest-session" },
				{ cookie: "__Secure-better-auth.session_data.0=legacy" },
				{ cookie: "__Host-ezpic_guest=browser; __Secure-better-auth.session_token=guest" },
				{ cookie: "ezpic_guest=browser, better-auth.session_token=account" },
				{ cookie: "ezpic_guest=browser, __prerender_bypass=preview" },
				{ cookie: "__prerender_bypass=preview" },
				{ authorization: "Bearer example" },
				{ range: "bytes=0-100" },
				{ "if-none-match": '"etag"' },
				{ rsc: "1" },
				{ "next-router-state-tree": "[]" },
				{ "next-router-prefetch": "1" },
				{ "next-router-segment-prefetch": "/_tree" },
				{ "next-url": path },
				{ purpose: "prefetch" },
				{ "sec-purpose": "prefetch;prerender" },
				{ "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
				{ "x-matched-path": "/examples" },
				{ "x-middleware-set-cookie": "consent=false" },
				{ "x-opennext-initial-url": "/examples" },
				{ "content-security-policy": "script-src 'self'" },
				{ accept: "text/x-component, */*" },
				{ accept: "application/json" },
			];
			const requests = [
				new Request(url, { method: "POST" }),
				new Request(`${url}/`),
				new Request(`${url}.rsc`),
				...queries.map((query) => new Request(url + query)),
				...requestHeaders.map((headers) => new Request(url, { headers })),
				...requestHeaders.map((headers) => new Request(url + "?utm_campaign=winter", { headers })),
			];

			const fetch = vi.fn(async () => asset());
			const render = vi.fn(async (_request: Request) => html("origin"));
			for (const [index, request] of requests.entries()) {
				const bypassed = await serveAnonymousDocument(request, context().execution, render, {
					version: "release",
					assets: { fetch },
				});
				expect(
					bypassed.headers.get("x-edge-cache"),
					`${request.method} ${request.url} (${[...request.headers.keys()].join(", ")})`,
				).toBeNull();
				expect(render.mock.calls[index]?.[0]).toBe(request);
				expect(await bypassed.text()).toBe("origin");
			}
			expect(fetch).not.toHaveBeenCalled();
			expect(render).toHaveBeenCalledTimes(requests.length);
		},
	);

	it("selects the deployed document on reload, with Next consent and bot variants", async () => {
		const render = vi.fn(async () => html());
		const fetch = vi.fn(async (_request: Request) => asset());
		const get = async (cookie: string, userAgent = "Mozilla/5.0") => {
			const response = await serveAnonymousDocument(
				new Request("https://ezimageai.com/", {
					headers: { cookie, "user-agent": userAgent, "cache-control": "no-cache" },
				}),
				context().execution,
				render,
				{ version: "release", assets: { fetch } },
			);
			expect(await response.text()).toBe("static");
			return new URL(fetch.mock.calls.at(-1)![0].url).pathname;
		};
		expect(await get("consent=true; consent_version=1")).toContain("home-en-undecided-browser");
		expect(await get("consent=%E0%80; consent_version=2")).toContain("home-en-undecided-browser");
		expect(await get("consent=false")).toContain("home-en-declined-browser");
		expect(await get("consent=true; consent_version=2; consent=false")).toContain(
			"home-en-declined-browser",
		);
		expect(await get("consent=true; consent_version=2; NEXT_LOCALE=es")).toContain(
			"home-en-accepted-browser",
		);
		expect(await get("", "Googlebot/2.1")).toContain("-dom.");
		expect(await get("", "bingbot/2.0")).toContain("-html.");
		expect(await get("", "Twitterbot/1.0")).toContain("-html.");
		expect(render).not.toHaveBeenCalled();
	});

	it("never shares a live response and preserves private headers, errors and HEAD", async () => {
		const ctx = context();
		const get = (method: string, render: () => Promise<Response>) =>
			serveAnonymousDocument(new Request(url, { method }), ctx.execution, render, {
				version: "release",
			});
		for (const method of ["GET", "HEAD"]) {
			const response = await get(method, async () =>
				html("personalized", { "set-cookie": "cookie-issued=value", "x-robots-tag": "noindex" }),
			);
			expect(response.headers.get("set-cookie")).toBe("cookie-issued=value");
			expect(response.headers.get("x-robots-tag")).toBe("noindex");
			expect(response.headers.get("cache-control")).toBe("private, no-store");
			expect(await response.text()).toBe(method === "HEAD" ? "" : "personalized");
		}
		await expect(
			get("GET", async () => {
				throw new Error("render failed");
			}),
		).rejects.toThrow("render failed");
		expect(await ctx.flush()).toEqual([]);
	});

	it.each(["/", "/create"])(
		"cancels late SSR and offers a localized retry for %s",
		async (path) => {
			const ctx = context();
			let finish!: (response: Response) => void;
			const render = () =>
				new Promise<Response>((resolve) => {
					finish = resolve;
				});
			const timeout = await serveAnonymousDocument(
				new Request(`https://ezimageai.com${path}?lang=de`),
				ctx.execution,
				render,
				{ timeoutMs: 1 },
			);
			expect(timeout.headers.get("x-edge-cache")).toBe("DEGRADED");
			expect(timeout.headers.get("x-robots-tag")).toBe("noindex, nofollow");
			const body = await timeout.text();
			expect(body).toContain('<html lang="de">');
			expect(body).toContain(`href="${path}?lang=de">Erneut versuchen</a>`);
			const cancel = vi.fn();
			finish(new Response(new ReadableStream({ cancel })));
			await ctx.flush();
			expect(cancel).toHaveBeenCalledOnce();
		},
	);
});

describe("public edge health", () => {
	it("answers locale health checks with alive JSON and no redirect", async () => {
		for (const path of [
			"/health",
			"/health/",
			"/en/health",
			"/de/health",
			"/es/health",
			"/fr/health",
		]) {
			const response = publicHealthResponse(new Request(`https://ezimageai.com${path}`));
			expect(response?.status).toBe(200);
			expect(response?.headers.get("location")).toBeNull();
			expect(response?.headers.get("cache-control")).toBe("no-store");
			expect(await response?.json()).toEqual({ status: "alive" });
		}
		const head = publicHealthResponse(
			new Request("https://ezimageai.com/de/health", { method: "HEAD" }),
		);
		expect(head?.status).toBe(200);
		expect(await head?.text()).toBe("");
		expect(
			publicHealthResponse(new Request("https://ezimageai.com/health", { method: "POST" })),
		).toBeNull();
		expect(publicHealthResponse(new Request("https://ezimageai.com/healthz"))).toBeNull();
	});
});
