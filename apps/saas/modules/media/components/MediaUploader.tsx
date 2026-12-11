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
} from "react";
import { useDropzone } from "react-dropzone";

import { type MediaUploadItem, useMediaUpload } from "../hooks/use-media-upload";
import { IMAGE_UPLOAD_ACCEPT, isSupportedImageUploadSource } from "../lib/prepare-image-upload";
import type { TemporaryReferenceReceipt } from "../lib/temporary-reference-upload";
import { getFileFingerprint } from "../lib/upload-state";

const publicProductConfig = getPublicConfig();

export function filterEzPicImageFiles(
	files: File[],
	maximumImageBytes = publicProductConfig.uploadLimits.imageBytes,
): File[] {
	const limit = Math.min(maximumImageBytes, publicProductConfig.uploadLimits.imageBytes);
	return files.filter(
		(file) => file.size > 0 && file.size <= limit && isSupportedImageUploadSource(file),
	);
}

export interface PhotoPicker {
	open: (afterSelection?: () => void) => boolean;
}

export interface MediaUploaderProps {
	pickerRef?: Ref<PhotoPicker>;
	value?: string[];
	onChange: (assetIds: string[], reference?: TemporaryReferenceReceipt) => void;
	temporaryReference?: boolean;
	onPendingChange?: (pending: boolean) => void;
	onUploadChange?: (item: MediaUploadItem | null) => void;
	multiple?: boolean;
	maximumImageBytes?: number;
	compact?: boolean;
	uploadLabel?: string;
	presentation?: "default" | "composer";
	initialReferenceFile?: File;
}

export function MediaUploader({
	pickerRef,
	onChange,
	onPendingChange,
	onUploadChange,
	multiple = true,
	maximumImageBytes = publicProductConfig.uploadLimits.imageBytes,
	compact = false,
	uploadLabel,
	temporaryReference = false,
	presentation = "default",
	initialReferenceFile,
}: MediaUploaderProps) {
	const t = useTranslations("media.uploader");
	const fileErrors = useTranslations("home.generator.fileErrors");
	const studio = useTranslations("studio");
	const imageByteLimit = Math.min(maximumImageBytes, publicProductConfig.uploadLimits.imageBytes);
	const uploader = useMediaUpload(onChange, temporaryReference, imageByteLimit);
	const addFiles = uploader.addFiles;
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
			if (uploader.items.length === 0) {
				onPendingChange?.(true);
				addFiles([initialReferenceFile]);
			}
		});
		return () => {
			canceled = true;
		};
	}, [initialReferenceFile, addFiles, onPendingChange, uploader.items.length]);
	const pending = uploader.items.some((item) => item.status !== "uploaded");
	useEffect(() => onPendingChange?.(pending), [onPendingChange, pending]);
	const selectedUpload = uploader.items[0] ?? null;
	useEffect(() => onUploadChange?.(selectedUpload), [onUploadChange, selectedUpload]);
	const addImageFiles = useCallback(
		(files: File[]) => {
			const apply = afterPick.current;
			afterPick.current = undefined;
			const acceptedFiles = filterEzPicImageFiles(files, imageByteLimit);
			if (acceptedFiles.length) {
				manuallySelected.current = true;
				onPendingChange?.(true);
				apply?.();
				addFiles(multiple ? acceptedFiles : acceptedFiles.slice(0, 1));
			}
		},
		[addFiles, imageByteLimit, multiple, onPendingChange],
	);
	const { getInputProps, getRootProps, isDragActive, open } = useDropzone({
		onDrop: addImageFiles,
		onFileDialogCancel: () => {
			afterPick.current = undefined;
		},
		multiple,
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
		}),
		[open, pending],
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
				hidden={!multiple && uploader.items.length > 0}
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
				aria-label={uploadLabel ?? t("label")}
				title={t("limit", { megabytes: Math.round(imageByteLimit / 1024 / 1024) })}
			>
				<input {...getInputProps()} />
				{compact &&
					(presentation === "composer" ? (
						<PlusIcon className="size-6 text-violet-200" aria-hidden />
					) : (
						<UploadCloudIcon className="mb-3 size-6 text-violet-300 mx-auto" aria-hidden />
					))}
				<p>
					{isDragActive ? t("active") : (uploadLabel ?? (compact ? studio("upload") : t("idle")))}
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
			{presentation === "composer" && uploader.items.length === 0 && (
				<p className="composer-upload-hint">
					{t("limit", { megabytes: Math.round(imageByteLimit / 1024 / 1024) })}
				</p>
			)}
			<ul className="space-y-2" aria-live="polite">
				{uploader.items.map((item) => {
					const id = getFileFingerprint(item.file);
					return (
						<li
							key={id}
							className={
								compact
									? "gap-2 p-2 grid grid-cols-2 rounded-md border"
									: "gap-3 p-3 flex items-center rounded-md border"
							}
						>
							{item.previewUrl && !compact && (
								<img src={item.previewUrl} alt="" className="size-12 rounded object-cover" />
							)}
							<div className={compact ? "min-w-0 col-span-2" : "min-w-0 flex-1"}>
								<p className="truncate">{item.file.name}</p>
								<p className="text-sm text-muted-foreground">
									{t(`status.${item.status}`)} · {item.progress}%
								</p>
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
									onClick={() => uploader.pause(id)}
								>
									{t("pause")}
								</Button>
							)}
							{item.status === "paused" && (
								<Button
									size={compact ? "sm" : undefined}
									className={compact ? "min-h-8 px-1 h-auto whitespace-normal" : undefined}
									type="button"
									variant="outline"
									onClick={() => uploader.resume(id)}
								>
									{t("resume")}
								</Button>
							)}
							{item.status === "error" && (
								<Button
									size={compact ? "sm" : undefined}
									className={compact ? "min-h-8 px-1 h-auto whitespace-normal" : undefined}
									type="button"
									variant="outline"
									onClick={() => uploader.retry(id)}
								>
									{t("retry")}
								</Button>
							)}
							<Button
								size={compact ? "sm" : undefined}
								className={compact ? "min-h-8 px-1 h-auto whitespace-normal" : undefined}
								type="button"
								variant="ghost"
								onClick={() => void uploader.remove(id)}
							>
								{t("remove")}
							</Button>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
