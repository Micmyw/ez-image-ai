"use client";

import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { useCookieConsent } from "@shared/hooks/cookie-consent";
import { Share2Icon } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import { publicPhotoStylePath, type PublicPhotoStyle } from "../lib/quick-start-ideas";

export function SharePhotoStyle({ styleId }: { styleId: PublicPhotoStyle }) {
	const t = useTranslations("studio.photoStyles");
	const [feedback, setFeedback] = useState<"copied" | "manual" | null>(null);
	const path = publicPhotoStylePath(styleId, true);
	async function share() {
		setFeedback(null);
		const url = new URL(path, window.location.origin).href;
		if (navigator.share) {
			try {
				await navigator.share({ url });
				void trackBrowserGrowthEvent({
					name: "photo_style_shared",
					properties: { photoStyle: styleId },
				});
				return;
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") return;
			}
		}
		try {
			await navigator.clipboard.writeText(url);
			setFeedback("copied");
			void trackBrowserGrowthEvent({
				name: "photo_style_shared",
				properties: { photoStyle: styleId },
			});
		} catch {
			setFeedback("manual");
		}
	}
	return (
		<div className="min-w-0">
			<button
				type="button"
				className="min-h-11 gap-2 px-2 text-sm font-medium inline-flex items-center rounded-md underline-offset-4 hover:underline"
				onClick={share}
			>
				<Share2Icon size={16} aria-hidden="true" />
				{t("share")}
			</button>
			{feedback === "copied" && <output className="text-xs block">{t("copied")}</output>}
			{feedback === "manual" && (
				<label className="text-xs block">
					{t("copyManually")}
					<input
						readOnly
						value={new URL(path, window.location.origin).href}
						onFocus={(event) => event.currentTarget.select()}
						className="rounded p-2 block w-full border bg-background text-foreground"
					/>
				</label>
			)}
		</div>
	);
}

export function SharedPhotoStyleVisit({ styleId }: { styleId: PublicPhotoStyle }) {
	const { userHasConsented } = useCookieConsent();
	useEffect(() => {
		if (userHasConsented)
			void trackBrowserGrowthEvent(
				{ name: "photo_style_opened", properties: { photoStyle: styleId } },
				{ dedupeKey: `shared-style:${styleId}` },
			);
	}, [styleId, userHasConsented]);
	return null;
}
