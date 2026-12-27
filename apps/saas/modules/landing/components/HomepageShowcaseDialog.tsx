"use client";

import { observeOfferExposure } from "@payments/hooks/use-starter-exposure";
import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { useCookieConsent } from "@shared/hooks/cookie-consent";
import {
	ArrowLeftRightIcon,
	ArrowRightIcon,
	ClapperboardIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	ImageIcon,
	MoveVerticalIcon,
	PauseIcon,
	PlayIcon,
	RotateCcwIcon,
	Volume2Icon,
	VolumeXIcon,
} from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";

import { type HomepageShowcaseCopy, type HomepageShowcaseSlide } from "../lib/homepage-showcase";
import { isPublicPhotoStyle } from "../lib/quick-start-ideas";
import { HomepageStarterOffer } from "./HomepageStarterOffer";
import { SharePhotoStyle } from "./SharePhotoStyle";

export function HomepageShowcaseDialogContent({
	slides,
	copy,
	index,
	select,
	open,
	showPicker,
	titleRef,
}: {
	slides: HomepageShowcaseSlide[];
	copy: HomepageShowcaseCopy;
	index: number;
	select: (index: number) => void;
	open: boolean;
	showPicker: boolean;
	titleRef: RefObject<HTMLHeadingElement | null>;
}) {
	const slide = slides[index];
	const swipe = useRef<{ x: number; y: number } | null>(null);
	const wheel = useRef({ last: 0, distance: 0, changed: false });
	const picker = useRef<HTMLDivElement>(null);
	const { analyticsAllowed } = useCookieConsent();
	useEffect(() => {
		if (!showPicker || !analyticsAllowed || !picker.current) return;
		return observeOfferExposure(picker.current, () => {
			void trackBrowserGrowthEvent({ name: "portrait_showcase_viewed" });
		});
	}, [showPicker, analyticsAllowed]);

	if (!slide) return null;
	const mediaLabel =
		slide.kind === "video"
			? copy.video
			: slide.kind === "storyboard"
				? copy.storyboard
				: copy.image;
	const position = `${String(index + 1).padStart(2, "0")} / ${String(slides.length).padStart(2, "0")}`;
	const step = (direction: number) => select((index + direction + slides.length) % slides.length);
	return (
		<>
			<div
				className="homepage-showcase-media"
				data-kind={slide.kind}
				onTouchStart={(event) => {
					const start = event.touches[0];
					swipe.current =
						event.touches.length === 1 && start && !(event.target as Element).closest("button, a")
							? { x: start.clientX, y: start.clientY }
							: null;
				}}
				onTouchCancel={() => {
					swipe.current = null;
				}}
				onTouchEnd={(event) => {
					const start = swipe.current;
					swipe.current = null;
					const end = event.changedTouches[0];
					if (!showPicker || !start || !end || event.touches.length > 0) return;
					const dy = end.clientY - start.y;
					if (Math.abs(dy) > 46 && Math.abs(dy) > 1.5 * Math.abs(end.clientX - start.x))
						step(dy < 0 ? 1 : -1);
				}}
				onWheel={(event) => {
					const dialog = event.currentTarget.closest("dialog");
					if (
						!showPicker ||
						!dialog ||
						dialog.scrollHeight > dialog.clientHeight + 1 ||
						event.ctrlKey ||
						Math.abs(event.deltaY) <= Math.abs(event.deltaX)
					)
						return;
					const input = wheel.current;
					// A trackpad gesture emits a long tail of small events. Advance once per gesture.
					if (
						event.timeStamp - input.last > 200 ||
						Math.sign(input.distance) !== Math.sign(event.deltaY)
					) {
						input.distance = 0;
						input.changed = false;
					}
					input.last = event.timeStamp;
					input.distance += event.deltaY * (event.deltaMode === 0 ? 1 : 20);
					if (Math.abs(input.distance) >= 54 && !input.changed) {
						input.changed = true;
						step(input.distance > 0 ? 1 : -1);
					}
				}}
			>
				<div className="homepage-showcase-scene" key={slide.key}>
					{slide.kind === "video" ? (
						open && <ShowcaseVideo slide={slide} copy={copy} />
					) : (
						<ShowcaseImage slide={slide} copy={copy} />
					)}
				</div>
				<span className="homepage-showcase-sample">
					{slide.kind === "video" ? (
						<PlayIcon size={12} aria-hidden="true" />
					) : slide.kind === "storyboard" ? (
						<ClapperboardIcon size={12} aria-hidden="true" />
					) : (
						<ImageIcon size={12} aria-hidden="true" />
					)}
					{mediaLabel}
					<span aria-hidden="true">{position}</span>
					{showPicker && <MoveVerticalIcon aria-hidden="true" size={13} />}
				</span>
			</div>
			<div className="homepage-showcase-body">
				<div className="homepage-showcase-heading">
					<div aria-live="polite" aria-atomic="true">
						<p className="homepage-showcase-eyebrow">
							<span>{copy.eyebrow}</span>
							{(slide.kind === "portrait" || slide.kind === "storyboard") && (
								<span className="homepage-showcase-caption">
									{mediaLabel} · {position}
								</span>
							)}
						</p>
						<h2
							ref={titleRef}
							id="homepage-showcase-title"
							tabIndex={-1}
							className="homepage-showcase-title"
							data-showcase-title=""
						>
							{slide.title}
						</h2>
						<p id="homepage-showcase-description" className="homepage-showcase-description">
							{slide.description}
						</p>
					</div>
					<div className="gap-x-2 sm:flex-col sm:items-stretch flex flex-wrap items-center">
						<a
							href={slide.href}
							className="homepage-showcase-cta"
							data-showcase-create=""
							data-showcase-prompt={slide.prompt}
							data-test="showcase-create"
						>
							{slide.action}
							<ArrowRightIcon size={17} aria-hidden="true" />
						</a>
						{showPicker && isPublicPhotoStyle(slide.key) && (
							<SharePhotoStyle key={slide.key} styleId={slide.key} />
						)}
					</div>
				</div>
				{showPicker && <HomepageStarterOffer offer={copy.starter} />}
				{showPicker && (
					<div className="homepage-showcase-navigation">
						<button
							type="button"
							className="homepage-showcase-arrow"
							aria-label={copy.previous}
							onClick={() => step(-1)}
						>
							<ChevronLeftIcon aria-hidden="true" />
						</button>
						<div ref={picker} className="homepage-showcase-picker" aria-label={copy.eyebrow}>
							{slides.map((item, itemIndex) => (
								<button
									key={item.key}
									type="button"
									aria-label={item.label}
									aria-pressed={index === itemIndex}
									onClick={() => select(itemIndex)}
								>
									<img src={item.thumbnail} alt="" width={144} height={102} loading="lazy" />
									<span>{item.label}</span>
									{item.kind === "video" && <PlayIcon size={11} aria-hidden="true" />}
									{item.kind === "storyboard" && <ClapperboardIcon size={11} aria-hidden="true" />}
								</button>
							))}
						</div>
						<button
							type="button"
							className="homepage-showcase-arrow"
							aria-label={copy.next}
							onClick={() => step(1)}
						>
							<ChevronRightIcon aria-hidden="true" />
						</button>
					</div>
				)}
			</div>
		</>
	);
}

