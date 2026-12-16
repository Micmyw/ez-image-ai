"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { prepareImageUpload } from "../lib/prepare-image-upload";
import {
	uploadTemporaryReferenceFile,
	type TemporaryReferenceReceipt,
} from "../lib/temporary-reference-upload";

export type MediaUploadStatus = "uploading" | "paused" | "uploaded" | "error";
/** A paused or failed selection must block both text submission and automatic continuation. */
export type PendingUpload = AbortSignal | "blocked" | null;

export interface MediaUploadItem {
	request: AbortSignal;
	file: File;
	preparedFile?: File;
	status: MediaUploadStatus;
	reference?: TemporaryReferenceReceipt;
	error?: string;
}

/** One selected image. Only its active request can publish a receipt. */
export function useMediaUpload(maximumImageBytes: number) {
	const [item, setItem] = useState<MediaUploadItem | null>(null);
	const active = useRef<AbortController | null>(null);
	const cancel = useCallback(() => {
		const previous = active.current;
		active.current = null;
		previous?.abort();
	}, []);
	useEffect(() => cancel, [cancel]);

	const upload = useCallback(
		async (file: File, prepared?: File) => {
			cancel();
			const controller = new AbortController();
			active.current = controller;
			const selection = { file, request: controller.signal };
			setItem({ ...selection, preparedFile: prepared, status: "uploading" });
			try {
				const preparedFile =
					prepared && prepared.size <= maximumImageBytes
						? prepared
						: await prepareImageUpload(file, maximumImageBytes);
				if (controller.signal.aborted) return;
				if (!prepared) setItem({ ...selection, preparedFile, status: "uploading" });
				const reference = await uploadTemporaryReferenceFile(preparedFile, controller.signal);
				if (!controller.signal.aborted)
					setItem({ ...selection, preparedFile, reference, status: "uploaded" });
			} catch (error) {
				if (!controller.signal.aborted)
					setItem(
						(current) =>
							current && {
								...current,
								status: "error",
								error: error instanceof Error ? error.message : "Upload failed",
							},
					);
			} finally {
				if (active.current === controller) active.current = null;
			}
		},
		[cancel, maximumImageBytes],
	);

	return {
		item,
		upload,
		remove: () => {
			cancel();
			setItem(null);
		},
		pause: () => {
			if (!active.current) return;
			cancel();
			setItem((current) => current && { ...current, status: "paused" });
		},
		retry: () => {
			if (item && !active.current && (item.status === "error" || item.status === "paused"))
				void upload(item.file, item.preparedFile);
		},
	};
}
