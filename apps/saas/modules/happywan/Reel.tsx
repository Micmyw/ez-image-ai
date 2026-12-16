"use client";

import {
	Captions,
	Maximize,
	Minimize,
	Pause,
	Play,
	RotateCcw,
	Volume2,
	VolumeX,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { SHOTS, shotPath, type Shot } from "./studio";

import styles from "./studio.module.css";

function clock(seconds: number) {
	return "0:" + String(Math.floor(seconds)).padStart(2, "0");
}

export function Reel({ shot, select }: { shot: Shot; select: (shot: Shot) => void }) {
	const player = useRef<HTMLVideoElement>(null);
	const frame = useRef<HTMLDivElement>(null);
	const [playing, setPlaying] = useState(false);
	const [muted, setMuted] = useState(true);
	const [captions, setCaptions] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [failed, setFailed] = useState(false);
	const [time, setTime] = useState(0);
	const intent = useRef<"auto" | "play" | "pause">("auto");
	const pendingSeek = useRef<number | null>(null);

	function play(el: HTMLVideoElement) {
		if (el.error) {
			setFailed(false);
			el.load();
		}
		void el.play().catch((error: unknown) => {
			if (el !== player.current || (error instanceof DOMException && error.name === "AbortError"))
				return;
			intent.current = "pause";
			setPlaying(false);
			setFailed(Boolean(el.error));
		});
	}

	useEffect(() => {
		const el = player.current!;
		const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
		const connection = (navigator as Navigator & { connection?: { saveData?: boolean } })
			.connection;
		let visible = false;
		const sync = () => {
			if (!visible || document.hidden) {
				if (!el.paused && !el.muted) intent.current = "pause";
				el.pause();
			} else if (
				intent.current === "play" ||
				(intent.current === "auto" && !reduced.matches && !connection?.saveData && el.muted)
			) {
				if (el.paused && !el.error) play(el);
			} else if (intent.current === "auto") el.pause();
		};
		const observer = new IntersectionObserver(
			([entry]) => {
				visible = Boolean(entry?.isIntersecting && entry.intersectionRatio >= 0.2);
				sync();
			},
			{ threshold: [0, 0.2] },
		);
		observer.observe(el);
		document.addEventListener("visibilitychange", sync);
		reduced.addEventListener("change", sync);
		return () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", sync);
			reduced.removeEventListener("change", sync);
			el.pause();
		};
	}, [shot]);

	useEffect(() => {
		const track = player.current?.textTracks[0];
		if (track) track.mode = captions ? "showing" : "disabled";
	}, [shot, captions]);

	useEffect(() => {
		const sync = () => setExpanded(document.fullscreenElement === frame.current);
		const escape = (event: KeyboardEvent) => {
			if (event.key === "Escape") setExpanded(false);
		};
		document.addEventListener("fullscreenchange", sync);
		document.addEventListener("keydown", escape);
		return () => {
			document.removeEventListener("fullscreenchange", sync);
			document.removeEventListener("keydown", escape);
		};
	}, []);

	function expand() {
		if (document.fullscreenElement === frame.current) {
			void document.exitFullscreen();
		} else if (expanded) {
			setExpanded(false);
		} else if (document.fullscreenEnabled && frame.current?.requestFullscreen) {
			void frame.current.requestFullscreen().catch(() => setExpanded(true));
		} else {
			setExpanded(true);
		}
	}

	function toggle() {
		const el = player.current!;
		if (el.paused || el.error) {
			intent.current = "play";
			play(el);
		} else {
			intent.current = "pause";
			el.pause();
		}
	}

	function seek(seconds: number) {
		const el = player.current!;
		setTime(seconds);
		if (el.readyState) el.currentTime = seconds;
		else {
			pendingSeek.current = seconds;
			el.preload = "metadata";
		}
	}

	return (
		<div className={styles.reel} ref={frame} data-expanded={expanded} data-test="happywan-reel">
			<video
				key={shot.id}
				ref={player}
				className={styles.film}
				src={shotPath(shot, ".mp4")}
				poster={shotPath(shot, ".webp")}
				aria-label={shot.description}
				width={1280}
				height={720}
				preload="none"
				muted={muted}
				playsInline
				loop
				onPlay={() => setPlaying(true)}
				onPause={(event) => {
					if (event.currentTarget === player.current) setPlaying(false);
				}}
				onTimeUpdate={(event) => setTime(Math.min(event.currentTarget.currentTime, shot.seconds))}
				onLoadedMetadata={(event) => {
					if (pendingSeek.current !== null) event.currentTarget.currentTime = pendingSeek.current;
					pendingSeek.current = null;
				}}
				onError={(event) => {
					if (event.currentTarget !== player.current || !event.currentTarget.error) return;
					setPlaying(false);
					setFailed(true);
				}}
			>
				<track kind="captions" label="English" srcLang="en" src={shotPath(shot, ".vtt")} />
			</video>
			<div className={styles.marquee}>
				<div className={styles.title}>
					<h1>
						Happy<em>Wan</em> <span>AI Video Generator</span>
					</h1>
					<p>
						Direct a 2–30 second shot from text or a photo. Choose HappyWan Prime for faster
						generation.
					</p>
				</div>
				<fieldset className={styles.filmstrip} aria-label="Example shots">
					{SHOTS.map((item) => (
						<button
							type="button"
							key={item.id}
							title={item.title + " · " + item.move}
							aria-label={item.title + ", " + item.move + ", " + item.seconds + " seconds"}
							aria-pressed={item === shot}
							onClick={() => {
								if (item === shot) {
									seek(0);
									return;
								}
								pendingSeek.current = null;
								setTime(0);
								setFailed(false);
								setPlaying(false);
								select(item);
							}}
						>
							<img src={shotPath(item, "-thumb.webp")} alt="" width="368" height="207" />
							<span>{clock(item.seconds)}</span>
						</button>
					))}
				</fieldset>
			</div>
			<div className={styles.transport}>
				<button
					type="button"
					onClick={toggle}
					aria-label={failed ? "Retry video" : playing ? "Pause example" : "Play example"}
				>
					{failed ? (
						<RotateCcw size={17} />
					) : playing ? (
						<Pause size={16} fill="currentColor" />
					) : (
						<Play size={16} fill="currentColor" />
					)}
				</button>
				<span className={styles.nowPlaying} aria-live="polite">
					<strong>{failed ? "Retry video" : shot.title}</strong>
					<small>{shot.move}</small>
				</span>
				<time>{clock(time)}</time>
				<input
					type="range"
					aria-label="Seek example"
					min="0"
					max={shot.seconds}
					step="0.1"
					value={time}
					aria-valuetext={clock(time) + " of " + clock(shot.seconds)}
					style={{ backgroundSize: (100 * time) / shot.seconds + "% 3px, 100% 3px" }}
					onChange={(event) => seek(Number(event.currentTarget.value))}
				/>
				<time>{clock(shot.seconds)}</time>
				<button
					type="button"
					aria-label={muted ? "Unmute example" : "Mute example"}
					onClick={() => {
						if (playing) intent.current = "play";
						setMuted(!muted);
					}}
				>
					{muted ? <VolumeX size={19} /> : <Volume2 size={19} />}
				</button>
				<button
					type="button"
					aria-label="English captions"
					aria-pressed={captions}
					onClick={() => setCaptions(!captions)}
				>
					<Captions size={20} />
				</button>
				<button
					type="button"
					aria-label={expanded ? "Exit full screen" : "Watch full screen"}
					onClick={expand}
				>
					{expanded ? <Minimize size={18} /> : <Maximize size={18} />}
				</button>
			</div>
		</div>
	);
}
