"use client";

import type { StarterEntry } from "@repo/utils/lib/pvuv";
import { useCookieConsent } from "@shared/hooks/cookie-consent";
import { useCallback } from "react";

import { trackStarterView } from "../lib/conversion";

/** A background card behind another dialog is not an impression. */
export function observeOfferExposure(target: HTMLElement, record: () => void) {
	if (typeof IntersectionObserver === "undefined") return;
	let timer: number | undefined;
	let visible = false;
	const unobstructed = () => {
		if (!visible || document.visibilityState !== "visible" || !target.isConnected) return false;
		const rect = target.getBoundingClientRect();
		return target.contains(
			document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
		);
	};
	const refresh = () => {
		if (!unobstructed()) {
			window.clearTimeout(timer);
			timer = undefined;
			return;
		}
		if (timer !== undefined) return;
		timer = window.setTimeout(() => {
			timer = undefined;
			if (!unobstructed()) return;
			record();
			stop();
		}, 1000);
	};
	const intersection = new IntersectionObserver(
		([value]) => {
			visible = !!value && value.isIntersecting && value.intersectionRatio >= 0.5;
			refresh();
		},
		{ threshold: [0, 0.5] },
	);
	const overlays = new MutationObserver(refresh);
	function stop() {
		window.clearTimeout(timer);
		intersection.disconnect();
		overlays.disconnect();
		document.removeEventListener("visibilitychange", refresh);
	}
	intersection.observe(target);
	overlays.observe(document.body, {
		subtree: true,
		attributes: true,
		attributeFilter: ["open", "inert", "aria-hidden"],
	});
	document.addEventListener("visibilitychange", refresh);
	return stop;
}

export function observeStarterOffer(target: HTMLElement, entry: StarterEntry) {
	return observeOfferExposure(target, () => trackStarterView(entry, target));
}

export function useStarterExposure(entry: StarterEntry, active = true) {
	const { analyticsAllowed } = useCookieConsent();
	return useCallback(
		(target: HTMLElement | null) => {
			if (target && active && analyticsAllowed) return observeStarterOffer(target, entry);
		},
		[active, analyticsAllowed, entry],
	);
}
