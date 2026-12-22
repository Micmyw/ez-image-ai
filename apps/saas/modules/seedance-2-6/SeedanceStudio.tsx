"use client";

import { useSession } from "@auth/hooks/use-session";
import { useSessionQuery } from "@auth/lib/api";
import { useToolDraftSignIn } from "@media/lib/generation-mode-context";
import { validSeedance26Frame } from "@repo/config/video-models";
import { ArrowUpRight, Play, RotateCcw, Undo2, ChevronLeft, ChevronRight, X } from "lucide-react";
import {
	NextIntlClientProvider,
	useMessages,
	useTranslations,
	type AbstractIntlMessages,
} from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useReference } from "../magi-2/use-reference";
import { VideoJob } from "../video-v1/VideoJob";
import { useVideoWorkspace } from "../video-v1/VideoWorkspace";
import { ExampleGallery } from "./ExampleGallery";
import type { StudioCopy } from "./messages.server";
import { OpeningReel } from "./OpeningReel";
import type { seedancePlan } from "./plan.server";
import { PromptActions } from "./PromptActions";
import { SeedanceComposer } from "./SeedanceComposer";
import {
	CLIPS,
	clipPath,
	FEATURED,
	seedanceTool,
	timedPrompt,
	timeRange,
	type Clip,
} from "./studio";

import styles from "./studio.module.css";

type Props = {
	children: ReactNode;
	copy: StudioCopy;
	locale: string;
	initialJobId: string | null;
	plan: ReturnType<typeof seedancePlan>;
};

export function SeedanceStudio({ messages, ...props }: Props & { messages: AbstractIntlMessages }) {
	const common = useMessages();
	const { user } = useSession();
	const owner = user && !user.isAnonymous ? user.id : "guest";
	return (
		<NextIntlClientProvider locale={props.locale} messages={{ ...common, ...messages }}>
			<Storyboard {...props} key={owner} />
		</NextIntlClientProvider>
	);
}

type PromptEdit = { preview?: Clip; prompt: string; duration?: number; aspectRatio?: string };

