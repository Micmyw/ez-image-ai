import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getFeaturedPhotoIdeas = vi.hoisted(() => vi.fn<() => { slug: string; title: string }[]>());
const publicLocale = vi.hoisted(() => ({ locale: "en" }));

vi.mock("../../../public-content/lib/content", () => ({ getFeaturedPhotoIdeas }));

vi.mock("next/navigation", () => ({
	usePathname: () => "/blog/1980s-ai-photo",
	useSearchParams: () => new URLSearchParams({ lang: publicLocale.locale }),
	useRouter: () => ({ prefetch: vi.fn() }),
}));
vi.mock("next-intl", () => ({
	useLocale: () => publicLocale.locale,
	useTranslations: (namespace?: string) => (key: string) =>
		[namespace, key].filter(Boolean).join("."),
}));
vi.mock("@shared/hooks/use-media-query", () => ({ useMediaQuery: () => false }));
vi.mock("@repo/ui/components/logo", () => ({ Logo: () => <span>EzImageAI</span> }));
vi.mock("./HeaderPurchaseActions", () => ({ HeaderPurchaseActions: () => null }));
vi.mock("./PublicHeaderAccount", () => ({ PublicHeaderAccount: () => null }));
vi.mock("@media/lib/image-catalog", () => ({
	imageCatalog: {
		products: [
			{ key: "image-gpt-image-2", skuMatrix: { cells: [{}] } },
			{ key: "image-seedream-5-lite", skuMatrix: { cells: [] } },
		],
	},
}));
vi.mock("fumadocs-ui/layouts/docs", () => ({
	useDocsLayout: () => ({
		slots: {
			sidebar: {
				trigger: ({ children, ...props }: { children: ReactNode }) => (
					<button {...props}>{children}</button>
				),
			},
		},
	}),
}));

import { DocsHeader } from "../../../docs/components/DocsHeader";
import { PublicFooterLinks } from "../../../public-content/components/PublicFooterLinks";
import { PublicPageShell } from "../../../public-content/components/PublicPageShell";
import { StudioToolNavigation } from "./StudioToolNavigation";

async function renderNavigation(children: ReactNode) {
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
	try {
		const stream = await renderToReadableStream(
			<QueryClientProvider client={client}>{children}</QueryClientProvider>,
		);
		return await new Response(stream).text();
	} finally {
		client.clear();
	}
}

