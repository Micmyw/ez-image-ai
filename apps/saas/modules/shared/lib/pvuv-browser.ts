import {
	growthExperimentVariant,
	HOMEPAGE_HEADLINE_EXPERIMENT,
} from "@repo/config/growth-experiments";
import { analyticsPageLocation } from "@repo/utils/lib/analytics-page";
import { analyticsCookieValue } from "@repo/utils/lib/analytics-policy";
import {
	hasGrowthAnalyticsConsent,
	readGrowthAnalyticsSessionHash,
} from "@repo/utils/lib/growth-analytics-cookie";
import { PVUV_ORIGIN, PVUV_SITE } from "@repo/utils/lib/pvuv";

import { STUDIO_MUG_EXAMPLE } from "../../landing/lib/quick-start-ideas";
import { ANIMAL_PATH, isAnimalChoice } from "../../portrait-trends/lib/paths";
import { isPublicAnalyticsLanding } from "./public-analytics-landing";

const collector = "https://in.pvuv.ai";
const ingest = collector + "/in";
const pageEvents = new Set(["pageview", "page_pulse", "page_leave", "identify"]);
const publicQueryKeys = new Set([
	"lang",
	"mode",
	"model",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"gclid",
	"fbclid",
	"msclkid",
]);
export const PVUV_READY_EVENT = "ezpic:pvuv-ready";
export const PVUV_HEADLINE_STORAGE = "pvuv.exp." + HOMEPAGE_HEADLINE_EXPERIMENT;
type Browser = Window & {
	pvuv?: (command: string, value: string, props?: Record<string, string>) => void;
};
type State = {
	allowed: boolean;
	since: number;
	userId?: string;
	identified?: string;
	loaded: boolean;
	script?: HTMLScriptElement;
	lastExposure?: string;
	lastAnimalPage?: string;
};
const documents = new WeakMap<Browser, State>();

export function homepageHeadlineQuery(params: URLSearchParams) {
	for (const [key, value] of params) {
		if (!publicQueryKeys.has(key) || (key === "mode" && value !== "image")) return false;
	}
	return true;
}

function isImageHomepage(value: unknown) {
	if (!publicPage(value)) return false;
	const url = new URL(value as string);
	return url.pathname === "/" && homepageHeadlineQuery(url.searchParams);
}

/** Both arms report only after the assigned heading is visible and the site's SDK is ready. */
export function recordPvuvHeadlineExposure(browser: Browser, hash: string, variant: string) {
	const state = documents.get(browser);
	if (
		!state?.allowed ||
		!state.loaded ||
		!browser.pvuv ||
		!hasGrowthAnalyticsConsent(browser.document.cookie) ||
		readGrowthAnalyticsSessionHash(browser.document.cookie) !== hash ||
		growthExperimentVariant(HOMEPAGE_HEADLINE_EXPERIMENT, hash) !== variant ||
		!isImageHomepage(browser.location.href)
	)
		return;
	const marker = [hash, variant, new Date().toISOString().slice(0, 10)].join("|");
	if (state.lastExposure === marker) return;
	try {
		if (browser.localStorage.getItem(PVUV_HEADLINE_STORAGE) === marker) return;
	} catch {
		/* The in-memory marker also works with storage disabled. */
	}
	browser.pvuv("event", "exposure", { experiment: HOMEPAGE_HEADLINE_EXPERIMENT, variant });
	state.lastExposure = marker;
	try {
		browser.localStorage.setItem(PVUV_HEADLINE_STORAGE, marker);
	} catch {
		/* Optional storage. */
	}
}

function publicPage(value: unknown) {
	if (typeof value !== "string") return null;
	try {
		const url = new URL(value);
		const path = url.pathname.replace(/\/$/, "") || "/";
		if (
			url.origin !== PVUV_ORIGIN ||
			url.username ||
			url.password ||
			url.hash ||
			!isPublicAnalyticsLanding(url)
		)
			return null;
		for (const [key, value] of url.searchParams) {
			if (path === "/image-to-image" && key === "example" && value === STUDIO_MUG_EXAMPLE) continue;
			if (
				path === ANIMAL_PATH &&
				key === "look" &&
				url.searchParams.getAll(key).length === 1 &&
				isAnimalChoice(value)
			)
				continue;
			if (!publicQueryKeys.has(key)) return null;
		}
		// Campaign sanitization also applies to newer landing pages outside the legacy GA4 list.
		const clean = new URL(analyticsPageLocation(new URL("/" + url.search, PVUV_ORIGIN)));
		clean.pathname = path;
		return clean.href;
	} catch {
		return null;
	}
}

