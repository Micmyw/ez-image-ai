import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { pacificDate, shiftDate } from "../gsc/src/config.mjs";

const origin = "https://ezimageai.com";
const domain = "ezimageai.com";
const site = "rTVWLsSg";
const property = "sc-domain:ezimageai.com";
const clean = [{ dim: "verdict", op: "is", value: "clean" }];

export { clean, domain, mcp as pvuvClient, publishedPages, site };

export const starterEvents = [
	"starter_plan_viewed",
	"starter_plan_clicked",
	"starter_sign_in_requested",
	"starter_checkout_requested",
	"starter_checkout_redirected",
	"starter_checkout_failed",
];

export const portraitEvents = [
	"portrait_showcase_viewed",
	...["animal_twin", "front_row"].flatMap((tool) =>
		[
			"preview_selected",
			"clicked",
			"upload_clicked",
			"photo_selected",
			"sign_in_clicked",
			"generate_clicked",
		].map((step) => tool + "_" + step),
	),
	"front_row_confirm_clicked",
	"hungry_cat_clicked",
	"hungry_cat_reference_viewed",
	"hungry_cat_reference_selected",
	"hungry_cat_reference_error",
	"hungry_cat_reference_opened",
	"hungry_cat_tiktok_played",
	"hungry_cat_quality_selected",
	"hungry_cat_script_opened",
	"hungry_cat_storyboard_selected",
	"hungry_cat_captions_clicked",
	"hungry_cat_clock_clicked",
	"hungry_cat_upload_clicked",
	"hungry_cat_photo_selected",
	"hungry_cat_sign_in_clicked",
	"hungry_cat_generate_clicked",
	"hungry_cat_confirm_clicked",
];

function check(condition) {
	if (!condition) throw new Error("Invalid source response");
}

function number(value) {
	check(Number.isFinite(value) && value >= 0);
	return value;
}

async function request(url, options = {}) {
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const res = await fetch(url, {
				...options,
				redirect: "error",
				signal: AbortSignal.timeout(25000),
			});
			if (res.ok) return res;
			await res.body?.cancel();
			if (res.status !== 429 && res.status < 500) break;
		} catch {
			// A failed read can be repeated. Provider bodies, URLs and request headers stay out of logs.
		}
		if (attempt < 2) await delay(1000 * (attempt + 1));
	}
	throw new Error("Source unavailable");
}

async function publishedPages() {
	const xml = await (await request(origin + "/sitemap.xml")).text();
	const pages = new Set();
	for (const match of xml.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/g)) {
		const url = new URL(match[1].replaceAll("&amp;", "&"));
		if (url.origin === origin) pages.add(url.pathname + url.search);
	}
	check(pages.has("/"));
	return pages;
}

export function publicPage(value, pages) {
	if (typeof value !== "string" || !value) return null;
	try {
		const url = new URL(value, origin);
		if (url.origin !== origin || url.username || url.password) return null;
		const lang = url.searchParams.get("lang");
		const canonical = url.pathname + (["de", "es", "fr"].includes(lang) ? "?lang=" + lang : "");
		return pages.has(canonical) ? canonical : null;
	} catch {
		return null;
	}
}

function safeQuery(value) {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 150 &&
		!/@|https?:|www\.|[\p{Cc}]|\d[\s().-]*(?:\d[\s().-]*){7}|[\w-]{36,}/iu.test(value)
	);
}

export async function pvuvEventInventory(read, today) {
	const period = today + ".." + today;
	const payload = await read(period);
	if (payload.period !== undefined) {
		check(
			payload.period === period ||
				(payload.period?.start === today && payload.period?.end === today),
		);
	}
	const rows = payload.events ?? payload.rows;
	check(Array.isArray(rows) && rows.every((r) => typeof r?.name === "string"));
	const events = ["signup", "purchase", ...starterEvents, ...portraitEvents].flatMap((event) => {
		const candidates = rows.filter((r) => r.name === event);
		check(candidates.length <= 1);
		const row = candidates[0];
		if (!row) return [];
		const { events: count, visitors, server = null } = row;
		check(Number.isSafeInteger(count) && count >= 0);
		check(Number.isSafeInteger(visitors) && visitors >= 0 && visitors <= count);
		check(server === null || (Number.isSafeInteger(server) && server >= 0 && server <= count));
		return [{ event, count, visitors, server }];
	});
	return { date: today, coverage: "partial_utc_day", events };
}

