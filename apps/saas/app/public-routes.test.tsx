import type { Metadata } from "next";
import type { ReactElement, ReactNode } from "react";
import { renderToReadableStream as renderStream } from "react-dom/server";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import marketing from "../../../packages/i18n/translations/en/marketing.json";
import saas from "../../../packages/i18n/translations/en/saas.json";
import video from "../../../packages/i18n/translations/en/video.json";

// React caches one session for the shell and all workspaces in a request.
const sessionMock = vi.hoisted(() => vi.fn());
beforeEach(() => {
	sessionMock.mockResolvedValue(null);
});
const registeredFilters = vi.hoisted(() => vi.fn());
vi.mock("next/headers", () => ({
	headers: async () =>
		new Headers({ "x-next-intl-locale": "en", cookie: "better-auth.session_token=test" }),
}));
vi.mock("@auth/lib/server", () => ({ getSession: sessionMock }));
vi.mock("@auth/hooks/use-session", () => ({ useSession: () => ({ user: null }) }));
vi.mock("@auth/lib/api", () => ({ useSessionQuery: () => ({ isPending: true }) }));
vi.mock("next/navigation", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/navigation")>()),
	useSearchParams: () => new URLSearchParams(),
	useRouter: () => ({ push: vi.fn() }),
	permanentRedirect: (url: string) => {
		throw new Error(`REDIRECT ${url}`);
	},
}));
vi.mock("@shared/components/studio/PublicHeaderAccount", () => ({
	PublicHeaderAccount: () => <div data-public-account-controls="" />,
}));
// Navigation interactions have their own router/query-provider coverage.
vi.mock("@shared/components/studio/StudioToolNavigation", () => ({
	StudioToolNavigation: () => <div data-public-tool-navigation="" />,
}));
vi.mock("@shared/components/studio/StudioShell", () => ({
	StudioShell: ({ children }: { children: ReactNode }) => (
		<div data-studio-shell="">{children}</div>
	),
}));
vi.mock("@shared/components/RegisteredWorkspaceBoundary", () => ({
	RegisteredWorkspaceBoundary: ({ children }: { children: ReactNode }) => (
		<div data-registered-boundary="">{children}</div>
	),
}));
vi.mock("@shared/components/MainAccountBoundary", () => ({
	MainAccountBoundary: ({ children }: { children: ReactNode }) => (
		<div data-account-gates="">{children}</div>
	),
}));
vi.mock("@media/components/editor/RegisteredEditor", () => ({
	RegisteredEditor: ({ searchParams }: { searchParams: Promise<unknown> }) => {
		registeredFilters(searchParams);
		return <div data-test="registered-generator" />;
	},
}));
// These contracts exercise the server-owned account gates. The real client
// workbench waits for public preset restoration before mounting this child.
vi.mock("../modules/gta/components/GtaWorkbench", () => ({
	GtaWorkbench: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
const { canonicalOrigin } = vi.hoisted(() => ({
	canonicalOrigin: "https://www.ezpic.test",
}));

vi.mock("@shared/lib/base-url", () => ({
	getBaseUrl: () => canonicalOrigin,
}));

vi.mock("@repo/config/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/config/client")>()),
	getPlanUsageEstimate: () => ({
		minimumImageEdits: 4,
		maximumImageEdits: 10,
		minimumCreditsPerImage: 5,
		maximumCreditsPerImage: 17,
	}),
	getPublicConfig: () => ({
		brand: {
			siteDescription: "Private AI image editing",
			siteName: "EzImageAI",
		},
	}),
	PLAN_ENTITLEMENTS: [
		{
			id: "free",
			monthlyCredits: 25,
			maximumInputBytes: 10 * 1024 * 1024,
			allowedProducts: ["image-fast"],
			prices: [],
		},
		{
			id: "creator",
			monthlyCredits: 700,
			maximumInputBytes: 20 * 1024 * 1024,
			allowedProducts: ["image-fast", "image-quality"],
			prices: [
				{ amount: 19, currency: "USD", interval: "month" },
				{ amount: 114, currency: "USD", interval: "year" },
			],
		},
		{
			id: "ultimate",
			monthlyCredits: 1_800,
			maximumInputBytes: 20 * 1024 * 1024,
			allowedProducts: ["image-fast", "image-quality"],
			prices: [
				{ amount: 49, currency: "USD", interval: "month" },
				{ amount: 294, currency: "USD", interval: "year" },
			],
		},
		{
			id: "studio",
			monthlyCredits: 3_000,
			maximumInputBytes: 20 * 1024 * 1024,
			allowedProducts: ["image-fast", "image-quality"],
			prices: [
				{ amount: 79, currency: "USD", interval: "month" },
				{ amount: 474, currency: "USD", interval: "year" },
			],
		},
	],
	PUBLIC_CREDIT_PACKS: [
		{
			packKey: "credits-1500",
			baseCredits: 1_500,
			subscriberCredits: 1_800,
			subscriberBonusPercent: 20,
			price: { amount: 59, currency: "USD" },
			expiryMonths: 6,
		},
		{
			packKey: "credits-3000",
			baseCredits: 3_000,
			subscriberCredits: 3_600,
			subscriberBonusPercent: 20,
			price: { amount: 109, currency: "USD" },
			expiryMonths: 6,
		},
		{
			packKey: "credits-5000",
			baseCredits: 5_000,
			subscriberCredits: 6_000,
			subscriberBonusPercent: 20,
			price: { amount: 169, currency: "USD" },
			expiryMonths: 6,
		},
		{
			packKey: "credits-8000",
			baseCredits: 8_000,
			subscriberCredits: 9_600,
			subscriberBonusPercent: 20,
			price: { amount: 259, currency: "USD" },
			expiryMonths: 6,
		},
	],
}));

vi.mock("@config", () => ({
	config: {
		appDescription: "Private AI image editing",
		appName: "EzImageAI",
		supportEmail: "support@ezpic.test",
	},
}));

vi.mock("next-intl/server", () => ({
	getLocale: async () => "en",
	getMessages: async () => ({ ...saas, ...video }),
	getTranslations: async () => createTranslator(),
	setRequestLocale: vi.fn(),
}));

