import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

import { config as proxyConfig, proxy } from "../../../proxy";
import { PUBLIC_PAGE_LANGUAGES, publicPagePath } from "./indexing";
import { createPublicPageMetadata } from "./metadata";

vi.mock("@shared/lib/base-url", () => ({ getBaseUrl: () => "https://example.com" }));

function inspect(path: string, query = "") {
	const searchParams = Object.fromEntries(new URLSearchParams(query));
	return {
		metadata: createPublicPageMetadata({
			path,
			title: "Public page",
			description: "Factual content",
			index: true,
			searchParams,
		}),
		header: proxy(
			new NextRequest(`https://example.com${path}${query ? `?${query}` : ""}`),
		).headers.get("x-robots-tag"),
	};
}

describe("public HTML and HTTP indexing agree", () => {
	it.each([
		"/what-animal-do-i-look-like-ai",
		"/fashion-show-front-row-ai",
		"/hungry-cat-at-5-am-ai",
	])("indexes the clean English %s page and excludes private returns", (path) => {
		expect(proxyConfig.matcher).toContain(path);
		const canonical = "https://example.com" + path;
		for (const query of ["", "look=fox", "utm_source=share"]) {
			const { metadata, header } = inspect(path, query);
			expect(metadata.alternates).toEqual({ canonical });
			expect(metadata.robots).toEqual({ index: true, follow: true });
			expect(header).toBeNull();
		}
		for (const query of [
			"lang=de",
			"lang=fr",
			"lang=es",
			"job=test",
			"videoJob=test",
			"videoResume=1",
			"asset=",
			"guestJob=test",
			"look=fox&authDraft=test",
			"upgrade=complete",
		]) {
			const { metadata, header } = inspect(path, query);
			const follow = query.startsWith("lang=");
			expect(metadata.alternates).toEqual({ canonical });
			expect(metadata.robots).toEqual({ index: false, follow });
			expect(header).toBe(follow ? "noindex, follow" : "noindex, nofollow");
		}
	});
	it("keeps private Seedance states out of search in every language", () => {
		const path = "/seedance-2-6";
		expect(proxyConfig.matcher).toContain(path);
		for (const locale of ["en", "de", "es", "fr"]) {
			const { metadata, header } = inspect(path, "lang=" + locale + "&videoJob=private");
			expect(metadata.alternates?.canonical).toBe(
				"https://example.com" + publicPagePath(path, locale),
			);
			expect(metadata.robots).toEqual({ index: false, follow: false });
			expect(header).toBe("noindex, nofollow");
		}
	});
	it("only indexes the English public HappyWan tool and keeps private returns out of search", () => {
		const path = "/happywan";
		expect(proxyConfig.matcher).toContain(path);
		expect(inspect(path).metadata.alternates?.languages).toBeUndefined();
		expect(inspect(path).metadata.robots).toEqual({ index: true, follow: true });
		for (const query of ["lang=de", "lang=fr", "lang=es", "videoJob=private", "videoResume=1"]) {
			const { metadata, header } = inspect(path, query);
			const follow = query.startsWith("lang=");
			expect(metadata.alternates).toEqual({ canonical: "https://example.com/happywan" });
			expect(metadata.robots).toEqual({ index: false, follow });
			expect(header).toBe(follow ? "noindex, follow" : "noindex, nofollow");
		}
	});
	it("indexes the reference image editor only in English and excludes private drafts", () => {
		const path = "/reference-image-editor";
		expect(proxyConfig.matcher).toContain(path);
		const canonical = `https://example.com${path}`;
		const page = inspect(path);
		expect(page.metadata.alternates).toEqual({ canonical });
		expect(page.metadata.robots).toEqual({ index: true, follow: true });
		expect(page.header).toBeNull();
		for (const locale of ["de", "es", "fr"]) {
			const { metadata, header } = inspect(path, "lang=" + locale);
			expect(metadata.alternates).toEqual({ canonical });
			expect(metadata.robots).toEqual({ index: false, follow: true });
			expect(header).toBe("noindex, follow");
		}
		for (const query of ["asset=owned-photo", "job=private", "guestJob=private", "authDraft="]) {
			const { metadata, header } = inspect(path, query);
			expect(metadata.alternates).toEqual({ canonical });
			expect(metadata.robots).toEqual({ index: false, follow: false });
			expect(header).toBe("noindex, nofollow");
		}
	});
	it("serves the selected figurine look with a clean localized canonical", () => {
		const path = "/photo-to-figurine";
		expect(proxyConfig.matcher).toContain(path);
		const { metadata, header } = inspect(path, "lang=es&look=guitar");
		expect(metadata.alternates?.canonical).toBe(`https://example.com${path}?lang=es`);
		expect(metadata.robots).toEqual({ index: true, follow: true });
		expect(header).toBeNull();
	});
	it.each(["/gta-6-wallpaper", "/gta-loading-screen-generator"])(
		"indexes the canonical English GTA task at %s and excludes its private views",
		(path) => {
			expect(proxyConfig.matcher).toContain(path);
			const canonical = inspect(path);
			expect(canonical.metadata.robots).toEqual({ index: true, follow: true });
			expect(canonical.metadata.alternates?.canonical).toBe(`https://example.com${path}`);
			expect(canonical.header).toBeNull();
			const sceneQuery = inspect(path, "scene=neon-boulevard&format=desktop");
			expect(sceneQuery.metadata.alternates?.canonical).toBe(`https://example.com${path}`);
			const personal = inspect(path, "resume=workspace&job=private-job");
			expect(personal.metadata.robots).toEqual({ index: false, follow: false });
			expect(personal.header).toBe("noindex, nofollow");
		},
	);
	it("keeps imported template discovery unindexed until target acceptance is reviewed", () => {
		expect(proxyConfig.matcher).toContain("/video-templates/:path*");
		for (const path of ["/video-templates", "/video-templates/bulin-47"]) {
			const { metadata, header } = inspect(path);
			expect(metadata.robots).toEqual({ index: false, follow: true });
			expect(header).toBe("noindex, follow");
			const privateView = inspect(path, "asset=owned-photo");
			expect(privateView.metadata.robots).toEqual({ index: false, follow: false });
			expect(privateView.header).toBe("noindex, nofollow");
		}
	});
	it.each(["en", "de", "es", "fr"])(
		"keeps the public purchase page private to crawlers while setting its %s URL locale",
		(locale) => {
			expect(proxyConfig.matcher).toContain("/image-pass");
			const response = proxy(
				new NextRequest(`https://example.com/image-pass?lang=${locale}&intentId=private`, {
					headers: { cookie: "NEXT_LOCALE=de" },
				}),
			);
			expect(response.headers.get("x-middleware-request-x-next-intl-locale")).toBe(locale);
			expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
		},
	);
	it.each(
		Object.entries(PUBLIC_PAGE_LANGUAGES)
			.filter(([path]) => !path.startsWith("/video-templates"))
			.flatMap(([path, languages]) => languages.map((locale) => [path, locale])),
	)("indexes real translated content at %s in %s with reciprocal alternatives", (path, locale) => {
		const { metadata, header } = inspect(path!, `lang=${locale}`);
		expect(metadata.robots).toEqual({ index: true, follow: true });
		expect(header).toBeNull();
		expect(metadata.alternates?.canonical).toBe(
			`https://example.com${publicPagePath(path!, locale!)}`,
		);
		expect(metadata.alternates?.languages).toMatchObject({
			en: `https://example.com${path}`,
			"x-default": `https://example.com${path}`,
		});
	});
	it.each([
		"/docs/video-beta",
		"/happywan",
		"/blog/raindance-ai-trend",
		"/models",
		"/models/gpt-image-2",
		"/changelog",
		"/terms",
		"/photo-to-coloring-page",
		"/gta-6-wallpaper",
		"/gta-loading-screen-generator",
		"/gpt-image-2-6-flare",
		"/gpt-image-2-6-sunburst",
		"/minimax-h3-image",
		"/seedream-5-5",
		"/ai-svg-generator",
		"/ai-gif-generator",
		"/video-effects/hotel-lobby-ai",
		"/privacy",
	])("keeps untranslated main content at %s canonical to English", (path) => {
		const { metadata, header } = inspect(path, "lang=fr");
		expect(metadata.robots).toEqual({ index: false, follow: true });
		expect(header).toBe("noindex, follow");
		expect(metadata.alternates?.canonical).toBe(`https://example.com${path}`);
	});
	it.each([
		"asset",
		"guestAsset",
		"guestJob",
		"job",
		"videoJob",
		"reuseJob",
		"authDraft",
		"parentJob",
		"resume",
		"draftError",
		"upgrade",
		"returnTo",
	])("excludes personal %s state even when its value is empty", (key) => {
		for (const path of [
			"/",
			"/create",
			"/image-to-image",
			"/reference-image-editor",
			"/photo-to-coloring-page",
			"/photo-to-figurine",
			"/gpt-image-2-6-flare",
			"/gpt-image-2-6-sunburst",
			"/minimax-h3-image",
			"/ai-svg-generator",
			"/ai-gif-generator",
			"/video-effects/hotel-lobby-ai",
			"/blog/1980s-ai-photo",
		]) {
			const { metadata, header } = inspect(path, `${key}=&lang=de`);
			expect(metadata.robots, path).toEqual({ index: false, follow: false });
			expect(header, path).toBe("noindex, nofollow");
			expect(JSON.stringify(metadata.alternates?.canonical)).not.toContain(`${key}=`);
		}
	});
	it("keeps public generator mode and tracking parameters crawlable, with a clean canonical", () => {
		const { metadata, header } = inspect(
			"/create",
			"mode=video&source=navigation&utm_source=campaign",
		);
		expect(metadata.robots).toEqual({ index: true, follow: true });
		expect(header).toBeNull();
		expect(metadata.alternates?.canonical).toBe("https://example.com/create");
	});
	it.each([
		["/blog", "q=photo"],
		["/blog", "category=editing"],
		["/blog/raindance-ai-trend", "mode=duo"],
	])("deduplicates filtered content %s?%s", (path, query) => {
		const { metadata, header } = inspect(path!, query);
		expect(metadata.robots).toEqual({ index: false, follow: true });
		expect(header).toBe("noindex, follow");
	});
});
