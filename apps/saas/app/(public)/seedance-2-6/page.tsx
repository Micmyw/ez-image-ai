import { validVideoJobId } from "@media/lib/generator-navigation";
import { SEEDANCE_26_VIDEO_KEY } from "@repo/config/video-models";
import { StudioShell } from "@shared/components/studio/StudioShell";
import { getBaseUrl } from "@shared/lib/base-url";
import { ChevronDown } from "lucide-react";
import { getMessages } from "next-intl/server";

import { PublicFooterLinks } from "../../../modules/public-content/components/PublicFooterLinks";
import {
	publicPageIndexing,
	publicPagePath,
	type PublicMetadataProps,
} from "../../../modules/public-content/lib/indexing";
import { createPublicPageMetadata } from "../../../modules/public-content/lib/metadata";
import { seedanceMessages, seedanceActions } from "../../../modules/seedance-2-6/messages.server";
import { seedancePlan } from "../../../modules/seedance-2-6/plan.server";
import { SeedanceStudio } from "../../../modules/seedance-2-6/SeedanceStudio";
import { CLIPS, clipPath, FEATURED, SEEDANCE_PATH } from "../../../modules/seedance-2-6/studio";
import { applyPublicVideoSwitches } from "../../../modules/video-v1/public-availability.server";

import styles from "../../../modules/seedance-2-6/studio.module.css";

export async function generateMetadata({ searchParams }: PublicMetadataProps) {
	const search = await searchParams;
	const copy = seedanceMessages(publicPageIndexing(SEEDANCE_PATH, search).locale);
	const metadata = createPublicPageMetadata({
		path: SEEDANCE_PATH,
		title: copy.metaTitle,
		description: copy.description,
		index: true,
		searchParams: search,
	});
	const image = {
		url: clipPath(FEATURED, ".webp"),
		width: 1600,
		height: 900,
		alt: copy.studio[FEATURED.id].description,
	};
	return {
		...metadata,
		openGraph: { ...metadata.openGraph, images: [image] },
		twitter: { ...metadata.twitter, images: [image.url] },
	};
}

function StructuredData({ locale }: { locale: string }) {
	const copy = seedanceMessages(locale);
	const origin = getBaseUrl();
	const url = new URL(publicPagePath(SEEDANCE_PATH, locale), origin).href;
	const data = {
		"@context": "https://schema.org",
		"@type": "WebPage",
		name: copy.metaTitle,
		description: copy.description,
		url,
		inLanguage: locale,
		mainEntity: {
			"@type": "WebApplication",
			name: copy.metaTitle,
			url,
			applicationCategory: "MultimediaApplication",
			operatingSystem: "Web",
		},
		hasPart: CLIPS.map((clip) => ({
			"@type": "VideoObject",
			name: "Seedance 2.6 · " + copy.studio[clip.id].title,
			description: copy.studio[clip.id].description,
			thumbnailUrl: new URL(clipPath(clip, ".webp"), origin).href,
			contentUrl: new URL(clipPath(clip, ".mp4"), origin).href,
			duration: `PT${clip.seconds}S`,
			uploadDate: "2026-12-16",
		})),
		breadcrumb: {
			"@type": "BreadcrumbList",
			itemListElement: [
				{
					"@type": "ListItem",
					position: 1,
					name: "EzImageAI",
					item: new URL(publicPagePath("/", locale), origin).href,
				},
				{ "@type": "ListItem", position: 2, name: "Seedance 2.6", item: url },
			],
		},
	};
	return (
		<script
			type="application/ld+json"
			dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replaceAll("<", "\\u003c") }}
		/>
	);
}

export default async function SeedancePage({ searchParams }: PublicMetadataProps) {
	const search = (await searchParams) ?? {};
	const { locale, index } = publicPageIndexing(SEEDANCE_PATH, search);
	const { videoV1 } = await getMessages({ locale });
	const { [SEEDANCE_26_VIDEO_KEY]: plan } = await applyPublicVideoSwitches({
		[SEEDANCE_26_VIDEO_KEY]: seedancePlan(),
	});
	const initialJobId = validVideoJobId(
		typeof search.videoJob === "string" ? search.videoJob : null,
	);
	const copy = seedanceMessages(locale);
	const [before, after] = copy.title.split("Seedance 2.6");
	return (
		<StudioShell>
			<main className={styles.page} lang={locale}>
				{index && <StructuredData locale={locale} />}
				<div className={styles.container}>
					<SeedanceStudio
						key={locale}
						locale={locale}
						copy={copy.studio}
						messages={{ videoV1, magi: seedanceActions(locale, videoV1.seedance26Frame) }}
						initialJobId={initialJobId}
						plan={plan}
					>
						<h1 className={styles.title}>
							{before && <em>{before}</em>}
							<span>
								Seedance <b>2.6</b>
							</span>
							{after && <em>{after}</em>}
						</h1>
						<p>{copy.lead}</p>
					</SeedanceStudio>
					<section className={styles.guide} aria-labelledby="seedance-faq">
						<h2 id="seedance-faq">{copy.faq}</h2>
						{copy.faqGroups.map(({ heading, questions }) => (
							<div className={styles.faqGroup} key={heading}>
								<h3>{heading}</h3>
								<div>
									{questions.map(({ q, a }) => (
										<details key={q}>
											<summary>
												{q}
												<ChevronDown size={18} aria-hidden />
											</summary>
											<p>{a}</p>
										</details>
									))}
								</div>
							</div>
						))}
					</section>
					<PublicFooterLinks />
				</div>
			</main>
		</StudioShell>
	);
}
