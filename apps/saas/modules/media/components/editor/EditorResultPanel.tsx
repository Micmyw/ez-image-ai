"use client";

import { ResultPurchaseGuide } from "@payments/components/ResultPurchaseGuide";
import {
	IMAGE_ASPECT_RATIOS,
	PROVIDER_POLICY_REJECTED_BILLING_PENDING,
	type ImageAspectRatio,
} from "@repo/config/client";
import { Alert, AlertDescription } from "@repo/ui/components/alert";
import { Badge } from "@repo/ui/components/badge";
import { Button } from "@repo/ui/components/button";
import { Progress } from "@repo/ui/components/progress";
import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { createJourneyReference, trackGenerationJourney } from "@shared/lib/generation-journey";
import { saasGrowthFunnel } from "@shared/lib/growth-analytics";
import { orpcClient } from "@shared/lib/orpc-client";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useEffect, useState } from "react";

import { WallpaperButton } from "../../../christmas/components/WallpaperButton";
import { WallpaperResultPublisher } from "../../../christmas/lib/wallpaper-result-context";
import { ColoringPageLink } from "../../../coloring/components/ColoringPageLink";
import { SharePhotoStyle } from "../../../landing/components/SharePhotoStyle";
import type { LandingPromptSelectedDetail } from "../../../landing/lib/prompt-selection";
import { matchPublicPhotoStyle } from "../../../landing/lib/quick-start-ideas";
import { ANIMAL_PATH } from "../../../portrait-trends/lib/paths";
import { useJob } from "../../hooks/use-job";
import { useResultVisibility } from "../../hooks/use-result-visibility";
import { isEditorProductKey, type EditorProductKey } from "../../lib/editor-recovery";
import { requestPrivateDownload } from "../../lib/editor-result";
import { isPublicImageSkuKey } from "../../lib/image-sku-selection";
import {
	getJobPresentation,
	hasUnsettledJobCredits,
	isJobAccessDenied,
} from "../../lib/job-status";
import { useToolPrompt } from "../../lib/tool-prompt-context";
import { imageToolReturnHref } from "../../lib/tool-return-path";
import { GenerationDurationEstimate } from "../GenerationDurationEstimate";
import { GenerationFailureNotice } from "../GenerationFailureNotice";
import { GenerationQueueNotice } from "../GenerationQueueNotice";
import { ImagePrintButton } from "../ImagePrintButton";
import { ModerationNotice } from "../ModerationNotice";
import { ResultVersionActions } from "../ResultVersionActions";
import { RetryGenerationButton } from "../RetryGenerationButton";
import { InlineOutputPreview } from "./InlineOutputPreview";