describe("public navigation taxonomy", () => {
	beforeEach(() => {
		publicLocale.locale = "en";
		getFeaturedPhotoIdeas.mockReset();
		getFeaturedPhotoIdeas.mockReturnValue([
			{ slug: "1980s-ai-photo", title: "1980s AI Photo Ideas & Prompts" },
		]);
	});
	it.each(["en", "de", "es", "fr"])(
		"preserves the %s tool and video links in the menu and footer",
		async (locale) => {
			publicLocale.locale = locale;
			const href = `/photo-to-figurine${locale === "en" ? "" : `?lang=${locale}`}`;
			const drawer = await renderNavigation(<StudioToolNavigation drawer />);
			const footer = await renderNavigation(<PublicFooterLinks />);
			expect(drawer).toContain(`href="${href}"`);
			expect(footer).toContain(`href="${href}"`);
			for (const markup of [drawer, footer]) {
				expect(markup).toContain(
					'href="/seedance-2-6' + (locale === "en" ? "" : "?lang=" + locale) + '"',
				);
				expect(markup).toContain(
					'href="/magi-2' + (locale === "en" ? "" : "?lang=" + locale) + '"',
				);
				expect(markup.includes('href="/happywan"')).toBe(locale === "en");
				expect(markup).not.toContain("/happywan?lang=");
				for (const path of ["/compress-image", "/blur-image", "/heic-to-jpg"]) {
					expect(markup.includes('href="' + path + '"')).toBe(locale === "en");
					expect(markup).not.toContain(path + "?lang=");
				}
			}
			expect(footer.match(/data-footer-group=/g)).toHaveLength(locale === "en" ? 6 : 5);
			expect(drawer.includes('data-navigation-group="tools"')).toBe(locale !== "en");
			expect(drawer.includes('data-navigation-group="free"')).toBe(locale === "en");
		},
	);

	it("gives mobile readers the template directory alongside existing generators and guides", async () => {
		const markup = await renderNavigation(<StudioToolNavigation drawer />);
		const groups = [...markup.matchAll(/data-navigation-group="([^"]+)"/g)].map(
			(match) => match[1],
		);
		expect(groups).toEqual(["image", "video", "free", "models", "resources"]);
		const toolGroup = markup.match(
			/<details[^>]*data-navigation-group="image"[\s\S]*?<\/details>/,
		)?.[0];
		expect(toolGroup).toContain('href="/create"');
		expect(toolGroup).toContain('href="/photo-to-coloring-page"');
		const free = markup.match(/<details[^>]*data-navigation-group="free"[\s\S]*?<\/details>/)?.[0];
		expect(free).toContain("Free Tools");
		expect(free?.match(/<a /g)).toHaveLength(3);
		expect(free).not.toContain('href="/create"');
		const videoGroup = markup.match(
			/<details[^>]*data-navigation-group="video"[\s\S]*?<\/details>/,
		)?.[0];
		expect(videoGroup).toContain('href="/create?mode=video"');
		expect(videoGroup).toContain('href="/video-templates"');
		expect(videoGroup).toContain('href="/video-effects/hotel-lobby-ai"');
		expect(videoGroup).toContain('href="/blog/raindance-ai-trend"');
		expect(videoGroup).toContain('href="/docs/video-beta"');
		expect(videoGroup).not.toMatch(/rumpelstiltskin|lip-sync|upscal|text-to-video|image-to-video/);
		expect(toolGroup).not.toContain('href="/blog"');
		expect(toolGroup).not.toContain("/effects");
		expect(markup).toContain('href="/minimax-h3-image"');
		expect(markup).toContain('href="/seedream-5-5"');
		expect(markup).toContain('href="/gpt-image-2-6-flare"');
		expect(markup).toContain('href="/gpt-image-2-6-sunburst"');
		const resourceGroup = markup.match(
			/<details[^>]*data-navigation-group="resources"[\s\S]*?<\/details>/,
		)?.[0];
		expect(resourceGroup).toContain('href="/blog"');
		expect(resourceGroup).toContain('href="/examples"');
		expect(resourceGroup).toContain('href="/docs"');
	});

	it("keeps available model routes and omits models without usable options", async () => {
		const markup = await renderNavigation(<StudioToolNavigation sidebar />);
		expect(markup).toContain('href="/models/gpt-image-2"');
		expect(markup).toContain('href="/models"');
		expect(markup).not.toContain('href="/models/seedream-5-lite"');
		expect(markup).not.toContain("/effects");
	});

	it.each([
		[
			"editorial pages",
			<PublicPageShell key="editorial-pages" title="Photo ideas" description="Ideas and guides">
				<p>Article</p>
			</PublicPageShell>,
		],
		["Docs", <DocsHeader key="docs" />],
	])("renders the same five menus on %s with the root query provider", async (_label, element) => {
		const markup = await renderNavigation(element);
		for (const group of ["image", "video", "free", "models", "resources"])
			expect(markup).toContain(`data-test="studio-${group}-menu"`);
		expect(markup).toContain('href="/pricing"');
		expect(markup).not.toContain('href="/effects"');
	});

	it("places the 1980s article under Resources and separates legal links", async () => {
		const markup = await renderNavigation(<PublicFooterLinks />);
		const resources = markup.match(/<nav[^>]*data-footer-group="resources"[\s\S]*?<\/nav>/)?.[0];
		const tools = markup.match(/<nav[^>]*data-footer-group="tools"[\s\S]*?<\/nav>/)?.[0];
		expect(resources).toContain('href="/blog/1980s-ai-photo"');
		expect(tools).not.toContain("1980s");
		expect(markup.match(/data-footer-group=/g)).toHaveLength(6);
		expect(markup).toContain('class="public-footer-legal"');
		expect(markup).toContain('href="/privacy"');
		expect(markup).toContain('href="/terms"');
		expect(markup).not.toContain("/effects");
	});

	it("does not expose a Photo Idea when the published featured reader returns none", async () => {
		getFeaturedPhotoIdeas.mockReturnValue([]);
		const markup = await renderNavigation(<PublicFooterLinks />);
		expect(getFeaturedPhotoIdeas).toHaveBeenCalledWith("en", 2);
		expect(markup).not.toContain("/blog/1980s-ai-photo");
		expect(markup).not.toContain("1980s AI Photo");
		expect(markup).toContain('href="/blog"');
		expect(markup.match(/data-footer-group=/g)).toHaveLength(6);
	});
});
