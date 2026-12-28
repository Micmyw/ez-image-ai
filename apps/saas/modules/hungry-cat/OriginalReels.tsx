"use client";

import { useCookieConsent } from "@shared/hooks/cookie-consent";
import { ChevronLeft, ChevronRight, ExternalLink, Play, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { trackCat } from "./analytics";
import { BreakfastStoryboard } from "./BreakfastStoryboard";
import { references, type OriginalPost } from "./references";

import styles from "./reels.module.css";

const platforms = ["Instagram", "TikTok", "Storyboard"] as const;
type Tab = (typeof platforms)[number];

export function OriginalReels() {
	const [tab, setTab] = useState<Tab>("Instagram");
	const [positions, setPositions] = useState({ Instagram: 0, TikTok: 0 });
	const [requested, setRequested] = useState(false);
	const { analyticsAllowed } = useCookieConsent();
	const platform = tab === "Storyboard" ? "Instagram" : tab;
	const posts = references.filter((p) => p.platform === platform);
	const index = positions[platform];
	const current = posts[index];

	function choose(next: Tab, position = 0) {
		if (next === "Storyboard") {
			trackCat({ step: "storyboard_selected" });
		} else {
			const post = references.filter((p) => p.platform === next)[position];
			setPositions({ ...positions, [next]: position });
			setRequested(true);
			trackCat({ step: "reference_selected", reference: post.key });
		}
		setTab(next);
	}

	return (
		<section className={styles.showcase} aria-label="Trend references">
			<fieldset className={styles.tabs} aria-label="Preview source">
				{platforms.map((name) => (
					<button
						type="button"
						key={name}
						aria-pressed={tab === name}
						onClick={() => {
							if (name !== tab) choose(name, name === "Storyboard" ? 0 : positions[name]);
							else if (name !== "Storyboard" && !requested && !analyticsAllowed)
								choose(name, index);
						}}
					>
						{name}
					</button>
				))}
			</fieldset>
			{tab === "Storyboard" ? (
				<BreakfastStoryboard />
			) : (
				<div className={styles.original}>
					<div className={styles.navigation}>
						<button
							type="button"
							aria-label={"Previous " + platform + " reference"}
							onClick={() => choose(platform, (index + posts.length - 1) % posts.length)}
						>
							<ChevronLeft size={20} />
						</button>
						<div aria-live="polite" aria-atomic="true">
							<strong>{current.label}</strong>
							<span>
								{index + 1} / {posts.length}
							</span>
						</div>
						<button
							type="button"
							aria-label={"Next " + platform + " reference"}
							onClick={() => choose(platform, (index + 1) % posts.length)}
						>
							<ChevronRight size={20} />
						</button>
					</div>
					{requested || analyticsAllowed ? (
						<OriginalPlayer
							post={current}
							key={current.key}
							canMeasure={analyticsAllowed}
							onAlternative={() =>
								tab === "Instagram"
									? choose("Storyboard")
									: choose("Instagram", positions.Instagram)
							}
						/>
					) : (
						<button type="button" className={styles.load} onClick={() => choose(platform, index)}>
							<img src="/images/hungry-cat/bat.webp" width="531" height="944" alt="" />
							<span className={styles.still}>Storyboard still</span>
							<span className={styles.clock}>5:10am</span>
							<span className={styles.play}>
								<Play size={18} fill="currentColor" /> Load {platform} original
							</span>
						</button>
					)}
					<OriginalLink post={current} />
				</div>
			)}
		</section>
	);
}

function OriginalLink({ post, prominent = false }: { post: OriginalPost; prominent?: boolean }) {
	const track = () => trackCat({ step: "reference_opened", reference: post.key });
	return (
		<a
			className={prominent ? styles.open : styles.source}
			href={post.href}
			target="_blank"
			rel="noopener noreferrer nofollow"
			onClick={track}
			onAuxClick={(event) => {
				if (event.button === 1) track();
			}}
		>
			{prominent
				? "Open on " + post.platform
				: "Original " + (post.platform === "Instagram" ? "reel" : "TikTok") + " · @" + post.creator}
			<ExternalLink size={14} aria-hidden />
		</a>
	);
}

type PlayerProps = { post: OriginalPost; canMeasure: boolean; onAlternative: () => void };

function OriginalPlayer({ post, canMeasure, onAlternative }: PlayerProps) {
	const frame = useRef<HTMLIFrameElement>(null);
	const seen = useRef(false);
	const played = useRef(false);
	const [attempt, setAttempt] = useState(0);
	const [height, setHeight] = useState(616);
	const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

	useEffect(() => {
		const player = frame.current;
		if (!player) return;
		const origin = new URL(post.player).origin;
		let failed = false;
		function fail() {
			if (failed) return;
			failed = true;
			setStatus("error");
			trackCat({ step: "reference_error", reference: post.key });
		}
		const timer = window.setTimeout(fail, 15000);
		function ready() {
			window.clearTimeout(timer);
			setStatus("ready");
		}
		function receive(event: MessageEvent) {
			if (
				failed ||
				event.origin !== origin ||
				!event.source ||
				event.source !== player?.contentWindow
			)
				return;
			let message = event.data;
			if (typeof message === "string") {
				if (message.length > 4096) return;
				try {
					message = JSON.parse(message);
				} catch {
					return;
				}
			}
			if (!message || typeof message !== "object") return;
			if (post.platform === "Instagram") {
				if (message.type === "MOUNTED") ready();
				const value = message.details?.height;
				if (message.type === "MEASURE" && Number.isFinite(value) && value >= 340 && value <= 830) {
					setHeight(Math.ceil(value));
				}
				return;
			}
			if (message["x-tiktok-player"] !== true) return;
			if (message.type === "onPlayerError") fail();
			if (message.type === "onPlayerReady") ready();
			if (message.type === "onStateChange" && message.value === 1 && !played.current) {
				played.current = true;
				ready();
				trackCat({ step: "tiktok_played", reference: post.key });
			}
		}
		window.addEventListener("message", receive);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("message", receive);
		};
	}, [post, attempt]);

	useEffect(() => {
		const player = frame.current;
		if (
			!player ||
			!canMeasure ||
			status !== "ready" ||
			seen.current ||
			!("IntersectionObserver" in window)
		)
			return;
		let timer: number | undefined;
		let visible = false;
		function schedule() {
			window.clearTimeout(timer);
			if (!visible || document.visibilityState !== "visible" || seen.current) return;
			timer = window.setTimeout(() => {
				if (document.visibilityState !== "visible" || !visible || seen.current) return;
				seen.current = true;
				trackCat({ step: "reference_viewed", reference: post.key });
			}, 1000);
		}
		const observer = new IntersectionObserver(
			([entry]) => {
				visible = entry.intersectionRatio >= 0.5;
				schedule();
			},
			{ threshold: 0.5 },
		);
		observer.observe(player);
		document.addEventListener("visibilitychange", schedule);
		return () => {
			clearTimeout(timer);
			observer.disconnect();
			document.removeEventListener("visibilitychange", schedule);
		};
	}, [post, status, canMeasure]);

	const boxStyle = post.platform === "Instagram" ? { height } : { aspectRatio: "9 / 16" };
	return (
		<div className={styles.box} style={boxStyle}>
			{status === "error" ? (
				<div className={styles.fallback}>
					<output>
						<strong>This {post.platform} video couldn’t load here.</strong>
					</output>
					<p>
						{post.label} · @{post.creator}
					</p>
					<OriginalLink prominent post={post} />
					<button type="button" onClick={onAlternative}>
						{post.platform === "TikTok" ? "Watch an Instagram reel" : "View storyboard"}
					</button>
					<button
						type="button"
						onClick={() => {
							setStatus("loading");
							setAttempt((n) => n + 1);
						}}
					>
						<RotateCcw size={15} /> Retry {post.platform}
					</button>
				</div>
			) : (
				<>
					{status === "loading" && (
						<output className={styles.loading}>Loading {post.platform}…</output>
					)}
					<iframe
						ref={frame}
						key={attempt}
						title={`${post.platform} original · ${post.label}`}
						allow="autoplay; fullscreen; picture-in-picture"
						allowFullScreen
						referrerPolicy="no-referrer"
						src={post.player}
					/>
				</>
			)}
		</div>
	);
}
