import { randomBytes, randomUUID } from "node:crypto";

import { GUEST_UPLOAD_PATH } from "@repo/config/guest-trial";
import { getLogContext, logger, withLogContext } from "@repo/logs";
import { getRequestDefer } from "@repo/utils/request-lifecycle";
import { Hono, type Context, type Next } from "hono";
import { cors } from "hono/cors";
import { logger as honoLogger } from "hono/logger";
import type { StatusCode } from "hono/utils/http-status";

import type { ApiAppDependencies } from "./auth-http";
import { createFlowTiming, type FlowTiming } from "./modules/media/lib/flow-timing";
import { redactVideoAccessLog } from "./modules/video-v1/log-redaction";
import { handleProcedure } from "./orpc/handler";

// Both entry points share the entire HTTP boundary. Only route registration differs.
export function createApiTransport(
	scope: "application" | "editor",
	dependencies: Partial<ApiAppDependencies> = {},
) {
	return (
		new Hono<{ Variables: { mediaTiming?: FlowTiming } }>()
			.basePath("/api")
			// Correlation values are bounded and validated before entering structured logs.
			.use("*", async (c, next) => {
				const requestId = trustedRequestId(c.req.header("x-request-id")) ?? randomUUID();
				const traceId =
					trustedTraceId(c.req.header("traceparent")) ?? randomBytes(16).toString("hex");
				return await withLogContext(
					{
						requestId,
						traceId,
						deploymentVersion:
							process.env.DEPLOYMENT_VERSION ?? process.env.VERCEL_GIT_COMMIT_SHA ?? undefined,
					},
					async () => {
						const respond = async () => {
							await next();
							c.header("x-request-id", requestId);
							c.header("x-trace-id", traceId);
						};
						// Response-ready time includes authentication/serialization, not network delivery.
						const path = c.req.path;
						if (
							/^\/api\/(?:rpc\/media\/(?:getJob|submitGeneration|createQuote)|media\/(?:jobs\/[^/]+|quotes|generations\/submit))$/.test(
								path,
							)
						) {
							const timing = createFlowTiming({ requestId, groupUntil: "request.http" });
							c.set("mediaTiming", timing);
							await timing.measure("request.http", respond);
						} else await respond();
					},
				);
			})
			// Size is enforced on both declared and streamed bodies. Webhooks keep the reconstructed raw bytes.
			.use("*", boundedRequestBody)
			// Cloudflare already records each editor request. Keep failures, business
			// timings and audit records without two formatted logs per status read.
			.use(
				scope === "editor"
					? editorFailures
					: honoLogger((message, ...rest) => logger.log(redactVideoAccessLog(message), ...rest)),
			)
			// Cors middleware
			.use(
				cors({
					origin: (origin) => {
						const saasOrigin = resolveExplicitCorsOrigin(process.env.NEXT_PUBLIC_SAAS_URL);
						return origin === saasOrigin ? saasOrigin : null;
					},
					allowHeaders: ["Content-Type", "Authorization"],
					allowMethods: ["POST", "GET", "OPTIONS"],
					exposeHeaders: ["Content-Length"],
					maxAge: 600,
					credentials: false,
				}),
			)

			// Liveness uses the same correlation and CORS middleware in both runtimes.
			.get("/health", (c) => c.json({ status: "alive" }))
			.post("/media/guest-drafts/upload", async (c) => {
				const { uploadGuestReference } = await import("./modules/media/guest-upload");
				return uploadGuestReference(c.req.raw);
			})
			.post("/media/temporary-references", async (c) => {
				const { uploadTemporaryReference } =
					await import("./modules/media/temporary-reference-upload");
				return uploadTemporaryReference(c.req.raw);
			})
			// Only a reviewed draft can bootstrap an anonymous session.
			.on(["POST", "GET"], "/auth/sign-in/anonymous", (c) => c.notFound())
			.get("/auth/get-session", async (c, next) => {
				if (c.req.method !== "GET" || new URL(c.req.raw.url).pathname !== c.req.path) return next();
				// Better Auth owns cookie refresh, rate limiting and every session type.
				const { auth } = await import("@repo/auth");
				return auth.handler(c.req.raw);
			})
			.on(["POST", "GET"], "/auth/*", async (c) => {
				const { handleAuthRequest } = await import("./auth-http");
				return handleAuthRequest(c, dependencies.hasGuestLinkIntent);
			})
			.get("/ready", async (c) => (await import("./readiness")).readiness(c))
	);
}

