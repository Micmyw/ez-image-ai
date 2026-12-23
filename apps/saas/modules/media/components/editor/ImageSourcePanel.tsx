"use client";

import { SubscriptionCompensationDialog } from "@payments/components/SubscriptionCompensation";
import { Button } from "@repo/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { FolderOpenIcon, XIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { type RefObject, useCallback, useContext, useEffect, useRef, useState } from "react";

import type {
	MediaUploadItem,
	MediaUploadStatus,
	PendingUpload,
} from "../../hooks/use-media-upload";
import { usePageVisible } from "../../hooks/use-page-visible";
import { useTemporaryReferenceStatus } from "../../hooks/use-temporary-reference-status";
import { getModerationErrorReason } from "../../lib/editor-error";
import {
	isTerminalReferenceStatusError,
	temporaryReferenceReviewPresentation,
} from "../../lib/temporary-reference-review";
import type { TemporaryReferenceReceipt } from "../../lib/temporary-reference-upload";
import { ContentSafetyNotice } from "../ContentSafetyNotice";
import { MediaUploader, type PhotoPicker } from "../MediaUploader";
import { LocalReferencePreview } from "./local-reference-preview";
import { privateAssetPreviewOptions } from "./use-private-asset-preview";

interface LocalPreview {
	ownerId: string | null;
	file: File;
	url: string;
	assetId: string | null;
	selectionSourceId: string;
	status: MediaUploadStatus;
}

const uploadStatusLabels = {
	uploading: "uploading",
	paused: "paused",
	error: "uploadFailed",
	uploaded: "checking",
} as const;

