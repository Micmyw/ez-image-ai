import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pvuvEventInventory, pvuvSnapshot, refresh } from "./collect.mjs";

const day = "2026-01-02";

await test("Inventory exports only safe aggregates for the two selected events", async () => {
	const observed = await pvuvEventInventory(async (period) => {
		assert.equal(period, day + ".." + day);
		return {
			period: { start: day, end: day },
			events: [
				{ name: "signup", events: 3, visitors: 2, server: 3, properties: { raw: "private" } },
				{ name: "purchase", events: 2, visitors: 1, ignoredMetadata: "private" },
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
		],
	});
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

await test("An unavailable inventory keeps its last success without marking the entire PVUV source failed", async () => {
	const dir = await mkdtemp(join(tmpdir(), "growth-inventory-"));
	try {
		const first = "2026-01-02T01:00:00Z";
		const second = "2026-01-02T04:00:00Z";
		const inventory = await pvuvEventInventory(
			async () => ({ rows: [{ name: "signup", events: 2, visitors: 1, server: 2 }] }),
			day,
		);
		await refresh(
			dir,
			{ pvuv: () => ({ today: { clean_count: 7 }, eventInventory: inventory }) },
			first,
		);
		const states = await refresh(
			dir,
			{ pvuv: () => ({ today: { clean_count: 12 }, eventInventory: null }) },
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
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

await test("The collector reads inventory before the funnel and preserves the funnel on a read failure", async () => {
	const calls = [];
	const source = async (name) => {
		calls.push(name);
		if (name === "list_sites") {
			return { sites: [{ site_id: "rTVWLsSg", domains: ["ezimageai.com"], timezone: "UTC" }] };
		}
		if (name === "get_overview") {
			return {
				period: { start: day, end: day },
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
				points: [
					"2025-12-27",
					"2025-12-28",
					"2025-12-29",
					"2025-12-30",
					"2025-12-31",
					"2026-01-01",
					day,
				].map((date) => ({ from: date, to: date, status: "complete", value: 1 })),
			};
		}
		if (name === "get_breakdown") return { dim: "entry_page", rows: [] };
		if (name === "get_funnel") {
			return {
				options: { mode: "ordered", window_days: 7, traffic: "clean" },
				steps: ["signup", "purchase"].map((value) => ({ type: "event", value, visitors: 0 })),
			};
		}
		throw new Error("unexpected source method");
	};
	const report = await pvuvSnapshot(source, day, "funnel", new Set(), async () => {
		calls.push("inventory");
		throw new Error("diagnostic unavailable");
	});
	assert.deepEqual(calls.slice(0, 2), ["list_sites", "inventory"]);
	assert.ok(calls.includes("get_funnel"));
	assert.equal(report.eventInventory, null);
	assert.deepEqual(report.funnel.steps, [
		{ event: "signup", visitors: 0 },
		{ event: "purchase", visitors: 0 },
	]);
});
