"use client";

import {
	localizedPublicHref,
	publicFooterGroups,
} from "@shared/components/studio/public-navigation";
import { useLocale, useTranslations } from "next-intl";
import Link from "next/link";
import type { ReactNode } from "react";

import { portraitLinkEvents } from "../../portrait-trends/lib/analytics";

// Keep these links in the server-rendered HTML. Reuse the navigation catalog
// already bundled for the header instead of serializing every link again.
export function PublicFooterGroups({ children }: { children: ReactNode }) {
	const locale = useLocale();
	const t = useTranslations();
	return (
		<div className="public-footer-groups">
			{publicFooterGroups(locale).map((group) => (
				<nav
					key={group.id}
					aria-label={"englishLabel" in group ? group.englishLabel : t(group.labelKey)}
					data-footer-group={group.id}
				>
					<h2>{"englishLabel" in group ? group.englishLabel : t(group.labelKey)}</h2>
					<ul>
						{group.links
							.filter((link) => !("englishLabel" in link) || locale === "en")
							.map((link) => (
								<li key={link.href}>
									<Link
										href={
											group.id === "models" || "localized" in link
												? localizedPublicHref(link.href, locale)
												: link.href
										}
										prefetch={false}
										{...portraitLinkEvents(link.href, "footer")}
									>
										{"englishLabel" in link ? link.englishLabel : t(link.labelKey)}
									</Link>
								</li>
							))}
						{group.id === "resources" && children}
					</ul>
				</nav>
			))}
		</div>
	);
}
