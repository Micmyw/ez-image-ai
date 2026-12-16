import { parseVideoRange } from "@repo/api/modules/video-v1/playback-policy";

import { setPublicDataSecurityHeaders } from "./public-data-headers";
import type { PublicMetadataAssets } from "./public-metadata";
import type { WorkerExecutionContext } from "./request-scope";

// Only these public files bypass the default static asset response, which
// ignores Range. HEAD and some ASSETS responses omit the length. Check these
// sizes against the shipped MP4s in the artifact test.
export const publicVideoSampleSizes = new Map([
	["/videos/happywan/fireline.mp4", 3851807],
	["/videos/happywan/first-light.mp4", 5021164],
	["/videos/happywan/orbit.mp4", 3249350],
	["/videos/happywan/red-canyon.mp4", 2634589],
	["/videos/seedance-2-6/eye.mp4", 3632085],
	["/videos/seedance-2-6/orbit.mp4", 5279597],
	["/videos/seedance-2-6/runway.mp4", 3757431],
]);

export function servePublicVideoSample(
	request: Request,
	assets: PublicMetadataAssets | undefined,
	context: WorkerExecutionContext,
) {
	const url = new URL(request.url);
	const size = publicVideoSampleSizes.get(url.pathname);
	if (!size) return null;
	if (request.method !== "GET" && request.method !== "HEAD")
		return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
	if (!assets) return new Response(null, { status: 503 });
	// Never forward a visitor's cookies, conditional headers or query to storage.
	url.search = "";
	return readSample(request, assets, context, url, size);
}

async function readSample(
	request: Request,
	assets: PublicMetadataAssets,
	context: WorkerExecutionContext,
	url: URL,
	size: number,
) {
	const head = request.method === "HEAD";
	const asset = await assets.fetch(new Request(url, { method: request.method }));
	const length = asset.headers.get("content-length");
	if (
		asset.status !== 200 ||
		asset.headers.get("content-type")?.split(";")[0]?.trim() !== "video/mp4" ||
		(length !== null && Number(length) !== size) ||
		(!head && !asset.body)
	) {
		await asset.body?.cancel();
		return new Response(null, {
			status: asset.status === 404 ? 404 : 502,
			headers: { "Cache-Control": "no-store" },
		});
	}
	const tag = asset.headers.get("etag");
	const headers = new Headers({
		"Content-Type": "video/mp4",

		"Accept-Ranges": "bytes",
		"Cache-Control": "public, max-age=0, must-revalidate, no-transform",
		"Cross-Origin-Resource-Policy": "same-origin",
	});
	setPublicDataSecurityHeaders(headers, url.protocol === "https:");
	if (tag) headers.set("ETag", tag);
	const match = request.headers
		.get("if-none-match")
		?.split(",")
		.some(
			(part) =>
				part.trim() === "*" ||
				(!!tag && part.trim().replace(/^W\//, "") === tag.replace(/^W\//, "")),
		);
	if (match) {
		await asset.body?.cancel();
		return new Response(null, { status: 304, headers });
	}
	const ifRange = request.headers.get("if-range");
	const range =
		head || (ifRange && (ifRange !== tag || ifRange.startsWith("W/")))
			? null
			: parseVideoRange(request.headers.get("range"), size);
	if (range === "invalid") {
		await asset.body?.cancel();
		headers.set("Content-Range", "bytes */" + size);
		return new Response(null, { status: 416, headers });
	}
	if (!range) {
		headers.set("Content-Length", String(size));
		return new Response(head ? null : asset.body, { headers });
	}
	const { start, end } = range;
	const count = end - start + 1;
	headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
	headers.set("Content-Length", String(count));
	// workerd derives Content-Length from the body. Node tests use the standard stream.
	const FixedLength = (
		globalThis as typeof globalThis & {
			FixedLengthStream?: new (length: number) => {
				readable: ReadableStream<Uint8Array>;
				writable: WritableStream<Uint8Array>;
			};
		}
	).FixedLengthStream;
	const out = FixedLength ? new FixedLength(count) : new TransformStream<Uint8Array, Uint8Array>();
	context.waitUntil(sendRange(asset.body!, out.writable, start, end));
	return new Response(out.readable, { status: 206, headers });
}

// Discard the prefix a chunk at a time. Stop reading immediately after the
// requested end or when the player cancels, including its initial two-byte probe.
async function sendRange(
	source: ReadableStream<Uint8Array>,
	destination: WritableStream<Uint8Array>,
	start: number,
	end: number,
) {
	const reader = source.getReader();
	const writer = destination.getWriter();
	let offset = 0;
	try {
		while (offset <= end) {
			const { done, value } = await reader.read();
			if (done) throw new Error("Truncated public video sample");
			const next = offset + value.byteLength;
			if (next > start)
				await writer.write(
					value.subarray(Math.max(0, start - offset), Math.min(value.byteLength, end + 1 - offset)),
				);
			offset = next;
		}
		await writer.close();
	} catch (error) {
		await writer.abort(error).catch(() => undefined);
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
		writer.releaseLock();
	}
}
