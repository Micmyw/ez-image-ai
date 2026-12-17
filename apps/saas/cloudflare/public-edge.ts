import { config as i18nConfig, isLocale, type Locale } from "@repo/i18n/config";
import { hasBetterAuthCookie } from "@repo/utils/auth-cookie";
import { ANALYTICS_CONSENT_VERSION } from "@repo/utils/lib/analytics-policy";
import { parseCookie } from "next/dist/compiled/@edge-runtime/cookies";
import { getBotType } from "next/dist/shared/lib/router/utils/is-bot";

import { SHOWCASE_ITEMS } from "../modules/landing/lib/showcase-items";
import type { PublicMetadataAssets } from "./public-metadata";
import { documentHeaders, editorDocumentPath } from "./public-metadata-paths.mjs";
import type { WorkerExecutionContext } from "./request-scope";

type DocumentPath = "/" | "/create";

const navigationHeaders = [
	"rsc",
	"next-router-state-tree",
	"next-router-prefetch",
	"next-router-segment-prefetch",
	"next-url",
];
const documentBypassHeaders = [
	"if-match",
	"if-none-match",
	"if-range",
	"if-unmodified-since",
	"content-security-policy",
	"content-security-policy-report-only",
	"x-matched-path",
	"x-now-route-matches",
];
const documentInternalHeader =
	/^(?:next-|x-next-|x-nextjs-|x-middleware-|x-opennext-|x-prerender-|x-invoke-)/;
const serverFetchBypassHeaders = [
	"cookie",
	"origin",
	"sec-fetch-dest",
	"sec-fetch-site",
	"sec-fetch-user",
	"purpose",
	"sec-purpose",
	"x-requested-with",
];
// The trial browser ID is consumed only by APIs. It cannot select HTML or
// start a session. ASSETS receives no cookies, including this identifier.
const privateDocumentCookie =
	/(?:^|[;,])\s*(?:__prerender_bypass|__next_preview_data|next-instant-navigation-testing)\s*(?:=|;|$)/;
const versionId = /^[\w-]{1,128}$/;
// Attribution reads the browser URL. These fields do not change editor HTML
// and must never be forwarded to the static asset or interpolated into it.
const campaignKey =
	/^(?:utm_(?:source|medium|campaign|term|content)|ref|gclid|fbclid|msclkid|gbraid|wbraid|gad_source|gad_campaignid|srsltid)$/;
