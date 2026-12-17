"use client";

import { DocsLink } from "@docs/components/DocsLink";
import { getPublicConfig } from "@repo/config/client";
import { Logo } from "@repo/ui/components/logo";
import { HeaderNavigationMenu } from "@shared/components/studio/HeaderNavigationMenu";
import { StudioToolNavigation } from "@shared/components/studio/StudioToolNavigation";
import { useDocsLayout } from "fumadocs-ui/layouts/docs";
import { ArrowUpRight, PanelLeftIcon } from "lucide-react";
import { useTranslations } from "next-intl";

import "@shared/components/studio/studio.css";

export function DocsHeader() {
	const { slots } = useDocsLayout();
	const { brand } = getPublicConfig();
	const t = useTranslations("common.menu");

	return (
		<header id="nd-subnav" className="docs-product-header">
			<DocsLink className="docs-brand" href="/" aria-label={brand.siteName}>
				<Logo label={brand.siteName} />
			</DocsLink>
			<span className="docs-header-divider" aria-hidden />
			<DocsLink className="docs-header-label" href="/docs">
				Docs
			</DocsLink>
			<nav className="docs-product-links" aria-label="EzImageAI navigation">
				<StudioToolNavigation />
				<DocsLink href="/pricing">{t("pricing")}</DocsLink>
			</nav>
			<div className="docs-header-actions">
				{slots.searchTrigger && <slots.searchTrigger.sm className="docs-icon-button" />}
				<DocsLink className="docs-open-editor" href="/create">
					Open editor <ArrowUpRight aria-hidden />
				</DocsLink>
				<HeaderNavigationMenu registered={false} showAccountActions={false} />
				<slots.sidebar.trigger
					className="docs-icon-button docs-menu-button"
					aria-label="Open documentation navigation"
				>
					<PanelLeftIcon aria-hidden />
				</slots.sidebar.trigger>
			</div>
		</header>
	);
}
