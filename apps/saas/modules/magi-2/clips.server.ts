import { parseVideoRange } from "@repo/api/modules/video-v1/playback-policy";
import type { PrivateMediaBucket } from "@repo/storage/lib/remote-media-runtime";

import { CLIP_FILES, CLIP_ROOT } from "./clips";

const prefix = "showcases/magi-2/20261124/";

const entries = [
	{ file: CLIP_FILES.art.original, bytes: 15484177, etag: '"51e2b228187c4fa413083d1a6dfd5c70"' },
	{ file: CLIP_FILES.art.web, bytes: 7295114, etag: '"faf782ccc673a239bc64cc7dcb261bf3"' },
	{ file: CLIP_FILES.flora.original, bytes: 8780841, etag: '"5c8127cd99d9d4d9f6d96d2785e6ecad"' },
	{ file: CLIP_FILES.flora.web, bytes: 4189162, etag: '"501405d93fb6c916ded1fa411e903fd6"' },
	{ file: CLIP_FILES.stage.original, bytes: 7266809, etag: '"d1bb8234d94b691264558f55106b0aa0"' },
	{ file: CLIP_FILES.stage.web, bytes: 2805540, etag: '"f95278ff69ef69c43f9c08fca5652092"' },
	{ file: CLIP_FILES.skate.original, bytes: 6332744, etag: '"eee2273f5f06e592f906594100320a4b"' },
	{ file: CLIP_FILES.skate.web, bytes: 2532403, etag: '"1d1304142b64d05c1418342023fa9075"' },
];

function empty(status: number, extra?: Record<string, string>) {
	return new Response(null, {
		status,
		headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex", ...extra },
	});
}

// This reader never accepts a bucket name or object key from the request. A user
// asset, a job id or even an unlisted object under this prefix is not a public demo.
export async function serveMagiClip(
	request: Request,
	bucket?: Pick<PrivateMediaBucket, "get" | "head">,
) {
	const path = new URL(request.url).pathname;
	const entry = entries.find(({ file }) => path === CLIP_ROOT + file);
	if (!entry) return empty(404);
	if (request.method !== "GET" && request.method !== "HEAD")
		return empty(405, { Allow: "GET, HEAD" });
	const { file, bytes, etag } = entry;
	const head = request.method === "HEAD";
	const ifRange = request.headers.get("if-range");
	const range =
		head || (ifRange && ifRange !== etag)
			? null
			: parseVideoRange(request.headers.get("range"), bytes);
	if (range === "invalid")
		return empty(416, { "Content-Range": "bytes */" + bytes, "Accept-Ranges": "bytes" });
	const match = request.headers
		.get("if-none-match")
		?.split(",")
		.some((s) => s.trim() === "*" || s.trim().replace(/^W\//, "") === etag);
	const length = range ? range.end - range.start + 1 : bytes;
	const headers = new Headers({
		"Content-Type": "video/mp4",
		"Cache-Control": "public, max-age=86400, immutable, no-transform",
		"Cross-Origin-Resource-Policy": "same-origin",
		"X-Content-Type-Options": "nosniff",
		"X-Robots-Tag": "noindex",
		"Accept-Ranges": "bytes",
		ETag: etag,
	});
	let body: ReadableStream<Uint8Array> | undefined;
	try {
		if (bucket) {
			const key = prefix + file;
			const result: Awaited<ReturnType<PrivateMediaBucket["get"]>> =
				head || match
					? await bucket.head(key)
					: await bucket.get(key, {
							onlyIf: new Headers({ "If-Match": etag }),
							...(range ? { range: { offset: range.start, length } } : {}),
						});
			if (!result) return empty(404);
			body = result.body;
			if (
				result.httpEtag !== etag ||
				result.size !== bytes ||
				result.httpMetadata?.contentType !== "video/mp4" ||
				(!head && !match && !body)
			) {
				await body?.cancel();
				return empty(502);
			}
		} else if (process.env.NODE_ENV === "development") {
			// Ignored, content-addressed preview files only. Local dev never opens production credentials.
			const { openAsBlob } = await import("node:fs");
			const localFile = process.cwd() + "/.cache/magi-2/" + file;
			const local = await openAsBlob(localFile);
			if (local.size !== bytes) return empty(404);
			if (!head && !match)
				body = (range ? local.slice(range.start, range.end + 1) : local).stream();
		} else return empty(503);
	} catch {
		return empty(503);
	}
	if (match) return new Response(null, { status: 304, headers });
	headers.set("Content-Length", String(length));
	if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${bytes}`);
	return new Response(body ?? null, { status: range ? 206 : 200, headers });
}