async function readPvuvEventInventory(token, period) {
	const url = new URL(`https://api.pvuv.ai/v1/sites/${site}/event_inventory`);
	url.searchParams.set("period", period);
	const res = await request(url, { headers: { Authorization: "Bearer " + token } });
	return res.json();
}

function visibilityCounts(counts) {
	if (!Array.isArray(counts) || counts.length !== 2 || !counts.every(Number.isSafeInteger))
		return null;
	const [signupVisitors, visibleResultVisitors] = counts;
	if (visibleResultVisitors < 0 || visibleResultVisitors > signupVisitors) return null;
	return { signupVisitors, visibleResultVisitors };
}

function visibilityByDevice(split, total) {
	if (split?.dim !== "device" || !Array.isArray(split.rows)) return null;
	const devices = {};
	let signups = 0;
	let visible = 0;
	for (const row of split.rows) {
		const key = row?.key === "(unknown)" ? "unknown" : row?.key;
		const counts = visibilityCounts(row?.counts);
		if (!["mobile", "desktop", "tablet", "unknown"].includes(key) || devices[key] || !counts)
			return null;
		devices[key] = counts;
		signups += counts.signupVisitors;
		visible += counts.visibleResultVisitors;
	}
	return signups === total.signupVisitors && visible === total.visibleResultVisitors
		? devices
		: null;
}

// Observable same-visitor signal only. Missing visibility does not prove a failed job or sale.
async function readSignupResult24h(call, today) {
	// Release #95 enabled image_result_visible partway through Dec 11 UTC.
	// Exclude earlier signups and leave yesterday for the final day's 24h follow-up.
	const firstFullDay = "2026-12-12";
	const end = shiftDate(today, -2);
	if (end < firstFullDay) return null;
	const weekStart = shiftDate(today, -8);
	const start = weekStart < firstFullDay ? firstFullDay : weekStart;
	const period = start + ".." + end;
	const options = { mode: "ordered", window_days: 1, base: "all", traffic: "clean" };
	const events = ["signup", "image_result_visible"];
	const result = await call("get_funnel", {
		period,
		...options,
		breakdown: "device",
		steps: events.map((value) => ({ type: "event", value })),
	});
	check(
		result.clean_only === true &&
			(result.period === undefined ||
				result.period === period ||
				(result.period?.start === start && result.period?.end === end)) &&
			Object.entries(options).every(([key, value]) => result.options?.[key] === value) &&
			result.steps?.length === 2 &&
			result.steps.every((s, i) => s.type === "event" && s.value === events[i]),
	);
	const total = visibilityCounts(result.steps.map((s) => s.visitors));
	check(total && result.entered === total.signupVisitors);
	return {
		period: { start, end },
		mode: options.mode,
		base: options.base,
		traffic: options.traffic,
		windowHours: 24,
		...total,
		byDevice: visibilityByDevice(result.breakdown, total),
	};
}

export async function pvuvSnapshot(call, today, funnelId, pages, readInventory) {
	const { sites } = await call("list_sites", {});
	check(
		sites?.length === 1 &&
			sites[0].site_id === site &&
			sites[0].domains.includes(domain) &&
			sites[0].timezone === "UTC" &&
			funnelId,
	);
	const start = shiftDate(today, -6);
	const period = start + ".." + today;
	// A diagnostic inventory failure must not take down working traffic and funnel reports.
	const eventInventory = readInventory
		? await pvuvEventInventory(readInventory, today).catch(() => null)
		: null;
	const [overview, daily, entries, funnel, signupResult24h] = await Promise.all([
		call("get_overview", { period: today + ".." + today }),
		call("get_timeseries", { period, metric: "pv", interval: "day", filters: clean }),
		call("get_breakdown", { period, dimension: "entry_page", limit: 100, filters: clean }),
		call("get_funnel", { period, funnel_id: funnelId, traffic: "clean" }),
		readSignupResult24h(call, today).catch(() => null),
	]);
	check(overview.period?.start === today && overview.period?.end === today);
	check(daily.metric === "pv" && daily.interval === "day" && daily.points?.length === 7);
	check(entries.dim === "entry_page" && Array.isArray(entries.rows));
	check(
		funnel.options?.mode === "ordered" &&
			funnel.options?.window_days === 7 &&
			funnel.options?.traffic === "clean" &&
			funnel.steps?.length === 2 &&
			funnel.steps.every((s, i) => s.type === "event" && s.value === ["signup", "purchase"][i]),
	);
	return {
		site,
		domain,
		timezone: "UTC",
		period: { start, end: today },
		partialDay: today,
		eventInventory,
		signupResult24h,
		today: Object.fromEntries(
			["pv", "uv_clean", "clean_count", "suspect_count", "bot_count", "crawler_count"].map((k) => [
				k,
				number(overview[k]),
			]),
		),
		dailyCleanPageviews: daily.points.map((p, i) => {
			check(p.from === shiftDate(start, i) && p.to === p.from && typeof p.status === "string");
			return { date: p.from, status: p.status, pageviews: number(p.value) };
		}),
		topPublishedEntryPages: entries.rows.flatMap((r) => {
			const path = publicPage(r.key, pages);
			return path ? [{ path, cleanPageviews: number(r.pv_clean), visitors: number(r.uv) }] : [];
		}),
		funnel: {
			id: funnelId,
			mode: "ordered",
			conversionDays: 7,
			traffic: "clean",
			steps: funnel.steps.map((r) => ({ event: r.value, visitors: number(r.visitors) })),
		},
	};
}

