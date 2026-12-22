"use client";

import { useCookieConsent } from "@shared/hooks/cookie-consent";
import { useCallback } from "react";

import { trackPricingSelection } from "../lib/conversion";
import { observeOfferExposure } from "./use-starter-exposure";

const seen = new WeakSet<HTMLElement>();

export function usePricingExposure(active: boolean) {
	const { analyticsAllowed } = useCookieConsent();
	return useCallback(
		(target: HTMLElement | null) => {
			if (!target || !active || !analyticsAllowed || seen.has(target)) return;
			return observeOfferExposure(target, () => {
				seen.add(target);
				trackPricingSelection("section");
			});
		},
		[active, analyticsAllowed],
	);
}
