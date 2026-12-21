import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { domain, site } from "../collect.mjs";
import { collect, dimension, funnel, inventory, periods, propertyDimensions } from "./data.mjs";
import { refresh, render } from "./report.mjs";

const now = new Date("2026-12-14T23:59:00Z");
const catalog = new Set(["/", "/create", "/docs/quick-start"]);

await test("UTC ranges exclude today and do not compare against a partial first day", () => {
	const [week, previous, today, month] = periods(now, "2026-11-30");
	assert.deepEqual(week, {
		days: 7,
		start: "2026-12-07",
		end: "2026-12-13",
		truncated: false,
		compare: false,
	});
	assert.ok(previous.compare);
	assert.equal(previous.start, "2026-12-13");
	assert.equal(today.end, "2026-12-14");
	assert.ok(!today.compare);
	assert.equal(month.start, "2026-11-30");
	assert.equal(month.truncated, true);
	assert.equal(periods(new Date("2027-01-01T00:01:00Z"), "2026-11-30")[0].start, "2026-12-25");
});

await test("a mismatched site or timezone cannot reach any traffic or sitemap read", async () => {
	for (const override of [{ site_id: "other" }, { domains: [] }, { timezone: "Asia/Shanghai" }]) {
		const calls = [];
		await assert.rejects(
			collect(
				async (name) => {
					calls.push(name);
					return {
						sites: [
							{ site_id: site, domains: [domain], timezone: "UTC", created_at: 1, ...override },
						],
					};
				},
				now,
				() => calls.push("sitemap"),
			),
		);
		assert.deepEqual(calls, ["list_sites"]);
	}
});

await test("only public page totals, known properties and plain source keys reach the report", () => {
	const base = { uv: 2, pv: 3, hostname: domain, sessions: 2, raw: "secret" };
	const paths = [
		"/create",
		"/admin/analytics",
		"/create?job=abc",
		"//private",
		"/account/123",
		"/image-pass",
		"/video-templates/original-rap",
	];
	const data = dimension(
		{
			dim: "page",
			rows: [
				...paths.map((path) => ({ ...base, path })),
				{ ...base, path: "/", hostname: "another" },
			],
		},
		"page",
		catalog,
	);
	assert.deepEqual(
		data.map((r) => r.path),
		["/create", "/image-pass", "/video-templates/original-rap"],
	);
	assert.ok(!JSON.stringify(data).includes("secret"));
	const source = dimension(
		{
			dim: "source",
			rows: ["(direct)", "google.com", "user@example", "private?text=x", "<a>"].map((key) => ({
				...base,
				key,
			})),
		},
		"source",
		catalog,
	);
	assert.deepEqual(
		source.map((r) => r.key),
		["(direct)", "google.com"],
	);
	const example = dimension(
		{
			dim: "prop:example",
			rows: [
				{ key: "watercolor", uv: 2, events: 7 },
				{ key: "unknown", uv: 1, events: 2 },
			],
		},
		"prop:example",
		catalog,
	);
	assert.deepEqual(example, [{ key: "watercolor", visitors: 2, count: 7 }]);
	assert.throws(() =>
		dimension({ dim: "page", rows: [], report: { state: "pending" } }, "page", catalog),
	);
});

await test("event absence, zero, raw metadata and invalid counts stay separate", () => {
	const period = "2026-12-13..2026-12-13";
	const row = { name: "signup", visitors: 2, events: 4, raw: "secret" };
	assert.deepEqual(
		inventory({ events: [row, { name: "identify", visitors: 20, events: 22 }] }, period),
		{ signup: { visitors: 2, count: 4 } },
	);
	assert.deepEqual(inventory({ events: [{ name: "purchase", visitors: 0, events: 0 }] }, period), {
		purchase: { visitors: 0, count: 0 },
	});
	assert.throws(() => inventory({ period: "other", events: [] }, period));
	assert.throws(() => inventory({ events: [row, row] }, period));
	assert.throws(() => inventory({ events: [{ ...row, events: 1 }] }, period));
});

