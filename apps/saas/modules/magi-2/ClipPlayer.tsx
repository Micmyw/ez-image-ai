"use client";

import { ChevronDown, Play, RotateCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { CLIP_FILES, CLIP_ROOT, type Clip } from "./clips";

import styles from "./studio.module.css";

type Quality = "web" | "original";

// Mount only the selected video. Playback preferences belong to the viewer,
// and never change the resolution, audio or duration of a generation.
export function ClipPlayer({ clip }: { clip: Clip }) {
	const t = useTranslations("magi");
	const video = useRef<HTMLVideoElement>(null);
	const intent = useRef({ inView: false, stopped: false, resume: false, attempt: 0 });
	const [quality, setQuality] = useState<Quality>("web");
	const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
	const switching = useRef<{ time: number; playing: boolean } | null>(null);
	const title = t(`${clip}.name`);
	const poster = `/images/magi-2/${clip}-1440.webp`;

	function start(el: HTMLVideoElement) {
		const state = intent.current;
		state.stopped = false;
		const attempt = ++state.attempt;
		state.resume = false;
		if (el.error) el.load();
		setStatus((old) => (old === "ready" ? old : "loading"));
		void el.play().catch((error: unknown) => {
			// A pause, source switch, or unmount can interrupt an outstanding play.
			if (el !== video.current || attempt !== state.attempt) return;
			if (error instanceof DOMException && error.name === "AbortError") {
				setStatus((old) => (old === "loading" ? "idle" : old));
				return;
			}
			state.stopped = true;
			setStatus(el.error ? "error" : "idle");
		});
	}

	useEffect(() => {
		const el = video.current;
		if (!el) return;
		const state = intent.current;
		const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
		const connection = (navigator as Navigator & { connection?: { saveData?: boolean } })
			.connection;
		const sync = () => {
			const visible = state.inView && !document.hidden;
			if (!visible) {
				if (!el.paused) {
					state.resume = el.muted;
					state.attempt++;
					setStatus((old) => (old === "loading" ? "idle" : old));
					el.pause();
				}
				return;
			}
			if (state.stopped || !el.muted || reduced.matches || connection?.saveData) return;
			if (
				el.paused &&
				(state.resume || el.networkState === HTMLMediaElement.NETWORK_EMPTY || el.readyState === 0)
			)
				start(el);
		};
		const observer = new IntersectionObserver(
			([entry]) => {
				state.inView = Boolean(entry && entry.isIntersecting && entry.intersectionRatio >= 0.24);
				sync();
			},
			{ threshold: [0, 0.24] },
		);
		observer.observe(el);
		document.addEventListener("visibilitychange", sync);
		return () => {
			state.attempt++;
			observer.disconnect();
			document.removeEventListener("visibilitychange", sync);
			el.pause();
		};
	}, []);

	// A slow or interrupted first play must not leave a disabled spinner forever.
	useEffect(() => {
		const el = video.current;
		if (status !== "loading" || !el) return;
		const timer = window.setTimeout(() => {
			intent.current.attempt++;
			intent.current.stopped = true;
			el.pause();
			setStatus("error");
		}, 15000);
		return () => window.clearTimeout(timer);
	}, [quality, status]);

	function changeQuality(value: Quality) {
		const el = video.current;
		if (!el || value === quality) return;
		intent.current.attempt++;
		// Reuse the media element so the native volume and mute controls keep their values.
		// Choosing a resolution before the first tap must not bypass data saver.
		if (status === "error") {
			// A fresh selection is an explicit way out of a failed source.
			switching.current = null;
			setStatus("idle");
		} else if (!el.paused || el.readyState > 0 || switching.current) {
			switching.current = { time: switching.current?.time ?? el.currentTime, playing: !el.paused };
		} else {
			setStatus("idle");
		}
		setQuality(value);
	}

	useLayoutEffect(() => {
		const el = video.current;
		if (!el || !switching.current) return;
		if (switching.current.playing) start(el);
	}, [quality]);

	return (
		<div className={styles.movie} data-test="shot-preview" data-own="false">
			<video
				ref={video}
				width={1280}
				height={720}
				src={CLIP_ROOT + CLIP_FILES[clip][quality]}
				poster={poster}
				aria-label={t(`${clip}.alt`)}
				controls={status === "ready"}
				controlsList="nodownload"
				preload={status === "ready" ? "metadata" : "none"}
				playsInline
				muted
				loop
				onLoadedMetadata={(e) => {
					const saved = switching.current;
					if (!saved) return;
					switching.current = null;
					const el = e.currentTarget;
					if (saved.time > 0) el.currentTime = Math.min(saved.time, el.duration);
				}}
				onPlaying={() => {
					intent.current.stopped = false;
					setStatus("ready");
				}}
				onPlay={() => {
					intent.current.stopped = false;
					intent.current.resume = false;
				}}
				onPause={(e) => {
					if (!e.currentTarget.paused || switching.current) return;
					if (!intent.current.resume) intent.current.stopped = true;
					setStatus((old) => (old === "loading" ? "idle" : old));
				}}
				onError={(e) => {
					if (!e.currentTarget.error) return;
					intent.current.stopped = true;
					setStatus("error");
				}}
			/>
			<div className={styles.overlay}>
				<h3 aria-live="polite">{title}</h3>
				<label>
					<select
						aria-label={t("playbackQuality")}
						value={quality}
						onChange={(e) => changeQuality(e.currentTarget.value as Quality)}
					>
						<option value="web">720p</option>
						<option value="original">1080p</option>
					</select>
					<ChevronDown size={13} aria-hidden />
				</label>
			</div>
			{status !== "ready" && (
				<button
					type="button"
					className={styles.play}
					disabled={status === "loading"}
					aria-label={t(
						status === "error"
							? "retryVideo"
							: status === "loading"
								? "videoLoading"
								: "playExample",
					)}
					onClick={() => {
						const el = video.current;
						if (!el) return;
						if (status === "error" && !el.error) el.load();
						start(el);
					}}
				>
					{status === "error" ? (
						<>
							<RotateCw size={19} aria-hidden />
							{t("retryVideo")}
						</>
					) : status === "loading" ? (
						<>
							<span className={styles.spinner} aria-hidden />
							<span className={styles.loadingText}>{t("videoLoading")}</span>
						</>
					) : (
						<Play size={23} fill="currentColor" aria-hidden />
					)}
				</button>
			)}
		</div>
	);
}