export function ImageSourcePanel({
	pickerRef,
	slot,
	hideLibrary = false,
	onLocalFileChange,
	onSecondFile,
	jobId,
	onStartPortrait,
	ownerId = null,
	active = true,
	sourceAssetId,
	temporaryReference,
	initialReferenceFile,
	onChange,
	onReadyChange,
	onPendingChange,
	onPhotoSelected,
	maximumImageBytes,
	compact = false,
	label,
	uploadLabel,
	presentation = "default",
}: {
	pickerRef?: RefObject<PhotoPicker | null>;
	slot?: "primary" | "secondary";
	hideLibrary?: boolean;
	onLocalFileChange?: (file: File | null) => void;
	onSecondFile?: (file: File) => void;
	jobId?: string | null;
	onStartPortrait?: () => void;
	ownerId?: string | null;
	active?: boolean;
	sourceAssetId: string;
	temporaryReference?: TemporaryReferenceReceipt;
	initialReferenceFile?: File;
	onChange: (assetId: string, reference?: TemporaryReferenceReceipt, request?: AbortSignal) => void;
	onReadyChange: (ready: boolean) => void;
	onPendingChange?: (pending: PendingUpload) => void;
	onPhotoSelected?: () => void;
	maximumImageBytes?: number;
	compact?: boolean;
	label?: string;
	uploadLabel?: string;
	presentation?: "default" | "composer";
}) {
	const t = useTranslations("media.editor.source");
	const safety = useTranslations("media.safety");
	const composer = useTranslations("studio.composer");
	const slotLabel =
		slot === "primary" ? "Main photo" : slot === "secondary" ? "Reference image" : undefined;
	const [, sharePreview] = useContext(LocalReferencePreview);
	const visible = usePageVisible();
	const [pending, setPending] = useState(false);
	const [referenceExpired, setReferenceExpired] = useState(false);
	useEffect(() => {
		setReferenceExpired(false);
		if (!temporaryReference) return;
		const delay = Date.parse(temporaryReference.expiresAt) - Date.now();
		if (delay <= 0) {
			setReferenceExpired(true);
			return;
		}
		const timer = setTimeout(() => setReferenceExpired(true), delay);
		return () => clearTimeout(timer);
	}, [temporaryReference]);
	const [uploadRevision, setUploadRevision] = useState(0);
	const [localPreview, setLocalPreview] = useState<LocalPreview | null>(null);
	const localPreviewRef = useRef<LocalPreview | null>(null);
	const updateLocalPreview = useCallback((next: LocalPreview | null) => {
		const previous = localPreviewRef.current;
		if (previous && previous.url !== next?.url) URL.revokeObjectURL(previous.url);
		localPreviewRef.current = next;
		setLocalPreview(next);
	}, []);
	useEffect(
		() => () => {
			if (localPreviewRef.current) URL.revokeObjectURL(localPreviewRef.current.url);
		},
		[],
	);
	const updateUpload = useCallback(
		(item: MediaUploadItem | null) => {
			const current = localPreviewRef.current;
			if (!item) {
				// Completing the upload remounts the uploader; retain the panel-owned
				// preview while the server verifies the newly assigned asset ID.
				if (current && !current.assetId) updateLocalPreview(null);
				return;
			}
			// Header limits and orientation normalization must finish before a browser preview decodes it.
			if (!item.preparedFile) return;
			updateLocalPreview({
				ownerId,
				file: item.preparedFile,
				url:
					current?.file === item.preparedFile
						? current.url
						: URL.createObjectURL(item.preparedFile),
				assetId: item.reference?.assetId ?? null,
				selectionSourceId: sourceAssetId,
				status: item.status,
			});
			if (item.reference) onChange(item.reference.assetId, item.reference, item.request);
		},
		[onChange, ownerId, sourceAssetId, updateLocalPreview],
	);
	useEffect(() => {
		const current = localPreviewRef.current;
		if (
			current &&
			(current.ownerId !== ownerId ||
				sourceAssetId !== (current.assetId ?? current.selectionSourceId))
		) {
			updateLocalPreview(null);
		}
	}, [ownerId, sourceAssetId, updateLocalPreview]);
	const updatePending = useCallback(
		(next: PendingUpload) => {
			setPending(Boolean(next));
			onPendingChange?.(next);
		},
		[onPendingChange],
	);
	const removeSource = useCallback(() => {
		updateLocalPreview(null);
		setUploadRevision((revision) => revision + 1);
		updatePending(null);
		onReadyChange(false);
		onChange("");
	}, [onChange, onReadyChange, updateLocalPreview, updatePending]);
	const currentLocalPreview =
		localPreview &&
		localPreview.ownerId === ownerId &&
		sourceAssetId === (localPreview.assetId ?? localPreview.selectionSourceId)
			? localPreview
			: null;
	const currentTemporaryReference =
		temporaryReference?.assetId === sourceAssetId ? temporaryReference : undefined;
	const temporaryStatus = useTemporaryReferenceStatus({
		ownerId,
		// Two-image admission needs a signed decision for each current asset. A
		// previous job's primary status must not suppress polling for either slot.
		jobId: slot ? undefined : jobId,
		reference: currentTemporaryReference,
		enabled: active && visible && !referenceExpired && !pending,
	});
	const temporaryPresentation = temporaryReferenceReviewPresentation(
		temporaryStatus.data,
		temporaryStatus.error,
		!slot && temporaryStatus.readyInJob,
	);
	const serverPreviewEnabled =
		Boolean(ownerId) &&
		!temporaryReference &&
		Boolean(sourceAssetId) &&
		(!currentLocalPreview || currentLocalPreview.assetId === sourceAssetId);
	const preview = useQuery({
		...privateAssetPreviewOptions(sourceAssetId, ownerId),
		enabled: active && visible && serverPreviewEnabled,
		retry: false,
		refetchInterval: (query) =>
			active &&
			visible &&
			serverPreviewEnabled &&
			(!query.state.data || Boolean(query.state.error)) &&
			!terminalSafetyMessage(query.state.error)
				? query.state.errorUpdateCount > 3
					? 10_000
					: 2_000
				: false,
	});
	// Selecting a replacement leaves the previous receipt in the form until
	// upload succeeds. Only the newly prepared file may replace a blocked preview.
	const replacing = pending && currentLocalPreview?.assetId === null;
	const safetyMessage = currentTemporaryReference
		? temporaryPresentation.safetyMessage
		: serverPreviewEnabled
			? terminalSafetyMessage(preview.error)
			: null;
	const readablePreview = !serverPreviewEnabled || preview.isError ? undefined : preview.data;
	const canSubmitTemporary = slot
		? Boolean(ownerId && !temporaryStatus.error && temporaryStatus.data?.status === "APPROVED")
		: temporaryPresentation.canSubmit;
	const ready = Boolean(
		sourceAssetId &&
		(readablePreview || (currentTemporaryReference && !referenceExpired && canSubmitTemporary)) &&
		!pending,
	);
	const previewUrl = replacing
		? currentLocalPreview.url
		: safetyMessage || referenceExpired || pending
			? undefined
			: (currentLocalPreview?.url ?? readablePreview?.url);
	const uploadedUrl =
		ready && currentTemporaryReference && currentLocalPreview?.assetId === sourceAssetId
			? currentLocalPreview.url
			: undefined;
	useEffect(() => {
		if (slot === "secondary" || !ownerId || !uploadedUrl) return;
		sharePreview({ ownerId, assetId: sourceAssetId, url: uploadedUrl });
		return () => sharePreview(null);
	}, [ownerId, sourceAssetId, uploadedUrl, sharePreview, slot]);
	// Only the second slot can provide a normalized file to the local color sampler.
	const localFile =
		currentLocalPreview && (!safetyMessage || replacing) && !referenceExpired
			? currentLocalPreview.file
			: null;
	useEffect(() => {
		if (slot !== "secondary") return;
		onLocalFileChange?.(localFile);
	}, [localFile, onLocalFileChange, slot]);
	const status = replacing
		? uploadStatusLabels[currentLocalPreview.status]
		: referenceExpired
			? "expired"
			: safetyMessage
				? "unavailable"
				: currentTemporaryReference && !pending
					? temporaryPresentation.status
					: ready
						? "ready"
						: currentLocalPreview
							? uploadStatusLabels[currentLocalPreview.status]
							: "checking";

	useEffect(() => {
		onReadyChange(ready);
	}, [onReadyChange, ready, sourceAssetId]);

	const placeholder =
		currentTemporaryReference || referenceExpired || safetyMessage ? status : "preparing";
	function statusText(key: typeof status | "preparing") {
		if (slotLabel) {
			if (key === "ready") return `${slotLabel} ready`;
			if (key === "checking") return `Checking ${slotLabel.toLowerCase()}…`;
			if (key === "uploadedForGeneration")
				return "Safety review unavailable. Remove this image and try uploading it again later.";
			if (key === "reviewStatusUnavailable")
				return "Waiting for the safety review. Retry the upload if this persists.";
		}
		return t(key);
	}
	function replaceSource() {
		if (!pickerRef?.current?.open()) removeSource();
	}

	const source = (
		<div
			data-source-slot={slot}
			data-source-state={sourceAssetId || currentLocalPreview ? "selected" : "empty"}
			className={
				compact
					? "studio-source min-w-0 space-y-2"
					: "space-y-3 border-slate-200 bg-slate-50/60 p-4 rounded-xl border"
			}
		>
			<div className="composer-reference-actions gap-3 flex flex-wrap items-center justify-between">
				<h2 className={compact ? "sr-only" : "font-medium text-sm"}>
					{label ?? slotLabel ?? t("title")}
				</h2>
				{!hideLibrary && slot !== "secondary" && (
					<Button
						type="button"
						size="sm"
						variant="ghost"
						render={(props) => <Link {...props} prefetch={false} href="/assets" />}
					>
						{presentation === "composer" ? (
							<>
								<FolderOpenIcon className="size-3.5 shrink-0" aria-hidden />
								{composer("fromAssets")}
							</>
						) : (
							t("chooseLibrary")
						)}
					</Button>
				)}
			</div>
			{(sourceAssetId || currentLocalPreview) && (
				<div
					data-reference-preview=""
					className={
						compact
							? "space-y-2"
							: "gap-3 border-violet-200 bg-white p-3 sm:grid-cols-[7rem_1fr] grid items-center rounded-xl border"
					}
				>
					<div className="composer-reference-image aspect-square overflow-hidden rounded-lg bg-muted">
						{previewUrl ? (
							<img
								data-clarity-mask="true"
								src={previewUrl}
								alt={slotLabel ?? t("selectedAlt")}
								className="size-full object-contain"
							/>
						) : (
							<div
								className="p-3 text-xs flex size-full items-center justify-center text-center text-muted-foreground"
								aria-live="polite"
							>
								{statusText(placeholder)}
							</div>
						)}
					</div>
					<div className="composer-reference-status">
						{(!compact || previewUrl || placeholder !== status) && (
							<p
								className={compact ? "text-xs text-muted-foreground" : "font-medium text-sm"}
								aria-live="polite"
							>
								{statusText(status)}
							</p>
						)}
						{!compact && <p className="mt-1 text-xs text-muted-foreground">{t("private")}</p>}
						{(!slot || !pending) && (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								className={presentation === "composer" ? "composer-remove-reference" : "mt-2"}
								onClick={removeSource}
								aria-label={slotLabel ? `Remove ${slotLabel.toLowerCase()}` : t("remove")}
							>
								{presentation === "composer" ? <XIcon size={14} aria-hidden="true" /> : t("remove")}
							</Button>
						)}
					</div>
				</div>
			)}
			<SubscriptionCompensationDialog
				ownerId={ownerId}
				assetId={sourceAssetId}
				enabled={
					active &&
					!pending &&
					!isTerminalReferenceStatusError(
						currentTemporaryReference ? temporaryStatus.error : preview.error,
					) &&
					safetyMessage === "safetyUnavailable"
				}
			/>
			<div hidden={compact && Boolean(sourceAssetId) && !pending}>
				<MediaUploader
					pickerRef={pickerRef}
					initialReferenceFile={
						!sourceAssetId && uploadRevision === 0 ? initialReferenceFile : undefined
					}
					key={`${ownerId}:${sourceAssetId || "new-reference"}:${uploadRevision}`}
					compact={compact}
					presentation={presentation}
					uploadLabel={uploadLabel}
					slotLabel={slotLabel}
					onSecondFile={slot === "primary" ? onSecondFile : undefined}
					onPhotoSelected={onPhotoSelected}
					onDiscardLocalFile={
						(slot || onPhotoSelected || initialReferenceFile) && !sourceAssetId
							? removeSource
							: undefined
					}
					maximumImageBytes={maximumImageBytes}
					onChange={updateUpload}
					onPendingChange={updatePending}
				/>
			</div>
		</div>
	);
	if (!sourceAssetId || !safetyMessage || pending) return source;
	// A sibling spans the whole prompt grid. The thumbnail column is only
	// 80px on phones. A failed job already shows the full reason and billing.
	return (
		<>
			{source}
			{temporaryStatus.blockedInJob ? (
				<Button type="button" className="min-h-11 col-span-full h-auto" onClick={replaceSource}>
					{safety("replaceImage")}
				</Button>
			) : (
				<ContentSafetyNotice
					className="col-span-full"
					stage="input"
					outcome={safetyMessage === "blocked" ? "blocked" : "unavailable"}
					offerPortraitPack={active}
					reason={
						currentTemporaryReference
							? temporaryPresentation.moderationReason
							: getModerationErrorReason(preview.error)
					}
					billing="beforeGeneration"
					onRevise={replaceSource}
					onStartPortrait={onStartPortrait}
				/>
			)}
		</>
	);
}

function terminalSafetyMessage(error: unknown): "blocked" | "safetyUnavailable" | null {
	const message = error instanceof Error ? error.message : "";
	if (message.includes("ASSET_CONTENT_NOT_ALLOWED")) return "blocked";
	if (
		message.includes("ASSET_SAFETY_UNAVAILABLE") ||
		message.includes("NOT_FOUND") ||
		isTerminalReferenceStatusError(error)
	)
		return "safetyUnavailable";
	return null;
}
