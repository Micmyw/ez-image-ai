import { FIGURINE_PATH } from "../../../figurine/lib/presets";
import { freeToolGroup } from "../../../free-tools/catalog";
import { ANIMAL_PATH, FRONT_ROW_PATH, HUNGRY_CAT_PATH } from "../../../portrait-trends/lib/paths";
import { PUBLIC_PAGE_LANGUAGES, publicPagePath } from "../../../public-content/lib/indexing";

export function localizedPublicHref(path: string, locale: string | null) {
	return locale && PUBLIC_PAGE_LANGUAGES[path]?.includes(locale)
		? publicPagePath(path, locale)
		: path;
}

/** Public categories are shared by the editor, editorial pages, Docs, and footer. */
export const PUBLIC_NAVIGATION_GROUPS = [
	{
		id: "image",
		labelKey: "studio.tools.images",
		links: [
			{
				href: "/create",
				category: "Create & edit",
				preview: "generate",
				labelKey: "studio.tools.imageToImage",
				descriptionKey: "studio.tools.imageToImageDescription",
				icon: "image",
			},
			{
				href: "/image-to-image",
				category: "Create & edit",
				preview: "remix",
				labelKey: "imageToImage.name",
				descriptionKey: "imageToImage.navigationDescription",
				icon: "image",
			},
		],
	},
	{
		id: "video",
		labelKey: "studio.tools.videos",
		links: [
			{
				href: "/video-templates",
				labelKey: "studio.tools.videoTemplates",
				descriptionKey: "studio.tools.videoTemplatesDescription",
				icon: "examples",
			},
			{
				href: "/create?mode=video",
				labelKey: "studio.tools.videoGenerator",
				descriptionKey: "studio.tools.videoGeneratorDescription",
				icon: "video",
			},
			{
				href: HUNGRY_CAT_PATH,
				englishLabel: "Hungry Cat at 5 AM AI",
				englishDescription: "Give your cat 15 seconds to demand breakfast.",
				icon: "video",
			},
			{
				href: FRONT_ROW_PATH,
				englishLabel: "Fashion Show Front Row AI",
				englishDescription: "Turn your portrait into an 8-second front-row close-up.",
				icon: "video",
			},
			{
				href: "/seedance-2-6",
				localized: true,
				labelKey: "studio.tools.seedance26",
				descriptionKey: "studio.tools.seedance26Description",
				icon: "video",
			},
			{
				href: "/happywan",
				englishLabel: "HappyWan",
				englishDescription: "Direct a shot with HappyWan or HappyWan Prime.",
				icon: "video",
			},
			{
				href: "/magi-2",
				localized: true,
				labelKey: "studio.tools.magi2",
				descriptionKey: "studio.tools.magi2Description",
				icon: "video",
			},
			{
				href: "/video-effects/hotel-lobby-ai",
				labelKey: "videoEffects.name",
				descriptionKey: "videoEffects.navigationDescription",
				icon: "examples",
			},
			{
				href: "/blog/raindance-ai-trend",
				labelKey: "videoEffects.raindanceName",
				descriptionKey: "videoEffects.raindanceNavigationDescription",
				icon: "examples",
			},
			{
				href: "/docs/video-beta",
				labelKey: "studio.tools.videoGuide",
				icon: "book",
			},
		],
	},
	{
		id: "tools",
		labelKey: "studio.tools.imageTools",
		links: [
			{
				href: ANIMAL_PATH,
				category: "Photo effects",
				preview: "animal",
				englishLabel: "What Animal Do I Look Like AI",
				englishDescription: "Reveal your animal twin in a fashion portrait.",
				icon: "image",
			},
			{
				href: FIGURINE_PATH,
				category: "Photo effects",
				preview: "figurine",
				localized: true,
				labelKey: "figurine.name",
				descriptionKey: "figurine.navigationDescription",
				icon: "image",
			},
			{
				href: "/portrait-packs",
				category: "Photo effects",
				preview: "portraits",
				labelKey: "portraitPacks.name",
				descriptionKey: "portraitPacks.navigationDescription",
				icon: "image",
			},
			{
				href: "/ai-svg-generator",
				category: "Create & edit",
				preview: "vector",
				labelKey: "studio.tools.svgGenerator",
				descriptionKey: "studio.tools.svgGeneratorDescription",
				icon: "image",
			},
			{
				href: "/ai-gif-generator",
				category: "Create & edit",
				preview: "animation",
				labelKey: "studio.tools.gifGenerator",
				descriptionKey: "studio.tools.gifGeneratorDescription",
				icon: "image",
			},
			{
				href: "/christmas-wallpaper",
				category: "Wallpapers",
				preview: "christmas",
				labelKey: "christmas.name",
				descriptionKey: "christmas.navigationDescription",
				icon: "image",
			},
			{
				href: "/gta-6-wallpaper",
				category: "Wallpapers",
				preview: "sunset",
				labelKey: "gta.wallpaperName",
				descriptionKey: "gta.wallpaperDescription",
				icon: "image",
			},
			{
				href: "/gta-loading-screen-generator",
				category: "Wallpapers",
				preview: "loading",
				labelKey: "gta.loadingName",
				descriptionKey: "gta.loadingDescription",
				icon: "image",
			},
			{
				href: "/photo-to-coloring-page",
				category: "Photo effects",
				preview: "coloring",
				labelKey: "coloring.name",
				descriptionKey: "coloring.navigationDescription",
				icon: "image",
			},
		],
	},
	{
		id: "models",
		labelKey: "studio.tools.models",
		links: [
			{
				href: "/nano-banana-3",
				localized: true,
				catalogProductKey: "image-nano-banana-3",
				labelKey: "media.create.products.image-nano-banana-3.label",
				descriptionKey: "media.create.products.image-nano-banana-3.description",
				icon: "models",
			},
			{
				href: "/seedream-5-5",
				labelKey: "studio.tools.seedream55",
				descriptionKey: "studio.tools.seedream55Description",
				icon: "models",
			},
			{
				href: "/minimax-h3-image",
				labelKey: "studio.tools.minimaxH3Image",
				descriptionKey: "studio.tools.minimaxH3ImageDescription",
				icon: "models",
			},
			{
				href: "/gpt-image-2-6-flare",
				labelKey: "media.create.products.image-gpt-image-2-6-flare.label",
				descriptionKey: "media.create.products.image-gpt-image-2-6-flare.description",
				icon: "models",
			},
			{
				href: "/gpt-image-2-6-sunburst",
				labelKey: "media.create.products.image-gpt-image-2-6-sunburst.label",
				descriptionKey: "media.create.products.image-gpt-image-2-6-sunburst.description",
				icon: "models",
			},
			{
				href: "/models",
				labelKey: "studio.tools.allModels",
				icon: "models",
			},
		],
	},
	{
		id: "resources",
		labelKey: "common.menu.resources",
		links: [
			{
				href: "/blog",
				labelKey: "common.menu.blog",
				descriptionKey: "studio.tools.blogDescription",
				icon: "book",
			},
			{
				href: "/examples",
				labelKey: "studio.tools.examples",
				descriptionKey: "studio.tools.examplesDescription",
				icon: "examples",
			},
			{
				href: "/docs",
				labelKey: "common.menu.docs",
				descriptionKey: "studio.tools.docsDescription",
				icon: "book",
			},
		],
	},
] as const;

