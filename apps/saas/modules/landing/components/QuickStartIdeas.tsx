import { upgradeHref } from "@payments/lib/upgrade-selection";
import { getPlanEntitlement, IMAGE_SKU_CREDIT_COSTS } from "@repo/config/client";
import { getVideoTemplate } from "@repo/config/video-template-library";
import { getLocale, getTranslations } from "next-intl/server";

import artwork from "../../models/lib/model-artwork-variants.json";
import { publicPagePath } from "../../public-content/lib/indexing";
import { HOMEPAGE_SHOWCASE_KEYS, type HomepageShowcaseEntry } from "../lib/homepage-showcase";
import { HomepageShowcase } from "./HomepageShowcase";
import { MotionPhoto } from "./MotionPhoto";
import { QuickStartCard, type QuickStartCardData } from "./QuickStartCard";

import "./quick-start-ideas.css";

// Resolve these here to keep the model catalog out of the preview bundle.
function scene(image: (typeof artwork)["gpt-15-paper-balloon"]) {
	return {
		thumbnail: image.variants[0]!.src,
		src: image.variants.filter(({ width }) => width <= 960).at(-1)!.src,
	};
}

const scenes = {
	balloons: scene(artwork["gpt-15-paper-balloon"]),
	bird: scene(artwork["seedream-lite-hummingbird"]),
	lighthouse: scene(artwork["gpt-15-paper-lighthouse"]),
};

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
	const starter = getPlanEntitlement("starter");
	const monthly = starter.prices.find(({ interval }) => interval === "month")!;
	const starterPrice = new Intl.NumberFormat(locale, {
		style: "currency",
		currency: monthly.currency,
	}).format(monthly.amount);
	const previewCopy = {
		starter: {
			href: upgradeHref({ planId: "starter", interval: "month" }, locale),
			title: t("home.showcasePopup.starter.title", {
				credits: starter.monthlyCredits,
				price: starterPrice,
			}),
			detail: t("home.showcasePopup.starter.detail", {
				count: Math.floor(starter.monthlyCredits / IMAGE_SKU_CREDIT_COSTS["gpt-image-2-1k"]),
			}),
			action: t("home.showcasePopup.starter.action"),
		},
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
			key: "restore-photo",
			copy: "restorePhoto",
			href: examplePath("restore-photo"),
			image: "/images/landing/frames/album-640.62c77765b26ef8bb.webp",
			prompt: t("home.quickStartPrompts.restorePhoto"),
		},
		{
			key: "gta-6-wallpaper",
			copy: "gtaWallpaper",
			href: `${publicPagePath("/gta-6-wallpaper", locale)}#scene=sports-car&format=phone&mode=photo`,
			image: "/images/landing/frames/coupe-640.2d9d98dbdc627b19.webp",
		},
		{
			key: "christmas",
			copy: "christmas",
			href: publicPagePath("/christmas-wallpaper", locale),
			image: "/images/landing/frames/winter-640.ac8bf0b3650724ea.webp",
		},
	] as const;
	const localizedCards: QuickStartCardData[] = cards.map((card) => ({
		...card,
		title: t(`home.quickStart.items.${card.copy}.title`),
		action: t(`home.quickStart.items.${card.copy}.action`),
		alt: t(`home.quickStart.items.${card.copy}.alt`),
	}));
	return (
		<section
			id="quick-start"
			className="quick-start"
			aria-labelledby="motion-title"
			data-editor-dock-clear=""
		>
			<MotionPhoto scenes={scenes} copy={t.raw("home.motionPhoto")} />
			<h2 className="quick-start-heading" id="quick-start-title">
				{t("home.quickStart.title")}
			</h2>
			<div className="quick-start-grid">
				<HomepageShowcase slides={previewSlides} copy={previewCopy} />
				{localizedCards.map((card) => (
					<QuickStartCard key={card.key} card={card} />
				))}
			</div>
		</section>
	);
}
