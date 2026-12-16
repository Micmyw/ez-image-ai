"use client";

import { useSession } from "@auth/hooks/use-session";
import type { MarketingMessages } from "@repo/i18n";
import {
	DownloadIcon,
	ImageIcon,
	ImagePlusIcon,
	LayersIcon,
	PauseIcon,
	PlayIcon,
	SmartphoneIcon,
	SparklesIcon,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";

import {
	type CameraMove,
	cameraFrame,
	outputSize,
	type Point,
	recordingType,
	recordLoop,
} from "../lib/motion-camera";
import { playLoop, prefersStill } from "../lib/motion-playback";
import { prepareScene, type PreparedScene } from "../lib/motion-scenes";
import type { FineLayerCache, FineScene } from "./MotionFineLayers";
import { MotionLayerEditor } from "./MotionLayerEditor";

import "./motion-photo-editor.css";

type Labels = MarketingMessages["home"]["motionPhoto"];
const FineLayers = lazy(() => import("./MotionFineLayers"));
const clamp = (value: number) => Math.max(0, Math.min(value, 1));

export default function MotionPhotoEditor({
	labels,
	file,
	sample,
	preview,
}: {
	labels: Labels;
	file?: File | string;
	sample: string;
	preview?: PreparedScene;
}) {
	const { editor: copy, loading } = labels;
	const { user } = useSession();
	const [source, setSource] = useState<File | string | undefined>(file);
	const [photo, setPhoto] = useState<{ id: number; image: ImageBitmap; art: PreparedScene }>();
	const [error, setError] = useState("");
	const [dragging, setDragging] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (!source) return;
		let disposed = false;
		const controller = new AbortController();
		async function load(selected: File | string) {
			const blob =
				typeof selected === "string"
					? await (await fetch(selected, { signal: controller.signal })).blob()
					: selected;
			if (
				!["image/jpeg", "image/png", "image/webp"].includes(blob.type) ||
				blob.size > 10 * 1024 * 1024
			) {
				throw new Error(copy.badFile);
			}
			const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
			if (disposed) {
				bitmap.close();
				return;
			}
			const { width, height } = bitmap;
			if (
				Math.min(width, height) < 2 ||
				width * height > 42000000 ||
				Math.max(width / height, height / width) > 8
			) {
				bitmap.close();
				throw new Error(copy.badSize);
			}
			let art: PreparedScene;
			try {
				art = selected === sample && preview ? preview : prepareScene(bitmap);
			} catch (error) {
				bitmap.close();
				throw error;
			}
			setPhoto((previous) => ({
				id: (previous?.id ?? 0) + 1,
				image: bitmap,
				art,
			}));
			setSource(undefined);
		}
		load(source).catch((reason) => {
			if (disposed) return;
			setError(
				reason.message === copy.badFile || reason.message === copy.badSize
					? reason.message
					: copy.badImage,
			);
			setSource(undefined);
		});
		return () => {
			disposed = true;
			controller.abort();
		};
	}, [source, sample, preview, copy.badFile, copy.badImage, copy.badSize]);

	useEffect(() => () => photo?.image.close(), [photo]);

	function select(next: File | string) {
		setError("");
		setSource(next);
	}
	return (
		<>
			<input
				type="file"
				hidden
				ref={input}
				accept="image/png,image/jpeg,image/webp"
				aria-label={copy.choose}
				onChange={(event) => {
					const next = event.target.files?.[0];
					event.target.value = "";
					if (next) select(next);
				}}
			/>
			<div className="motion-body" aria-busy={!!source}>
				<div inert={!!source}>
					{photo ? (
						<Camera
							key={photo.id + ":" + (user?.id ?? "")}
							image={photo.image}
							initial={photo.art}
							labels={labels}
							replace={() => input.current?.click()}
						/>
					) : (
						<div className="motion-intro">
							<button
								type="button"
								className="motion-drop"
								data-dragging={dragging}
								onClick={() => input.current?.click()}
								onDragOver={(event) => {
									event.preventDefault();
									setDragging(true);
								}}
								onDragLeave={() => setDragging(false)}
								onDrop={(event) => {
									event.preventDefault();
									event.stopPropagation();
									setDragging(false);
									const next = event.dataTransfer.files[0];
									if (next) select(next);
								}}
							>
								<ImagePlusIcon size={32} />
								<strong>{copy.choose}</strong>
								<span>{copy.types}</span>
							</button>
							<p>{copy.privacy}</p>
							<button type="button" className="motion-link" onClick={() => select(sample)}>
								{copy.sample}
							</button>
						</div>
					)}
				</div>
				{source && <output>{loading}</output>}
			</div>
			{error && <p role="alert">{error}</p>}
		</>
	);
}

