import {
	GenerationWorkspace,
	GenerationWorkspaceHeading,
} from "@media/components/GenerationWorkspace";
import { ImagePassBanner } from "@payments/components/ImagePassBanner";
import { PublicPricingPlans } from "@payments/components/PublicPricingPlans";
import { getPublicConfig } from "@repo/config/client";
import { Logo } from "@repo/ui/components/logo";
import { StudioShell } from "@shared/components/studio/StudioShell";
import { ArrowRightIcon, ChevronDownIcon, LockKeyholeIcon, ShieldBanIcon } from "lucide-react";
import { getLocale, getTranslations } from "next-intl/server";
import Link from "next/link";
import type { ReactNode } from "react";

import { FigurineStudio } from "../../figurine/components/FigurineStudio";
import { FigurineStudioMessages } from "../../figurine/components/FigurineStudioMessages";
import { ExploreModels } from "../../models/components/ExploreModels";
import { PhotoIdeaRecommendations } from "../../public-content/components/PhotoIdeaRecommendations";
import { PublicFooterLinks } from "../../public-content/components/PublicFooterLinks";
import { publicPagePath } from "../../public-content/lib/indexing";
import { CREATE_FAQ_KEYS, HOME_FAQ_KEYS } from "../lib/faq";
import { SHOWCASE_ITEMS } from "../lib/showcase-items";
import { BeforeAfterDemo } from "./BeforeAfterDemo";
import { EditingUseCases } from "./EditingUseCases";
import { HomepageHeadline } from "./HomepageHeadline";
import { ImageDiscovery } from "./ImageDiscovery";
import { LandingArtwork } from "./LandingArtwork";
import { LandingGenerator } from "./LandingGenerator";
import { PortraitReel } from "./PortraitReel";
import { ProductScene } from "./ProductScene";
import { QuickStartIdeas } from "./QuickStartIdeas";
import { ShowcaseSection } from "./ShowcaseSection";
import { TextToImageExamples } from "./TextToImageExamples";
import { VideoTemplateRecommendations } from "./VideoTemplateRecommendations";

import "./home-studio.css";

const textExamples = [
	["portrait", "nano-portrait"],
	["city", "seedream-pro-undersea-city"],
	["product", "gpt-campaign"],
] as const;

const editingIdeas = [
	["birthdayPortrait", "Birthday portrait"],
	["tangerineCamera", "Recolor a product"],
	["lunarGreenhouse", "Moonlit scene"],
	["mediterranean", "Restyle a room"],
] as const;

const photoHelp = {
	draft: ["/heic-to-jpg", "Convert an iPhone HEIC to JPG"],
	signin: ["/reference-image-editor", "Use a second photo as a reference"],
	generate: ["/compress-image", "Compress the result to a size limit"],
} as const;

