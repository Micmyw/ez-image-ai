"use client";

import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import type { useVideoWorkspace } from "../video-v1/VideoWorkspace";
import type { Shot } from "./studio";

type Workspace = ReturnType<typeof useVideoWorkspace>;

/** A local composition preview is never an input ID. Only the signed upload flow can bind it. */
export function useReference(
	workspace: Workspace,
	validFrame?: (width: number, height: number) => boolean,
) {
	const t = useTranslations("magi");
	const video = useTranslations("videoV1");
	const [local, setLocal] = useState<{ url: string; file: File } | null>(null);
	const [message, setMessage] = useState<string | null>(null);
	const [reading, setReading] = useState(false);
	const identity = useRef({ turn: 0 });
	const maximumBytes = Math.min(10_000_000, workspace.maximumBytes);
	// The parent is keyed by account. Invalidate async decodes on unmount/account switch.
	useEffect(() => {
		const session = identity.current;
		return () => {
			session.turn++;
		};
	}, []);
	useEffect(() => {
		if (local) return () => URL.revokeObjectURL(local.url);
	}, [local]);

	function uploadLocal() {
		if (
			!local ||
			!workspace.registered ||
			!workspace.enabled ||
			workspace.locked ||
			workspace.uploading ||
			reading
		)
			return;
		identity.current.turn++;
		workspace.onSelectFile(local.file);
		setMessage(null);
		setLocal(null);
	}

	function remove() {
		if (workspace.locked) return;
		identity.current.turn++;
		setLocal(null);
		setMessage(null);
		setReading(false);
		workspace.onRemoveFile();
	}
	async function select(source: FileList | File | Shot, previewOnly = false) {
		if (workspace.locked || workspace.uploading) return;
		const turn = ++identity.current.turn;
		setMessage(null);
		setReading(true);
		try {
			let file: File;
			if (typeof source === "string") {
				const response = await fetch(`/images/magi-2/${source}-1440.webp`, { redirect: "error" });
				if (!response.ok) throw new Error();
				file = new File([await response.blob()], `${source}.webp`, { type: "image/webp" });
			} else if (source instanceof File) {
				file = source;
			} else {
				if (source.length !== 1 || !source[0]) {
					setMessage(t("oneImage"));
					return;
				}
				file = source[0];
			}
			if (turn !== identity.current.turn) return;
			if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || !file.size) {
				setMessage(video("errors.invalidImage"));
				return;
			}
			if (file.size > maximumBytes) {
				setMessage(video("errors.imageTooLarge"));
				return;
			}
			const bitmap = await createImageBitmap(file);
			const { width, height } = bitmap;
			bitmap.close();
			if (turn !== identity.current.turn) return;
			const supported = validFrame
				? validFrame(width, height)
				: Math.min(width, height) >= 16 &&
					Math.max(width, height) <= 10_000 &&
					width * height <= 16_000_000 &&
					Math.max(width, height) <= Math.min(width, height) * 100;
			if (!supported) {
				setMessage(t("invalidSize"));
				return;
			}
			setLocal(null);
			if (!previewOnly && workspace.registered && workspace.enabled) {
				workspace.onSelectFile(file);
			} else {
				workspace.onRemoveFile();
				workspace.onChange({ mode: "image-to-video", inputAssetId: null });
				setLocal({ file, url: URL.createObjectURL(file) });
			}
			return true;
		} catch {
			if (turn === identity.current.turn) setMessage(t("imageError"));
		} finally {
			if (turn === identity.current.turn) setReading(false);
		}
	}
	return {
		maximumBytes,
		reading,
		message,
		remove,
		select,
		preview: local?.url ?? workspace.upload.preview,
		local: Boolean(local),
		localFile: local?.file,
		uploadLocal: local && workspace.registered && workspace.enabled ? uploadLocal : undefined,
	};
}
