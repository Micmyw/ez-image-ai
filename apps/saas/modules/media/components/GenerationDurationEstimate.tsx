"use client";

import {
	generationDurationInputSchema,
	type GenerationDurationInput,
	isFreshGenerationDurationEstimate,
} from "@repo/database/generation-duration-contract";
import { orpc } from "@shared/lib/orpc-query-utils";
import { useQuery } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";

import { usePageVisible } from "../hooks/use-page-visible";
import { useGenerationMode } from "../lib/generation-mode-context";

export interface GenerationDurationEstimateProps {
	productKey: string;
	skuKey: string;
	serviceClass?: "STANDARD" | "GUEST_SLOW";
	className?: string;
}

export function GenerationDurationEstimate({
	productKey,
	skuKey,
	serviceClass = "STANDARD",
	className,
}: GenerationDurationEstimateProps) {
	const t = useTranslations("media.durationEstimate");
	const mode = useGenerationMode()?.mode;
	if (mode === "video") return null;
	const selection = generationDurationInputSchema.safeParse({ productKey, skuKey, serviceClass });
	if (!selection.success) return <p className={className}>{t("processing")}</p>;
	return <ObservedDuration selection={selection.data} className={className} />;
}

// This describes previous whole tasks. It doesn't need its own polling loop
// while the selected image is already refreshing its authorized status.
function ObservedDuration({
	selection,
	className,
}: {
	selection: GenerationDurationInput;
	className?: string;
}) {
	const t = useTranslations("media.durationEstimate");
	const format = useFormatter();
	const visible = usePageVisible();
	const result = useQuery(
		orpc.media.getGenerationDuration.queryOptions({
			input: selection,
			enabled: visible,
			staleTime: 120_000,
			refetchOnWindowFocus: false,
			retry: false,
		}),
	);
	const observation =
		!result.isError && result.data && isFreshGenerationDurationEstimate(result.data)
			? result.data
			: null;
	return (
		<div className={className} data-testid="generation-duration-estimate" aria-live="polite">
			<p className="text-sm text-muted-foreground">
				{observation
					? t("range", { minimum: observation.minimumSeconds, maximum: observation.maximumSeconds })
					: t("processing")}
			</p>
			{observation && (
				<p className="mt-1 text-xs text-muted-foreground">
					{t("basis", {
						count: observation.sampleSize,
						asOf: format.dateTime(new Date(observation.asOf), {
							month: "short",
							day: "numeric",
							hour: "numeric",
							minute: "2-digit",
						}),
					})}
				</p>
			)}
		</div>
	);
}