function originOnly(value: unknown) {
	if (typeof value !== "string") return undefined;
	try {
		const url = new URL(value);
		return ["http:", "https:"].includes(url.protocol) ? url.origin + "/" : undefined;
	} catch {
		return undefined;
	}
}

function numbers(value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return Object.fromEntries(
		Object.entries(value).filter(
			([key, n]) => /^(?:x\d+|lcp|cls|inp|ttfb|fcp)$/.test(key) && Number.isFinite(n),
		),
	);
}

// f.js batches full URLs, click labels and error messages, including on SPA navigation.
// Only public visits, numeric measurements and the two public headline variants leave the browser.
function safeBody(browser: Browser, state: State, body: unknown) {
	if (
		!state.allowed ||
		!hasGrowthAnalyticsConsent(browser.document.cookie) ||
		typeof body !== "string"
	)
		return null;
	try {
		const parsed: unknown = JSON.parse(body);
		const events = (Array.isArray(parsed) ? parsed : [parsed]).flatMap((event) => {
			if (!event || event.s !== PVUV_SITE || !Number.isFinite(event.ts) || event.ts < state.since)
				return [];
			const url = publicPage(event.u);
			// The SDK reports every SPA query change. A new animal choice, including
			// switching back to Surprise, is still part of the same public visit.
			const animalView = event.e === "pageview" && url && new URL(url).pathname === ANIMAL_PATH;
			if (event.e === "pageview" && !animalView) state.lastAnimalPage = undefined;
			if (!url || (event.e === "identify" && (!state.userId || event.uid !== state.userId)))
				return [];
			const hash = readGrowthAnalyticsSessionHash(browser.document.cookie);
			const exposure =
				event.e === "exposure" &&
				hash &&
				isImageHomepage(event.u) &&
				event.p?.experiment === HOMEPAGE_HEADLINE_EXPERIMENT &&
				event.p.variant === growthExperimentVariant(HOMEPAGE_HEADLINE_EXPERIMENT, hash);
			// A real homepage exposure can flush after the visitor opens a private result.
			if (!exposure && (!pageEvents.has(event.e) || !publicPage(browser.location.href))) return [];
			if (animalView) {
				if (state.lastAnimalPage === url) return [];
				state.lastAnimalPage = url;
			}
			// Use the same campaign-value sanitizer as the site's GA4 integration for first touch.
			const first = new URL("/", PVUV_ORIGIN);
			for (const [key, field] of [
				["s", "utm_source"],
				["m", "utm_medium"],
				["c", "utm_campaign"],
			] as const)
				if (typeof event.ft?.[key] === "string") first.searchParams.set(field, event.ft[key]);
			const campaign = new URL(analyticsPageLocation(first)).searchParams;
			const metrics = Object.fromEntries(
				["sw", "sh", "hi", "hp", "cl", "d", "sd", "er", "rg", "dc"]
					.filter((key) => Number.isFinite(event[key]))
					.map((key) => [key, event[key]]),
			);
			return [
				{
					...metrics,
					s: PVUV_SITE,
					e: event.e,
					...(exposure
						? { p: { experiment: HOMEPAGE_HEADLINE_EXPERIMENT, variant: event.p.variant } }
						: {}),
					u: url,
					ts: event.ts,
					r: originOnly(event.r),
					vid: /^(?:cl-)?[a-f0-9-]{36}$/i.test(event.vid) ? event.vid : undefined,
					sid: /^[a-f0-9-]{36}$/i.test(event.sid) ? event.sid : undefined,
					uid: event.uid === state.userId ? state.userId : undefined,
					lang: /^[a-z0-9-]{1,35}$/i.test(event.lang ?? "") ? event.lang : undefined,
					x: numbers(event.x),
					wv: numbers(event.wv),
					ft: event.ft
						? {
								s: campaign.get("utm_source") ?? undefined,
								m: campaign.get("utm_medium") ?? undefined,
								c: campaign.get("utm_campaign") ?? undefined,
								r: originOnly(event.ft.r),
							}
						: undefined,
				},
			];
		});
		return events.length ? JSON.stringify(events.length === 1 ? events[0] : events) : null;
	} catch {
		return null;
	}
}

