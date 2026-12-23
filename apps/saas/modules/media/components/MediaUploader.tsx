"use client";

import { getPublicConfig } from "@repo/config/client";
import { Button } from "@repo/ui/components/button";
import { PlusIcon, UploadCloudIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import {
	type ClipboardEvent,
	type Ref,
	useCallback,
	useEffect,
	useImperativeHandle,
	useRef,
	useState,
} from "react";
import { useDropzone } from "react-dropzone";

import {
	type MediaUploadItem,
	type PendingUpload,
	useMediaUpload,
} from "../hooks/use-media-upload";
import { IMAGE_UPLOAD_ACCEPT, imageSelectionError } from "../lib/image-upload-formats";

const publicProductConfig = getPublicConfig();

export function filterEzPicImageFiles(
	files: File[],
	maximumImageBytes = publicProductConfig.uploadLimits.imageBytes,
): File[] {
	const limit = Math.min(maximumImageBytes, publicProductConfig.uploadLimits.imageBytes);
	return files.filter((file) => !imageSelectionError(file, limit));
}

export interface PhotoPicker {
	open: (afterSelection?: () => void) => boolean;
	selectFile?: (file: File) => void;
}

export interface MediaUploaderProps {
	pickerRef?: Ref<PhotoPicker>;
	onChange: (item: MediaUploadItem | null) => void;
	onPendingChange?: (pending: PendingUpload) => void;
	onPhotoSelected?: () => void;
	maximumImageBytes?: number;
	compact?: boolean;
	uploadLabel?: string;
	slotLabel?: string;
	onSecondFile?: (file: File) => void;
	onDiscardLocalFile?: () => void;
	presentation?: "default" | "composer";
	initialReferenceFile?: File;
}

export function MediaUploader({
	pickerRef,
	onChange,
	onPendingChange,
	onPhotoSelected,
	maximumImageBytes = publicProductConfig.uploadLimits.imageBytes,
	compact = false,
	uploadLabel,
	slotLabel,
	onSecondFile,
	onDiscardLocalFile,
	presentation = "default",
	initialReferenceFile,
}: MediaUploaderProps) {
	const t = useTranslations("media.uploader");
	const fileErrors = useTranslations("home.generator.fileErrors");
	const studio = useTranslations("studio");
	const imageByteLimit = Math.min(maximumImageBytes, publicProductConfig.uploadLimits.imageBytes);
	const [selectionError, setSelectionError] = useState("");
	const { item, upload, pause, retry, remove } = useMediaUpload(imageByteLimit);
	const notified = useRef<MediaUploadItem | null | undefined>(undefined);
	useEffect(() => {
		if (notified.current === item) return;
		notified.current = item;
		onChange(item);
	}, [item, onChange]);
	const restoredFile = useRef<File | null>(null);
	const manuallySelected = useRef(false);
	const afterPick = useRef<(() => void) | undefined>(undefined);
	useEffect(() => {
		if (
			!initialReferenceFile ||
			restoredFile.current === initialReferenceFile ||
			manuallySelected.current
		)
			return;
		let canceled = false;
		// Strict-mode effect replay must not abort and then silently lose the restored upload.
		queueMicrotask(() => {
			if (canceled || manuallySelected.current || restoredFile.current === initialReferenceFile)
				return;
			restoredFile.current = initialReferenceFile;
			if (!item) {
				onPendingChange?.("blocked");
				void upload(initialReferenceFile);
			}
		});
		return () => {
			canceled = true;
		};
	}, [initialReferenceFile, upload, onPendingChange, item]);
	const pending =
		!item || item.status === "uploaded"
			? null
			: item.status === "uploading"
				? item.request
				: "blocked";
	useEffect(() => onPendingChange?.(pending), [onPendingChange, pending]);
	const addImageFiles = useCallback(
		(files: File[], rejectedCount = 0, source: "manual" | "sample" = "manual") => {
			const apply = afterPick.current;
			afterPick.current = undefined;
			// Dropzone separates rejected files before calling us. A partial batch could
			// promote the reference to the main photo, so keep both slots unchanged.
			if (slotLabel || onSecondFile) {
				if (files.length + rejectedCount > (onSecondFile ? 2 : 1)) {
					setSelectionError(
						onSecondFile ? "Choose one or two images." : "Choose one reference image.",
					);
					return;
				}
				if (rejectedCount || files.some((file) => imageSelectionError(file, imageByteLimit))) {
					setSelectionError(
						`Choose valid images up to ${Math.round(imageByteLimit / 1024 / 1024)} MB each.`,
					);
					return;
				}
				setSelectionError("");
			}
			const [file, second] = filterEzPicImageFiles(files, imageByteLimit);
			if (file) {
				manuallySelected.current = true;
				onPendingChange?.("blocked");
				if (second) onSecondFile?.(second);
				if (apply) apply();
				else if (source === "manual" && files.length === 1 && !rejectedCount) onPhotoSelected?.();
				void upload(file);
			}
		},
		[upload, imageByteLimit, onPendingChange, onPhotoSelected, slotLabel, onSecondFile],
	);
	const { getInputProps, getRootProps, isDragActive, open } = useDropzone({
		onDrop: (accepted, rejected) => addImageFiles(accepted, rejected.length),
		onFileDialogCancel: () => {
			afterPick.current = undefined;
		},
		multiple: Boolean(onSecondFile),
		maxFiles: onSecondFile ? 2 : 1,
		maxSize: imageByteLimit,
		accept: IMAGE_UPLOAD_ACCEPT,
	});
	useImperativeHandle(
		pickerRef,
		() => ({
			open(afterSelection) {
				if (pending || !open) return false;
				afterPick.current = afterSelection;
				open();
				return true;
			},
			selectFile(file) {
				if (pending || item || manuallySelected.current) return;
				afterPick.current = undefined;
				addImageFiles([file], 0, "sample");
			},
		}),
		[open, pending, item, addImageFiles],
	);
	const onPaste = useCallback(
		(event: ClipboardEvent<HTMLDivElement>) => {
			const files = Array.from(event.clipboardData.files);
			if (!files.length) return;
			event.preventDefault();
			addImageFiles(files);
		},
		[addImageFiles],
	);
	return (
		<div className="composer-uploader space-y-3">
			<div
				hidden={!!item}
				{...getRootProps({
					role: "button",
					onClick: () => {
						afterPick.current = undefined;
					},
				})}
				onPaste={onPaste}
				className={
					compact
						? "studio-upload min-h-32 p-3 text-xs rounded-xl border border-dashed text-center focus-visible:ring-2 focus-visible:outline-none"
						: "p-6 rounded-lg border border-dashed text-center focus-visible:ring-2 focus-visible:outline-none"
				}
				aria-label={slotLabel ?? uploadLabel ?? t("label")}
				title={t("limit", { megabytes: Math.round(imageByteLimit / 1024 / 1024) })}
			>
				<input {...getInputProps()} aria-label={slotLabel} />
				{compact &&
					(presentation === "composer" ? (
						<PlusIcon className="size-6 text-violet-200" aria-hidden />
					) : (
						<UploadCloudIcon className="mb-3 size-6 text-violet-300 mx-auto" aria-hidden />
					))}
				<p>
					{isDragActive
						? t("active")
						: (uploadLabel ?? slotLabel ?? (compact ? studio("upload") : t("idle")))}
				</p>
				{presentation !== "composer" && (
					<p
						className={
							compact ? "mt-2 text-[10px] text-muted-foreground" : "text-sm text-muted-foreground"
						}
					>
						{t("limit", { megabytes: Math.round(imageByteLimit / 1024 / 1024) })}
					</p>
				)}
			</div>
			{selectionError && (
				<p role="alert" className="text-sm text-destructive">
					{selectionError}
				</p>
			)}
			{presentation === "composer" && !item && (
				<p className="composer-upload-hint">
					{t("limit", { megabytes: Math.round(imageByteLimit / 1024 / 1024) })}
				</p>
			)}
			<ul className="space-y-2" aria-live="polite">
				{item && (
					<li
						className={
							compact
								? "gap-2 p-2 grid grid-cols-2 rounded-md border"
								: "gap-3 p-3 flex items-center rounded-md border"
						}
					>
						<div className={compact ? "min-w-0 col-span-2" : "min-w-0 flex-1"}>
							<p className="truncate">{item.file.name}</p>
							<p className="text-sm text-muted-foreground">{t(`status.${item.status}`)}</p>
							{item.error && (
								<p role="alert" className="text-sm break-words text-destructive">
									{item.error === "SOURCE_IMAGE_UNREADABLE"
										? fileErrors("read")
										: item.error === "SOURCE_IMAGE_HEIC_UNSUPPORTED"
											? fileErrors("heicUnsupported")
											: item.error === "SOURCE_IMAGE_DIMENSIONS_TOO_LARGE"
												? fileErrors("dimensions")
												: item.error === "SOURCE_IMAGE_TOO_LARGE"
													? fileErrors("size", {
															megabytes: Math.round(imageByteLimit / 1024 / 1024),
														})
													: item.error}
								</p>
							)}
						</div>
						{item.status === "uploading" && (
							<Button
								size={compact ? "sm" : undefined}
								className={compact ? "min-h-8 px-1 h-auto whitespace-normal" : undefined}
								type="button"
								variant="outline"
								onClick={pause}
							>
								{t("pause")}
							</Button>
						)}
						{(item.status === "paused" || item.status === "error") && (
							<Button
								size={compact ? "sm" : undefined}
								className={compact ? "min-h-8 px-1 h-auto whitespace-normal" : undefined}
								type="button"
								variant="outline"
								onClick={retry}
							>
								{item.status === "paused" ? t("resume") : t("retry")}
							</Button>
						)}
						<Button
							size={compact ? "sm" : undefined}
							className={compact ? "min-h-8 px-1 h-auto whitespace-normal" : undefined}
							type="button"
							variant="ghost"
							aria-label={slotLabel ? `Remove ${slotLabel.toLowerCase()}` : undefined}
							onClick={() => {
								remove();
								// A null upload notification can also be the initial mount. Only
								// a deliberate removal may clear a restored sign-in draft.
								onDiscardLocalFile?.();
							}}
						>
							{t("remove")}
						</Button>
					</li>
				)}
			</ul>
		</div>
	);
}
