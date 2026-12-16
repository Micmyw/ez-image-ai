import type {
	ImageAspectRatio,
	ImageBackground,
	ImageOutputFormat,
	ImageSkuKey,
} from "@repo/config/client";

export const LANDING_PROMPT_SELECTED_EVENT = "ezpic:landing-prompt-selected";

const photoEditors = new Set<EventListener>();
const promptEditors = new Set<EventListener>();
const readinessListeners = new Set<() => void>();

export const hasPhotoEditor = () => photoEditors.size > 0;
export const hasPromptEditor = () => promptEditors.size > 0;
export const subscribePhotoEditor = (listener: () => void) => {
	readinessListeners.add(listener);
	return () => {
		readinessListeners.delete(listener);
	};
};

/** A streamed editor can become interactive after its example buttons have hydrated. */
export function listenForLandingPrompt(listener: EventListener, photoReady: boolean) {
	window.addEventListener(LANDING_PROMPT_SELECTED_EVENT, listener);
	promptEditors.add(listener);
	if (photoReady) photoEditors.add(listener);
	for (const changed of readinessListeners) changed();
	return () => {
		window.removeEventListener(LANDING_PROMPT_SELECTED_EVENT, listener);
		photoEditors.delete(listener);
		promptEditors.delete(listener);
		for (const changed of readinessListeners) changed();
	};
}

export interface LandingPromptSelectedDetail {
	prompt: string;
	photo?: "if-empty" | "replace";
	selection?: {
		productKey: string;
		skuKey: ImageSkuKey;
		aspectRatio: ImageAspectRatio;
		outputFormat?: ImageOutputFormat;
		background?: ImageBackground;
		frameCount?: number;
		frameDurationMs?: number;
	};
}
