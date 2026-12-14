import type { PrivateMediaBucket } from "@repo/storage/lib/remote-media-runtime";
import { describe, expect, it, vi } from "vitest";

import { CLIP_ROOT, CLIP_FILES, CLIPS } from "./clips";
import { serveMagiClip } from "./clips.server";
import { magiMessages } from "./messages.server";

const file = CLIP_FILES.art.web;
const size = 7295114;
const etag = '"faf782ccc673a239bc64cc7dcb261bf3"';
const attrs = { httpEtag: etag, size, httpMetadata: { contentType: "video/mp4" } };
const request = (path: string = file, headers: Record<string, string> = {}, method = "GET") =>
	new Request("http://localhost" + CLIP_ROOT + path, { headers, method });
function fake() {
	const head = vi.fn<PrivateMediaBucket["head"]>(async () => attrs);
	const get = vi.fn<PrivateMediaBucket["get"]>(async () => ({
		...attrs,
		body: new Blob(["abc"]).stream(),
	}));
	return { get, head };
}
describe("public MAGI-2 showcase", () => {
	it.each([
		"users/private.mp4",
		"%2Fusers%2Ftest.mp4",
		"../users/clip",
		"__proto__",
		"flower.mp4",
		"art-720-other.mp4",
		"art-720-other.mp4?key=" + file,
		file + ".backup",
		file.toUpperCase(),
	])("rejects unlisted path %s before storage", async (path) => {
		const store = fake();
		const result = await serveMagiClip(request(path), store);
		expect(result.status).toBe(404);
		expect(result.headers.get("cache-control")).toBe("no-store");
		expect(store.get).not.toHaveBeenCalled();
		expect(store.head).not.toHaveBeenCalled();
	});
	it("makes only the exact eight content-addressed R2 objects readable", async () => {
		const store = fake();
		store.head.mockResolvedValue(null);
		for (const id of CLIPS)
			for (const name of Object.values(CLIP_FILES[id])) {
				expect(name).toMatch(/^[a-z]+-(720|1080)-[a-f0-9]{16}\.mp4$/);
				expect((await serveMagiClip(request(name, {}, "HEAD"), store)).status).toBe(404);
				expect(store.head).toHaveBeenLastCalledWith("showcases/magi-2/20261124/" + name);
			}
		expect(store.head).toHaveBeenCalledTimes(8);
		expect(store.get).not.toHaveBeenCalled();
	});
	it("serves a pinned range without buffering or falling back to a signed customer URL", async () => {
		const store = fake();
		const result = await serveMagiClip(request(file, { Range: "bytes=2-4" }), store);
		expect(result.status).toBe(206);
		expect(result.headers.get("content-range")).toBe("bytes 2-4/" + size);
		expect(result.headers.get("content-length")).toBe("3");
		expect(result.headers.get("etag")).toBe(etag);
		expect(result.headers.get("content-type")).toBe("video/mp4");
		expect(result.headers.get("cache-control")).toContain("public");
		expect(result.headers.get("cross-origin-resource-policy")).toBe("same-origin");
		expect(await result.text()).toBe("abc");
		const [key, opts] = store.get.mock.calls[0]!;
		expect(key).toBe("showcases/magi-2/20261124/" + file);
		expect(opts?.range).toEqual({ offset: 2, length: 3 });
		expect(opts?.onlyIf?.get("if-match")).toBe(etag);
		expect(store.head).not.toHaveBeenCalled();
	});
	it("respects HEAD, validators and unsatisfiable ranges without fetching the body", async () => {
		const store = fake();
		const h = await serveMagiClip(request(file, { Range: "bytes=2-4" }, "HEAD"), store);
		expect(h.status).toBe(200);
		expect(h.body).toBeNull();
		expect(h.headers.get("content-length")).toBe(String(size));
		expect(
			(await serveMagiClip(request(file, { "If-None-Match": "W/" + etag }), store)).status,
		).toBe(304);
		const bad = await serveMagiClip(request(file, { Range: "bytes=" + size + "-" }), store);
		expect(bad.status).toBe(416);
		expect(bad.headers.get("content-range")).toBe("bytes */" + size);
		expect((await serveMagiClip(request(file, {}, "PUT"), store)).status).toBe(405);
		expect(store.get).not.toHaveBeenCalled();
	});
	it("returns whole media when the If-Range validator is stale", async () => {
		const store = fake();
		const res = await serveMagiClip(
			request(file, { Range: "bytes=1-4", "If-Range": '"old"' }),
			store,
		);
		expect(res.status).toBe(200);
		expect(store.get.mock.calls[0]?.[1]?.range).toBeUndefined();
		expect(res.headers.has("content-range")).toBe(false);
		await res.body?.cancel();
	});
	it("keeps unavailable, overwritten or mistyped objects out of shared caches", async () => {
		const store = fake();
		const cancel = vi.fn();
		store.get
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({
				...attrs,
				httpEtag: '"different"',
				body: new ReadableStream({ cancel }),
			})
			.mockResolvedValueOnce({ ...attrs, size: 2 })
			.mockResolvedValueOnce({ ...attrs, httpMetadata: { contentType: "text/html" } })
			.mockRejectedValueOnce(new Error("unavailable"));
		for (const status of [404, 502, 502, 502, 503]) {
			const res = await serveMagiClip(request(), store);
			expect(res.status).toBe(status);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(res.body).toBeNull();
		}
		expect(cancel).toHaveBeenCalledOnce();
	});
	it("keeps one model in each heading, translates each scene and preserves message arguments", () => {
		const flatten = (value: object): Record<string, unknown> =>
			Object.fromEntries(
				Object.entries(value).map(([key, v]) => [
					key,
					typeof v === "string" ? (v.match(/\{\w+\}/g)?.sort() ?? []) : flatten(v),
				]),
			);
		const en = magiMessages("en");
		for (const lang of ["de", "es", "fr", "en"]) {
			const copy = magiMessages(lang);
			expect(flatten(copy)).toEqual(flatten(en));
			expect(copy.title.match(/MAGI-2/g)).toHaveLength(1);
			expect(copy.lead).toContain("1080p");
			expect(JSON.stringify(copy)).not.toMatch(/https?:\/\//);
			for (const clip of CLIPS) {
				expect(copy[clip].prompt.length).toBeGreaterThan(120);
				if (lang !== "en") expect(copy[clip].prompt).not.toBe(en[clip].prompt);
			}
		}
	});
});
