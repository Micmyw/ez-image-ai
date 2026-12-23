import { validVideoJobId } from "@media/lib/generator-navigation";
import { StudioShell } from "@shared/components/studio/StudioShell";
import { ChevronDown } from "lucide-react";
import { getMessages } from "next-intl/server";

import { MagiStudio } from "../../../modules/magi-2/MagiStudio";
import { magiMessages } from "../../../modules/magi-2/messages.server";
import { magiStudioPlan } from "../../../modules/magi-2/plan.server";
import { MAGI_PATH } from "../../../modules/magi-2/studio";
import { PublicFooterLinks } from "../../../modules/public-content/components/PublicFooterLinks";
import {
	publicPageIndexing,
	type PublicMetadataProps,
} from "../../../modules/public-content/lib/indexing";
import { createPublicPageMetadata } from "../../../modules/public-content/lib/metadata";
import { applyPublicVideoSwitches } from "../../../modules/video-v1/public-availability.server";

import styles from "../../../modules/magi-2/studio.module.css";

export async function generateMetadata({ searchParams }: PublicMetadataProps) {
	const search = await searchParams;
	const copy = magiMessages(publicPageIndexing(MAGI_PATH, search).locale);
	const metadata = createPublicPageMetadata({
		path: MAGI_PATH,
		title: copy.metaTitle,
		description: copy.description,
		index: true,
		searchParams: search,
	});
	const image = {
		url: "/images/magi-2/art-1440.webp",
		width: 1440,
		height: 810,
		alt: copy.art.alt,
	};
	return {
		...metadata,
		openGraph: { ...metadata.openGraph, images: [image] },
		twitter: { ...metadata.twitter, images: [image.url] },
	};
}

export default async function MagiPage({ searchParams }: PublicMetadataProps) {
	const search = (await searchParams) ?? {};
	const { locale } = publicPageIndexing(MAGI_PATH, search);
	const copy = magiMessages(locale);
	const [beforeName, afterName] = copy.title.split("MAGI-2");
	const { videoV1 } = await getMessages({ locale });
	const initialJobId = validVideoJobId(
		typeof search.videoJob === "string" ? search.videoJob : null,
	);
	return (
		<StudioShell>
			<main className={styles.page} lang={locale}>
				<div className={styles.container}>
					<header className={styles.header}>
						<h1>
							{beforeName}
							<strong>MAGI-2</strong>
							{afterName}
						</h1>
						<p>{copy.lead}</p>
					</header>
					<MagiStudio
						locale={locale}
						copy={copy}
						videoMessages={videoV1}
						initialJobId={initialJobId}
						plan={await applyPublicVideoSwitches(magiStudioPlan())}
					/>
					<section className={styles.faq} aria-labelledby="magi-questions">
						<h2 id="magi-questions">{copy.faq}</h2>
						<div>
							{[copy.about, copy.how, copy.reference, copy.sound, copy.credits, copy.privacy].map(
								({ question, answer }) => (
									<details key={question}>
										<summary>
											{question}
											<ChevronDown aria-hidden size={18} />
										</summary>
										<p>{answer}</p>
									</details>
								),
							)}
						</div>
					</section>
					<PublicFooterLinks />
				</div>
			</main>
		</StudioShell>
	);
}
