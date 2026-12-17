import { ToolPromptProvider } from "@media/lib/tool-prompt-context";
import { IMAGE_SKU_CREDIT_COSTS, IMAGE_SKU_KEYS_BY_PRODUCT } from "@repo/config/client";
import { ImageStudioShell } from "@shared/components/ImageEditorSession";
import {
	ArrowDownRight,
	ArrowUpRight,
	ChevronDown,
	Expand,
	Layers,
	Scan,
	Scissors,
	Type,
} from "lucide-react";
import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { Suspense } from "react";

import { ImageToolWorkspace } from "../../../modules/image-tools/components/ImageToolWorkspace";
import {
	BANANA_ART,
	BANANA_INSPIRATION,
	NANO_BANANA_3_CUP as cup,
	NANO_BANANA_3_PATH as path,
} from "../../../modules/image-tools/lib/nano-banana-3";
import { InspirationPrompt } from "../../../modules/models/components/InspirationPrompt";
import { PublicFooterLinks } from "../../../modules/public-content/components/PublicFooterLinks";
import {
	publicPageIndexing,
	publicPagePath,
	type PublicMetadataProps,
} from "../../../modules/public-content/lib/indexing";
import { createPublicPageMetadata } from "../../../modules/public-content/lib/metadata";

import styles from "./page.module.css";

export async function generateMetadata({ searchParams }: PublicMetadataProps) {
	const search = await searchParams;
	const { locale } = publicPageIndexing(path, search);
	const t = await getTranslations({ locale, namespace: "nanoBanana3" });
	return createPublicPageMetadata({
		path,
		title: t("metaTitle"),
		description: t("description"),
		searchParams: search,
		index: true,
	});
}

const featureIcons = { detail: Scan, lettering: Type, cutout: Scissors, layers: Layers };
const productKey = "image-nano-banana-3";
const exampleSelection = {
	productKey,
	skuKey: "nano-banana-3-1k",
	aspectRatio: "1:1",
	outputFormat: "jpeg",
	background: "auto",
} as const;

const landscape = { ...exampleSelection, aspectRatio: "3:2" } as const;

