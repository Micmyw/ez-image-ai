import { getBaseUrl } from "@shared/lib/base-url";
import { ChevronDown, ChevronRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { PublicFooterLinks } from "../../public-content/components/PublicFooterLinks";
import { publicPageIndexing, type PublicSearchParams } from "../../public-content/lib/indexing";
import { createPublicPageMetadata } from "../../public-content/lib/metadata";
import { ANIMAL_PATH, FRONT_ROW_PATH, HUNGRY_CAT_PATH } from "../lib/paths";
import { PortraitLink } from "./PortraitLink";

import styles from "./trends.module.css";

const pages = {
	cat: {
		path: HUNGRY_CAT_PATH,
		name: "Hungry Cat at 5 AM AI",
		title: "Hungry Cat at 5 AM AI Video Generator",
		description:
			"Make the My Cat at 5 AM meme from one photo. Your cat goes from a wake-up stare to a baseball bat in five jump cuts. 15 seconds, English dialogue, 768P or 2K.",
		cover: "/images/hungry-cat/share.webp",
		alt: "A calico cat stares into the phone, sobs in the corner and comes back with a baseball bat",
		category: "Video generator",
		parent: "/create?mode=video",
	},
	animal: {
		path: ANIMAL_PATH,
		name: "Animal Twin AI",
		title: "What Animal Do I Look Like? AI Animal Twin Generator",
		description:
			"Upload a photo for a surprise animal twin or choose a fox, deer, cat or snow leopard. Make a 9:16 fashion portrait with matching colors and textures.",
		cover: "/images/animal-twin/share.webp",
		alt: "A balcony selfie and the same woman in copper knitwear beside a red fox",
		category: "Image editor",
		parent: "/image-to-image",
	},
	fashion: {
		path: FRONT_ROW_PATH,
		name: "Fashion Show Front Row AI",
		title: "Fashion Show Front Row AI Video Generator",
		description:
			"Turn one photo into an 8-second front row fashion show AI video. Stay seated as the camera moves in for a glance and smile. Keep your outfit or try a new look.",
		cover: "/images/front-row/share.webp",
		alt: "From a portrait in an ivory sweater to a close-up of the guest in the front row",
		category: "Video generator",
		parent: "/create?mode=video",
	},
} as const;
type Trend = keyof typeof pages;

export function trendMetadata(trend: Trend, searchParams?: PublicSearchParams) {
	const { path, title, description, cover, alt } = pages[trend];
	const metadata = createPublicPageMetadata({
		path,
		title,
		description,
		searchParams,
		index: true,
	});
	const url = new URL(cover, getBaseUrl()).href;
	return {
		...metadata,
		openGraph: { ...metadata.openGraph, images: [{ url, alt, width: 1200, height: 630 }] },
		twitter: { ...metadata.twitter, images: [{ url, alt }] },
	};
}

export function TrendPage({
	trend,
	search,
	children,
}: {
	trend: Trend;
	search: PublicSearchParams;
	children: ReactNode;
}) {
	const { path, parent, category, name } = pages[trend];
	const trail = [
		{ label: "EzImageAI", href: "/" },
		{ label: category, href: parent },
		{ label: name, href: path },
	];
	const breadcrumb = {
		"@context": "https://schema.org",
		"@type": "BreadcrumbList",
		itemListElement: trail.map(({ label, href }, i) => ({
			"@type": "ListItem",
			position: i + 1,
			name: label,
			item: new URL(href, getBaseUrl()).href,
		})),
	};
	return (
		<main lang="en" className={styles.page} data-trend={trend}>
			{publicPageIndexing(path, search).index && (
				<script
					type="application/ld+json"
					dangerouslySetInnerHTML={{
						__html: JSON.stringify(breadcrumb).replaceAll("<", "\\u003c"),
					}}
				/>
			)}
			<div className={styles.wrap}>
				<nav className={styles.crumbs} aria-label="Breadcrumb">
					{trail.slice(0, 2).map(({ label, href }) => (
						<Link key={href} href={href} prefetch={false}>
							{label}
							<ChevronRight size={13} aria-hidden />
						</Link>
					))}
					<span aria-current="page">{name}</span>
				</nav>
				{children}
				{trend === "animal" ? <AnimalGuide /> : trend === "cat" ? <CatGuide /> : <FashionGuide />}
				<footer className={styles.footer}>
					<PublicFooterLinks internalContact={trend === "cat"} />
				</footer>
			</div>
		</main>
	);
}

function Guide({
	title,
	steps,
	share,
	questions,
	related,
}: {
	title: string;
	steps: [string, string][];
	share: ReactNode;
	questions: [string, string][];
	related: ReactNode;
}) {
	return (
		<>
			<section className={styles.guide} aria-labelledby="guide">
				<div>
					<h2 id="guide">{title}</h2>
					<div className={styles.share}>{share}</div>
				</div>
				<ol>
					{steps.map(([heading, body]) => (
						<li key={heading}>
							<h3>{heading}</h3>
							<p>{body}</p>
						</li>
					))}
				</ol>
			</section>
			<section className={styles.faq} aria-labelledby="questions">
				<h2 id="questions">Frequently asked questions</h2>
				<div>
					{questions.map(([question, answer]) => (
						<details key={question}>
							<summary>
								{question}
								<ChevronDown size={19} aria-hidden />
							</summary>
							<p>{answer}</p>
						</details>
					))}
				</div>
			</section>
			<p className={styles.related}>{related}</p>
		</>
	);
}

function CatGuide() {
	return (
		<Guide
			title="How to make a My Cat at 5 AM video"
			steps={[
				[
					"Pick one clear photo",
					"Use a clear photo of one cat facing you. Include the ears, paws and as much of the coat as possible. The dark bedroom and phone flash are part of the scene.",
				],
				[
					"Choose the detail you want",
					"Start with 768P for a phone post. Choose 2K for a larger screen or a closer crop. Both use the same script and 15-second running time.",
				],
				[
					"Confirm and download",
					"Sign in, check the credit total and confirm. Play the finished clip with sound, then download it from this page or your video history.",
				],
			]}
			share={
				<>
					<h3>Try this post caption</h3>
					<p>POV: You hit snooze. Your cat found the bat.</p>
				</>
			}
			questions={[
				[
					"What is the Hungry Cat at 5 AM trend?",
					"From your pillow, you see a cat in your face at 5:00am. At 5:03 it scratches the wall. At 5:06 it sobs in the corner. At 5:08 it screams at the ceiling. By 5:10 it’s back with a baseball bat and an eye on your water bottle.",
				],
				[
					"Do I need to be in the photo?",
					"Just your cat. A landscape, square or portrait photo can guide the cat’s appearance. The camera sees the bedroom from your pillow, so you stay off screen.",
				],
				[
					"Will it sound like the viral clip?",
					"Your cat gets fresh English lines and a sleepy reply from off camera. The storyboard is silent. Voices, markings, actions and the little time labels can vary in the video. You can download the English captions and adjust them to match your clip.",
				],
				[
					"How many credits does a video cost?",
					"Each resolution shows its own estimate. Your signed-in account price appears before you confirm. Video uses account credits. An Image Pass covers still images only.",
				],
			]}
			related={
				<>
					For a different scene,{" "}
					<Link href="/create?mode=video" prefetch={false}>
						write your own video prompt
					</Link>
					. For a portrait of you and your animal lookalike, try{" "}
					<PortraitLink href={ANIMAL_PATH} entry="related_tool">
						Animal Twin AI
					</PortraitLink>
					.
				</>
			}
		/>
	);
}

function AnimalGuide() {
	return (
		<Guide
			title="How to make an animal twin portrait"
			steps={[
				[
					"Start with one face",
					"Choose a well-lit portrait with both eyes in focus. Skip heavy filters, sunglasses and group photos. Use your own picture or one you have permission to edit.",
				],
				[
					"Pick a partner or leave it to chance",
					"Surprise me draws one of four animals at random. Pick a specific animal if you want to steer the palette, from soft fawn spots to cool grey rosettes.",
				],
				[
					"Generate and save",
					"Check the model and cost, then generate. Download the full portrait when it’s ready. Try another pairing with the same photo to compare the styling.",
				],
			]}
			share={
				<>
					<h3>Play the guessing game</h3>
					<p>
						Post the original selfie as a Story poll. Ask friends to choose fox, deer, cat or snow
						leopard, then put the portrait on the next slide. In a group chat, take turns guessing
						before each reveal.
					</p>
				</>
			}
			questions={[
				[
					"What is the animal twin photo trend?",
					"It pairs a person with a real-looking animal in one fashion photograph. Matching gazes, fabric and color create the resemblance while your face stays human.",
				],
				[
					"Does the AI animal lookalike test analyze my face?",
					"The pairing is a creative choice. Surprise me picks at random, and you can choose an animal yourself. The tool gives no resemblance score, personality reading or scientific assessment.",
				],
				[
					"Can I keep my own face?",
					"The portrait uses your photo as the identity reference and asks for natural skin, hair and facial features. Small details can vary. Try an evenly lit, unfiltered portrait if the result feels off.",
				],
				[
					"Which photo works best for a 9:16 portrait?",
					"A single head-and-shoulders photo with a little space around your hair works well. Leave room around the face so the animal can sit alongside you.",
				],
				[
					"Can I try another animal for free?",
					"A new pairing is a new image request. Eligible guests may have a one-time trial. Check the available credits or Image Pass shown in the editor before generating again.",
				],
			]}
			related={
				<>
					Want the camera to move? Try the{" "}
					<PortraitLink href={FRONT_ROW_PATH} entry="related_tool">
						fashion show front row video
					</PortraitLink>{" "}
					or explore{" "}
					<Link href="/photo-to-figurine" prefetch={false}>
						Photo to Figurine
					</Link>
					.
				</>
			}
		/>
	);
}

function FashionGuide() {
	return (
		<Guide
			title="How to get the front row shot"
			steps={[
				[
					"Choose a clear portrait",
					"Use a photo of yourself or a consenting adult, facing the camera with both eyes visible. For the outfit option, include the shoulders and chest so the fabric and neckline are clear.",
				],
				[
					"Set the look and sound",
					"Keep the outfit in your photo or request a styled look. Leave audio off for a silent clip, or add original room sounds like footsteps and camera clicks.",
				],
				[
					"Review the cost and generate",
					"Sign in, check the credit amount and confirm. Once the clip is ready, play it here and download the vertical MP4.",
				],
			]}
			share={
				<>
					<h3>Save the smile for the reveal</h3>
					<p>
						Open a Reel or Short with your everyday portrait, then cut to the first glimpse of the
						runway. For an outfit poll, show friends the two last frames and let them choose a look.
					</p>
				</>
			}
			questions={[
				[
					"What is the fashion show AI trend?",
					"In the face zoom runway front row trend, the camera passes a runway look and finds you in the audience. You catch the lens, blink and give a small smile as the camera settles.",
				],
				[
					"Will I walk down the runway?",
					"You’re the seated guest. A different person crosses the foreground. The camera moves toward your face while you hold your seat.",
				],
				[
					"How closely will the video match my photo?",
					"Your portrait guides the guest’s identity throughout the shot. Clear eyes and even light help. The precise expression, clothing details and timing can vary.",
				],
				[
					"Can I choose the sound?",
					"Silent is the default. Room sound requests an original fashion show atmosphere without a song or spoken lines. You can add your own licensed soundtrack after downloading.",
				],
				[
					"How long is the front row fashion show AI video?",
					"The clip is 8 seconds in a vertical 9:16 frame at 720p, designed for Stories, Reels and Shorts.",
				],
				[
					"Do I need an account to generate?",
					"You can preview both storyboards and select a photo before signing in. Video generation needs a signed-in account and enough credits. Image Passes cover images only.",
				],
			]}
			related={
				<>
					For a still portrait, try the{" "}
					<PortraitLink href={ANIMAL_PATH} entry="related_tool">
						animal twin AI generator
					</PortraitLink>
					. To direct a different shot, open{" "}
					<Link href="/happywan" prefetch={false}>
						HappyWan
					</Link>
					.
				</>
			}
		/>
	);
}
