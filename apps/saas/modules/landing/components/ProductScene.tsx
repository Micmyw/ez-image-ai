"use client";

import { ArrowLeftRightIcon, ArrowUpRightIcon, MoveVerticalIcon } from "lucide-react";
import { type CSSProperties, type PointerEvent, useEffect, useRef, useState } from "react";

import artwork from "../lib/product-scene.json";
import {
	useLandingPromptSelection,
	usePromptEditorReady,
} from "../lib/use-landing-prompt-selection";

import styles from "./product-scene.module.css";

type Copy = {
	title: string;
	prompt: string;
	original: string;
	edited: string;
	hint: string;
	before: string;
	after: string;
	compare: string;
	drag: string;
	action: string;
};

function SceneImage({ name, alt }: { name: keyof typeof artwork; alt: string }) {
	const variants = artwork[name];
	return (
		<img
			src={variants[1280]}
			srcSet={Object.entries(variants)
				.map(([width, src]) => src + " " + width + "w")
				.join(", ")}
			sizes="(min-width: 1536px) 1376px, 96vw"
			width={1664}
			height={936}
			loading="lazy"
			decoding="async"
			alt={alt}
			draggable={false}
		/>
	);
}

export function ProductScene({ copy }: { copy: Copy }) {
	const stage = useRef<HTMLElement>(null);
	const image = useRef<HTMLDivElement>(null);
	const touch = useRef<{ x: number; y: number; id: number } | null>(null);
	const [position, setPosition] = useState(62);
	const [manual, setManual] = useState(false);
	const apply = useLandingPromptSelection();
	const ready = usePromptEditorReady();

	// Keep wheel/touch scrolling native. An explicit comparison always wins over page motion.
	useEffect(() => {
		const section = stage.current;
		const panel = image.current;
		if (!section || !panel) return;
		const motion = matchMedia("(prefers-reduced-motion: reduce)");
		const copyOverPhoto = matchMedia("(min-width: 921px)");
		let pending = 0;
		function measure() {
			pending = 0;
			if (motion.matches || !section || !panel) return;
			const rect = section.getBoundingClientRect();
			const extra = rect.height - panel.offsetHeight;
			const start = innerHeight * 0.56;
			const end = Math.min(90, innerHeight * 0.11) - extra;
			const progress = Math.min(1, Math.max(0, (start - rect.top) / (start - end)));
			// Start just beyond the text when the caption sits over the image.
			const initial = copyOverPhoto.matches ? 35 : 10;
			setPosition(Math.round(initial + (100 - initial) * progress));
		}
		function schedule() {
			if (!pending) pending = requestAnimationFrame(measure);
		}
		function stop() {
			window.removeEventListener("scroll", schedule);
			window.removeEventListener("resize", schedule);
			cancelAnimationFrame(pending);
			pending = 0;
		}
		const observer = new IntersectionObserver(([entry]) => {
			stop();
			if (!entry?.isIntersecting) {
				if (manual) setManual(false);
				return;
			}
			if (manual || motion.matches) return;
			window.addEventListener("scroll", schedule, { passive: true });
			window.addEventListener("resize", schedule);
			schedule();
		});
		observer.observe(section);
		const motionChanged = () => {
			if (manual) return;
			if (motion.matches) {
				stop();
				setPosition(62);
			} else {
				observer.unobserve(section);
				observer.observe(section);
			}
		};
		motion.addEventListener("change", motionChanged);
		return () => {
			stop();
			observer.disconnect();
			motion.removeEventListener("change", motionChanged);
		};
	}, [manual]);

	function change(next: number) {
		setManual(true);
		setPosition(next);
	}

	// Native ranges may fire input on touch-down, before the browser recognizes a vertical pan.
	// Keep the scroll-driven reveal until a tap or horizontal drag is confirmed.
	function compareByTouch(event: PointerEvent<HTMLInputElement>) {
		const start = touch.current;
		if (!start || start.id !== event.pointerId) return;
		const dx = Math.abs(event.clientX - start.x);
		const dy = Math.abs(event.clientY - start.y);
		if (event.type === "pointerup") touch.current = null;
		const tapped = event.type === "pointerup" && dx < 7 && dy < 7;
		if (!tapped && (dx < 7 || dx < dy * 1.3)) return;
		const { left, width } = event.currentTarget.getBoundingClientRect();
		change(Math.max(0, Math.min(100, Math.round((100 * (event.clientX - left)) / width))));
	}

	return (
		<section
			className={styles.story}
			id="before-after"
			ref={stage}
			aria-labelledby="product-scene-title"
			data-editor-dock-clear=""
		>
			<div className={styles.frame} ref={image}>
				<div className={styles.photo} data-test="before-after-frame">
					<SceneImage name="catalog" alt={copy.original} />
					<div className={styles.edit} style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}>
						<SceneImage name="ad" alt={copy.edited} />
					</div>
					{position > 0 && position < 100 && (
						<div
							className={styles.line}
							data-over-copy={position < 35 || undefined}
							aria-hidden="true"
							style={{ "--split": position + "%" } as CSSProperties}
						>
							<ArrowLeftRightIcon size={22} />
						</div>
					)}
					<input
						type="range"
						min={0}
						max={100}
						value={position}
						aria-label={copy.drag}
						aria-valuetext={copy.after + " " + position + "%"}
						onPointerDown={(event) => {
							touch.current =
								event.isPrimary && event.pointerType === "touch"
									? { x: event.clientX, y: event.clientY, id: event.pointerId }
									: null;
						}}
						onPointerMove={compareByTouch}
						onPointerUp={compareByTouch}
						onPointerCancel={() => {
							touch.current = null;
						}}
						onChange={(event) => {
							if (!touch.current) change(event.currentTarget.valueAsNumber);
						}}
					/>
					<div className={styles.controls}>
						<button type="button" aria-pressed={position === 100} onClick={() => change(100)}>
							{copy.after}
						</button>
						<button
							type="button"
							aria-pressed={position !== 100 && position !== 0}
							onClick={() => change(62)}
						>
							{copy.compare}
						</button>
						<button type="button" aria-pressed={position === 0} onClick={() => change(0)}>
							{copy.before}
						</button>
					</div>
				</div>
				<div className={styles.copy}>
					{!manual && (
						<div className={styles.hint}>
							<MoveVerticalIcon size={16} aria-hidden="true" />
							{copy.hint}
						</div>
					)}
					<div className={styles.drag}>
						<ArrowLeftRightIcon size={16} aria-hidden="true" />
						{copy.drag}
					</div>
					<h2 id="product-scene-title">{copy.title}</h2>
					<p>{copy.prompt}</p>
					<button type="button" disabled={!ready} onClick={() => apply(copy.prompt)}>
						{copy.action} <ArrowUpRightIcon size={16} aria-hidden="true" />
					</button>
				</div>
			</div>
		</section>
	);
}
