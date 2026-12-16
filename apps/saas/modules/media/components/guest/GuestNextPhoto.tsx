"use client";

import { Button } from "@repo/ui/components/button";
import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { SharePhotoStyle } from "../../../landing/components/SharePhotoStyle";
import {
	isPublicPhotoStyle,
	matchPublicPhotoStyle,
	publicPhotoStylePath,
	type PublicPhotoStyle,
} from "../../../landing/lib/quick-start-ideas";
import type { GenerationFormValues } from "../../lib/form-schema";
import { IMAGE_FILE_ACCEPT, imageSelectionError } from "../../lib/image-upload-formats";

export function GuestNextPhoto({
	values,
	jobId,
	onSignIn,
}: {
	values?: GenerationFormValues;
	jobId: string;
	onSignIn?: (draftId: string) => void;
}) {
	const t = useTranslations("studio.photoStyles");
	const prompts = useTranslations("home.quickStartPrompts");
	const matchedStyle = matchPublicPhotoStyle(values?.prompt, prompts);
	const [savedStyle, setSavedStyle] = useState<PublicPhotoStyle>();
	useEffect(() => {
		try {
			const key = "ezpic:last-guest-photo-style";
			if (matchedStyle) sessionStorage.setItem(key, JSON.stringify({ jobId, style: matchedStyle }));
			else if (!values) {
				const entry = JSON.parse(sessionStorage.getItem(key) ?? "null");
				if (entry?.jobId === jobId && isPublicPhotoStyle(entry.style)) setSavedStyle(entry.style);
			}
		} catch {
			/* Private browsing can disable storage. */
		}
	}, [jobId, matchedStyle, values]);
	const styleId = matchedStyle ?? savedStyle;
	const input = useRef<HTMLInputElement>(null);
	const [next, setNext] = useState<{ id: string; returnPath: string }>();
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);

	async function prepare(file: File) {
		if (!values) return;
		setSaving(true);
		setFailed(false);
		setNext(undefined);
		try {
			const { saveAuthDraft, AUTH_DRAFT_MAX_FILE_BYTES } =
				await import("@auth/lib/auth-draft-storage");
			const error = imageSelectionError(file, AUTH_DRAFT_MAX_FILE_BYTES);
			if (error) throw new Error(error);
			const { prepareImageUpload } = await import("../../lib/prepare-image-upload");
			const prepared = await prepareImageUpload(file, AUTH_DRAFT_MAX_FILE_BYTES);
			const draft = await saveAuthDraft({
				file: prepared,
				values,
				returnPath: "/create",
				sourceOwnerId: null,
				parentJobId: null,
			});
			if (!draft) throw new Error("Draft unavailable");
			setNext(draft);
			void trackBrowserGrowthEvent({
				name: "next_photo_selected",
				properties: { photoStyle: styleId },
			});
		} catch {
			setFailed(true);
		} finally {
			setSaving(false);
		}
	}

	return (
		<div className="mt-3 gap-x-3 gap-y-1 flex flex-wrap items-center">
			{values ? (
				<>
					<Button
						type="button"
						variant="secondary"
						className="min-h-11"
						disabled={saving}
						onClick={() => input.current?.click()}
					>
						{t("another")}
					</Button>
					<input
						ref={input}
						type="file"
						hidden
						accept={IMAGE_FILE_ACCEPT}
						onChange={(event) => {
							const file = event.currentTarget.files?.[0];
							event.currentTarget.value = "";
							if (file) void prepare(file);
						}}
					/>
					{next &&
						(onSignIn ? (
							<Button
								type="button"
								variant="secondary"
								className="min-h-11"
								onClick={() => onSignIn(next.id)}
							>
								{t("signInToEdit")}
							</Button>
						) : (
							<a
								className="min-h-11 font-medium inline-flex items-center underline"
								target="_blank"
								rel="noopener noreferrer"
								href={next.returnPath}
							>
								{t("openEditor")}
							</a>
						))}
					{failed && (
						<span role="alert" className="text-sm">
							{t("draftFailed")}
						</span>
					)}
				</>
			) : (
				<a
					className="min-h-11 font-medium inline-flex items-center underline"
					target="_blank"
					rel="noopener noreferrer"
					href={publicPhotoStylePath(styleId ?? "watercolor")}
					onClick={() =>
						void trackBrowserGrowthEvent({
							name: "next_photo_selected",
							properties: { photoStyle: styleId ?? "watercolor" },
						})
					}
				>
					{t(styleId ? "another" : "anotherWatercolor")}
				</a>
			)}
			{styleId && <SharePhotoStyle styleId={styleId} />}
		</div>
	);
}