export default async function NanoBanana3Page({ searchParams }: PublicMetadataProps) {
	const search = (await searchParams) ?? {};
	const { locale } = publicPageIndexing(path, search);
	const [t, policy, fineLayers, studio] = await Promise.all([
		getTranslations({ locale, namespace: "nanoBanana3" }),
		getTranslations({ locale, namespace: "home.contentPolicyNotice" }),
		getTranslations({ locale, namespace: "home.motionPhoto.fine" }),
		getTranslations({ locale, namespace: "studio" }),
	]);
	const usePrompt = t("usePrompt");
	const [before, modelName, version, after] = t("title").split(/(Nano Banana )(3)/);
	const pricesFirst = locale === "es" || locale === "de";
	const prompts =
		locale === "en"
			? (["sticker", "poster", "edit"] as const)
			: (["edit", "sticker", "poster"] as const);
	const prices = (
		<section className={styles.section} aria-labelledby="banana-credits">
			<h2 id="banana-credits">{t("prices")}</h2>
			<dl className={styles.rates}>
				{IMAGE_SKU_KEYS_BY_PRODUCT[productKey].map((skuKey) => (
					<div key={skuKey}>
						<dt>{skuKey.split("-").at(-1)?.toUpperCase()}</dt>
						<dd>{t("credits", { count: IMAGE_SKU_CREDIT_COSTS[skuKey] })}</dd>
					</div>
				))}
			</dl>
			<p className={styles.resolutionNote}>{t("resolutionNote")}</p>
			<p>
				{t("funding")}{" "}
				<Link prefetch={false} href="/image-pass">
					{t("pass")}
				</Link>
			</p>
		</section>
	);
	return (
		<ImageStudioShell>
			<ToolPromptProvider initialPrompt="" returnPath={path} returnLocale={locale}>
				<main className={styles.page} lang={locale}>
					<div className={styles.container}>
						<div className={styles.studio}>
							<header className={styles.hero}>
								<h1>
									{before}
									{modelName && (
										<strong>
											{modelName}
											<em>{version}</em>
										</strong>
									)}
									{after}
								</h1>
								<a href="#banana-credits" aria-label={t("prices")} title={t("prices")}>
									1K – 8K <ArrowDownRight size={14} aria-hidden="true" />
								</a>
							</header>
							<div className={styles.art}>
								<img
									src={BANANA_ART.src}
									width="1200"
									height="800"
									alt="A golden glass banana taking shape from violet pixels"
									lang="en"
									fetchPriority="high"
								/>
								<InspirationPrompt
									prompt={BANANA_ART.prompt}
									selection={landscape}
									label={usePrompt}
								/>
							</div>
							<section id="image-editor" className={styles.editor} aria-label={t("title")}>
								<Suspense fallback={<output aria-live="polite">{t("loading")}</output>}>
									<ImageToolWorkspace searchParams={Promise.resolve(search)} />
								</Suspense>
								<Link href="/terms#prohibited-content" className={styles.policy} prefetch={false}>
									{policy("label")}
								</Link>
							</section>
						</div>
						<section className={styles.inspiration} aria-labelledby="banana-inspiration">
							<div className={styles.bar}>
								<h2 id="banana-inspiration">{studio("explore")}</h2>
								<Link href={`${publicPagePath("/", locale)}#motion-photo`} prefetch={false}>
									<Layers size={16} aria-hidden="true" /> {fineLayers("title")}{" "}
									<ArrowUpRight size={14} aria-hidden="true" />
								</Link>
							</div>
							<div className={styles.gallery}>
								{BANANA_INSPIRATION.map(({ src, alt, prompt }) => (
									<article key={src} aria-label={alt} className={styles.tile}>
										<img
											src={src}
											width="540"
											height="360"
											loading="lazy"
											decoding="async"
											alt={alt}
											lang="en"
										/>
										<InspirationPrompt prompt={prompt} selection={landscape} label={usePrompt} />
									</article>
								))}
								<figure className={styles.tile} aria-label={t("cupTitle")}>
									<img {...cup.image} alt={t("cupAlt")} loading="lazy" decoding="async" />
									<InspirationPrompt
										prompt={cup.prompt}
										selection={exampleSelection}
										label={usePrompt}
									/>
									<a
										className={styles.original}
										href={cup.original}
										aria-label={t("original")}
										title={t("original")}
									>
										<Expand size={15} aria-hidden="true" />
									</a>
								</figure>
							</div>
						</section>
						{pricesFirst && prices}
						<section className={styles.section} aria-labelledby="banana-prompts">
							<h2 id="banana-prompts">{t("prompts")}</h2>
							<div className={styles.promptGrid}>
								{prompts.map((key) => (
									<article key={key} data-prompt={key}>
										<details>
											<summary>
												<ChevronDown size={16} aria-hidden="true" />
												<h3>{t(`${key}.title`)}</h3>
											</summary>
											<p>{t(`${key}.prompt`)}</p>
										</details>
										<InspirationPrompt
											prompt={t(`${key}.prompt`)}
											selection={{
												...exampleSelection,
												aspectRatio: key === "poster" ? "3:4" : key === "edit" ? "auto" : "1:1",
												outputFormat: key === "sticker" ? "png" : "jpeg",
												background: key === "sticker" ? "transparent" : "auto",
											}}
											label={usePrompt}
										/>
									</article>
								))}
							</div>
						</section>
						{!pricesFirst && prices}
						<section className={styles.section} aria-labelledby="banana-features">
							<h2 id="banana-features">{t("features.title")}</h2>
							<p className={styles.intro}>{t("intro")}</p>
							<ul className={styles.features}>
								{(["detail", "lettering", "cutout", "layers"] as const).map((feature) => {
									const Icon = featureIcons[feature];
									return (
										<li key={feature}>
											<details>
												<summary>
													<Icon size={18} aria-hidden="true" />
													<h3>{t(`features.${feature}.title`)}</h3>
													<ChevronDown size={16} aria-hidden="true" />
												</summary>
												<p>{t(`features.${feature}.body`)}</p>
											</details>
										</li>
									);
								})}
							</ul>
						</section>
						<section className={styles.section} aria-labelledby="banana-faq">
							<h2 id="banana-faq">{t("questions")}</h2>
							{(["faq1", "faq2", "faq3"] as const).map((key) => (
								<details key={key} className={styles.question}>
									<summary>
										{t(`${key}.q`)}
										<ChevronDown size={16} aria-hidden="true" />
									</summary>
									<p>
										{t(`${key}.a`, { minCredits: IMAGE_SKU_CREDIT_COSTS["nano-banana-3-1k"] })}{" "}
										{locale === "en" && key === "faq3" && (
											<Link prefetch={false} href="/models/nano-banana-2">
												Nano Banana 2
											</Link>
										)}
									</p>
								</details>
							))}
						</section>
						<PublicFooterLinks />
					</div>
				</main>
			</ToolPromptProvider>
		</ImageStudioShell>
	);
}
