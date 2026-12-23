import { validVideoJobId } from "@media/lib/generator-navigation";
import shared from "@repo/i18n/translations/en/magi-2.json";
import { StudioShell } from "@shared/components/studio/StudioShell";
import { getBaseUrl } from "@shared/lib/base-url";
import { ChevronDown } from "lucide-react";
import { getMessages } from "next-intl/server";
import Link from "next/link";

import { HappyWanStudio } from "../../../modules/happywan/HappyWanStudio";
import { happyWanPlan } from "../../../modules/happywan/plan.server";
import {
	estimate,
	HAPPY_WAN_PATH,
	PRIME,
	STANDARD,
	SHOTS,
	shotPath,
	type StudioPlan,
} from "../../../modules/happywan/studio";
import { PublicFooterLinks } from "../../../modules/public-content/components/PublicFooterLinks";
import {
	publicPageIndexing,
	type PublicMetadataProps,
} from "../../../modules/public-content/lib/indexing";
import { createPublicPageMetadata } from "../../../modules/public-content/lib/metadata";
import { applyPublicVideoSwitches } from "../../../modules/video-v1/public-availability.server";

import styles from "../../../modules/happywan/studio.module.css";

const title = "HappyWan & HappyWan Prime AI Video Generator";
const description =
	"Create 2–30 second videos from text or a first frame with HappyWan or HappyWan Prime. Watch examples, try camera moves and compare credit costs up to 1080p.";
const cover = shotPath(SHOTS[0], ".webp");

export async function generateMetadata({ searchParams }: PublicMetadataProps) {
	const metadata = createPublicPageMetadata({
		path: HAPPY_WAN_PATH,
		title,
		description,
		index: true,
		searchParams: await searchParams,
	});
	const image = { url: cover, width: 1600, height: 900, alt: SHOTS[0].description };
	return {
		...metadata,
		openGraph: { ...metadata.openGraph, images: [image] },
		twitter: { ...metadata.twitter, images: [cover] },
	};
}

