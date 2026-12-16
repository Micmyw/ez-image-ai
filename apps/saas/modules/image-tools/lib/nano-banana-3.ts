export const NANO_BANANA_3_PATH = "/nano-banana-3";

export const NANO_BANANA_3_CUP = {
	image: {
		src: "/images/models/nano-banana-3/window-light-cup.webp",
		width: 768,
		height: 768,
		alt: "Pale green ceramic teacup on a cream tabletop in soft window light",
	},
	original: "/images/models/nano-banana-3/window-light-cup.jpg",
	prompt:
		"A single pale green ceramic teacup on a cream tabletop, soft window light, square still-life product photo. No words or lettering.",
} as const;

// Editorial illustrations paired with starting prompts, independent of saved generations.
export const BANANA_ART = {
	src: "/images/models/nano-banana-3/glass-banana.webp",
	prompt:
		"A floating banana sculpted from translucent golden glass. Its left tip dissolves into tiny gold and violet glass pixels. Light the facets with lilac rim light against a nearly black studio background. Wide macro product photograph, no text.",
} as const;

export const BANANA_INSPIRATION = [
	{
		src: "/images/models/nano-banana-3/prism-portrait.webp",
		alt: "Profile portrait with a translucent orange visor",
		prompt:
			"A close-up fashion portrait in profile of a woman with a black bob, a transparent amber visor and an iridescent silver jacket. Use a deep blue studio backdrop, warm rim light and sharply detailed skin.",
	},
	{
		src: "/images/models/nano-banana-3/sakura-island.webp",
		alt: "A cherry tree on an island floating above the clouds",
		prompt:
			"Paint a tiny island floating in peach and lilac sunset clouds. A cherry tree in full bloom arches over a vermilion torii gate. A thin waterfall disappears into the mist, with a giant pearl moon behind the blossoms.",
	},
	{
		src: "/images/models/nano-banana-3/aqua-runner.webp",
		alt: "A black and emerald running shoe suspended in a splash of water",
		prompt:
			"Freeze a splash of water around a floating black mesh running shoe. Give it polished titanium panels, mint laces and a translucent emerald sole. Photograph it against a deep teal backdrop with crisp studio backlighting. No text or logos.",
	},
] as const;
