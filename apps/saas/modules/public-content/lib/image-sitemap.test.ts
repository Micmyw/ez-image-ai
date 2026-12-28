import { existsSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import sitemap from "../../../app/sitemap";
import { GET } from "../../../app/sitemap-images.xml/route";
import { freeImageTools, toolCover } from "../../free-tools/catalog";
import { screenshotUrl, toolContent } from "../../free-tools/content";
import { getPublicImageSitemapEntries } from "./image-sitemap";

const baseUrl = "https://www.ezpic.test";
const publicRoot = path.resolve(import.meta.dirname, "../../../public");

afterEach(() => vi.unstubAllEnvs());

describe("public image sitemap", () => {
	it("lists packaged public artwork only on indexable pages", () => {
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", baseUrl);
		const pageUrls = new Set(sitemap().map(({ url }) => url));
		const entries = getPublicImageSitemapEntries(baseUrl);
		expect(entries).toHaveLength(27);
		expect(new Set(entries.map(({ url }) => url)).size).toBe(entries.length);
		for (const entry of entries) {
			expect(pageUrls.has(entry.url), entry.url).toBe(true);
			expect(entry.images.length).toBeGreaterThan(0);
			expect(entry.images.length).toBeLessThanOrEqual(1000);
			expect(new Set(entry.images).size).toBe(entry.images.length);
			for (const image of entry.images) {
				const url = new URL(image);
				expect(url.origin).toBe(baseUrl);
				expect(url.pathname).toMatch(
					/^\/images\/(?:(landing|models)\/variants|models\/(?:minimax-h3|nano-banana-3|seedream-5-5)|effects\/(?:1980s-ai-photo|sheru-bhai-ai-photo)|figurine|animal-twin|front-row|hungry-cat|image-tools(?:\/guides)?)\/.+\.webp$/,
				);
				expect(url.search).toBe("");
				expect(existsSync(path.join(publicRoot, url.pathname)), image).toBe(true);
			}
		}
	});
	it.each(freeImageTools)("lists full guide screenshots on $href only", ({ id, href }) => {
		const pages = getPublicImageSitemapEntries(baseUrl);
		const shots = toolContent[id].guide.map(({ shot }) => baseUrl + screenshotUrl(shot));
		expect(shots).toHaveLength(id === "heic" ? 4 : 3);
		expect(pages.find(({ url }) => url === baseUrl + href)?.images).toEqual(shots);
		for (const shot of shots) {
			expect(shot).not.toContain("-preview.webp");
			expect(pages.filter(({ images }) => images.includes(shot))).toHaveLength(1);
		}
	});
	it("lists all three screenshots only on the English reference image editor", () => {
		const pages = getPublicImageSitemapEntries(baseUrl);
		const shots = [
			`${baseUrl}/images/image-tools/guides/image-to-image-pair.webp`,
			`${baseUrl}/images/image-tools/guides/image-to-image-palette.webp`,
			`${baseUrl}/images/image-tools/guides/image-to-image-prompt.webp`,
		];
		const editor = pages.find(({ url }) => url === `${baseUrl}/reference-image-editor`);
		expect(editor?.images).toEqual(shots);
		for (const shot of shots) {
			expect(pages.filter(({ images }) => images.includes(shot))).toHaveLength(1);
		}
	});
	it("lists only the public portrait pairs and storyboard frames on the generators", () => {
		const pages = getPublicImageSitemapEntries(baseUrl);
		expect(pages.find(({ url }) => url === baseUrl + "/hungry-cat-at-5-am-ai")?.images).toEqual(
			[
				"photo",
				"bed",
				"breakfast",
				"stare",
				"scratch",
				"march",
				"sob",
				"ask",
				"scream",
				"bat",
				"bottle",
			].map((shot) => baseUrl + "/images/hungry-cat/" + shot + ".webp"),
		);
		const animal = pages.find(({ url }) => url === baseUrl + "/what-animal-do-i-look-like-ai");
		const fashion = pages.find(({ url }) => url === baseUrl + "/fashion-show-front-row-ai");
		expect(animal?.images).toEqual(
			["fox", "deer", "cat", "leopard"].flatMap((name) =>
				["photo", "portrait"].map(
					(shot) => baseUrl + "/images/animal-twin/" + name + "-" + shot + ".webp",
				),
			),
		);
		expect(fashion?.images).toEqual(
			["couture", "original"].flatMap((name) =>
				["photo", "seat", "push", "smile"].map(
					(shot) => baseUrl + "/images/front-row/" + name + "-" + shot + ".webp",
				),
			),
		);
	});
	it("lists the public figurine reference and its three style previews", () => {
		const tool = getPublicImageSitemapEntries(baseUrl).find(({ url }) =>
			url.endsWith("/photo-to-figurine"),
		);
		expect(tool?.images).toEqual(
			["source", "camera", "guitar", "postcard"].map(
				(key) => `${baseUrl}/images/figurine/${key}.webp`,
			),
		);
	});
	it("includes the supplied MiniMax examples and its single edit reference", () => {
		const page = getPublicImageSitemapEntries(baseUrl).find(({ url }) =>
			url.endsWith("/minimax-h3-image"),
		);
		expect(page?.images).toHaveLength(5);
		expect(page?.images).toContain(`${baseUrl}/images/models/minimax-h3/cafe-night-reference.webp`);
	});
	it("includes Seedream examples and both original references on the canonical tool page", () => {
		const page = getPublicImageSitemapEntries(baseUrl).find(({ url }) =>
			url.endsWith("/seedream-5-5"),
		);
		expect(page?.images).toHaveLength(7);
		expect(page?.images).toContain(
			`${baseUrl}/images/models/seedream-5-5/transparent-product.webp`,
		);
		expect(page?.images).toContain(
			`${baseUrl}/images/models/seedream-5-5/room-edit-reference.webp`,
		);
	});
	it("indexes all three real outputs and the common original on the Blog canonical only", () => {
		const entries = getPublicImageSitemapEntries(baseUrl);
		const idea = entries.find(({ url }) => url.endsWith("/blog/1980s-ai-photo"))!;
		expect(idea.images).toHaveLength(4);
		expect(idea.images.some((src) => src.endsWith("/input-adult-v1.webp"))).toBe(true);
		expect(entries.some(({ url }) => url.includes("/effects/"))).toBe(false);
	});

	it("includes both editorial illustrations under the Sheru Blog canonical", () => {
		const idea = getPublicImageSitemapEntries(baseUrl).find(({ url }) =>
			url.endsWith("/blog/sheru-bhai-ai-photo"),
		);
		expect(idea?.images).toEqual([
			`${baseUrl}/images/effects/sheru-bhai-ai-photo/with-sheru.webp`,
			`${baseUrl}/images/effects/sheru-bhai-ai-photo/become-sheru.webp`,
		]);
	});

	it("lists homepage tools and gallery images once, plus both stages of the coloring example", () => {
		const entries = getPublicImageSitemapEntries(baseUrl);
		const home = entries.find(({ url }) => url === `${baseUrl}/`)!;
		expect(home.images).toHaveLength(16);
		expect(new Set(home.images).size).toBe(home.images.length);
		for (const { id } of freeImageTools) expect(home.images).toContain(baseUrl + toolCover(id));
		expect(home.images.some((image) => image.includes("/citrus-pool-"))).toBe(false);
		expect(home.images.filter((image) => image.includes("/case-"))).toHaveLength(13);
		expect(home.images.some((image) => image.includes("case-birthday-portrait-"))).toBe(true);
		expect(home.images.some((image) => image.includes("case-tangerine-camera-"))).toBe(true);
		expect(home.images.some((image) => image.includes("case-lunar-greenhouse-"))).toBe(true);
		expect(home.images.some((image) => image.includes("case-mediterranean-room-"))).toBe(true);
		const coloring = entries.find(({ url }) => url.endsWith("/models/nano-banana-2"))!;
		expect(coloring.images).toHaveLength(6);
		expect(coloring.images.some((image) => image.includes("nano-2-coloring-before-"))).toBe(true);
		expect(coloring.images.some((image) => image.includes("nano-2-coloring-after-"))).toBe(true);
	});

	it("serves the supported XML namespace and image URLs without deprecated tags", async () => {
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", baseUrl);
		const response = GET();
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
		const xml = await response.text();
		expect(xml).toContain('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"');
		for (const { url, images } of getPublicImageSitemapEntries(baseUrl)) {
			expect(xml).toContain(`<loc>${url}</loc>`);
			for (const image of images) expect(xml).toContain(`<image:loc>${image}</image:loc>`);
		}
		expect(xml).not.toMatch(/<image:(title|caption|geo_location|license)>/);
	});
});
