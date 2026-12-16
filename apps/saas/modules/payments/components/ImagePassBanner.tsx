"use client";

import { useNearViewport } from "@media/hooks/use-near-viewport";
import { IMAGE_PASS_OFFER_SUMMARY } from "@repo/config/image-pass-summary";
import { IntentPrefetchLink } from "@shared/components/IntentPrefetchLink";
import { useQuery } from "@tanstack/react-query";
import { XIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import { imagePassOfferQueryOptions } from "../lib/image-pass-offer-query";

import styles from "./ImagePassBanner.module.css";

const dismissalKey = `ezpic:image-pass-banner:${IMAGE_PASS_OFFER_SUMMARY.offerVersion}`;

export function ImagePassBanner() {
	const t = useTranslations("imagePass");
	const offer = IMAGE_PASS_OFFER_SUMMARY;
	const [dismissed, setDismissed] = useState<boolean | null>(null);
	const { ref, nearViewport } = useNearViewport();
	const enabled = dismissed === false && nearViewport;
	const availability = useQuery({ ...imagePassOfferQueryOptions(), enabled });
	useEffect(() => {
		try {
			setDismissed(window.sessionStorage.getItem(dismissalKey) === "1");
		} catch {
			// Closing still works when optional browser storage is unavailable.
			setDismissed(false);
		}
	}, []);
	function dismissBanner() {
		setDismissed(true);
		try {
			window.sessionStorage.setItem(dismissalKey, "1");
		} catch {
			// Keep the in-memory choice for this mounted workspace.
		}
	}
	const showOffer =
		enabled &&
		!availability.isError &&
		!availability.isPending &&
		!availability.isFetching &&
		availability.data?.available === true;
	return (
		<div ref={ref} className={styles.slot} data-image-pass-slot="">
			{showOffer && (
				<aside
					aria-label={t("bannerLabel")}
					className={styles.banner}
					data-test="image-pass-banner"
				>
					<div className={styles.content}>
						<p className={styles.copy}>
							<strong className={styles.title}>
								{t("bannerTitle", {
									units: offer.units,
									amount: offer.amount,
								})}
							</strong>
							<span className={styles.detail}>{t("bannerDetail")}</span>
						</p>
						<IntentPrefetchLink href="/image-pass" className={styles.cta}>
							{t("buy")}
							<span aria-hidden="true">↗</span>
						</IntentPrefetchLink>
					</div>
					<button
						type="button"
						aria-label={t("dismissBanner")}
						className={styles.close}
						onClick={dismissBanner}
					>
						<XIcon size={14} strokeWidth={1.75} aria-hidden="true" />
					</button>
				</aside>
			)}
		</div>
	);
}
