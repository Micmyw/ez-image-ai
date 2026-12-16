"use client";

import { ChevronsLeftRight, MoveHorizontal, ZoomIn, ZoomOut } from "lucide-react";
import { useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent } from "react";

import styles from "./tools.module.css";

type Position = { x: number; y: number };

const clamp = (value: number) => Math.min(1, Math.max(0, value));

export function Comparison({
	before,
	after,
	left,
	right,
	alt,
	width,
	height,
	initialSplit = 44,
	example = false,
	focus = { x: 0.5, y: 0.5 },
}: {
	before?: string;
	after: string;
	left?: string;
	right?: string;
	alt: string;
	width: number;
	height: number;
	initialSplit?: number;
	example?: boolean;
	focus?: Position;
}) {
	const [split, setSplit] = useState(initialSplit);
	const [inspect, setInspect] = useState(false);
	const [center, setCenter] = useState(focus);

	function move(event: PointerEvent<HTMLDivElement>) {
		if (!inspect || !event.isPrimary) return;
		const bounds = event.currentTarget.getBoundingClientRect();
		setCenter({
			x: clamp((event.clientX - bounds.left) / bounds.width),
			y: clamp((event.clientY - bounds.top) / bounds.height),
		});
	}

	function navigate(event: KeyboardEvent<HTMLButtonElement>) {
		if (!inspect) return;
		const step = event.shiftKey ? 0.1 : 0.025;
		switch (event.key) {
			case "ArrowLeft":
				setCenter({ ...center, x: clamp(center.x - step) });
				break;
			case "ArrowRight":
				setCenter({ ...center, x: clamp(center.x + step) });
				break;
			case "ArrowUp":
				setCenter({ ...center, y: clamp(center.y - step) });
				break;
			case "ArrowDown":
				setCenter({ ...center, y: clamp(center.y + step) });
				break;
			case "Escape":
				setInspect(false);
				break;
			default:
				return;
		}
		event.preventDefault();
	}

	// The magnifier reuses the same decoded photos and clip boundary. Only
	// its CSS window moves, so it never creates a second full-size canvas.
	const layers = (decorative: boolean) => (
		<>
			<img
				src={after}
				alt={decorative ? "" : alt}
				width={width}
				height={height}
				draggable={false}
			/>
			{before && <img src={before} alt="" width={width} height={height} draggable={false} />}
		</>
	);
	return (
		<div
			className={styles.comparison}
			data-inspect={inspect}
			style={
				{
					"--split": (before ? split : 0) + "%",
					"--photo-ratio": width / height,
					"--lens-x": center.x * 100 + "%",
					"--lens-y": center.y * 100 + "%",
				} as CSSProperties
			}
		>
			{layers(false)}
			{before && (
				<>
					{split > 0 && <span className={styles.left}>{left}</span>}
					{split < 100 && <span className={styles.right}>{right}</span>}
					<span aria-hidden className={styles.divider}>
						<ChevronsLeftRight size={20} />
					</span>
					<input
						aria-label="Compare before and after"
						type="range"
						min={0}
						max={100}
						value={split}
						disabled={inspect}
						aria-valuetext={`${split}% original, ${100 - split}% result`}
						onChange={(event) => setSplit(event.target.valueAsNumber)}
					/>
				</>
			)}
			{example && !inspect && (
				<span className={styles.dragCaption}>
					<MoveHorizontal size={16} />
					Drag to compare
				</span>
			)}
			{inspect && (
				<div
					className={styles.inspector}
					aria-hidden
					onPointerDown={(event) => {
						event.preventDefault();
						event.currentTarget.setPointerCapture(event.pointerId);
						move(event);
					}}
					onPointerMove={move}
				>
					<span className={styles.lens}>
						<span>{layers(true)}</span>
					</span>
				</div>
			)}
			<button
				type="button"
				className={styles.inspectButton}
				aria-label="Inspect details"
				aria-pressed={inspect}
				title={
					inspect
						? "Move with your pointer or arrow keys. Escape closes."
						: "Inspect details at 2.5×"
				}
				onClick={(event) => {
					setInspect(!inspect);
					event.currentTarget.focus({ preventScroll: true });
				}}
				onKeyDown={navigate}
			>
				{inspect ? <ZoomOut size={18} /> : <ZoomIn size={18} />}
				<span>{inspect ? "Done" : "2.5×"}</span>
				{inspect && <span className="sr-only">Use arrow keys to move and Escape to close.</span>}
			</button>
		</div>
	);
}
