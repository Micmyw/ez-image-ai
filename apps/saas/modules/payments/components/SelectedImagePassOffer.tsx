"use client";

import { isEditorProductKey } from "@media/lib/editor-recovery";
import { IMAGE_PASS_OFFER_SUMMARY } from "@repo/config/image-pass-summary";
import { Button } from "@repo/ui/components/button";
import { trackGenerationJourney } from "@shared/lib/generation-journey";
import { useQuery } from "@tanstack/react-query";
import { ArrowRightIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef } from "react";

import { trackPricingSelection } from "../lib/conversion";
import { imagePassOfferQueryOptions } from "../lib/image-pass-offer-query";
import { currentImagePassOfferCoversSelection } from "../lib/selected-image-pass-offer";

export function SelectedImagePassOffer({
	productKey,
	skuKey,
	outputFormat,
	onContinue,
	disabled = false,
	compact = false,
}: {
	productKey?: string;
	skuKey?: string;
	outputFormat?: string;
	onContinue: () => void;
	disabled?: boolean;
	compact?: boolean;
}) {
	if (!currentImagePassOfferCoversSelection({ productKey, skuKey, outputFormat })) return null;
	return (
		<AvailableImagePassOffer
			productKey={productKey!}
			skuKey={skuKey!}
			onContinue={onContinue}
			disabled={disabled}
			compact={compact}
		/>
	);
}

function AvailableImagePassOffer({
	productKey,
	skuKey,
	onContinue,
	disabled,
	compact,
}: {
	productKey: string;
	skuKey: string;
	onContinue: () => void;
	disabled: boolean;
	compact: boolean;
}) {
	const t = useTranslations("imagePass.selectedOffer");
	const imagePass = useTranslations("imagePass");
	const offer = useQuery(imagePassOfferQueryOptions());
	const element = useRef<HTMLElement | null>(null);
	const available = Boolean(offer.data?.available && !offer.isError);
	useEffect(() => {
		const target = element.current;
		if (!available || !target || typeof IntersectionObserver === "undefined") return;
		let visible = false;
		const record = () => {
			if (
				!visible ||
				document.visibilityState !== "visible" ||
				!isEditorProductKey(productKey) ||
				!target.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })
			)
				return;
			void trackGenerationJourney(
				{ stage: "purchase_offer_viewed", publicModel: productKey },
				{ dedupeKey: `selected-image-pass:${productKey}:${skuKey}` },
			);
		};
		const observer = new IntersectionObserver(([entry]) => {
			visible = Boolean(entry?.isIntersecting);
			record();
		});
		observer.observe(target);
		document.addEventListener("visibilitychange", record);
		return () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", record);
		};
	}, [available, productKey, skuKey]);
	if (!offer.data?.available || offer.isError) return null;
	const title = t("title", {
		amount: IMAGE_PASS_OFFER_SUMMARY.amount,
		units: IMAGE_PASS_OFFER_SUMMARY.units,
	});
	return (
		<aside
			ref={element}
			className={compact ? undefined : "mt-2"}
			data-test="selected-image-pass-offer"
		>
			<Button
				type="button"
				variant="secondary"
				onClick={() => {
					trackPricingSelection("image-pass");
					onContinue();
				}}
				disabled={disabled}
				className="min-h-12 gap-2 border-violet-300/40 bg-violet-400/10 px-3 py-2 text-sm leading-5 text-white hover:border-violet-200 hover:bg-violet-400/20 h-auto w-full rounded-2xl border text-left"
			>
				<span className="min-w-0 flex-1">
					<strong className="font-semibold block">{title}</strong>
					<span className="text-xs font-normal leading-5 block text-[#d5cbe5]">
						{compact ? imagePass("oneTime") : t("billing")}
					</span>
				</span>
				<ArrowRightIcon className="size-5 shrink-0" aria-hidden />
			</Button>
		</aside>
	);
}
