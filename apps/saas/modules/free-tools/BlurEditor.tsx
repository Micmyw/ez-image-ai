"use client";

import {
	Brush,
	Circle,
	Download,
	Eye,
	LoaderCircle,
	Redo2,
	Scan,
	SlidersHorizontal,
	Square,
	Undo2,
} from "lucide-react";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";

import {
	clamp,
	type Effect,
	type Mark,
	photoRenderer,
	type Point,
	sampleMark,
	type Shape,
} from "./blur";
import { encode, readPhoto, release, saveFile, surface } from "./canvas";
import { readableError, resultName, ToolError } from "./files";
import { ToolSlider } from "./ToolSlider";

import styles from "./tools.module.css";

const shapes = [
	["brush", "Brush", Brush],
	["rectangle", "Rectangle", Square],
	["ellipse", "Ellipse", Circle],
] as const;
const effects = [
	["blur", "Blur"],
	["pixelate", "Pixelate"],
	["cover", "Cover"],
] as const;

function point(event: PointerEvent<HTMLCanvasElement>) {
	const bounds = event.currentTarget.getBoundingClientRect();
	return {
		x: clamp((event.clientX - bounds.left) / bounds.width),
		y: clamp((event.clientY - bounds.top) / bounds.height),
	};
}

type Loaded = {
	source: HTMLCanvasElement;
	preview: HTMLCanvasElement;
	renderer: ReturnType<typeof photoRenderer>;
};

