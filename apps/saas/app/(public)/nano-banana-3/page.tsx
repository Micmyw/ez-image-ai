import { ToolPromptProvider } from "@media/lib/tool-prompt-context";
import { IMAGE_SKU_CREDIT_COSTS, IMAGE_SKU_KEYS_BY_PRODUCT } from "@repo/config/client";
import { StudioShell } from "@shared/components/studio/StudioShell";
import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { Suspense } from "react";

import { ImageToolWorkspace } from "../../../modules/image-tools/components/ImageToolWorkspace";
import {
	NANO_BANANA_3_CUP as cup,
	NANO_BANANA_3_PATH as path,
} from "../../../modules/image-tools/lib/nano-banana-3";
import { InspirationPrompt } from "../../../modules/models/components/InspirationPrompt";
import { PublicFooterLinks } from "../../../modules/public-content/components/PublicFooterLinks";
import {
	publicPageIndexing,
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

const productKey = "image-nano-banana-3";
const exampleSelection = {
	productKey,
	skuKey: "nano-banana-3-1k",
	aspectRatio: "1:1",
	outputFormat: "jpeg",
	background: "auto",
} as const;

export default async function NanoBanana3Page({ searchParams }: PublicMetadataProps) {
	const search = (await searchParams) ?? {};
	const { locale } = publicPageIndexing(path, search);
	const [t, policy] = await Promise.all([
		getTranslations({ locale, namespace: "nanoBanana3" }),
		getTranslations({ locale, namespace: "home.contentPolicyNotice" }),
	]);
	const usePrompt = t("usePrompt");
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
				{t("funding")} <Link href="/image-pass">{t("pass")}</Link>
			</p>
		</section>
	);
	return (
		<StudioShell>
			<ToolPromptProvider initialPrompt="" returnPath={path} returnLocale={locale}>
				<main className={styles.page} lang={locale}>
					<div className={styles.container}>
						<header className={styles.hero}>
							<h1>{t("title")}</h1>
							<p>{t("intro")}</p>
						</header>
						<div className={styles.studio}>
							<section id="image-editor" className={styles.editor} aria-label={t("title")}>
								<Suspense fallback={<output aria-live="polite">{t("loading")}</output>}>
									<ImageToolWorkspace searchParams={Promise.resolve(search)} />
								</Suspense>
								<Link href="/terms#prohibited-content" className={styles.policy} prefetch={false}>
									{policy("label")}
								</Link>
							</section>
							<figure className={styles.sample}>
								<a href={cup.original} aria-label={t("original")}>
									<img {...cup.image} alt={t("cupAlt")} decoding="async" />
								</a>
								<figcaption>
									<span>{t("cupTitle")}</span>
									<a href={cup.original}>{t("original")}</a>
								</figcaption>
								<details>
									<summary>{t("prompt")}</summary>
									<p lang="en">{cup.prompt}</p>
								</details>
								<InspirationPrompt
									prompt={cup.prompt}
									selection={exampleSelection}
									label={usePrompt}
								/>
							</figure>
						</div>
						{pricesFirst && prices}
						<section className={styles.section} aria-labelledby="banana-features">
							<h2 id="banana-features">{t("features.title")}</h2>
							<ul className={styles.features}>
								{(["detail", "lettering", "cutout", "layers"] as const).map((feature) => (
									<li key={feature}>
										<h3>{t(`features.${feature}.title`)}</h3>
										<p>{t(`features.${feature}.body`)}</p>
									</li>
								))}
							</ul>
						</section>
						<section className={styles.section} aria-labelledby="banana-prompts">
							<h2 id="banana-prompts">{t("prompts")}</h2>
							<div className={styles.promptGrid}>
								{prompts.map((key) => (
									<article key={key} data-prompt={key}>
										<h3>{t(`${key}.title`)}</h3>
										<p>{t(`${key}.prompt`)}</p>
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
						<section className={styles.section} aria-labelledby="banana-faq">
							<h2 id="banana-faq">{t("questions")}</h2>
							{(["faq1", "faq2", "faq3"] as const).map((key) => (
								<details key={key} className={styles.question}>
									<summary>{t(`${key}.q`)}</summary>
									<p>
										{t(`${key}.a`, { minCredits: IMAGE_SKU_CREDIT_COSTS["nano-banana-3-1k"] })}{" "}
										{locale === "en" && key === "faq3" && (
											<Link href="/models/nano-banana-2">Nano Banana 2</Link>
										)}
									</p>
								</details>
							))}
						</section>
						<PublicFooterLinks />
					</div>
				</main>
			</ToolPromptProvider>
		</StudioShell>
	);
}
