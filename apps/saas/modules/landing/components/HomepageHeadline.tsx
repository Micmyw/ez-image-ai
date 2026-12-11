"use client";

import { HOMEPAGE_HEADLINE_EXPERIMENT } from "@repo/config/growth-experiments";
import { useGrowthExperiment } from "@shared/hooks/use-growth-experiment";
import {
	homepageHeadlineQuery,
	PVUV_READY_EVENT,
	recordPvuvHeadlineExposure,
} from "@shared/lib/pvuv-browser";
import { useSearchParams } from "next/navigation";
import { useSyncExternalStore, type ReactNode } from "react";

const exposure = {
	readyEvent: PVUV_READY_EVENT,
	record: (hash: string, variant: string) => recordPvuvHeadlineExposure(window, hash, variant),
};
const subscribeHash = (changed: () => void) => {
	window.addEventListener("hashchange", changed);
	return () => window.removeEventListener("hashchange", changed);
};

export function HomepageHeadline({
	original,
	alternative,
}: {
	original: ReactNode;
	alternative: ReactNode;
}) {
	const params = useSearchParams();
	const hasFragment = useSyncExternalStore(
		subscribeHash,
		() => Boolean(window.location.hash),
		() => false,
	);
	const experiment = useGrowthExperiment(
		HOMEPAGE_HEADLINE_EXPERIMENT,
		!hasFragment && homepageHeadlineQuery(params),
		exposure,
	);
	return (
		<span ref={experiment.exposureRef}>
			{experiment.variant === "prompt" ? alternative : original}
		</span>
	);
}
