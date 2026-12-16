import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";

import { dashboard } from "./dashboard.mjs";

const request = (url) => ({
	method: "POST",
	headers: { Origin: new URL(url).origin, "X-EzImageAI-Dashboard": "refresh" },
});
const close = (server) => {
	server.close();
	server.closeAllConnections();
};

await test("only the local dashboard can trigger a refresh and no file routes are served", async (t) => {
	let calls = 0;
	const { server, url } = await dashboard({
		read: async () => ({ test: 1 }),
		update: async () => calls++,
	});
	t.after(() => close(server));
	assert.equal(server.address().address, "127.0.0.1");
	const page = await fetch(url);
	assert.equal(page.headers.get("cache-control"), "no-store");
	assert.equal(page.headers.get("x-frame-options"), "DENY");
	const html = await page.text();
	assert.match(html, /data-interactive="true"/);
	assert.match(html, /connect-src 'self'/);
	assert.equal((await fetch(url + "view.js")).status, 404);
	assert.equal((await fetch(url + "refresh")).status, 404);
	assert.equal((await fetch(url + "refresh", { method: "POST" })).status, 403);
	const other = request(url);
	other.headers.Origin = "null";
	assert.equal((await fetch(url + "refresh", other)).status, 403);
	assert.equal((await fetch(url + "refresh", { ...request(url), body: "overrides" })).status, 403);
	assert.equal(calls, 0);
});

await test("concurrent refreshes share one read, and a later failure stays private and retryable", async (t) => {
	const collecting = Promise.withResolvers();
	const proceed = Promise.withResolvers();
	let calls = 0;
	const { server, url } = await dashboard({
		update: async (notify) => {
			notify();
			calls++;
			if (calls === 1) {
				collecting.resolve();
				await proceed.promise;
			}
			if (calls === 2) throw new Error("sensitive provider error");
			return { number: calls };
		},
	});
	t.after(() => close(server));
	const refresh = () => fetch(url + "refresh", request(url));
	const a = refresh();
	await collecting.promise;
	const b = refresh();
	await once(server, "request");
	proceed.resolve();
	for (const result of await Promise.all([a, b]))
		assert.deepEqual(await result.json(), { number: 1 });
	assert.equal(calls, 1);
	const failed = await refresh();
	assert.equal(failed.status, 502);
	assert.equal(await failed.text(), "");
	assert.deepEqual(await (await refresh()).json(), { number: 3 });
});

await test(
	"the dashboard exits after the final status stream closes",
	{ timeout: 5000 },
	async (t) => {
		const { server, url } = await dashboard({ idleMs: 180 });
		t.after(() => close(server));
		const status = await fetch(url + "status");
		assert.equal(status.status, 200);
		await wait(240);
		assert.ok(server.listening);
		const done = once(server, "close");
		await status.body.cancel();
		await done;
		assert.equal(server.listening, false);
	},
);
