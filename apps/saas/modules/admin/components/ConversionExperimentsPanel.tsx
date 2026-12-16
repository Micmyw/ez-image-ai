"use client";

import type { ConversionFunnel } from "@repo/api/modules/admin-analytics/conversion-types";
import {
	isHomepageHeadlineExperiment,
	type GrowthExperimentId,
	type GrowthExperimentVariant,
} from "@repo/config/growth-experiments";
import { useTranslations } from "next-intl";

const experimentColumns = [
	"exposed",
	"clicked",
	"imageSubmitters",
	"imageCreators",
	"purchaseClicked",
	"linked",
	"ambiguous",
	"checkouts",
	"paid",
	"ctr",
	"paymentRate",
	"mature",
	"matureRate",
] as const;
const activityColumns = [
	"attemptedUsers",
	"jobs",
	"succeeded",
	"failed",
	"resultViewers",
	"downloaders",
	"purchaseClicked",
	"latencySamples",
	"checkouts",
	"paid",
	"p50Ms",
	"p90Ms",
] as const;
const rate = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : "—");

function variantLabel(id: GrowthExperimentId, variant: string) {
	if (isHomepageHeadlineExperiment(id) && variant === "control") return "headlineControl";
	if (id === "homepage-headline-v2" && variant === "prompt") return "promptV2";
	return variant as GrowthExperimentVariant;
}

function HeadlineNsfwComparison({
	experiment,
}: {
	experiment: ConversionFunnel["experiments"][number];
}) {
	const t = useTranslations("admin.conversion.experimentReport");
	if (!experiment.variants.some((row) => row.nsfw)) return null;
	return (
		<div className="space-y-2 p-3 text-sm rounded-lg border">
			<h5 className="font-medium">{t("nsfw.title")}</h5>
			<div className="gap-4 grid grid-cols-[repeat(auto-fit,minmax(min(100%,23rem),1fr))]">
				{(["browsers", "attempts"] as const).map((unit) => (
					<table
						key={unit}
						className="w-full table-fixed text-right [overflow-wrap:anywhere] tabular-nums"
					>
						<caption className="pb-1 font-semibold text-left">{t(`nsfw.${unit}`)}</caption>
						<thead>
							<tr className="border-b align-bottom">
								<th
									scope="col"
									className="py-1 font-normal w-[28%] text-left text-muted-foreground"
								>
									{t("variant")}
								</th>
								{experiment.variants.map(({ variant }) => (
									<th key={variant} scope="col" className="py-1 pl-2 text-xs font-medium">
										{t(variantLabel(experiment.experimentId, variant))}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{(["total", "triggered", "clear", "unknown"] as const).map((metric) => (
								<tr
									key={metric}
									className={metric === "triggered" ? "font-semibold bg-muted/50" : ""}
								>
									<th scope="row" className="py-1 font-normal text-left">
										{t(`nsfw.${metric}`)}
									</th>
									{experiment.variants.map(({ variant, nsfw }) => {
										const counts = nsfw?.[unit];
										if (!counts) return <td key={variant}>—</td>;
										const known = counts.triggered + counts.clear;
										return (
											<td key={variant} className="py-1 pl-2">
												{metric === "total" ? known + counts.unknown : counts[metric]}
												{(metric === "triggered" || metric === "clear") && (
													<span className="ml-1 text-xs inline-block text-muted-foreground">
														({rate(counts[metric], known)})
													</span>
												)}
											</td>
										);
									})}
								</tr>
							))}
						</tbody>
					</table>
				))}
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground">{t("nsfw.basis")}</p>
		</div>
	);
}

export function ConversionExperimentsPanel({ data }: { data: ConversionFunnel }) {
	const t = useTranslations("admin.conversion.experimentReport");
	return (
		<>
			<h3 className="font-medium">{t("activityTitle")}</h3>
			<p className="text-sm text-muted-foreground">{t("activityBasis")}</p>
			<div className="overflow-x-auto">
				<table className="text-sm w-full text-left">
					<thead>
						<tr>
							<th className="p-2">{t("cohort")}</th>
							{activityColumns.map((key) => (
								<th className="p-2" key={key}>
									{t(key)}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{data.activity.map((row) => (
							<tr key={row.cohort} className="border-b">
								<th className="p-2">{t(row.cohort)}</th>
								{activityColumns.map((key) => (
									<td className="p-2" key={key}>
										{key === "p50Ms" || key === "p90Ms"
											? row[key] === null
												? "—"
												: `${(row[key]! / 1000).toFixed(1)} s`
											: row[key]}
									</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<h3 className="font-medium">{t("title")}</h3>
			<p className="text-sm text-muted-foreground">{t("basis")}</p>
			{data.experiments.map((experiment) => (
				<section key={experiment.experimentId} className="space-y-2">
					<h4 className="font-medium">{t(experiment.experimentId)}</h4>
					<div className="overflow-x-auto">
						<table className="text-sm w-full text-left">
							<thead>
								<tr>
									<th className="p-2">{t("variant")}</th>
									{experimentColumns.map((key) => (
										<th className="p-2" key={key}>
											{t(key)}
										</th>
									))}
									{isHomepageHeadlineExperiment(experiment.experimentId) && (
										<th className="p-2">{t("newCohortPaid")}</th>
									)}
								</tr>
							</thead>
							<tbody>
								{experiment.variants.map((row) => (
									<tr key={row.variant} className="border-b">
										<th className="p-2">{t(variantLabel(experiment.experimentId, row.variant))}</th>
										{experimentColumns.map((key) => (
											<td className="p-2" key={key}>
												{key === "ctr"
													? rate(row.clicked, row.exposed)
													: key === "paymentRate"
														? rate(row.paid, row.exposed)
														: key === "matureRate"
															? rate(row.maturePaid, row.mature)
															: row[key]}
											</td>
										))}
										{isHomepageHeadlineExperiment(experiment.experimentId) && (
											<td className="p-2">
												{row.matureNewPayers ?? 0} / {row.matureNewAccounts ?? 0}
											</td>
										)}
									</tr>
								))}
							</tbody>
						</table>
					</div>
					{isHomepageHeadlineExperiment(experiment.experimentId) && (
						<HeadlineNsfwComparison experiment={experiment} />
					)}
				</section>
			))}
			<p className="text-sm text-muted-foreground">{t("interpretation")}</p>
		</>
	);
}