function Storyboard({ copy, locale, initialJobId, plan, children }: Props) {
	const { isLoading: resolvingOwner } = useSessionQuery();
	const tool = useMemo(
		() => ({ ...seedanceTool, locale, resolvingOwner }),
		[locale, resolvingOwner],
	);
	const w = useVideoWorkspace(initialJobId, tool);
	useToolDraftSignIn(!w.registered && w.ready ? w.onSignIn : null);
	const reference = useReference(w, validSeedance26Frame);
	const locked = w.locked || w.uploading || reference.reading;
	const field = useRef<HTMLTextAreaElement>(null);
	const result = useRef<HTMLDivElement>(null);
	const [previous, setPrevious] = useState<PromptEdit | null>(null);
	const t = useTranslations("magi");
	const viewer = useRef<HTMLDialogElement>(null);
	const player = useRef<HTMLVideoElement>(null);
	const closeButton = useRef<HTMLButtonElement>(null);
	const [expanded, setExpanded] = useState(false);
	const [idea, setIdea] = useState(0);
	const [feature, setFeature] = useState<Clip>(FEATURED);
	const [inline, setInline] = useState<Clip | null>(null);

	const [returnVisible, setReturnVisible] = useState(false);
	const [clip, setClip] = useState<Clip>(CLIPS[0]);
	const [active, setActive] = useState(0);
	const playFrom = useRef(0);
	const [failed, setFailed] = useState(false);
	const [edits, setEdits] = useState<Partial<Record<Clip["id"], string[]>>>({});
	const [undo, setUndo] = useState<string[] | null>(null);
	const current = copy[clip.id];
	const shots = edits[clip.id] ?? current.shots;
	const changed = current.shots.some((shot, i) => shots[i] !== shot);
	const prompt = timedPrompt(clip, shots);

	const hasJob = Boolean(w.jobId);
	const playExample = useCallback((item: Clip | null) => {
		if (item) result.current?.querySelector("video")?.pause();
		setInline(item);
	}, []);

	useEffect(() => {
		if (w.jobId) {
			setInline(null);
			viewer.current?.close();
			result.current?.scrollIntoView({ block: "start" });
		}
	}, [w.jobId]);

	useEffect(() => {
		const observer = new IntersectionObserver(([entry]) => {
			setReturnVisible(
				Boolean(entry && !entry.isIntersecting && entry.boundingClientRect.bottom < 0),
			);
		});
		observer.observe(field.current!);
		return () => observer.disconnect();
	}, []);
	function focusEditor() {
		const input = field.current;
		input?.focus({ preventScroll: true });
		const editor = input?.closest("section");
		if (!editor) return;
		// Include the matching film when there's room above the controls.
		requestAnimationFrame(() => {
			const { top, height } = editor.getBoundingClientRect();
			editor.scrollIntoView({
				block: top < 0 && height < window.innerHeight - 90 ? "end" : "nearest",
			});
		});
	}
	function apply({ preview, ...edit }: PromptEdit, restore = false) {
		if (locked) return;
		const { prompt, duration, aspectRatio } = w.draft;
		const same =
			edit.prompt === prompt &&
			(edit.duration === undefined || edit.duration === duration) &&
			(edit.aspectRatio === undefined || edit.aspectRatio === aspectRatio);
		if (!same || restore) {
			setPrevious(
				restore
					? null
					: {
							prompt,
							...(preview && preview !== feature ? { preview: feature } : {}),
							...(edit.duration ? { duration, aspectRatio } : {}),
						},
			);
			w.onChange(edit);
		}
		if (preview) setFeature(preview);
		setInline(null);
		viewer.current?.close();
		focusEditor();
	}
	function suggest() {
		const index =
			copy[CLIPS[idea]!.id].prompt === w.draft.prompt ? (idea + 1) % CLIPS.length : idea;
		setIdea((index + 1) % CLIPS.length);
		const item = CLIPS[index]!;
		apply({ prompt: copy[item.id].prompt, preview: item });
	}
	useEffect(() => {
		if (expanded) closeButton.current?.focus({ preventScroll: true });
	}, [expanded]);
	useEffect(() => {
		if (!expanded) return;
		const video = player.current!;
		if (playFrom.current > 0) video.currentTime = playFrom.current;
		viewer.current?.querySelector('li[aria-current="step"]')?.scrollIntoView({ block: "nearest" });
		const stop = () => {
			if (document.hidden) video.pause();
		};
		const media = window.matchMedia("(prefers-reduced-motion: reduce)");
		const network = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
		if (!media.matches && !network?.saveData && !document.hidden) void video.play().catch(() => {});
		document.addEventListener("visibilitychange", stop);
		return () => {
			document.removeEventListener("visibilitychange", stop);
			video.pause();
		};
	}, [expanded, clip]);
	function replay(seconds: number) {
		const video = player.current!;
		if (video.error) {
			setFailed(false);
			video.load();
		}
		video.currentTime = seconds;
		void video.play().catch(() => undefined);
		const bounds = video.getBoundingClientRect();
		if (
			bounds.top < (Number.parseFloat(getComputedStyle(video).scrollMarginBlockStart) || 0) ||
			bounds.bottom > window.innerHeight
		)
			video.scrollIntoView({ block: "center" });
	}

	function select(item: Clip, start = 0) {
		playFrom.current = start;
		setInline(null);
		result.current?.querySelector("video")?.pause();
		if (!viewer.current?.open) viewer.current?.showModal();
		setExpanded(true);
		setUndo(null);
		setFailed(false);
		setActive(item.starts.findLastIndex((time) => time <= start));
		setClip(item);
	}

	function update(values: string[]) {
		setEdits({ ...edits, [clip.id]: values });
		setUndo(null);
	}

	return (
		<>
			<OpeningReel
				copy={copy}
				locale={locale}
				clip={feature}
				blocked={expanded || hasJob || !!inline}
				locked={locked}
				choose={(next) => {
					setInline(null);
					setFeature(next);
				}}
				open={() => select(feature)}
				usePrompt={() => apply({ prompt: copy[feature.id].prompt })}
			>
				{children}
			</OpeningReel>
			<SeedanceComposer
				w={w}
				reference={reference}
				field={field}
				plan={plan}
				locale={locale}
				copy={copy}
				useOpening={suggest}
				clearPrompt={() => apply({ prompt: "" })}
				undo={previous ? () => apply(previous, true) : null}
				clearUndo={() => setPrevious(null)}
			/>
			{w.jobId && (
				<div
					ref={result}
					className={styles.result}
					data-clarity-mask="true"
					onPlayCapture={() => {
						setInline(null);
						player.current?.pause();
					}}
				>
					<VideoJob key={w.jobId} jobId={w.jobId} />
				</div>
			)}

			<ExampleGallery
				copy={copy}
				locale={locale}
				inline={inline}
				play={playExample}
				locked={locked}
				open={select}
				usePrompt={(item) => apply({ prompt: copy[item.id].prompt, preview: item })}
			/>
			<dialog
				className={styles.viewer}
				ref={viewer}
				onClose={() => setExpanded(false)}
				aria-label={copy.examples}
				closedby="any"
			>
				{expanded && (
					<div className={styles.screening}>
						<div className={styles.viewerHead}>
							<h2>{current.title}</h2>
							<button
								type="button"
								aria-label={t("previous")}
								onClick={() =>
									select(CLIPS[(CLIPS.indexOf(clip) + CLIPS.length - 1) % CLIPS.length]!)
								}
							>
								<ChevronLeft size={19} />
							</button>
							<button
								type="button"
								aria-label={t("next")}
								onClick={() => select(CLIPS[(CLIPS.indexOf(clip) + 1) % CLIPS.length]!)}
							>
								<ChevronRight size={19} />
							</button>
							<button
								data-test="seedance-close"
								ref={closeButton}
								type="button"
								aria-label={copy.close}
								onClick={() => viewer.current?.close()}
							>
								<X size={19} />
							</button>
						</div>
						<div className={styles.stage}>
							<div className={styles.player}>
								<video
									key={clip.id}
									ref={player}
									aria-label={current.description}
									src={clipPath(clip, ".mp4")}
									poster={clipPath(clip, ".webp")}
									width="1600"
									height="900"
									muted
									controls
									controlsList="nodownload noremoteplayback"
									playsInline
									preload="none"
									onPlay={() => result.current?.querySelector("video")?.pause()}
									onTimeUpdate={(event) => {
										if (event.currentTarget !== player.current) return;
										const time = event.currentTarget.currentTime;
										setActive(clip.starts.findLastIndex((start) => time >= start));
									}}
									onError={(event) => {
										if (event.currentTarget === player.current && event.currentTarget.error)
											setFailed(true);
									}}
								>
									<track
										kind="captions"
										label={copy.language}
										srcLang={locale}
										src={clipPath(clip, `.${locale}.vtt`)}
									/>
								</video>
								<span className={styles.sample}>{copy.sample}</span>
								{failed && (
									<button type="button" className={styles.retry} onClick={() => replay(0)}>
										<RotateCcw size={16} aria-hidden />
										{copy.retry}
									</button>
								)}
							</div>

							<div className={styles.strip}>
								{CLIPS.map((item) => (
									<button
										key={item.id}
										aria-pressed={clip === item}
										type="button"
										data-test="seedance-thumb"
										onClick={() => (clip === item ? replay(0) : select(item))}
									>
										<img src={clipPath(item, "-thumb.webp")} width="420" height="236" alt="" />
										<span>{copy[item.id].title}</span>
									</button>
								))}
							</div>
						</div>
						<section
							className={styles.editor}
							aria-labelledby="shot-prompts"
							data-clarity-mask="true"
						>
							<div className={styles.heading}>
								<h2 id="shot-prompts">{copy.prompts}</h2>
								<button
									type="button"
									disabled={!changed && !undo}
									onClick={() => {
										if (undo) update(undo);
										else {
											update(current.shots);
											setUndo(shots);
										}
									}}
								>
									{undo ? <Undo2 size={14} aria-hidden /> : <RotateCcw size={14} aria-hidden />}
									{undo ? copy.undo : copy.reset}
								</button>
							</div>
							<p className={styles.hint}>{copy.hint}</p>
							<ol className={styles.shots}>
								{clip.starts.map((start, index) => (
									<li key={clip.id + start} aria-current={active === index ? "step" : undefined}>
										<button
											type="button"
											onClick={() => replay(start)}
											aria-label={
												copy.jump + " " + timeRange(clip, index) + " · " + current.moves[index]
											}
										>
											<Play size={11} fill="currentColor" aria-hidden />
											<span>{timeRange(clip, index)}</span>
											<strong>{current.moves[index]}</strong>
										</button>
										<textarea
											aria-label={copy.scene + " " + (index + 1) + " · " + current.moves[index]}
											value={shots[index]}
											maxLength={3000}
											rows={3}
											onFocus={() => player.current?.pause()}
											onChange={(event) =>
												update(
													shots.map((shot, i) => (i === index ? event.currentTarget.value : shot)),
												)
											}
										/>
										<button
											type="button"
											disabled={locked || !shots[index]?.trim()}
											onClick={() => apply({ prompt: shots[index]!.trim(), preview: clip })}
											className={styles.useShot}
										>
											{copy.useShot} <ArrowUpRight size={14} aria-hidden />
										</button>
									</li>
								))}
							</ol>
							<PromptActions
								key={clip.id}
								{...{ clip, locale, copy, prompt, locked }}
								apply={() =>
									apply({
										prompt,
										duration: clip.seconds,
										aspectRatio: clip.aspectRatio,
										preview: clip,
									})
								}
							/>
						</section>
					</div>
				)}
			</dialog>
			{returnVisible && !expanded && !w.jobId && (
				<button
					type="button"
					className={styles.returnEditor}
					data-clarity-mask="true"
					aria-label={copy.back}
					onClick={focusEditor}
				>
					<span>{w.draft.prompt.trim() || copy.back}</span>
					<ArrowUpRight size={17} aria-hidden />
				</button>
			)}
		</>
	);
}
