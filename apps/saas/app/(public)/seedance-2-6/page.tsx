import { StudioShell } from "@shared/components/studio/StudioShell";
import { getBaseUrl } from "@shared/lib/base-url";
import { ChevronDown, Clock3 } from "lucide-react";

import { PublicFooterLinks } from "../../../modules/public-content/components/PublicFooterLinks";
import {
	publicPageIndexing,
	publicPagePath,
	type PublicMetadataProps,
} from "../../../modules/public-content/lib/indexing";
import { createPublicPageMetadata } from "../../../modules/public-content/lib/metadata";
import { seedanceMessages } from "../../../modules/seedance-2-6/messages.server";
import { SeedanceStudio } from "../../../modules/seedance-2-6/SeedanceStudio";
import { CLIPS, clipPath, SEEDANCE_PATH } from "../../../modules/seedance-2-6/studio";

import styles from "../../../modules/seedance-2-6/studio.module.css";

const versions = [
	["Seedance 2.6", "720p · 1080p · 4K"],
	["Seedance 2.6 Flash", "720p · 1080p"],
	["Seedance 2.5", "480p · 720p · 1080p"],
] as const;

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
		url: clipPath(CLIPS[0], ".webp"),
		width: 1600,
		height: 900,
		alt: copy.studio.runway.description,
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
	const { locale, index } = publicPageIndexing(SEEDANCE_PATH, await searchParams);
	const copy = seedanceMessages(locale);
	return (
		<StudioShell>
			<main className={styles.page} lang={locale}>
				{index && <StructuredData locale={locale} />}
				<div className={styles.container}>
					<header className={styles.header}>
						<div>
							<h1>
								Seedance <span>2.6</span>
							</h1>
							<p>{copy.lead}</p>
						</div>
						<p className={styles.availability}>
							<Clock3 size={15} aria-hidden />
							{copy.status}
						</p>
					</header>
					<SeedanceStudio key={locale} locale={locale} copy={copy.studio} />
					<div className={styles.guide}>
						<section>
							<h2>{copy.guide}</h2>
							<p>{copy.intro}</p>
							<div className={styles.tips}>
								{copy.tips.map(({ title, body, example }) => (
									<article key={title}>
										<h3>{title}</h3>
										<p>{body}</p>
										<blockquote>{example}</blockquote>
									</article>
								))}
							</div>
						</section>
						<section aria-labelledby="versions">
							<h2 id="versions">{copy.compare}</h2>
							<p>{copy.about}</p>
							<table aria-labelledby="versions">
								<thead>
									<tr>
										{copy.columns.map((column) => (
											<th key={column} scope="col">
												{column}
											</th>
										))}
									</tr>
								</thead>
								<tbody>
									{versions.map(([model, resolutions], i) => (
										<tr key={model}>
											<th scope="row">{model}</th>
											<td>{resolutions}</td>
											<td>{copy.versions[i]}</td>
										</tr>
									))}
								</tbody>
							</table>
						</section>
						<section>
							<h2>{copy.faq}</h2>
							{copy.questions.map(({ q, a }) => (
								<details key={q}>
									<summary>
										{q}
										<ChevronDown size={18} aria-hidden />
									</summary>
									<p>{a}</p>
								</details>
							))}
						</section>
					</div>
					<PublicFooterLinks />
				</div>
			</main>
		</StudioShell>
	);
}
