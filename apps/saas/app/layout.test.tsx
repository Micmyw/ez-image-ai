import { gzipSync } from "node:zlib";

import { getUnifiedMessagesForLocale } from "@repo/i18n";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	consentCookie: undefined as string | undefined,
	consentVersion: "2" as string | undefined,
	clientMessages: vi.fn(),
	requestHeaders: new Headers(),
	initialNoSession: vi.fn(),
	locale: "en",
	serverMessages: undefined as Record<string, unknown> | undefined,
}));

const passthrough = ({ children }: { children: ReactNode }) => children;

vi.mock("@config", () => ({
	config: {
		appDescription: "Private image editing",
		appName: "EzImageAI",
		defaultTheme: "dark",
		enabledThemes: ["light", "dark"],
	},
}));
vi.mock("@repo/ui/lib", () => ({ cn: (...values: string[]) => values.join(" ") }));
vi.mock("@repo/ui/components/toast", () => ({ Toaster: () => null }));
vi.mock("@shared/components/ApiClientProvider", () => ({
	ApiClientProvider: ({
		children,
		initialNoSession,
	}: {
		children: ReactNode;
		initialNoSession: boolean;
	}) => {
		mocks.initialNoSession(initialNoSession);
		return children;
	},
}));
vi.mock("@shared/components/ClientProviders", () => ({ ClientProviders: passthrough }));
vi.mock("@shared/components/SiteAnalytics", () => ({ SiteAnalytics: () => null }));
vi.mock("@shared/components/ConsentBanner", () => ({
	ConsentBanner: () => <aside data-test="consent-banner" />,
}));
vi.mock("@shared/components/PrivacySettings", () => ({
	PrivacySettings: () => (
		<button type="button" data-test="privacy-settings">
			Privacy settings
		</button>
	),
}));
vi.mock("@shared/components/ConsentProvider", () => ({
	ConsentProvider: ({
		children,
		initialConsentStatus,
	}: {
		children: ReactNode;
		initialConsentStatus: string;
	}) => <div data-initial-consent={initialConsentStatus}>{children}</div>,
}));
vi.mock("@shared/lib/base-url", () => ({
	getBaseUrl: () => "https://www.ezpic.test",
	parseGoogleSiteVerification: (value: string | undefined) => value,
}));
vi.mock("next/headers", () => ({
	headers: async () => mocks.requestHeaders,
	cookies: async () => ({
		get: (name: string) => {
			const value =
				name === "consent"
					? mocks.consentCookie
					: name === "consent_version"
						? mocks.consentVersion
						: undefined;
			return value ? { value } : undefined;
		},
	}),
}));
vi.mock("next-intl", () => ({
	NextIntlClientProvider: ({ children, messages }: { children: ReactNode; messages: unknown }) => {
		mocks.clientMessages(messages);
		return children;
	},
}));
vi.mock("next-intl/server", () => ({
	getLocale: async () => mocks.locale,
	getMessages: async () =>
		mocks.serverMessages ?? {
			common: { menu: { login: "Sign In" } },
			home: {
				generator: {
					prompt: "Edit prompt",
					modes: { credits: "Credits", selectionPending: "Select" },
				},
				showcase: {
					items: {
						citrus: {
							alt: "Citrus still life",
							tag: "Editorial",
							title: "Citrus",
							prompt: "Edit the photo",
						},
					},
				},
			},
			admin: { title: "Administration" },
			blog: { title: "Blog" },
			changelog: { title: "Changelog" },
			contact: { title: "Contact" },
			newsletter: { title: "Newsletter" },
			support: { title: "Private support tickets" },
			faq: { items: { question: "Frequently asked question" } },
			publicContent: { contact: { description: "Contact support" } },
			guides: {
				title: "Guides",
				promptLabel: "Prompt",
				copied: "Copied",
				copyPrompt: "Copy prompt",
				copyFailed: "Could not copy",
				selectPrompt: "Select prompt",
			},
			videoV1: { title: "Create a short video" },
			videoEffects: {
				name: "Hotel Lobby AI",
				navigationDescription: "Create a video with two photos",
				left: "Left photo",
			},
		},
}));
vi.mock("next-themes", () => ({ ThemeProvider: passthrough }));
vi.mock("next/font/local", () => ({ default: () => ({ variable: "font-sans" }) }));
vi.mock("nuqs/adapters/next/app", () => ({ NuqsAdapter: passthrough }));

