import { isCredentialFreePublicDocument } from "@auth/lib/auth-cookie";
import { config } from "@config";
import type { UnifiedAppMessages } from "@repo/i18n";
import { Toaster } from "@repo/ui/components/toast";
import { cn } from "@repo/ui/lib";
import { ApiClientProvider } from "@shared/components/ApiClientProvider";
import { ClientProviders } from "@shared/components/ClientProviders";
import { ConsentBanner } from "@shared/components/ConsentBanner";
import { ConsentProvider } from "@shared/components/ConsentProvider";
import { PrivacySettings } from "@shared/components/PrivacySettings";
import { SiteAnalytics } from "@shared/components/SiteAnalytics";
import { getBaseUrl, parseGoogleSiteVerification } from "@shared/lib/base-url";
import { parseConsentStatus } from "@shared/lib/consent";
import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { ThemeProvider } from "next-themes";
import localFont from "next/font/local";
import { cookies, headers } from "next/headers";

import "./globals.css";
import { NuqsAdapter } from "nuqs/adapters/next/app";
import type { PropsWithChildren } from "react";

const sansFont = localFont({
	src: "./fonts/PlusJakartaSans-Variable.ttf",
	weight: "300 700",
	style: "normal",
	display: "swap",
	adjustFontFallback: "Arial",
	variable: "--font-sans",
});

export const metadata: Metadata = {
	applicationName: config.appName,
	openGraph: { siteName: config.appName },
	description: config.appDescription,
	metadataBase: new URL(getBaseUrl()),
	robots: {
		index: false,
		follow: false,
	},
	...(parseGoogleSiteVerification(process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION)
		? {
				verification: {
					google: parseGoogleSiteVerification(process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION),
				},
			}
		: {}),
	title: {
		absolute: config.appName,
		default: config.appName,
		template: `%s | ${config.appName}`,
	},
};

function pick<T, K extends keyof T>(source: T, keys: K[]) {
	const selected = {} as Pick<T, K>;
	for (const key of keys) selected[key] = source[key];
	return selected;
}

function selectClientMessages(source: UnifiedAppMessages) {
	// The admin layout supplies its namespace, including on client navigation.
	// FAQ and contact copy is rendered only by Server Components from the full messages.
	const {
		admin: _admin,
		auth,
		blog: _blog,
		changelog: _changelog,
		contact: _contact,
		support: _support,
		faq: _faq,
		publicContent: _publicContent,
		figurine,
		guides,
		home,
		newsletter: _newsletter,
		nanoBanana3: _nanoBanana3,
		videoEffects,
		videoV1: _videoV1,
		videoTemplates: _videoTemplates,
		imageToImage,
		imagePass,
		media,
		feedback,
		checkoutReturn,
		creditPackCheckoutReturn,
		settings,
		organizations,
		...messages
	} = source;
	const { items: showcaseItems, ...showcaseCopy } = home.showcase;
	return {
		...messages,
		...(figurine ? { figurine: pick(figurine, ["name", "navigationDescription"]) } : {}),
		// Image-to-image marketing, examples and FAQs render on the server. Keep only
		// the shared composer and navigation copy in every page's hydration payload.
		...(imageToImage
			? {
					imageToImage: pick(imageToImage, [
						"name",
						"navigationDescription",
						"referenceLabel",
						"referenceNotice",
						"loading",
						"composer",
					]),
				}
			: {}),
		// Account panels and routes restore their forms locally; public menus need only labels.
		...(settings
			? { settings: { menu: settings.menu, billing: { title: settings.billing.title } } }
			: {}),
		// Sign-in routes supply the full auth namespace. Only the invitation modal shares this error.
		...(auth ? { auth: { errors: { unknown: auth.errors.unknown } } } : {}),
		// Sign-in invitations and shared navigation use these labels without a workspace.
		// Organization settings/forms are restored by RegisteredWorkspaceBoundary.
		...(organizations
			? {
					organizations: pick(organizations, ["invitationAlert", "organizationSelect"]),
				}
			: {}),
		// Full return-page copy is restored inside RegisteredWorkspaceBoundary.
		// Public pricing needs only these pending-checkout and recovery actions.
		...(checkoutReturn
			? { checkoutReturn: { finishApproved: checkoutReturn.finishApproved } }
			: {}),
		...(creditPackCheckoutReturn
			? {
					creditPackCheckoutReturn: pick(creditPackCheckoutReturn, [
						"completed",
						"error",
						"review",
						"notCompleted",
						"pending",
						"viewStatus",
					]),
				}
			: {}),
		// LandingPage renders the remaining home copy on the server; its interactive
		// sections need only these namespaces during hydration and navigation.
		// The retired creator-workflows section has no routed client consumer.
		home: {
			generator: {
				...pick(home.generator, [
					"reference",
					"uploadLabel",
					"fileHint",
					"fileErrors",
					"previewAlt",
					"replaceImage",
					"removeImage",
					"prompt",
					"placeholder",
					"characterCount",
					"freeQueue",
					"freeAccountAccess",
					"qualityAccess",
					"temporaryResult",
					"settings",
					"states",
					"guidance",
					"actions",
					"errors",
					"floating",
					"help",
				]),
				modes: pick(home.generator.modes, ["credits", "selectionPending"]),
			},
			beforeAfter: home.beforeAfter,
			showcase: {
				...showcaseCopy,
				// ShowcaseSection resolves image descriptions when it renders the artwork.
				items: Object.fromEntries(
					Object.entries(showcaseItems).map(([key, { alt: _alt, ...copy }]) => [key, copy]),
				),
			},
			quickStartPrompts: home.quickStartPrompts,
		},
		// The blog directory supplies its filters locally. PromptBlock is shared.
		guides: pick(guides, ["promptLabel", "copied", "copyPrompt", "copyFailed", "selectPrompt"]),
		videoEffects: pick(videoEffects, [
			"name",
			"navigationDescription",
			"raindanceName",
			"raindanceNavigationDescription",
		]),
		// RegisteredWorkspaceBoundary supplies the full purchase and editor copy.
		...(imagePass
			? {
					imagePass: pick(imagePass, [
						"bannerLabel",
						"dismissBanner",
						"bannerTitle",
						"bannerDetail",
						"buy",
						"paidTemplate",
					]),
				}
			: {}),
		// Account forms and opened history panels supply their own detailed job copy.
		...(media
			? {
					media: {
						guest: media.guest,
						safety: media.safety,
						uploader: media.uploader,
						create: pick(media.create, [
							"eyebrow",
							"products",
							"skus",
							"fields",
							"suggestions",
							"modelMenu",
							"outputSettings",
							"errors",
						]),
						history: { title: media.history.title },
						status: { queueWait: media.status.queueWait },
					},
				}
			: {}),
		// The existing lazy feedback dialog restores its detailed copy when requested.
		...(feedback
			? {
					feedback: pick(feedback, [
						"entry",
						"footer",
						"report",
						"rewardTitle",
						"rewardDescription",
						"dismissReward",
					]),
				}
			: {}),
	};
}

