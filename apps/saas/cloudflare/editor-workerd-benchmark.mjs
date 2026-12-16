// Run in a quiet Linux build checkout. This measures the workerd process
// (including local services and GC), not Cloudflare's billed isolate CPU.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { editorBuildOrigin } from "./editor-documents.mjs";
import { createWebsiteRuntime } from "./website-runtime.mjs";

assert.equal(
	process.platform,
	"linux",
	"This local benchmark uses Linux per-thread scheduler counters",
);
const checkDatabase = process.argv.includes("--database");
const coldOnly = process.argv.includes("--cold-only");
// This opt-in writes synthetic counters and anonymous observations in the disposable test DB.
const withTraffic = process.argv.includes("--with-traffic");
assert(!withTraffic || checkDatabase, "--with-traffic requires --database");
const origin = await editorBuildOrigin();
const initial =
	process.argv.find((arg) => arg.startsWith("--first="))?.slice(8) ??
	(withTraffic ? "homeVisit" : "pass");
const { runtime, blockedOutboundOrigins, artifactFetch, requestDocument } =
	await createWebsiteRuntime({ origin, checkDatabase });
const childPids = (pid) => [
	...new Set(
		readdirSync("/proc/" + pid + "/task").flatMap((tid) => {
			try {
				return readFileSync("/proc/" + pid + "/task/" + tid + "/children", "utf8")
					.split(" ")
					.filter(Boolean);
			} catch {
				return [];
			}
		}),
	),
];
const workerd = (pid) => {
	for (const child of childPids(pid)) {
		if (readFileSync("/proc/" + child + "/comm", "utf8").trim() === "workerd") return child;
		const other = workerd(child);
		if (other) return other;
	}
};
const cputime = (pid) =>
	readdirSync("/proc/" + pid + "/task").reduce((n, tid) => {
		try {
			return (
				n +
				Number(readFileSync("/proc/" + pid + "/task/" + tid + "/schedstat", "utf8").split(" ")[0]) /
					1e6
			);
		} catch {
			return n;
		}
	}, 0);
const scenario = {
	home: ["/", 200],
	create: ["/create", 200],
	pass: ["/api/rpc/payments/getImagePassOffer", 200, {}],
	session: ["/api/auth/get-session", 200],
	purchases: ["/api/rpc/payments/listPurchases", 401, { json: {} }],
	unread: ["/api/rpc/notifications/unreadCount", 401, { json: {} }],
	videoNavigation: ["/api/rpc/videoV1/availability", 401, {}],
	owner: ["/api/rpc/media/getJob", 401, { json: { jobId: "cold-local" } }],
	submit: ["/api/rpc/media/submitGeneration", 401, { json: {} }],
	guest: ["/api/media/guest-drafts/upload-completions", 400, {}],
	capability: ["/api/media/guest-capability", 200],
};
const visits = ["homeVisit", "createVisit", "traffic", "events", "imageSingles", "imageGroups"];
const sessionHash = "sha256:" + crypto.randomUUID().replaceAll("-", "").repeat(2);

async function recordPage(path, consented = false, observations, hash = sessionHash) {
	const headers = {
		origin,
		"content-type": "application/json",
		"user-agent": "Mozilla/5.0 Mobile",
	};
	if (consented)
		headers.cookie = `consent=true; consent_version=2; ezpic_analytics_session=${hash}`;
	const body = consented
		? {
				observations: observations ?? [
					{
						id: crypto.randomUUID(),
						event: { name: "page_viewed", properties: { anonymousSessionHash: hash } },
					},
				],
				path,
			}
		: { path, source: "direct" };
	const response = await artifactFetch(
		consented ? "/api/analytics/events" : "/api/analytics/traffic",
		{
			method: "POST",
			headers,
			body: JSON.stringify(body),
		},
	);
	const data = await response.text();
	assert.equal(response.status, 200);
	assert.deepEqual(JSON.parse(data), { accepted: true });
	return data.length;
}