export function EditorResultPanel({
	jobId,
	onNew,
	onResultLoad,
	onPhotoAction,
	offerPortraitPack = false,
}: {
	jobId: string | null;
	onNew: () => void;
	onResultLoad?: (image: HTMLImageElement) => void;
	onPhotoAction?: (detail: LandingPromptSelectedDetail) => boolean;
	offerPortraitPack?: boolean;
}) {
	const t = useTranslations("media.status");
	const styles = useTranslations("studio.photoStyles");
	const photoPrompts = useTranslations("home.quickStartPrompts");
	const [pickerUnavailable, setPickerUnavailable] = useState(false);
	const tools = useTranslations("studio.tools");
	const pass = useTranslations("imagePass");
	const toolPrompt = useToolPrompt();
	const allowPrinting = toolPrompt?.allowPrinting ?? false;
	const job = useJob(jobId);
	const [canceling, setCanceling] = useState(false);
	const [cancelError, setCancelError] = useState(false);
	const result = useResultVisibility(jobId, job.data?.assets[0]?.id, onResultLoad, (id) => {
		void trackBrowserGrowthEvent({ name: "result_viewed" }, { dedupeKey: `result-viewed:${id}` });
	});

	useEffect(() => {
		const data = job.data;
		if (!jobId || !data || !isEditorProductKey(data.productKey)) return;
		const latencyMs = Math.max(0, Date.parse(data.updatedAt) - Date.parse(data.createdAt));
		if (data.status === "SUCCEEDED") {
			void saasGrowthFunnel.generationSucceeded(jobId, data.productKey, latencyMs);
		}
		if (data.status === "FAILED") {
			void saasGrowthFunnel.generationFailed(jobId, data.productKey, latencyMs);
		}
	}, [job.data, jobId]);

	if (!jobId) return <EditorEmptyState />;
	if (job.isError && !job.data) {
		if (!job.isEnabled || isJobAccessDenied(job.error)) return <EditorUnavailableState />;
		return (
			<EditorUnavailableState refresh={() => void job.refetch()} refreshing={job.isFetching} />
		);
	}
	if (!job.data) {
		return (
			<div className="min-h-80 p-8 rounded-2xl border" aria-busy="true">
				<p className="text-sm text-muted-foreground">{t("loading")}</p>
			</div>
		);
	}
	if (
		!isEditorProductKey(job.data.productKey) ||
		!job.data.skuKey ||
		!isPublicImageSkuKey(job.data.skuKey) ||
		!isImageAspectRatio(job.data.aspectRatio) ||
		(job.data.input?.kind !== "text-to-image" &&
			job.data.inputAssets.length === 0 &&
			!job.data.inputReferenceState) ||
		!job.data.inputAssets.every((asset) => asset.mimeType.startsWith("image/")) ||
		!job.data.assets.every((asset) => asset.mimeType.startsWith("image/"))
	) {
		return <EditorUnavailableState detailsHref={`/history/${jobId}`} />;
	}

	const presentation = getJobPresentation({
		...job.data,
		hasReadyOutput: job.data.assets.length > 0,
	});
	const productKey = job.data.productKey;
	const source = job.data.inputAssets[0];
	const animalTwin = toolPrompt?.returnPath === ANIMAL_PATH;
	const input = job.data.input;
	const styleId = matchPublicPhotoStyle(input?.prompt, photoPrompts);
	const selection = {
		productKey,
		skuKey: job.data.skuKey,
		aspectRatio: job.data.aspectRatio,
		outputFormat: input?.outputFormat ?? undefined,
		background: input?.background ?? undefined,
		frameCount: input?.frameCount,
		frameDurationMs: input?.frameDurationMs,
	};
	function chooseNewPhoto(prompt: string) {
		const opened = onPhotoAction?.({ prompt, photo: "replace", selection }) ?? false;
		setPickerUnavailable(!opened);
		return opened;
	}
	const retryMatchesPreset =
		!toolPrompt?.presetOnly ||
		(job.data.input?.prompt === toolPrompt.initialPrompt &&
			(!toolPrompt.requireReference ||
				(job.data.input.kind === "image-to-image" && Boolean(job.data.input.sourceAssetId))) &&
			(!toolPrompt.lockAspectRatio || job.data.aspectRatio === toolPrompt.initialAspectRatio) &&
			(!toolPrompt.rasterOnly ||
				(job.data.input.outputFormat !== "svg" && job.data.input.outputFormat !== "gif")));
	const output = job.data.assets[0];
	const hasPreview = presentation.stage === "ready" && Boolean(output);
	const charges = job.data.failureCode !== PROVIDER_POLICY_REJECTED_BILLING_PENDING && (
		<p className="mt-4 text-sm text-muted-foreground">
			{job.data.fundingSource === "IMAGE_PASS" ? pass("fundingPolicy") : creditSummary(t, job.data)}
		</p>
	);
	const reusableRasterOutput = Boolean(
		output && ["image/png", "image/jpeg", "image/webp"].includes(output.mimeType),
	);

	async function cancel() {
		if (!jobId) return;
		setCancelError(false);
		setCanceling(true);
		try {
			await orpcClient.media.cancelGeneration({ jobId });
			await job.refetch();
		} catch {
			setCancelError(true);
		} finally {
			setCanceling(false);
		}
	}

	return (
		<section
			className="min-h-80 border-slate-200 p-5 shadow-sm md:p-6 rounded-2xl border bg-background text-foreground"
			aria-live="polite"
		>
			<div className="gap-3 flex flex-wrap items-center justify-between">
				<Badge status="info">{t(`stages.${presentation.stage}`)}</Badge>
				{!hasPreview && (
					<span className="text-xs break-all text-muted-foreground">{job.data.id}</span>
				)}
			</div>
			<h2 className={hasPreview ? "mt-2 text-2xl font-medium" : "mt-6 text-2xl font-medium"}>
				{job.data.input?.kind === "text-to-image" && presentation.stage === "ready"
					? t("generatedReady")
					: t(`headings.${presentation.stage}`)}
			</h2>
			{job.data.queueWait && <GenerationQueueNotice wait={job.data.queueWait} />}
			{(job.data.status === "PROVIDER_PENDING" || job.data.status === "PROVIDER_RUNNING") && (
				<GenerationDurationEstimate
					key={job.data.id}
					productKey={productKey}
					skuKey={job.data.skuKey}
					className="mt-3"
				/>
			)}
			{presentation.progress !== null && (
				<div className="mt-6">
					<Progress
						value={presentation.progress}
						aria-label={t("progress", { progress: presentation.progress })}
					/>
					<p className="mt-2 text-sm text-right tabular-nums">{presentation.progress}%</p>
				</div>
			)}
			{!hasPreview && charges}
			<ModerationNotice
				job={job.data}
				offerPortraitPack={offerPortraitPack}
				onStartPortrait={
					onPhotoAction ? () => chooseNewPhoto(photoPrompts("magazinePortrait")) : undefined
				}
			/>
			<GenerationFailureNotice job={job.data} />
			{presentation.stage === "ready" && output && (
				<WallpaperResultPublisher
					key={`${jobId}:${output.id}`}
					assetId={output.id}
					jobId={jobId!}
					expiresAt={output.visibleUntil}
					prompt={job.data.input?.prompt}
					aspectRatio={job.data.aspectRatio}
				/>
			)}
			{presentation.stage === "ready" && output && (
				<div className="mt-3">
					<InlineOutputPreview
						key={`${jobId}:${output.id}:${output.contentVersion}`}
						jobId={jobId}
						asset={output}
						source={source}
						productKey={productKey}
						refresh={job.refetch}
						outputRef={result.previewRef}
						onOutputLoaded={result.loaded}
					/>
				</div>
			)}
			{job.data.status === "SUCCEEDED" && !output && (
				<Alert className="mt-5" variant="error">
					<AlertDescription>{t("comparisonUnavailable")}</AlertDescription>
				</Alert>
			)}
			{cancelError && (
				<Alert className="mt-5" variant="error">
					<AlertDescription>{t("cancelUnavailable")}</AlertDescription>
				</Alert>
			)}
			<div className="mt-4 gap-2 flex flex-wrap">
				{presentation.stage === "ready" && output && (
					<DownloadButton assetId={output.id} jobId={jobId!} productKey={productKey} />
				)}
				{["SUCCEEDED", "FINALIZING"].includes(job.data.status) &&
					output &&
					reusableRasterOutput && (
						<Button
							variant="secondary"
							className="min-h-11 h-auto"
							data-test="continue-image-edit"
							render={(props) => (
								<a
									{...props}
									onClick={() => {
										void saasGrowthFunnel.editAgainStarted(jobId, productKey);
										void trackGenerationJourney(
											{
												stage: "refine_started",
												actionRef: createJourneyReference(),
												publicModel: productKey,
											},
											{ jobKey: jobId },
										);
									}}
									href={
										animalTwin
											? imageToolReturnHref(
													{ returnPath: ANIMAL_PATH },
													source ? { reuseJob: jobId } : {},
												) + "#image-editor"
											: imageToolReturnHref(toolPrompt?.presetOnly ? toolPrompt : null, {
													asset: output.id,
													[job.data?.input?.kind === "text-to-image" ? "reuseJob" : "parentJob"]:
														jobId,
												})
									}
								>
									{props.children}
								</a>
							)}
						>
							{animalTwin ? (source ? "Try another animal" : "Choose a new photo") : t("editAgain")}
						</Button>
					)}
				{job.data.canRetry && retryMatchesPreset && (
					<RetryGenerationButton
						key={jobId}
						jobId={jobId!}
						credits={job.data.creditsReserved}
						fundingSource={job.data.fundingSource ?? "CREDITS"}
					/>
				)}
				{job.data.canCancel && (
					<Button variant="secondary" loading={canceling} disabled={canceling} onClick={cancel}>
						{t("cancel")}
					</Button>
				)}
				{job.data.status === "SUCCEEDED" && output && onPhotoAction && input?.prompt && (
					<Button
						type="button"
						variant="secondary"
						onClick={() => {
							if (chooseNewPhoto(input.prompt))
								void trackBrowserGrowthEvent({
									name: "next_photo_selected",
									properties: { photoStyle: styleId },
								});
						}}
					>
						{styles("another")}
					</Button>
				)}
				{job.data.status === "SUCCEEDED" && output && styleId && (
					<SharePhotoStyle key={styleId} styleId={styleId} />
				)}
				{pickerUnavailable && (
					<output className="text-sm self-center">{styles("pickerBusy")}</output>
				)}
				{presentation.stage === "ready" && output && reusableRasterOutput && (
					<WallpaperButton
						key={output.id}
						getImageUrl={async () =>
							(
								await orpcClient.media.getAssetAccessUrl({
									assetId: output.id,
									jobId: jobId!,
									disposition: "inline",
								})
							).url
						}
					/>
				)}
				{presentation.stage === "ready" && output && reusableRasterOutput && !allowPrinting && (
					<ColoringPageLink assetId={output.id} />
				)}
				{presentation.stage === "ready" && output && reusableRasterOutput && (
					<Button
						variant="secondary"
						render={(props) => (
							<Link
								{...props}
								href={`/video-templates?asset=${encodeURIComponent(output.id)}`}
								prefetch={false}
							/>
						)}
					>
						{tools("videoTemplateHandoff")}
					</Button>
				)}
				{presentation.stage === "ready" && output && allowPrinting && (
					<ImagePrintButton
						getImageUrl={async () =>
							(
								await orpcClient.media.getAssetAccessUrl({
									assetId: output.id,
									jobId: jobId!,
									disposition: "inline",
								})
							).url
						}
					/>
				)}
				<Button variant="ghost" onClick={onNew}>
					{t("new")}
				</Button>
				<Button
					variant="ghost"
					render={(props) => <Link {...props} prefetch={false} href={`/history/${jobId}`} />}
				>
					{t("details")}
				</Button>
			</div>
			{hasPreview && charges}
			{result.seen &&
				presentation.stage === "ready" &&
				output &&
				(onPhotoAction && reusableRasterOutput ? (
					<ResultVersionActions
						key={output.id}
						assetId={output.id}
						jobId={jobId}
						input={selection}
						textResult={input?.kind === "text-to-image"}
					/>
				) : (
					<ResultPurchaseGuide key={jobId} />
				))}
		</section>
	);
}

