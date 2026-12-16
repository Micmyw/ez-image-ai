import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const output = path.join(app, "dist-workers");
const wranglerRequire = createRequire(
	realpathSync(path.join(app, "node_modules/wrangler/package.json")),
);
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire("miniflare");
const checkDatabase = process.argv.includes("--database");
const connectionString = process.env.TEST_DATABASE_URL;
if (checkDatabase) {
	const database = new URL(connectionString ?? "");
	assert(["postgres:", "postgresql:"].includes(database.protocol));
	assert(["127.0.0.1", "localhost", "[::1]"].includes(database.hostname));
	assert(
		["55432", "55439"].includes(database.port),
		"Use a designated disposable integration PostgreSQL port",
	);
	assert.match(database.pathname, /test|testing/i);
}

// Load Wrangler's final output directly. Re-bundling source in a test would miss
// wrong conditional exports and generated Prisma/WASM packaging regressions.
const source = await readFile(path.join(output, "workers.js"), "utf8");
assert.match(source, /wasm-compiler-edge/);
assert.match(source, /VideoGenerationWorkflowV1/, "Video V1 class must survive final bundling");
assert(!source.includes("/runtime/client.mjs"), "Node Prisma runtime leaked into the Worker");
assert(!source.includes("/sharp/lib/"), "Native Sharp leaked into the Worker");
assert(!source.includes("/remote-media-node.ts"), "Node media transport leaked into the Worker");
assert(
	!source.includes("/admin-bots/transport-node.ts"),
	"Node bot transport leaked into the Worker",
);
assert(
	source.includes("/admin-bots/transport-worker.ts"),
	"Worker bot transport must survive final bundling",
);
// Wrangler can leave unreferenced hashed files from an earlier local build.
const wasmFiles = (await readdir(output)).filter(
	(file) => file.endsWith(".wasm") && source.includes(file),
);
assert.equal(wasmFiles.length, 2, "Expected Prisma query compiler and SVG renderer");
assert(wasmFiles.some((file) => file.endsWith("query_compiler_small_bg.wasm")));
const secret = "artifact-smoke-only-32-character-secret";
const compatibility = {
	compatibilityDate: "2026-09-10",
	compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
};
const runtime = new Miniflare(
	convertV4MiniflareOptions({
		host: "127.0.0.1",
		port: 0,
		workers: [
			{
				name: "driver",
				...compatibility,
				modules: true,
				script: `export default { async fetch(request, env) {
  if (new URL(request.url).pathname === '/__video-binding') {
    const id = 'video-v1-artifact-invalid';
    await env.VIDEO.create({id, params: {jobId: 'artifact-invalid', schemaVersion: 0}});
    return Response.json({created: true});
  }
  if (new URL(request.url).pathname === '/__video-status') {
    return Response.json(await (await env.VIDEO.get('video-v1-artifact-invalid')).status());
  }
  if (new URL(request.url).pathname === '/internal/execute') {
    const name = request.headers.get('x-test-executor') || 'jobs-primary';
    if(name==='control') return env.CONTROL.fetch(request);
    return env.EXECUTOR.get(env.EXECUTOR.idFromName(name)).fetch(request);
  }
  return env.JOBS_ENTRY.fetch(request);
} };`,
				durableObjects: {
					EXECUTOR: { className: "WorkerJobs", scriptName: "jobs", useSQLite: true },
				},
				serviceBindings: {
					JOBS_ENTRY: "jobs",
					CONTROL: { name: "jobs", entrypoint: "ControlExecutor" },
				},
				workflows: {
					VIDEO: {
						name: "video-v1-artifact",
						className: "VideoGenerationWorkflowV1",
						scriptName: "jobs",
					},
				},
			},
			{
				name: "jobs",
				...compatibility,
				modulesRoot: output,
				modules: [
					{ type: "ESModule", path: path.join(output, "workers.js") },
					...wasmFiles.map((file) => ({ type: "CompiledWasm", path: path.join(output, file) })),
				],
				serviceBindings: {
					JOBS_CONTROL: { name: "jobs", entrypoint: "ControlExecutor" },
					JOBS_TRANSFER: { name: "jobs", entrypoint: "TransferExecutor" },
				},
				durableObjects: { JOBS_EXECUTOR: { className: "WorkerJobs", useSQLite: true } },
				workflows: {
					VIDEO_WORKFLOW: { name: "video-v1-artifact", className: "VideoGenerationWorkflowV1" },
				},
				bindings: {
					EZPIC_RUNTIME: "workers",
					EZPIC_DATABASE_BINDING: "hyperdrive",
					NODE_ENV: "production",
					WORKFLOWS_DISPATCH_SECRET: secret,
					WORKFLOWS_DISPATCH_URL: "https://artifact-smoke.invalid/internal/dispatch",
					MEDIA_SAFETY_ADAPTER: "configured",
					MODERATION_IMAGE_SEEAPI_ENABLED: "true",
					MEDIA_GENERATION_ENABLED: "false",
					VIDEO_V1_ENABLED: "false",
					MEDIA_ALLOW_TEST_SAFETY_ADAPTER: "false",
					MEDIA_ENABLED_PROVIDERS: "",
					MEDIA_RECOVERY_PROVIDERS: "",
				},
				...(checkDatabase ? { hyperdrives: { HYPERDRIVE: connectionString } } : {}),
			},
		],
	}),
);