async function editorFailures(c: Context, next: Next) {
	await next();
	if (c.res.status >= 400)
		logger.warn("editor.request.failed", { path: c.req.path, status: c.res.status });
}

export async function handleApiProcedure(c: Context, next: Next) {
	const { requestId, traceId } = getLogContext();
	const context = {
		headers: new Headers(c.req.raw.headers),
		responseHeaders: new Headers(),
		requestId,
		traceId,
		defer: getRequestDefer(),
		mediaTiming: c.get("mediaTiming") as FlowTiming | undefined,
	};

	const { matched, response } = await handleProcedure(c.req.raw, c.req.path, context);

	if (matched) {
		const outgoing = c.newResponse(response.body, response.status as StatusCode);
		for (const [name, value] of response.headers) outgoing.headers.append(name, value);
		for (const [name, value] of context.responseHeaders) outgoing.headers.append(name, value);
		return outgoing;
	}

	await next();
}

function resolveExplicitCorsOrigin(value: string | undefined): string | null {
	if (!value || value.trim() !== value) return null;
	try {
		const parsed = new URL(value);
		if (
			(parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
			parsed.username ||
			parsed.password ||
			parsed.pathname !== "/" ||
			parsed.search ||
			parsed.hash
		) {
			return null;
		}
		return parsed.origin;
	} catch {
		return null;
	}
}

const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;

function requestBodyLimit(path: string): number {
	if (/^\/api\/webhooks\/video-v1\/seeapi\/[^/]+$/.test(path)) return 256 * 1024;
	return DEFAULT_BODY_LIMIT_BYTES;
}

async function boundedRequestBody(context: Context, next: Next) {
	// These endpoints authorize the upload, then bound and validate the actual byte stream.
	if (
		context.req.method === "POST" &&
		(context.req.path === "/api/media/temporary-references" ||
			context.req.path === GUEST_UPLOAD_PATH)
	)
		return next();
	const request = context.req.raw;
	if (!request.body) return next();
	const maximumBytes = requestBodyLimit(context.req.path);
	const declaredBytes = Number(request.headers.get("content-length"));
	if (Number.isFinite(declaredBytes) && declaredBytes > maximumBytes) {
		return context.json({ code: "PAYLOAD_TOO_LARGE" }, 413);
	}

	const reader = Reflect.get(Object.getPrototypeOf(request.body), "getReader").call(
		request.body,
	) as ReadableStreamDefaultReader<Uint8Array> | undefined;
	if (!reader) return context.json({ code: "INVALID_REQUEST_BODY" }, 400);
	let bytes = 0;
	const chunks: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.byteLength;
		if (bytes > maximumBytes) {
			await reader.cancel().catch(() => {});
			return context.json({ code: "PAYLOAD_TOO_LARGE" }, 413);
		}
		chunks.push(value);
	}
	// Nearly all editor JSON fits one chunk. Reuse exactly its byte range.
	let body: Uint8Array<ArrayBuffer>;
	const first = chunks[0];
	if (chunks.length === 1 && first && first.buffer instanceof ArrayBuffer) {
		body = new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
	} else {
		body = new Uint8Array(bytes);
		let offset = 0;
		for (const chunk of chunks) {
			body.set(chunk, offset);
			offset += chunk.byteLength;
		}
	}
	context.req.raw = new Request(request.url, {
		method: request.method,
		headers: request.headers,
		signal: request.signal,
		body,
	});
	return next();
}

function trustedRequestId(value: string | undefined): string | null {
	return value && /^[A-Za-z0-9_-]{16,64}$/.test(value) ? value : null;
}

function trustedTraceId(value: string | undefined): string | null {
	if (!value) return null;
	const match = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i.exec(value);
	return match?.[1]?.toLowerCase() ?? null;
}
