import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { verifyWebsiteRoute } from "./verify-website-route";

// Exercise the real request headers and redirect behavior against loopback.
vi.mock("node:https", async () => import("node:http"));

const server = createServer();
let origin: string;

beforeAll(async () => {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No test address");
	origin = `http://127.0.0.1:${address.port}`;
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
});

const editor = '<section id="image-editor"></section>';
const documentHeaders = {
	"content-type": "text/html; charset=utf-8",
	"x-edge-cache": "STATIC",
	"cache-control": "private, no-store",
};

async function probe(route: string, body: string, headers = {}, status = 200) {
	let request: IncomingHttpHeaders | undefined;
	server.once("request", (req, res) => {
		request = req.headers;
		res.writeHead(status, headers).end(body);
	});
	await verifyWebsiteRoute(new URL(route, origin));
	return request;
}

it.each(["/", "/create"])("requests %s as an anonymous HTML document", async (route) => {
	const request = await probe(route, editor, documentHeaders);
	expect(request?.accept).toBe("text/html");
	expect(request?.["sec-fetch-mode"]).toBeUndefined();
	expect(request?.cookie).toBeUndefined();
	expect(request?.authorization).toBeUndefined();
});

it.each([
	[editor, { "x-edge-cache": "MISS" }],
	[editor, { "set-cookie": "test=unexpected" }],
	[editor, { "cache-control": "public" }],
	[editor, { "content-type": "application/json" }],
	["unavailable", {}],
] as const)("rejects an invalid editor response %#", async (body, headers) => {
	await expect(probe("/create", body, { ...documentHeaders, ...headers })).rejects.toThrow(
		"LIVE_EDITOR_DOCUMENT_FAILED",
	);
});

it("keeps dynamic docs, health checks and redirect rejection", async () => {
	await probe("/docs", "docs");
	await probe("/health", '{"status":"alive"}');
	await expect(probe("/api/health", "{}")).rejects.toThrow("LIVE_HEALTH_BODY_FAILED");
	await expect(probe("/", "", { location: "/login" }, 307)).rejects.toThrow("LIVE_HTTP_FAILED");
});