vi.mock("next-intl", () => ({
	NextIntlClientProvider: ({ children }: { children: ReactNode }) => children,
	useLocale: () => "en",
	useMessages: () => ({ figurine: {} }),
	useTranslations: () => createTranslator(),
}));

vi.mock("next/link", () => ({
	default: ({ children, href }: { children: ReactNode; href: string }) => (
		<a href={href}>{children}</a>
	),
}));

// Vitest does not load Next's image configuration; browser checks cover optimization.
vi.mock("next/image", () => ({
	default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}));

vi.mock("@repo/ui/components/logo", () => ({
	Logo: ({ label }: { label?: string }) => <span>{label}</span>,
}));

vi.mock("../modules/landing/components/LandingGenerator", () => ({
	LandingGenerator: ({ requireReference = false }: { requireReference?: boolean }) => (
		<div data-test="landing-generator" data-require-reference={requireReference} />
	),
}));

vi.mock("../modules/landing/components/BeforeAfterDemo", () => ({
	BeforeAfterDemo: () => <section id="before-after" />,
}));
vi.mock("../modules/landing/components/EditingUseCases", () => ({
	EditingUseCases: () => <section id="editing-use-cases" />,
}));

vi.mock("../modules/landing/components/ShowcaseSection", () => ({
	ShowcaseSection: ({ standalone = false }: { standalone?: boolean }) =>
		standalone ? <h1>AI Image Editing Examples</h1> : <section id="examples" />,
}));

vi.mock("../modules/landing/components/CreatorWorkflowsSection", () => ({
	CreatorWorkflowsSection: () => <section id="creator-workflows" />,
}));