function isImageAspectRatio(value: string | null | undefined): value is ImageAspectRatio {
	return Boolean(value && IMAGE_ASPECT_RATIOS.includes(value as ImageAspectRatio));
}

function EditorUnavailableState({
	detailsHref,
	refresh,
	refreshing,
}: {
	detailsHref?: string;
	refresh?: () => void;
	refreshing?: boolean;
}) {
	const t = useTranslations("media.status");
	return (
		<section className="min-h-80 p-6 md:p-8 flex flex-col items-center justify-center rounded-2xl border border-dashed text-center">
			<h2 className="font-medium text-xl">{t(refresh ? "statusFailed" : "unavailableTitle")}</h2>
			<p className="mt-2 max-w-sm text-sm text-muted-foreground">
				{t(refresh ? "refreshExplanation" : "unavailableDescription")}
			</p>
			{refresh && (
				<Button
					type="button"
					className="mt-4 min-h-11 h-auto"
					onClick={refresh}
					loading={refreshing}
				>
					{t("refreshStatus")}
				</Button>
			)}
			{detailsHref && (
				<Button
					className="mt-5"
					variant="ghost"
					render={(props) => <Link {...props} prefetch={false} href={detailsHref} />}
				>
					{t("details")}
				</Button>
			)}
		</section>
	);
}

