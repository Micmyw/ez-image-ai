"use client";

import { IMAGE_ASPECT_RATIOS, type ImageAspectRatio } from "@repo/config/client";
import { Badge } from "@repo/ui/components/badge";
import { useTranslations } from "next-intl";
import Link from "next/link";

import { useJobHistory } from "../hooks/use-job-history";
import { useNearViewport } from "../hooks/use-near-viewport";
import { isEditorProductKey, type EditorProductKey } from "../lib/editor-recovery";
import { isPublicImageSkuKey } from "../lib/image-sku-selection";
import { getJobPresentation } from "../lib/job-status";

export function RecentJobQueue({
	selectedJobId,
	onSelect,
}: {
	selectedJobId: string | null;
	onSelect: (id: string) => void;
}) {
	const t = useTranslations("media.status");
	const products = useTranslations("media.create.products");
	const skus = useTranslations("media.create.skus");
	const outputSettings = useTranslations("media.create.outputSettings");
	const { ref, nearViewport } = useNearViewport();
	const history = useJobHistory({ recent: true }, nearViewport);
	const jobs =
		history.data?.pages
			.flatMap((page) => page.items)
			.filter(hasEditorProductKey)
			.slice(0, 3) ?? [];
	if (!jobs.length) return <div ref={ref} />;
	return (
		<div ref={ref} className="studio-recent text-foreground" aria-label={t("recent")}>
			<div className="min-w-0 gap-2 sm:grid-cols-2 lg:grid-cols-4 grid">
				{jobs.map((job) => {
					const stage = getJobPresentation({ ...job, hasReadyOutput: job.outputCount > 0 }).stage;
					const skuKey = job.skuKey && isPublicImageSkuKey(job.skuKey) ? job.skuKey : null;
					const aspectRatio = isImageAspectRatio(job.aspectRatio) ? job.aspectRatio : null;
					return (
						<button
							key={job.id}
							aria-current={selectedJobId === job.id ? "true" : undefined}
							type="button"
							onClick={() => onSelect(job.id)}
							className={`min-h-20 min-w-0 p-3 focus-visible:ring-violet-300 rounded-xl border text-left focus-visible:ring-2 focus-visible:outline-none ${selectedJobId === job.id ? "border-violet-400 bg-violet-400/10" : "bg-background"}`}
						>
							<div className="gap-2 flex flex-wrap items-center justify-between">
								<span className="font-medium text-sm">{products(`${job.productKey}.label`)}</span>
								<Badge status="info">{t(`stages.${stage}`)}</Badge>
							</div>
							{skuKey && aspectRatio && (
								<span className="mt-1 text-xs block text-muted-foreground">
									{skus(`${skuKey}.label`)} ·{" "}
									{aspectRatio === "auto" ? outputSettings("automatic") : aspectRatio}
								</span>
							)}
							<span className="mt-2 text-xs block text-muted-foreground">
								{new Date(job.createdAt).toLocaleString()}
							</span>
						</button>
					);
				})}
				<Link
					prefetch={false}
					href="/history"
					className="min-h-14 px-4 text-sm flex items-center justify-center rounded-xl border"
				>
					{t("all")}
				</Link>
			</div>
		</div>
	);
}

function hasEditorProductKey<T extends { productKey: string }>(
	job: T,
): job is T & { productKey: EditorProductKey } {
	return isEditorProductKey(job.productKey);
}

function isImageAspectRatio(value: string | null | undefined): value is ImageAspectRatio {
	return Boolean(value && IMAGE_ASPECT_RATIOS.includes(value as ImageAspectRatio));
}
