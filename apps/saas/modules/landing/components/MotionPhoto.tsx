"use client";

import type { MarketingMessages } from "@repo/i18n";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@repo/ui/components/dialog";
import { CheckIcon, ImagePlusIcon, LayersIcon, PauseIcon, PlayIcon } from "lucide-react";
import { useServerInsertedHTML } from "next/navigation";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { playLoop, prefersStill } from "../lib/motion-playback";
import type { PreparedScene, Scene } from "../lib/motion-scenes";
import { MotionStack } from "./MotionStack";

import "./motion-photo.css";

const PhotoEditor = lazy(() => import("./MotionPhotoEditor"));
type Copy = MarketingMessages["home"]["motionPhoto"];
type Artwork = { src: string; thumbnail: string };
const sceneOrder = ["balloons", "bird", "lighthouse"] as const;

// A direct link can expose the controls before the client bundle arrives.
// Keep only the latest button, never a file, and hand it to React exactly once.
const motionStartup = `(() => {
	const script = document.currentScript;
	let pending;
	function remember(event) {
		const button = event.target.closest?.("#motion-photo button");
		if (!button) return;
		event.stopPropagation();
		pending = button;
	}
	window.addEventListener("click", remember, true);
	script.takeButton = () => {
		window.removeEventListener("click", remember, true);
		delete script.takeButton;
		return pending;
	};
})();`;

