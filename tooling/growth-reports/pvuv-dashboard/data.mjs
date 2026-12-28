import { setTimeout as delay } from "node:timers/promises";

import { shiftDate } from "../../gsc/src/config.mjs";
import { clean, domain, portraitEvents, publishedPages, site, starterEvents } from "../collect.mjs";

const imageEvents = ["photo_example_selected", "image_result_visible", "result_version_selected"];
const events = [...imageEvents, ...starterEvents, ...portraitEvents, "signup", "purchase"];
const portraitEntries = [
	"homepage_popup",
	"desktop_menu",
	"mobile_menu",
	"sidebar",
	"footer",
	"related_tool",
];
const starterEntries = [
	"homepage_popup",
	"editor_offer",
	"homepage_pricing",
	"create_pricing",
	"pricing_page",
	"plan_picker",
];
const tikToks = ["tk_black", "tk_skit", "tk_original"];
const catReferences = ["ig_siamese", "ig_calico", "ig_ginger", ...tikToks];
const properties = {
	cat_display: { event: "hungry_cat_reference_viewed", values: catReferences },
	cat_select: { event: "hungry_cat_reference_selected", values: catReferences },
	cat_error: { event: "hungry_cat_reference_error", values: catReferences },
	cat_open: { event: "hungry_cat_reference_opened", values: catReferences },
	cat_play: { event: "hungry_cat_tiktok_played", values: tikToks },
	cat_quality: { event: "hungry_cat_quality_selected", values: ["768p", "2k"] },
	example: {
		event: "photo_example_selected",
		values: ["watercolor", "portrait_lighting", "product_background"],
	},
	entry: { event: "photo_example_selected", values: ["homepage", "image_to_image"] },
	version: { event: "result_version_selected", values: ["variation", "print"] },
	starter_entry: { event: "starter_plan_clicked", values: starterEntries },
	starter_view_entry: { event: "starter_plan_viewed", values: starterEntries },
	animal_twin_entry: {
		event: "animal_twin_clicked",
		values: [...portraitEntries, "quick_start", "image_tools"],
	},
	front_row_entry: { event: "front_row_clicked", values: [...portraitEntries, "video_templates"] },
	hungry_cat_entry: {
		event: "hungry_cat_clicked",
		values: [...portraitEntries.filter((entry) => entry !== "homepage_popup"), "video_templates"],
	},
};
const day = (date) => date.toISOString().slice(0, 10);
const pageStep = (value) => ({ type: "page", value });
const eventStep = (value) => ({ type: "event", value });
const step = (value) => (value.startsWith("/") ? pageStep(value) : eventStep(value));

function check(ok) {
	if (!ok) throw new Error("Unexpected PVUV report");
}
function count(n) {
	check(Number.isSafeInteger(n) && n >= 0);
	return n;
}
function optional(n) {
	return n == null ? null : count(n);
}
function ratio(n) {
	if (n == null) return null;
	check(Number.isFinite(n) && n >= 0 && n <= 1);
	return n;
}
function rows(values, read) {
	check(Array.isArray(values));
	return values.map(read).filter(Boolean);
}

export function periods(now, created) {
	const today = day(now);
	const yesterday = shiftDate(today, -1);
	return [7, 1, 0, 30].map((days) => {
		const end = days ? yesterday : today;
		const start = days ? shiftDate(today, -days) : today;
		const from = start < created && created <= end ? created : start;
		return {
			days,
			start: from,
			end,
			truncated: start <= created,
			compare: days > 0 && shiftDate(start, -days) > created,
		};
	});
}

// Public landing paths only. The video catalog and Image Pass may be absent from the sitemap.
export function publicPath(path, published) {
	if (typeof path !== "string" || !/^\/[a-z0-9/-]{0,150}$/.test(path) || path.includes("//"))
		return null;
	if (
		published.has(path) ||
		path === "/image-pass" ||
		path === "/try" ||
		/^\/video-templates(?:\/[a-z0-9-]{1,52})?$/.test(path)
	)
		return path;
	return null;
}
function safeSource(key) {
	if (typeof key !== "string" || key.length > 100) return null;
	return /^(?:\((?:direct|unknown|none)\)|[a-z0-9][a-z0-9._ -]{0,99})$/i.test(key) ? key : null;
}

