import "server-only";
import { config } from "@config";
import { FeedbackButton } from "@shared/components/FeedbackButton";
import { useLocale, useTranslations } from "next-intl";
import Link from "next/link";

import { getFeaturedPhotoIdeas } from "../lib/content";
import { PublicFooterGroups } from "./PublicFooterGroups";

import "./public-footer.css";

const legalLinks = [
	{ href: "/pricing", labelKey: "common.menu.pricing" },
	{ href: "/privacy", labelKey: "common.footer.privacyPolicy" },
	{ href: "/terms", labelKey: "common.footer.termsAndConditions" },
	{ href: "/contact#report-content", labelKey: "publicContent.contact.reporting.footerLabel" },
] as const;

export function PublicFooterLinks({
	className,
	internalContact = false,
}: {
	className?: string;
	internalContact?: boolean;
}) {
	const t = useTranslations();
	const locale = useLocale();
	const featuredPhotoIdeas = getFeaturedPhotoIdeas(locale, 2);

	return (
		<div className={`public-footer-navigation ${className ?? ""}`} data-footer-navigation>
			<PublicFooterGroups>
				{featuredPhotoIdeas.map((post) => (
					<li key={post.slug}>
						<Link href={`/blog/${post.slug}`} prefetch={false}>
							{post.title}
						</Link>
					</li>
				))}
			</PublicFooterGroups>
			<div className="public-footer-bottom">
				<div className="public-footer-legal">
					{legalLinks.map(({ href, labelKey }) => (
						<Link key={href} href={href} prefetch={false}>
							{t(labelKey)}
						</Link>
					))}
				</div>
				{internalContact ? (
					<Link href="/contact" prefetch={false} className="public-footer-support">
						{t("common.footer.support")}
					</Link>
				) : (
					config.supportEmail && (
						<a href={`mailto:${config.supportEmail}`} className="public-footer-support">
							{t("common.footer.support")}: {config.supportEmail}
						</a>
					)
				)}
				{!internalContact && <FeedbackButton supportEmail={config.supportEmail} variant="footer" />}
			</div>
		</div>
	);
}
