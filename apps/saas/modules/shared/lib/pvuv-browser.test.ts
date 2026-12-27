import {
	growthExperimentVariant,
	HOMEPAGE_HEADLINE_EXPERIMENT,
} from "@repo/config/growth-experiments";
import { describe, expect, it, vi } from "vitest";

import { recordPvuvHeadlineExposure, updatePvuvBrowser } from "./pvuv-browser";

function fixture(origin = "https://ezimageai.com") {
	const location = new URL(origin);
	const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }));
	const beacon = vi.fn(() => true);
	const pvuv = vi.fn();
	const script = { dataset: {} as Record<string, string>, onload: () => {}, src: "" };
	const appendChild = vi.fn();
	const memory = new Map<string, string>();
	const browser = {
		location,
		fetch,
		pvuv,
		dispatchEvent: vi.fn(),
		localStorage: {
			getItem: (key: string) => memory.get(key),
			setItem: (key: string, value: string) => memory.set(key, value),
		},
		navigator: { sendBeacon: beacon },
		document: {
			cookie: "consent=true; consent_version=2",
			createElement: () => script,
			head: { appendChild },
		},
	};
	const update = (allowed: boolean, user?: string) =>
		updatePvuvBrowser(browser as unknown as Window, allowed, user);
	return { browser, fetch, beacon, pvuv, appendChild, script, update };
}
const collector = "https://in.pvuv.ai/in";
const base = { s: "rTVWLsSg", e: "pageview", vid: "a78fa3dc-68cf-4212-83cf-70a7de6e1c66" };
describe("consent-controlled PVUV tracking", () => {
	it("delivers both visible headline variants once per UTC day and carries only the public exposure across navigation", async () => {
		const arms = new Set<string>();
		for (let index = 0; index < 32 && arms.size < 2; index++) {
			const hash = "sha256:" + index.toString(16).padStart(64, "0");
			const variant = growthExperimentVariant(HOMEPAGE_HEADLINE_EXPERIMENT, hash);
			if (arms.has(variant)) continue;
			arms.add(variant);
			const f = fixture();
			f.browser.document.cookie += "; ezpic_analytics_session=" + hash;
			const browser = f.browser as unknown as Window;
			f.update(true);
			recordPvuvHeadlineExposure(browser, hash, variant);
			expect(f.pvuv).not.toHaveBeenCalled();
			f.script.onload();
			recordPvuvHeadlineExposure(browser, hash, variant);
			recordPvuvHeadlineExposure(browser, hash, variant);
			const props = { experiment: HOMEPAGE_HEADLINE_EXPERIMENT, variant };
			expect(f.pvuv.mock.calls.filter(([op]) => op === "event")).toEqual([
				["event", "exposure", props],
			]);
			const ts = Date.now();
			const exposure = {
				...base,
				e: "exposure",
				u: "https://ezimageai.com/",
				ts,
				p: { ...props, prompt: "private" },
			};
			f.browser.location = new URL("https://ezimageai.com/create?job=private");
			await f.browser.fetch(collector, {
				method: "POST",
				body: JSON.stringify([
					exposure,
					{ ...exposure, u: "https://ezimageai.com/?mode=video" },
					{ ...exposure, p: { ...props, variant: "unknown" } },
					{ ...exposure, u: f.browser.location.href },
					{ ...base, e: "pageview", ts, u: f.browser.location.href },
				]),
			});
			const body = f.fetch.mock.calls[0]?.[1]?.body;
			if (typeof body !== "string") throw new Error("Missing PVUV request body");
			expect(JSON.parse(body)).toMatchObject({
				e: "exposure",
				p: props,
				u: "https://ezimageai.com/",
			});
			expect(body).not.toMatch(/private|unknown|prompt":|create|pageview/);
			f.update(false);
			await f.browser.fetch(collector, { method: "POST", body: JSON.stringify(exposure) });
			expect(f.fetch).toHaveBeenCalledOnce();
		}
		expect(arms).toEqual(new Set(["control", "prompt"]));
	});
	it("loads the correct tracker once, identifies the current user and drops sensitive URLs and SDK text", async () => {
		const f = fixture();
		f.update(false);
		expect(f.appendChild).not.toHaveBeenCalled();
		f.update(true, "user-a");
		f.script.onload();
		f.update(true, "user-a");
		expect(f.appendChild).toHaveBeenCalledOnce();
		expect(f.script.src).toBe("https://www.pvuv.ai/f.js");
		expect(f.script.dataset).toMatchObject({ site: "rTVWLsSg", api: "https://in.pvuv.ai" });
		expect(f.pvuv.mock.calls.filter(([op]) => op === "identify")).toEqual([["identify", "user-a"]]);
		const ts = Date.now();
		const batch = [
			{
				...base,
				ts,
				u: "https://ezimageai.com/?utm_source=google",
				r: "https://search.example/path?token=private",
				uid: "old",
				p: { ck: ["private text"] },
				ft: { s: "google", m: "private@example.com" },
			},
			{ ...base, ts, u: "https://ezimageai.com/create?job=private" },
			{ ...base, ts, e: "purchase", u: "https://ezimageai.com/" },
			{ ...base, ts, u: "https://ezimageai.com/admin/users" },
		];
		await f.browser.fetch(collector, { method: "POST", body: JSON.stringify(batch) });
		expect(f.fetch).toHaveBeenCalledOnce();
		const outgoing = f.fetch.mock.calls[0]![1]?.body;
		if (typeof outgoing !== "string") throw new Error("Expected a JSON body");
		expect(JSON.parse(outgoing)).toMatchObject({
			e: "pageview",
			u: batch[0]!.u,
			r: "https://search.example/",
			ft: { s: "google" },
		});
		expect(outgoing).not.toMatch(/private|purchase|old|admin/);
		f.browser.document.cookie = "consent=false; consent_version=2";
		f.update(false);
		expect(f.pvuv).toHaveBeenCalledWith("consent", "denied");
		expect(
			(f.browser.navigator.sendBeacon as Navigator["sendBeacon"])(collector, JSON.stringify(batch)),
		).toBe(true);
		await f.browser.fetch(collector, { method: "POST", body: JSON.stringify(batch) });
		expect(f.fetch).toHaveBeenCalledTimes(1);
		expect(f.beacon).not.toHaveBeenCalled();
		await f.browser.fetch("/api/ordinary", { method: "POST", body: "ordinary" });
		expect(f.fetch).toHaveBeenLastCalledWith("/api/ordinary", { method: "POST", body: "ordinary" });
	});
	it("does not load on preview domains or private entry pages", () => {
		for (const url of [
			"http://localhost:3000",
			"https://ezimageai.com/auth/login",
			"https://ezimageai.com/create?job=private",
			"https://ezimageai.com/create?example=studio-mug",
			"https://ezimageai.com/image-to-image?example=private",
			"https://ezimageai.com/image-to-image?example=studio-mug&job=private",
			"https://ezimageai.com/image-to-image?example=studio-mug&example=private",
			"https://ezimageai.com/what-animal-do-i-look-like-ai?look=other",
			"https://ezimageai.com/what-animal-do-i-look-like-ai?look=fox&look=deer",
			"https://ezimageai.com/what-animal-do-i-look-like-ai?look=fox&authDraft=private",
			"https://ezimageai.com/what-animal-do-i-look-like-ai?job=private",
			"https://ezimageai.com/fashion-show-front-row-ai?look=cat",
			"https://ezimageai.com/fashion-show-front-row-ai?videoResume=private",
			"https://ezimageai.com/fashion-show-front-row-ai?videoJob=private",
		]) {
			const f = fixture(url);
			f.update(true);
			expect(f.appendChild).not.toHaveBeenCalled();
		}
	});
	it("counts the animal editor once across look changes and again after returning from another page", async () => {
		const animal = "https://ezimageai.com/what-animal-do-i-look-like-ai";
		const video = "https://ezimageai.com/fashion-show-front-row-ai";
		const f = fixture(animal + "?look=fox");
		f.update(true);
		expect(f.appendChild).toHaveBeenCalledOnce();
		const send = async (...urls: string[]) => {
			f.browser.location = new URL(urls.at(-1)!);
			const body = urls.map((u) => ({ ...base, u, ts: Date.now() }));
			await f.browser.fetch(collector, { method: "POST", body: JSON.stringify(body) });
		};
		await send(animal + "?look=fox", animal + "?look=deer");
		await send(animal, animal + "?look=leopard");
		await send(video);
		await send(animal + "?look=cat");
		const bodies = f.fetch.mock.calls.map(([, options]) => {
			if (typeof options?.body !== "string") throw new Error("Missing PVUV request body");
			return options.body;
		});
		expect(bodies.map((body) => JSON.parse(body).u)).toEqual([animal, video, animal]);
		expect(bodies.join("")).not.toContain("look=");
	});
	it("counts the quick-start editor visit under the public page path", async () => {
		const f = fixture("https://ezimageai.com/image-to-image?example=studio-mug");
		f.update(true);
		expect(f.appendChild).toHaveBeenCalledOnce();
		const event = { ...base, ts: Date.now(), u: f.browser.location.href };
		await f.browser.fetch(collector, { method: "POST", body: JSON.stringify(event) });
		const body = f.fetch.mock.calls[0]?.[1]?.body;
		if (typeof body !== "string") throw new Error("Expected a JSON body");
		expect(JSON.parse(body).u).toBe("https://ezimageai.com/image-to-image");
	});
	it.each([
		"/minimax-h3-image",
		"/what-animal-do-i-look-like-ai",
		"/fashion-show-front-row-ai",
		"/ai-gif-generator",
		"/portrait-packs",
		"/video-templates/spin-me-round",
	])("tracks the public landing %s with only safe campaign values", async (path) => {
		const f = fixture(`https://ezimageai.com${path}?lang=fr&utm_source=google&gclid=private`);
		f.update(true);
		expect(f.appendChild).toHaveBeenCalledOnce();
		const event = { ...base, ts: Date.now(), u: f.browser.location.href };
		await f.browser.fetch(new URL(collector), { method: "POST", body: JSON.stringify(event) });
		expect(f.fetch).toHaveBeenCalledWith(
			collector,
			expect.objectContaining({
				body: expect.stringContaining(`${path}?utm_source=google"`),
			}),
		);
	});
	it("drops alternate collector URLs and unreadable bodies on both transports", async () => {
		const f = fixture();
		f.update(true);
		const body = JSON.stringify({ ...base, ts: Date.now(), u: f.browser.location.href });
		await f.browser.fetch(new Request(collector, { method: "POST", body }));
		for (const url of [collector + "?extra=private", "//in.pvuv.ai/v"]) {
			await f.browser.fetch(url, { method: "POST", body });
			(f.browser.navigator.sendBeacon as Navigator["sendBeacon"])(url, body);
		}
		expect(f.fetch).not.toHaveBeenCalled();
		expect(f.beacon).not.toHaveBeenCalled();
	});
});
