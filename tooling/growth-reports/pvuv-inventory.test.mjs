import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pvuvEventInventory, pvuvSnapshot, refresh } from "./collect.mjs";

const day = "2027-01-02";

await test("Inventory exports only safe aggregates for selected events", async () => {
	const observed = await pvuvEventInventory(async (period) => {
		assert.equal(period, day + ".." + day);
		return {
			period: { start: day, end: day },
			events: [
				{ name: "signup", events: 3, visitors: 2, server: 3, properties: { raw: "private" } },
				{ name: "purchase", events: 2, visitors: 1, ignoredMetadata: "private" },
				{
					name: "starter_plan_clicked",
					events: 6,
					visitors: 3,
					server: 6,
					properties: { raw: "private" },
				},
				{ name: "test-only-event", events: 9, visitors: 8, actor: "private" },
			],
		};
	}, day);
	assert.deepEqual(observed, {
		date: day,
		coverage: "partial_utc_day",
		events: [
			{ event: "signup", count: 3, visitors: 2, server: 3 },
			{ event: "purchase", count: 2, visitors: 1, server: null },
			{ event: "starter_plan_clicked", count: 6, visitors: 3, server: 6 },
		],
	});
});

await test("Starter exposure and checkout diagnostics export only independent event totals", async () => {
	const names = [
		"starter_plan_viewed",
		"starter_plan_clicked",
		"starter_sign_in_requested",
		"starter_checkout_requested",
		"starter_checkout_redirected",
		"starter_checkout_failed",
	];
	const events = names.map((name, i) => ({
		name,
		events: 2 * i,
		visitors: i,
		properties: { raw: "private" },
	}));
	const result = await pvuvEventInventory(async () => ({ events: events.toReversed() }), day);
	assert.deepEqual(
		result.events,
		names.map((event, i) => ({ event, count: 2 * i, visitors: i, server: null })),
	);
});