export function MotionPhoto({ scenes, copy }: { scenes: Record<Scene, Artwork>; copy: Copy }) {
	const [scene, setScene] = useState<Scene>("balloons");
	const [playing, setPlaying] = useState<boolean | "intro" | "once">(false);
	const [layers, setLayers] = useState(false);
	const [requested, setRequested] = useState(false);
	const [visible, setVisible] = useState(false);
	const [art, setArt] = useState<PreparedScene>();
	const [error, setError] = useState(false);
	const [editor, setEditor] = useState<{ file?: File; sample?: boolean }>();
	const [dropping, setDropping] = useState(false);
	const hero = useRef<HTMLDivElement>(null);
	const still = useRef<HTMLImageElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const slider = useRef<HTMLInputElement>(null);
	const position = useRef(0);
	const spread = useRef(1);
	const drag = useRef<{ x: number; start: number; moved: boolean } | null>(null);
	const current = scenes[scene];
	const interacted = useRef(false);
	const intro = playing === "intro" && !!art;

	const inserted = useRef(false);
	useServerInsertedHTML(() => {
		if (inserted.current) return null;
		inserted.current = true;
		return <script id="motion-start" dangerouslySetInnerHTML={{ __html: motionStartup }} />;
	});
	useLayoutEffect(() => {
		const script = document.getElementById("motion-start") as
			| (HTMLElement & { takeButton?: () => HTMLButtonElement | undefined })
			| null;
		const pending = script?.takeButton?.();
		if (pending && hero.current?.contains(pending)) {
			interacted.current = true;
			pending.click();
		}
	}, []);

	useEffect(() => {
		const motion = matchMedia("(prefers-reduced-motion: reduce)");
		const pause = () => setPlaying(false);
		const onFocus = (event: FocusEvent) => {
			if (
				event.target instanceof Element &&
				event.target.closest('dialog[open], [aria-modal="true"]')
			)
				pause();
		};
		const observer = new IntersectionObserver(
			([entry]) => {
				if (entry?.isIntersecting) setVisible(true);
				if (!entry?.isIntersecting) pause();
				else if (
					entry.intersectionRatio >= 0.35 &&
					!interacted.current &&
					!document.hidden &&
					!motion.matches &&
					!document.querySelector('dialog[open],[aria-modal="true"]')
				) {
					interacted.current = true;
					setRequested(true);
					setPlaying("intro");
				}
			},
			{ threshold: [0, 0.35] },
		);
		observer.observe(hero.current!);
		document.addEventListener("visibilitychange", pause);
		document.addEventListener("focusin", onFocus);
		motion.addEventListener("change", pause);
		return () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", pause);
			document.removeEventListener("focusin", onFocus);
			motion.removeEventListener("change", pause);
		};
	}, []);

	useEffect(() => {
		if (!requested) return;
		let disposed = false;
		const image = still.current!;
		Promise.all([import("../lib/motion-scenes"), image.decode()])
			.then(([{ prepareScene }]) => {
				if (disposed) return;
				const prepared = prepareScene(image);
				if (!prepared.masks.length) throw new Error("No separate objects");
				setArt(prepared);
			})
			.catch(() => {
				if (disposed) return;
				setPlaying(false);
				setLayers(false);
				setError(true);
				setRequested(false);
			});
		return () => {
			disposed = true;
		};
	}, [requested, scene]);

	// Update the canvas and native range together without rerendering the homepage on each frame.
	const paint = useCallback(
		(value: number) => {
			const input = slider.current!;
			input.value = String(Math.round(value * 1000));
			input.style.setProperty("--position", `${value * 100}%`);
			if (layers) spread.current = value;
			else position.current = value;
			if (!art || !canvas.current) return;
			const ctx = canvas.current.getContext("2d")!;
			if (layers || intro) {
				// Open, hold for one second, then reassemble before the actual loop.
				const spacing = intro ? Math.min(1, 1 - Math.cos(value * 2 * Math.PI)) : value;
				art.spread(ctx, spacing);
				canvas.current.parentElement?.style.setProperty("--spread", String(spacing));
			} else art.draw(ctx, value);
		},
		[art, layers, intro],
	);

	useEffect(() => {
		paint(layers ? spread.current : position.current);
		if (!art || !playing || layers) return;
		return playLoop(
			paint,
			position.current,
			() => setPlaying(intro ? "once" : false),
			playing === true ? Infinity : 1,
		);
	}, [art, playing, layers, paint, intro]);

	function request() {
		setRequested(true);
		setError(false);
	}
	function toggle() {
		request();
		setLayers(false);
		setPlaying(!playing);
	}
	function choose(next: Scene) {
		const animate = !prefersStill();
		if (next === scene && !layers) paint(0);
		if (scene !== next) {
			setArt(undefined);
			setScene(next);
			setRequested(animate);
		} else if (animate) request();
		position.current = 0;
		setError(false);
		setLayers(false);
		setPlaying(animate);
	}
	function seek(value: number) {
		request();
		setPlaying(false);
		paint(value);
	}
	const playLabel = playing ? copy.pause : copy.play;
	return (
		<div
			id="motion-photo"
			ref={hero}
			className="motion-photo"
			data-scene={scene}
			onPointerDownCapture={() => {
				interacted.current = true;
			}}
			onKeyDownCapture={() => {
				interacted.current = true;
			}}
			data-layers={layers || intro}
			data-intro={intro}
			data-dropping={dropping}
			onDragOver={(event) => {
				if (editor || !event.dataTransfer.types.includes("Files")) return;
				event.preventDefault();
				setDropping(true);
			}}
			onDragLeave={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
			}}
			onDrop={(event) => {
				event.preventDefault();
				setDropping(false);
				const file = event.dataTransfer.files[0];
				if (file && !editor) {
					setPlaying(false);
					setEditor({ file });
				}
			}}
		>
			<div className="motion-visual">
				<button
					type="button"
					className="motion-frame"
					aria-label={`${playLabel} · ${copy[scene]}`}
					onClick={(event) => {
						if (!event.detail || !drag.current?.moved) toggle();
					}}
					onPointerDown={(event) => {
						if (!event.isPrimary || event.button !== 0) return;
						event.currentTarget.setPointerCapture(event.pointerId);
						drag.current = {
							x: event.clientX,
							start: layers ? spread.current : position.current,
							moved: false,
						};
					}}
					onPointerMove={(event) => {
						const node = event.currentTarget;
						const from = drag.current;
						if (!from || !node.hasPointerCapture(event.pointerId)) return;
						const delta = event.clientX - from.x;
						if (!from.moved && Math.abs(delta) < 7) return;
						from.moved = true;
						const value = from.start + delta / node.clientWidth;
						seek(layers ? Math.max(0, Math.min(1, value)) : ((value % 1) + 1) % 1);
					}}
				>
					<img
						ref={still}
						key={scene}
						src={visible || requested ? current.src : undefined}
						alt=""
						loading="lazy"
						decoding="async"
						hidden={Boolean(art)}
					/>
					{art &&
						(layers || intro ? (
							<MotionStack art={art} copy={copy} canvasRef={canvas} />
						) : (
							<canvas ref={canvas} aria-hidden="true" width={art.width} height={art.height} />
						))}
					{requested && !art && <output className="motion-loading">{copy.loading}</output>}
				</button>

				<div className="motion-player">
					<button type="button" className="motion-play" aria-label={playLabel} onClick={toggle}>
						{playing ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
					</button>
					<input
						ref={slider}
						type="range"
						min="0"
						max="1000"
						defaultValue="0"
						step="5"
						aria-label={layers ? copy.spacing : copy.seek}
						onChange={(event) => seek(Number(event.target.value) / 1000)}
					/>
					<span>{layers ? copy.depth : "0:02"}</span>
					<button
						type="button"
						className="motion-stack"
						aria-pressed={layers}
						onClick={() => {
							request();
							setPlaying(false);
							spread.current = 1;
							setLayers(!layers);
						}}
					>
						<LayersIcon size={17} />
						{layers ? copy.backToPhoto : copy.layers}
					</button>
				</div>
			</div>
			<div className="motion-copy">
				<h2 id="motion-title">
					{copy.title} <em>{copy.accent}</em>
				</h2>
				<p aria-live="polite">
					{error ? copy.unavailable : layers ? copy.layersHint : copy.description}
				</p>
				<fieldset className="motion-picker" aria-label={copy.select}>
					{sceneOrder.map((key) => (
						<button
							type="button"
							key={key}
							aria-label={copy[key]}
							aria-pressed={scene === key}
							onClick={() => choose(key)}
						>
							<img
								src={visible ? scenes[key].thumbnail : undefined}
								alt=""
								loading="lazy"
								decoding="async"
							/>
							{scene === key && <CheckIcon size={17} aria-hidden="true" />}
						</button>
					))}
				</fieldset>
				<div className="motion-actions">
					<Dialog
						open={!!editor}
						onOpenChange={(open) => {
							setPlaying(false);
							setEditor(open ? {} : undefined);
						}}
					>
						<DialogTrigger className="motion-primary">
							<ImagePlusIcon size={18} />
							{copy.use}
						</DialogTrigger>
						<DialogContent
							className="motion-dialog"
							closeLabel={copy.editor.close}
							overlayProps={{ className: "bg-black/70 backdrop-blur-sm" }}
						>
							<DialogTitle>{copy.editor.title}</DialogTitle>
							{editor && (
								<Suspense fallback={<output>{copy.loading}</output>}>
									<PhotoEditor
										labels={copy}
										file={editor.sample ? current.src : editor.file}
										preview={art}
										sample={current.src}
									/>
								</Suspense>
							)}
						</DialogContent>
					</Dialog>
					<button
						type="button"
						onClick={() => {
							setPlaying(false);
							setEditor({ sample: true });
						}}
					>
						<PlayIcon size={16} />
						{copy.trySample}
					</button>
				</div>
			</div>
		</div>
	);
}