export function BlurEditor({
	file,
	demo,
	onClear,
}: {
	file: File;
	demo: boolean;
	onClear: () => void;
}) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const [loaded, setLoaded] = useState<Loaded>();
	const [error, setError] = useState("");
	const [saving, setSaving] = useState(false);
	const [shape, setShape] = useState<Exclude<Shape, "whole">>(demo ? "ellipse" : "brush");
	const [effect, setEffect] = useState<Effect>("blur");
	const [strength, setStrength] = useState(65);
	const [size, setSize] = useState(12);
	const [history, setHistory] = useState<Mark[]>(demo ? [sampleMark] : []);
	const [count, setCount] = useState(history.length);
	const [original, setOriginal] = useState(false);
	const [cursor, setCursor] = useState<Point>();
	const [keyboard, setKeyboard] = useState(false);
	const [anchor, setAnchor] = useState<Point>();
	const drawing = useRef<Mark | null>(null);
	const frame = useRef(0);
	const keys = useRef<Point>({ x: 0.5, y: 0.5 });

	useEffect(() => {
		const controller = new AbortController();
		const target = canvas.current!;
		let photo: Loaded | undefined;
		void readPhoto(file, "blur", controller.signal)
			.then(({ canvas: source }) => {
				if (controller.signal.aborted) {
					release(source);
					return;
				}
				const ratio = Math.min(1, 1280 / Math.max(source.width, source.height));
				const preview = surface(
					Math.max(1, Math.round(source.width * ratio)),
					Math.max(1, Math.round(source.height * ratio)),
				);
				target.width = preview.canvas.width;
				target.height = preview.canvas.height;
				preview.drawImage(source, 0, 0, target.width, target.height);
				photo = {
					source,
					preview: preview.canvas,
					renderer: photoRenderer(preview.canvas, target),
				};
				setLoaded(photo);
			})
			.catch((reason) => {
				if (!controller.signal.aborted) setError(readableError(reason));
			});
		return () => {
			controller.abort();
			cancelAnimationFrame(frame.current);
			if (photo) {
				photo.renderer.dispose();
				release(photo.preview);
				release(photo.source);
			}
		};
	}, [file]);

	useEffect(() => {
		if (!loaded) return;
		try {
			loaded.renderer.draw(original ? [] : history.slice(0, count));
		} catch (reason) {
			setError(readableError(reason));
		}
	}, [loaded, history, count, original]);

	function start(at: Point) {
		if (!loaded || original || saving) return;
		if (shape !== "brush") setAnchor(at);
		drawing.current = { effect, shape, strength, size, points: [at] };
		update(at);
	}
	function update(at: Point) {
		const mark = drawing.current;
		if (!mark) return;
		if (mark.shape === "brush") {
			const last = mark.points.at(-1)!;
			if (last.x !== at.x || last.y !== at.y) mark.points.push(at);
		} else mark.points[1] = at;
		cancelAnimationFrame(frame.current);
		frame.current = requestAnimationFrame(() => {
			try {
				loaded?.renderer.draw(history.slice(0, count), mark);
			} catch (reason) {
				setError(readableError(reason));
			}
		});
	}
	function cancel() {
		setAnchor(undefined);
		cancelAnimationFrame(frame.current);
		drawing.current = null;
		loaded?.renderer.draw(original ? [] : history.slice(0, count));
	}
	function add(mark: Mark) {
		setHistory([...history.slice(0, count), mark]);
		setCount(count + 1);
		setOriginal(false);
	}
	function finish() {
		setAnchor(undefined);
		const mark = drawing.current;
		if (!mark) return;
		cancelAnimationFrame(frame.current);
		drawing.current = null;
		if (
			mark.shape !== "brush" &&
			(mark.points[0]!.x === mark.points[1]!.x || mark.points[0]!.y === mark.points[1]!.y)
		) {
			cancel();
			return;
		}
		add(mark);
	}
	function onKey(event: KeyboardEvent<HTMLCanvasElement>) {
		if (original || saving || event.ctrlKey || event.metaKey) return;
		const step = event.shiftKey ? 0.05 : 0.01;
		const { x, y } = keys.current;
		switch (event.key) {
			case "ArrowLeft":
				keys.current = { x: clamp(x - step), y };
				break;
			case "ArrowRight":
				keys.current = { x: clamp(x + step), y };
				break;
			case "ArrowUp":
				keys.current = { x, y: clamp(y - step) };
				break;
			case "ArrowDown":
				keys.current = { x, y: clamp(y + step) };
				break;
			case "Enter":
				if (drawing.current) finish();
				else start(keys.current);
				break;
			case "Escape":
				cancel();
				break;
			default:
				return;
		}
		event.preventDefault();
		setKeyboard(true);
		setCursor(keys.current);
		update(keys.current);
	}
	function stepHistory(direction: -1 | 1) {
		const next = count + direction;
		if (saving || next < 0 || next > history.length) return;
		if (drawing.current) cancel();
		setCount(next);
		setOriginal(false);
		const last = history[next - 1];
		if (last?.effect === effect) setStrength(last.strength);
	}
	function historyKey(event: KeyboardEvent<HTMLDivElement>) {
		if (!(event.metaKey || event.ctrlKey) || event.altKey || saving) return;
		const key = event.key.toLowerCase();
		if (key !== "z" && key !== "y") return;
		event.preventDefault();
		stepHistory(key === "y" || event.shiftKey ? 1 : -1);
	}
	async function download() {
		if (!loaded || !count) return;
		setSaving(true);
		setError("");
		let result: HTMLCanvasElement | undefined;
		let renderer: ReturnType<typeof photoRenderer> | undefined;
		try {
			const { source } = loaded;
			result = surface(source.width, source.height).canvas;
			renderer = photoRenderer(source, result);
			renderer.draw(history.slice(0, count));
			const blob = await encode(result, "image/png");
			if (!canvas.current) return;
			if (blob.size > 100_000_000)
				throw new ToolError("Try a smaller photo. The result is larger than 100 MB.");
			saveFile(blob, resultName(file.name, "image/png", "blur"));
		} catch (reason) {
			setError(readableError(reason));
		} finally {
			renderer?.dispose();
			if (result) release(result);
			setSaving(false);
		}
	}
	const diameter = loaded ? size * Math.min(1, loaded.preview.height / loaded.preview.width) : 0;
	return (
		<div className={styles.editor} onKeyDownCapture={historyKey}>
			<div className={styles.stage}>
				<div className={styles.toolbar}>
					<button
						type="button"
						aria-label="Undo"
						aria-keyshortcuts="Control+z Meta+z"
						title="Undo (Ctrl/⌘ Z)"
						disabled={!count || saving}
						onClick={() => stepHistory(-1)}
					>
						<Undo2 size={18} />
					</button>
					<button
						type="button"
						aria-label="Redo"
						aria-keyshortcuts="Control+Shift+z Meta+Shift+z Control+y"
						title="Redo (Ctrl/⌘ Shift Z)"
						disabled={count === history.length || saving}
						onClick={() => stepHistory(1)}
					>
						<Redo2 size={18} />
					</button>
					<button
						type="button"
						disabled={!count || saving}
						aria-pressed={original}
						onClick={() => setOriginal(!original)}
					>
						<Eye size={16} />
						{original ? "Show edits" : "Original"}
					</button>
					<button type="button" onClick={onClear} disabled={saving}>
						Change photo
					</button>
				</div>
				<div className={styles.drawing}>
					{!loaded && !error && <LoaderCircle className={styles.spin} aria-label="Opening photo" />}
					<div className={styles.canvasBox}>
						<canvas
							ref={canvas}
							hidden={!loaded}
							tabIndex={0}
							aria-label="Photo editing canvas"
							aria-describedby="draw-help"
							data-brush={shape === "brush" && !original && !saving}
							onPointerLeave={() => {
								if (!keyboard) setCursor(undefined);
							}}
							onPointerDown={(event) => {
								if (!event.isPrimary || event.button !== 0) return;
								event.currentTarget.setPointerCapture(event.pointerId);
								setKeyboard(false);
								setCursor(point(event));
								start(point(event));
							}}
							onPointerMove={(event) => {
								if (!event.isPrimary) return;
								const active = event.currentTarget.hasPointerCapture(event.pointerId);
								if (active || (event.pointerType !== "touch" && shape === "brush")) {
									setKeyboard(false);
									setCursor(point(event));
								}
								if (active) update(point(event));
							}}
							onPointerUp={(event) => {
								if (event.currentTarget.hasPointerCapture(event.pointerId)) {
									update(point(event));
									finish();
									if (event.pointerType === "touch") setCursor(undefined);
								}
							}}
							onPointerCancel={() => {
								cancel();
								setCursor(undefined);
							}}
							onKeyDown={onKey}
							onFocus={(event) => {
								if (event.currentTarget.matches(":focus-visible")) {
									setKeyboard(true);
									setCursor(keys.current);
								}
							}}
							onBlur={() => {
								setKeyboard(false);
								setCursor(undefined);
								if (drawing.current) cancel();
							}}
						/>
						{cursor && anchor && !original && (
							<span
								className={styles.selection}
								aria-hidden
								style={{
									left: Math.min(anchor.x, cursor.x) * 100 + "%",
									top: Math.min(anchor.y, cursor.y) * 100 + "%",
									width: Math.abs(anchor.x - cursor.x) * 100 + "%",
									height: Math.abs(anchor.y - cursor.y) * 100 + "%",
									borderRadius: shape === "ellipse" ? "50%" : 0,
								}}
							/>
						)}
						{cursor && !original && (keyboard || shape === "brush") && (
							<span
								aria-hidden
								className={styles.cursor}
								style={{
									left: cursor.x * 100 + "%",
									top: cursor.y * 100 + "%",
									width: shape === "brush" ? diameter + "%" : undefined,
								}}
							/>
						)}
					</div>
				</div>
				<p className={styles.note} id="draw-help">
					{original
						? "Viewing the original. Choose Show edits to continue."
						: shape === "brush"
							? "Paint over the parts you want to hide."
							: "Drag from one corner of the area to the opposite corner."}
					<span className={keyboard && !original ? undefined : "sr-only"}>
						{" "}
						Use arrow keys to move and Enter to start or finish. Escape cancels.
					</span>
				</p>
				{error && (
					<p role="alert" className={styles.warning}>
						{error}
					</p>
				)}
			</div>
			<fieldset className={styles.controls} disabled={!loaded || saving || original}>
				<h2>
					<SlidersHorizontal size={18} />
					Effect
				</h2>
				<fieldset className={styles.segments} aria-label="Effect">
					{effects.map(([value, label]) => (
						<button
							key={value}
							type="button"
							aria-pressed={effect === value}
							onClick={() => {
								setEffect(value);
								const last = history[count - 1];
								if (last?.effect === value) setStrength(last.strength);
							}}
						>
							<i className={styles.swatch} data-effect={value} aria-hidden />
							{label}
						</button>
					))}
				</fieldset>
				<fieldset className={styles.segments} aria-label="Selection shape">
					{shapes.map(([value, label, Icon]) => (
						<button
							key={value}
							type="button"
							aria-pressed={shape === value}
							onClick={() => setShape(value)}
						>
							<Icon size={16} />
							{label}
						</button>
					))}
				</fieldset>
				{effect !== "cover" && (
					<label className={styles.field}>
						<span>
							Strength <output>{strength}%</output>
						</span>
						<ToolSlider
							label="Strength"
							value={strength}
							onChange={(value) => {
								setStrength(value);
								if (history[count - 1]?.effect === effect)
									setHistory(
										history
											.slice(0, count)
											.map((entry, i) => (i === count - 1 ? { ...entry, strength: value } : entry)),
									);
							}}
						/>
					</label>
				)}
				{shape === "brush" && (
					<label className={styles.field}>
						<span>
							Brush size <output>{size}%</output>
						</span>
						<ToolSlider label="Brush size" min={1} max={55} value={size} onChange={setSize} />
					</label>
				)}
				<button
					type="button"
					className={styles.secondary}
					onClick={() => add({ effect, shape: "whole", strength, size, points: [] })}
				>
					<Scan size={17} /> Apply to whole image
				</button>
				<p className={styles.note}>
					Use Cover for sensitive text. Solid covers stay on top of other effects.
				</p>
				<button type="button" className={styles.primary} disabled={!count} onClick={download}>
					<Download size={18} /> {saving ? "Saving…" : "Download PNG"}
				</button>
			</fieldset>
		</div>
	);
}