await test("Starter clicks retain unique visitors and counts by entry separately from examples", () => {
	const period = "2026-12-13..2026-12-13";
	const row = { name: "starter_plan_clicked", visitors: 3, events: 6 };
	const clicked = inventory({ events: [row] }, period);
	assert.deepEqual(clicked, { starter_plan_clicked: { visitors: 3, count: 6 } });
	assert.deepEqual(propertyDimensions(clicked), ["starter_entry"]);
	const zero = inventory({ events: [{ ...row, visitors: 0, events: 0 }] }, period);
	assert.deepEqual(zero, { starter_plan_clicked: { visitors: 0, count: 0 } });
	assert.deepEqual(propertyDimensions(zero), []);
	assert.deepEqual(propertyDimensions({ photo_example_selected: { count: 2 } }), [
		"example",
		"entry",
	]);
	const keys = [
		"homepage_popup",
		"homepage_pricing",
		"create_pricing",
		"pricing_page",
		"plan_picker",
	];
	const rows = [...keys, "homepage", "unknown"].map((key, i) => ({
		key,
		uv: 1,
		events: i === 0 ? 3 : 1,
	}));
	assert.deepEqual(
		dimension({ dim: "prop:starter_entry", rows }, "prop:starter_entry", catalog),
		keys.map((key, i) => ({ key, visitors: 1, count: i === 0 ? 3 : 1 })),
	);
	assert.deepEqual(dimension({ dim: "prop:entry", rows }, "prop:entry", catalog), [
		{ key: "homepage", visitors: 1, count: 1 },
	]);
});

await test("each funnel preserves its own ordered base, side actions and source denominator", () => {
	const data = {
		options: { traffic: "clean", base: "all", mode: "ordered", window_days: null },
		steps: [
			{ type: "page", value: "/", visitors: 10 },
			{ type: "event", value: "signup", visitors: 2 },
		],
		side_steps: [{ type: "event", value: "image_result_visible", side: true, visitors: 3 }],
		breakdown: {
			dim: "source",
			rows: [{ key: "google.com", counts: [6, 1], unrelated: "secret" }],
		},
	};
	const read = (d) => funnel(d, "/", "signup", true, ["image_result_visible"]);
	assert.deepEqual(read(data), {
		start: 10,
		finish: 2,
		actions: { image_result_visible: 3 },
		sources: [{ key: "google.com", start: 6, finish: 1 }],
	});
	for (const options of [{ mode: "reached" }, { window_days: 1 }, { traffic: "human" }]) {
		assert.throws(() => read({ ...data, options: { ...data.options, ...options } }));
	}
	assert.throws(() => read({ ...data, side_steps: [] }));
	assert.throws(() => read({ ...data, steps: data.steps.toReversed() }));
	assert.throws(() =>
		read({ ...data, breakdown: { dim: "source", rows: [{ key: "google.com", counts: [1, 2] }] } }),
	);
});

await test("the local HTML embeds only inert JSON and its own pinned script", async () => {
	const raw = { sample: "</script><img src=x>&" };
	const html = await render(raw);
	const data = html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1];
	assert.deepEqual(JSON.parse(data), raw);
	assert.doesNotMatch(data, /[<>&]/);
	assert.doesNotMatch(
		html.replace(data, ""),
		/<a\s|<img\s|\shref=|\ssrc=|https?:\/\/|PVUV_TOKEN|Authorization:/i,
	);
	const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
	assert.ok(
		html.includes(
			"script-src 'sha256-" + createHash("sha256").update(script).digest("base64") + "'",
		),
	);
	assert.ok(html.includes("default-src 'none'"));
});

await test("a failed refresh preserves the last successful HTML", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ezimageai-report-"));
	try {
		const output = join(dir, "EzImageAI-Report.html");
		await refresh(() => ({ captured: now.toISOString() }), dir);
		const previous = await readFile(output, "utf8");
		await assert.rejects(refresh(() => Promise.reject(new Error("unavailable")), dir));
		assert.equal(await readFile(output, "utf8"), previous);
		assert.deepEqual((await readdir(dir)).sort(), [
			"EzImageAI-Report.html",
			"open-dashboard.cmd",
			"refresh-report.cmd",
		]);
	} finally {
		await rm(join(dir, "EzImageAI-Report.html"), { force: true });
		await rm(join(dir, "open-dashboard.cmd"), { force: true });
		await rm(join(dir, "refresh-report.cmd"), { force: true });
		await rmdir(dir);
	}
});
