import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as effectContent from "../modules/effects/lib/content";
import * as content from "../modules/public-content/lib/content";
import sitemap from "./sitemap";

describe("consolidated SaaS sitemap", () => {
	beforeEach(() => {
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://www.ezpic.test");
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("publishes exactly the approved same-origin public routes", () => {
		const entries = sitemap();
		const urls = entries.map(({ url }) => new URL(url));

		expect(
			urls
				.filter(({ search }) => !search)
				.map(({ pathname }) => pathname)
				.sort(),
		).toEqual(
			[
				"/",
				"/create",
				"/examples",
				"/portrait-packs",
				"/contact",
				"/changelog",
				"/video-effects/hotel-lobby-ai",
				"/docs/video-beta",
				"/magi-2",
				"/seedance-2-6",
				"/happywan",
				"/image-to-image",
				"/reference-image-editor",
				"/compress-image",
				"/blur-image",
				"/heic-to-jpg",
				"/photo-to-coloring-page",
				"/photo-to-figurine",
				"/what-animal-do-i-look-like-ai",
				"/fashion-show-front-row-ai",
				"/hungry-cat-at-5-am-ai",
				"/christmas-wallpaper",
				"/gta-6-wallpaper",
				"/gta-loading-screen-generator",
				"/gpt-image-2-6-flare",
				"/gpt-image-2-6-sunburst",
				"/minimax-h3-image",
				"/seedream-5-5",
				"/nano-banana-3",
				"/ai-svg-generator",
				"/ai-gif-generator",
				"/pricing",
				"/privacy",
				"/terms",
				"/blog",
				"/models",
				"/models/nano-banana-2-lite",
				"/models/nano-banana",
				"/models/nano-banana-2",
				"/models/nano-banana-pro",
				"/models/gpt-image-1-5",
				"/models/gpt-image-2",
				"/models/gpt-image-2-5-flare",
				"/models/gpt-image-2-5-sunburst",
				"/models/seedream-4",
				"/models/seedream-4-5",
				"/models/seedream-5-lite",
				"/models/seedream-5-pro",
				"/blog/private-image-editing-workflow",
				"/blog/ai-image-editing-prompts",
				"/blog/1980s-ai-photo",
				"/blog/sheru-bhai-ai-photo",
				"/blog/raindance-ai-trend",
				"/blog/tesco-ai-meal-planning-assistant",
				"/blog/vidu-q4-preview",
				"/docs",
				"/docs/quick-start",
				"/docs/image-editing",
				"/docs/credits",
				"/docs/privacy",
				"/docs/support",
			].sort(),
		);
		expect(urls.every(({ origin }) => origin === "https://www.ezpic.test")).toBe(true);
		expect(new Set(urls.map(({ href }) => href)).size).toBe(urls.length);
	});

	it("uses recorded content dates and omits unknown dates", () => {
		const entries = sitemap();
		for (const entry of entries) {
			if (entry.lastModified) expect(entry.lastModified, entry.url).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		}
		expect(
			entries
				.filter(({ lastModified }) => !lastModified)
				.every(({ url }) =>
					["/create", "/examples", "/portrait-packs", "/contact"].includes(new URL(url).pathname),
				),
		).toBe(true);
		const dates = Object.fromEntries(
			entries.map((entry) => [new URL(entry.url).pathname, entry.lastModified]),
		);
		expect(dates).toMatchObject({
			"/": "2026-12-15",
			"/compress-image": "2026-12-22",
			"/blur-image": "2026-12-22",
			"/heic-to-jpg": "2026-12-22",
			"/image-to-image": "2026-09-21",
			"/reference-image-editor": "2026-12-22",
			"/magi-2": "2026-12-13",
			"/seedance-2-6": "2026-12-22",
			"/happywan": "2026-12-13",
			"/photo-to-coloring-page": "2026-10-04",
			"/photo-to-figurine": "2026-12-11",
			"/what-animal-do-i-look-like-ai": "2026-12-27",
			"/fashion-show-front-row-ai": "2026-12-27",
			"/hungry-cat-at-5-am-ai": "2026-12-29",
			"/christmas-wallpaper": "2026-11-04",
			"/gta-6-wallpaper": "2026-11-17",
			"/gta-loading-screen-generator": "2026-11-17",
			"/gpt-image-2-6-flare": "2026-11-14",
			"/gpt-image-2-6-sunburst": "2026-11-14",
			"/minimax-h3-image": "2026-11-14",
			"/seedream-5-5": "2026-11-13",
			"/ai-svg-generator": "2026-11-11",
			"/ai-gif-generator": "2026-11-11",
			"/pricing": "2026-12-29",
			"/changelog": "2026-12-22",
			"/privacy": "2026-12-29",
			"/terms": "2026-10-24",
			"/blog": "2026-12-22",
			"/blog/sheru-bhai-ai-photo": "2026-11-14",
			"/blog/tesco-ai-meal-planning-assistant": "2026-10-11",
			"/blog/vidu-q4-preview": "2026-10-11",
			"/blog/raindance-ai-trend": "2026-10-07",
			"/blog/1980s-ai-photo": "2026-10-04",
			"/blog/ai-image-editing-prompts": "2026-12-13",
			"/blog/private-image-editing-workflow": "2026-12-22",
			"/models": "2026-12-11",
			"/nano-banana-3": "2026-12-11",
			"/docs": "2026-10-04",
			"/docs/credits": "2026-12-22",
			"/docs/image-editing": "2026-12-15",
			"/docs/privacy": "2026-12-22",
			"/docs/quick-start": "2026-12-22",
		});
	});

	it.each(["/compress-image", "/blur-image", "/heic-to-jpg", "/reference-image-editor"])(
		"lists %s only once in English",
		(path) => {
			const entries = sitemap().filter(({ url }) => new URL(url).pathname === path);
			expect(entries).toHaveLength(1);
			expect(entries[0]?.url).toBe("https://www.ezpic.test" + path);
			expect(entries[0]?.alternates).toBeUndefined();
		},
	);

	it("lists a canonical figurine tool for each translated language", () => {
		const path = "https://www.ezpic.test/photo-to-figurine";
		const languages = {
			en: path,
			de: `${path}?lang=de`,
			es: `${path}?lang=es`,
			fr: `${path}?lang=fr`,
		};
		const entries = sitemap().filter(({ url }) => new URL(url).pathname === "/photo-to-figurine");
		expect(entries.map(({ url }) => url)).toEqual(Object.values(languages));
		for (const entry of entries)
			expect(entry.alternates?.languages).toEqual({ ...languages, "x-default": path });
	});

	it("never indexes legacy Effects routes and hides a Photo Idea with an unavailable recipe", () => {
		expect(sitemap().some(({ url }) => new URL(url).pathname.startsWith("/effects"))).toBe(false);
		vi.spyOn(effectContent, "getPublishedEffectById").mockReturnValue(null);
		expect(sitemap().some(({ url }) => new URL(url).pathname === "/blog/1980s-ai-photo")).toBe(
			false,
		);
	});

	it("lists only the two canonical GTA tools without preset variants or future task pages", () => {
		const urls = sitemap()
			.map(({ url }) => new URL(url))
			.filter(({ pathname }) => pathname.startsWith("/gta"));
		expect(urls.map(({ pathname }) => pathname).sort()).toEqual([
			"/gta-6-wallpaper",
			"/gta-loading-screen-generator",
		]);
		expect(urls.every(({ search, hash }) => !search && !hash)).toBe(true);
	});

	it("does not advance modification dates when rebuilding unchanged content", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-10-01"));
		const original = sitemap();
		vi.setSystemTime(new Date("2027-01-01"));
		expect(sitemap()).toEqual(original);
	});

	it("uses a revised article date and propagates the latest date to the blog index", () => {
		vi.spyOn(content, "getAllPublishedBlogPosts").mockReturnValue([
			{
				...content.getAllPublishedBlogPosts("en")[0]!,
				publishedAt: "2026-09-01",
				updatedAt: "2026-09-20",
			},
		]);
		const entries = sitemap();
		expect(entries.find(({ url }) => url.endsWith("/blog"))?.lastModified).toBe("2026-09-20");
		expect(entries.find(({ url }) => url.includes("/blog/"))?.lastModified).toBe("2026-09-20");
	});
});