function StructuredData() {
	const origin = getBaseUrl();
	const url = new URL(HAPPY_WAN_PATH, origin).href;
	const data = {
		"@context": "https://schema.org",
		"@type": "WebPage",
		name: title,
		description,
		url,
		inLanguage: "en",
		primaryImageOfPage: {
			"@type": "ImageObject",
			url: new URL(cover, origin).href,
			width: 1600,
			height: 900,
		},
		mainEntity: {
			"@type": "WebApplication",
			"@id": url + "#create-video",
			url,
			name: "HappyWan AI Video Generator",
			applicationCategory: "MultimediaApplication",
			operatingSystem: "Web",
			inLanguage: "en",
			featureList: [
				"HappyWan and HappyWan Prime",
				"Text to video",
				"Image to video from a first frame",
				"Optional audio",
				"2–30 second MP4 video",
				"480p, 720p and 1080p",
			],
		},
		breadcrumb: {
			"@type": "BreadcrumbList",
			itemListElement: [
				{ "@type": "ListItem", position: 1, name: "EzImageAI", item: new URL("/", origin).href },
				{ "@type": "ListItem", position: 2, name: "HappyWan", item: url },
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

// Reuse only the action and upload strings. Keep the other studio's copy off this route.
const actionKeys = [
	"shortfall",
	"remainder",
	"shorterOption",
	"refresh",
	"viewCredits",
	"priceDetail",
	"pending",
	"signIn",
	"unsignedLogin",
	"generate",
	"unavailable",
	"copy",
	"copied",
	"cancel",
	"soundOn",
	"soundOff",
	"oneImage",
	"imageError",
] as const;
const actions = {
	...Object.fromEntries(actionKeys.map((key) => [key, shared[key]])),
	tryPrompt: "Try a prompt",
	invalidSize:
		"Choose an image with sides of 240–8,000 px. The long side can be up to 8 times the short side.",
};

export default async function HappyWanPage({ searchParams }: PublicMetadataProps) {
	const search = (await searchParams) ?? {};
	const { videoV1 } = await getMessages({ locale: "en" });
	const initialJobId = validVideoJobId(
		typeof search.videoJob === "string" ? search.videoJob : null,
	);
	const plan = await applyPublicVideoSwitches(happyWanPlan());
	return (
		<StudioShell>
			<main className={styles.page} lang="en">
				{publicPageIndexing(HAPPY_WAN_PATH, search).index && <StructuredData />}
				<HappyWanStudio
					messages={{ videoV1, magi: actions }}
					initialJobId={initialJobId}
					plan={plan}
				/>
				<div className={styles.container}>
					<Compare plan={plan} />
					<section className={styles.guide} aria-labelledby="directions">
						<div>
							<h2 id="directions">How to direct a HappyWan shot</h2>
							<ol>
								<li>
									<strong>Set the opening frame.</strong> Describe the subject and light, or upload
									a photo to establish them.
								</li>
								<li>
									<strong>Give the camera one move.</strong> Try a slow orbit for a portrait or a
									rapid fly-through for a landscape. Name the final frame.
								</li>
								<li>
									<strong>Time the reveal.</strong> Start with five seconds for a single action.
									Give a longer move room to finish, add sound if you want it, then review the
									credits and confirm.
								</li>
							</ol>
						</div>
						<figure>
							<img
								loading="lazy"
								alt={SHOTS[3].description}
								src={shotPath(SHOTS[3], ".webp")}
								width="1600"
								height="900"
							/>
							<figcaption>
								<strong>First Light · Example prompt</strong>
								<p>{SHOTS[3].prompt}</p>
							</figcaption>
						</figure>
					</section>
					<section className={styles.faq} aria-labelledby="questions">
						<div>
							<h2 id="questions">HappyWan FAQ</h2>
							<Link prefetch={false} href="/docs/video-beta">
								Video generation guide
							</Link>
						</div>
						<div>
							{questions.map(([question, answer]) => (
								<details key={question}>
									<summary>
										{question}
										<ChevronDown aria-hidden size={18} />
									</summary>
									<p>{answer}</p>
								</details>
							))}
						</div>
					</section>
					<nav className={styles.related} aria-label="Related video tools">
						<Link href="/create?mode=video" prefetch={false}>
							All video models
						</Link>
						<Link href="/magi-2" prefetch={false}>
							MAGI-2 video generator
						</Link>
						<a href="#create-video">Back to HappyWan ↑</a>
					</nav>
					<PublicFooterLinks className={styles.footer} />
				</div>
			</main>
		</StudioShell>
	);
}

function Compare({ plan }: { plan: StudioPlan }) {
	const regular = plan[STANDARD].rates["720p"]!;
	const prime = plan[PRIME].rates["720p"]!;
	return (
		<section className={styles.compare} id="compare" aria-labelledby="models">
			<div>
				<h2 id="models">HappyWan vs. HappyWan Prime</h2>
				<p>
					HappyWan uses fewer credits. HappyWan Prime is built for faster generation. Both turn text
					or a single first frame into an MP4 with optional sound, using the same durations, aspect
					ratios and resolutions.
				</p>
				<p>
					At 720p, the first two seconds cost {regular.base} credits with HappyWan or {prime.base}{" "}
					with Prime. Each extra second adds {regular.extra} or {prime.extra} credits respectively
					at standard rates.
				</p>
			</div>
			<div>
				<table>
					<caption>Credits for a 5-second video</caption>
					<thead>
						<tr>
							<th scope="col">Resolution</th>
							<th scope="col">HappyWan</th>
							<th scope="col">HappyWan Prime</th>
						</tr>
					</thead>
					<tbody>
						{["480p", "720p", "1080p"].map((resolution) => (
							<tr key={resolution}>
								<th scope="row">{resolution}</th>
								{[STANDARD, PRIME].map((key) => {
									const rate = plan[key].rates[resolution]!;
									return (
										<td key={key}>
											{estimate(rate, 5)} <small>{estimate(rate, 5, true)} annual</small>
										</td>
									);
								})}
							</tr>
						))}
					</tbody>
				</table>
				<p>
					Annual prices apply to eligible annual subscribers. Adding a first frame or switching
					sound on keeps the same credit cost.
				</p>
			</div>
		</section>
	);
}

const questions = [
	[
		"What is HappyWan?",
		"HappyWan is an AI video model from Alibaba. Describe a scene or supply an opening image, then direct the movement, camera and sound in your prompt.",
	],
	[
		"Should I use HappyWan or HappyWan Prime?",
		"Choose HappyWan to try several variations for fewer credits. Use Prime when turnaround matters. Both offer up to 1080p on EzImageAI. Actual wait times depend on the shot and queue.",
	],
	[
		"How long can a HappyWan video be?",
		"On EzImageAI, pick any whole number of seconds from 2 to 30. Choose 480p for a quick draft, 720p for a preview or 1080p for a larger final frame.",
	],
	[
		"Can I turn a photo into a vertical video?",
		"Yes. Add one JPG, PNG or WebP up to 10 MB as the first frame and choose 9:16. You can also select 16:9, 1:1, 4:3, 3:4, 21:9 or Adaptive. Keep each side between 240 and 8,000 pixels, with a maximum ratio of 8:1.",
	],
	[
		"How do I add audio?",
		"Turn on Generate audio in the editor and describe what you want to hear, such as footsteps on gravel or a short line of dialogue. The speaker in the example player only controls playback.",
	],
	[
		"Can I try a prompt before signing in?",
		"Yes. Play an example and use its prompt, or write your own. Sign in with enough account credits to generate a video. Review the amount before confirming. Image Passes cover images only.",
	],
] as const;
