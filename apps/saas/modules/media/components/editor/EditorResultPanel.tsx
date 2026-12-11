"use client";

import { ResultPurchaseGuide } from "@payments/components/ResultPurchaseGuide";
import { IMAGE_ASPECT_RATIOS, type ImageAspectRatio } from "@repo/config/client";
import { Alert, AlertDescription } from "@repo/ui/components/alert";
import { Badge } from "@repo/ui/components/badge";
import { Button } from "@repo/ui/components/button";
import { Progress } from "@repo/ui/components/progress";
import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import {
	createJourneyReference,
	trackGenerationJourney,
	trackJourneyResultVisible,
} from "@shared/lib/generation-journey";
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
import { useJob } from "../../hooks/use-job";
import { isEditorProductKey, type EditorProductKey } from "../../lib/editor-recovery";
import { getSignedComparisonState, requestPrivateDownload } from "../../lib/editor-result";
import { isPublicImageSkuKey } from "../../lib/image-sku-selection";
import { getJobPresentation, hasUnsettledJobCredits } from "../../lib/job-status";
import { recordOutputLoaded } from "../../lib/preview-timing";
import { useToolPrompt } from "../../lib/tool-prompt-context";
import { imageToolReturnHref } from "../../lib/tool-return-path";
import { GenerationDurationEstimate } from "../GenerationDurationEstimate";
import { GenerationFailureNotice } from "../GenerationFailureNotice";
import { GenerationQueueNotice } from "../GenerationQueueNotice";
import { ImagePrintButton } from "../ImagePrintButton";
import { ModerationNotice } from "../ModerationNotice";
import { ResultVersionActions } from "../ResultVersionActions";
import { RetryGenerationButton } from "../RetryGenerationButton";
import { BeforeAfterSlider } from "./BeforeAfterSlider";
import { InlineOutputPreview } from "./InlineOutputPreview";
import { usePrivateAssetPreview } from "./use-private-asset-preview";