const showcaseKeys = new Set<string>(SHOWCASE_ITEMS.map(({ key }) => key));
const localeAlternates = Object.keys(i18nConfig.locales)
	.map((locale) => locale.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
	.join("|");
const healthPath = new RegExp(`^/(?:${localeAlternates})/health$`);
const sessionCookieNames = new Set([
	"better-auth.session_token",
	"__Secure-better-auth.session_token",
]);

interface DocumentOptions {
	version?: string;
	assets?: PublicMetadataAssets;
	timeoutMs?: number;
	url?: URL;
}

const fallbackCopy: Record<Locale, { body: string; retry: string; create: string }> = {
	en: {
		body: "The page is taking longer than usual. You can retry or open the editor.",
		retry: "Retry",
		create: "Open the editor",
	},
	de: {
		body: "Die Seite braucht gerade länger als gewöhnlich. Sie können es erneut versuchen oder den Editor öffnen.",
		retry: "Erneut versuchen",
		create: "Editor öffnen",
	},
	es: {
		body: "La página está tardando más de lo habitual. Puede reintentar o abrir el editor.",
		retry: "Reintentar",
		create: "Abrir el editor",
	},
	fr: {
		body: "La page prend plus de temps que d'habitude. Vous pouvez réessayer ou ouvrir l'éditeur.",
		retry: "Réessayer",
		create: "Ouvrir l'éditeur",
	},
};

/** Liveness only. Same JSON contract as `/api/health`, without a session lookup. */
export function publicHealthResponse(
	request: Request,
	path = new URL(request.url).pathname,
): Response | null {
	if (request.method !== "GET" && request.method !== "HEAD") return null;
	const pathname = normalizePath(path);
	if (pathname !== "/health" && !healthPath.test(pathname)) return null;
	const body = JSON.stringify({ status: "alive" });
	const headers = new Headers({
		"cache-control": "no-store",
		"cdn-cache-control": "no-store",
		"content-type": "application/json",
		"x-content-type-options": "nosniff",
		"x-robots-tag": "noindex, nofollow",
	});
	return new Response(request.method === "HEAD" ? null : body, { status: 200, headers });
}

export async function serveAnonymousDocument(
	request: Request,
	executionContext: WorkerExecutionContext,
	render: (request: Request) => Promise<Response>,
	{ version, assets, timeoutMs = 8000, url = new URL(request.url) }: DocumentOptions,
): Promise<Response> {
	const variant = anonymousDocumentVariant(request, url);
	if (!variant) return render(request);

	// The deployed ASSETS binding is the origin of this version's HTML, including
	// on reload. Never populate a shared cache from a visitor's SSR response.
	if (assets && version && versionId.test(version)) {
		const document = await readBuiltDocument(variant, request.method, assets);
		if (document) return document;
	}

	// Only a missing build asset needs SSR. Keep the existing bounded wait and
	// cancel an unused stream so the owning request can release its database.
	const pending = render(request);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const rendered = await Promise.race([
			pending,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), timeoutMs);
			}),
		]);
		if (!rendered) {
			executionContext.waitUntil(
				pending.then((response) => response.body?.cancel()).catch(() => {}),
			);
			return degradedDocument(variant.path, variant.lang, request.method);
		}
		const headers = new Headers(rendered.headers);
		headers.set("cache-control", "private, no-store");
		headers.set("cdn-cache-control", "no-store");
		headers.set("x-edge-cache", "MISS");
		if (request.method === "HEAD") void rendered.body?.cancel().catch(() => {});
		return new Response(request.method === "HEAD" ? null : rendered.body, {
			status: rendered.status,
			statusText: rendered.statusText,
			headers,
		});
	} finally {
		clearTimeout(timer);
	}
}

function anonymousDocumentVariant(request: Request, url: URL) {
	if (request.method !== "GET" && request.method !== "HEAD") return null;
	const path = url.pathname;
	if (path !== "/" && path !== "/create") return null;
	if (request.headers.has("authorization") || request.headers.has("range")) return null;
	if (
		navigationHeaders.some((header) => request.headers.has(header)) ||
		url.searchParams.has("_rsc")
	)
		return null;
	const accept = request.headers.get("accept");
	if (
		accept &&
		!accept.includes("text/html") &&
		!accept.includes("application/xhtml+xml") &&
		!accept.includes("*/*")
	)
		return null;
	const cookie = request.headers.get("cookie") ?? "";
	if (bypassBuiltDocument(request.headers, cookie, accept, url.search)) return null;
	let lang: string | undefined;
	let example: string | undefined;
	for (const [key, value] of url.searchParams) {
		if (key === "lang" && lang === undefined) lang = value;
		else if (key === "example" && path === "/create" && !example && showcaseKeys.has(value))
			example = value;
		else if (!campaignKey.test(key)) return null;
	}
	const requested = lang ?? "en";
	if (!isLocale(requested)) return null;
	const consent = consentVariant(cookie);
	if (example && (requested !== "en" || consent !== "undecided")) return null;
	return {
		path,
		origin: url.origin,
		lang: requested,
		consent,
		example,
		// Next.js serves blocking metadata to HTML-limited crawlers.
		bot: getBotType(request.headers.get("user-agent") ?? "") ?? "browser",
	} as const;
}