function ShowcaseImage({
	slide,
	copy,
}: {
	slide: Exclude<HomepageShowcaseSlide, { kind: "video" }>;
	copy: HomepageShowcaseCopy;
}) {
	const [ready, setReady] = useState(0);
	const imageReady = () => setReady((value) => value + 1);
	if (slide.kind === "storyboard")
		return (
			<div className="homepage-showcase-triptych" data-ready={ready >= slide.images.length}>
				{slide.images.map((src, index) => (
					<figure key={src}>
						<img
							src={src}
							alt={`${slide.title} ${index + 1}`}
							draggable={false}
							onLoad={imageReady}
							onError={imageReady}
						/>
						<figcaption>{["0–2s", "2–5s", "5–8s"][index]}</figcaption>
					</figure>
				))}
			</div>
		);
	if (slide.kind === "portrait")
		return (
			<div className="homepage-showcase-portrait" data-ready={ready >= 2}>
				<figure className="homepage-showcase-source">
					<img
						src={slide.before}
						alt={copy.before}
						draggable={false}
						onLoad={imageReady}
						onError={imageReady}
					/>
					<figcaption>{copy.before}</figcaption>
				</figure>
				<ArrowRightIcon className="homepage-showcase-portrait-arrow" aria-hidden="true" />
				<figure className="homepage-showcase-result">
					<img
						src={slide.poster}
						alt={slide.title}
						draggable={false}
						onLoad={imageReady}
						onError={imageReady}
					/>
					<figcaption>{copy.stylePreview}</figcaption>
				</figure>
			</div>
		);
	return (
		<div className="homepage-showcase-comparison" data-reveal="intro" suppressHydrationWarning>
			<img
				data-showcase-source="before"
				alt={copy.before}
				fetchPriority="high"
				draggable={false}
				suppressHydrationWarning
			/>
			<div className="homepage-showcase-edited">
				<img
					data-showcase-source="poster"
					alt={slide.title}
					fetchPriority="high"
					draggable={false}
					suppressHydrationWarning
				/>
			</div>
			<div className="homepage-showcase-divider" aria-hidden="true">
				<span>
					<ArrowLeftRightIcon size={19} />
				</span>
			</div>

			<input
				type="range"
				min={0}
				max={100}
				defaultValue={50}
				aria-label={copy.compare}
				aria-valuetext={`${copy.after} 50%`}
				data-showcase-after={copy.after}
				suppressHydrationWarning
			/>
			<div className="homepage-showcase-views">
				<button
					type="button"
					data-showcase-stop="100"
					aria-pressed="false"
					suppressHydrationWarning
				>
					{copy.after}
				</button>
				<button type="button" data-showcase-stop="50" aria-pressed="true" suppressHydrationWarning>
					<ArrowLeftRightIcon size={14} aria-hidden="true" />
					{copy.compare}
				</button>
				<button type="button" data-showcase-stop="0" aria-pressed="false" suppressHydrationWarning>
					{copy.before}
				</button>
			</div>
		</div>
	);
}

