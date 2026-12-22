"use client";

import { useCallback, useEffect, useRef } from "react";

export function scrollToResult(target: HTMLElement, behavior: ScrollBehavior = "instant") {
	if (!target.isConnected) return;
	const rect = target.getBoundingClientRect();
	if (!rect.height) return;
	const header = document.querySelector(
		".studio-topbar-shell, header:has(> .studio-public-topbar)",
	);
	const notice = document.querySelector("[data-consent-banner]")?.getBoundingClientRect();
	// A missing or late stylesheet can leave a tall, non-sticky navigation block.
	const position = header && getComputedStyle(header).position;
	const top =
		header && (position === "sticky" || position === "fixed")
			? header.getBoundingClientRect().height
			: 0;
	const bottom =
		notice?.height && notice.left < rect.right && notice.right > rect.left
			? Math.min(window.innerHeight, notice.top)
			: window.innerHeight;
	if (bottom > top && (rect.top < top || rect.bottom > bottom))
		window.scrollBy({ top: (rect.top + rect.bottom - top - bottom) / 2, behavior });
}

/** Follow this Generate click only. Never pull someone back from another task. */
export function useResultReveal(active: boolean) {
	const waiting = useRef<AbortController | null>(null);
	useEffect(() => () => waiting.current?.abort(), [active]);

	function start() {
		waiting.current?.abort();
		if (!active || typeof document === "undefined" || document.visibilityState !== "visible")
			return;
		const controller = new AbortController();
		waiting.current = controller;
		const button = document.activeElement?.closest("button");
		const hit = button?.getBoundingClientRect();
		const cancel = (event: Event) => {
			if (event.type === "pointerdown" && button && event.target instanceof Node) {
				if (button.contains(event.target)) return;
				// The disabled loading button shrinks and ignores pointer events.
				// A second tap in its original position can land on the row behind it.
				const { clientX, clientY } = event as PointerEvent;
				if (
					button.disabled &&
					event.target === button.parentElement &&
					hit &&
					clientX >= hit.left &&
					clientX <= hit.right &&
					clientY >= hit.top &&
					clientY <= hit.bottom
				)
					return;
			}
			controller.abort();
		};
		for (const event of [
			"pointerdown",
			"keydown",
			"input",
			"wheel",
			"touchmove",
			"visibilitychange",
		])
			document.addEventListener(event, cancel, {
				capture: true,
				passive: true,
				signal: controller.signal,
			});
		window.addEventListener("blur", cancel, { signal: controller.signal });
		window.addEventListener("pagehide", cancel, { signal: controller.signal });
	}

	const reveal = useCallback(
		(target: HTMLElement | null, focus = false) => {
			const controller = waiting.current;
			if (
				!controller ||
				controller.signal.aborted ||
				!target?.isConnected ||
				("naturalWidth" in target && !target.naturalWidth)
			)
				return;
			waiting.current = null;
			controller.abort();
			if (active && document.visibilityState === "visible") {
				if (focus) target.focus({ preventScroll: true });
				scrollToResult(target);
			}
		},
		[active],
	);

	const revealNotice = useCallback((target: HTMLElement | null) => reveal(target, true), [reveal]);
	return { start, reveal, revealNotice };
}
