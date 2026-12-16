import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

import { cachedReport, render, updateReport } from "./report.mjs";

// Only this dashboard can request a fixed, read-only refresh. No generic proxy or file serving.
export async function dashboard({
	read = cachedReport,
	update = updateReport,
	idleMs = 30000,
} = {}) {
	const path = "/" + randomUUID() + "/";
	const streams = new Set();
	let current, idle, progress;
	const server = createServer((req, res) => {
		const send = (status, body = "", type = "text/plain") => {
			res.writeHead(status, { "Content-Type": type + "; charset=utf-8" });
			res.end(body);
		};
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "same-origin");
		res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
		res.setHeader("X-Frame-Options", "DENY");
		if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
			return send(403);
		if (req.method === "GET" && req.url === path) {
			void read()
				.then((data) => render(data, true))
				.then((html) => send(200, html, "text/html"))
				.catch(() => send(503, "Could not read saved report."));
			return;
		}
		if (req.method === "GET" && req.url === path + "status") {
			clearTimeout(idle);
			res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
			streams.add(res);
			res.write("data: " + (progress ?? "ready") + "\n\n");
			res.once("close", () => {
				streams.delete(res);
				closeWhenIdle();
			});
			return;
		}
		if (req.url !== path + "refresh" || req.method !== "POST") return send(404);
		if (
			req.headers.origin !== origin ||
			req.headers["x-ezimageai-dashboard"] !== "refresh" ||
			req.headers["transfer-encoding"] ||
			Number(req.headers["content-length"] ?? 0) !== 0
		)
			return send(403);
		// All open tabs share one run and the saved file changes only after a complete read.
		if (!current) {
			clearTimeout(idle);
			let group = 0;
			current = Promise.resolve()
				.then(() =>
					update(() => {
						progress = String(++group);
						for (const stream of streams) stream.write("data: " + progress + "\n\n");
					}),
				)
				.finally(() => {
					current = null;
					progress = null;
					for (const stream of streams) stream.write("data: ready\n\n");
					closeWhenIdle();
				});
		}
		void current
			.then((data) => send(200, JSON.stringify(data), "application/json"))
			.catch(() => send(502));
	});
	function closeWhenIdle() {
		clearTimeout(idle);
		if (!streams.size && !current && server.listening)
			idle = setTimeout(() => server.close(), idleMs).unref();
	}
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const host = "127.0.0.1:" + server.address().port;
	const origin = "http://" + host;
	const heartbeat = setInterval(() => {
		for (const stream of streams) stream.write(": active\n\n");
	}, 15000).unref();
	server.once("close", () => {
		clearInterval(heartbeat);
		clearTimeout(idle);
	});
	closeWhenIdle();
	return { server, url: origin + path };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	try {
		try {
			await cachedReport();
		} catch {
			console.log("Preparing your first snapshot...");
			await updateReport();
		}
		const { url } = await dashboard();
		console.log("EzImageAI dashboard", url);
		console.log("Keep this window open. Closing all dashboard tabs stops it after 30 seconds.");
		if (!process.argv.includes("--no-open")) {
			const browser = spawn("explorer.exe", [url], { windowsHide: true, stdio: "ignore" });
			browser.once("error", () => console.error("Open the local address above in your browser."));
			browser.unref();
		}
	} catch {
		console.error("Could not open the dashboard. Check the connection and PVUV reporting token.");
		process.exitCode = 1;
	}
}