// One simulated image session. Only the number of HTTP requests changes.
async function imageObservations(grouped) {
	const hash = "sha256:" + crypto.randomUUID().replaceAll("-", "").repeat(2);
	const events = [
		"source_selected",
		"upload_started",
		"source_upload_started",
		"generate_clicked",
		"source_upload_completed",
		"upload_completed",
		"guest_draft_submit_started",
		"guest_generation_admitted",
		"job_admitted_observed",
		"guest_result_ready",
		"guest_result_viewed",
		"result_visible",
	].map((stage) => {
		const isJourney =
			(!stage.startsWith("guest_") && !stage.startsWith("source_upload_")) ||
			stage === "guest_draft_submit_started";
		return {
			id: crypto.randomUUID(),
			event: {
				name: isJourney ? "generation_journey_observed_v1" : stage,
				properties: {
					anonymousSessionHash: hash,
					...(isJourney ? { journey: { version: 1, stage } } : {}),
				},
			},
		};
	});
	const groups = grouped
		? [events.slice(0, 4), events.slice(4, 9), events.slice(9)]
		: events.map((e) => [e]);
	let bytes = 0;
	for (const group of groups) bytes += await recordPage("/create", true, group, hash);
	return bytes;
}

async function hit(name) {
	if (withTraffic && (name === "imageSingles" || name === "imageGroups"))
		return imageObservations(name === "imageGroups");
	if (withTraffic && (name === "traffic" || name === "events"))
		return recordPage("/create", name === "events");
	if (withTraffic && (name === "homeVisit" || name === "createVisit")) {
		const home = name === "homeVisit";
		const document = await hit(home ? "home" : "create");
		const policy = await artifactFetch("/api/analytics/policy");
		assert.equal(policy.status, 200);
		return (
			document +
			(await policy.text()).length +
			(await recordPage(home ? "/" : "/create")) +
			(home ? 0 : await hit("pass"))
		);
	}
	const [endpoint, status, body] = scenario[name];
	if (name === "home" || name === "create") {
		const { body, response } = await requestDocument(endpoint);
		assert.match(body, /<section\b[^>]*\bid="image-editor"/);
		assert.equal(response.headers.get("x-edge-cache"), "STATIC");
		return body.length;
	}
	const res = await artifactFetch(
		endpoint,
		body
			? {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}
			: {},
	);
	const data = await res.text();
	if (res.status !== status)
		throw new Error(endpoint + " status " + res.status + " " + data.slice(0, 160));
	if (name === "pass") assert.equal(JSON.parse(data).json.available, false);
	if (name === "session") assert.equal(JSON.parse(data), null);
	if (name === "capability") assert.equal(JSON.parse(data).enabled, false);
	return data.length;
}
try {
	await runtime.ready;
	const pid = workerd(process.pid);
	assert(pid);
	process.stdout.write("Worker PID " + pid + "\n");
	await delay(40);
	const measure = async (name, n) => {
		const start = cputime(pid),
			t = performance.now();
		let bytes = 0;
		for (let i = 0; i < n; i++) bytes += await hit(name);
		const elapsed = performance.now() - t;
		const cpu = cputime(pid) - start;
		console.log(
			"@@bench " +
				JSON.stringify({
					initial,
					name,
					n,
					bytes,
					cpu: Math.round(100 * cpu) / 100,
					elapsed: Math.round(100 * elapsed) / 100,
				}),
		);
	};
	assert(Object.hasOwn(scenario, initial) || (withTraffic && visits.includes(initial)));
	await measure(initial, 1);
	if (!coldOnly && withTraffic && (initial === "imageSingles" || initial === "imageGroups")) {
		const pair = ["imageSingles", "imageGroups"];
		for (const name of pair) for (let i = 0; i < 3; i++) await hit(name);
		for (let i = 0; i < 8; i++) {
			for (const name of pair) {
				await delay(65);
				await measure(name, 5);
			}
			pair.reverse();
		}
	} else if (!coldOnly) {
		for (const name of withTraffic
			? [initial]
			: [
					"pass",
					"session",
					...(checkDatabase ? ["capability"] : []),
					"guest",
					"owner",
					"submit",
					"home",
					"create",
				]) {
			for (let i = 0; i < 5; i++) await hit(name);
			await delay(65);
			await measure(name, 50);
		}
	}
	assert.deepEqual(blockedOutboundOrigins, []);
} finally {
	await runtime.dispose();
}
