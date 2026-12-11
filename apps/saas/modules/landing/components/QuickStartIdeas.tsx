import { getVideoTemplate } from "@repo/config/video-template-library";
import { getLocale, getTranslations } from "next-intl/server";

import { publicPagePath } from "../../public-content/lib/indexing";
import { HOMEPAGE_SHOWCASE_KEYS, type HomepageShowcaseEntry } from "../lib/homepage-showcase";
import { HomepageShowcase } from "./HomepageShowcase";
import { QuickStartCard, type QuickStartCardData } from "./QuickStartCard";

import "./quick-start-ideas.css";

export async function QuickStartIdeas() {
	const locale = await getLocale();
	const t = await getTranslations();
	const createPath = publicPagePath("/create", locale);
	const examplePath = (key: string) =>
		`${createPath}${createPath.includes("?") ? "&" : "?"}example=${key}`;
	const previewActions = {
		watercolor: {
			href: examplePath("watercolor"),
			prompt: t("home.quickStartPrompts.watercolor"),
		},
		"vintage-photo": {
			href: examplePath("vintage-photo"),
			prompt: t("home.quickStartPrompts.vintagePhoto"),
		},
		christmas: { href: publicPagePath("/christmas-wallpaper", locale) },
		"green-booth-freestyle": {
			href: publicPagePath(getVideoTemplate("green-booth-freestyle")!.canonicalPath, locale),
		},
	};
	const previewSlides: HomepageShowcaseEntry[] = HOMEPAGE_SHOWCASE_KEYS.map((key) => ({
		key,
		...previewActions[key],
		title: t(`home.showcasePopup.items.${key}.title`),
		label: t(`home.showcasePopup.items.${key}.label`),
		action:
			key === "watercolor" || key === "vintage-photo"
				? t("studio.photoStyles.useMyPhoto")
				: t(`home.showcasePopup.items.${key}.action`),
		description: t(`home.showcasePopup.items.${key}.description`),
	}));
	const previewCopy = {
		trigger: t("home.showcasePopup.trigger"),
		eyebrow: t("home.showcasePopup.eyebrow"),
		image: t("home.showcasePopup.image"),
		video: t("home.showcasePopup.video"),
		before: t("home.showcasePopup.before"),
		after: t("home.showcasePopup.after"),
		compare: t("home.showcasePopup.compare"),
		close: t("home.showcasePopup.close"),
		previous: t("home.showcasePopup.previous"),
		next: t("home.showcasePopup.next"),
		play: t("home.showcasePopup.play"),
		pause: t("home.showcasePopup.pause"),
		mute: t("home.showcasePopup.mute"),
		unmute: t("home.showcasePopup.unmute"),
		retry: t("home.showcasePopup.retry"),
		progress: t("home.showcasePopup.progress"),
	};
	const cards = [
		{
			key: "christmas",
			copy: "christmas",
			href: publicPagePath("/christmas-wallpaper", locale),
			image: "/images/christmas/globe.webp",
		},
		{
			key: "restore-photo",
			copy: "restorePhoto",
			href: examplePath("restore-photo"),
			image: "/images/effects/1980s-ai-photo/family-snapshot-v3.webp",
			prompt: t("home.quickStartPrompts.restorePhoto"),
		},
		{
			key: "birthday-card",
			copy: "birthdayCard",
			href: examplePath("birthday-card"),
			image: "/images/quick-start/birthday-card.webp",
			prompt: t("home.quickStartPrompts.birthdayCard"),
		},
	] as const;
	const localizedCards: QuickStartCardData[] = cards.map((card) => ({
		...card,
		title: t(`home.quickStart.items.${card.copy}.title`),
		description: t(`home.quickStart.items.${card.copy}.description`),
		input: t(`home.quickStart.items.${card.copy}.input`),
		action: t(`home.quickStart.items.${card.copy}.action`),
		alt: t(`home.quickStart.items.${card.copy}.alt`),
		...(card.key === "birthday-card"
			? {
					birthday: {
						portraitAlt: t("home.showcase.items.birthdayPortrait.alt"),
						portraitLabel: t("home.quickStart.birthdayPreview.portrait"),
						dogLabel: t("home.quickStart.birthdayPreview.dog"),
						pause: t("home.quickStart.birthdayPreview.pause"),
						play: t("home.quickStart.birthdayPreview.play"),
					},
				}
			: {}),
	}));
	return (
		<section
			id="quick-start"
			className="quick-start container"
			aria-labelledby="quick-start-title"
			data-editor-dock-clear=""
		>
			<div className="quick-start-heading">
				<div>
					<p className="quick-start-eyebrow">{t("home.quickStart.eyebrow")}</p>
					<h2 id="quick-start-title">{t("home.quickStart.title")}</h2>
				</div>
				<HomepageShowcase slides={previewSlides} copy={previewCopy} />
			</div>
			<div className="quick-start-grid">
				{localizedCards.map((card) => (
					<QuickStartCard key={card.key} card={card} />
				))}
			</div>
		</section>
	);
}
