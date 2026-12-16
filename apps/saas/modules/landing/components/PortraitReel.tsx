"use client";

import { ArrowUpRightIcon, Undo2Icon } from "lucide-react";
import { useRef, useState, useSyncExternalStore, type PointerEvent } from "react";

import frames from "../lib/portrait-frames.json";
import { hasPhotoEditor, subscribePhotoEditor } from "../lib/prompt-selection";
import { useLandingPromptSelection } from "../lib/use-landing-prompt-selection";

import styles from "./portrait-reel.module.css";

const looks = ["orbit", "reef", "ink"] as const;
type Look = (typeof looks)[number];
type Frame = keyof typeof frames;
type LookCopy = { label: string; prompt: string; alt: string };

const sizes = "(max-width: 840px) 100vw, (min-width: 1740px) 1400px, 80vw";

function fullFrame(key: Frame) {
	const variants = frames[key];
	return {
		src: variants[1280],
		srcSet: ([768, 1280, 1664] as const)
			.map((width) => variants[width] + " " + width + "w")
			.join(", "),
		sizes,
		width: 1664,
		height: 936,
	};
}

export function PortraitReel({
	copy,
	original,
	action,
}: {
	copy: Record<Look, LookCopy> & { group: string; sourceAlt: string };
	original: string;
	action: string;
}) {
	const ready = useSyncExternalStore(subscribePhotoEditor, hasPhotoEditor, () => false);
	const apply = useLandingPromptSelection();
	const [current, setCurrent] = useState<Look>("orbit");
	const [source, setSource] = useState(false);
	const [visible, setVisible] = useState<Frame>("orbit");

	const start = useRef<{ x: number; y: number; id: number } | null>(null);
	const active = source ? "source" : current;
	const pending = active !== visible;

	function select(key: Look) {
		setSource(false);
		setCurrent(key);
	}
	function step(delta: number) {
		select(looks[(looks.indexOf(current) + delta + looks.length) % looks.length]!);
	}
	function beginSwipe(event: PointerEvent<HTMLFieldSetElement>) {
		if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest("button")) {
			start.current = null;
			return;
		}
		event.currentTarget.setPointerCapture(event.pointerId);
		start.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
	}
	function endSwipe(event: PointerEvent<HTMLFieldSetElement>) {
		const first = start.current;
		start.current = null;
		if (!first || event.pointerId !== first.id) return;
		const dx = event.clientX - first.x;
		if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(event.clientY - first.y) * 1.5)
			step(dx < 0 ? 1 : -1);
	}

	return (
		<fieldset
			className={styles.reel}
			data-portrait=""
			data-look={active}
			aria-label={copy.group}
			onPointerDown={beginSwipe}
			onPointerCancel={() => {
				start.current = null;
			}}
			onPointerUp={endSwipe}
		>
			<div className={styles.screen} aria-busy={pending}>
				<img
					key={visible}
					{...fullFrame(visible)}
					fetchPriority={visible === "orbit" ? "high" : "auto"}
					alt={visible === "source" ? copy.sourceAlt : copy[visible].alt}
					draggable={false}
				/>
				{pending && (
					<img
						key={active}
						{...fullFrame(active)}
						aria-hidden="true"
						alt=""
						className={styles.incoming}
						onLoad={() => setVisible(active)}
						onError={() => {
							if (visible !== "source") select(visible);
							else setSource(true);
						}}
					/>
				)}
			</div>
			<button
				type="button"
				className={styles.original}
				aria-pressed={source}
				onClick={() => {
					setSource(!source);
				}}
			>
				<img src={frames.source[160]} width="160" height="90" alt="" draggable={false} />
				{original}
			</button>
			<div className={styles.deck}>
				<div className={styles.caption} aria-live="polite">
					<span>{source ? original : copy[current].label}</span>
				</div>
				<div className={styles.strip}>
					{looks.map((key) => (
						<button
							type="button"
							key={key}
							onClick={() => select(key)}
							onKeyDown={(event) => {
								if (event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
								if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
									event.preventDefault();
									const next =
										(looks.indexOf(key) + (event.key === "ArrowRight" ? 1 : -1) + looks.length) %
										looks.length;
									select(looks[next]!);
									event.currentTarget.parentElement
										?.querySelectorAll("button")
										[next]?.focus({ preventScroll: true });
								}
							}}
							aria-label={copy[key].label}
							aria-pressed={!source && key === current}
						>
							<img src={frames[key][160]} width="160" height="90" alt="" draggable={false} />
						</button>
					))}
				</div>
				<button
					type="button"
					className={styles.apply}
					disabled={!source && (!ready || pending)}
					onClick={() => (source ? setSource(false) : apply(copy[current].prompt, "if-empty"))}
				>
					{source ? (
						<>
							<Undo2Icon size={16} aria-hidden="true" />
							{copy[current].label}
						</>
					) : (
						<>
							{action} <ArrowUpRightIcon size={16} aria-hidden="true" />
						</>
					)}
				</button>
			</div>
		</fieldset>
	);
}
