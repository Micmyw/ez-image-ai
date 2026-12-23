import {
	referenceModeForPrompt,
	referencePrompts,
	switchReferencePrompt,
	type ReferenceMode,
} from "../lib/reference-prompt";

export const referenceExamples = {
	style: {
		mode: "style",
		prompt:
			referencePrompts.style +
			"\nKeep fine edges sharp against soft watercolor washes. Let the paper grain show through the pale areas.",
	},
	background: {
		mode: "background",
		prompt:
			referencePrompts.background +
			"\nPreserve the product finish and lettering. Place a soft shadow directly under the base. Leave out props from image 2.",
	},
	portrait: {
		mode: "lighting",
		prompt:
			referencePrompts.lighting +
			"\nKeep the face and expression unchanged. Preserve natural skin texture and pick up the rim light along the hair.",
	},
} as const;

// Only replace intact instructions supplied by the editor. A user's own notes stay in place.
export function applyReferenceMode(
	prompt: string,
	mode: ReferenceMode,
	limit: number,
	example?: string,
) {
	const previous = referenceModeForPrompt(prompt);
	if (previous === mode && !example) return prompt;
	const preset = Object.values(referenceExamples).find(
		(item) => item.mode === previous && prompt.includes(item.prompt),
	);
	const base = preset ? prompt.replace(preset.prompt, referencePrompts[preset.mode]) : prompt;
	const switched = switchReferencePrompt(base, mode, limit);
	if (!example || switched === null) return switched;
	const result = switched.replace(referencePrompts[mode], example);
	return result.length <= limit ? result : null;
}

export function appendReferenceExample(prompt: string, example: string, limit: number) {
	const selected = Object.values(referenceExamples).find((item) => item.prompt === example);
	if (selected) return applyReferenceMode(prompt, selected.mode, limit, example);
	if (prompt.includes(example)) return prompt;
	const combined = prompt ? prompt + (prompt.endsWith("\n") ? "" : "\n") + example : example;
	return combined.length <= limit ? combined : null;
}
