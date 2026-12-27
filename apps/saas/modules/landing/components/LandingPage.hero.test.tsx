import type { ReactNode } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import germanMessages from "../../../../../packages/i18n/translations/de/marketing.json";
import englishMessages from "../../../../../packages/i18n/translations/en/marketing.json";
import saasMessages from "../../../../../packages/i18n/translations/en/saas.json";
import videoMessages from "../../../../../packages/i18n/translations/en/video.json";
import spanishMessages from "../../../../../packages/i18n/translations/es/marketing.json";
import frenchMessages from "../../../../../packages/i18n/translations/fr/marketing.json";

const navigation = vi.hoisted(() => ({
	search: "",
	locale: "en" as "en" | "de" | "es" | "fr",
}));
const marketingMessages = {
	en: englishMessages,
	de: germanMessages,
	es: spanishMessages,
	fr: frenchMessages,
};
vi.mock("@payments/components/ImagePassBanner", () => ({
	ImagePassBanner: () => <aside data-image-pass-banner="" />,
}));
vi.mock("@shared/components/FeedbackRewardEntry", () => ({
	FeedbackRewardEntry: () => <aside data-feedback-reward-entry="" />,
}));
vi.mock("next/navigation", () => ({
	useServerInsertedHTML: () => {},
	useSearchParams: () => new URLSearchParams(navigation.search),
	useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@auth/hooks/use-session", () => ({ useSession: () => ({ user: null }) }));
vi.mock("@auth/lib/api", () => ({ useSessionQuery: () => ({ isPending: true }) }));
vi.mock("next-intl", () => ({
	NextIntlClientProvider: ({ children }: { children: ReactNode }) => children,
	useMessages: () => ({}),
	useLocale: () => "en",
	useTranslations: () => (key: string) => key,
}));

vi.mock("@shared/components/studio/StudioShell", () => ({
	StudioShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@repo/config/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/config/client")>()),
	getPlanUsageEstimate: () => ({
		minimumImageEdits: 4,
		maximumImageEdits: 10,
		minimumCreditsPerImage: 5,
		maximumCreditsPerImage: 17,
	}),
	getPublicConfig: () => ({ brand: { siteName: "EzImageAI" } }),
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
}));

vi.mock("next-intl/server", () => ({
	getLocale: async () => navigation.locale,
	getMessages: async () => ({ videoV1: {} }),
	getTranslations: async (namespace?: string) => createTranslator(namespace),
}));

vi.mock("@auth/lib/server", () => ({ getSession: async () => null }));
vi.mock("next/headers", () => ({
	headers: async () => new Headers({ "x-next-intl-locale": navigation.locale }),
}));
vi.mock("@shared/components/RegisteredWorkspaceBoundary", () => ({
	RegisteredWorkspaceBoundary: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@shared/components/MainAccountBoundary", () => ({
	MainAccountBoundary: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@media/components/editor/RegisteredEditor", () => ({
	RegisteredEditor: () => null,
}));
vi.mock("@shared/lib/base-url", () => ({ getBaseUrl: () => "https://ezimageai.test" }));
vi.mock("@shared/components/IntentPrefetchLink", () => ({
	IntentPrefetchLink: ({ children, href }: { children: ReactNode; href: string }) => (
		<a href={href}>{children}</a>
	),
}));
vi.mock("../../public-content/components/PublicPageShell", () => ({
	PublicPageShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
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
vi.mock("@payments/components/PublicPricingPlans", () => ({
	PublicPricingPlans: () => <section />,
}));

vi.mock("./LandingGenerator", () => ({ LandingGenerator: () => <div /> }));
vi.mock("./ImageToImageExamples", () => ({ ImageToImageExamples: () => null }));
vi.mock("./ShowcaseSection", () => ({ ShowcaseSection: () => <section id="examples" /> }));
vi.mock("./BeforeAfterDemo", () => ({ BeforeAfterDemo: () => <section id="before-after" /> }));
vi.mock("./EditingUseCases", () => ({ EditingUseCases: () => <section id="editing-use-cases" /> }));
vi.mock("../../models/components/ExploreModels", () => ({
	ExploreModels: () => <section id="explore-models" />,
}));
vi.mock("../../public-content/components/PhotoIdeaRecommendations", () => ({
	PhotoIdeaRecommendations: () => <section id="photo-idea-recommendations" />,
}));
vi.mock("../../public-content/components/PublicFooterLinks", () => ({
	PublicFooterLinks: () => null,
}));

import PricingPage from "../../../app/(public)/pricing/page";
import { ImageToImagePage } from "./ImageToImagePage";
import { LandingPage } from "./LandingPage";

async function renderLandingPage(options?: Parameters<typeof LandingPage>[0]) {
	return renderPage(await LandingPage(options));
}

async function renderPage(element: ReactNode) {
	const stream = await renderToReadableStream(element);
	await stream.allReady;
	return new Response(stream).text();
}

describe("LandingPage hero hierarchy", () => {
	beforeEach(() => {
		navigation.search = "";
		navigation.locale = "en";
	});
	it.each(["", "mode=video"])(
		"keeps one feedback reward entry beside either generator (%s)",
		async (search) => {
			navigation.search = search;
			const markup = await renderLandingPage({ workspace: true });
			expect(markup.match(/data-feedback-reward-entry/g)).toHaveLength(1);
			expect(markup.indexOf("data-feedback-reward-entry")).toBeLessThan(
				markup.indexOf('id="explore-models"'),
			);
		},
	);
	it("uses video copy when the same generator is in video mode", async () => {
		navigation.search = "mode=video";
		const markup = await renderLandingPage({ workspace: true });
		const heading = markup.match(/<h1[\s\S]*?<\/h1>/)?.[0] ?? "";
		expect(heading).toContain(videoMessages.videoV1.title);
		expect(markup).toContain(videoMessages.videoV1.description);
	});
	it("renders the English prompt headline from the first response and keeps the FAQ limits", async () => {
		const markup = await renderLandingPage();
		const heading = markup.match(/<h1[\s\S]*?<\/h1>/)?.[0] ?? "";
		const headingText = heading.replace(/<[^>]*>/g, "");
		const hero = markup.match(/<section id="image-editor"[\s\S]*?<\/section>/)?.[0] ?? "";
		const faq = markup.match(/<section id="faq"[\s\S]*?<\/section>/)?.[0] ?? "";

		expect(headingText).toBe("Free AI Image Editor With a Prompt");
		expect(markup).not.toMatch(/no restrictions/i);
		expect(markup.match(/data-image-pass-banner/g)).toHaveLength(1);
		expect(markup.indexOf("data-image-pass-banner")).toBeGreaterThan(
			markup.indexOf('id="pricing"'),
		);
		expect(hero).toContain("Pick a style and add your photo. One free edit for eligible guests.");
		expect(hero.match(/<p(?:\s|>)/g)).toHaveLength(1);
		expect(faq).toContain("How does prompt-based photo editing work?");
		expect(faq).toContain("flexible prompt editing");
		expect(faq).toContain("model capabilities, and plan limits still apply");
		expect(faq).not.toMatch(/no restrictions|unrestricted|uncensored/i);
	});
	it("keeps the same English headline, artwork and subtitle after sign-in", async () => {
		const guest = await renderLandingPage();
		const account = await renderLandingPage({ editor: <div data-test="registered-generator" /> });
		const intro = (html: string) => html.match(/<h1\b[\s\S]*?<\/h1><p\b[\s\S]*?<\/p>/)?.[0];
		expect(intro(account)).toContain('class="photo-free">Free</span>');
		expect(intro(account)).toContain(englishMessages.home.imageEditorHero.subtitle);
		expect(intro(account)).toBe(intro(guest));
		expect(account).toContain('data-test="registered-generator"');
	});
	it("keeps the image headline out of video mode for both editors", async () => {
		navigation.search = "mode=video";
		for (const editor of [undefined, <div key="account" />]) {
			const html = await renderLandingPage({ editor });
			expect(html.match(/<h1[\s\S]*?<\/h1>/)?.[0]).toContain(videoMessages.videoV1.title);
			expect(html).not.toContain("photo-free");
			expect(html).not.toContain("One free edit for eligible guests.");
		}
	});
	it.each(["en", "de", "es", "fr"] as const)(
		"renders the localized heading and the content-policy reminder in %s",
		async (locale) => {
			navigation.locale = locale;
			const messages = marketingMessages[locale];
			const markup = await renderLandingPage();
			const heading = markup.match(/<h1[\s\S]*?<\/h1>/)?.[0] ?? "";
			const hero = messages.home.imageEditorHero;
			const title = (locale === "en" ? `Free ${hero.promptTitle}` : hero.title).replace(
				/<\/?accent>/g,
				"",
			);
			expect(heading.replace(/<[^>]*>/g, "")).toBe(renderToStaticMarkup(<>{title}</>));
			expect(markup).toContain(
				renderToStaticMarkup(<>{messages.faq.items.restrictions.question}</>),
			);
			expect(markup).toContain(
				renderToStaticMarkup(<>{messages.home.contentPolicyNotice.label}</>),
			);
			expect(markup).toContain('href="/terms#prohibited-content"');
			expect(JSON.stringify(messages)).not.toMatch(/unrestricted|uncensored/i);
			expect(markup).not.toMatch(/unrestricted|uncensored/i);
		},
	);
	it.each(["en", "de", "es", "fr"] as const)(
		"renders the portrait controls and product comparison in %s",
		async (locale) => {
			navigation.locale = locale;
			const html = await renderLandingPage();
			const { portraitReel, productScene } = marketingMessages[locale].home;
			expect(html).toContain('data-look="orbit"');
			for (const label of [
				portraitReel.orbit.label,
				portraitReel.reef.label,
				portraitReel.ink.label,
				productScene.title,
				productScene.prompt,
			]) {
				expect(html).toContain(renderToStaticMarkup(<>{label}</>));
			}
			expect(html).toContain("/images/landing/frames/orbit-1280.");
			expect(html).not.toMatch(/frames\/(source|reef|ink)-(768|1280|1664)\./);
			expect(html.match(/id="before-after"/g)).toHaveLength(1);
			expect(html.includes('id="image-tools"')).toBe(locale === "en");
			expect(html.includes('id="editing-ideas"')).toBe(locale === "en");
			expect(html.includes('id="explore-models"')).toBe(locale !== "en");
			expect(html).toContain("/images/landing/frames/catalog-");
			expect(html).toContain("/images/landing/frames/ad-");
		},
	);
	it("puts English tools, models and editing ideas in separate sections after the editor", async () => {
		const markup = await renderLandingPage();
		const heroEnd = markup.indexOf("</section>");
		const shelf = markup.indexOf('id="image-tools"');
		const models = markup.indexOf('id="models"');
		const ideas = markup.indexOf('id="editing-ideas"');
		const examples = markup.indexOf('id="examples"');
		const comparison = markup.indexOf('id="before-after"');
		const uses = markup.indexOf('id="editing-use-cases"');
		const photoIdeas = markup.indexOf('id="photo-idea-recommendations"');
		expect(shelf).toBeGreaterThan(heroEnd);
		expect(models).toBeGreaterThan(shelf);
		expect(markup.match(/id="models"/g)).toHaveLength(1);
		expect(
			markup
				.slice(shelf, models)
				.match(/href="[^"]+"/g)
				?.slice(0, 3),
		).toEqual(['href="/compress-image"', 'href="/blur-image"', 'href="/heic-to-jpg"']);
		expect(markup.slice(models, ideas)).toContain('href="/models/gpt-image-2"');
		expect(markup.slice(models, ideas)).toContain('href="/nano-banana-3"');
		expect(markup).not.toContain("citrus-pool");
		expect(ideas).toBeGreaterThan(markup.indexOf("</section>", models));
		const row = markup.slice(ideas, markup.indexOf("</section>", ideas));
		expect(row).toContain("Image editing ideas");
		expect(row).toContain('href="#examples"');
		expect(row.replace(/<[^>]*>/g, "")).toContain("View all 13");
		expect(Array.from(row.matchAll(/data-editing-idea="(\w+)"/g), (match) => match[1])).toEqual([
			"birthdayPortrait",
			"tangerineCamera",
			"lunarGreenhouse",
			"mediterranean",
		]);
		expect(row.match(/<button /g)).toHaveLength(4);
		expect(row.match(/srcSet="[^"]*case-/gi)).toHaveLength(4);
		expect(row.match(/loading="lazy"/g)).toHaveLength(4);
		const figurineAction = markup.indexOf('href="/photo-to-figurine?look=camera');
		expect(figurineAction).toBeGreaterThan(heroEnd);
		expect(figurineAction).toBeLessThan(markup.indexOf('id="quick-start"'));
		expect(markup.indexOf('id="quick-start"')).toBeGreaterThan(heroEnd);
		expect(markup.indexOf('id="quick-start"')).toBeLessThan(examples);
		expect(comparison).toBeGreaterThan(ideas);
		expect(comparison).toBeLessThan(figurineAction);
		expect(uses).toBeGreaterThan(examples);
		expect(photoIdeas).toBeGreaterThan(uses);
		expect(markup.indexOf('id="video-template-heading"')).toBeGreaterThan(photoIdeas);
		for (const key of ["bulin-47", "spin-me-round", "58th-floor", "kung-fu-cat"]) {
			expect(markup).toContain(`href="/video-templates/${key}"`);
		}
		expect(markup).not.toContain("<video");
		expect(markup.match(/id="examples"/g)).toHaveLength(1);
	});
	it.each(["en", "de", "es", "fr"] as const)(
		"renders the motion preview, watercolor comparison and three preset cards in %s",
		async (locale) => {
			navigation.locale = locale;
			const markup = await renderLandingPage();
			const copy = marketingMessages[locale].home.quickStart;
			const motion = marketingMessages[locale].home.motionPhoto;
			expect(markup).toContain(renderToStaticMarkup(<em>{motion.accent}</em>));
			expect(markup.indexOf('id="motion-photo"')).toBeGreaterThan(
				markup.indexOf('id="quick-start"'),
			);
			expect(markup.indexOf('id="quick-start-watercolor"')).toBeGreaterThan(
				markup.indexOf('id="motion-photo"'),
			);
			expect(markup).toContain(renderToStaticMarkup(<>{copy.title}</>));
			expect(Array.from(markup.matchAll(/quick-start-art--([\w-]+)/g), (m) => m[1])).toEqual([
				"restore-photo",
				"gta-6-wallpaper",
				"animal-twin",
			]);
			for (const item of [
				copy.items.animalTwin,
				copy.items.restorePhoto,
				copy.items.gtaWallpaper,
			]) {
				expect(markup).toContain(renderToStaticMarkup(<>{item.title}</>));
				expect(markup).toContain(renderToStaticMarkup(<>{item.action}</>));
			}
			const query = locale === "en" ? "?" : `?lang=${locale}&amp;`;
			expect(markup).toContain(`href="/create${query}example=restore-photo"`);
			expect(markup).toContain(
				`href="/gta-6-wallpaper${locale === "en" ? "" : "?lang=" + locale}#scene=sports-car&amp;format=phone&amp;mode=photo"`,
			);
			expect(markup).not.toContain('data-quick-start="birthday-card"');
			expect(markup).toContain('href="/what-animal-do-i-look-like-ai"');
			expect(markup).not.toContain('data-quick-start="christmas"');
			expect(markup).not.toContain("<video");
			expect(markup).not.toContain("christmas-entry-link");
		},
	);
	it.each([
		[
			"de",
			"Im Editor siehst du vor dem Bestätigen die aktuelle Verfügbarkeit, die Ausgabeoptionen und die benötigten Credits.",
		],
		[
			"es",
			"Antes de confirmar, el editor muestra la disponibilidad, las opciones de salida y los créditos necesarios.",
		],
		[
			"fr",
			"Avant de confirmer, l’éditeur affiche les modèles disponibles, les options de sortie et les crédits nécessaires.",
		],
	] as const)(
		"directs %s homepage and pricing readers to current model costs in the editor",
		async (locale, currentCosts) => {
			navigation.locale = locale;
			const pages = [await renderLandingPage(), await renderPage(await PricingPage({}))];
			for (const markup of pages) {
				const faq = markup.match(
					/<section [^>]*(?:id="faq"|aria-labelledby="pricing-faq-title")[\s\S]*?<\/section>/,
				)?.[0];
				expect(faq).toContain(renderToStaticMarkup(<>{currentCosts}</>));
				expect(faq).not.toMatch(/GPT Image 2[^<]{0,24}7 (?:bei|en) 1K/i);
			}
		},
	);
	const purchasedCreditsCopy = {
		en: "You can use valid purchased credits for premium image models and higher resolutions without a subscription, as long as you have enough credits for the selected option.",
		de: "Hast du noch gültige Credits aus einem Kauf, kannst du Premium-Bildmodelle und höhere Auflösungen auch ohne Abo nutzen. Dein verfügbares Gesamtguthaben muss für die gewählte Option ausreichen.",
		es: "Puedes usar créditos comprados que sigan vigentes para modelos de imagen prémium y resoluciones más altas, sin suscripción, si tienes saldo suficiente para la opción elegida.",
		fr: "Tu peux utiliser tes crédits achetés encore valables pour les modèles d’image premium et les résolutions plus élevées, sans abonnement, si ton solde couvre l’option choisie.",
	};
	it.each(["en", "de", "es", "fr"] as const)(
		"keeps free-trial copy consistent on the homepage, Pricing and Image to Image in %s",
		async (locale) => {
			navigation.locale = locale;
			const copy = marketingMessages[locale];
			const pages = [
				[await renderLandingPage(), copy.home.faq.items.guestVsFree.answer],
				[await renderPage(await PricingPage({})), copy.faq.items.guestVsFree.answer],
				[await renderPage(await ImageToImagePage({})), copy.imageToImage.faq.free.answer],
			] as const;
			for (const [markup, answer] of pages) {
				const faq = markup.match(
					/<section [^>]*(?:id="faq"|aria-labelledby="(?:pricing-faq-title|image-to-image-faq)")[\s\S]*?<\/section>/,
				)?.[0];
				expect(faq).toContain(renderToStaticMarkup(<>{answer}</>));
				expect(faq).toContain(renderToStaticMarkup(<>{purchasedCreditsCopy[locale]}</>));
				expect(answer).toMatch(/GPT Image 2 1K.{1,10}5 (?:credits|créditos|crédits)/i);
				expect(answer).toMatch(/8 (?:credits|créditos|crédits)/i);
				expect(answer).toContain("MiniMax H3 1K");
				expect(answer).toContain("Nano Banana 2 Lite 1K");
				expect(answer).not.toMatch(
					/(?:two|dos|zwei|deux) (?:MiniMax|generaci|Generierungen|générations)/i,
				);
			}
			const [home, pricing, imageToImage] = pages.map(([markup]) => markup);
			expect(home).toContain(renderToStaticMarkup(<>{copy.home.pricing.description}</>));
			expect(copy.home.pricing.description).toContain(purchasedCreditsCopy[locale]);
			expect(pricing).not.toContain('"@type":"FAQPage"');
			const json = imageToImage.match(
				/<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
			)?.[1];
			expect(JSON.parse(json!)["@graph"].map((node: { "@type": string }) => node["@type"])).toEqual(
				["WebPage", "BreadcrumbList"],
			);
		},
	);
	it.each(["en", "de", "es", "fr"] as const)(
		"gives /create its own text-to-image examples, guide and FAQ in %s",
		async (locale) => {
			navigation.locale = locale;
			const { home, faq } = marketingMessages[locale];
			const { create } = home;
			const html = await renderLandingPage({ workspace: true });
			for (const text of [
				create.subtitle,
				create.examples.title,
				create.examples.portrait.prompt,
				create.examples.city.prompt,
				create.examples.product.prompt,
				create.howItWorks.title,
				create.howItWorks.steps.generate.description,
				create.pricingTitle,
				create.faq.title,
				faq.items.formats.answer,
				create.finalCta.button,
				home.contentPolicyNotice.label,
			]) {
				expect(html).toContain(renderToStaticMarkup(<>{text}</>));
			}
			expect(html.match(/<h1(?:\s|>)/g)).toHaveLength(1);
			expect(html.match(/id="examples"/g)).toHaveLength(1);
			expect(html.indexOf('id="examples"')).toBeLessThan(html.indexOf('id="explore-models"'));
			expect(html).not.toContain(renderToStaticMarkup(<>{home.howItWorks.title}</>));
			const suffix = locale === "en" ? "" : `?lang=${locale}`;
			expect(html).toContain(`href="/examples${suffix}"`);
			expect(html).toContain(`href="/image-to-image${suffix}"`);
			const homepage = await renderLandingPage();
			expect(homepage).not.toContain(renderToStaticMarkup(<>{create.examples.title}</>));
		},
	);
	it("keeps the create workspace focused on the editor", async () => {
		const html = await renderLandingPage({ workspace: true });
		expect(html).not.toContain('id="quick-start"');
		expect(html).not.toContain('id="image-tools"');
		expect(html).not.toContain('id="editing-ideas"');
		expect(html).not.toContain("data-home-studio");
		expect(html).not.toContain("data-portrait");
		expect(html).not.toContain('id="product-scene-title"');
		expect(html).not.toContain('href="/photo-to-figurine?look=');
	});
});

function createTranslator(namespace?: string) {
	const messages: Record<string, string> = {};
	function collect(value: unknown, path = "") {
		if (typeof value === "string") messages[path] = value;
		else if (value && typeof value === "object")
			for (const [key, child] of Object.entries(value))
				collect(child, path ? `${path}.${key}` : key);
	}
	collect(marketingMessages[navigation.locale]);
	collect(saasMessages);
	collect(videoMessages);
	const translate = (key: string) => messages[namespace ? `${namespace}.${key}` : key] ?? key;
	translate.raw = (key: string) =>
		key === "home.motionPhoto"
			? marketingMessages[navigation.locale].home.motionPhoto
			: { first: "Feature" };
	translate.rich = (key: string, values: { accent: (children: ReactNode) => ReactNode }) => {
		const message = messages[key] ?? key;
		const match = message.match(/^(.*?)<accent>(.*?)<\/accent>(.*)$/);
		return match ? (
			<>
				{match[1]}
				{values.accent(match[2])}
				{match[3]}
			</>
		) : (
			message
		);
	};
	return translate;
}