async function request(endpoint, body, signed = false, executorName = "jobs-primary") {
	const timestamp = String(Date.now());
	const signature = createHmac("sha256", secret)
		.update(`POST\n${endpoint}\n${timestamp}\n${body}`)
		.digest("hex");
	return runtime.dispatchFetch(`https://artifact-smoke.invalid${endpoint}`, {
		method: "POST",
		body,
		headers: {
			"x-test-executor": executorName,
			...(signed ? { "x-jobs-timestamp": timestamp, "x-jobs-signature": signature } : {}),
		},
		signal: AbortSignal.timeout(30_000),
	});
}

try {
	await runtime.ready;
	const videoCreated = await runtime.dispatchFetch(
		"https://artifact-smoke.invalid/__video-binding",
	);
	assert.deepEqual(await videoCreated.json(), { created: true });
	let videoStatus;
	for (let i = 0; i < 30; i++) {
		videoStatus = await (
			await runtime.dispatchFetch("https://artifact-smoke.invalid/__video-status")
		).json();
		if (videoStatus.status === "errored") break;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.equal(
		videoStatus.status,
		"errored",
		"Invalid version must reach the real bundled Workflow class and fail before runtime resources",
	);
	assert.match(videoStatus.error?.message ?? "", /INVALID_VIDEO_WORKFLOW_PARAMS/);
	assert.equal((await request("/internal/dispatch", "{}")).status, 401);
	assert.equal((await request("/internal/execute", "{}")).status, 401);
	assert.equal((await request("/internal/execute", "{}", true)).status, 400);
	for (const name of ["control", "jobs-maintenance"]) {
		assert.equal((await request("/internal/execute", "{}", false, name)).status, 401);
		assert.equal(
			(
				await request(
					"/internal/execute",
					JSON.stringify({
						request: {
							taskId: "media-finalize-generation",
							payload: { jobId: randomUUID(), version: 0 },
						},
						context: { attempt: 1, maxAttempts: 5, runId: "artifact-routing-smoke" },
					}),
					true,
					name,
				)
			).status,
			400,
		);
	}
	if (checkDatabase) {
		// Five independent Prisma contexts in the real service entrypoint. Missing IDs
		// query local Hyperdrive without provider calls or business-state mutations.
		await Promise.all(
			Array(5)
				.fill("control")
				.map(async (name, index) => {
					const response = await request(
						"/internal/execute",
						JSON.stringify({
							request: {
								taskId: "media-poll-generation",
								payload: { attemptId: randomUUID() },
								// Trace data may be omitted on a direct poll.
								...(index % 2 === 0
									? { trace: { outboxEventId: randomUUID(), dueAt: Date.now(), pollTick: 0 } }
									: {}),
							},
							supportsImmediatePolling: true,
							context: { attempt: 1, maxAttempts: 3, runId: "artifact-smoke" },
						}),
						true,
						name,
					);
					const result = await response.json();
					assert.equal(response.status, 200, `${name}: ${JSON.stringify(result)}`);
					assert.deepEqual(result, {
						status: "ok",
						poll: {
							done: true,
							waitSeconds: 0,
							outboxCommitted: false,
							continuation: { eventIds: [] },
						},
					});
				}),
		);
		// Cancellation is foreground control work, isolated from global maintenance.
		const cancellation = JSON.stringify({
			request: {
				taskId: "media-cancel-generation",
				payload: { jobId: randomUUID(), version: 0 },
			},
			context: { attempt: 1, maxAttempts: 5, runId: "artifact-cancellation" },
		});
		assert.equal(
			(await request("/internal/execute", cancellation, true, "jobs-maintenance")).status,
			400,
		);
		const response = await request("/internal/execute", cancellation, true, "control");
		const result = await response.json();
		assert.equal(response.status, 200, JSON.stringify(result));
		assert.deepEqual(result, { status: "ok", continuation: { eventIds: [] } });
	}
	if (checkDatabase) {
		// A missing targeted event must return without claiming any other live row.
		const body = JSON.stringify({
			request: {
				taskId: "media-deliver-output-review",
				payload: { eventId: `artifact-missing-${randomUUID()}` },
			},
			context: { attempt: 1, maxAttempts: 3, runId: "artifact-output-review" },
		});
		assert.equal((await request("/internal/execute", body, true, "jobs-maintenance")).status, 400);
		assert.equal((await request("/internal/execute", body, true, "control")).status, 400);
		const generic = JSON.stringify({
			request: {
				taskId: "media-deliver-events",
				payload: { eventIds: [`artifact-missing-${randomUUID()}`] },
			},
			context: { attempt: 1, maxAttempts: 3, runId: "artifact-continuation" },
		});
		assert.equal(
			(await request("/internal/execute", generic, true, "jobs-maintenance")).status,
			400,
		);
		assert.deepEqual(await (await request("/internal/execute", generic, true, "control")).json(), {
			status: "ok",
		});
	}
	process.stdout.write(
		JSON.stringify({
			artifact: "dist-workers/workers.js",
			startedInWorkerd: true,
			unsignedRejected: true,
			invalidSignedTaskRejected: true,
			executorRoutingVerified: true,
			videoWorkflowBindingAndVersionGuard: true,
			localPostgresQuery: checkDatabase,
			targetedOutputReviewClaim: checkDatabase,
			liveCloudflareVerified: false,
		}) + "\n",
	);
} finally {
	await runtime.dispose();
	process.stdout.write("Artifact workerd runtime disposed\n");
}
