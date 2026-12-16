import type { EditorProductKey } from "./editor-recovery";

export interface ReferencePromptCapture {
	assetId: string;
	productKey: EditorProductKey;
	prompt: string;
	captureId: string;
}

/** One draft can be paused by a tab change or a submission. Resume the same
 * capture, with at most one retry even across pauses. Never delay generation. */
export function createReferencePromptSave(
	input: Omit<ReferencePromptCapture, "captureId">,
	save: (input: ReferencePromptCapture, signal: AbortSignal) => Promise<unknown>,
) {
	let capture: ReferencePromptCapture | undefined;
	let remaining = 2;
	return function schedule() {
		if (!remaining) return;
		const controller = new AbortController();
		let timer = setTimeout(attempt, 2_000);
		async function attempt() {
			if (!remaining || controller.signal.aborted) return;
			remaining--;
			try {
				capture ??= { ...input, captureId: crypto.randomUUID() };
				await save(capture, controller.signal);
				remaining = 0;
			} catch (error) {
				const status = (error as { status?: number } | null)?.status;
				if (status && status >= 400 && status < 500) remaining = 0;
				if (remaining && !controller.signal.aborted) timer = setTimeout(attempt, 5_000);
			}
		}
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	};
}