export async function LandingPage({
	editor,
	workspace = false,
}: { editor?: ReactNode; workspace?: boolean } = {}) {
	const locale = await getLocale();
	const showImageDiscovery = !workspace && locale === "en";
	const t = await getTranslations();
	const publicConfig = getPublicConfig();
	const copy = workspace ? "home.create" : "home";
	const faqKeys = workspace ? CREATE_FAQ_KEYS : HOME_FAQ_KEYS;
	const imageTitle = () => {
		if (workspace) return t("studio.tools.title");
		if (locale === "en" && !editor) {
			return (
				<span className="photo-headline">
					<span className="photo-free">Free</span>{" "}
					{t.rich("home.imageEditorHero.promptTitle", {
						accent: (children) => (
							<em>
								{children}
								<svg aria-hidden="true" viewBox="0 0 168 24" fill="none">
									<path
										d="M2 19C32 5 105 1 150 11C103 6 41 11 5 22Q0 23 2 19Z"
										fill="currentColor"
									/>
									<path
										d="M156 1Q157 11 167 13Q157 14 154 24Q154 14 144 12Q154 11 156 1Z"
										fill="currentColor"
									/>
								</svg>
							</em>
						),
					})}
				</span>
			);
		}
		const accent = (children: ReactNode) => <span className="text-[#b79cff]">{children}</span>;
		const promptTitle = t.rich("home.imageEditorHero.promptTitle", { accent });
		// English uses the v2 prompt headline from first paint, without new experiment exposures.
		if (locale === "en") return promptTitle;
		return (
			<HomepageHeadline
				original={t.rich("home.imageEditorHero.title", { accent })}
				alternative={promptTitle}
			/>
		);
	};
	const guides = workspace
		? ([
				[publicPagePath("/image-to-image", locale), t("home.create.referenceGuide")],
				[publicPagePath("/examples", locale), t("home.create.editExamples")],
			] as const)
		: ([
				["/docs/quick-start", t("home.guides.quickStart")],
				["/blog/ai-image-editing-prompts", t("home.guides.prompts")],
				["/blog/private-image-editing-workflow", t("home.guides.privacy")],
			] as const);
	const portraitCopy = (key: "orbit" | "reef" | "ink") => ({
		label: t(`home.portraitReel.${key}.label`),
		alt: t(`home.portraitReel.${key}.alt`),
		prompt: t(`home.portraitReel.${key}.prompt`),
	});
	return (
		<StudioShell>
			<main
				data-home-studio={!workspace || undefined}
				className="studio-home relative bg-[radial-gradient(circle_at_50%_-8rem,rgba(169,139,255,0.17),transparent_34rem),radial-gradient(circle_at_94%_42%,rgba(255,183,124,0.08),transparent_32rem),radial-gradient(circle_at_4%_72%,rgba(108,77,255,0.08),transparent_34rem)]"
			>
				{workspace && <ImagePassBanner />}
				<section
					id="image-editor"
					className={`studio-hero scroll-mt-16${workspace ? " studio-hero-with-image-pass" : ""}`}
				>
					{!workspace && (
						<PortraitReel
							copy={{
								group: t("home.portraitReel.group"),
								sourceAlt: t("home.portraitReel.sourceAlt"),
								orbit: portraitCopy("orbit"),
								reef: portraitCopy("reef"),
								ink: portraitCopy("ink"),
							}}
							original={t("imageToImage.examples.before")}
							action={t("studio.photoStyles.useMyPhoto")}
						/>
					)}
					<div className="container">
						<GenerationWorkspaceHeading
							imageTitle={imageTitle()}
							imageDescription={
								workspace
									? t("home.create.subtitle")
									: editor
										? t("studio.subtitle")
										: t("home.imageEditorHero.subtitle")
							}
							videoTitle={t("videoV1.title")}
							videoDescription={t("videoV1.description")}
						/>

						<GenerationWorkspace>{editor ?? <LandingGenerator />}</GenerationWorkspace>
						<div className="studio-safety mt-4 flex justify-center">
							<a
								href="/terms#prohibited-content"
								target="_blank"
								rel="noopener noreferrer"
								data-test="content-policy-reminder"
								className="min-h-10 gap-2 border-rose-300/20 bg-rose-400/5 px-4 py-2 text-xs font-semibold leading-5 text-rose-200 hover:border-rose-300/40 hover:bg-rose-400/10 hover:text-rose-100 focus-visible:outline-rose-300 inline-flex max-w-full items-center justify-center rounded-full border text-center transition focus-visible:outline-2 focus-visible:outline-offset-4 motion-reduce:transition-none"
							>
								<ShieldBanIcon className="size-4 shrink-0" aria-hidden="true" />
								<span>{t("home.contentPolicyNotice.label")}</span>
								<ArrowRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
								<span className="sr-only"> — {t("home.contentPolicyNotice.details")}</span>
							</a>
						</div>
					</div>
				</section>

				{showImageDiscovery && (
					<ImageDiscovery
						total={SHOWCASE_ITEMS.length}
						ideas={editingIdeas.map(([key, label]) => ({
							key,
							label,
							artwork: (
								<LandingArtwork
									src={SHOWCASE_ITEMS.find((item) => item.key === key)!.image}
									alt={t(`home.showcase.items.${key}.alt`)}
									sizes="(max-width: 640px) 45vw, (min-width: 1540px) 331px, 22vw"
								/>
							),
						}))}
					/>
				)}
				{workspace ? (
					<TextToImageExamples
						title={t("home.create.examples.title")}
						description={t("home.create.examples.description")}
						action={t("home.showcase.usePrompt")}
						examples={textExamples.map(([key, image]) => ({
							src: `/images/models/${image}.webp`,
							title: t(`home.create.examples.${key}.title`),
							alt: t(`home.create.examples.${key}.alt`),
							prompt: t(`home.create.examples.${key}.prompt`),
						}))}
					/>
				) : (
					<ProductScene
						copy={{
							title: t("home.productScene.title"),
							hint: t("home.productScene.hint"),
							original: t("home.productScene.original"),
							edited: t("home.productScene.edited"),
							prompt: t("home.productScene.prompt"),
							before: t("imageToImage.examples.before"),
							after: t("home.showcasePopup.after"),
							compare: t("imageToImage.examples.compare"),
							drag: t("imageToImage.examples.drag"),
							action: t("home.showcase.usePrompt"),
						}}
					/>
				)}
				{!workspace && (
					<div className="home-features container">
						<FigurineStudioMessages studio={t.raw("figurine.studio")}>
							<FigurineStudio variant="home" locale={locale} />
						</FigurineStudioMessages>
						<QuickStartIdeas />
					</div>
				)}
				{!showImageDiscovery && <ExploreModels showFeaturedExample={!workspace} />}
				{workspace ? (
					<BeforeAfterDemo />
				) : (
					<>
						<ShowcaseSection
							filters={{
								all: t("home.promptGroups.all"),
								portraits: t("home.promptGroups.portraits"),
								objects: t("home.promptGroups.objects"),
								places: t("home.promptGroups.places"),
								illustration: t("home.promptGroups.illustration"),
							}}
						/>
						<EditingUseCases />
						<PhotoIdeaRecommendations featured />
						<VideoTemplateRecommendations />
					</>
				)}

				<section id="how-it-works" className="scroll-mt-20 py-20 text-white sm:py-28">
					<div className="container">
						<div className="max-w-3xl mx-auto text-center">
							<p className="text-xs font-bold text-violet-300 tracking-[0.16em] uppercase">
								{t("home.howItWorks.eyebrow")}
							</p>
							<h2 className="mt-3 text-3xl font-semibold sm:text-4xl tracking-[-0.035em]">
								{t(`${copy}.howItWorks.title`)}
							</h2>
							<p className="mt-4 text-base leading-7 text-slate-300">
								{t(`${copy}.howItWorks.description`)}
							</p>
						</div>
						<div className="mt-12 gap-5 md:grid-cols-3 grid">
							{(["draft", "signin", "generate"] as const).map((key, index) => (
								<article
									key={key}
									className="border-white/8 bg-white/[0.035] p-7 backdrop-blur-sm rounded-[1.75rem] border shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]"
								>
									<span className="size-9 border-violet-300/20 bg-violet-300/10 font-mono text-xs font-bold text-violet-200 inline-flex items-center justify-center rounded-full border">
										0{index + 1}
									</span>
									<h3 className="mt-4 text-xl font-semibold">
										{t(`${copy}.howItWorks.steps.${key}.title`)}
									</h3>
									<p className="mt-3 text-sm leading-6 text-slate-300">
										{t(`${copy}.howItWorks.steps.${key}.description`)}
									</p>
									{showImageDiscovery && (
										<Link
											prefetch={false}
											href={photoHelp[key][0]}
											className="mt-3 min-h-11 gap-2 text-sm text-violet-200 hover:text-white inline-flex items-center focus-visible:outline-2"
										>
											{photoHelp[key][1]}
											<ArrowRightIcon className="size-4 shrink-0" aria-hidden="true" />
										</Link>
									)}
								</article>
							))}
						</div>
						<div className="mt-8 gap-x-6 gap-y-3 text-sm text-violet-200 flex flex-wrap justify-center">
							{guides.map(([href, label]) => (
								<Link
									prefetch={false}
									key={href}
									href={href}
									className="hover:text-white underline underline-offset-4"
								>
									{label}
								</Link>
							))}
							{locale === "en" && (
								<Link
									prefetch={false}
									href={workspace ? "/reference-image-editor" : "/blur-image"}
									className="hover:text-white underline underline-offset-4"
								>
									{workspace
										? "Edit a photo with a second image"
										: "Blur faces or cover private text before sharing"}
								</Link>
							)}
						</div>
					</div>
				</section>

				<section id="pricing" className="scroll-mt-20 py-20 sm:py-28">
					<div className="container">
						<div className="max-w-3xl mx-auto text-center">
							<h2 className="text-4xl font-semibold text-white sm:text-5xl tracking-[-0.045em]">
								{t(workspace ? "home.create.pricingTitle" : "home.pricing.title")}
							</h2>
							<p className="mt-5 text-base leading-7 sm:text-lg text-[#b7acbf]">
								{t("home.pricing.description")}
							</p>
						</div>
						{!workspace && (
							<div className="mt-6">
								<ImagePassBanner />
							</div>
						)}
						<PublicPricingPlans
							locale={locale}
							headingLevel={3}
							className="mt-10 sm:mt-12"
							starterEntry={workspace ? "create_pricing" : "homepage_pricing"}
						/>
					</div>
				</section>

				<section id="faq" className="scroll-mt-20 py-20 sm:py-28">
					<div className="max-w-3xl container">
						<div className="text-center">
							<h2 className="text-3xl font-semibold text-white sm:text-4xl tracking-[-0.035em]">
								{t(`${copy}.faq.title`)}
							</h2>
							<p className="mt-3 text-base leading-7 text-slate-300">
								{t(`${copy}.faq.description`)}
							</p>
						</div>
						<div className="mt-8 space-y-3">
							{faqKeys.map((key) => {
								const namespace =
									!workspace && (key === "guestAvailability" || key === "guestVsFree")
										? (`home.faq.items.${key}` as const)
										: (`faq.items.${key}` as const);
								return (
									<details
										key={key}
										className="group border-white/10 bg-white/[0.045] p-5 open:border-violet-400/40 open:bg-white/[0.07] rounded-2xl border shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] transition"
									>
										<summary className="font-semibold text-white focus-visible:outline-violet-300 gap-4 flex cursor-pointer list-none items-center justify-between rounded-md marker:hidden focus-visible:outline-2 focus-visible:outline-offset-4">
											<span>{t(`${namespace}.question`)}</span>
											<ChevronDownIcon
												className="size-4 text-violet-300 shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none"
												aria-hidden="true"
											/>
										</summary>
										<p className="mt-3 text-sm leading-6 text-slate-300">
											{t(`${namespace}.answer`)}
										</p>
									</details>
								);
							})}
						</div>
					</div>
				</section>

				<section data-editor-end="" className="py-14 text-white sm:py-20">
					<div className="container">
						<div className="gap-6 border-violet-300/20 px-6 py-9 md:flex-row md:px-9 md:text-left lg:px-12 relative flex flex-col items-center justify-between overflow-hidden rounded-[2rem] border bg-[radial-gradient(circle_at_12%_0%,rgba(108,77,255,0.42),transparent_24rem),radial-gradient(circle_at_92%_120%,rgba(255,182,122,0.22),transparent_22rem),#1b1430] text-center shadow-[0_28px_90px_-48px_rgba(108,77,255,0.8)]">
							<div>
								<p className="text-xs font-bold text-violet-200 tracking-[0.16em] uppercase">
									{t(`${copy}.finalCta.eyebrow`)}
								</p>
								<h2 className="mt-2 text-3xl font-semibold">{t(`${copy}.finalCta.title`)}</h2>
								<p className="mt-2 max-w-2xl text-sm leading-6 text-slate-300">
									{t(`${copy}.finalCta.description`)}
								</p>
							</div>
							<a
								href="#image-editor"
								className="min-h-12 px-5 text-sm font-semibold hover:bg-white focus-visible:outline-orange-200 inline-flex shrink-0 items-center rounded-xl bg-[#f7f3ff] text-[#34246f] shadow-[0_12px_36px_-18px_rgba(255,255,255,0.8)] transition focus-visible:outline-2 focus-visible:outline-offset-4"
							>
								{t(`${copy}.finalCta.button`)}
								<ArrowRightIcon className="ml-2 size-4" aria-hidden="true" />
							</a>
						</div>
					</div>
				</section>
			</main>

			<footer className="py-10 bg-[#0f0b16]">
				<div className="gap-8 container flex flex-col items-stretch">
					<div>
						<Logo
							className="text-white [&_svg]:text-violet-400 [&>span]:block"
							label={publicConfig.brand.siteName}
						/>
						<p className="mt-2 max-w-lg text-xs leading-5 text-slate-400">
							{publicConfig.brand.siteDescription}
						</p>
					</div>
					<div className="gap-4 text-sm font-medium text-slate-300 flex flex-wrap items-center justify-center">
						<Link
							prefetch={false}
							href={editor ? "/settings/general" : "/login"}
							className="rounded hover:text-white focus-visible:outline-violet-300 focus-visible:outline-2 focus-visible:outline-offset-4"
						>
							{editor ? t("studio.panels.general") : t("common.menu.login")}
						</Link>
						<Link
							prefetch={false}
							href={editor ? "#image-editor" : "/signup"}
							className="rounded hover:text-white focus-visible:outline-violet-300 focus-visible:outline-2 focus-visible:outline-offset-4"
						>
							{t("common.menu.startEditing")}
						</Link>
						<a
							href="#pricing"
							className="rounded hover:text-white focus-visible:outline-violet-300 focus-visible:outline-2 focus-visible:outline-offset-4"
						>
							{t("common.menu.pricing")}
						</a>
						<span className="gap-1.5 text-xs text-slate-400 inline-flex items-center">
							<LockKeyholeIcon className="size-3.5" aria-hidden="true" />
							{t("home.imageEditorHero.private")}
						</span>
					</div>
					<PublicFooterLinks />
				</div>
			</footer>
		</StudioShell>
	);
}
