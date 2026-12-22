export const referencePrompts = {
	style:
		"Edit image 1 in the style of image 2. Match its colors, textures and brushwork. Keep the subject and framing of image 1. Leave out objects and text from image 2.",
	background:
		"Replace only the background of image 1 with the setting from image 2. Keep the subject, its colors and fine edges intact. Match perspective and contact shadows.",
	lighting:
		"Relight image 1 using the light direction, warmth and shadow softness of image 2. Keep the subject, setting and framing of image 1 unchanged.",
} as const;

export type ReferenceMode = keyof typeof referencePrompts;

export function referenceModeForPrompt(prompt: string) {
	return (Object.keys(referencePrompts) as ReferenceMode[]).find((key) =>
		prompt.includes(referencePrompts[key]),
	);
}

// The generated instruction travels with the draft. Never replace free-form
// edits or truncate the user's text when the model has a shorter prompt limit.
export function switchReferencePrompt(prompt: string, mode: ReferenceMode, limit: number) {
	const current = referenceModeForPrompt(prompt);
	const next = current
		? prompt.replace(referencePrompts[current], referencePrompts[mode])
		: referencePrompts[mode] + (prompt.trim() ? "\n" + prompt : "");
	return next.length <= limit ? next : null;
}
