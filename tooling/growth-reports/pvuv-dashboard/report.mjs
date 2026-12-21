import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { pvuvClient } from "../collect.mjs";
import { collect } from "./data.mjs";

const portable = process.argv.includes("--portable");
const dir = resolve(
	import.meta.dirname,
	portable ? ".." : "../../../output/playwright/ezimageai-pvuv",
);
const file = "EzImageAI-Report.html";

export async function render(data, interactive = false) {
	const asset = async (name) =>
		(await readFile(join(import.meta.dirname, name), "utf8")).replaceAll("\r\n", "\n");
	const [view, style] = await Promise.all([asset("view.js"), asset("style.css")]);
	const hash = createHash("sha256").update(view).digest("base64");
	const json = JSON.stringify(data)
		.replaceAll("<", "\\u003c")
		.replaceAll(">", "\\u003e")
		.replaceAll("&", "\\u0026");
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ${interactive ? "connect-src 'self'; " : ""}base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>EzImageAI · 访问与功能分析</title>
<style>${style}</style>
</head>
<body data-interactive="${interactive}">
<main>
<header id="header"></header>
<div id="notice" role="status"></div>
<div id="controls"></div>
<nav id="tabs" aria-label="统计分类"></nav>
<div id="content"></div>
<footer></footer>
<noscript>请在浏览器中启用本地脚本查看报表。</noscript>
</main>
<dialog aria-labelledby="detail-title"></dialog>
<script type="application/json" id="data">${json}</script>
<script>${view}</script>
</body>
</html>`;
}

const incomplete = (range) => range.funnelsUnavailable || range.pending?.length;

export async function refresh(load, output = dir) {
	const data = await load();
	const html = await render(data);
	await mkdir(output, { recursive: true });
	const temp = join(output, randomUUID() + ".tmp");
	try {
		await writeFile(temp, html, { flag: "wx" });
		for (const name of portable ? [] : ["open-dashboard.cmd", "refresh-report.cmd"]) {
			await copyFile(
				join(import.meta.dirname, name),
				join(output, name),
				constants.COPYFILE_EXCL,
			).catch((err) => {
				if (err.code !== "EEXIST") throw err;
			});
		}
		if (data.ranges?.some(incomplete)) {
			const previous = await cachedReport(output).catch((error) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (previous && !previous.ranges.some(incomplete))
				await copyFile(join(output, file), join(output, "EzImageAI-Report.last-complete.html"));
		}
		await rename(temp, join(output, file));
		return data;
	} finally {
		await rm(temp, { force: true });
	}
}

export async function cachedReport(output = dir) {
	const html = await readFile(join(output, file), "utf8");
	const data = JSON.parse(
		html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1],
	);
	if (!Array.isArray(data.ranges) || data.ranges.length !== 4)
		throw new Error("Missing local snapshot");
	return data;
}

export function updateReport(progress) {
	const token = process.env.EZPIC_PVUV_READ_TOKEN || process.env.PVUV_TOKEN;
	if (!token) throw new Error("Missing PVUV reporting token");
	return refresh(() => collect(pvuvClient(token), new Date(), undefined, progress));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	try {
		await updateReport((r) => console.log("PVUV (UTC)", r.start, "to", r.end));
		console.log("Saved", join(dir, file));
	} catch {
		console.error(
			"Check the connection and EZPIC_PVUV_READ_TOKEN or PVUV_TOKEN. The previous report is unchanged.",
		);
		process.exitCode = 1;
	}
}
