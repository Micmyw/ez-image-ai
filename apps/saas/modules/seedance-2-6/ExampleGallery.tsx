"use client";

import { ArrowUpRight, ChevronRight, Play, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { StudioCopy } from "./messages.server";
import { CLIPS, clipPath, shotPath, timeRange, type Clip } from "./studio";

import styles from "./cinema.module.css";

type Props = {
	copy: StudioCopy;
	locale: string;
	inline: Clip | null;
	play: (item: Clip | null) => void;
	locked: boolean;
	open: (item: Clip, start: number) => void;
	usePrompt: (item: Clip) => void;
};

function Film({
	item,
	active,
	copy,
	locale,
	play,
	position,
}: { item: Clip; active: boolean; position: (seconds: number) => void } & Pick<
	Props,
	"copy" | "locale" | "play"
>) {
	const ref = useRef<HTMLVideoElement>(null);
	const screen = useRef<HTMLDivElement>(null);
	const from = useRef(0);
	const [shot, setShot] = useState(0);
	const [failed, setFailed] = useState(false);
	const story = copy[item.id];
	function seek(seconds: number) {
		from.current = seconds;
		position(seconds);
		setFailed(false);
		if (!active) {
			play(item);
			return;
		}
		const el = ref.current;
		if (!el) return;
		if (el.error) el.load();
		el.currentTime = seconds;
		void el.play().catch(() => {});
	}
	useEffect(() => {
		const el = ref.current;
		if (!el || !active) return;
		el.currentTime = from.current;
		void el.play().catch(() => {});
		const stop = () => {
			if (document.hidden) el.pause();
		};
		const observer = new IntersectionObserver(([entry]) => {
			if (!entry || entry.isIntersecting || ref.current !== el) return;
			el.pause();
			// Keep the current shot while reading below it. Release the player on the way back up.
			if (entry.boundingClientRect.top > 0) play(null);
		});
		observer.observe(el);
		document.addEventListener("visibilitychange", stop);
		return () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", stop);
			el.pause();
		};
	}, [active, play]);
	return (
		<div className={styles.film}>
			<div ref={screen} className={styles.filmScreen}>
				{active ? (
					<video
						ref={ref}
						src={clipPath(item, ".mp4")}
						poster={clipPath(item, ".webp")}
						controls
						playsInline
						preload="none"
						controlsList="nodownload noremoteplayback"
						aria-label={story.description}
						onError={() => setFailed(true)}
						onTimeUpdate={(ev) => {
							const time = ev.currentTarget.currentTime;
							position(time);
							setShot(item.starts.findLastIndex((t) => time >= t));
						}}
					>
						<track
							kind="captions"
							label={copy.language}
							srcLang={locale}
							src={clipPath(item, `.${locale}.vtt`)}
						/>
					</video>
				) : (
					<button
						type="button"
						className={styles.still}
						onClick={() => seek(0)}
						data-test="seedance-inline"
						aria-label={copy.watch + " · " + story.title}
					>
						<img
							src={clipPath(item, ".webp")}
							width={1600}
							height={item.id === "orbit" ? 686 : 900}
							alt={story.description}
							loading="lazy"
						/>
						<i>
							<Play size={23} fill="currentColor" aria-hidden />
						</i>
						<span>0:{item.seconds}</span>
					</button>
				)}
				{active && failed && (
					<button className={styles.retry} type="button" onClick={() => seek(from.current)}>
						<RotateCcw size={16} />
						{copy.retry}
					</button>
				)}
				<span className={styles.label}>{copy.sample}</span>
			</div>
			<div className={styles.cuts}>
				{item.starts.map((start, index) => (
					<button
						type="button"
						key={start}
						data-test="seedance-cue"
						aria-current={active && index === shot ? "step" : undefined}
						aria-label={copy.jump + " " + timeRange(item, index) + " · " + story.moves[index]}
						onClick={() => {
							seek(start);
							screen.current?.scrollIntoView({ block: "nearest" });
						}}
					>
						<img src={shotPath(item, index)} alt="" width={360} height={202} loading="lazy" />
						<span>
							<time dateTime={"PT" + start + "S"}>{timeRange(item, index).split("–")[0]}</time>
							{story.moves[index]}
						</span>
					</button>
				))}
			</div>
		</div>
	);
}

export function ExampleGallery({ copy, locale, inline, play, locked, open, usePrompt }: Props) {
	const playhead = useRef(0);
	return (
		<section className={styles.gallery} aria-labelledby="seedance-examples">
			<div className={styles.galleryHead}>
				<h2 id="seedance-examples">{copy.examples}</h2>
				<p>{copy.browse}</p>
			</div>
			{CLIPS.map((item) => {
				const story = copy[item.id];
				return (
					<article
						key={item.id}
						className={styles.story}
						data-film={item.id}
						aria-labelledby={"story-" + item.id}
					>
						<Film
							position={(seconds) => {
								playhead.current = seconds;
							}}
							item={item}
							copy={copy}
							locale={locale}
							active={inline === item}
							play={play}
						/>
						<div className={styles.notes}>
							<p className={styles.kind}>{story.topic}</p>
							<h3 id={"story-" + item.id}>{story.title}</h3>
							<p className={styles.direction}>{story.direction}</p>
							<blockquote>{story.prompt}</blockquote>
							<div className={styles.commands}>
								<button
									type="button"
									disabled={locked}
									className={styles.remix}
									data-test="seedance-use-prompt"
									onClick={() => usePrompt(item)}
								>
									{copy.usePrompt} <ArrowUpRight size={16} aria-hidden />
								</button>
								<button
									type="button"
									data-test="seedance-view"
									onClick={() =>
										open(
											item,
											inline === item
												? (item.starts.findLast((t) => t <= playhead.current) ?? 0)
												: 0,
										)
									}
								>
									{copy.viewShots}
									<ChevronRight size={16} aria-hidden />
								</button>
							</div>
						</div>
					</article>
				);
			})}
		</section>
	);
}
