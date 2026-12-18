"use client";

import { trackJourneyResultVisible } from "@shared/lib/generation-journey";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

// Some browsers support IntersectionObserver but lack checkVisibility.
// Only inspect styles after a decoded preview intersects the viewport.
function isPreviewRendered(image: HTMLImageElement) {
	if (typeof image.checkVisibility === "function") {
		return image.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
	}
	const { width, height } = image.getBoundingClientRect();
	if (width <= 0 || height <= 0) return false;
	for (let node: HTMLElement | null = image; node; node = node.parentElement) {
		const style = getComputedStyle(node);
		if (node === image && style.visibility !== "visible") return false;
		if (style.opacity === "0" || style.contentVisibility === "hidden") return false;
	}
	return true;
}

/** Only count the exact decoded result once it is on screen. */
export function useResultVisibility(
	jobId: string | null | undefined,
	assetId: string | undefined,
	reveal: ((image: HTMLImageElement) => void) | undefined,
	onVisible: (jobId: string) => void,
) {
	const [seen, setSeen] = useState<string>();
	const stop = useRef<() => void>(undefined);
	useLayoutEffect(() => () => stop.current?.(), [jobId, assetId]);

	// A slow approved image can paint progressively, well before "load". Browsers
	// don't fire a metadata event for img. Check only its local intrinsic size,
	// with bounded backoff while waiting for headers. Normal loads win immediately.
	const previewRef = useCallback(
		(image: HTMLImageElement | null) => {
			if (!image || !reveal || image.complete) return;
			let delay = 350;
			const check = () => {
				if (!image.isConnected || image.complete) return;
				if (image.naturalWidth) return reveal(image);
				if (delay < 2_800) {
					delay *= 2;
					timer = setTimeout(check, delay);
				}
			};
			let timer = setTimeout(check, delay);
			return () => clearTimeout(timer);
		},
		[reveal],
	);

	function loaded(image: HTMLImageElement) {
		reveal?.(image);
		if (!assetId || !jobId || seen === assetId || typeof IntersectionObserver === "undefined")
			return;
		stop.current?.();
		let visible = false;
		const observer = new IntersectionObserver(
			([entry]) => {
				visible = Boolean(entry?.isIntersecting && entry.intersectionRatio >= 0.01);
				record();
			},
			{ threshold: 0.01 },
		);
		const dispose = () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", record);
			if (stop.current === dispose) stop.current = undefined;
		};
		const record = () => {
			if (
				stop.current !== dispose ||
				!visible ||
				document.visibilityState !== "visible" ||
				!image.isConnected ||
				!image.naturalWidth ||
				!isPreviewRendered(image)
			)
				return;
			dispose();
			setSeen(assetId);
			void trackJourneyResultVisible(jobId);
			onVisible(jobId);
		};
		stop.current = dispose;
		void image.decode().then(() => {
			if (stop.current !== dispose || !image.isConnected) return;
			observer.observe(image);
			document.addEventListener("visibilitychange", record);
		}, dispose);
	}

	return { previewRef, loaded, seen: Boolean(assetId && seen === assetId) };
}
