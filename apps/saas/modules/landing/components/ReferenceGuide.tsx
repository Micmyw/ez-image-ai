import { ArrowUpRightIcon } from "lucide-react";
import Link from "next/link";

const sections = [
	{
		id: "pair",
		label: "The two images",
		title: (
			<>
				Start with <em>the bird.</em>
			</>
		),
		text: "Choose Try sample pair to load the kingfisher photo and the woodland painting together. The numbered previews show which image the AI will edit and which one will guide the look.",
		tip: "Have just one photo? Choose Try sample to use the woodland painting as your reference.",
		alt: "The editor with the kingfisher in the main photo slot and the woodland painting in the reference slot.",
		width: 956,
		height: 396,
	},
	{
		id: "palette",
		label: "The reference",
		title: (
			<>
				Borrow the brushwork, <em>keep the scene.</em>
			</>
		),
		text: "Style is already selected. The AI sees the painting’s soft edges and paper texture as well as the colors shown in the palette. The prompt asks it to leave the woodland animals out of the river scene.",
		tip: "Want the forest behind the bird instead? Choose Background. For the glow through the trees alone, choose Lighting.",
		alt: "Style selected by default next to Background and Lighting, with colors sampled from the woodland image.",
		width: 956,
		height: 294,
	},
	{
		id: "prompt",
		label: "The automatic prompt",
		title: (
			<>
				Ready <em>without typing.</em>
			</>
		),
		text: "The prompt already tells the AI which details to keep and which to borrow. Sign in if needed. Both images carry over and upload automatically. Choose Start edit when you’re ready.",
		tip: "For a more specific result, add one detail such as “Keep the tip of the beak sharp.” You can still change the model or output size.",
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
					From a photograph
					<br /> to a <em>watercolor.</em>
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
						<p>{step.tip}</p>
						{i === 2 && (
							<a href="#image-editor">
								Edit your photo <ArrowUpRightIcon size={17} aria-hidden="true" />
							</a>
						)}
					</div>
					<figure>
						<a
							href={`/images/image-tools/guides/image-to-image-${step.id}.webp`}
							target="_blank"
							rel="noopener"
							aria-label={`Enlarge screenshot · ${step.label}`}
						>
							<img
								src={`/images/image-tools/guides/image-to-image-${step.id}.webp`}
								width={step.width}
								height={step.height}
								alt={step.alt}
								loading="lazy"
								decoding="async"
							/>
						</a>
					</figure>
				</article>
			))}
			<nav aria-label="More editing options">
				<Link prefetch={false} href="/docs/image-editing">
					Image editing guide ↗
				</Link>
				<Link prefetch={false} href="/image-to-image">
					Edit one image with a prompt ↗
				</Link>
			</nav>
		</section>
	);
}
