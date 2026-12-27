"use client";

import { useSession } from "@auth/hooks/use-session";
import { useSessionQuery } from "@auth/lib/api";
import { useToolDraftSignIn } from "@media/lib/generation-mode-context";
import type { FrontRowPreset } from "@repo/config/front-row";
import { validHappyWanFrame } from "@repo/config/video-models";
import {
	ArrowUpRight,
	Check,
	ChevronLeft,
	Clapperboard,
	ImagePlus,
	Pause,
	Play,
	Volume2,
	VolumeX,
	X,
} from "lucide-react";
import {
	NextIntlClientProvider,
	useMessages,
	useTranslations,
	type AbstractIntlMessages,
} from "next-intl";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import { studioQuote } from "../../magi-2/studio-price";
import { StudioAction } from "../../magi-2/StudioAction";
import { useReference } from "../../magi-2/use-reference";
import { VideoJob } from "../../video-v1/VideoJob";
import { useVideoWorkspace } from "../../video-v1/VideoWorkspace";
import { startPortraitSelection, trackPortraitAction } from "../lib/analytics";
import { frontRowSettings, frontRowTool } from "../lib/front-row-draft";
import { FRONT_ROW_PATH } from "../lib/paths";
import { discardLoginPhoto, saveLoginPhoto, takeLoginPhoto } from "../lib/photo-handoff";

import styles from "./trends.module.css";

const looks = [
	{
		id: "couture-v1",
		title: "Show styling",
		alt: "Woman in an ivory sweater",
		styled: "The guest in a sculptural burgundy coat",
		invitation: "From an everyday knit to sculpted satin",
	},
	{
		id: "original-v1",
		title: "Keep my outfit",
		alt: "Man wearing an ivory blazer",
		styled: "The guest wearing the same ivory jacket",
		invitation: "The same ivory jacket, now under the lights",
	},
] as const;
const beats = [
	{
		key: "seat",
		label: "Front row",
		time: "0–2s",
		seconds: 2,
		alt: "watching the show as a silver dress passes",
	},
	{
		key: "push",
		label: "Push in",
		time: "2–5s",
		seconds: 3,
		alt: "in a closer shot looking toward the runway",
	},
	{
		key: "smile",
		label: "Smile",
		time: "5–8s",
		seconds: 3,
		alt: "turning to meet the camera with a small smile",
	},
] as const;
function frame(look: FrontRowPreset, beat: "photo" | (typeof beats)[number]["key"]) {
	return "/images/front-row/" + look.split("-")[0] + "-" + beat + ".webp";
}

function Storyboard({ look, back }: { look: (typeof looks)[number]; back?: () => void }) {
	const [current, setCurrent] = useState(0);
	const [playing, setPlaying] = useState(false);
	const [finished, setFinished] = useState(false);
	const [before, setBefore] = useState(false);
	const beat = beats[current]!;
	const shot = { src: frame(look.id, beat.key), alt: look.styled + " " + beat.alt };
	const source = { src: frame(look.id, "photo"), alt: look.alt };
	const [inset, featured] = before ? ([shot, source] as const) : ([source, shot] as const);
	useEffect(() => {
		if (!playing) return;
		const timer = window.setTimeout(() => {
			if (current === beats.length - 1) {
				setPlaying(false);
				setFinished(true);
			} else setCurrent(current + 1);
		}, beat.seconds * 1000);
		const stop = () => {
			if (document.hidden) setPlaying(false);
		};
		document.addEventListener("visibilitychange", stop);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", stop);
		};
	}, [current, playing, beat]);
	return (
		<figure className={styles.stage} aria-label="Front row storyboard">
			{back && (
				<button type="button" className={styles.back} onClick={back}>
					<ChevronLeft size={16} aria-hidden /> Back to my video
				</button>
			)}
			<div className={styles.pair}>
				<button
					type="button"
					className={styles.source}
					aria-pressed={before}
					aria-label={before ? "Show storyboard frame" : "Enlarge original photo"}
					onClick={() => {
						setPlaying(false);
						setBefore(!before);
					}}
				>
					<img src={inset.src} alt={inset.alt} width="459" height="816" />
					<span>{before ? beat.label : "Before"}</span>
				</button>
				<img
					className={styles.feature}
					width="459"
					height="816"
					fetchPriority="high"
					src={featured.src}
					alt={featured.alt}
				/>
			</div>
			<figcaption className={styles.timeline}>
				<span>Storyboard preview</span>
				<div>
					<button
						type="button"
						aria-label={
							playing ? "Pause storyboard" : finished ? "Replay storyboard" : "Play storyboard"
						}
						onClick={() => {
							if (finished) setCurrent(0);
							setBefore(false);
							setFinished(false);
							setPlaying(!playing);
						}}
					>
						{playing ? (
							<Pause size={16} fill="currentColor" />
						) : (
							<Play size={16} fill="currentColor" />
						)}
					</button>
					{beats.map((item, i) => (
						<button
							key={item.key}
							type="button"
							aria-pressed={i === current}
							onClick={() => {
								setPlaying(false);
								setBefore(false);
								setFinished(false);
								setCurrent(i);
							}}
						>
							<small>{item.time}</small>
							{item.label}
						</button>
					))}
				</div>
			</figcaption>
		</figure>
	);
}

