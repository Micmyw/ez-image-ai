import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { text } from "node:stream/consumers";

/** Node fetch forces Sec-Fetch-Mode: cors, which deliberately bypasses built editor pages.
 * A plain HTTPS GET sends no browser metadata and never follows redirects. */
export async function verifyWebsiteRoute(url: URL) {
	const route = url.pathname;
	const health = route === "/health" || route === "/api/health";
	const response = await new Promise<IncomingMessage>((resolve, reject) => {
		get(
			url.href,
			{
				headers: {
					Accept: health ? "application/json" : "text/html",
					"Accept-Encoding": "identity",
					"Cache-Control": "no-cache",
					"User-Agent": "EzImageAI-DeployVerify/1.0",
				},
				signal: AbortSignal.timeout(30_000),
			},
			resolve,
		).on("error", reject);
	});
	if (response.statusCode !== 200) {
		response.destroy();
		throw new Error(`LIVE_HTTP_FAILED: ${route} ${response.statusCode}`);
	}
	const body = await text(response);
	if (health && !body.includes('"alive"')) throw new Error(`LIVE_HEALTH_BODY_FAILED: ${route}`);
	const { headers } = response;
	if (
		(route === "/" || route === "/create") &&
		(headers["x-edge-cache"] !== "STATIC" ||
			headers["set-cookie"] ||
			headers["cache-control"] !== "private, no-store" ||
			headers["content-type"]?.split(";")[0] !== "text/html" ||
			!body.includes('id="image-editor"'))
	)
		throw new Error(`LIVE_EDITOR_DOCUMENT_FAILED: ${route}`);
}
