import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { publicPage, pvuvSnapshot, refresh } from "./collect.mjs";

await test("A wrong PVUV property cannot trigger a report query", async () => {
	const calls = [];
	await assert.rejects(
		pvuvSnapshot(
			(name) => {
				calls.push(name);
				return { sites: [{ site_id: "other", domains: ["other.example"], timezone: "UTC" }] };
			},
			"2026-01-01",
			"example",
			new Set(),
		),
	);
	assert.deepEqual(calls, ["list_sites"]);
});

await test("Only published paths and supported language parameters enter reports", () => {
	const pages = new Set(["/", "/create?lang=de"]);
	assert.equal(publicPage("/?job=private#private", pages), "/");
	assert.equal(publicPage("/create?lang=de&email=private", pages), "/create?lang=de");
	assert.equal(publicPage("/account/customer", pages), null);
	assert.equal(publicPage("//other.example/", pages), null);
});

await test("A failed or unconfigured source preserves its last successful snapshot and timestamp", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ezpic-reports-"));
	try {
		const first = "2026-01-01T01:00:00Z";
		const second = "2026-01-01T04:00:00Z";
		await refresh(dir, { pvuv: () => ({ pageviews: 0 }), bing: () => ({ rows: [] }) }, first);
		const saved = await readFile(join(dir, "pvuv.json"), "utf8");
		const states = await refresh(
			dir,
			{
				pvuv: () => {
					throw new Error("Provider failure with private diagnostics");
				},
				bing: null,
				gsc: () => ({ rows: [1] }),
			},
			second,
		);
		assert.deepEqual(states.pvuv, { status: "unavailable", lastSuccess: first });
		assert.deepEqual(states.bing, { status: "awaiting_authorization", lastSuccess: first });
		assert.deepEqual(states.gsc, { status: "ok", lastSuccess: second });
		assert.equal(await readFile(join(dir, "pvuv.json"), "utf8"), saved);
		assert.equal(JSON.stringify(states).includes("private diagnostics"), false);
	} finally {
		await rm(dir, { recursive: true });
	}
});
