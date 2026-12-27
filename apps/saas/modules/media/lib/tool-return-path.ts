import { FIGURINE_PATH, isFigurinePreset, type FigurinePreset } from "../../figurine/lib/presets";
import { ANIMAL_PATH, isAnimalChoice, type AnimalChoice } from "../../portrait-trends/lib/paths";
import { PUBLIC_PAGE_LANGUAGES } from "../../public-content/lib/indexing";

export const GTA_IMAGE_TOOL_PATHS = ["/gta-6-wallpaper", "/gta-loading-screen-generator"] as const;
export const REFERENCE_EDITOR_PATH = "/reference-image-editor";
export const SCOPED_IMAGE_TOOL_PATHS = [
	...GTA_IMAGE_TOOL_PATHS,
	FIGURINE_PATH,
	ANIMAL_PATH,
	REFERENCE_EDITOR_PATH,
] as const;

export const PUBLIC_IMAGE_TOOL_PATHS = [
	"/christmas-wallpaper",
	"/nano-banana-3",
	...SCOPED_IMAGE_TOOL_PATHS,
] as const;

export type PublicImageToolPath = (typeof PUBLIC_IMAGE_TOOL_PATHS)[number];

export function imageToolReturnHref(
	tool: {
		returnPath?: PublicImageToolPath;
		returnLocale?: string;
		returnLook?: FigurinePreset | AnimalChoice;
	} | null,
	query: Record<string, string> = {},
) {
	const path = tool?.returnPath ?? "/create";
	const search = new URLSearchParams();
	if (
		tool?.returnLocale &&
		tool.returnLocale !== "en" &&
		PUBLIC_PAGE_LANGUAGES[path]?.includes(tool.returnLocale)
	)
		search.set("lang", tool.returnLocale);
	if (path === FIGURINE_PATH && isFigurinePreset(tool?.returnLook))
		search.set("look", tool.returnLook);
	if (path === ANIMAL_PATH && isAnimalChoice(tool?.returnLook) && tool.returnLook !== "surprise")
		search.set("look", tool.returnLook);
	for (const [key, value] of Object.entries(query)) search.set(key, value);
	return search.size ? `${path}?${search}` : path;
}

export function scopedImageToolPath(value: string) {
	const pathname = value.split("?", 1)[0];
	return SCOPED_IMAGE_TOOL_PATHS.find((path) => path === pathname);
}

/** Only registered tool routes and bounded recovery flags may leave the editor. */
export function sanitizeToolReturnPath(value: unknown): string | null {
	if (typeof value !== "string" || !value.startsWith("/") || value.includes("\\")) return null;
	let url: URL;
	try {
		url = new URL(value, "https://tool-return.invalid");
	} catch {
		return null;
	}
	if (
		url.origin !== "https://tool-return.invalid" ||
		url.hash ||
		!PUBLIC_IMAGE_TOOL_PATHS.includes(url.pathname as PublicImageToolPath)
	)
		return null;
	const hasLooks = url.pathname === FIGURINE_PATH || url.pathname === ANIMAL_PATH;
	if (
		[...url.searchParams.keys()].some(
			(key) =>
				(!["upgrade", "resume", "lang"].includes(key) && !(hasLooks && key === "look")) ||
				url.searchParams.getAll(key).length !== 1,
		)
	)
		return null;
	const validLook = url.pathname === ANIMAL_PATH ? isAnimalChoice : isFigurinePreset;
	if (url.searchParams.has("look") && !validLook(url.searchParams.get("look"))) return null;
	const lang = url.searchParams.get("lang");
	if (lang !== null && !PUBLIC_PAGE_LANGUAGES[url.pathname]?.includes(lang)) return null;
	if (url.searchParams.has("upgrade") && url.searchParams.get("upgrade") !== "complete")
		return null;
	const resume = url.searchParams.get("resume");
	if (
		resume !== null &&
		resume !== "text" &&
		!((hasLooks || url.pathname === REFERENCE_EDITOR_PATH) && resume === "workspace")
	)
		return null;
	if (url.searchParams.has("upgrade") && url.searchParams.has("resume")) return null;
	return url.pathname + url.search;
}
