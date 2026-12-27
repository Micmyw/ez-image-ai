import { isPhotoIdeaRoute } from "@repo/config/photo-ideas";

import type { EditorProductKey } from "./editor-recovery";

export const imageToolModels: Record<string, EditorProductKey | undefined> = {
	"/gta-6-wallpaper": "image-gpt-image-2-6-sunburst",
	"/gta-loading-screen-generator": "image-gpt-image-2-6-sunburst",
	"/minimax-h3-image": "image-minimax-h3",
	"/seedream-5-5": "image-seedream-5-5",
	"/nano-banana-3": "image-nano-banana-3",
	"/gpt-image-2-6-flare": "image-gpt-image-2-6-flare",
	"/gpt-image-2-6-sunburst": "image-gpt-image-2-6-sunburst",
	"/gpt-image-2-6": "image-gpt-image-2-6-flare",
	"/ai-svg-generator": "image-gpt-image-2-6-flare",
	"/ai-gif-generator": "image-gpt-image-2-6-flare",
};

export function isImageEditorPath(path: string) {
	return (
		path === "/" ||
		path === "/create" ||
		path === "/image-to-image" ||
		path === "/reference-image-editor" ||
		path === "/photo-to-coloring-page" ||
		path === "/photo-to-figurine" ||
		path === "/what-animal-do-i-look-like-ai" ||
		path === "/christmas-wallpaper" ||
		Object.hasOwn(imageToolModels, path) ||
		path.startsWith("/models/") ||
		path.startsWith("/effects-preview/") ||
		(path.startsWith("/blog/") && isPhotoIdeaRoute(path.slice(6)))
	);
}
