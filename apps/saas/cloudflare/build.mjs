import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { clearEmbeddedEnvironment } from "./artifact-safety.mjs";
import { packWebsiteWorker } from "./pack-worker.mjs";
import { stageStaticMetadata } from "./static-metadata.mjs";

// Native Windows OpenNext copies pnpm junctions into its bundle and treats
// cloudflare:sockets as an invalid path. Build from clean Linux dependencies in
// a separate filesystem instead of mutating/relinking the user's node_modules.
if (process.platform === "win32" || process.argv.includes("--linux-container")) {
	const { buildInLinuxContainer } = await import("./build-linux.mjs");
	await buildInLinuxContainer(process.argv.slice(2));
	process.exit(0);
}

const appDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageManager = process.env.npm_execpath;
if (!packageManager) throw new Error("RUN_CLOUDFLARE_BUILD_WITH_PNPM");

const result = spawnSync(
	process.execPath,
	[packageManager, "exec", "opennextjs-cloudflare", "build", ...process.argv.slice(2)],
	{
		cwd: appDirectory,
		stdio: "inherit",
		env: {
			...process.env,
			NODE_ENV: "production",
			EZPIC_RUNTIME: "node",
			EZPIC_WORKERS_BUILD: "true",
			CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
		},
	},
);
await clearEmbeddedEnvironment(appDirectory, { requireOutput: result.status === 0 });
if (result.error) throw result.error;
if (result.status === 0) {
	await stageStaticMetadata(appDirectory, process.env.NEXT_PUBLIC_SAAS_URL);
	await packWebsiteWorker(appDirectory, packageManager);
	// Render from the finished Worker, without production secrets or database access.
	const { stageEditorDocuments } = await import("./editor-documents.mjs");
	await stageEditorDocuments(process.env.NEXT_PUBLIC_SAAS_URL);
}
process.exit(result.status ?? 1);
