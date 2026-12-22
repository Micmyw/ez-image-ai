"use client";

import { useUpgrade } from "@payments/components/upgrade-context";
import { useStarterEligibility } from "@payments/hooks/use-starter-eligibility";
import { useStarterExposure } from "@payments/hooks/use-starter-exposure";
import { trackStarterClick } from "@payments/lib/conversion";
import { ArrowRightIcon, LayersIcon } from "lucide-react";

import type { HomepageShowcaseCopy } from "../lib/homepage-showcase";
import type { ShowcaseDialogElement } from "../lib/homepage-showcase-browser";

export function HomepageStarterOffer({ offer }: { offer: HomepageShowcaseCopy["starter"] }) {
	const openUpgrade = useUpgrade();
	const { eligible } = useStarterEligibility();
	const exposure = useStarterExposure("homepage_popup");
	if (!eligible) return null;
	return (
		<a
			ref={exposure}
			className="homepage-starter"
			data-test="homepage-starter"
			href={offer.href}
			onClick={(event) => {
				trackStarterClick("homepage_popup", event.currentTarget);
				if (!openUpgrade || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
					return;
				const showcase =
					event.currentTarget.closest<ShowcaseDialogElement>("dialog")?.homepageShowcase;
				if (!showcase) return;
				event.preventDefault();
				showcase.close({
					immediate: true,
					restoreFocus: false,
					afterClose: () => openUpgrade({ planId: "starter", interval: "month" }),
				});
			}}
		>
			<LayersIcon className="homepage-starter-icon" size={22} aria-hidden="true" />
			<span className="homepage-starter-copy">
				<strong>{offer.title}</strong>
				<span>{offer.detail}</span>
			</span>
			<span className="homepage-starter-action">
				{offer.action}
				<ArrowRightIcon size={16} aria-hidden="true" />
			</span>
		</a>
	);
}