export function inventory(data, period) {
	check(
		!data.period || data.period === period || data.period.start + ".." + data.period.end === period,
	);
	const selected = {};
	for (const r of data.events ?? data.rows) {
		check(typeof r?.name === "string");
		if (!events.includes(r.name)) continue;
		check(!selected[r.name] && count(r.visitors) <= count(r.events));
		selected[r.name] = { visitors: r.visitors, count: r.events };
	}
	return selected;
}

export function propertyDimensions(selected) {
	return Object.keys(properties).filter((key) => selected[properties[key].event]?.count);
}

function traffic(totals) {
	return { uv: count(totals.uv), pv: count(totals.pv) };
}

function overview(data, range) {
	check(data.period?.start === range.start && data.period?.end === range.end);
	const previous = data.previous;
	if (range.compare) {
		check(
			previous?.start === shiftDate(range.start, -range.days) &&
				previous.end === shiftDate(range.start, -1),
		);
	}
	return {
		...traffic(data),
		sessions: count(data.sessions),
		bounce: ratio(data.bounce_rate),
		duration: optional(data.visit_duration_ms),
		previous: range.compare ? traffic(previous) : null,
	};
}

function series(data, interval, range) {
	check(data.metric === "uv" && data.interval === interval);
	const points = rows(data.points, (p, i) => {
		if (p.status === "future") return null;
		check(["complete", "partial"].includes(p.status));
		if (interval === "day") check(p.from === shiftDate(range.start, i) && p.from === p.to);
		else check(p.label === String(i).padStart(2, "0") + ":00");
		return {
			label: interval === "day" ? p.from.slice(5).replace("-", "/") : p.label,
			pv: count(p.pv),
			uv: count(p.value),
			partial: p.status === "partial",
		};
	});
	check(points.length > 0);
	if (interval === "day") check(shiftDate(range.start, points.length - 1) === range.end);
	return points;
}

export function dimension(data, dim, published) {
	check(data.dim === dim && (!data.report || data.report.state === "ready"));
	return rows(data.rows, (r) => {
		if (dim === "page") {
			const path = publicPath(r.path, published);
			if (!path || r.hostname !== domain) return null;
			return {
				path,
				...traffic(r),
				sessions: count(r.sessions),
				time: optional(r.total_duration_ms),
			};
		}
		if (dim === "entry_page" || dim === "exit_page") {
			const path = publicPath(r.key, published);
			return path && { path, visits: count(r.sessions) };
		}
		if (dim.startsWith("prop:")) {
			if (!properties[dim.slice(5)].values.includes(r.key)) return null;
			return { key: r.key, visitors: count(r.uv), count: count(r.events) };
		}
		const key = safeSource(r.key);
		if (!key || (dim === "country" && !/^[A-Z]{2}$/.test(key))) return null;
		return { key, ...traffic(r) };
	});
}

function pair(n, m) {
	check(count(n) >= count(m));
	return { start: n, finish: m };
}

export function funnel(data, a, b, split, side = []) {
	const opts = data.options;
	check(
		opts?.traffic === "clean" &&
			opts.mode === "ordered" &&
			opts.base === "all" &&
			opts.window_days === null &&
			data.steps?.length === 2,
	);
	for (const [i, value] of [a, b].entries()) {
		const r = data.steps[i];
		check(
			r.value === value &&
				r.type === step(value).type &&
				!r.side &&
				!r.any?.length &&
				!Object.keys(r.props ?? {}).length,
		);
	}
	const totals = pair(data.steps[0].visitors, data.steps[1].visitors);
	const result = { ...totals };
	if (split) {
		check(data.breakdown?.dim === "source");
		result.sources = rows(data.breakdown.rows, (r) => {
			const key = safeSource(r.key);
			if (!key) return null;
			check(r.counts?.length === 2);
			return { key, ...pair(...r.counts) };
		});
	}
	if (side.length) {
		result.actions = {};
		for (const action of side) {
			const matches = data.side_steps.filter(
				(r) => r.type === "event" && r.value === action && r.side,
			);
			check(matches.length === 1 && count(matches[0].visitors) <= totals.start);
			result.actions[action] = matches[0].visitors;
		}
	}
	return result;
}

async function pool(items, work) {
	const queue = [...items.entries()];
	const output = [];
	await Promise.all(
		Array.from({ length: Math.min(items.length, 4) }, async () => {
			while (queue.length) {
				const [i, item] = queue.shift();
				try {
					output[i] = await work(item);
				} catch (error) {
					queue.length = 0;
					throw error;
				}
			}
		}),
	);
	return output;
}

