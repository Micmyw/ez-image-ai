import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, writeFile, copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = path.join(root, ".wrangler/generated-image-smoke");
const require = createRequire(
	realpathSync(path.join(root, "apps/workflows/node_modules/wrangler/package.json")),
);
const storageRequire = createRequire(path.join(root, "packages/storage/package.json"));
const { build, stop } = require("esbuild");
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const sharp = storageRequire("sharp");
await mkdir(output, { recursive: true });
const wasm = storageRequire.resolve("@resvg/resvg-wasm/index_bg.wasm");
await copyFile(wasm, path.join(output, "svg.wasm"));
const built = await build({
	stdin: {
		contents: `import {decodeInlineBase64MediaOutput} from "./packages/storage/lib/media-signatures";
		import {isCanonicalBase64} from "./packages/utils/lib/base64";
		export default { async fetch(request) {
			try {
				const url = new URL(request.url);
				if (url.pathname === "/validate") {
					if (typeof Uint8Array.prototype.setFromBase64 !== "function") throw Error("No strict decoder");
					return Response.json(isCanonicalBase64(await request.text(), Number(url.searchParams.get("limit"))));
				}
				if (url.pathname === "/inline") {
					const {body} = decodeInlineBase64MediaOutput({mimeType: "image/png", data: await request.text()});
					return new Response(body);
				}
				const { svgReviewPng, gifReviewPng } = await import(${JSON.stringify(path.join(root, "packages/storage/image-processing/generated-image-review.ts"))});
				const bytes = new Uint8Array(await request.arrayBuffer());
				const png = request.headers.get('content-type') === 'image/gif' ? gifReviewPng(bytes) : await svgReviewPng(bytes);
				return new Response(png, { headers: { 'content-type': 'image/png' } });
			} catch(error) {
				return Response.json({code: error.code, message: error.message}, {status: 422});
			}
		} };`,
		resolveDir: root,
		sourcefile: "generated-image-smoke.ts",
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	conditions: ["workerd"],
	mainFields: ["module", "main"],
	external: ["node:*"],
	write: false,
	plugins: [
		{
			name: "compiled-svg-wasm",
			setup(builder) {
				builder.onResolve({ filter: /index_bg\.wasm$/ }, () => ({
					path: "./svg.wasm",
					external: true,
				}));
			},
		},
	],
});
const script = built.outputFiles[0].text;
assert(!script.includes("readFile"), "Node WASM loader must not enter Workers");
await writeFile(path.join(output, "worker.mjs"), script);
stop();
const runtime = new Miniflare(
	convertV4MiniflareOptions({
		modulesRoot: output,
		compatibilityDate: "2026-09-10",
		compatibilityFlags: ["nodejs_compat"],
		modules: [
			{ type: "ESModule", path: path.join(output, "worker.mjs") },
			{ type: "CompiledWasm", path: path.join(output, "svg.wasm") },
		],
	}),
);
process.stdout.write(`Generated-image smoke launcher PID ${process.pid}\n`);
try {
	const inline = (body) =>
		runtime.dispatchFetch("http://fixture.test/inline", { method: "POST", body });
	const valid = async (body, limit = 4194304) => {
		const response = await runtime.dispatchFetch(`http://fixture.test/validate?limit=${limit}`, {
			method: "POST",
			body,
		});
		assert.equal(response.status, 200);
		return response.json();
	};
	const image = Buffer.alloc(4 * 1024 * 1024);
	Buffer.from("89504e470d0a1a0a", "hex").copy(image);
	const encoded = image.toString("base64");
	assert.equal(await valid(encoded), true);
	assert.equal(await valid(encoded, image.length - 1), false);
	const decoded = await inline(encoded);
	assert.equal(decoded.status, 200);
	assert(Buffer.from(await decoded.arrayBuffer()).equals(image));
	const header = image.subarray(0, 12).toString("base64");
	const chunk = header + "A".repeat(65536 - header.length);
	for (const prefix of [header, chunk.slice(0, -4), chunk]) {
		for (const tail of ["AA==", "AAA=", "AAAA"]) {
			const body = prefix + tail;
			const length = Buffer.byteLength(body, "base64");
			assert.equal(await valid(body, length), true);
			assert.equal(await valid(body, length - 1), false);
			assert(
				Buffer.from(await (await inline(body)).arrayBuffer()).equals(Buffer.from(body, "base64")),
			);
		}
	}
	for (const tail of [
		"AB==",
		"AAB=",
		"AAAA    ",
		" A A A A",
		"A===",
		"AA-_",
		"AAA\u0141",
		" AAA",
		"AAA",
		"AA==AAAA",
	]) {
		assert.equal(await valid(chunk + tail), false);
		assert.equal(await valid(chunk.slice(0, -4) + tail + "AAAA"), false);
		const result = await inline(header + tail);
		assert.equal(result.status, 422);
		assert.equal((await result.json()).code, "OUTPUT_INLINE_BASE64_INVALID");
	}
	console.log("Workers inline image size, bytes, alphabet and padding checks passed");
	const source =
		'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="red"/></svg>';
	const svg = await runtime.dispatchFetch("http://fixture.test/svg", {
		method: "POST",
		body: source,
	});
	assert.equal(svg.status, 200);
	const bytes = Buffer.from(await svg.arrayBuffer());
	assert.deepEqual(
		await sharp(bytes)
			.metadata()
			.then(({ width, height }) => ({ width, height })),
		{ width: 1568, height: 784 },
	);
	const invalid = await runtime.dispatchFetch("http://fixture.test/svg", {
		method: "POST",
		body: source.replace("<rect", "<script>alert(1)</script><rect"),
	});
	assert.equal(invalid.status, 422);
	const animated = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), {
		raw: { width: 1, height: 2, channels: 3, pageHeight: 1 },
	})
		.gif({ loop: 0, delay: [200, 200] })
		.toBuffer();
	const gif = await runtime.dispatchFetch("http://fixture.test/gif", {
		method: "POST",
		headers: { "content-type": "image/gif" },
		body: animated,
	});
	assert.equal(gif.status, 200);
	const pixels = await sharp(Buffer.from(await gif.arrayBuffer()))
		.raw()
		.toBuffer();
	for (const [x, color] of [
		[392, [255, 0, 0]],
		[1176, [0, 0, 255]],
	]) {
		const offset = (784 * 1568 + x) * 4;
		assert.deepEqual([...pixels.subarray(offset, offset + 3)], color);
	}
	const colors = Array.from({ length: 16 }, (_, index) => [index * 16, 255 - index * 16, 0]);
	const longer = await sharp(Buffer.from(colors.flat()), {
		raw: { width: 1, height: 16, channels: 3, pageHeight: 1 },
	})
		.gif({ loop: 0, delay: Array(16).fill(200), colours: 32, dither: 0 })
		.toBuffer();
	const sampled = await runtime.dispatchFetch("http://fixture.test/gif", {
		method: "POST",
		headers: { "content-type": "image/gif" },
		body: longer,
	});
	assert.equal(sampled.status, 200);
	const sheet = await sharp(Buffer.from(await sampled.arrayBuffer()))
		.raw()
		.toBuffer();
	for (const [cell, frame] of [0, 2, 4, 6, 8, 9, 11, 13, 15].entries()) {
		const x = (cell % 3) * 522 + 261,
			y = Math.floor(cell / 3) * 522 + 261;
		const offset = (y * 1568 + x) * 4;
		assert.deepEqual([...sheet.subarray(offset, offset + 3)], colors[frame]);
	}
	console.log("Workers SVG WASM rendering, active-content rejection and sampled GIF review passed");
} finally {
	await runtime.dispose();
}
