import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { SHOTS, shotPath } from "../modules/happywan/studio";
import { CLIPS, clipPath } from "../modules/seedance-2-6/studio";
import { publicVideoSampleSizes, servePublicVideoSample } from "./public-video-samples";

const paths = [
	...SHOTS.map((shot) => shotPath(shot, ".mp4")),
	...CLIPS.map((clip) => clipPath(clip, ".mp4")),
];
const first = paths[0]!;
const size = publicVideoSampleSizes.get(first)!;
const src = readFileSync("public" + first);
function fixture() {
	const pending: Promise<unknown>[] = [];
	const context = {
		waitUntil: (p: Promise<unknown>) => {
			pending.push(p);
		},
		passThroughOnException: vi.fn(),
	};
	const fetch = vi.fn(
		async (_request: Request) =>
			new Response(src, {
				headers: {
					"Content-Type": "video/mp4",
					etag: '"v1"',
					"Content-Length": String(src.length),
				},
			}),
	);
	const request = (headers: Record<string, string> = {}, method = "GET", path = first) =>
		servePublicVideoSample(
			new Request("https://example.test" + path, { headers, method }),
			{ fetch },
			context,
		);
	return { fetch, request, pending };
}

describe("Public video sample seeking", () => {
	it("serves exactly the public sample videos and checks their shipped lengths", () => {
		expect([...publicVideoSampleSizes.keys()].sort()).toEqual([...paths].sort());
		for (const path of paths)
			expect(publicVideoSampleSizes.get(path)).toBe(readFileSync("public" + path).byteLength);
		const { fetch, request } = fixture();
		for (const path of [
			"/videos/happywan/private.mp4",
			"/videos/seedance-2-6/private.mp4",
			"/videos/seedance-2-6/eye.webp",
			"/videos/happywan/fireline.vtt",
			"/api/video-v1/jobs/example/playback",
			"/magi-2/clips/art.mp4",
		])
			expect(request({}, "GET", path)).toBeNull();
		expect(request({}, "POST")).toMatchObject({ status: 405 });
		expect(fetch).not.toHaveBeenCalled();
	});
	it.each([
		["bytes=0-1", 0, 1],
		["bytes=27-80203", 27, 80203],
		["bytes=-17", size - 17, size - 1],
		["bytes=" + (size - 20) + "-", size - 20, size - 1],
		["bytes=5-" + (size + 45), 5, size - 1],
	] as const)("streams %s with the exact file offsets", async (range, start, end) => {
		const { request, fetch, pending } = fixture();
		const r = (await request(
			{ range, "if-range": '"v1"', cookie: "user=example", Authorization: "unused" },
			"GET",
			first + "?ignored=1",
		))!;
		expect(r.status).toBe(206);
		expect(r.headers.get("content-range")).toBe(`bytes ${start}-${end}/${size}`);
		expect(r.headers.get("content-length")).toBe(String(end - start + 1));
		expect(Buffer.from(await r.arrayBuffer()).equals(src.subarray(start, end + 1))).toBe(true);
		await Promise.all(pending);
		const input = fetch.mock.calls[0]![0];
		expect(input.url).toBe("https://example.test" + first);
		expect([...input.headers.keys()]).toHaveLength(0);
	});
	it("honors HEAD, weak cache validation, stale If-Range and out-of-file requests", async () => {
		const { request } = fixture();
		const head = (await request({ range: "bytes=2-4" }, "HEAD"))!;
		expect(head.status).toBe(200);
		expect(head.body).toBeNull();
		expect(head.headers.get("content-length")).toBe(String(size));
		expect(head.headers.get("accept-ranges")).toBe("bytes");
		expect((await request({ "if-none-match": 'W/"v1"' }))?.status).toBe(304);
		const stale = (await request({ "if-range": '"v0"', range: "bytes=0-1" }))!;
		expect(stale.status).toBe(200);
		expect(Buffer.from(await stale.arrayBuffer()).equals(src)).toBe(true);
		const invalid = (await request({ range: "bytes=" + size + "-" }))!;
		expect(invalid.status).toBe(416);
		expect(invalid.headers.get("content-range")).toBe("bytes */" + size);
	});
	it("stops after the initial two-byte probe and skips unrelated content", async () => {
		const { request, fetch, pending } = fixture();
		const cancel = vi.fn();
		fetch.mockResolvedValueOnce(
			new Response(
				new ReadableStream({
					start(c) {
						c.enqueue(src.subarray(0, 128));
					},
					cancel,
				}),
				{ headers: { "Content-Type": "video/mp4" } },
			),
		);
		const initial = (await request({ range: "bytes=0-1" }))!;
		expect((await initial.arrayBuffer()).byteLength).toBe(2);
		await Promise.all(pending);
		expect(cancel).toHaveBeenCalledOnce();
		fetch.mockResolvedValueOnce(new Response("wrong type"));
		expect((await request())?.status).toBe(502);
		fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
		expect((await request())?.status).toBe(404);
	});
});
