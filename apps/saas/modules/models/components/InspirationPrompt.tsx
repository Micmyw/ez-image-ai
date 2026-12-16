"use client";

import {
	LANDING_PROMPT_SELECTED_EVENT,
	type LandingPromptSelectedDetail,
} from "../../landing/lib/prompt-selection";
import { usePromptEditorReady } from "../../landing/lib/use-landing-prompt-selection";
import { generatorModeUrl } from "../../media/lib/generator-navigation";

export function applyInspirationPrompt({ prompt, selection }: LandingPromptSelectedDetail) {
	window.dispatchEvent(
		new CustomEvent<LandingPromptSelectedDetail>(LANDING_PROMPT_SELECTED_EVENT, {
			detail: { prompt, selection },
		}),
	);
	if (new URL(window.location.href).searchParams.get("mode") === "video")
		window.history.pushState(null, "", generatorModeUrl(window.location.href, "image"));
	document.getElementById("image-editor")?.scrollIntoView({
		behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
	});
}

export function InspirationPrompt({
	prompt,
	selection,
	label = "Use this prompt",
}: LandingPromptSelectedDetail & { label?: string }) {
	const ready = usePromptEditorReady();
	return (
		<button
			type="button"
			disabled={!ready}
			className="model-prompt-button"
			onClick={() => applyInspirationPrompt({ prompt, selection })}
		>
			{label} <span aria-hidden="true">↗</span>
		</button>
	);
}