function EditorEmptyState() {
	const t = useTranslations("media.status");
	return (
		<div className="min-h-80 border-violet-200 bg-violet-50/30 p-6 md:p-8 flex flex-col items-center justify-center rounded-2xl border border-dashed text-center">
			<div className="mb-5 gap-2 grid grid-cols-2" aria-hidden="true">
				<div className="size-20 rounded-xl bg-gradient-to-br from-muted to-muted/40" />
				<div className="size-20 rounded-xl bg-gradient-to-br from-primary/20 to-primary/5" />
			</div>
			<h2 className="font-medium text-xl">{t("emptyTitle")}</h2>
			<p className="mt-2 max-w-sm text-sm text-muted-foreground">{t("emptyDescription")}</p>
		</div>
	);
}

function DownloadButton({
	assetId,
	jobId,
	productKey,
}: {
	assetId: string;
	jobId: string;
	productKey: EditorProductKey;
}) {
	const t = useTranslations("media.status");
	const [downloading, setDownloading] = useState(false);
	const [downloadError, setDownloadError] = useState(false);
	async function download() {
		setDownloadError(false);
		setDownloading(true);
		try {
			const downloaded = await requestPrivateDownload(assetId, {
				getAccessUrl: (requestedAssetId) =>
					orpcClient.media.getAssetAccessUrl({
						assetId: requestedAssetId,
						jobId,
						disposition: "attachment",
					}),
				navigate: (url) => {
					void saasGrowthFunnel.resultDownloaded(assetId, productKey);
					window.location.assign(url);
				},
			});
			setDownloadError(!downloaded);
		} finally {
			setDownloading(false);
		}
	}
	return (
		<>
			<Button
				type="button"
				variant="primary"
				className="min-h-11 h-auto"
				loading={downloading}
				disabled={downloading}
				onClick={download}
			>
				{t("download")}
			</Button>
			{downloadError && (
				<span className="text-sm text-destructive" role="alert">
					{t("downloadUnavailable")}
				</span>
			)}
		</>
	);
}

function creditSummary(
	t: ReturnType<typeof useTranslations>,
	job: {
		status: string;
		creditsReserved: string;
		creditsCharged: string;
		creditsReleased: string;
		assets: readonly unknown[];
	},
) {
	if (hasUnsettledJobCredits(job)) {
		if ((job.status === "FINALIZING" || job.status === "SUCCEEDED") && job.assets.length > 0)
			return t("creditSummaryFinalizing", { reserved: job.creditsReserved });
		return t("creditSummaryReserved", { reserved: job.creditsReserved });
	}
	if (job.status === "SUCCEEDED" || (job.status === "FAILED" && job.creditsCharged !== "0")) {
		return t("creditSummarySucceeded", {
			charged: job.creditsCharged,
			released: job.creditsReleased,
		});
	}
	if (job.status === "FAILED" || job.status === "CANCELED") {
		return t("creditSummaryReturned", {
			reserved: job.creditsReserved,
			released: job.creditsReleased,
		});
	}
	return t("creditSummaryReserved", { reserved: job.creditsReserved });
}