describe("SaaS root layout", () => {
	beforeEach(() => {
		mocks.consentCookie = undefined;
		mocks.consentVersion = "2";
		mocks.clientMessages.mockClear();
		mocks.initialNoSession.mockClear();
		mocks.requestHeaders = new Headers();
		mocks.locale = "en";
		mocks.serverMessages = undefined;
		vi.stubEnv(
			"NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION",
			"0123456789abcdefghijklmnopqrstuvwxyz_ABCD-EFGH",
		);
	});

	it.each([
		["no cookies", { "x-next-intl-locale": "en" }, true],
		["consent", { "x-next-intl-locale": "de", cookie: "consent=false" }, true],
		["unrelated value", { "x-next-intl-locale": "en", cookie: "campaign=better-auth.demo" }, true],
		["non-public page", {}, false],
		["navigation", { "x-next-intl-locale": "en", rsc: "1" }, false],
		["authorization", { "x-next-intl-locale": "en", authorization: "Bearer test" }, false],
		["session", { "x-next-intl-locale": "en", cookie: "better-auth.session_token=invalid" }, false],
		[
			"secure session",
			{ "x-next-intl-locale": "es", cookie: "a=b; __Secure-better-auth.session_token=value" },
			false,
		],
		["expired data", { "x-next-intl-locale": "en", cookie: "better-auth.session_data=" }, false],
		[
			"legacy name",
			{ "x-next-intl-locale": "en", cookie: "__Secure-better-auth-session_token=value" },
			false,
		],
		["OAuth state", { "x-next-intl-locale": "en", cookie: "__Host-better-auth.state=val" }, false],
	] as const)(
		"seeds an empty session only for credential-free public documents (%s)",
		async (_, headers, expected) => {
			mocks.requestHeaders = new Headers(headers);
			const { default: RootLayout } = await import("./layout");
			renderToStaticMarkup(await RootLayout({ children: <main /> }));
			expect(mocks.initialNoSession).toHaveBeenCalledWith(expected);
		},
	);

	it.each([
		[undefined, "2", "undecided"],
		["true", "2", "accepted"],
		["true", undefined, "undecided"],
		["true", "1", "undecided"],
		["false", "2", "declined"],
		["false", undefined, "declined"],
		["unexpected", "2", "undecided"],
	] as const)(
		"initializes consent %s with version %s as %s and mounts the consent UI",
		async (cookie, version, expected) => {
			mocks.consentCookie = cookie;
			mocks.consentVersion = version;
			const { default: RootLayout } = await import("./layout");
			const markup = renderToStaticMarkup(await RootLayout({ children: <main>content</main> }));

			expect(markup).toContain(`data-initial-consent="${expected}"`);
			expect(markup).toContain('data-test="consent-banner"');
			expect(markup).toContain('data-test="privacy-settings"');
			expect(markup).not.toContain("data-clarity-mask");
		},
	);

	it("publishes the configured Google verification token in root metadata", async () => {
		const { metadata } = await import("./layout");
		expect(metadata.verification?.google).toBe(process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION);
	});

	it("keeps administration, video and server-only copy out of the shared client payload", async () => {
		const { default: RootLayout } = await import("./layout");
		renderToStaticMarkup(await RootLayout({ children: <main>content</main> }));

		expect(mocks.clientMessages).toHaveBeenCalledWith({
			common: { menu: { login: "Sign In" } },
			home: {
				generator: {
					prompt: "Edit prompt",
					modes: { credits: "Credits", selectionPending: "Select" },
				},
				showcase: {
					items: { citrus: { tag: "Editorial", title: "Citrus", prompt: "Edit the photo" } },
				},
			},
			guides: {
				promptLabel: "Prompt",
				copied: "Copied",
				copyPrompt: "Copy prompt",
				copyFailed: "Could not copy",
				selectPrompt: "Select prompt",
			},
			videoEffects: {
				name: "Hotel Lobby AI",
				navigationDescription: "Create a video with two photos",
			},
		});
	});

	it.each(["en", "de", "es", "fr"] as const)(
		"retains %s server-rendered copy while sending only interactive home translations",
		async (locale) => {
			const fullMessages = await getUnifiedMessagesForLocale(locale);
			mocks.locale = locale;
			mocks.serverMessages = fullMessages;
			const { default: RootLayout } = await import("./layout");
			const serverContent = (
				<main>
					<h2>{fullMessages.faq.items.restrictions.question}</h2>
					<p>{fullMessages.faq.items.restrictions.answer}</p>
					<h2>{fullMessages.home.howItWorks.title}</h2>
					<p>{fullMessages.home.faq.items.guestAvailability.answer}</p>
					<p>{fullMessages.imageToImage.faq.definition.answer}</p>
					<p>{fullMessages.guides.description}</p>
					<img
						src="/examples/case-birthday-portrait.webp"
						alt={fullMessages.home.showcase.items.birthdayPortrait.alt}
						loading="lazy"
					/>
					<a href="#image-editor">{fullMessages.home.finalCta.button}</a>
					<a href="/contact#report-content">
						{fullMessages.publicContent.contact.reporting.footerLabel}
					</a>
				</main>
			);
			const markup = renderToStaticMarkup(await RootLayout({ children: serverContent }));

			expect(markup).toContain(`lang="${locale}"`);
			expect(markup).toContain(renderToStaticMarkup(serverContent));
			const [clientMessages] = mocks.clientMessages.mock.lastCall ?? [];
			expect(clientMessages).not.toHaveProperty("admin");
			expect(clientMessages).not.toHaveProperty("support");
			expect(clientMessages).not.toHaveProperty("faq");
			expect(clientMessages).not.toHaveProperty("publicContent");
			expect(clientMessages).not.toHaveProperty("videoV1");
			expect(clientMessages).not.toHaveProperty("videoTemplates");
			expect(clientMessages).not.toHaveProperty("nanoBanana3");
			expect(clientMessages.auth).toEqual({
				errors: { unknown: fullMessages.auth.errors.unknown },
			});
			expect(clientMessages.figurine).toEqual({
				name: fullMessages.figurine.name,
				navigationDescription: fullMessages.figurine.navigationDescription,
			});
			expect(clientMessages.organizations).toEqual({
				invitationAlert: fullMessages.organizations.invitationAlert,
				organizationSelect: fullMessages.organizations.organizationSelect,
			});
			for (const namespace of ["blog", "changelog", "contact", "newsletter"] as const) {
				expect(clientMessages).not.toHaveProperty(namespace);
			}
			expect(clientMessages.imageToImage).toEqual({
				name: fullMessages.imageToImage.name,
				navigationDescription: fullMessages.imageToImage.navigationDescription,
				referenceLabel: fullMessages.imageToImage.referenceLabel,
				referenceNotice: fullMessages.imageToImage.referenceNotice,
				loading: fullMessages.imageToImage.loading,
				composer: fullMessages.imageToImage.composer,
			});
			expect(clientMessages.settings).toEqual({
				menu: fullMessages.settings.menu,
				billing: { title: fullMessages.settings.billing.title },
			});
			const { items, ...showcaseCopy } = fullMessages.home.showcase;
			expect(clientMessages.home).toEqual({
				generator: expect.objectContaining({
					prompt: fullMessages.home.generator.prompt,
					errors: fullMessages.home.generator.errors,
					guidance: fullMessages.home.generator.guidance,
					freeQueue: fullMessages.home.generator.freeQueue,
					fileErrors: fullMessages.home.generator.fileErrors,
					settings: fullMessages.home.generator.settings,
					modes: {
						credits: fullMessages.home.generator.modes.credits,
						selectionPending: fullMessages.home.generator.modes.selectionPending,
					},
				}),
				beforeAfter: fullMessages.home.beforeAfter,
				showcase: {
					...showcaseCopy,
					items: Object.fromEntries(
						Object.entries(items).map(([key, { prompt, tag, title }]) => [
							key,
							{ prompt, tag, title },
						]),
					),
				},
				quickStartPrompts: fullMessages.home.quickStartPrompts,
			});
			expect(clientMessages.guides).toEqual({
				promptLabel: fullMessages.guides.promptLabel,
				copied: fullMessages.guides.copied,
				copyPrompt: fullMessages.guides.copyPrompt,
				copyFailed: fullMessages.guides.copyFailed,
				selectPrompt: fullMessages.guides.selectPrompt,
			});
			for (const key of ["loginNotice", "subtitle", "steps", "offer", "suggestions"])
				expect(clientMessages.home.generator).not.toHaveProperty(key);
			expect(clientMessages.home).not.toHaveProperty("creatorWorkflows");
			// The removed module remains available to server rendering and isolated consumers.
			expect(fullMessages.home.creatorWorkflows.title).not.toBe("");
			const withServerOnlyCopy = {
				...clientMessages,
				blog: fullMessages.blog,
				changelog: fullMessages.changelog,
				contact: fullMessages.contact,
				newsletter: fullMessages.newsletter,
				guides: fullMessages.guides,
				home: {
					generator: clientMessages.home.generator,
					beforeAfter: clientMessages.home.beforeAfter,
					showcase: fullMessages.home.showcase,
					quickStartPrompts: clientMessages.home.quickStartPrompts,
				},
			};
			const before = JSON.stringify(withServerOnlyCopy);
			const after = JSON.stringify(clientMessages);
			const beforeGzipBytes = gzipSync(before).byteLength;
			const afterGzipBytes = gzipSync(after).byteLength;
			expect(afterGzipBytes).toBeLessThan(beforeGzipBytes);
			console.info("Root client messages payload", {
				locale,
				beforeBytes: Buffer.byteLength(before),
				afterBytes: Buffer.byteLength(after),
				beforeGzipBytes,
				afterGzipBytes,
			});
			expect(clientMessages.videoEffects).toEqual({
				name: fullMessages.videoEffects.name,
				navigationDescription: fullMessages.videoEffects.navigationDescription,
				raindanceName: fullMessages.videoEffects.raindanceName,
				raindanceNavigationDescription: fullMessages.videoEffects.raindanceNavigationDescription,
			});
			expect(clientMessages.imagePass).toEqual({
				bannerLabel: fullMessages.imagePass.bannerLabel,
				dismissBanner: fullMessages.imagePass.dismissBanner,
				bannerTitle: fullMessages.imagePass.bannerTitle,
				bannerDetail: fullMessages.imagePass.bannerDetail,
				buy: fullMessages.imagePass.buy,
				paidTemplate: fullMessages.imagePass.paidTemplate,
			});
			expect(clientMessages.checkoutReturn).toEqual({
				finishApproved: fullMessages.checkoutReturn.finishApproved,
			});
			expect(clientMessages.creditPackCheckoutReturn).toEqual(
				Object.fromEntries(
					["completed", "error", "review", "notCompleted", "pending", "viewStatus"].map((key) => [
						key,
						fullMessages.creditPackCheckoutReturn[
							key as keyof typeof fullMessages.creditPackCheckoutReturn
						],
					]),
				),
			);
			expect(fullMessages.imagePass.returnPending).not.toBe("");
			for (const key of ["rewardTitle", "rewardDescription", "dismissReward"] as const) {
				expect(fullMessages.feedback[key]).toBeTypeOf("string");
			}
			expect(clientMessages.feedback).toEqual({
				entry: fullMessages.feedback.entry,
				footer: fullMessages.feedback.footer,
				report: fullMessages.feedback.report,
				rewardTitle: fullMessages.feedback.rewardTitle,
				rewardDescription: fullMessages.feedback.rewardDescription,
				dismissReward: fullMessages.feedback.dismissReward,
			});
			const { media } = fullMessages;
			expect(clientMessages.media).toEqual({
				guest: media.guest,
				safety: media.safety,
				uploader: media.uploader,
				create: {
					eyebrow: media.create.eyebrow,
					products: media.create.products,
					skus: media.create.skus,
					fields: media.create.fields,
					suggestions: media.create.suggestions,
					modelMenu: media.create.modelMenu,
					outputSettings: media.create.outputSettings,
					errors: media.create.errors,
				},
				history: { title: media.history.title },
				status: { queueWait: media.status.queueWait },
			});
			expect(media.create.preparation.title).not.toBe("");
			for (const [namespace, messages] of Object.entries(fullMessages)) {
				if (
					![
						"admin",
						"auth",
						"blog",
						"changelog",
						"contact",
						"newsletter",
						"support",
						"settings",
						"faq",
						"publicContent",
						"figurine",
						"nanoBanana3",
						"guides",
						"home",
						"videoV1",
						"videoTemplates",
						"organizations",
						"imageToImage",
						"videoEffects",
						"imagePass",
						"media",
						"feedback",
						"checkoutReturn",
						"creditPackCheckoutReturn",
					].includes(namespace)
				) {
					expect(clientMessages[namespace]).toEqual(messages);
				}
			}
			expect(fullMessages.faq.items.restrictions.answer).not.toBe("");
			expect(fullMessages.publicContent.contact.reporting.footerLabel).not.toBe("");
		},
	);
});
