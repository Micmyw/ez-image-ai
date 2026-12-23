import { ArrowUpRightIcon } from "lucide-react";
import Link from "next/link";

import modelArtwork from "../../models/lib/model-artwork-variants.json";
import artwork from "../lib/image-to-image-artwork.json";
import { ImageToImagePrompt } from "./ImageToImagePrompt";

export function EnglishImageIntro() {
	return (
		<header className="single-intro">
			<div>
				<h1 className="studio-title">
					Image to Image <em>AI Generator</em>
				</h1>
				<p>Upload one photo for an editable touch-up prompt, or write your own first.</p>
			</div>
			<Link className="single-switch" href="/reference-image-editor" prefetch={false}>
				<span className="single-switch-photos" aria-hidden="true">
					{[artwork["style-before"], modelArtwork["nano-mouse-tea"]].map((image) => (
						<img
							key={image.variants[0].src}
							src={image.variants[0].src}
							width="60"
							height="48"
							alt=""
						/>
					))}
				</span>
				<span>
					<strong>Use a second image as a reference</strong>
					<small>Match its style, background or lighting</small>
				</span>
				<ArrowUpRightIcon size={18} aria-hidden="true" />
			</Link>
		</header>
	);
}

// Each marker is positioned on the uncropped artwork, in percentages of its intrinsic size.
const exercises = [
	{
		key: "portrait",
		topic: "Portrait lighting",
		heading: "Keep the blue coat blue",
		review:
			"Look at the loose hairs on the left. They catch the light, while the shaded sleeve stays blue. If the whole picture turns orange, specify where the light comes from.",
		prompt:
			"Keep the face, expression and clothing colors unchanged. Add warm sunlight from behind on the left. Let it catch the edges of the hair without tinting the shadows.",
		action: "Use the lighting prompt",
		before: "A woman in a blue coat and rust scarf on a wet, overcast street",
		after: "Golden light outlines the hair on the left and reflects on the pavement",
		focus: { left: "32%", top: "20%" },
	},
	{
		key: "background",
		topic: "Product background",
		heading: "Give the headphones some weight",
		review:
			"The shadow just under the silver earcup makes the headphones sit on the block. If a product looks like it floats, describe where it touches the surface.",
		prompt:
			"Keep the product’s shape, colors, labels and angle. Place it on a matte beige stand against a beige backdrop. Add a soft shadow where it touches the stand.",
		action: "Use the product prompt",
		before: "Silver headphones with green cushions resting on translucent lime blocks",
		after: "The headphones rest on a beige stand with a small shadow below the front earcup",
		focus: { left: "59%", top: "74%" },
	},
	{
		key: "style",
		topic: "Watercolor style",
		heading: "Decide which edges stay sharp",
		review:
			"The kingfisher’s beak still has a fine point. Across the river, the trees blend into the mist. If your subject loses definition, name the edges that need a finer brush.",
		prompt:
			"Paint the background in loose watercolor washes. Keep the main subject in sharp focus with fine brushwork around the edges. Preserve the original light and composition.",
		action: "Use the watercolor prompt",
		before: "Blue and orange kingfisher on a mossy branch with the sun reflected in the river",
		after: "Watercolor illustration with a sharply defined beak against soft washes of mist",
		focus: { left: "34%", top: "25%" },
	},
] as const;

export function EnglishImageExercises() {
	return (
		<section className="single-exercises container" aria-labelledby="image-to-image-how">
			<header>
				<h2 id="image-to-image-how">
					How to write an <em>image-to-image prompt</em>
				</h2>
				<p>
					Say what to keep, then describe one change. Check the circled details in these
					illustrations. Choose a prompt to replace the text in your editor. If you haven’t added a
					photo yet, you’ll be asked to choose one.
				</p>
			</header>
			{exercises.map((item, index) => (
				<article key={item.key} data-edit-exercise={item.key}>
					<figure>
						{(["before", "after"] as const).map((version) => {
							const asset = artwork[`${item.key}-${version}`];
							return (
								<div key={version} className={`single-${version}`}>
									<img
										src={asset.variants[1].src}
										srcSet={asset.variants.map(({ src, width }) => `${src} ${width}w`).join(", ")}
										sizes={
											item.key === "style"
												? "(min-width: 760px) 510px, 90vw"
												: "(min-width: 760px) 320px, 58vw"
										}
										width={asset.width}
										height={asset.height}
										alt={item[version]}
										loading="lazy"
										decoding="async"
									/>
									<span>{version === "before" ? "Original" : "Edit idea"}</span>
									{version === "after" && <i aria-hidden="true" style={item.focus} />}
								</div>
							);
						})}
					</figure>
					<div className="single-notes">
						<div className="single-topic">
							<span>0{index + 1}</span> {item.topic}
						</div>
						<h3>{item.heading}</h3>
						<p>{item.review}</p>
						<blockquote>{item.prompt}</blockquote>
						<ImageToImagePrompt prompt={item.prompt} label={item.action} usePhoto />
					</div>
				</article>
			))}
		</section>
	);
}
