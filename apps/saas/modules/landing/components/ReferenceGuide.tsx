import { ZoomInIcon } from "lucide-react";
import Link from "next/link";

import { ImageToImagePrompt } from "./ImageToImagePrompt";

const birdDetail =
	"Keep the tip of the beak and the moss on the branch sharp. Leave out the mouse and hedgehog from image 2.";
const choices = [
	["Style", "Paint the river in watercolor. Keep the bird on its branch."],
	["Background", "Put the bird in the woodland. Keep its blue feathers and the shape of its beak."],
	[
		"Lighting",
		"Bring the warm, dappled light onto the feathers. Keep the river and the photo’s texture.",
	],
] as const;

const sections = [
	{
		id: "pair",
		label: "The two images",
		title: (
			<>
				Which photo <em>goes first?</em>
			</>
		),
		text: "Choose Try sample pair. The kingfisher goes in Main photo because you want to keep the bird, the branch and the sunrise over the river. The woodland painting goes in Reference for its soft brushwork.",
		tip: "Using your own photos? You can select both in the first slot. Check the numbered previews before editing. Reversing them makes the woodland the subject.",
		caption: "1 sets the subject. 2 guides the edit.",
		alt: "The editor with the kingfisher in the main photo slot and the woodland painting in the reference slot.",
		width: 956,
		height: 396,
	},
	{
		id: "palette",
		label: "The reference",
		title: (
			<>
				One pair, <em>three edits.</em>
			</>
		),
		text: "The swatches preview colors from the second image. The model sees both pictures. Choose the part you want to borrow.",
		caption: "Switch modes to update the prompt.",
		alt: "Style selected by default next to Background and Lighting, with colors sampled from the woodland image.",
		width: 956,
		height: 294,
	},
	{
		id: "prompt",
		label: "The automatic prompt",
		title: (
			<>
				Protect the <em>small details.</em>
			</>
		),
		text: "Style starts with a ready-to-use prompt. If the beak loses its point or animals appear in the water, add this detail to the sample prompt.",
		caption: "Review the prompt, model and credit cost.",
		alt: "The automatic two-image style prompt with MiniMax H3 selected and the sign-in button below.",
		width: 954,
		height: 444,
	},
] as const;

export function ReferenceGuide() {
	return (
		<section
			data-editor-dock-clear=""
			className="ref-guide container"
			aria-labelledby="image-to-image-how"
		>
			<header>
				<p>How to edit with a reference image</p>
				<h2 id="image-to-image-how">
					A kingfisher
					<br /> in <em>watercolor.</em>
				</h2>
			</header>
			{sections.map((step, i) => (
				<article key={step.id} className={`ref-step ref-step-${step.id}`}>
					<div className="ref-step-copy">
						<span>
							0{i + 1} <i /> {step.label}
						</span>
						<h3>{step.title}</h3>
						<p>{step.text}</p>
						{step.id === "pair" && <p>{step.tip}</p>}
						{step.id === "palette" && (
							<dl className="ref-guide-choices">
								{choices.map(([mode, detail]) => (
									<div key={mode}>
										<dt>{mode}</dt>
										<dd>{detail}</dd>
									</div>
								))}
							</dl>
						)}
						{step.id === "prompt" && (
							<>
								<blockquote>“{birdDetail}”</blockquote>
								<ImageToImagePrompt prompt={birdDetail} label="Add this detail to my prompt" />
							</>
						)}
					</div>
					<figure>
						<a
							href={`/images/image-tools/guides/image-to-image-${step.id}.webp`}
							target="_blank"
							rel="noopener"
							aria-label={`Enlarge screenshot · ${step.label} (opens in a new tab)`}
						>
							<img
								src={`/images/image-tools/guides/image-to-image-${step.id}.webp`}
								width={step.width}
								height={step.height}
								alt={step.alt}
								loading="lazy"
								decoding="async"
							/>
							<span className="ref-guide-zoom" aria-hidden="true">
								<ZoomInIcon size={16} /> Enlarge
							</span>
						</a>
						<figcaption>{step.caption}</figcaption>
					</figure>
				</article>
			))}
			<nav aria-label="More editing options">
				<Link prefetch={false} href="/docs/image-editing">
					Image editing guide ↗
				</Link>
				<Link prefetch={false} href="/image-to-image">
					Image to Image AI Generator for one photo ↗
				</Link>
			</nav>
		</section>
	);
}
