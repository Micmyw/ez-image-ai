"use client";

import { useSession } from "@auth/hooks/use-session";
import { useSessionQuery } from "@auth/lib/api";
import { useToolDraftSignIn } from "@media/lib/generation-mode-context";
import {
	HUNGRY_CAT_RESOLUTIONS,
	validHungryCatPhoto,
	type HungryCatResolution,
} from "@repo/config/hungry-cat";
import { Check, Clapperboard, ImagePlus, X } from "lucide-react";
import {
	NextIntlClientProvider,
	useMessages,
	useTranslations,
	type AbstractIntlMessages,
} from "next-intl";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import { studioQuote } from "../magi-2/studio-price";
import { StudioAction } from "../magi-2/StudioAction";
import { useReference } from "../magi-2/use-reference";
import { startPortraitSelection, trackPortraitAction } from "../portrait-trends/lib/analytics";
import { HUNGRY_CAT_PATH } from "../portrait-trends/lib/paths";
import {
	discardLoginPhoto,
	saveLoginPhoto,
	takeLoginPhoto,
} from "../portrait-trends/lib/photo-handoff";
import { videoSelectionAvailable, videoSelectionCredits } from "../video-v1/model";
import { VideoJob } from "../video-v1/VideoJob";
import { useVideoWorkspace } from "../video-v1/VideoWorkspace";
import { trackCat } from "./analytics";
import { BreakfastStoryboard } from "./BreakfastStoryboard";
import { CatScript } from "./CatScript";
import { OriginalReels } from "./OriginalReels";
import type { CatPrices } from "./plan.server";
import { catTool } from "./studio";

import shared from "../portrait-trends/components/trends.module.css";
import styles from "./studio.module.css";

type Props = {
	initialJobId: string | null;
	prices: CatPrices;
	available: boolean;
	resume: boolean;
};

export function HungryCatStudio({
	messages,
	...props
}: Props & { messages: AbstractIntlMessages }) {
	const { user } = useSession();
	const common = useMessages();
	return (
		<NextIntlClientProvider locale="en" messages={{ ...common, ...messages }}>
			<CatWorkspace key={user && !user.isAnonymous ? user.id : "guest"} {...props} />
		</NextIntlClientProvider>
	);
}