function ShowcaseVideo({
	slide,
	copy,
}: {
	slide: Extract<HomepageShowcaseSlide, { kind: "video" }>;
	copy: HomepageShowcaseCopy;
}) {
	const videoRef = useRef<HTMLVideoElement>(null);
	const userPaused = useRef(false);
	const [playing, setPlaying] = useState(false);
	const [muted, setMuted] = useState(true);
	const [failed, setFailed] = useState(false);
	const [time, setTime] = useState(0);
	const [duration, setDuration] = useState(0);

	useEffect(() => {
		const video = videoRef.current;
		if (!video) return;
		// Strict Mode may run setup again after cleanup released this source.
		if (video.getAttribute("src") !== slide.video) video.setAttribute("src", slide.video);
		let active = true;
		const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
		const syncPlayback = () => {
			if (document.visibilityState !== "visible" || motion.matches || userPaused.current)
				video.pause();
			else
				void video.play().catch(() => {
					if (active) setPlaying(false);
				});
		};
		syncPlayback();
		document.addEventListener("visibilitychange", syncPlayback);
		motion.addEventListener("change", syncPlayback);
		return () => {
			active = false;
			document.removeEventListener("visibilitychange", syncPlayback);
			motion.removeEventListener("change", syncPlayback);
			video.pause();
			video.removeAttribute("src");
			video.load();
		};
	}, [slide.video]);

	function togglePlayback() {
		const video = videoRef.current;
		if (!video) return;
		if (playing) {
			userPaused.current = true;
			video.pause();
		} else {
			userPaused.current = false;
			if (failed) {
				setFailed(false);
				video.load();
			}
			void video.play().catch(() => setPlaying(false));
		}
	}
	const seconds = (value: number) =>
		`${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, "0")}`;
	return (
		<div className="homepage-showcase-player">
			{/* Motion examples have equivalent text descriptions immediately below the player. */}
			{/* oxlint-disable-next-line jsx-a11y/media-has-caption */}
			<video
				ref={videoRef}
				src={slide.video}
				poster={slide.poster}
				muted={muted}
				loop
				playsInline
				preload="metadata"
				aria-label={slide.title}
				onPlay={() => setPlaying(true)}
				onPause={() => setPlaying(false)}
				onError={() => {
					setFailed(true);
					setPlaying(false);
				}}
				onLoadedMetadata={(event) =>
					setDuration(
						Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0,
					)
				}
				onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
			/>
			{!playing && (
				<button
					type="button"
					className="homepage-showcase-play"
					onClick={togglePlayback}
					aria-label={failed ? copy.retry : copy.play}
				>
					{failed ? <RotateCcwIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
				</button>
			)}
			<div className="homepage-showcase-controls">
				<button
					type="button"
					aria-label={playing ? copy.pause : copy.play}
					onClick={togglePlayback}
				>
					{playing ? (
						<PauseIcon size={17} aria-hidden="true" />
					) : (
						<PlayIcon size={17} aria-hidden="true" />
					)}
				</button>
				<span className="homepage-showcase-time" aria-hidden="true">
					{seconds(time)} / {seconds(duration)}
				</span>
				<progress aria-label={copy.progress} max={duration || 1} value={time} />
				<button
					type="button"
					aria-label={muted ? copy.unmute : copy.mute}
					onClick={() => setMuted((current) => !current)}
				>
					{muted ? (
						<VolumeXIcon size={18} aria-hidden="true" />
					) : (
						<Volume2Icon size={18} aria-hidden="true" />
					)}
				</button>
			</div>
		</div>
	);
}
