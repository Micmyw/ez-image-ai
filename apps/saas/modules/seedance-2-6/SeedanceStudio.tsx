"use client";

import { useSession } from "@auth/hooks/use-session";
import { Play, RotateCcw, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { StudioCopy } from "./messages.server";
import { PromptActions } from "./PromptActions";
import { CLIPS, clipPath, timedPrompt, timeRange, type Clip } from "./studio";

import styles from "./studio.module.css";

type Props = { copy: StudioCopy; locale: string };

export function SeedanceStudio(props: Props) {
	const { loaded, user } = useSession();
	const owner = user && !user.isAnonymous ? user.id : "guest";
	return <Storyboard {...props} key={owner} owner={loaded ? owner : null} />;
}

function Storyboard({ copy, locale, owner }: Props & { owner: string | null }) {
	const player = useRef<HTMLVideoElement>(null);
	const [clip, setClip] = useState<Clip>(CLIPS[0]);
	const [active, setActive] = useState(0);
	const [failed, setFailed] = useState(false);
	const [edits, setEdits] = useState<Partial<Record<Clip["id"], string[]>>>({});
	const [undo, setUndo] = useState<string[] | null>(null);
	const current = copy[clip.id];
	const shots = edits[clip.id] ?? current.shots;
	const changed = current.shots.some((shot, i) => shots[i] !== shot);
	const prompt = timedPrompt(clip, shots);

	useEffect(() => {
		const video = player.current!;
		const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
		const connection = (navigator as Navigator & { connection?: { saveData?: boolean } })
			.connection;
		let autoplay = !reduced.matches && !connection?.saveData;
		const stop = () => video.pause();
		const checkVisibility = () => {
			if (document.hidden) stop();
		};
		const observer = new IntersectionObserver(
			([entry]) => {
				if (!entry?.isIntersecting || entry.intersectionRatio < 0.2) {
					stop();
				} else if (autoplay && !document.hidden && video.muted) {
					autoplay = false;
					void video.play().catch(() => undefined);
				}
			},
			{ threshold: [0, 0.2] },
		);
		observer.observe(video);
		document.addEventListener("visibilitychange", checkVisibility);
		reduced.addEventListener("change", stop);
		return () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", checkVisibility);
			reduced.removeEventListener("change", stop);
			stop();
		};
	}, [clip]);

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

	function select(item: Clip) {
		if (clip === item) return replay(0);
		setUndo(null);
		setFailed(false);
		setActive(0);
		setClip(item);
	}

	function update(values: string[]) {
		setEdits({ ...edits, [clip.id]: values });
		setUndo(null);
	}

	return (
		<div className={styles.workspace}>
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
				<fieldset className={styles.strip} aria-label={copy.examples}>
					{CLIPS.map((item) => (
						<button
							type="button"
							key={item.id}
							onClick={() => select(item)}
							aria-pressed={clip === item}
						>
							<span>
								<img src={clipPath(item, "-thumb.webp")} width={420} height={236} alt="" />
								<time dateTime={`PT${item.seconds}S`}>0:{item.seconds}</time>
							</span>
							{copy[item.id].title}
						</button>
					))}
				</fieldset>
			</div>
			<section className={styles.editor} aria-labelledby="shot-prompts" data-clarity-mask="true">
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
								aria-label={copy.jump + " " + timeRange(clip, index) + " · " + current.moves[index]}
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
									update(shots.map((shot, i) => (i === index ? event.currentTarget.value : shot)))
								}
							/>
						</li>
					))}
				</ol>
				<PromptActions key={clip.id} {...{ clip, locale, owner, copy, prompt }} />
			</section>
		</div>
	);
}
