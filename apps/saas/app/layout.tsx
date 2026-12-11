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
import { cookies } from "next/headers";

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

export default async function RootLayout({ children }: PropsWithChildren) {
	const locale = await getLocale();
	// The admin layout supplies its namespace, including on client navigation.
	// FAQ and contact copy is rendered only by Server Components from the full messages.
	const {
		admin: _admin,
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
	} = await getMessages();
	const { items: showcaseItems, ...showcaseCopy } =
		home.showcase as UnifiedAppMessages["home"]["showcase"];
	// Video workspaces supply their detailed copy locally; public navigation needs only its labels.
	const clientMessages = {
		...Object.fromEntries(Object.entries(messages).filter(([key]) => key !== "videoV1")),
		...(figurine
			? { figurine: { name: figurine.name, navigationDescription: figurine.navigationDescription } }
			: {}),
		// Image-to-image marketing, examples and FAQs render on the server. Keep only
		// the shared composer and navigation copy in every page's hydration payload.
		...(imageToImage
			? {
					imageToImage: {
						name: imageToImage.name,
						navigationDescription: imageToImage.navigationDescription,
						referenceLabel: imageToImage.referenceLabel,
						referenceNotice: imageToImage.referenceNotice,
						loading: imageToImage.loading,
						composer: imageToImage.composer,
					},
				}
			: {}),
		// Account panels and routes restore their forms locally; public menus need only labels.
		...(settings
			? { settings: { menu: settings.menu, billing: { title: settings.billing.title } } }
			: {}),
		// Sign-in invitations and shared navigation use these labels without a workspace.
		// Organization settings/forms are restored by RegisteredWorkspaceBoundary.
		...(organizations
			? {
					organizations: {
						invitationAlert: organizations.invitationAlert,
						organizationSelect: organizations.organizationSelect,
					},
				}
			: {}),
		// Full return-page copy is restored inside RegisteredWorkspaceBoundary.
		// Public pricing needs only these pending-checkout and recovery actions.
		...(checkoutReturn
			? { checkoutReturn: { finishApproved: checkoutReturn.finishApproved } }
			: {}),
		...(creditPackCheckoutReturn
			? {
					creditPackCheckoutReturn: {
						completed: creditPackCheckoutReturn.completed,
						error: creditPackCheckoutReturn.error,
						review: creditPackCheckoutReturn.review,
						notCompleted: creditPackCheckoutReturn.notCompleted,
						pending: creditPackCheckoutReturn.pending,
						viewStatus: creditPackCheckoutReturn.viewStatus,
					},
				}
			: {}),
		// LandingPage renders the remaining home copy on the server; its interactive
		// sections need only these namespaces during hydration and navigation.
		// The retired creator-workflows section has no routed client consumer.
		home: {
			generator: home.generator,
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
		// Guide pages render editorial copy on the server. PromptBlock owns the interactive labels.
		guides: {
			promptLabel: guides.promptLabel,
			copied: guides.copied,
			copyPrompt: guides.copyPrompt,
			copyFailed: guides.copyFailed,
			selectPrompt: guides.selectPrompt,
		},
		videoEffects: {
			name: videoEffects.name,
			navigationDescription: videoEffects.navigationDescription,
			raindanceName: videoEffects.raindanceName,
			raindanceNavigationDescription: videoEffects.raindanceNavigationDescription,
		},
		// RegisteredWorkspaceBoundary supplies the full purchase and editor copy.
		...(imagePass
			? {
					imagePass: {
						bannerLabel: imagePass.bannerLabel,
						dismissBanner: imagePass.dismissBanner,
						bannerTitle: imagePass.bannerTitle,
						bannerDetail: imagePass.bannerDetail,
						buy: imagePass.buy,
						paidTemplate: imagePass.paidTemplate,
					},
				}
			: {}),
		// Account forms and opened history panels supply their own detailed job copy.
		...(media
			? {
					media: {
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
					},
				}
			: {}),
		// The existing lazy feedback dialog restores its detailed copy when requested.
		...(feedback
			? {
					feedback: {
						entry: feedback.entry,
						footer: feedback.footer,
						report: feedback.report,
						rewardTitle: feedback.rewardTitle,
						rewardDescription: feedback.rewardDescription,
						dismissReward: feedback.dismissReward,
					},
				}
			: {}),
	};
	const cookieStore = await cookies();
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
								<ApiClientProvider>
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
