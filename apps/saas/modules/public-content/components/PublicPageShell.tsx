import { getPublicConfig } from "@repo/config/client";
import { Logo } from "@repo/ui/components/logo";
import { IntentPrefetchLink } from "@shared/components/IntentPrefetchLink";
import { PublicHeaderAccount } from "@shared/components/studio/PublicHeaderAccount";
import { StudioToolNavigation } from "@shared/components/studio/StudioToolNavigation";
import { useTranslations } from "next-intl";
import Link from "next/link";
import type { ReactNode } from "react";

import { PublicFooterLinks } from "./PublicFooterLinks";

export function PublicPageShell({
	title,
	description,
	children,
	eyebrow,
	headingMeta,
	compact = false,
}: {
	title: string;
	description: string;
	children: ReactNode;
	eyebrow?: ReactNode;
	headingMeta?: ReactNode;
	compact?: boolean;
}) {
	return (
		<PublicPageFrame compact={compact}>
			<div className="max-w-3xl mx-auto text-center">
				{eyebrow && (
					<div className={`${compact ? "mb-3" : "mb-5"} text-sm text-violet-200`}>{eyebrow}</div>
				)}
				<h1
					className={`${compact ? "text-3xl sm:text-4xl" : "text-4xl sm:text-5xl"} font-semibold text-white tracking-[-0.04em] text-balance`}
				>
					{title}
				</h1>
				<p className="mt-4 text-base leading-7 text-slate-300 sm:text-lg text-balance">
					{description}
				</p>
				{headingMeta && <div className="mt-6 text-sm text-slate-400">{headingMeta}</div>}
			</div>
			<div className={compact ? "mt-6" : "mt-12"}>{children}</div>
		</PublicPageFrame>
	);
}

// Tools integrate their own H1 and instructions with the interactive workspace.
export function PublicPageFrame({
	children,
	compact = false,
}: {
	children: ReactNode;
	compact?: boolean;
}) {
	const t = useTranslations();
	const publicConfig = getPublicConfig();

	return (
		<div
			className="min-h-screen bg-[#100d1b] text-[#f7f3ff]"
			data-public-layout={compact ? "compact" : undefined}
		>
			<header className="top-0 border-white/10 backdrop-blur-xl sticky z-50 border-b bg-[#100d1b]/90">
				<div className="studio-public-topbar container">
					<Link
						prefetch={false}
						href="/"
						className="focus-visible:outline-violet-300 shrink-0 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4"
						aria-label={publicConfig.brand.siteName}
					>
						<Logo className="studio-header-brand" label={publicConfig.brand.siteName} />
					</Link>
					<nav className="studio-public-toplinks" aria-label={t("studio.pageNavigation")}>
						<StudioToolNavigation />
						<IntentPrefetchLink className="px-3 py-2 hover:text-white" href="/pricing">
							{t("common.menu.pricing")}
						</IntentPrefetchLink>
					</nav>
					<PublicHeaderAccount />
				</div>
			</header>

			<main className={compact ? "py-8 sm:py-12" : "py-14 sm:py-20"}>
				<div className="container">{children}</div>
			</main>

			<footer className="py-8 border-t border-[#2c2440] bg-[#0c0914]">
				<div className="gap-8 container flex flex-col">
					<div>
						<Logo
							className="text-white [&_svg]:text-violet-400 [&>span]:block"
							label={publicConfig.brand.siteName}
						/>
						<p className="mt-2 max-w-md text-xs leading-5 text-slate-400">
							{publicConfig.brand.siteDescription}
						</p>
					</div>
					<PublicFooterLinks />
				</div>
			</footer>
		</div>
	);
}