type Props = { initialJobId: string | null; estimate: number; available: boolean; resume: boolean };

export function FrontRowStudio({ messages, ...props }: Props & { messages: AbstractIntlMessages }) {
	const common = useMessages();
	const { user } = useSession();
	const owner = user && !user.isAnonymous ? user.id : "guest";
	return (
		<NextIntlClientProvider locale="en" messages={{ ...common, ...messages }}>
			<Workspace key={owner} {...props} />
		</NextIntlClientProvider>
	);
}

function Workspace({ initialJobId, estimate, available, resume }: Props) {
	const { isLoading: resolvingOwner } = useSessionQuery();
	const tool = useMemo(() => ({ ...frontRowTool, resolvingOwner }), [resolvingOwner]);
	const w = useVideoWorkspace(initialJobId, tool);
	const reference = useReference(w, validHappyWanFrame);
	const photo = useRef<HTMLInputElement>(null);
	const result = useRef<HTMLDivElement>(null);
	const [previewFor, setPreviewFor] = useState<string | null>(null);
	const browsing = Boolean(w.jobId && previewFor === w.jobId);
	const [dragging, setDragging] = useState(false);
	const [saving, setSaving] = useState(false);
	const [restoreError, setRestoreError] = useState(false);
	const [copied, setCopied] = useState(false);
	const [manualCopy, setManualCopy] = useState(false);
	const [restoring, setRestoring] = useState(resume);
	const handoff = useRef<Promise<File | null> | null>(null);
	const t = useTranslations("videoV1");
	const locked = w.locked || w.uploading || reference.reading || saving || restoring;
	const look = looks.find((item) => item.id === w.draft.frontRow) ?? looks[0];
	const cost = studioQuote(w)?.credits ?? w.previewCredits;
	const error = reference.message ?? (w.upload.error ? t(`errors.${w.upload.error}`) : null);
	const select = useRef(reference.select);
	select.current = reference.select;

	useEffect(() => {
		// A fresh visit (including Back from an abandoned sign-in) cancels the old transfer.
		const discard = () => void discardLoginPhoto().catch(() => undefined);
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
		handoff.current ??= takeLoginPhoto();
		void handoff.current
			.then(async (file) => {
				// An uncertain submission wins over the new draft, even after a retry succeeds.
				if (active && file && !w.confirmation) await select.current(file, true);
			})
			.catch(() => {
				if (active) setRestoreError(true);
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
	}, [w.ready, w.registered, restoring, w.confirmation]);

	useEffect(() => {
		if (w.jobId) result.current?.scrollIntoView({ block: "nearest" });
	}, [w.jobId]);

	async function signIn(source: "editor" | "header") {
		if (saving || reference.reading || restoring || !w.ready) return;
		if (source === "editor" || reference.localFile)
			trackPortraitAction("front-row", "sign_in_clicked");
		setSaving(true);
		try {
			await saveLoginPhoto(reference.localFile);
			w.onSignIn();
		} catch {
			setRestoreError(true);
		} finally {
			setSaving(false);
		}
	}
	useToolDraftSignIn(!w.registered && w.ready ? () => void signIn("header") : null);

	async function choosePortrait(files: FileList) {
		if (locked || !files.length) return;
		setRestoreError(false);
		const selected = startPortraitSelection("front-row");
		if (await reference.select(files)) selected?.();
	}

	function showStoryboard() {
		result.current?.querySelector("video")?.pause();
		setPreviewFor(w.jobId);
	}

	function change(frontRow: FrontRowPreset, sound?: boolean) {
		if (locked) return;
		if (sound === undefined) showStoryboard();
		w.onChange(frontRowSettings(frontRow, sound ?? w.draft.sound));
		setCopied(false);
		setManualCopy(false);
	}

	async function copyPrompt() {
		try {
			await navigator.clipboard.writeText(w.draft.prompt);
			setCopied(true);
		} catch {
			setManualCopy(true);
		}
	}
	return (
		<>
			<section className={styles.hero} aria-labelledby="front-title" id="video-editor">
				<div className={styles.intro}>
					<h1 id="front-title">Fashion Show Front Row AI</h1>
					<p>
						Take a seat by the runway. A look sweeps past, the camera finds you, and you turn to the
						lens with a smile.
					</p>
				</div>
				{w.jobId && (
					<div
						ref={result}
						className={styles.result}
						data-clarity-mask="true"
						tabIndex={-1}
						hidden={browsing}
					>
						<button type="button" className={styles.back} onClick={showStoryboard}>
							<Clapperboard size={16} aria-hidden /> View storyboard
						</button>
						<VideoJob key={w.jobId} jobId={w.jobId} />
						<Link href="/video/history" prefetch={false}>
							Video history
						</Link>
					</div>
				)}
				{(!w.jobId || browsing) && (
					<Storyboard
						key={look.id}
						look={look}
						back={
							browsing
								? () => {
										setPreviewFor(null);
										requestAnimationFrame(() => result.current?.focus());
									}
								: undefined
						}
					/>
				)}
				<div className={styles.controls}>
					<div className={styles.upload} data-clarity-mask="true">
						<input
							ref={photo}
							hidden
							type="file"
							accept="image/jpeg,image/png,image/webp"
							aria-label="Upload portrait"
							disabled={locked}
							onClick={() => trackPortraitAction("front-row", "upload_clicked")}
							onChange={(event) => {
								if (event.currentTarget.files) void choosePortrait(event.currentTarget.files);
								event.currentTarget.value = "";
							}}
						/>
						<button
							type="button"
							className={styles.drop}
							disabled={locked}
							data-drag={dragging}
							onClick={() => photo.current?.click()}
							onDragOver={(event) => {
								event.preventDefault();
								setDragging(true);
							}}
							onDragLeave={() => setDragging(false)}
							onDrop={(event) => {
								event.preventDefault();
								setDragging(false);
								void choosePortrait(event.dataTransfer.files);
							}}
							onPaste={(event) => {
								if (!locked && event.clipboardData.files.length) {
									event.preventDefault();
									void choosePortrait(event.clipboardData.files);
								}
							}}
						>
							{reference.preview ? (
								<img alt="Your selected portrait" width="76" height="92" src={reference.preview} />
							) : (
								<ImagePlus size={27} aria-hidden />
							)}
							<span>
								<strong>
									{restoring
										? "Restoring photo…"
										: reference.reading
											? "Reading photo…"
											: w.uploading
												? "Uploading… " + w.upload.progress + "%"
												: reference.preview
													? "Replace photo"
													: "Upload a portrait"}
								</strong>
								<small>
									{reference.preview
										? reference.local
											? "Local preview"
											: w.upload.status === "sealed"
												? "Photo added"
												: "Select another file"
										: "One face · JPG, PNG or WebP · Up to 10 MB"}
								</small>
							</span>
						</button>
						{reference.preview && (
							<button
								className={styles.remove}
								type="button"
								aria-label="Remove photo"
								disabled={w.locked || saving}
								onClick={reference.remove}
							>
								<X size={18} />
							</button>
						)}
					</div>
					{error && (
						<p className={styles.error} role="alert">
							{error}
						</p>
					)}
					{w.error && w.enabled && !w.draft.inputAssetId && !w.confirmation && !error && (
						<p className={styles.error} role="alert">
							{t(`errors.${w.error}`)}
						</p>
					)}
					{(restoreError || (!w.registered && w.storageUnavailable)) && (
						<p role="alert" className={styles.error}>
							{w.registered ? (
								"Please choose your photo again."
							) : (
								<>
									This browser couldn’t save your draft.{" "}
									<Link href={"/login?redirectTo=" + encodeURIComponent(FRONT_ROW_PATH)}>
										Sign in without the draft.
									</Link>
								</>
							)}
						</p>
					)}
					<fieldset className={styles.choices} disabled={locked}>
						<legend>Outfit</legend>
						<div className={styles.outfits}>
							{looks.map((item) => (
								<label key={item.id}>
									<input
										type="radio"
										name="outfit"
										checked={look.id === item.id}
										onChange={() => change(item.id)}
									/>
									<img src={frame(item.id, "push")} width="54" height="54" alt="" />
									{item.title}
									{item.id === look.id && <Check size={17} aria-hidden />}
								</label>
							))}
						</div>
					</fieldset>
					<div className={styles.sound}>
						<span>8 seconds · 9:16 · 720p</span>
						<button
							type="button"
							role="switch"
							aria-label="Original room sound"
							aria-checked={w.draft.sound}
							disabled={locked}
							onClick={() => change(look.id, !w.draft.sound)}
						>
							{w.draft.sound ? <Volume2 size={16} /> : <VolumeX size={16} />}
							{w.draft.sound ? "Room sound" : "Silent"} <span aria-hidden />
						</button>
					</div>
					<div className={styles.actionRow}>
						<span data-test="front-row-cost" aria-live="polite">
							<small>{cost ? "Credit cost" : "Estimate"}</small>
							{cost ?? estimate} credits
						</span>
						{!w.registered ? (
							<button
								type="button"
								className={styles.primary}
								disabled={locked}
								onClick={() => void signIn("editor")}
							>
								<Clapperboard size={17} aria-hidden />
								{saving
									? "Saving photo…"
									: available
										? "Sign in to generate"
										: "Sign in to check access"}
							</button>
						) : reference.uploadLocal && !w.confirmation ? (
							<button
								type="button"
								className={styles.primary}
								onClick={reference.uploadLocal}
								disabled={locked}
							>
								Use this photo
							</button>
						) : w.enabled && !w.draft.inputAssetId && !w.confirmation && !w.catalogError ? (
							<button
								type="button"
								className={styles.primary}
								onClick={() => photo.current?.click()}
								disabled={locked}
							>
								{w.uploading ? "Uploading…" : "Add photo to generate"}
							</button>
						) : (
							<StudioAction
								workspace={w}
								model="HappyWan"
								tryPrompt={() => photo.current?.click()}
								canGenerate={w.enabled}
								copy={copyPrompt}
								copied={copied}
								reading={reference.reading || restoring}
								appearance={{
									prefix: "front-row",
									returnPath: FRONT_ROW_PATH,
									styles,
									compact: true,
								}}
							/>
						)}
					</div>
					{manualCopy && (
						<textarea
							readOnly
							aria-label="Video directions"
							value={w.draft.prompt}
							onFocus={(event) => event.currentTarget.select()}
						/>
					)}
					<p className={styles.policy}>
						{!w.registered &&
							(reference.preview
								? "Your photo stays in this browser until you approve the upload. "
								: "You’ll confirm the cost before generating. ")}
						<Link href="/terms#prohibited-content" prefetch={false}>
							Use permitted photos. No adult or NSFW content.
						</Link>
					</p>
				</div>
			</section>
			<section className={styles.examples} aria-labelledby="front-examples">
				<h2 id="front-examples">From portrait to front row</h2>
				<p>
					Choose a storyboard to set your outfit. A model crosses the foreground in the first 2
					seconds. From 2–5s the camera moves closer. At 5–8s you turn, blink and hold a small
					smile.
				</p>
				<div className={styles.strips}>
					{looks.map((item) => (
						<button
							key={item.id}
							type="button"
							disabled={locked}
							onClick={() => {
								change(item.id);
								document.getElementById("video-editor")?.scrollIntoView({ block: "start" });
							}}
						>
							<span className={styles.sequence}>
								<span>
									<img
										src={frame(item.id, "photo")}
										alt={item.alt}
										height="816"
										width="459"
										loading="lazy"
									/>
									<small>Before</small>
								</span>
								{beats.map((shot) => (
									<span key={shot.key}>
										<img
											src={frame(item.id, shot.key)}
											alt={item.styled + " " + shot.alt}
											height="816"
											width="459"
											loading="lazy"
										/>
										<small>{shot.time}</small>
									</span>
								))}
							</span>
							<span className={styles.galleryCaption}>
								<strong>{item.title}</strong>
								<span>{item.invitation}</span>
								<ArrowUpRight size={18} aria-hidden />
							</span>
						</button>
					))}
				</div>
			</section>
		</>
	);
}