// Only the frozen, build-owned locale bundle can be shared. Session and consent stay request-local.
const clientBundles = new WeakMap<UnifiedAppMessages, ReturnType<typeof selectClientMessages>>();

function clientMessagesFor(source: UnifiedAppMessages) {
	if (!Object.isFrozen(source)) return selectClientMessages(source);
	let bundle = clientBundles.get(source);
	if (!bundle) {
		bundle = selectClientMessages(source);
		clientBundles.set(source, bundle);
	}
	return bundle;
}

export default async function RootLayout({ children }: PropsWithChildren) {
	const [locale, source, cookieStore, requestHeaders] = await Promise.all([
		getLocale(),
		getMessages(),
		cookies(),
		headers(),
	]);
	const clientMessages = clientMessagesFor(source as UnifiedAppMessages);
	// The public proxy sets the locale header. Seed only an empty session on an
	// initial public document. Any auth cookie (even expired) needs Better Auth.
	const initialNoSession = isCredentialFreePublicDocument(requestHeaders);
	const choice = cookieStore.get("consent")?.value;
	const consentStatus = parseConsentStatus(
		choice === "true" && cookieStore.get("consent_version")?.value !== "2" ? undefined : choice,
	);

	return (
		<html lang={locale} suppressHydrationWarning className={sansFont.variable}>
			<body className={cn("min-h-screen bg-background text-foreground antialiased")}>
				<ConsentProvider initialConsentStatus={consentStatus}>
					<SiteAnalytics />
					<NuqsAdapter>
						<NextIntlClientProvider messages={clientMessages}>
							<ThemeProvider
								attribute="class"
								disableTransitionOnChange
								enableSystem
								defaultTheme={config.defaultTheme}
								themes={Array.from(config.enabledThemes)}
							>
								<ApiClientProvider initialNoSession={initialNoSession}>
									<ClientProviders>
										{children}
										<div className="px-4 py-3 text-center text-muted-foreground">
											<PrivacySettings />
										</div>
										<ConsentBanner />
										<Toaster position="top-right" />
									</ClientProviders>
								</ApiClientProvider>
							</ThemeProvider>
						</NextIntlClientProvider>
					</NuqsAdapter>
				</ConsentProvider>
			</body>
		</html>
	);
}