async function readBuiltDocument(
	variant: NonNullable<ReturnType<typeof anonymousDocumentVariant>>,
	method: string,
	assets: PublicMetadataAssets,
) {
	try {
		const asset = await assets.fetch(
			new Request(new URL(editorDocumentPath(variant), variant.origin), { method }),
		);
		const headers = asset.headers;
		if (
			asset.status !== 200 ||
			headers.get("x-editor-origin") !== variant.origin ||
			headers.get("content-type")?.split(";")[0] !== "application/octet-stream" ||
			headers.has("set-cookie") ||
			headers.has("location") ||
			headers.has("content-range") ||
			!headers.get("content-security-policy")?.includes("default-src 'self'") ||
			headers.get("x-frame-options") !== "DENY" ||
			headers.get("x-content-type-options") !== "nosniff" ||
			(variant.origin.startsWith("https:") && !headers.has("strict-transport-security"))
		) {
			await asset.body?.cancel();
			return null;
		}
		const outgoing = new Headers({ "content-type": "text/html; charset=utf-8" });
		for (const name of documentHeaders) {
			const value = headers.get(name);
			if (value) outgoing.set(name, value);
		}
		outgoing.set("cache-control", "private, no-store");
		outgoing.set("cdn-cache-control", "no-store");
		outgoing.set("x-edge-cache", "STATIC");
		if (method === "HEAD") void asset.body?.cancel().catch(() => {});
		return new Response(method === "HEAD" ? null : asset.body, { headers: outgoing });
	} catch {
		// A missing asset cannot disable authorized server rendering.
		return null;
	}
}

function bypassBuiltDocument(
	headers: Headers,
	cookie: string,
	accept: string | null,
	search: string,
) {
	if (
		hasBetterAuthCookie(cookie) ||
		privateDocumentCookie.test(cookie) ||
		accept?.includes("text/x-component")
	)
		return true;
	if (documentBypassHeaders.some((header) => headers.has(header))) return true;
	for (const name of headers.keys()) if (documentInternalHeader.test(name)) return true;
	const mode = headers.get("sec-fetch-mode");
	// Node fetch sends "cors" even for a plain GET. Only reuse the bare public
	// page when there is no browser context, origin, cookie or query string.
	if (mode && mode !== "navigate") {
		return (
			mode !== "cors" ||
			search !== "" ||
			(accept !== "*/*" && accept !== "text/html") ||
			serverFetchBypassHeaders.some((header) => headers.has(header))
		);
	}
	const destination = headers.get("sec-fetch-dest");
	// A browser can prefetch the very same navigation. No validator is sent on
	// private, no-store HTML, so If-Modified-Since alone still gets a fresh 200.
	const purpose = `${headers.get("purpose") ?? ""},${headers.get("sec-purpose") ?? ""}`;
	return (
		Boolean(destination && destination !== "document") ||
		(/\b(?:prefetch|prerender)\b/i.test(purpose) &&
			(mode !== "navigate" || destination !== "document" || !accept?.includes("text/html")))
	);
}

export function hasSessionCookie(cookie: string): boolean {
	return cookie.split(";").some((part) => sessionCookieNames.has(part.split("=")[0]?.trim() ?? ""));
}

function consentVariant(cookie: string) {
	// Use the same parser as RootLayout's cookies(), including repeated or malformed values.
	const cookies = parseCookie(cookie);
	const consent = cookies.get("consent");
	const version = cookies.get("consent_version");
	if (consent === "true" && version === ANALYTICS_CONSENT_VERSION) return "accepted";
	if (consent === "false") return "declined";
	return "undecided";
}

function degradedDocument(path: DocumentPath, lang: Locale, method: string) {
	const copy = fallbackCopy[lang];
	const query = lang === "en" ? "" : `?lang=${lang}`;
	const alternateEditor = path === "/" ? "/create" : "/";
	const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>EzImageAI</title></head><body><main><h1>EzImageAI</h1><p>${copy.body}</p><p><a href="${path}${query}">${copy.retry}</a> · <a href="${alternateEditor}${query}">${copy.create}</a></p></main></body></html>`;
	const headers = new Headers({
		"cache-control": "private, no-store",
		"cdn-cache-control": "no-store",
		"content-type": "text/html; charset=utf-8",
		"x-content-type-options": "nosniff",
		"x-edge-cache": "DEGRADED",
		"x-robots-tag": "noindex, nofollow",
	});
	return new Response(method === "HEAD" ? null : html, { status: 200, headers });
}

function normalizePath(pathname: string) {
	if (pathname.length > 1 && pathname.endsWith("/")) return pathname.slice(0, -1);
	return pathname;
}
