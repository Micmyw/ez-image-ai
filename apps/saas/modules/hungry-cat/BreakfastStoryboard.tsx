"use client";

import { Pause, Play, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { scenes, storyFrame, storyLength } from "./studio";

import styles from "./studio.module.css";

const base = "/images/hungry-cat/";
const frames = [...new Set(scenes.flatMap((scene) => scene.frames.map(([, file]) => file)))];

export function BreakfastStoryboard() {
	const [position, setPosition] = useState(0);
	const elapsed = useRef(0);
	const [playing, setPlaying] = useState(false);
	const [original, setOriginal] = useState(false);
	const [poster, setPoster] = useState(true);
	const { scene, file, alt } = storyFrame(position, poster);
	const ended = position === storyLength;

	useEffect(() => {
		if (!playing) return;
		const start = performance.now() - elapsed.current;
		let timer: number;
		const tick = () => {
			elapsed.current = Math.min(storyLength, performance.now() - start);
			setPosition(elapsed.current);
			if (elapsed.current >= storyLength) setPlaying(false);
			else timer = window.setTimeout(tick, Math.min(100, storyLength - elapsed.current));
		};
		tick();
		const stop = () => {
			if (document.hidden) setPlaying(false);
		};
		document.addEventListener("visibilitychange", stop);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", stop);
		};
	}, [playing]);

	function seek(ms: number) {
		elapsed.current = ms;
		setPosition(ms);
	}

	function toggle() {
		setOriginal(false);
		setPoster(false);
		if (ended) seek(0);
		setPlaying(!playing);
	}

	const action = playing ? "Pause storyboard" : ended ? "Replay storyboard" : "Play storyboard";
	return (
		<figure className={styles.story} aria-label="Breakfast storyboard">
			<div className={styles.reel}>
				<button
					className={styles.still}
					type="button"
					aria-label={playing ? "Pause preview" : "Play preview"}
					onClick={toggle}
				>
					<img
						src={base + (original ? "photo" : file) + ".webp"}
						width={531}
						height={944}
						fetchPriority="high"
						alt={original ? "Example calico cat sitting on the carpet in daylight" : alt}
					/>
					{original ? (
						<span className={styles.fullLabel}>Example photo</span>
					) : (
						<span className={styles.clock}>{scene.clock}</span>
					)}
				</button>
				<div className={styles.rail}>
					<button
						type="button"
						className={styles.original}
						aria-label="Show example photo"
						aria-pressed={original}
						onClick={() => {
							setOriginal(!original);
							setPlaying(false);
						}}
					>
						<img src={base + "photo.webp"} alt="" width="92" height="92" />
						<span>Photo</span>
					</button>
					{scenes.map((item) => (
						<button
							className={styles.frame}
							data-frame={item.poster}
							type="button"
							key={item.clock}
							aria-label={item.clock + " — " + storyFrame(item.at, true).alt}
							aria-pressed={!original && item === scene}
							onClick={() => {
								setOriginal(false);
								setPlaying(false);
								setPoster(true);
								seek(item.at);
							}}
						>
							<img src={base + item.poster + ".webp"} width="92" height="92" alt="" />
							<span>{item.clock}</span>
						</button>
					))}
				</div>
			</div>
			<figcaption className={styles.player}>
				<button type="button" onClick={toggle} aria-label={action}>
					{playing ? (
						<Pause size={16} fill="currentColor" />
					) : ended ? (
						<RotateCcw size={17} />
					) : (
						<Play size={16} fill="currentColor" />
					)}
				</button>
				<div>
					<span>Storyboard preview</span>
					<time>0:{String(Math.floor(position / 1000)).padStart(2, "0")} / 0:15</time>
					<progress aria-label="Storyboard time" value={position} max={storyLength} />
				</div>
			</figcaption>
			{/* The first cut lasts 250 ms. Warm only the five pictures absent from the rail. */}
			<div hidden>
				{frames
					.filter((name) => !scenes.some((item) => item.poster === name))
					.map((name) => (
						<img
							key={name}
							alt=""
							fetchPriority="low"
							src={base + name + ".webp"}
							width={1}
							height={1}
						/>
					))}
			</div>
		</figure>
	);
}