function mcp(token) {
	return async (name, args) => {
		const res = await request("https://api.pvuv.ai/mcp", {
			method: "POST",
			headers: {
				Authorization: "Bearer " + token,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
		const envelope = await res.json();
		check(
			!envelope.error &&
				!envelope.result?.isError &&
				envelope.result?.content?.[0]?.type === "text",
		);
		return JSON.parse(envelope.result.content[0].text);
	};
}

async function googleSnapshot(accessToken, today, pages) {
	check(typeof accessToken === "string" && accessToken.length > 0);
	const headers = {
		Authorization: "Bearer " + accessToken,
		"Content-Type": "application/json",
	};
	const api = "https://www.googleapis.com/webmasters/v3/sites";
	const sites = await (await request(api, { headers })).json();
	const granted = sites.siteEntry?.filter((r) => r.permissionLevel !== "siteUnverifiedUser");
	check(
		granted?.length === 1 &&
			granted[0].siteUrl === property &&
			granted[0].permissionLevel === "siteRestrictedUser",
	);
	const end = shiftDate(today, -1);
	const query = async (dimensions, startDate, endDate) => {
		const data = await (
			await request(api + "/" + encodeURIComponent(property) + "/searchAnalytics/query", {
				method: "POST",
				headers,
				body: JSON.stringify({
					type: "web",
					dataState: "final",
					dimensions,
					startDate,
					endDate,
					rowLimit: 1000,
				}),
			})
		).json();
		check(
			Array.isArray(data.rows) ||
				(data.rows === undefined && typeof data.responseAggregationType === "string"),
		);
		return data.rows ?? [];
	};
	const daily = await query(["date"], shiftDate(end, -34), end);
	check(daily.length > 0);
	const dates = daily.map((r) => r.keys[0]).sort();
	const lastReportedDate = dates.at(-1);
	const start = shiftDate(lastReportedDate, -27);
	const rows = await query(["query", "page"], start, lastReportedDate);
	return {
		property,
		timezone: "America/Los_Angeles",
		type: "web",
		dataState: "final",
		period: { start, end: lastReportedDate },
		lastReportedDate,
		rowLimitReached: rows.length === 1000,
		daily: daily
			.filter((r) => r.keys[0] >= start)
			.map((r) => ({
				date: r.keys[0],
				impressions: number(r.impressions),
				clicks: number(r.clicks),
			})),
		queryPages: rows.flatMap((r) => {
			const path = publicPage(r.keys[1], pages);
			return path && safeQuery(r.keys[0])
				? [
						{
							query: r.keys[0],
							path,
							impressions: number(r.impressions),
							clicks: number(r.clicks),
							position: number(r.position),
						},
					]
				: [];
		}),
	};
}

async function bingSnapshot(key) {
	const siteUrl = origin + "/";
	const get = async (method, scoped = true) => {
		const url = new URL("https://ssl.bing.com/webmaster/api.svc/json/" + method);
		url.searchParams.set("apikey", key);
		if (scoped) url.searchParams.set("siteUrl", siteUrl);
		const data = await (await request(url)).json();
		check(Array.isArray(data.d));
		return data.d;
	};
	const sites = await get("GetUserSites", false);
	check(
		sites.length === 1 && new URL(sites[0].Url).href === siteUrl && sites[0].IsVerified === true,
	);
	const [traffic, queries] = await Promise.all([
		get("GetRankAndTrafficStats"),
		get("GetQueryStats"),
	]);
	const dateOf = (v) => {
		const match = /^\/Date\((\d+)(?:[+-]\d{4})?\)\/$/.exec(v);
		check(match);
		return new Date(Number(match[1])).toISOString().slice(0, 10);
	};
	check(traffic.length > 0);
	const daily = traffic
		.map((r) => ({
			date: dateOf(r.Date),
			impressions: number(r.Impressions),
			clicks: number(r.Clicks),
		}))
		.sort((a, b) => a.date.localeCompare(b.date));
	const lastReportedDate = daily.at(-1).date;
	const start = shiftDate(lastReportedDate, -27);
	return {
		siteUrl,
		source: "Bing Webmaster API",
		lastReportedDate,
		traffic: daily.filter((r) => r.date >= start),
		queryRows: queries
			.filter((r) => safeQuery(r.Query))
			.map((r) => ({
				date: dateOf(r.Date),
				query: r.Query,
				impressions: number(r.Impressions),
				clicks: number(r.Clicks),
			}))
			.filter((r) => r.date >= start),
	};
}

async function save(path, data) {
	await writeFile(path + ".tmp", JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
	await rename(path + ".tmp", path);
}

export async function refresh(dir, readers, now = new Date().toISOString()) {
	await mkdir(dir, { recursive: true });
	const statusPath = join(dir, "status.json");
	let previous = {};
	try {
		previous = JSON.parse(await readFile(statusPath, "utf8")).sources;
	} catch (err) {
		if (err.code !== "ENOENT") throw err;
	}
	const sources = {};
	for (const [name, reader] of Object.entries(readers)) {
		const lastSuccess = previous[name]?.lastSuccess ?? null;
		if (!reader) {
			sources[name] = { status: "awaiting_authorization", lastSuccess };
			continue;
		}
		let snapshot;
		try {
			snapshot = await reader();
		} catch {
			sources[name] = { status: "unavailable", lastSuccess };
			continue;
		}
		const path = join(dir, name + ".json");
		if (name === "pvuv") {
			const diagnostics = ["eventInventory", "signupResult24h"].filter((key) =>
				Object.hasOwn(snapshot, key),
			);
			let prior = {};
			if (diagnostics.some((key) => !snapshot[key])) {
				try {
					prior = JSON.parse(await readFile(path, "utf8")) ?? {};
				} catch {
					// A missing legacy diagnostic cannot prevent a fresh traffic snapshot.
				}
			}
			snapshot = { ...snapshot };
			for (const key of diagnostics) {
				const latest = snapshot[key];
				snapshot[key] = latest
					? { status: "ok", lastSuccess: now, latest }
					: {
							status: "unavailable",
							lastSuccess: prior[key]?.lastSuccess ?? null,
							latest: prior[key]?.latest ?? null,
						};
			}
		}
		await save(path, { fetchedAt: now, ...snapshot });
		sources[name] = { status: "ok", lastSuccess: now };
	}
	await save(statusPath, { checkedAt: now, runId: process.env.GITHUB_RUN_ID ?? null, sources });
	return sources;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	try {
		if (process.argv[2] === "--verify-private") {
			const response = await fetch("https://api.github.com/repos/Micmyw/ez-image-ai-growth-data", {
				redirect: "error",
				signal: AbortSignal.timeout(15000),
			});
			check(response.status === 404);
		} else if (process.argv[2] === "--check") {
			const { sources } = JSON.parse(await readFile(process.argv[3], "utf8"));
			const states = Object.values(sources).map((r) => r.status);
			check(states.includes("ok") && !states.includes("unavailable"));
		} else {
			const env = process.env;
			const today = new Date();
			let published;
			const pages = () => (published ??= publishedPages());
			await refresh(process.argv[2], {
				pvuv:
					env.EZPIC_PVUV_READ_TOKEN &&
					(() =>
						pages().then((p) =>
							pvuvSnapshot(
								mcp(env.EZPIC_PVUV_READ_TOKEN),
								today.toISOString().slice(0, 10),
								env.EZPIC_PVUV_FUNNEL_ID,
								p,
								(period) => readPvuvEventInventory(env.EZPIC_PVUV_READ_TOKEN, period),
							),
						)),
				gsc:
					env.EZPIC_GSC_PROVIDER &&
					(() =>
						pages().then((p) => googleSnapshot(env.EZPIC_GSC_ACCESS_TOKEN, pacificDate(today), p))),
				bing: env.EZPIC_BING_READER && (() => bingSnapshot(env.EZPIC_BING_READER)),
			});
		}
	} catch {
		console.error("Collection check failed. Inspect the private report store.");
		process.exitCode = 1;
	}
}