async function collectRange(call, published, range, availability) {
	const period = range.start + ".." + range.end;
	const interval = range.days <= 1 ? "hour" : "day";
	const read = (name, args = {}) => call(name, { period, ...args });
	const pending = [];
	async function breakdown(dim) {
		for (let attempt = 0; attempt < 4; attempt++) {
			const data = await read("get_breakdown", {
				dimension: dim,
				limit: 1000,
				...(!dim.startsWith("prop:") && { filters: clean }),
			});
			if (data.report?.state !== "pending") return dimension(data, dim, published);
			if (attempt < 3) await delay(Math.min(count(data.report.retry_after_ms ?? 5000), 8000));
		}
		if (dim.startsWith("prop:")) throw new Error("PVUV event detail pending");
		pending.push(dim);
		return [];
	}
	async function path(a, b, split = false, side = []) {
		if (!availability.funnels) return null;
		const steps = [step(a), step(b), ...side.map((value) => ({ ...eventStep(value), side: true }))];
		let data;
		try {
			data = await read("get_funnel", {
				steps,
				traffic: "clean",
				mode: "ordered",
				base: "all",
				...(split && { breakdown: "source" }),
			});
		} catch {
			// Stop issuing secondary queries during an outage. Keep event counts independent.
			availability.funnels = false;
			return null;
		}
		return funnel(data, a, b, split, side);
	}
	const tasks = {
		overview: async () =>
			overview(await read("get_overview", { filters: clean, compare: range.compare }), range),
		series: async () =>
			series(
				await read("get_timeseries", { filters: clean, metric: "uv", interval }),
				interval,
				range,
			),
		events: async () => inventory(await read("get_event_inventory"), period),
		page: () => breakdown("page"),
		source: () => breakdown("source"),
		entry_page: () => breakdown("entry_page"),
		exit_page: () => breakdown("exit_page"),
		channel: () => breakdown("channel"),
		device: () => breakdown("device"),
		country: () => breakdown("country"),
		registrations: () => path("/*", "signup", true),
		examples: () => path("/*", "photo_example_selected", true),
		results: () => path("/*", "image_result_visible", true),
		workspace: () => path("/", "/create"),
		exampleResult: () => path("photo_example_selected", "image_result_visible"),
		versions: () => path("image_result_visible", "result_version_selected"),
		payment: () => path("signup", "purchase"),
	};
	const data = Object.fromEntries(
		await pool(Object.entries(tasks), async ([name, task]) => {
			try {
				return [name, await task()];
			} catch {
				throw new Error("PVUV " + name + " unavailable for " + period);
			}
		}),
	);
	const { page, entry_page, exit_page, ...summary } = data;
	const details = propertyDimensions(data.events);
	const props = Object.fromEntries(
		await pool(details, async (key) => [key, await breakdown("prop:" + key)]),
	);
	const entries = new Map(entry_page.map((r) => [r.path, r.visits]));
	const exits = new Map(exit_page.map((r) => [r.path, r.visits]));
	// PVUV allows four side steps per page. Starter totals are independent of these funnels.
	const actions = [...imageEvents, "starter_plan_clicked"].filter(
		(name) => data.events[name]?.count,
	);
	page.sort((a, b) => b.uv - a.uv || b.pv - a.pv);
	// Limit secondary queries as the public catalog grows. Never turn missing detail into zero.
	const top = page.slice(0, 50);
	const detailsByPage = await pool(top, async (row) => path(row.path, "signup", true, actions));
	const pages = page.map((row, i) => ({
		...row,
		entries: entries.get(row.path) ?? null,
		exits: exits.get(row.path) ?? null,
		journey: detailsByPage[i] ?? null,
	}));
	return { ...range, ...summary, pages, props, pending, funnelsUnavailable: !availability.funnels };
}

export async function collect(
	call,
	now = new Date(),
	catalog = publishedPages,
	progress = () => {},
) {
	const { sites } = await call("list_sites", {});
	const current = sites?.[0];
	check(
		sites?.length === 1 &&
			current.site_id === site &&
			current.domains.includes(domain) &&
			current.timezone === "UTC",
	);
	const created = day(new Date(count(current.created_at)));
	const published = new Set([...(await catalog())].map((p) => p.split("?")[0]));
	check(published.has("/") && published.has("/create"));
	const ranges = [];
	const availability = { funnels: true };
	for (const range of periods(now, created)) {
		progress(range);
		ranges.push(await collectRange(call, published, range, availability));
	}
	return {
		captured: now.toISOString(),
		created,
		catalog: [...published].filter((p) => publicPath(p, published)),
		ranges,
	};
}
