export const PORTRAIT_TOOL_PATHS = {
	"animal-twin": "/what-animal-do-i-look-like-ai",
	"front-row": "/fashion-show-front-row-ai",
	"hungry-cat": "/hungry-cat-at-5-am-ai",
} as const;
export type PortraitTool = keyof typeof PORTRAIT_TOOL_PATHS;

export function portraitToolForPath(path: string | null) {
	if (path === PORTRAIT_TOOL_PATHS["animal-twin"]) return "animal-twin";
	if (path === PORTRAIT_TOOL_PATHS["front-row"]) return "front-row";
	if (path === PORTRAIT_TOOL_PATHS["hungry-cat"]) return "hungry-cat";
	return null;
}

/** Keep past placements in the analytics catalog even when their slides rotate out. */
export const ACTIVE_SHOWCASE_IDEAS = [
	"watercolor",
	"animal-twin",
	"front-row",
	"green-booth-freestyle",
] as const;
export const HOMEPAGE_SHOWCASE_IDEAS = [
	...ACTIVE_SHOWCASE_IDEAS,
	"vintage-photo",
	"christmas",
] as const;
export const HOMEPAGE_QUICK_START_IDEAS = [
	"animal-twin",
	"sheru-bhai",
	"christmas",
	"restore-photo",
	"birthday-card",
	"gta-6-wallpaper",
	"kung-fu-cat",
] as const;
export const HOMEPAGE_IDEA_KEYS = [
	...HOMEPAGE_SHOWCASE_IDEAS,
	"sheru-bhai",
	"restore-photo",
	"birthday-card",
	"gta-6-wallpaper",
	"kung-fu-cat",
] as const;
export const HOMEPAGE_IDEA_PLACEMENTS = ["showcase", "quick-start"] as const;
export const HOMEPAGE_BIRTHDAY_VARIANTS = ["birthday-portrait", "birthday-dog"] as const;
export type HomepageBirthdayVariant = (typeof HOMEPAGE_BIRTHDAY_VARIANTS)[number];
export type HomepageIdeaKey = (typeof HOMEPAGE_IDEA_KEYS)[number];
export type HomepageIdeaPlacement = (typeof HOMEPAGE_IDEA_PLACEMENTS)[number];