const [image, video, tools, models, resources] = PUBLIC_NAVIGATION_GROUPS;
export const imageDestinations = [...tools.links, ...image.links];
const englishNavigation = [
	{ ...image, links: [...image.links, ...tools.links] },
	video,
	freeToolGroup,
	models,
	resources,
] as const;

export function publicNavigation(locale: string) {
	return locale === "en" ? englishNavigation : PUBLIC_NAVIGATION_GROUPS;
}

export type PublicNavigationGroup =
	| (typeof PUBLIC_NAVIGATION_GROUPS)[number]
	| (typeof englishNavigation)[number];
export type PublicNavigationLink = PublicNavigationGroup["links"][number];

export const PUBLIC_FOOTER_GROUPS = PUBLIC_NAVIGATION_GROUPS.map((group) => ({
	...group,
	links:
		group.id === "resources"
			? [
					...group.links,
					{ href: "/changelog", labelKey: "common.menu.changelog" as const },
					{ href: "/contact", labelKey: "common.menu.contact" as const },
				]
			: group.links,
}));

export function publicFooterGroups(locale: string) {
	if (locale !== "en") return PUBLIC_FOOTER_GROUPS;
	return [...PUBLIC_FOOTER_GROUPS.slice(0, 3), freeToolGroup, ...PUBLIC_FOOTER_GROUPS.slice(3)];
}