vi.mock("../modules/payments/components/CreditPackCheckoutActions", () => ({
	CreditPackCheckoutActions: () => <div data-test="credit-pack-checkout-actions" />,
	CreditPackPaymentOptions: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { config as authConfig } from "../../../packages/auth/config";
import { freeImageTools } from "../modules/free-tools/catalog";
import { screenshotUrl, toolContent } from "../modules/free-tools/content";
import { GTA_PAGES } from "../modules/gta/lib/config";
import { GTA_EXAMPLES } from "../modules/gta/lib/examples";
import {
	GPT_IMAGE_2_6_EXAMPLES,
	type GptImageVariant,
} from "../modules/image-tools/lib/gpt-image-2-6-examples";
import { IMAGE_TOOL_PAGES } from "../modules/image-tools/lib/tool-pages";
import { LandingPage } from "../modules/landing/components/LandingPage";
import { HOME_FAQ_KEYS, PRICING_FAQ_KEYS } from "../modules/landing/lib/faq";
import { ApiClientProvider } from "../modules/shared/components/ApiClientProvider";
import PricingPage from "./(public)/pricing/page";
import CreatePage, { generateMetadata as createMetadata } from "./create/page";
import HomePage from "./page";

// Pages are rendered without RootLayout here; preserve its real query context.
async function renderToStaticMarkup(page: ReactNode) {
	const stream = await renderToReadableStream(page);
	await stream.allReady;
	return new Response(stream).text();
}
function renderToReadableStream(page: ReactNode) {
	return renderStream(<ApiClientProvider>{page}</ApiClientProvider>);
}

type PublicPageModule = {
	default: (props?: unknown) => ReactElement | Promise<ReactElement>;
	generateMetadata?: (props?: unknown) => Metadata | Promise<Metadata>;
	metadata?: Metadata;
};

type ImageToolPageModule =
	| typeof import("./(public)/minimax-h3-image/page")
	| typeof import("./(public)/seedream-5-5/page")
	| typeof import("./(public)/gpt-image-2-6-flare/page")
	| typeof import("./(public)/gpt-image-2-6-sunburst/page")
	| typeof import("./(public)/ai-svg-generator/page")
	| typeof import("./(public)/ai-gif-generator/page");

type BlogPageModule = PublicPageModule & {
	generateStaticParams?: () =>
		| Array<{ path: string | string[] }>
		| Promise<Array<{ path: string | string[] }>>;
};

type LegalPage = {
	body: string;
	locale: string;
	title: string;
};

type PublicContentModule = {
	getLegalPageByPath: (
		path: string,
		options: { locale: string },
	) => LegalPage | null | Promise<LegalPage | null>;
};

const publicRoutes = [
	{ modulePath: "./page", path: "/", robots: "index" },
	{ modulePath: "./(public)/examples/page", path: "/examples", robots: "index" },
	{ modulePath: "./(public)/seedance-2-6/page", path: "/seedance-2-6", robots: "index" },
	{ modulePath: "./(public)/image-to-image/page", path: "/image-to-image", robots: "index" },
	{
		modulePath: "./(public)/reference-image-editor/page",
		path: "/reference-image-editor",
		robots: "index",
	},
	{ modulePath: "./(public)/compress-image/page", path: "/compress-image", robots: "index" },
	{ modulePath: "./(public)/blur-image/page", path: "/blur-image", robots: "index" },
	{ modulePath: "./(public)/heic-to-jpg/page", path: "/heic-to-jpg", robots: "index" },
	{ modulePath: "./(public)/photo-to-figurine/page", path: "/photo-to-figurine", robots: "index" },
	{
		modulePath: "./(public)/what-animal-do-i-look-like-ai/page",
		path: "/what-animal-do-i-look-like-ai",
		robots: "index",
	},
	{
		modulePath: "./(public)/hungry-cat-at-5-am-ai/page",
		path: "/hungry-cat-at-5-am-ai",
		robots: "index",
	},
	{
		modulePath: "./(public)/fashion-show-front-row-ai/page",
		path: "/fashion-show-front-row-ai",
		robots: "index",
	},
	{
		modulePath: "./(public)/gpt-image-2-6-flare/page",
		path: "/gpt-image-2-6-flare",
		robots: "index",
	},
	{
		modulePath: "./(public)/gpt-image-2-6-sunburst/page",
		path: "/gpt-image-2-6-sunburst",
		robots: "index",
	},
	{ modulePath: "./(public)/minimax-h3-image/page", path: "/minimax-h3-image", robots: "index" },
	{ modulePath: "./(public)/nano-banana-3/page", path: "/nano-banana-3", robots: "index" },
	{ modulePath: "./(public)/seedream-5-5/page", path: "/seedream-5-5", robots: "index" },
	{ modulePath: "./(public)/ai-svg-generator/page", path: "/ai-svg-generator", robots: "index" },
	{ modulePath: "./(public)/ai-gif-generator/page", path: "/ai-gif-generator", robots: "index" },
	{
		modulePath: "./(public)/christmas-wallpaper/page",
		path: "/christmas-wallpaper",
		robots: "index",
	},
	{
		modulePath: "./(public)/gta-6-wallpaper/page",
		path: "/gta-6-wallpaper",
		robots: "index",
	},
	{
		modulePath: "./(public)/gta-loading-screen-generator/page",
		path: "/gta-loading-screen-generator",
		robots: "index",
	},
	{ modulePath: "./(public)/pricing/page", path: "/pricing", robots: "index" },
	{ modulePath: "./(public)/privacy/page", path: "/privacy", robots: "index" },
	{ modulePath: "./(public)/terms/page", path: "/terms", robots: "index" },
	{ modulePath: "./(public)/blog/page", path: "/blog", robots: "index" },
	{ modulePath: "./(public)/changelog/page", path: "/changelog", robots: "index" },
	{ modulePath: "./(public)/contact/page", path: "/contact", robots: "index" },
] as const;

const legalFallbackCases = [
	{ documentPath: "privacy-policy", locale: "es", reason: "missing" },
	{ documentPath: "privacy-policy", locale: "fr", reason: "missing" },
	{ documentPath: "terms", locale: "de", reason: "placeholder" },
	{ documentPath: "terms", locale: "es", reason: "missing" },
	{ documentPath: "terms", locale: "fr", reason: "missing" },
] as const;

describe("consolidated public route contract", () => {
	it.each(freeImageTools)(
		"serves a browser tool at $href without mounting an AI editor",
		async ({ id, href, englishLabel }) => {
			const route = await loadOptionalModule<PublicPageModule>(`./(public)${href}/page`);
			expect(route).toBeTruthy();
			if (!route) return;
			const html = await renderToStaticMarkup(await route.default({}));
			expect(html).not.toMatch(/data-test="(?:landing|registered)-generator"/);
			expect(html).toContain('aria-label="Select local images"');
			expect(html).toContain('aria-label="Compare before and after"');
			expect(html).toContain('data-clarity-mask="true"');
			expect(html).toContain('data-tool-guide=""');
			expect(html.indexOf('id="tool"')).toBeLessThan(html.indexOf("data-tool-guide"));
			expect(html.indexOf('id="tool"')).toBeLessThan(html.indexOf("Common questions"));
			for (const link of freeImageTools) {
				if (link.href !== href)
					expect(html.slice(html.indexOf("More free image tools"))).toContain(
						`href="${link.href}"`,
					);
			}
			const schema = html.match(/<script type="application\/ld\+json">([\s\S]+?)<\/script>/)?.[1];
			const [app, faq] = JSON.parse(schema!)["@graph"];
			const screenshots = toolContent[id].guide.map(
				({ shot }) => canonicalOrigin + screenshotUrl(shot),
			);
			expect(app.screenshot).toEqual(screenshots);
			expect(app.image).toBe(screenshots[0]);
			expect(new Set(screenshots).size).toBe(id === "heic" ? 4 : 3);
			expect(app).toMatchObject({
				"@type": "WebApplication",
				url: canonicalOrigin + href,
				name: englishLabel,
				inLanguage: "en",
				isAccessibleForFree: true,
				offers: { price: "0" },
			});
			expect(faq["@type"]).toBe("FAQPage");
			expect(faq.mainEntity).toHaveLength(toolContent[id].faq.length);
			const visible = html.replace(/<script[\s\S]*?<\/script>/g, "");
			for (const chapter of toolContent[id].guide) {
				expect(visible).toContain(`id="${chapter.id}"`);
				expect(visible).toContain(`href="#${chapter.id}"`);
				expect(visible).toContain(chapter.heading);
				expect(visible).toContain(`src="${screenshotUrl(chapter.shot)}"`);
				expect(visible).toContain(chapter.shot.alt);
				expect(visible).toContain(chapter.shot.caption);
			}
			for (const item of faq.mainEntity) {
				expect(visible).toContain(item.name);
				expect(visible).toContain(item.acceptedAnswer.text);
			}
			for (const search of [{ lang: "de" }, { lang: "fr" }, { lang: "es" }, { job: "" }]) {
				const props = { searchParams: Promise.resolve(search) };
				const metadata = await resolveMetadata(route, props);
				expect(metadata?.alternates?.canonical).toBe(canonicalOrigin + href);
				expect(metadata?.alternates?.languages).toBeUndefined();
				expect(metadata?.robots).toEqual({ index: false, follow: !("job" in search) });
				expect(await renderToStaticMarkup(await route.default(props))).not.toContain(
					'"@type":"WebApplication"',
				);
			}
		},
	);

	it.each(Object.entries(GTA_PAGES))(
		"keeps the %s artwork task distinct with its own canonical and SSR content",
		async (intent, content) => {
			const pageModule = await loadOptionalModule<PublicPageModule>(
				`./(public)${content.path}/page`,
			);
			expect(pageModule).not.toBeNull();
			if (!pageModule) return;
			const metadata = await resolveMetadata(pageModule);
			expect(metadata?.title).toEqual({ absolute: content.title });
			expectMetadata(metadata!, content.path, "index");
			const markup = await renderToStaticMarkup(await pageModule.default({}));
			expect(markup).toContain(content.h1);
			expect(markup).toContain('data-test="landing-generator"');
			expect(markup).toContain('id="gta-comparisons"');
			expect(markup).toContain('id="gta-how-title"');
			expect(markup).toContain('id="gta-faq-title"');
			expect(markup).toContain("Style preview");
			const other = GTA_PAGES[intent === "wallpaper" ? "loading-art" : "wallpaper"];
			expect(markup).toContain(`href="${other.path}"`);
			for (const example of GTA_EXAMPLES.filter(
				(item) => item.intent === intent && item.sourceSrc,
			)) {
				expect(markup).toContain(`src="${example.sourceSrc}"`);
				expect(markup).toContain(`src="${example.src}"`);
			}
			const privateMetadata = await resolveMetadata(pageModule, {
				searchParams: Promise.resolve({ resume: "workspace", job: "private-job" }),
			});
			expect(privateMetadata?.robots).toEqual({ index: false, follow: false });
			expect(privateMetadata?.alternates?.canonical).toBe(`${canonicalOrigin}${content.path}`);
			const fallback = await resolveMetadata(pageModule, {
				searchParams: Promise.resolve({ lang: "de" }),
			});
			expect(fallback?.robots).toEqual({ index: false, follow: true });
			expect(fallback?.alternates?.canonical).toBe(`${canonicalOrigin}${content.path}`);
		},
	);

	it.each(Object.values(GTA_PAGES))(
		"retains the registered editor account gates at $path",
		async ({ path }) => {
			const pageModule = await loadOptionalModule<PublicPageModule>(`./(public)${path}/page`);
			expect(pageModule).not.toBeNull();
			if (!pageModule) return;
			sessionMock.mockResolvedValue({ user: { id: "registered", isAnonymous: false } });
			const markup = await renderToStaticMarkup(await pageModule.default({}));
			expect(markup).toContain('data-test="registered-generator"');
			expect(markup).toContain("data-account-gates");
			expect(markup).toContain("data-registered-boundary");
			expect(markup).not.toContain('data-test="landing-generator"');
		},
	);
	it("requires the image tool props object for Next production page validation", () => {
		// Next accepts optional searchParams, but its production FirstArg check rejects undefined props.
		expectTypeOf<Parameters<ImageToolPageModule["default"]>[0]>().toBeObject();
		expectTypeOf<Parameters<ImageToolPageModule["generateMetadata"]>[0]>().toBeObject();
	});

	it.each(Object.entries(IMAGE_TOOL_PAGES))(
		"mounts the working editor before guides and keeps visible FAQs aligned for %s",
		async (key, content) => {
			const pageModule = await loadOptionalModule<PublicPageModule>(`./(public)/${key}/page`);
			expect(pageModule).not.toBeNull();
			if (!pageModule) return;
			const markup = await renderToStaticMarkup(await pageModule.default({}));
			expect(markup).toContain('data-test="landing-generator"');
			expect(markup.indexOf('data-test="landing-generator"')).toBeLessThan(
				markup.indexOf('id="tool-steps-title"'),
			);
			expect(markup.match(/<h1\b/g)).toHaveLength(1);
			const script = markup.match(/<script type="application\/ld\+json">([\s\S]+?)<\/script>/)?.[1];
			expect(script).toBeDefined();
			const faq = JSON.parse(script!)["@graph"].find(
				(node: { "@type": string }) => node["@type"] === "FAQPage",
			);
			expect(faq.mainEntity).toHaveLength(content.faq.length);
			for (const item of faq.mainEntity) {
				expect(markup).toContain(`<summary>${item.name}</summary>`);
				expect(item.acceptedAnswer.text).toBe(
					content.faq.find((visible) => visible.question === item.name)?.answer,
				);
			}
			for (const related of Object.values(IMAGE_TOOL_PAGES))
				expect(markup).toContain(`href="${related.path}"`);
			expect(markup).not.toContain('href="https://kie.ai');
			expect(markup).not.toContain("Where do the examples come from?");
			expect(markup).not.toContain("verified output examples");
			if (key.startsWith("gpt-image-2-6-")) {
				const variant = key.slice("gpt-image-2-6-".length) as GptImageVariant;
				const examples = GPT_IMAGE_2_6_EXAMPLES[variant];
				expect(markup).toContain('data-model-hero="gpt-' + variant + '"');
				expect(markup).toContain('aria-label="' + content.heading + '"');
				expect(markup.indexOf('id="tool-prompts-title"')).toBeLessThan(
					markup.indexOf('id="tool-steps-title"'),
				);
				expect(markup.match(/data-model-example=/g)).toHaveLength(examples.length);
				expect(markup.match(/class="example-prompt-view"/g)).toHaveLength(examples.length);
				for (const example of examples) expect(markup).toContain(example.image.src);
				const other = variant === "flare" ? "sunburst" : "flare";
				expect(markup).not.toContain('src="/images/models/gpt-image-2-6-' + other + "/");
				if (variant === "sunburst")
					expect(markup).toContain("An iridescent paper hummingbird in a 9-frame loop.");
				expect(markup).not.toContain('src="/images/models/gpt-image-2-6/origami-hummingbird.gif"');
			}
			if (content.showPassOffer !== false) {
				expect(markup).toContain('href="/image-pass"');
				const passFaq = faq.mainEntity.find(
					(item: { name: string }) =>
						item.name === "Does the $2.99 pack cover GPT Image 2.6, SVG and GIF?",
				);
				expect(passFaq?.acceptedAnswer.text).toContain("remaining uses from existing $2.99 packs");
				expect(passFaq?.acceptedAnswer.text).toContain("PNG or JPEG at 1K, 2K or 4K, static SVG");
				expect(passFaq?.acceptedAnswer.text).toContain("One successful result uses one pass");
				expect(passFaq?.acceptedAnswer.text).toContain("a whole GIF regardless of its frame count");
			} else if (key === "minimax-h3-image") {
				expect(markup.indexOf('id="tool-prompts-title"')).toBeLessThan(
					markup.indexOf('id="tool-steps-title"'),
				);
				expect(markup).toContain("cloud-sanctuary-ezpic-1k.webp");
				expect(markup).toContain("1K: 5 credits · 2K: 10 credits · 4K: 20 credits");
				expect(markup).not.toContain("use new or remaining $2.99 pack passes");
				expect(markup).not.toContain("not verified output examples");
				expect(markup).toContain('src="/images/models/minimax-h3/cafe-night-reference.webp"');
			} else if (key === "seedream-5-5") {
				expect(markup).toContain('data-seedream-demo=""');
				expect(markup).toContain("/images/models/seedream-5-5/media-io-demo-poster.jpg");
				expect(markup).toContain('aria-label="Seedream 5.5 editing demo"');
				expect(markup).toContain("One photo. A new look with every edit.");
				expect(markup).not.toContain("Demo: Media.io");
				expect(markup).not.toContain('href="https://www.media.io/');
				expect(markup.indexOf('id="tool-prompts-title"')).toBeLessThan(
					markup.indexOf('id="tool-steps-title"'),
				);
				expect(markup).toContain("1K: 8 credits · 1.5K: 12 credits · 2K: 20 credits");
				expect(markup).toContain('class="seedream-cutout-checkerboard"');
				expect(markup).toContain('src="/images/models/seedream-5-5/room-edit-reference.webp"');
				expect(markup).toContain(
					'src="/images/models/seedream-5-5/transparent-product-reference.webp"',
				);
				expect(markup).not.toContain("Made with MiniMax H3");
				expect(markup).not.toContain("use new or remaining $2.99 pack passes");
				expect(markup).not.toContain("not verified output examples");
			}
			if (key === "minimax-h3-image" || key.startsWith("gpt-image-2-6-")) {
				expect(markup).toContain('id="related-photo-ideas-title"');
				expect(markup).toContain('href="/blog/sheru-bhai-ai-photo"');
				expect(markup).toContain('href="/blog/sheru-bhai-ai-photo?preset=with-sheru#image-editor"');
				expect(markup).toContain(
					'href="/blog/sheru-bhai-ai-photo?preset=become-sheru#image-editor"',
				);
				expect(markup).toContain("Turn me into Sheru");
				expect(markup).toContain("Both Sheru looks use Nano Banana 2.");
			} else {
				expect(markup).not.toContain('id="related-photo-ideas-title"');
			}
			expect(markup).not.toContain("these new tools do not expand an existing pass");
			const privateMetadata = await resolveMetadata(pageModule, {
				searchParams: Promise.resolve({ job: "private-job" }),
			});
			expect(privateMetadata?.robots).toEqual({ index: false, follow: false });
			expect(privateMetadata?.alternates?.canonical).toBe(`${canonicalOrigin}${content.path}`);
			const fallbackMetadata = await resolveMetadata(pageModule, {
				searchParams: Promise.resolve({ lang: "fr" }),
			});
			expect(fallbackMetadata?.robots).toEqual({ index: false, follow: true });
			expect(fallbackMetadata?.alternates?.languages).toBeUndefined();
		},
	);

	it.each(["flare", "sunburst"] as const)(
		"keeps GPT Image 2.6 %s inside the existing registered account gates",
		async (variant) => {
			const { default: Page } =
				variant === "flare"
					? await import("./(public)/gpt-image-2-6-flare/page")
					: await import("./(public)/gpt-image-2-6-sunburst/page");
			sessionMock.mockResolvedValue({ user: { id: "registered", isAnonymous: false } });
			const html = await renderToStaticMarkup(<Page />);
			expect(html).toContain('data-test="registered-generator"');
			expect(html).toContain("data-account-gates");
			expect(html).toContain("data-registered-boundary");
			expect(html).not.toContain('data-test="landing-generator"');
		},
	);

	it("redirects legacy GPT model links while retaining private continuation parameters", async () => {
		const { default: Page } = await import("./(public)/gpt-image-2-6/page");
		await expect(
			Page({
				searchParams: Promise.resolve({
					model: "image-gpt-image-2-6-sunburst",
					job: "private-job",
					lang: "de",
				}),
			}),
		).rejects.toThrow(
			"REDIRECT /gpt-image-2-6-sunburst?model=image-gpt-image-2-6-sunburst&job=private-job&lang=de",
		);
		await expect(Page({})).rejects.toThrow("REDIRECT /gpt-image-2-6-flare");
	});

	it("gives image-to-image its own EzImageAI title and canonical", async () => {
		const pageModule = await loadOptionalModule<PublicPageModule>("./(public)/image-to-image/page");
		expect(pageModule).not.toBeNull();
		if (!pageModule) return;
		const metadata = await resolveMetadata(pageModule);
		expect(metadata?.title).toEqual({ absolute: "Image to Image AI Generator | EzImageAI" });
		expect(metadata?.openGraph?.title).toBe("Image to Image AI Generator | EzImageAI");
		expect(metadata?.twitter?.title).toBe("Image to Image AI Generator | EzImageAI");
		expectMetadata(metadata!, "/image-to-image", "index");
	});

	it.each(publicRoutes)("exports explicit metadata and one h1 for $path", async (route) => {
		const pageModule = await loadOptionalModule<PublicPageModule>(route.modulePath);
		expect(pageModule, `${route.path} must be implemented by apps/saas`).not.toBeNull();
		if (!pageModule) return;

		const metadata = await resolveMetadata(pageModule);
		expect(metadata, `${route.path} must own explicit metadata`).toBeDefined();
		if (!metadata) return;
		expectMetadata(metadata, route.path, route.robots);
		if (route.path === "/") {
			expect(metadata.title).toEqual({
				absolute: "AI Image Editor — Prompt Editing | EzImageAI",
			});
			expect(metadata.description).toBe(
				"AI image editor: edit photos with prompts beyond fixed templates. Private images and clear credits; safety and usage limits apply.",
			);
			expect(metadata.openGraph?.title).toEqual((metadata.title as { absolute: string }).absolute);
			expect(metadata.twitter?.title).toEqual(metadata.openGraph?.title);
			expect(metadata.openGraph?.description).toBe(metadata.description);
			expect(metadata.twitter?.description).toBe(metadata.description);
			expect(JSON.stringify(metadata)).not.toMatch(/unrestricted|uncensored/i);
		}

		const page = route.path === "/" ? await LandingPage() : await pageModule.default({});
		const markup = await renderToStaticMarkup(page);
		expect(markup.match(/<h1(?:\s|>)/g) ?? []).toHaveLength(1);
		expect(markup).not.toMatch(
			/acme|lorem ipsum|favorite things|awesome second post|picsum\.photos/i,
		);
		if (route.path === "/contact") {
			expect(markup).not.toContain("<form");
			expect(markup).toContain('href="mailto:support@ezpic.test"');
		}
	});

	it("exports factual metadata and one h1 for a stable Blog article", async () => {
		const pageModule = await loadOptionalModule<BlogPageModule>("./(public)/blog/[...path]/page");
		expect(pageModule, "the SaaS Blog article page module must exist").not.toBeNull();
		if (!pageModule) return;

		expect(pageModule.generateStaticParams).toBeTypeOf("function");
		if (!pageModule.generateStaticParams) return;
		const generatedParams = await pageModule.generateStaticParams();
		expect(
			generatedParams.length,
			"at least one factual Blog article must be published",
		).toBeGreaterThan(0);
		const firstArticle = generatedParams[0];
		if (!firstArticle) return;

		const segments = Array.isArray(firstArticle.path) ? firstArticle.path : [firstArticle.path];
		expect(segments.every((segment) => /^[a-z0-9][a-z0-9-]*$/.test(segment))).toBe(true);
		const path = `/blog/${segments.join("/")}`;
		expect(path).not.toMatch(/favorite-things|awesome-second-post/i);
		const props = { params: Promise.resolve({ path: segments }) };
		const metadata = await resolveMetadata(pageModule, props);
		expect(metadata, `${path} must own explicit metadata`).toBeDefined();
		if (!metadata) return;
		expectMetadata(metadata, path, "index");

		const markup = await renderToStaticMarkup(await pageModule.default(props));
		expect(markup.match(/<h1(?:\s|>)/g) ?? []).toHaveLength(1);
		expect(`${JSON.stringify(metadata)} ${markup}`).not.toMatch(
			/acme|lorem ipsum|favorite things|awesome second post|picsum\.photos/i,
		);
	});

	it("publishes the Q4 guide with official access and no substitute generator", async () => {
		const pageModule = await loadOptionalModule<BlogPageModule>("./(public)/blog/[...path]/page");
		expect(pageModule).not.toBeNull();
		if (!pageModule) return;
		const props = { params: Promise.resolve({ path: ["vidu-q4-preview"] }) };
		const metadata = await resolveMetadata(pageModule, props);
		expectMetadata(metadata!, "/blog/vidu-q4-preview", "index");
		expect(metadata?.title).toEqual({
			absolute: "Vidu Q4 Preview: Features, Pricing & API Guide | EzImageAI",
		});
		const markup = await renderToStaticMarkup(await pageModule.default(props));
		expect(markup.match(/<h1(?:\s|>)/g) ?? []).toHaveLength(1);
		expect(markup).toContain("EzImageAI does not currently offer Vidu Q4 Preview");
		expect(markup).toContain('href="https://www.vidu.com/vidu-q4"');
		expect(markup).toContain('href="/create?mode=video"');
		expect(markup).toContain("untested prompt ideas");
		expect(markup).toContain('"@type":"BlogPosting"');
		expect(markup).toContain('"@type":"BreadcrumbList"');
		expect(markup).not.toMatch(
			/data-test="(?:landing|registered)-generator"|"@type":"(?:Offer|Review|FAQPage)"/,
		);
		const fallbackMetadata = await resolveMetadata(pageModule, {
			...props,
			searchParams: Promise.resolve({ lang: "de" }),
		});
		expectMetadata(fallbackMetadata!, "/blog/vidu-q4-preview", "noindex");
		expect(fallbackMetadata?.alternates?.languages).toBeUndefined();
	});

	it.each(legalFallbackCases)(
		"uses English $documentPath when the $locale locale is $reason",
		async ({ documentPath, locale }) => {
			const contentModule = await loadOptionalModule<PublicContentModule>(
				"../modules/public-content/lib/content",
			);
			expect(contentModule, "the SaaS public-content API must exist").not.toBeNull();
			if (!contentModule) return;

			expect(contentModule.getLegalPageByPath).toBeTypeOf("function");
			const englishPage = await contentModule.getLegalPageByPath(documentPath, {
				locale: "en",
			});
			const fallbackPage = await contentModule.getLegalPageByPath(documentPath, { locale });
			expect(englishPage, `English ${documentPath} must exist`).not.toBeNull();
			expect(fallbackPage, `${locale} ${documentPath} must fall back`).not.toBeNull();
			if (!englishPage || !fallbackPage) return;

			expect(fallbackPage.locale).toBe("en");
			expect(fallbackPage.title).toBe(englishPage.title);
			expect(fallbackPage.body).toBe(englishPage.body);
			expect(fallbackPage.body.trim()).not.toBe("");
			expect(`${fallbackPage.title} ${fallbackPage.body}`).not.toMatch(
				/placeholder|todo|acme|lorem ipsum/i,
			);
		},
	);

	it("shows every required public destination in the landing footer", async () => {
		const markup = await renderToStaticMarkup(await LandingPage());
		const footerMarkup = markup.match(/<footer(?:\s|>)[\s\S]*?<\/footer>/)?.[0];
		expect(footerMarkup, "the landing page must render a footer").toBeDefined();
		if (!footerMarkup) return;

		for (const path of [
			"/privacy",
			"/terms",
			"/blog",
			"/changelog",
			"/contact",
			"/docs",
			"/seedance-2-6",
			"/image-to-image",
		]) {
			expect(footerMarkup, `landing footer must link ${path}`).toContain(`href="${path}"`);
		}
	});

	it("identifies the website without unsupported rich-result claims and keeps the FAQ visible", async () => {
		const stream = await renderToReadableStream(await HomePage({}));
		const markup = await new Response(stream).text();
		const structuredData = [
			...markup.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g),
		]
			.map((match) => JSON.parse(match[1] ?? "null") as Record<string, unknown>)
			.flatMap((entry) =>
				Array.isArray(entry["@graph"])
					? (entry["@graph"] as Array<Record<string, unknown>>)
					: [entry],
			);
		expect(structuredData).toEqual([
			expect.objectContaining({
				"@type": "WebSite",
				name: "EzImageAI",
				alternateName: "EzImage AI",
				description:
					"AI image editor: edit photos with prompts beyond fixed templates. Private images and clear credits; safety and usage limits apply.",
				url: `${canonicalOrigin}/`,
				publisher: { "@id": `${canonicalOrigin}/#organization` },
			}),
			expect.objectContaining({
				"@type": "Organization",
				"@id": `${canonicalOrigin}/#organization`,
				name: "EzImageAI",
				url: `${canonicalOrigin}/`,
				logo: `${canonicalOrigin}/icon.png`,
			}),
		]);
		expect(JSON.stringify(structuredData)).not.toMatch(
			/SoftwareApplication|FAQPage|aggregateRating/,
		);
		for (const key of HOME_FAQ_KEYS) {
			expect(markup).toContain(`faq.items.${key}.question`);
			expect(markup).toContain(`faq.items.${key}.answer`);
		}
	});

	it("shares a yearly-default pricing switch with three plans and four credit packs", async () => {
		const markup = await renderToStaticMarkup(await PricingPage({}));
		expect(markup).toContain('data-test="pricing-image-pass"');
		expect(markup).toContain('href="/image-pass"');
		const landingMarkup = await renderToStaticMarkup(await LandingPage());

		for (const messageKey of [
			"pricing.maximumInputSize",
			"pricing.nanoModel",
			"pricing.allImageModels",
			"pricing.privateAssets",
			"pricing.editHistory",
			"pricing.aspectRatios",
			"pricing.creditPacks",
			"pricing.subscriberBonus",
			"pricing.pricingFaqTitle",
		]) {
			expect(markup).toContain(messageKey);
		}
		for (const pageMarkup of [markup, landingMarkup]) {
			expect(pageMarkup).not.toContain("pricing.concurrentEdits");
			expect(pageMarkup).toContain('data-test="public-pricing-plans"');
			expect(pageMarkup).toContain('data-test="public-pricing-interval-month"');
			expect(pageMarkup).toContain('data-test="public-pricing-interval-year"');
			expect(pageMarkup).toContain('data-test="public-pricing-credit-packs-tab"');
			expect(pageMarkup).toContain("pricing.monthly");
			expect(pageMarkup).toContain("pricing.yearly");
			expect(pageMarkup).toContain("pricing.annualSummary");
			expect(pageMarkup).toContain('data-plan-id="creator"');
			expect(pageMarkup).toContain('data-plan-id="ultimate"');
			expect(pageMarkup).toContain('data-plan-id="studio"');
			expect(pageMarkup.match(/data-test="public-credit-pack"/g) ?? []).toHaveLength(4);
			for (const packKey of ["credits-1500", "credits-3000", "credits-5000", "credits-8000"]) {
				expect(pageMarkup).toContain(`data-pack-key="${packKey}"`);
			}
		}
		expect(markup.match(/<details(?:\s|>)/g) ?? []).toHaveLength(PRICING_FAQ_KEYS.length);
		for (const key of PRICING_FAQ_KEYS) {
			expect(markup).toContain(`faq.items.${key}.question`);
		}
	});

	it.each([
		"docs",
		"examples",
		"image-to-image",
		"photo-to-figurine",
		"nano-banana-3",
		"christmas-wallpaper",
		"gta-6-wallpaper",
		"gta-loading-screen-generator",
	])("reserves %s from organization slugs", (slug) => {
		expect(authConfig.organizations.forbiddenOrganizationSlugs).toContain(slug);
	});
});

describe("figurine tool workspace session selection", () => {
	it.each([
		[null, false],
		[{ user: { id: "trial", isAnonymous: true } }, false],
		[{ user: { id: "member", isAnonymous: false } }, true],
	] as const)("mounts the appropriate photo editor for %j", async (session, registered) => {
		const { default: Page } = await import("./(public)/photo-to-figurine/page");
		sessionMock.mockResolvedValue(session);
		const html = await renderToStaticMarkup(
			await Page({ searchParams: Promise.resolve({ look: "guitar" }) }),
		);
		expect(html).toContain('id="image-editor"');
		expect(html).toContain('href="/terms#prohibited-content"');
		expect(html.includes('data-test="registered-generator"')).toBe(registered);
		expect(html.includes("data-account-gates")).toBe(registered);
		expect(html.includes('data-test="landing-generator"')).toBe(!registered);
	});
	it("passes scalar job and source filters to the registered editor", async () => {
		const { default: Page } = await import("./(public)/photo-to-figurine/page");
		sessionMock.mockResolvedValue({ user: { id: "member" } });
		await renderToStaticMarkup(
			await Page({
				searchParams: Promise.resolve({
					job: "my-job",
					asset: "my-source",
					reuseJob: ["first", "second"],
					look: "camera",
				}),
			}),
		);
		await expect(registeredFilters.mock.lastCall?.[0]).resolves.toEqual({
			job: "my-job",
			asset: "my-source",
			look: "camera",
		});
	});
});

async function resolveMetadata(
	pageModule: PublicPageModule,
	props: unknown = {},
): Promise<Metadata | undefined> {
	if (pageModule.generateMetadata) return pageModule.generateMetadata(props);
	return pageModule.metadata;
}

function expectMetadata(metadata: Metadata, path: string, indexing: "index" | "noindex") {
	expect(canonicalUrl(metadata)).toBe(new URL(path, canonicalOrigin).href);
	expect(JSON.stringify(metadata.title)).toContain("EzImageAI");
	expect(metadata.openGraph?.siteName).toBe("EzImageAI");
	expect(metadata.title, `${path} must have a title`).toBeTruthy();
	expect(String(metadata.description ?? "").trim(), `${path} must have a description`).not.toBe("");
	expect(JSON.stringify(metadata)).not.toMatch(/acme|lorem ipsum|my app/i);

	const directives = metadataRobotsDirectives(metadata);
	expect(directives.has(indexing), `${path} robots must contain ${indexing}`).toBe(true);
	expect(directives.has("follow"), `${path} robots must contain follow`).toBe(true);
	if (indexing === "index") expect(directives.has("noindex")).toBe(false);
}

function canonicalUrl(metadata: Metadata): string | undefined {
	const canonical = metadata.alternates?.canonical;
	if (typeof canonical === "string") return canonical;
	if (canonical instanceof URL) return canonical.href;
	if (canonical && typeof canonical === "object" && "url" in canonical) {
		return String(canonical.url);
	}
	return undefined;
}

function metadataRobotsDirectives(metadata: Metadata): Set<string> {
	if (typeof metadata.robots === "string") {
		return new Set(metadata.robots.split(",").map((directive) => directive.trim().toLowerCase()));
	}

	const directives = new Set<string>();
	if (metadata.robots?.index === true) directives.add("index");
	if (metadata.robots?.index === false) directives.add("noindex");
	if (metadata.robots?.follow === true) directives.add("follow");
	if (metadata.robots?.follow === false) directives.add("nofollow");
	return directives;
}

async function loadOptionalModule<T>(specifier: string): Promise<T | null> {
	try {
		return (await import(/* @vite-ignore */ specifier)) as T;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const requestedPath = specifier.replaceAll("\\", "/").replace(/^(?:\.\.\/|\.\/)+/, "");
		if (
			/failed to load url|cannot find module|cannot find package|unknown variable dynamic import/i.test(
				message,
			) &&
			(message.includes(specifier) || message.replaceAll("\\", "/").includes(requestedPath))
		) {
			return null;
		}
		throw error;
	}
}

function createTranslator() {
	const translate = (key: string) =>
		({
			"home.create.metaTitle": marketing.home.create.metaTitle,
			"home.create.metaDescription": marketing.home.create.metaDescription,
			"common.footer.blog": "Blog",
			"common.footer.changelog": "Changelog",
			"common.footer.contact": "Contact",
			"common.footer.docs": "Docs",
			"common.footer.privacyPolicy": "Privacy",
			"common.footer.termsAndConditions": "Terms",
		})[key] ?? key;
	translate.raw = (key: string) =>
		key === "home.motionPhoto" ? marketing.home.motionPhoto : { first: "Feature" };
	translate.rich = (key: string) => translate(key);
	return translate;
}

describe("homepage workspace session selection", () => {
	it("describes text-to-image on /create and keeps private drafts out of search", async () => {
		const metadata = await createMetadata({});
		const title = "AI Image Generator — Create Images From Text | EzImageAI";
		const description = marketing.home.create.metaDescription;
		expect(metadata.title).toEqual({ absolute: title });
		expect(metadata.description).toBe(description);
		expect(metadata.openGraph).toMatchObject({ title, description });
		expect(metadata.twitter).toMatchObject({ title, description });
		expect(metadata.alternates?.languages).toMatchObject({
			en: `${canonicalOrigin}/create`,
			fr: `${canonicalOrigin}/create?lang=fr`,
		});
		const privateDraft = await createMetadata({
			searchParams: Promise.resolve({ job: "private" }),
		});
		expect(privateDraft.robots).toEqual({ index: false, follow: false });
		expect(privateDraft.alternates?.canonical).toBe(`${canonicalOrigin}/create`);
	});
	it.each([null, { user: { id: "trial", isAnonymous: true } }])(
		"opens the creation page without authentication for %j",
		async (session) => {
			expectMetadata(await createMetadata({}), "/create", "index");
			sessionMock.mockResolvedValue(session);
			const stream = await renderToReadableStream(await CreatePage({}));
			const html = await new Response(stream).text();
			expect(html).toContain('data-test="landing-generator"');
			expect(html.match(/id="examples"/g)).toHaveLength(1);
			expect(html).toContain("home.create.examples.title");
			expect(html).not.toContain("data-registered-boundary");
			expect(html).not.toContain('href="/settings');
		},
	);
	it("keeps registered creation inside the existing account gates", async () => {
		sessionMock.mockResolvedValue({ user: { id: "registered", isAnonymous: false } });
		const stream = await renderToReadableStream(
			await CreatePage({ searchParams: Promise.resolve({ model: "image-seedream-5-pro" }) }),
		);
		const html = await new Response(stream).text();
		expect(html).toContain('data-test="registered-generator"');
		expect(html).toContain("data-account-gates");
		expect(html).toContain("data-registered-boundary");
		expect(html.indexOf("data-account-gates")).toBeLessThan(
			html.indexOf("data-registered-boundary"),
		);
		expect(html).toContain("home.create.examples.title");
	});
	it("keeps the guest editor for Better Auth anonymous trial sessions", async () => {
		sessionMock.mockResolvedValue({ user: { id: "trial", isAnonymous: true } });
		const stream = await renderToReadableStream(await HomePage({}));
		const html = await new Response(stream).text();
		expect(html).toContain('data-test="landing-generator"');
		expect(html).not.toContain("data-registered-boundary");
	});
	it("renders the registered editor inside the existing account gates and retains public examples", async () => {
		sessionMock.mockResolvedValue({ user: { id: "registered", isAnonymous: false } });
		const stream = await renderToReadableStream(await HomePage({}));
		const html = await new Response(stream).text();
		expect(html).toContain('data-test="registered-generator"');
		expect(html).toContain("data-account-gates");
		expect(html).toContain("data-registered-boundary");
		expect(html.indexOf("data-account-gates")).toBeLessThan(
			html.indexOf("data-registered-boundary"),
		);
		expect(html).toContain('id="examples"');
		expect(html).not.toContain('data-test="landing-generator"');
	});
});

describe("image-to-image workspace session selection", () => {
	it("renders all image examples and their existing prompt copy in the initial HTML", async () => {
		const { default: Page } = await import("./(public)/image-to-image/page");
		const stream = await renderToReadableStream(await Page({}));
		const html = await new Response(stream).text();
		expect(html.match(/data-image-comparison=""/g)).toHaveLength(3);
		for (const key of ["background", "portrait", "style"]) {
			expect(html).toContain(`useCases.${key}.title`);
			expect(html).toContain(`useCases.${key}.body`);
			expect(html).toContain(`useCases.${key}.prompt`);
			expect(html).toContain(`id="image-example-${key}"`);
		}
		expect(html.match(/<h1\b/g)).toHaveLength(1);
	});
	it.each([null, { user: { id: "trial", isAnonymous: true } }])(
		"allows prompt-only creation in the guest editor for %j",
		async (session) => {
			const { default: Page } = await import("./(public)/image-to-image/page");
			sessionMock.mockResolvedValue(session);
			const stream = await renderToReadableStream(await Page({}));
			const html = await new Response(stream).text();
			expect(html).toContain('data-test="landing-generator" data-require-reference="false"');
			expect(html).not.toContain("data-registered-boundary");
		},
	);
	it("keeps registered editing inside the existing account gates", async () => {
		const { default: Page } = await import("./(public)/image-to-image/page");
		sessionMock.mockResolvedValue({ user: { id: "registered", isAnonymous: false } });
		const stream = await renderToReadableStream(await Page({}));
		const html = await new Response(stream).text();
		expect(html).toContain('data-test="registered-generator"');
		expect(html).toContain("data-account-gates");
		expect(html).toContain("data-registered-boundary");
		expect(html).not.toContain('data-test="landing-generator"');
	});
});
