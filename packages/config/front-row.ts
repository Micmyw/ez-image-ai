import { z } from "zod";

// The ID and directions are part of the accepted request. New directions require a new version.
export const FRONT_ROW_CONTRACT_VERSION = "happywan-front-row-reference-2026-12-27.1";
export const frontRowPresetSchema = z.enum(["original-v1", "couture-v1"]);
export type FrontRowPreset = z.infer<typeof frontRowPresetSchema>;
export const FRONT_ROW_SELECTION = {
	productKey: "video-happywan",
	mode: "image-to-video",
	aspectRatio: "9:16",
	resolution: "720p",
	duration: 8,
} as const;

export function frontRowPrompt(preset: FrontRowPreset, sound: boolean) {
	return [
		"Use Image1 as the identity reference for one adult guest seated in the front row of an original fashion show. Start inside the venue. Keep the same face, skin tone and texture, age, hair and distinctive features throughout. Discard the source background.",
		preset === "original-v1"
			? "Keep the outfit from Image1, including its colors, fabric, silhouette and accessories."
			: "Dress the guest in a tailored fashion-week look with sculptural folds and a subtle metallic accent, retaining their personal style and headwear.",
		"One vertical 9:16 cinematic shot at seated eye level. Soft key light, dark audience, distant flash bokeh, realistic motion. The guest stays seated with relaxed shoulders and still hands throughout. No posing on the runway, standing, cuts, duplicate faces, logos or text.",
		"0-2 seconds: a medium wide view of the guest between other seated spectators, watching the runway off camera. A passing model's shimmering hem crosses the near edge of the frame and clears it, leaving the guest visible.",
		"2-5 seconds: smoothly dolly in to a close portrait. Keep focus on the guest's eyes and let the background fall softly out of focus.",
		"5-8 seconds: ease to a stop. The guest turns their head slightly to the lens, blinks softly once, gives a small natural smile and holds eye contact. No talking or exaggerated expression.",
		sound
			? "Original location ambience only: soft footfalls, fabric rustle and distant camera clicks. No music, singing or intelligible speech."
			: "Silent shot.",
	].join(" ");
}

export function matchesFrontRow(request: {
	productKey: string;
	mode: string;
	aspectRatio: string;
	resolution: string;
	duration: number;
	frontRow?: FrontRowPreset;
	sound: boolean;
	prompt: string;
}) {
	return (
		request.frontRow !== undefined &&
		frontRowPresetSchema.safeParse(request.frontRow).success &&
		request.productKey === FRONT_ROW_SELECTION.productKey &&
		request.mode === FRONT_ROW_SELECTION.mode &&
		request.aspectRatio === FRONT_ROW_SELECTION.aspectRatio &&
		request.resolution === FRONT_ROW_SELECTION.resolution &&
		request.duration === FRONT_ROW_SELECTION.duration &&
		request.prompt === frontRowPrompt(request.frontRow, request.sound)
	);
}
