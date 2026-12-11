import type { HOMEPAGE_QUICK_START_IDEAS } from "@repo/config/homepage-ideas";

export const STUDIO_MUG_EXAMPLE = "studio-mug";

export const PUBLIC_PHOTO_STYLES = {
	watercolor: "watercolor",
	"vintage-photo": "vintagePhoto",
	"magazine-portrait": "magazinePortrait",
} as const;

export type PublicPhotoStyle = keyof typeof PUBLIC_PHOTO_STYLES;

export function isPublicPhotoStyle(value: unknown): value is PublicPhotoStyle {
	return typeof value === "string" && Object.hasOwn(PUBLIC_PHOTO_STYLES, value);
}

export function sharedPhotoStyle(example: unknown): PublicPhotoStyle | undefined {
	if (typeof example !== "string" || !example.startsWith("shared-")) return undefined;
	const style = example.slice("shared-".length);
	return isPublicPhotoStyle(style) ? style : undefined;
}

export function publicPhotoStylePath(style: PublicPhotoStyle, shared = false) {
	if (!isPublicPhotoStyle(style)) throw new Error("Unknown public photo style");
	return `/create?example=${shared ? "shared-" : ""}${style}`;
}

export function matchPublicPhotoStyle(
	prompt: string | undefined,
	translate: (key: (typeof PUBLIC_PHOTO_STYLES)[PublicPhotoStyle]) => string,
): PublicPhotoStyle | undefined {
	if (!prompt) return undefined;
	return (Object.keys(PUBLIC_PHOTO_STYLES) as PublicPhotoStyle[]).find(
		(style) => prompt === translate(PUBLIC_PHOTO_STYLES[style]),
	);
}

export const QUICK_START_PROMPTS = {
	[STUDIO_MUG_EXAMPLE]: "studioMug",
	"restore-photo": "restorePhoto",
	"birthday-card": "birthdayCard",
	...PUBLIC_PHOTO_STYLES,
} as const;

export function quickStartPromptKey(value: string | null) {
	const shared = sharedPhotoStyle(value);
	if (shared) return PUBLIC_PHOTO_STYLES[shared];
	return value && Object.hasOwn(QUICK_START_PROMPTS, value)
		? QUICK_START_PROMPTS[value as keyof typeof QUICK_START_PROMPTS]
		: null;
}

export type QuickStartIdea = (typeof HOMEPAGE_QUICK_START_IDEAS)[number];
