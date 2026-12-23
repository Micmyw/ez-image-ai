"use client";

import {
	Brush,
	ChevronLeft,
	ChevronRight,
	Circle,
	Download,
	Eye,
	LoaderCircle,
	Redo2,
	Scan,
	ScanSearch,
	SlidersHorizontal,
	Square,
	Undo2,
} from "lucide-react";
import {
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import {
	areaBounds,
	clamp,
	type Edit,
	type Effect,
	faceEllipse,
	isReviewArea,
	type Mark,
	photoRenderer,
	type Point,
	resolveMarks,
	sampleMark,
	type Shape,
} from "./blur";
import { encode, readPhoto, release, saveFile, surface } from "./canvas";
import { readableError, resultName, ToolError } from "./files";
import { ToolSlider } from "./ToolSlider";

import review from "./blur-review.module.css";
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

function renderOutput(source: HTMLCanvasElement, result: HTMLCanvasElement, marks: Mark[]) {
	const renderer = photoRenderer(source, result);
	try {
		renderer.draw(marks);
	} finally {
		renderer.dispose();
	}
}

export function BlurEditor({
	file,
	demo,
	initialIntent,
	onClear,
}: {
	file: File;
	demo: boolean;
	initialIntent?: "face" | "text" | "background";
	onClear: () => void;
}) {
	const sampleFace = demo && (!initialIntent || initialIntent === "face");
	const canvas = useRef<HTMLCanvasElement>(null);
	const output = useRef<HTMLCanvasElement>(null);
	const viewport = useRef<HTMLElement>(null);
	const reviewButton = useRef<HTMLButtonElement>(null);
	const wasReviewing = useRef(false);
	const [areaIndex, setAreaIndex] = useState<number | null>(null);
	const reviewing = areaIndex !== null;
	const [loaded, setLoaded] = useState<Loaded>();
	const [error, setError] = useState("");
	const [saving, setSaving] = useState(false);
	const [background, setBackground] = useState(initialIntent === "background");
	const [shape, setShape] = useState<Exclude<Shape, "whole">>(
		initialIntent === "text"
			? "rectangle"
			: sampleFace || initialIntent === "face" || background
				? "ellipse"
				: "brush",
	);
	const [effect, setEffect] = useState<Effect>(initialIntent === "text" ? "cover" : "blur");
	const [strength, setStrength] = useState(65);
	const [size, setSize] = useState(initialIntent === "background" ? 6 : 12);
	const [tapSize, setTapSize] = useState(24);
	const [focusSize, setFocusSize] = useState(56);
	const [history, setHistory] = useState<Edit[]>(sampleFace ? [sampleMark] : []);
	const [count, setCount] = useState(history.length);
	const lastEdit = history[count - 1];
	const lastMark = lastEdit && "effect" in lastEdit ? lastEdit : undefined;
	const nextEdit = history[count];
	// In review, never let undo silently remove an existing selection.
	const canUndo = lastEdit && (!reviewing || "coverIndex" in lastEdit);
	const canRedo = nextEdit && (!reviewing || "coverIndex" in nextEdit);
	const marks = useMemo(() => resolveMarks(history, count), [history, count]);
	const focus = marks.find((mark) => mark.background);
	const areas = marks.flatMap((mark, index) => (isReviewArea(mark) ? [{ mark, index }] : []));
	const activeStrength = background && focus ? focus.strength : strength;
	const activeSize = background ? (focus?.tapCenter ? focus.size : focusSize) : tapSize;
	const current = Math.max(0, Math.min(areaIndex ?? 0, areas.length - 1));
	const area = areas[current];
	const bounds = useMemo(
		() =>
			reviewing && loaded && area?.mark
				? areaBounds(area.mark, loaded.source.width, loaded.source.height)
				: undefined,
		[reviewing, loaded, area?.mark],
	);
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
			loaded.renderer.draw(original ? [] : marks);
		} catch (reason) {
			setError(readableError(reason));
		}
	}, [loaded, marks, original]);

	// Keep the export grid only while inspecting. Never show a partially drawn
	// canvas (including the unedited source) if a filter fails.
	useLayoutEffect(() => {
		const target = output.current;
		if (!reviewing || !loaded || !target) return;
		try {
			target.width = loaded.source.width;
			target.height = loaded.source.height;
			renderOutput(loaded.source, target, marks);
		} catch (reason) {
			release(target);
			setAreaIndex(null);
			setError(readableError(reason));
			return;
		}
		return () => release(target);
	}, [reviewing, loaded, marks]);

	useLayoutEffect(() => {
		if (reviewing) {
			output.current?.focus({ preventScroll: true });
			viewport.current?.scrollIntoView({ block: "nearest" });
		} else if (wasReviewing.current) reviewButton.current?.focus();
		wasReviewing.current = reviewing;
	}, [reviewing]);
	useLayoutEffect(() => {
		const view = viewport.current;
		if (!view || !bounds) return;
		view.scrollLeft = (bounds.left + bounds.right - view.clientWidth) / 2;
		view.scrollTop = (bounds.top + bounds.bottom - view.clientHeight) / 2;
	}, [bounds]);

	function start(at: Point) {
		if (!loaded || original || saving) return;
		if (shape !== "brush") setAnchor(at);
		drawing.current = {
			effect,
			shape,
			strength: activeStrength,
			size,
			points: [at],
			...(background ? { background: true } : {}),
		};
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
				loaded?.renderer.draw(marks, mark);
			} catch (reason) {
				setError(readableError(reason));
			}
		});
	}
	function cancel() {
		setAnchor(undefined);
		cancelAnimationFrame(frame.current);
		drawing.current = null;
		loaded?.renderer.draw(original ? [] : marks);
	}
	function add(mark: Edit) {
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
		if (loaded && (mark.shape === "ellipse" || mark.background)) {
			const [from, to] = mark.points;
			const area = canvas.current!.getBoundingClientRect();
			// Allow for a little movement while lifting a finger.
			if (
				from &&
				to &&
				Math.hypot((to.x - from.x) * area.width, (to.y - from.y) * area.height) <= 5
			) {
				const { width, height } = loaded.source;
				add({
					...mark,
					tapCenter: from,
					size: activeSize,
					points: faceEllipse(from, activeSize, width, height),
				});
				return;
			}
		}
		if (
			mark.shape !== "brush" &&
			(mark.points[0]!.x === mark.points[1]!.x || mark.points[0]!.y === mark.points[1]!.y)
		) {
			cancel();
			return;
		}
		add(mark);
	}
	function updateSelection(mark: Mark, changes: Partial<Mark>) {
		const next = { ...mark, ...changes };
		// Adjusting an earlier focus after drawing another area is a new edit.
		if (lastMark !== mark) add(next);
		else setHistory([...history.slice(0, count - 1), next]);
	}
	function changeTapSize(value: number) {
		if (background) setFocusSize(value);
		else setTapSize(value);
		const mark = background ? focus : lastMark;
		if (
			!loaded ||
			!mark?.tapCenter ||
			mark.effect !== effect ||
			Boolean(mark.background) !== background
		)
			return;
		const { width, height } = loaded.source;
		updateSelection(mark, {
			size: value,
			points: faceEllipse(mark.tapCenter, value, width, height),
		});
	}
	function selectMode(outside: boolean) {
		if (outside === background) return;
		setBackground(outside);
		setShape(outside && focus?.shape === "rectangle" ? "rectangle" : "ellipse");
		setEffect("blur");
		setStrength(outside && focus ? focus.strength : 65);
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
		if (saving || !(direction === -1 ? canUndo : canRedo)) return;
		if (drawing.current) cancel();
		setCount(next);
		setOriginal(false);
		const edit = history[next - 1];
		if (
			edit &&
			"effect" in edit &&
			edit.effect === effect &&
			Boolean(edit.background) === background
		) {
			setStrength(edit.strength);
			if (edit.tapCenter && !background) setTapSize(edit.size);
		}
	}
	function historyKey(event: KeyboardEvent<HTMLDivElement>) {
		if (reviewing && event.key === "Escape" && !saving) {
			event.preventDefault();
			setAreaIndex(null);
			return;
		}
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
		let temporary: HTMLCanvasElement | undefined;
		try {
			const { source } = loaded;
			let result = output.current;
			if (!result) {
				temporary = surface(source.width, source.height).canvas;
				renderOutput(source, temporary, marks);
				result = temporary;
			}
			const blob = await encode(result, "image/png");
			if (!canvas.current) return;
			if (blob.size > 100_000_000)
				throw new ToolError("Try a smaller photo. The result is larger than 100 MB.");
			saveFile(blob, resultName(file.name, "image/png", "blur"));
		} catch (reason) {
			setError(readableError(reason));
		} finally {
			if (temporary) release(temporary);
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
						disabled={!canUndo || saving}
						onClick={() => stepHistory(-1)}
					>
						<Undo2 size={18} />
					</button>
					<button
						type="button"
						aria-label="Redo"
						aria-keyshortcuts="Control+Shift+z Meta+Shift+z Control+y"
						title="Redo (Ctrl/⌘ Shift Z)"
						disabled={!canRedo || saving}
						onClick={() => stepHistory(1)}
					>
						<Redo2 size={18} />
					</button>
					<button
						type="button"
						disabled={!count || saving || reviewing}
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
				{reviewing && loaded && (
					<>
						<section
							className={review.viewport}
							ref={viewport}
							aria-label="Review PNG at actual size"
						>
							<div
								className={review.frame}
								style={{ width: loaded.source.width, height: loaded.source.height }}
							>
								<canvas
									ref={output}
									tabIndex={0}
									aria-label="Edited PNG preview"
									aria-describedby="review-help"
								/>
								{bounds && (
									<span
										aria-hidden
										className={review.bounds}
										style={{
											left: bounds.left,
											top: bounds.top,
											width: bounds.right - bounds.left,
											height: bounds.bottom - bounds.top,
										}}
									/>
								)}
							</div>
						</section>
						<p className={styles.note} id="review-help">
							{loaded.source.width} × {loaded.source.height} px · Scroll or use arrow keys to
							inspect the PNG at full size.
							{bounds && " The dashed guide won’t be saved."}
						</p>
					</>
				)}
				<div className={styles.drawing} style={reviewing ? { display: "none" } : undefined}>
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
				<p className={styles.note} id="draw-help" hidden={reviewing}>
					{original
						? "Viewing the original. Choose Show edits to continue."
						: background
							? focus
								? "Tap or drag again to move the clear area. Undo restores the previous one."
								: "Tap the subject or drag around it. Everything outside the shape will blur."
							: shape === "brush"
								? "Paint over the parts you want to edit."
								: shape === "ellipse"
									? "Tap each face to place an oval, or drag from corner to corner."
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
				{reviewing ? (
					<>
						<button type="button" className={review.back} onClick={() => setAreaIndex(null)}>
							<ChevronLeft size={16} /> Back to editing
						</button>
						{area && (
							<>
								<div className={review.navigation}>
									<button
										type="button"
										aria-label="Previous area"
										disabled={!current}
										onClick={() => setAreaIndex(current - 1)}
									>
										<ChevronLeft size={18} />
									</button>
									<div aria-live="polite" aria-atomic="true">
										<strong>
											Area {current + 1} of {areas.length}
										</strong>
										<span>
											{area.mark.shape} · {area.mark.effect}
										</span>
									</div>
									<button
										type="button"
										aria-label="Next area"
										disabled={current === areas.length - 1}
										onClick={() => setAreaIndex(current + 1)}
									>
										<ChevronRight size={18} />
									</button>
								</div>
								<button
									type="button"
									className={styles.secondary}
									disabled={area.mark.effect === "cover"}
									onClick={() => add({ coverIndex: area.index })}
								>
									<Square size={14} fill="currentColor" />
									{area.mark.effect === "cover" ? "Solid cover applied" : "Cover this area"}
								</button>
								{areas.length > 1 && (
									<button
										type="button"
										className={styles.secondary}
										disabled={areas.every(({ mark }) => mark.effect === "cover")}
										onClick={() => add({ coverIndex: "all" })}
									>
										Cover all areas
									</button>
								)}
							</>
						)}
						<p className={styles.note}>
							{focus && "The subject selection controls background blur only. "}
							{!area && !focus && "Only whole-image effects are applied. "}
							Check names, faces and edges before sharing. Blur and pixelation may leave details
							readable.
							{area && " Cover keeps the same outline. Undo restores the previous effect."}
						</p>
					</>
				) : (
					<>
						<h2>
							<SlidersHorizontal size={18} />
							Effect
						</h2>
						<fieldset className={styles.segments} aria-label="Editing mode">
							<button type="button" aria-pressed={!background} onClick={() => selectMode(false)}>
								Edit areas
							</button>
							<button type="button" aria-pressed={background} onClick={() => selectMode(true)}>
								Blur background
							</button>
						</fieldset>
						{!background && (
							<fieldset className={styles.segments} aria-label="Effect">
								{effects.map(([value, label]) => (
									<button
										key={value}
										type="button"
										aria-pressed={effect === value}
										onClick={() => {
											setEffect(value);
											if (lastMark?.effect === value && !lastMark.background) {
												setStrength(lastMark.strength);
												if (lastMark.tapCenter) setTapSize(lastMark.size);
											}
										}}
									>
										<i className={styles.swatch} data-effect={value} aria-hidden />
										{label}
									</button>
								))}
							</fieldset>
						)}
						<fieldset className={styles.segments} aria-label="Selection shape">
							{shapes
								.filter(([value]) => !background || value !== "brush")
								.map(([value, label, Icon]) => (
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
									Strength <output>{activeStrength}%</output>
								</span>
								<ToolSlider
									label="Strength"
									value={activeStrength}
									onChange={(value) => {
										setStrength(value);
										const mark = background ? focus : lastMark;
										if (mark?.effect === effect && Boolean(mark.background) === background)
											updateSelection(mark, { strength: value });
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
						{(background ? !focus || focus.tapCenter : shape === "ellipse") && (
							<label className={styles.field}>
								<span>
									{background ? "Focus size" : "Tap size"} <output>{activeSize}%</output>
								</span>
								<ToolSlider
									label={background ? "Focus size" : "Tap size"}
									min={3}
									max={95}
									value={activeSize}
									onChange={changeTapSize}
								/>
							</label>
						)}
						{!background && (
							<button
								type="button"
								className={styles.secondary}
								onClick={() => add({ effect, shape: "whole", strength, size, points: [] })}
							>
								<Scan size={17} /> Apply to whole image
							</button>
						)}
						<p className={styles.note}>
							{background
								? "For a custom outline, choose Edit areas and paint with the Brush."
								: "Use Cover for sensitive text. Solid covers stay on top of other effects."}
						</p>
						<button
							ref={reviewButton}
							type="button"
							className={styles.secondary}
							disabled={!count}
							onClick={() => {
								if (drawing.current) cancel();
								setError("");
								setAreaIndex(0);
							}}
						>
							<ScanSearch size={18} /> Review PNG
						</button>
					</>
				)}
				<button type="button" className={styles.primary} disabled={!count} onClick={download}>
					<Download size={18} /> {saving ? "Saving…" : "Download PNG"}
				</button>
			</fieldset>
		</div>
	);
}
