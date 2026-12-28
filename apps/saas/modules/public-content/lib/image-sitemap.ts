import { FIGURINE_PATH, FIGURINE_PRESETS } from "../../figurine/lib/presets";
import { freeImageTools, toolCover } from "../../free-tools/catalog";
import { screenshotUrl, toolContent } from "../../free-tools/content";
import { MINIMAX_H3_EXAMPLES } from "../../image-tools/lib/minimax-h3-examples";
import { NANO_BANANA_3_CUP } from "../../image-tools/lib/nano-banana-3";
import { SEEDREAM_5_5_EXAMPLES } from "../../image-tools/lib/seedream-5-5-examples";
import landingVariants from "../../landing/lib/landing-artwork-variants.json";
import { SHOWCASE_ITEMS } from "../../landing/lib/showcase-items";
import type { InspirationKey } from "../../models/lib/model-artwork";
import modelVariants from "../../models/lib/model-artwork-variants.json";
import { MODEL_PAGES, modelPath, modelRecommendations } from "../../models/lib/model-pages";
import {
	ANIMALS,
	ANIMAL_PATH,
	FRONT_ROW_PATH,
	HUNGRY_CAT_PATH,
} from "../../portrait-trends/lib/paths";
import { getAllPublishedBlogPosts, getPublishedPhotoIdeaBySlug } from "./content";

function modelImage(artwork: InspirationKey) {
	return modelVariants[artwork].variants.at(-1)!.src;
}

export function getPublicImageSitemapEntries(baseUrl: string) {
	// Use the same full-size responsive variants as the public img elements.
	// The manifest also contains model cards only used on other layouts.
	const pages = [
		{
			path: "/",
			images: [
				...freeImageTools.map(({ id }) => toolCover(id)),
				...SHOWCASE_ITEMS.map(({ image }) => landingVariants[image].variants.at(-1)!.src),
			],
		},
		// The full screenshots belong to the English guides, not to the pages
		// where their smaller versions are used as navigation thumbnails.
		...freeImageTools.map(({ id, href }) => ({
			path: href,
			images: toolContent[id].guide.map(({ shot }) => screenshotUrl(shot)),
		})),
		{
			path: "/reference-image-editor",
			images: ["pair", "palette", "prompt"].map(
				(step) => `/images/image-tools/guides/image-to-image-${step}.webp`,
			),
		},
		{
			path: "/models",
			images: [
				...MODEL_PAGES.map((model) => modelImage(model.artwork)),
				"/images/models/minimax-h3/ferry-poster.webp",
				NANO_BANANA_3_CUP.image.src,
				SEEDREAM_5_5_EXAMPLES[0].image.src,
			],
		},
		{ path: "/nano-banana-3", images: [NANO_BANANA_3_CUP.image.src] },
		{
			path: ANIMAL_PATH,
			images: ANIMALS.flatMap((animal) =>
				["photo", "portrait"].map((shot) => `/images/animal-twin/${animal}-${shot}.webp`),
			),
		},
		{
			path: HUNGRY_CAT_PATH,
			images: [
				"photo",
				"bed",
				"breakfast",
				"stare",
				"scratch",
				"march",
				"sob",
				"ask",
				"scream",
				"bat",
				"bottle",
			].map((shot) => `/images/hungry-cat/${shot}.webp`),
		},
		{
			path: FRONT_ROW_PATH,
			images: ["couture", "original"].flatMap((look) =>
				["photo", "seat", "push", "smile"].map((shot) => `/images/front-row/${look}-${shot}.webp`),
			),
		},
		{
			path: FIGURINE_PATH,
			images: ["source", ...FIGURINE_PRESETS].map((key) => `/images/figurine/${key}.webp`),
		},
		{
			path: "/minimax-h3-image",
			images: MINIMAX_H3_EXAMPLES.flatMap((example) => [
				example.image.src,
				...("referenceImage" in example ? [example.referenceImage.src] : []),
			]),
		},
		{
			path: "/seedream-5-5",
			images: SEEDREAM_5_5_EXAMPLES.flatMap((example) => [
				example.image.src,
				...("referenceImage" in example ? [example.referenceImage.src] : []),
			]),
		},
		...MODEL_PAGES.map((model) => ({
			path: modelPath(model.key),
			images: [
				modelImage(model.artwork),
				modelImage(model.exampleArtwork),
				...(model.beforeArtwork ? [modelImage(model.beforeArtwork)] : []),
				...modelRecommendations(model).map(({ artwork }) => modelImage(artwork)),
			],
		})),
		...getAllPublishedBlogPosts("en").flatMap((post) => {
			const idea = post.recipeId ? getPublishedPhotoIdeaBySlug(post.slug) : null;
			return idea
				? [
						{
							path: `/blog/${post.slug}`,
							images: [
								...idea.recipe.examples.flatMap((example) => [
									example.input.src,
									example.output.src,
								]),
								...(idea.recipe.illustrations ?? []).map((illustration) => illustration.image.src),
							],
						},
					]
				: [];
		}),
	];
	return pages.map(({ path, images }) => ({
		url: new URL(path, baseUrl).href,
		images: [...new Set(images)].map((src) => new URL(src, baseUrl).href),
	}));
}
