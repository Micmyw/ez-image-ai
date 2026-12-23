"use client";

import { useState, useSyncExternalStore } from "react";

import {
	hasPhotoEditor,
	LANDING_PROMPT_SELECTED_EVENT,
	subscribePhotoEditor,
	type LandingPromptSelectedDetail,
} from "../lib/prompt-selection";

export function ImageToImagePrompt({
	prompt,
	label,
	usePhoto = false,
}: {
	prompt: string;
	label: string;
	usePhoto?: boolean;
}) {
	const ready = useSyncExternalStore(subscribePhotoEditor, hasPhotoEditor, () => false);
	const [unavailable, setUnavailable] = useState(false);
	return (
		<>
			<button
				type="button"
				disabled={!ready}
				className="mt-5 min-h-11 border-violet-300/25 px-4 py-2 text-sm font-semibold text-violet-200 hover:bg-violet-300/10 focus-visible:outline-violet-300 rounded-lg border transition focus-visible:outline-2 focus-visible:outline-offset-4 disabled:opacity-50"
				onClick={() => {
					const handled = !window.dispatchEvent(
						new CustomEvent<LandingPromptSelectedDetail>(LANDING_PROMPT_SELECTED_EVENT, {
							detail: usePhoto ? { prompt, photo: "if-empty" } : { prompt },
							cancelable: true,
						}),
					);
					setUnavailable(!handled);
					if (!handled) return;
					document.getElementById("image-editor")?.scrollIntoView({
						behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
							? "auto"
							: "smooth",
					});
				}}
			>
				{label} <span aria-hidden="true">↗</span>
			</button>
			{unavailable && (
				<output className="mt-2 text-sm block">
					Couldn’t add the prompt. Check the editor and try again.
				</output>
			)}
		</>
	);
}