await test("Portrait discovery keeps tool steps independent and drops unrecognised events and properties", async () => {
	const names = [
		"portrait_showcase_viewed",
		"animal_twin_preview_selected",
		"animal_twin_clicked",
		"animal_twin_upload_clicked",
		"animal_twin_photo_selected",
		"animal_twin_sign_in_clicked",
		"animal_twin_generate_clicked",
		"front_row_preview_selected",
		"front_row_clicked",
		"front_row_upload_clicked",
		"front_row_photo_selected",
		"front_row_sign_in_clicked",
		"front_row_generate_clicked",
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
	const events = [
		...names,
		"animal_twin_confirm_clicked",
		"front_row_user_id",
		"hungry_cat_preview_selected",
	].map((name, i) => ({
		name,
		events: i + 2,
		visitors: i + 1,
		server: i,
		properties: { raw: "private" },
	}));
	const result = await pvuvEventInventory(async () => ({ events: events.toReversed() }), day);
	assert.deepEqual(
		result.events,
		names.map((event, i) => ({ event, count: i + 2, visitors: i + 1, server: i })),
	);
});

await test("An absent event row, wrong period, and invalid evidence remain distinct", async () => {
	assert.deepEqual((await pvuvEventInventory(async () => ({ events: [] }), day)).events, []);
	await assert.rejects(
		pvuvEventInventory(
			async () => ({ period: { start: "2026-01-01", end: day }, events: [] }),
			day,
		),
	);
	await assert.rejects(pvuvEventInventory(async () => ({ events: [{ kind: "signup" }] }), day));
	await assert.rejects(
		pvuvEventInventory(
			async () => ({ events: [{ name: "signup", events: 2, visitors: 1, server: 3 }] }),
			day,
		),
	);
});

await test("The read token is bound to the expected property before inventory can be read", async () => {
	let called = false;
	await assert.rejects(
		pvuvSnapshot(
			async () => ({
				sites: [{ site_id: "another", domains: ["other.example"], timezone: "UTC" }],
			}),
			day,
			"funnel",
			new Set(),
			async () => {
				called = true;
				return { events: [] };
			},
		),
	);
	assert.equal(called, false);
});

await test("Unavailable diagnostics retain their own last success while the PVUV source updates", async () => {
	const dir = await mkdtemp(join(tmpdir(), "growth-inventory-"));
	try {
		const first = day + "T01:00:00Z";
		const second = day + "T04:00:00Z";
		const inventory = await pvuvEventInventory(
			async () => ({ rows: [{ name: "signup", events: 2, visitors: 1, server: 2 }] }),
			day,
		);
		const result = { signupVisitors: 5, visibleResultVisitors: 0 };
		await refresh(
			dir,
			{
				pvuv: () => ({
					today: { clean_count: 7 },
					eventInventory: inventory,
					signupResult24h: result,
				}),
			},
			first,
		);
		const states = await refresh(
			dir,
			{ pvuv: () => ({ today: { clean_count: 12 }, eventInventory: null, signupResult24h: null }) },
			second,
		);
		const saved = JSON.parse(await readFile(join(dir, "pvuv.json"), "utf8"));
		assert.deepEqual(states.pvuv, { status: "ok", lastSuccess: second });
		assert.deepEqual(saved.today, { clean_count: 12 });
		assert.deepEqual(saved.eventInventory, {
			status: "unavailable",
			lastSuccess: first,
			latest: inventory,
		});
		assert.deepEqual(saved.signupResult24h, {
			status: "unavailable",
			lastSuccess: first,
			latest: result,
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

function trafficSource(calls, readCohort, today = day) {
	return async (name, args) => {
		calls.push(name);
		if (name === "list_sites") {
			return { sites: [{ site_id: "rTVWLsSg", domains: ["ezimageai.com"], timezone: "UTC" }] };
		}
		if (name === "get_overview") {
			return {
				period: { start: today, end: today },
				pv: 3,
				uv_clean: 2,
				clean_count: 3,
				suspect_count: 0,
				bot_count: 0,
				crawler_count: 0,
			};
		}
		if (name === "get_timeseries") {
			return {
				metric: "pv",
				interval: "day",
				points: Array.from({ length: 7 }, (_, index) => {
					const date = new Date(Date.parse(today) - (6 - index) * 86_400_000)
						.toISOString()
						.slice(0, 10);
					return { from: date, to: date, status: "complete", value: 1 };
				}),
			};
		}
		if (name === "get_breakdown") return { dim: "entry_page", rows: [] };
		if (name === "get_funnel") {
			if (args.steps) return readCohort(args);
			return {
				options: { mode: "ordered", window_days: 7, traffic: "clean" },
				steps: ["signup", "purchase"].map((value) => ({ type: "event", value, visitors: 0 })),
			};
		}
		throw new Error("unexpected source method");
	};
}

await test("The collector reads inventory before the funnel and preserves the funnel on a read failure", async () => {
	const calls = [];
	const source = trafficSource(calls, () => {
		throw new Error("cohort unavailable");
	});
	const report = await pvuvSnapshot(source, day, "funnel", new Set(), async () => {
		calls.push("inventory");
		throw new Error("diagnostic unavailable");
	});
	assert.deepEqual(calls.slice(0, 2), ["list_sites", "inventory"]);
	assert.ok(calls.includes("get_funnel"));
	assert.equal(report.eventInventory, null);
	assert.equal(report.signupResult24h, null);
	assert.deepEqual(report.funnel.steps, [
		{ event: "signup", visitors: 0 },
		{ event: "purchase", visitors: 0 },
	]);
});

const cohort = {
	options: { mode: "ordered", window_days: 1, base: "all", traffic: "clean" },
	clean_only: true,
	entered: 12,
	steps: [
		{ type: "event", value: "signup", visitors: 12 },
		{ type: "event", value: "image_result_visible", visitors: 1 },
	],
	breakdown: {
		dim: "device",
		rows: [
			{ key: "mobile", counts: [9, 0], extra: "private" },
			{ key: "desktop", counts: [2, 1] },
			{ key: "(unknown)", counts: [1, 0] },
		],
	},
};

await test("Only registrations with a complete 24h window enter same-visitor visibility counts", async () => {
	let query;
	const source = trafficSource([], (args) => {
		query = args;
		return cohort;
	});
	const report = await pvuvSnapshot(source, day, "funnel", new Set());
	assert.deepEqual(query, {
		period: "2026-12-25..2026-12-31",
		...cohort.options,
		breakdown: "device",
		steps: [
			{ type: "event", value: "signup" },
			{ type: "event", value: "image_result_visible" },
		],
	});
	assert.deepEqual(report.signupResult24h, {
		period: { start: "2026-12-25", end: "2026-12-31" },
		mode: "ordered",
		base: "all",
		traffic: "clean",
		windowHours: 24,
		signupVisitors: 12,
		visibleResultVisitors: 1,
		byDevice: {
			mobile: { signupVisitors: 9, visibleResultVisitors: 0 },
			desktop: { signupVisitors: 2, visibleResultVisitors: 1 },
			unknown: { signupVisitors: 1, visibleResultVisitors: 0 },
		},
	});
});

await test("Signups before the first full day of result tracking never dilute visibility", async () => {
	const periods = [];
	const read = async (today) => {
		const source = trafficSource(
			[],
			({ period }) => {
				periods.push(period);
				return cohort;
			},
			today,
		);
		return (await pvuvSnapshot(source, today, "funnel", new Set())).signupResult24h;
	};
	assert.equal(await read("2026-12-13"), null);
	assert.deepEqual((await read("2026-12-18")).period, { start: "2026-12-12", end: "2026-12-16" });
	assert.deepEqual(periods, ["2026-12-12..2026-12-16"]);
});

await test("Invalid cohorts stay unavailable and unsafe or incomplete device splits stay out", async () => {
	const read = async (change) => {
		const source = trafficSource([], () => ({ ...cohort, ...change }));
		return (await pvuvSnapshot(source, day, "funnel", new Set())).signupResult24h;
	};
	for (const invalid of [
		{ period: "2026-12-26..2027-01-01" },
		{ options: { ...cohort.options, window_days: 7 } },
		{ options: { ...cohort.options, traffic: "human" } },
		{ steps: [cohort.steps[0], { ...cohort.steps[1], value: "purchase" }] },
		{ steps: [cohort.steps[0], { ...cohort.steps[1], visitors: 13 }] },
	]) {
		assert.equal(await read(invalid), null);
	}
	for (const rows of [
		[{ key: "private", counts: [12, 1] }],
		[{ key: "mobile", counts: [11, 1] }],
	]) {
		const result = await read({ breakdown: { dim: "device", rows } });
		assert.equal(result.visibleResultVisitors, 1);
		assert.equal(result.byDevice, null);
	}
});
