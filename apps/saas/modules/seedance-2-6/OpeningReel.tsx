"use client";

import { ArrowUpRight, Pause, Play, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type { StudioCopy } from "./messages.server";
import { CLIPS, clipPath, coverPath, FEATURED, shotPath, type Clip } from "./studio";

import styles from "./cinema.module.css";

const sequence = [FEATURED, CLIPS[0], CLIPS[1]] as const;
const inPoint = { eye: 24.1, runway: 9.4, orbit: 17.5 };

type Props = {
	children: ReactNode;
	clip: Clip;
	copy: StudioCopy;
	locale: string;
	blocked: boolean;
	locked: boolean;
	choose: (clip: Clip) => void;
	open: () => void;
	usePrompt: () => void;
};

export function OpeningReel({
	children,
	clip,
	copy,
	locale,
	blocked,
	locked,
	choose,
	open,
	usePrompt,
}: Props) {
	const box = useRef<HTMLElement>(null);
	const player = useRef<HTMLVideoElement>(null);
	const touch = useRef<{ x: number; y: number } | null>(null);
	const [automatic, setAutomatic] = useState(false);
	const [visible, setVisible] = useState(false);
	const [playing, setPlaying] = useState(false);
	const [paused, setPaused] = useState(false);
	const [ended, setEnded] = useState(false);
	const [failure, setFailure] = useState(false);
	const details = copy[clip.id];
	useEffect(() => {
		const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
		const network = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
		const update = () => setAutomatic(!motion.matches && !network?.saveData);
		let inView = false;
		const visibility = () => setVisible(inView && !document.hidden);
		const observer = new IntersectionObserver(
			([entry]) => {
				inView = Boolean(entry?.isIntersecting && entry.intersectionRatio >= 0.15);
				visibility();
			},
			{ threshold: [0, 0.15] },
		);
		observer.observe(box.current!);
		motion.addEventListener("change", update);
		document.addEventListener("visibilitychange", visibility);
		update();
		return () => {
			observer.disconnect();
			motion.removeEventListener("change", update);
			document.removeEventListener("visibilitychange", visibility);
		};
	}, []);
	useEffect(() => {
		const el = player.current;
		if (!el) return;
		// Start the muted cover at the reveal. The full player always opens at zero.
		el.currentTime = inPoint[clip.id];
		setPlaying(false);
		setEnded(false);
		setFailure(false);
		return () => el.pause();
	}, [clip, blocked]);
	useEffect(() => {
		const el = player.current;
		if (!el) return;
		if (!visible || paused || !automatic) el.pause();
		else if (!el.ended) void el.play().catch(() => {});
	}, [clip, blocked, automatic, paused, visible]);

	function toggle() {
		const el = player.current;
		if (!el) return;
		if (!el.paused) {
			el.pause();
			setPaused(true);
			return;
		}
		if (el.ended || ended) {
			el.currentTime = inPoint[clip.id];
			setEnded(false);
		}
		setPaused(false);
		void el.play().catch(() => {});
	}
	function change(next: Clip) {
		if (next === clip && !blocked) return;
		setPaused(false);
		choose(next);
	}
	return (
		<header
			ref={box}
			className={styles.reel}
			data-film={clip.id}
			onTouchStart={(event) => {
				const first = event.touches[0];
				touch.current =
					first && event.touches.length === 1 ? { x: first.clientX, y: first.clientY } : null;
			}}
			onTouchEnd={(event) => {
				const start = touch.current;
				touch.current = null;
				const finish = event.changedTouches[0];
				if (!start || !finish) return;
				const dx = finish.clientX - start.x;
				if (Math.abs(dx) > 50 && Math.abs(dx) > 1.7 * Math.abs(finish.clientY - start.y)) {
					change(
						sequence[
							(sequence.indexOf(clip) + (dx < 0 ? 1 : -1) + sequence.length) % sequence.length
						]!,
					);
				}
			}}
		>
			<div className={styles.backdrop} aria-hidden>
				<img
					key={clip.id}
					src={coverPath(clip)}
					width={1600}
					height={clip.id === "orbit" ? 686 : 900}
					alt=""
					fetchPriority="high"
				/>
				{!blocked && (
					<video
						key={"preview-" + clip.id}
						ref={player}
						muted
						playsInline
						preload="none"
						poster={coverPath(clip)}
						src={clipPath(clip, ".mp4")}
						onPlaying={() => setPlaying(true)}
						onPause={() => setPlaying(false)}
						onEnded={() => setEnded(true)}
						onError={() => setFailure(true)}
						hidden={failure}
					>
						<track
							kind="captions"
							label={copy.language}
							srcLang={locale}
							src={clipPath(clip, `.${locale}.vtt`)}
						/>
					</video>
				)}
			</div>
			<div className={styles.titles}>{children}</div>
			<div className={styles.controls}>
				<div className={styles.links}>
					<button className={styles.watch} data-test="seedance-watch" type="button" onClick={open}>
						<i>
							<Play fill="currentColor" size={16} aria-hidden />
						</i>
						{copy.watch} <span>0:{clip.seconds}</span>
					</button>
					<button
						className={styles.use}
						data-test="seedance-feature-prompt"
						type="button"
						onClick={usePrompt}
						disabled={locked}
					>
						{copy.usePrompt} <ArrowUpRight size={17} aria-hidden />
					</button>
				</div>
				<div className={styles.selector}>
					<fieldset className={styles.reels} aria-label={copy.examples}>
						{sequence.map((item) => (
							<button
								type="button"
								key={item.id}
								data-test="seedance-feature"
								aria-pressed={item === clip}
								title={copy[item.id].title}
								aria-label={copy[item.id].title}
								onClick={() => change(item)}
							>
								<img
									src={item.id === "orbit" ? shotPath(item, 2) : clipPath(item, "-thumb.webp")}
									width={100}
									height={56}
									alt=""
								/>
							</button>
						))}
					</fieldset>
					{!blocked && !failure && (
						<button
							type="button"
							className={styles.motion}
							aria-label={playing ? copy.pause : copy.play}
							title={playing ? copy.pause : copy.play}
							onClick={toggle}
						>
							{playing ? (
								<Pause size={16} fill="currentColor" />
							) : ended ? (
								<RotateCcw size={16} />
							) : (
								<Play size={15} fill="currentColor" />
							)}
						</button>
					)}
					<span className={styles.caption} aria-live="polite">
						{details.title}
					</span>
				</div>
			</div>
		</header>
	);
}