export function EditorResultPanel({
	jobId,
	onNew,
	onPhotoAction,
	offerPortraitPack = false,
}: {
	jobId: string | null;
	onNew: () => void;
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
	const [loadedOutput, setLoadedOutput] = useState<{ jobId: string; image: HTMLImageElement }>();
	const [seenJob, setSeenJob] = useState<string>();
	useEffect(() => {
		if (
			!loadedOutput ||
			loadedOutput.jobId !== jobId ||
			typeof IntersectionObserver === "undefined"
		)
			return;
		let visible = false;
		let recorded = false;
		const record = () => {
			if (
				recorded ||
				!visible ||
				document.visibilityState !== "visible" ||
				!loadedOutput.image.isConnected ||
				!loadedOutput.image.naturalWidth ||
				typeof loadedOutput.image.checkVisibility !== "function" ||
				!loadedOutput.image.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
			)
				return;
			recorded = true;
			setSeenJob(loadedOutput.jobId);
			void trackJourneyResultVisible(loadedOutput.jobId);
			void trackBrowserGrowthEvent(
				{ name: "result_viewed" },
				{ dedupeKey: `result-viewed:${loadedOutput.jobId}` },
			);
		};
		const observer = new IntersectionObserver(([entry]) => {
			visible = Boolean(entry?.isIntersecting);
			record();
		});
		observer.observe(loadedOutput.image);
		document.addEventListener("visibilitychange", record);
		return () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", record);
		};
	}, [loadedOutput, jobId]);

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
	if (job.isError && !job.data) return <EditorUnavailableState />;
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
	const reusableRasterOutput = Boolean(
		output && ["image/png", "image/jpeg", "image/webp"].includes(output.mimeType),
	);
	// Older cached responses can omit preview even though the current API always supplies it.
	const hasInlinePreview = Boolean(output && output.preview !== undefined);
	const onOutputLoaded = (image: HTMLImageElement) =>
		setLoadedOutput((previous) =>
			previous?.jobId === jobId && previous.image === image ? previous : { jobId, image },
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
				<span className="text-xs text-muted-foreground">{job.data.id}</span>
			</div>
			<h2 className="mt-6 text-2xl font-medium">
				{job.data.input?.kind === "text-to-image" && presentation.stage === "ready"
					? t("generatedReady")
					: t(`headings.${presentation.stage}`)}
			</h2>
			{job.data.queueWait && <GenerationQueueNotice wait={job.data.queueWait} />}
			<GenerationDurationEstimate
				productKey={productKey}
				skuKey={job.data.skuKey}
				active={!job.data.queueWait && !presentation.terminal && presentation.stage !== "ready"}
				className="mt-3"
			/>
			{presentation.progress !== null && (
				<div className="mt-6">
					<Progress
						value={presentation.progress}
						aria-label={t("progress", { progress: presentation.progress })}
					/>
					<p className="mt-2 text-sm text-right tabular-nums">{presentation.progress}%</p>
				</div>
			)}
			<p className="mt-5 p-3 text-sm rounded-xl bg-muted/40">
				{job.data.fundingSource === "IMAGE_PASS"
					? pass("fundingPolicy")
					: creditSummary(t, job.data)}
			</p>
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
			{presentation.stage === "ready" && output && hasInlinePreview && (
				<div className="mt-6">
					<InlineOutputPreview
						key={`${jobId}:${output.id}:${output.contentVersion}`}
						jobId={jobId}
						asset={output}
						sourceId={source?.id}
						productKey={productKey}
						refresh={job.refetch}
						onOutputLoaded={onOutputLoaded}
					/>
				</div>
			)}
			{presentation.stage === "ready" && source && output && !hasInlinePreview && (
				<div className="mt-6">
					<SignedComparison
						jobId={jobId}
						inputAssetId={source.id}
						outputAssetId={output.id}
						onOutputLoaded={onOutputLoaded}
						productKey={productKey}
					/>
				</div>
			)}
			{presentation.stage === "ready" && !source && output && !hasInlinePreview && (
				<div className="mt-6">
					<SignedOutput jobId={jobId} assetId={output.id} onOutputLoaded={onOutputLoaded} />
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
			<div className="mt-6 gap-2 flex flex-wrap">
				{["SUCCEEDED", "FINALIZING"].includes(job.data.status) &&
					output &&
					reusableRasterOutput && (
						<Button
							variant="primary"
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
									href={imageToolReturnHref(toolPrompt?.presetOnly ? toolPrompt : null, {
										asset: output.id,
										[job.data?.input?.kind === "text-to-image" ? "reuseJob" : "parentJob"]: jobId,
									})}
								>
									{props.children}
								</a>
							)}
						>
							{t("editAgain")}
						</Button>
					)}
				{job.data.canRetry && retryMatchesPreset && (
					<RetryGenerationButton
						key={jobId}
						jobId={jobId!}
						fundingSource={job.data.fundingSource ?? "CREDITS"}
					/>
				)}
				{job.data.canCancel && (
					<Button variant="secondary" loading={canceling} disabled={canceling} onClick={cancel}>
						{t("cancel")}
					</Button>
				)}
				{presentation.stage === "ready" && output && (
					<DownloadButton assetId={output.id} jobId={jobId!} productKey={productKey} />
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
				<Button variant="ghost" render={(props) => <Link {...props} href={`/history/${jobId}`} />}>
					{t("details")}
				</Button>
			</div>
			{seenJob === jobId &&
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

function EditorUnavailableState({ detailsHref }: { detailsHref?: string }) {
	const t = useTranslations("media.status");
	return (
		<section className="min-h-80 p-6 md:p-8 flex flex-col items-center justify-center rounded-2xl border border-dashed text-center">
			<h2 className="font-medium text-xl">{t("unavailableTitle")}</h2>
			<p className="mt-2 max-w-sm text-sm text-muted-foreground">{t("unavailableDescription")}</p>
			{detailsHref && (
				<Button
					className="mt-5"
					variant="ghost"
					render={(props) => <Link {...props} href={detailsHref} />}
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

function SignedOutput({
	jobId,
	assetId,
	onOutputLoaded,
}: {
	jobId: string;
	assetId: string;
	onOutputLoaded: (image: HTMLImageElement) => void;
}) {
	const t = useTranslations("media.status");
	const output = usePrivateAssetPreview(assetId);
	if (output.isError)
		return (
			<Alert variant="error">
				<AlertDescription>{t("comparisonUnavailable")}</AlertDescription>
			</Alert>
		);
	if (!output.data) return <p aria-busy="true">{t("loading")}</p>;
	return (
		<img
			data-clarity-mask="true"
			src={output.data.url}
			alt={t("generatedAlt")}
			onLoad={(event) => {
				recordOutputLoaded(jobId, assetId, event.currentTarget);
				onOutputLoaded(event.currentTarget);
			}}
			className="mx-auto max-h-[42rem] w-full rounded-xl object-contain"
		/>
	);
}

function SignedComparison({
	jobId,
	inputAssetId,
	outputAssetId,
	productKey,
	onOutputLoaded,
}: {
	jobId: string;
	inputAssetId: string;
	outputAssetId: string;
	productKey: EditorProductKey;
	onOutputLoaded: (image: HTMLImageElement) => void;
}) {
	const t = useTranslations("media.status");
	const input = usePrivateAssetPreview(inputAssetId);
	const output = usePrivateAssetPreview(outputAssetId);
	const state = getSignedComparisonState(input, output);
	if (state === "unavailable") {
		return (
			<Alert variant="error">
				<AlertDescription>{t("comparisonUnavailable")}</AlertDescription>
			</Alert>
		);
	}
	if (state === "loading" || !output.data) {
		return (
			<p className="p-5 text-sm rounded-xl border text-muted-foreground">{t("compare.loading")}</p>
		);
	}
	return (
		<BeforeAfterSlider
			onOutputLoad={(event) => {
				recordOutputLoaded(jobId, outputAssetId, event.currentTarget);
				onOutputLoaded(event.currentTarget);
			}}
			beforeUrl={input.data?.url}
			afterUrl={output.data.url}
			beforeAlt={t("compare.beforeAlt")}
			afterAlt={t("compare.afterAlt")}
			outputOnlyAlt={t("generatedAlt")}
			controlLabel={t("compare.control")}
			sideBySideLabel={t("compare.sideBySide")}
			sliderLabel={t("compare.slider")}
			enlargeOriginalLabel={t("compare.enlargeOriginal")}
			enlargeResultLabel={t("compare.enlargeResult")}
			closeLabel={t("compare.close")}
			showOriginalLabel={t("compare.showOriginal")}
			showResultLabel={t("compare.showResult")}
			beforeLabel={t("compare.before")}
			afterLabel={t("compare.after")}
			onCompared={() => void saasGrowthFunnel.resultCompared(outputAssetId, productKey)}
		/>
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
			<Button variant="secondary" loading={downloading} disabled={downloading} onClick={download}>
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
