export const FIGURINE_PATH = "/photo-to-figurine" as const;
export const FIGURINE_PRESETS = ["camera", "guitar", "postcard"] as const;
export type FigurinePreset = (typeof FIGURINE_PRESETS)[number];

export function isFigurinePreset(value: unknown): value is FigurinePreset {
	return FIGURINE_PRESETS.some((preset) => preset === value);
}

export function parseFigurinePreset(value: unknown): FigurinePreset {
	return isFigurinePreset(value) ? value : "camera";
}

const figureDirection =
	"Make one original, hand-sized matte vinyl collectible of the main subject in the reference image. Keep their recognizable face shape, complexion, hair silhouette, eyewear, clothing colors and distinctive details. If the source is already a figurine, preserve its sculpt, proportions, colors and finish. For a pet, preserve its silhouette, markings and collar, keep natural paws, and put the accessory beside it. Use a slightly oversized head, sculpted hair, hand-painted details and believable contact shadows. Frame the complete figure from head to feet with breathing room on all sides. Produce just the finished square image, without words, borders, packaging or an inset photo.";

const studioDirection =
	"Place the figure in the center of a warm ivory photography sweep with a soft peach backdrop. Use a fixed front three-quarter view near eye level and diffuse light from the upper left. Keep this framing consistent.";

const looks: Record<FigurinePreset, string> = {
	camera:
		studioDirection +
		" Give the figure one small black-and-silver film camera held visibly in front of the torso. Keep both hands and the camera distinct.",
	guitar:
		studioDirection +
		" Give the figure a single honey-colored acoustic guitar with a visible sound hole, neck and strings. Place one hand on the neck and the other by the strings. The guitar replaces any camera or other prop; keep all outfit and facial details.",
	postcard:
		"Set this same collectible beside a tiny teal café window, on a wooden seat beside one little ceramic cup. Use the same warm sculpt and outfit. Give it one small film camera. Show the full figure prominently in a miniature café scene lit by late afternoon sun, like a photograph someone would keep as a postcard.",
};

export function buildFigurinePrompt(preset: FigurinePreset): string {
	return `${figureDirection} ${looks[preset]}`;
}

export function figurineHref(locale: string, preset: FigurinePreset): string {
	const query = new URLSearchParams();
	if (["de", "es", "fr"].includes(locale)) query.set("lang", locale);
	query.set("look", preset);
	return `${FIGURINE_PATH}?${query}`;
}