function guardCollector(browser: Browser, state: State) {
	function collectorTarget(input: RequestInfo | URL) {
		const raw = typeof input === "string" ? input : "url" in input ? input.url : input.href;
		try {
			const url = new URL(raw, browser.location.href);
			return url.origin === collector ? url.href : null;
		} catch {
			return null;
		}
	}
	const originalFetch = browser.fetch.bind(browser);
	browser.fetch = (input, init) => {
		const target = collectorTarget(input);
		if (!target) return originalFetch(input, init);
		const body = target === ingest && safeBody(browser, state, init?.body);
		return body
			? originalFetch(ingest, {
					method: "POST",
					headers: { "content-type": "text/plain" },
					body,
					keepalive: init?.keepalive,
					credentials: "omit",
					redirect: "error",
					referrerPolicy: "no-referrer",
				})
			: Promise.resolve(new Response(null, { status: 204 }));
	};
	const sendBeacon = browser.navigator.sendBeacon?.bind(browser.navigator);
	if (sendBeacon)
		browser.navigator.sendBeacon = (url, data) => {
			const target = collectorTarget(url);
			if (!target) return sendBeacon(url, data);
			const body = target === ingest && safeBody(browser, state, data);
			return body ? sendBeacon(ingest, body) : true;
		};
}

export function updatePvuvBrowser(browser: Browser, allowed: boolean, userId?: string) {
	if (browser.location.origin !== PVUV_ORIGIN) return;
	let state = documents.get(browser);
	if (!state) {
		state = { allowed: false, since: 0, loaded: false };
		documents.set(browser, state);
	}
	const permitted = allowed && hasGrowthAnalyticsConsent(browser.document.cookie);
	const newlyAllowed = !state.allowed && permitted;
	if (newlyAllowed) state.since = Date.now();
	state.allowed = permitted;
	state.userId = userId && /^[a-zA-Z0-9_-]{1,128}$/.test(userId) ? userId : undefined;
	if (!permitted) {
		state.lastExposure = undefined;
		state.lastAnimalPage = undefined;
		state.identified = undefined;
		if (state.loaded) browser.pvuv?.("consent", "denied");
		return;
	}
	if (!publicPage(browser.location.href)) return;
	if (!state.script) {
		guardCollector(browser, state);
		const script = browser.document.createElement("script");
		state.script = script;
		script.async = true;
		script.fetchPriority = "low";
		script.src = "https://www.pvuv.ai/f.js";
		script.dataset.site = PVUV_SITE;
		script.dataset.api = collector;
		script.dataset.spa = "true";
		script.dataset.sensors = "off";
		script.dataset.downloads = "off";
		script.dataset.exitIntent = "off";
		script.dataset.exclude = "/admin,/admin/*,/auth/*,/api/*,/settings/*,/edits/*,/*/settings/*";
		const current = state;
		script.onload = () => {
			current.loaded = true;
			updatePvuvBrowser(browser, current.allowed, current.userId);
			if (current.allowed) browser.dispatchEvent(new Event(PVUV_READY_EVENT));
		};
		browser.document.head.appendChild(script);
	}
	if (!state.loaded) return;
	if (analyticsCookieValue(browser.document.cookie, "consent") === "true")
		browser.pvuv?.("consent", "granted");
	if (state.userId && state.identified !== state.userId) browser.pvuv?.("identify", state.userId);
	state.identified = state.userId;
	if (newlyAllowed) browser.dispatchEvent(new Event(PVUV_READY_EVENT));
}