function Camera({
	image,
	initial,
	labels,
	replace,
}: {
	image: ImageBitmap;
	initial: PreparedScene;
	labels: Labels;
	replace: () => void;
}) {
	const copy = labels.editor;
	const canvas = useRef<HTMLCanvasElement>(null);
	const [phone, setPhone] = useState(false);
	const [local, setLocal] = useState(initial);
	const [fine, setFine] = useState<FineScene>();
	// Camera is keyed by both the selected photo and account. Nothing survives that boundary.
	const fineCache = useRef<FineLayerCache>({});
	const [fineOpen, setFineOpen] = useState(false);
	const art = fine ?? local;
	const [move, setMove] = useState<CameraMove | "depth">(initial.masks.length ? "depth" : "push");
	const [editing, setEditing] = useState(false);
	const [strength, setStrength] = useState(100);
	const [playing, setPlaying] = useState(() => !prefersStill());
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const [download, setDownload] = useState<{ href: string; name: string }>();
	const [point, setPoint] = useState<Point>({ x: 0.5, y: 0.5 });
	const [marker, setMarker] = useState<Point>();
	const pointer = useRef<{ x: number; y: number; at: Point } | null>(null);
	const capture = useRef<AbortController | null>(null);
	const position = useRef(0);
	const [type] = useState(recordingType);
	const { width, height } = outputSize(image, phone);
	const render = useCallback(
		(target: HTMLCanvasElement, progress: number) => {
			if (move === "depth") art.draw(target.getContext("2d")!, progress, strength / 100, point);
			else cameraFrame(target, image, move, point, progress);
		},
		[art, move, strength, point, image],
	);
	const draw = useCallback(
		(progress: number) => {
			position.current = progress;
			if (canvas.current) render(canvas.current, progress);
		},
		[render],
	);

	useEffect(() => {
		if (!marker) return;
		const timer = window.setTimeout(() => setMarker(undefined), 900);
		return () => window.clearTimeout(timer);
	}, [marker]);

	useEffect(() => {
		const media = matchMedia("(prefers-reduced-motion: reduce)");
		function stop() {
			setPlaying(false);
			if (capture.current) {
				capture.current.abort();
				setFailed(true);
				setSaving(false);
			}
		}
		document.addEventListener("visibilitychange", stop);
		media.addEventListener("change", stop);
		return () => {
			document.removeEventListener("visibilitychange", stop);
			media.removeEventListener("change", stop);
			capture.current?.abort();
		};
	}, []);
	useEffect(
		() => () => {
			if (download) URL.revokeObjectURL(download.href);
		},
		[download],
	);

	useEffect(() => {
		if (saving || editing || fineOpen) return;
		draw(position.current);
		if (!playing) return;
		return playLoop(draw, position.current, () => setPlaying(false));
	}, [draw, phone, playing, saving, editing, fineOpen]);

	function edit() {
		setDownload(undefined);
		setFailed(false);
		setMarker(undefined);
	}
	function focus(next: Point) {
		edit();
		setPoint({ x: clamp(next.x), y: clamp(next.y) });
		if (!phone && move !== "depth") setMarker(next);
		if (!playing) position.current = 0.5;
	}

	async function save() {
		if (!type || saving || !canvas.current) return;
		const session = new AbortController();
		capture.current = session;
		edit();
		setPlaying(false);
		setSaving(true);
		try {
			const output = document.createElement("canvas");
			output.width = width;
			output.height = height;
			const preview = canvas.current.getContext("2d")!;
			const movie = await recordLoop(
				output,
				type,
				(progress) => {
					render(output, progress);
					preview.drawImage(output, 0, 0);
				},
				session.signal,
			);
			if (session.signal.aborted) return;
			const href = URL.createObjectURL(movie);
			const name = movie.type === "video/mp4" ? "photo-motion.mp4" : "photo-motion.webm";
			setDownload({ href, name });
			const link = document.createElement("a");
			link.href = href;
			link.download = name;
			link.click();
		} catch {
			if (!session.signal.aborted) setFailed(true);
		} finally {
			if (!session.signal.aborted) {
				position.current = 0;
				setSaving(false);
			}
			if (capture.current === session) capture.current = null;
		}
	}
	function editLayers(cloud = Boolean(fine)) {
		setPlaying(false);
		if (cloud) setFineOpen(true);
		else setEditing(true);
	}
	function applyLayers(scene: PreparedScene) {
		edit();
		setMove(scene.masks.length ? "depth" : "push");
		position.current = 0;
		setFineOpen(false);
		setEditing(false);
		setPlaying(!prefersStill());
	}
	if (fineOpen)
		return (
			<Suspense fallback={<output>{labels.loading}</output>}>
				<FineLayers
					labels={labels}
					image={image}
					current={fine}
					cache={fineCache}
					back={() => setFineOpen(false)}
					apply={(next) => {
						setFine(next);
						applyLayers(next ?? local);
					}}
				/>
			</Suspense>
		);
	if (editing)
		return (
			<MotionLayerEditor
				image={image}
				initial={initial}
				current={art}
				labels={labels}
				cancel={() => setEditing(false)}
				apply={(next) => {
					setLocal(next);
					applyLayers(next);
				}}
			/>
		);
	const layered = move === "depth";
	return (
		<div className="motion-edit">
			<fieldset className="motion-formats" aria-label={copy.format}>
				{[false, true].map((vertical) => (
					<button
						type="button"
						key={String(vertical)}
						disabled={saving}
						aria-pressed={phone === vertical}
						onClick={() => {
							edit();
							setPhone(vertical);
						}}
					>
						{vertical ? <SmartphoneIcon size={16} /> : <ImageIcon size={16} />}
						{vertical ? copy.lock : copy.ratio}
					</button>
				))}
			</fieldset>
			<div className="motion-stage">
				<div className="motion-image" data-phone={phone} data-layered={layered}>
					<canvas
						ref={canvas}
						width={width}
						height={height}
						tabIndex={saving || (layered && !phone) ? -1 : 0}
						aria-label={phone ? copy.crop : layered ? copy.depth : copy.focus}
						onKeyDown={(event) => {
							if (
								saving ||
								(layered && !phone) ||
								!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
							)
								return;
							event.preventDefault();
							focus({
								x: clamp(
									point.x +
										(event.key === "ArrowRight" ? 0.05 : event.key === "ArrowLeft" ? -0.05 : 0),
								),
								y: clamp(
									point.y +
										(event.key === "ArrowDown" ? 0.05 : event.key === "ArrowUp" ? -0.05 : 0),
								),
							});
						}}
						onPointerDown={(event) => {
							if (saving || (layered && !phone) || !event.isPrimary || event.button !== 0) return;
							const node = event.currentTarget;
							node.setPointerCapture(event.pointerId);
							pointer.current = { x: event.clientX, y: event.clientY, at: point };
							if (phone) return;
							const rect = node.getBoundingClientRect();
							focus({
								x: (event.clientX - rect.left) / rect.width,
								y: (event.clientY - rect.top) / rect.height,
							});
						}}
						onPointerMove={(event) => {
							const start = pointer.current,
								node = event.currentTarget;
							if (!phone || saving || !start || !node.hasPointerCapture(event.pointerId)) return;
							const dx = (event.clientX - start.x) / node.clientWidth;
							const dy = (event.clientY - start.y) / node.clientHeight;
							const ratio = (2 * image.width) / image.height;
							focus({
								x: ratio > 1 ? start.at.x - dx / (ratio - 1) : start.at.x,
								y: ratio < 1 ? start.at.y - dy / (1 / ratio - 1) : start.at.y,
							});
						}}
					/>
					{marker && (
						<span
							className="motion-marker"
							aria-hidden="true"
							style={{ left: marker.x * 100 + "%", top: marker.y * 100 + "%" }}
						/>
					)}
					{phone && (
						<span className="motion-clock" aria-hidden="true">
							9:41
						</span>
					)}
				</div>
				<button
					className="motion-play"
					type="button"
					disabled={saving}
					onClick={() => setPlaying(!playing)}
					aria-label={playing ? copy.pause : copy.play}
				>
					{playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
				</button>
			</div>
			<fieldset className="motion-moves" aria-label={copy.moves}>
				{(["depth", "push", "glide", "rise"] as const).map((mode) => (
					<button
						key={mode}
						type="button"
						disabled={saving}
						aria-pressed={mode === move}
						onClick={() => {
							if (mode === "depth" && !art.masks.length) return editLayers();
							edit();
							position.current = 0;
							setMove(mode);
							setPlaying(!prefersStill());
						}}
					>
						{copy[mode]}
					</button>
				))}
			</fieldset>
			{layered && (
				<div className="motion-depth">
					<button
						type="button"
						className="motion-link"
						disabled={saving}
						onClick={() => editLayers()}
					>
						<LayersIcon size={16} />
						{fine ? labels.layers : copy.layers} · {art.parts.length}
					</button>
					<label>
						{copy.strength}
						<input
							type="range"
							min={20}
							max={150}
							step={5}
							value={strength}
							disabled={saving}
							onChange={(event) => {
								edit();
								setStrength(Number(event.target.value));
								if (!playing) position.current = 0.25;
							}}
						/>
					</label>
				</div>
			)}
			{!art.masks.length && (
				<p>
					{copy.noLayers}{" "}
					<button
						type="button"
						className="motion-link"
						disabled={saving}
						onClick={() => editLayers()}
					>
						{copy.draw}
					</button>
				</p>
			)}
			{(phone || !layered) && <p>{phone ? copy.crop : copy.focus}</p>}
			{(!fine || !layered) && (
				<button
					type="button"
					className="motion-upgrade"
					disabled={saving}
					onClick={() => editLayers(true)}
				>
					<SparklesIcon size={16} />
					{labels.fine.title}
					<span>1K · PNG</span>
				</button>
			)}
			{failed && <p role="alert">{copy.failed}</p>}
			{!type && <p>{copy.unsupported}</p>}
			<div className="motion-footer">
				<button className="motion-link" type="button" disabled={saving} onClick={replace}>
					{copy.change}
				</button>
				{type && (
					<div className="motion-export">
						<span>
							{type.startsWith("video/mp4") ? "MP4" : "WebM"} · {width} × {height} · 2 s
						</span>
						{download ? (
							<a className="motion-primary" href={download.href} download={download.name}>
								<DownloadIcon size={16} />
								{copy.download}
							</a>
						) : (
							<button type="button" className="motion-primary" disabled={saving} onClick={save}>
								<DownloadIcon size={16} />
								{saving ? copy.saving : copy.save}
							</button>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