function CatWorkspace({ initialJobId, prices, available, resume }: Props) {
	const { isLoading: resolvingOwner } = useSessionQuery();
	const tool = useMemo(() => ({ ...catTool, resolvingOwner }), [resolvingOwner]);
	const w = useVideoWorkspace(initialJobId, tool);
	const reference = useReference(w, validHungryCatPhoto);
	const t = useTranslations("videoV1");
	const magi = useTranslations("magi");
	const fileInput = useRef<HTMLInputElement>(null);
	const result = useRef<HTMLDivElement>(null);
	const [previewFor, setPreviewFor] = useState<string | null>(null);
	const browsing = Boolean(w.jobId && w.jobId === previewFor);
	const [dragging, setDragging] = useState(false);
	const [saving, setSaving] = useState(false);
	const [restoring, setRestoring] = useState(resume);
	const [transferError, setTransferError] = useState(false);
	const handoff = useRef<Promise<File | null> | null>(null);
	const select = useRef(reference.select);
	select.current = reference.select;
	const locked = w.locked || w.uploading || reference.reading || saving || restoring;
	const error =
		reference.message ??
		(w.invalidFrame ? magi("invalidSize") : w.upload.error ? t("errors." + w.upload.error) : null);
	const cost = studioQuote(w)?.credits ?? w.previewCredits;
	const catalog = { accessAllowed: w.registered && !w.catalogError, models: w.models };
	const standard = { ...w.draft, resolution: "768p" };
	const alternative =
		w.draft.resolution === "2k" && videoSelectionAvailable(standard, catalog)
			? videoSelectionCredits(standard, catalog)
			: null;
	const hasPhoto = Boolean(reference.preview);
	const actionVisible =
		w.registered &&
		(w.confirmation ||
			w.catalogError ||
			(w.enabled && w.draft.inputAssetId && !reference.local && hasPhoto));

	useEffect(() => {
		const discard = () => void discardLoginPhoto("hungry-cat").catch(() => undefined);
		if (!resume) discard();
		const onShow = (event: PageTransitionEvent) => {
			if (event.persisted) discard();
		};
		window.addEventListener("pageshow", onShow);
		return () => window.removeEventListener("pageshow", onShow);
	}, [resume]);
	useEffect(() => {
		if (!w.ready || !restoring) return;
		if (!w.registered) {
			setRestoring(false);
			return;
		}
		let active = true;
		handoff.current ??= takeLoginPhoto("hungry-cat");
		void handoff.current
			.then(async (file) => {
				if (active && !w.confirmation && file) await select.current(file, true);
			})
			.catch(() => {
				if (active) setTransferError(true);
			})
			.finally(() => {
				if (!active) return;
				setRestoring(false);
				const url = new URL(window.location.href);
				url.searchParams.delete("videoResume");
				window.history.replaceState(null, "", url);
			});
		return () => {
			active = false;
		};
	}, [restoring, w.ready, w.registered, w.confirmation]);
	useEffect(() => {
		if (w.jobId) result.current?.scrollIntoView({ block: "nearest" });
	}, [w.jobId]);

	async function signIn() {
		if (locked) return;
		setSaving(true);
		if (reference.localFile) trackPortraitAction("hungry-cat", "sign_in_clicked");
		try {
			await saveLoginPhoto(reference.localFile, "hungry-cat");
			w.onSignIn();
		} catch {
			setTransferError(true);
		} finally {
			setSaving(false);
		}
	}
	useToolDraftSignIn(!w.registered && w.ready ? () => void signIn() : null);
	async function choosePhoto(files: FileList) {
		if (locked || !files.length) return;
		setTransferError(false);
		// A rejected replacement must not leave a previously sealed photo billable.
		if (hasPhoto) reference.remove();
		const selected = startPortraitSelection("hungry-cat");
		if (await reference.select(files)) selected?.();
	}
	const openFile = () => fileInput.current?.click();
	function selectQuality(resolution: HungryCatResolution) {
		if (locked || resolution === w.draft.resolution) return;
		w.onChange({ resolution });
		trackCat({ step: "quality_selected", quality: resolution });
	}
	const unavailable =
		w.registered && !w.enabled && !w.catalogPending && !w.catalogError && !w.confirmation;
	return (
		<section id="video-editor" aria-labelledby="cat-title" className={styles.hero}>
			<div className={styles.intro}>
				<h1 id="cat-title">Hungry Cat at 5 AM</h1>
				<p>
					At 5:00am, your cat wants breakfast. At 5:10am, it has a baseball bat. Turn one photo into
					a 15-second video with five time stamps and English dialogue.
				</p>
			</div>
			<div className={styles.stage}>
				{w.jobId && (
					<div
						className={shared.result}
						ref={result}
						hidden={browsing}
						tabIndex={-1}
						data-clarity-mask="true"
					>
						<button
							className={styles.textAction}
							type="button"
							onClick={() => {
								result.current?.querySelector("video")?.pause();
								setPreviewFor(w.jobId);
							}}
						>
							View storyboard
						</button>
						<VideoJob key={w.jobId} jobId={w.jobId} />
						<Link href="/video/history" prefetch={false}>
							Video history
						</Link>
					</div>
				)}
				{!w.jobId && (resume || initialJobId ? <BreakfastStoryboard /> : <OriginalReels />)}
				{browsing && <BreakfastStoryboard />}
				{browsing && (
					<button
						type="button"
						className={styles.textAction}
						onClick={() => {
							setPreviewFor(null);
							requestAnimationFrame(() => result.current?.focus());
						}}
					>
						Back to my video
					</button>
				)}
			</div>
			<div className={styles.controls}>
				<div className={styles.upload} data-clarity-mask="true">
					<input
						hidden
						ref={fileInput}
						type="file"
						aria-label="Choose a cat photo"
						disabled={locked}
						accept="image/jpeg,image/png,image/webp"
						onClick={() => trackPortraitAction("hungry-cat", "upload_clicked")}
						onChange={(event) => {
							if (event.currentTarget.files) void choosePhoto(event.currentTarget.files);
							event.currentTarget.value = "";
						}}
					/>
					<button
						className={styles.drop}
						type="button"
						disabled={locked}
						data-drag={dragging}
						onClick={openFile}
						onDragOver={(event) => {
							event.preventDefault();
							setDragging(true);
						}}
						onDragLeave={() => setDragging(false)}
						onDrop={(event) => {
							event.preventDefault();
							setDragging(false);
							void choosePhoto(event.dataTransfer.files);
						}}
						onPaste={(event) => {
							if (event.clipboardData.files.length) {
								event.preventDefault();
								void choosePhoto(event.clipboardData.files);
							}
						}}
					>
						{reference.preview ? (
							<img src={reference.preview} width="80" height="80" alt="Your selected cat" />
						) : (
							<ImagePlus size={28} aria-hidden />
						)}
						<span>
							<strong>
								{restoring
									? "Restoring your photo…"
									: reference.reading
										? "Reading photo…"
										: w.uploading
											? "Uploading… " + w.upload.progress + "%"
											: hasPhoto
												? "Replace photo"
												: "Upload your cat’s photo"}
							</strong>
							<small>
								{hasPhoto
									? reference.local
										? "Local preview"
										: w.upload.status === "sealed"
											? "Photo added"
											: "Choose another photo"
									: "One cat, face and full body in view"}
							</small>
							{!hasPhoto && (
								<small>
									JPG, PNG or WebP up to {Math.floor(reference.maximumBytes / 1_000_000)} MB
								</small>
							)}
						</span>
					</button>
					{hasPhoto && (
						<button
							type="button"
							aria-label="Remove photo"
							className={styles.remove}
							disabled={w.locked || saving || restoring}
							onClick={reference.remove}
						>
							<X size={17} />
						</button>
					)}
				</div>
				<div className={styles.options}>
					{error && (
						<p className={shared.error} role="alert">
							{error}
						</p>
					)}
					{!actionVisible && w.error && !error && (
						<p className={shared.error} role="alert">
							{t("errors." + w.error)}
						</p>
					)}
					{(transferError || (!w.registered && w.storageUnavailable)) && (
						<p className={shared.error} role="alert">
							{w.registered ? (
								"Please choose your photo again."
							) : (
								<>
									This browser couldn’t save your photo.{" "}
									<Link href={"/login?redirectTo=" + encodeURIComponent(HUNGRY_CAT_PATH)}>
										Sign in without it.
									</Link>
								</>
							)}
						</p>
					)}
					<fieldset className={styles.quality} disabled={locked}>
						<legend>Video quality</legend>
						<div>
							{HUNGRY_CAT_RESOLUTIONS.map((resolution) => {
								const current = resolution === w.draft.resolution;
								const selection = { ...w.draft, resolution };
								const price = current ? cost : videoSelectionCredits(selection, catalog);
								const disabled =
									!current &&
									catalog.accessAllowed &&
									!w.catalogPending &&
									(!price || !videoSelectionAvailable(selection, catalog));
								return (
									<label key={resolution}>
										<input
											type="radio"
											name="cat-resolution"
											value={resolution}
											disabled={disabled}
											checked={current}
											onChange={() => selectQuality(resolution)}
										/>
										<strong>{resolution.toUpperCase()}</strong>
										<span>
											{disabled ? "Unavailable" : (price ?? prices[resolution]) + " credits"}
										</span>
										<i aria-hidden>{current && <Check size={14} strokeWidth={3} />}</i>
									</label>
								);
							})}
						</div>
					</fieldset>
					<div className={styles.cost} aria-live="polite" data-test="cat-cost">
						<span>15 seconds · 9:16 vertical</span>
						<strong>
							{cost ? "" : "Est. "}
							{cost ?? prices[w.draft.resolution === "2k" ? "2k" : "768p"]} credits
						</strong>
					</div>
					{actionVisible ? (
						<StudioAction
							workspace={w}
							model="MiniMax H3"
							canGenerate={w.enabled}
							tryPrompt={openFile}
							reading={reference.reading || restoring}
							appearance={{
								prefix: "hungry-cat",
								returnPath: HUNGRY_CAT_PATH,
								styles: shared,
								compact: true,
								shortfallAction: (balance) =>
									alternative && BigInt(alternative) <= BigInt(balance) ? (
										<button type="button" disabled={locked} onClick={() => selectQuality("768p")}>
											Switch to 768P · {alternative} credits
										</button>
									) : null,
							}}
						/>
					) : unavailable ? (
						<output className={styles.unavailable}>
							Video generation is unavailable right now.{" "}
							<button type="button" onClick={w.onRetryCatalog}>
								Check again
							</button>
						</output>
					) : (
						<button
							type="button"
							className={shared.primary}
							disabled={locked || w.catalogPending || w.invalidFrame}
							onClick={
								!hasPhoto || w.upload.status === "error"
									? openFile
									: !w.registered
										? () => void signIn()
										: (reference.uploadLocal ?? openFile)
							}
						>
							<Clapperboard size={18} aria-hidden />
							{saving
								? "Saving photo…"
								: w.catalogPending
									? "Checking access…"
									: w.uploading
										? "Uploading…"
										: !hasPhoto
											? "Choose a photo to start"
											: !w.registered
												? available
													? "Sign in to generate"
													: "Sign in to check access"
												: reference.local
													? "Use this photo"
													: "Choose another photo"}
						</button>
					)}
					<p className={styles.policy}>
						{!w.registered &&
							(hasPhoto
								? "Your photo stays in this browser until you approve the upload. "
								: "You’ll sign in and confirm the credit cost before generation. ")}
						<Link href="/terms#prohibited-content" prefetch={false}>
							Use permitted photos. No adult or NSFW content.
						</Link>
					</p>
					<CatScript />
				</div>
			</div>
		</section>
	);
}
