"use client";

import {
	ArrowRight,
	Check,
	CheckCircle2,
	Download,
	FileArchive,
	FileImage,
	LoaderCircle,
	Plus,
	RotateCcw,
	RotateCw,
	SlidersHorizontal,
	X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { release, saveFile } from "./canvas";
import { Comparison } from "./Comparison";
import { type Processed, processPhoto, type Settings } from "./compress";
import { ExportPresets, formatLabels, FormatPicker, SizeOptions } from "./ExportControls";
import { formatBytes, MAX_RESULT_BYTES, readableError, ToolError, type OutputType } from "./files";
import {
	invalidEdgeMessage,
	invalidTargetMessage,
	targetBytes,
	targetLabel,
	targetPresets,
	validEdge,
	validTarget,
} from "./presets";
import { ToolSlider } from "./ToolSlider";

import batchStyles from "./batch.module.css";
import styles from "./tools.module.css";

type Outcome = { output: Processed } | { error: string };
type Batch = { settings: Settings; files: File[]; rows: Outcome[]; rotations: Map<File, number> };

function useBlobUrl(blob?: Blob) {
	const [current, setCurrent] = useState<string>();
	useEffect(() => {
		if (!blob) {
			setCurrent(undefined);
			return;
		}
		const url = URL.createObjectURL(blob);
		setCurrent(url);
		return () => URL.revokeObjectURL(url);
	}, [blob]);
	return current;
}

function report(file: File, output: Processed) {
	if (output.keptOriginal) return "Original kept";
	if (file.size <= output.blob.size) return "Converted";
	return `${Math.floor(100 * (1 - output.blob.size / file.size))}% smaller`;
}

function Result({
	file,
	output,
	heic,
	targetKB,
	strict,
	resizeIfNeeded,
}: {
	file: File;
	output: Processed;
	heic: boolean;
	targetKB: number | null;
	strict: boolean;
	resizeIfNeeded: boolean;
}) {
	const original = useBlobUrl(heic || output.keptOriginal ? undefined : file);
	const result = useBlobUrl(output.blob);
	const single = heic || output.keptOriginal;
	const largest = Math.max(file.size, output.blob.size);
	const outType = output.name.split(".").at(-1)?.toUpperCase();
	const excess = targetKB === null ? 0 : output.blob.size - targetBytes(targetKB, strict);
	return (
		<>
			<div className={styles.preview}>
				{result && (single || original) && (
					<Comparison
						before={single ? undefined : original}
						after={result}
						left="Original"
						right="Result"
						alt={
							heic
								? `Converted ${formatLabels[output.blob.type as OutputType] ?? outType}`
								: output.keptOriginal
									? "Original photo"
									: "Processed photo"
						}
						width={output.width}
						height={output.height}
					/>
				)}
			</div>
			<div className={styles.stats}>
				<div className={styles.byteFlow}>
					<span>
						{heic ? "HEIC" : "Original"} <strong>{formatBytes(file.size)}</strong>
						<i style={{ width: (file.size / largest) * 100 + "%" }} />
					</span>
					<ArrowRight size={17} />
					<span>
						{outType} <strong>{formatBytes(output.blob.size)}</strong>
						<i style={{ width: (output.blob.size / largest) * 100 + "%" }} />
					</span>
				</div>
				<span className={styles.saving}>
					<b>{report(file, output)}</b>
					{!output.resizedFrom && (
						<>
							{output.width} × {output.height} px
						</>
					)}
				</span>
			</div>
			{output.resizedFrom && (
				<p className={styles.note}>
					Original {output.resizedFrom.width} × {output.resizedFrom.height} px → Result{" "}
					{output.width} × {output.height} px
				</p>
			)}
			{output.keptOriginal && !(strict && excess > 0) && (
				<p className={styles.note}>
					The original is already as small or smaller. Download it unchanged or choose another
					format.
				</p>
			)}
			{excess > 0 ? (
				<p className={styles.warning}>
					Above target by {excess.toLocaleString("en-US")} {excess === 1 ? "byte" : "bytes"}.{" "}
					{resizeIfNeeded ? "Try a larger limit." : "Allow resizing or choose a larger limit."}
					{strict && " Download is disabled until this file fits."}
				</p>
			) : (
				targetKB !== null && (
					<p className={styles.targetMet}>
						<CheckCircle2 size={16} />
						{strict
							? `${output.blob.size.toLocaleString("en-US")} bytes · Under ${targetKB} KB`
							: `Within the ${targetKB} KB limit`}
					</p>
				)
			)}
		</>
	);
}

function Presets({
	heic,
	settings,
	onChange,
}: {
	heic: boolean;
	settings: Settings;
	onChange: (update: Partial<Settings>) => void;
}) {
	const target = settings.targetKB !== null;
	const choices = target
		? targetPresets[heic ? "heic" : "compress"]
		: settings.format === "image/png"
			? [60, 80, 100]
			: heic
				? [70, 80, 90]
				: [60, 80, 92];
	const labels = ["Smaller", "Balanced", "Detail"];
	return (
		<fieldset
			className={styles.presets}
			aria-label={target ? "Target size presets" : "Quality presets"}
		>
			{choices.map((n, i) => (
				<button
					key={n}
					type="button"
					aria-pressed={n === (settings.targetKB ?? settings.quality)}
					onClick={() => onChange(target ? { targetKB: n } : { quality: n })}
				>
					{!target && <span>{labels[i]}</span>}
					<strong>{target ? targetLabel(n) : `${n}%`}</strong>
				</button>
			))}
		</fieldset>
	);
}

export function BatchEditor({
	tool,
	files,
	onChange,
	onAdd,
	initialTargetKB = null,
	initialStrict = false,
	initialFormat = tool === "heic" ? "image/jpeg" : "same",
	onFormatChange,
}: {
	tool: "compress" | "heic";
	files: File[];
	onChange: (files: File[]) => void;
	onAdd: () => void;
	initialTargetKB?: number | null;
	initialStrict?: boolean;
	initialFormat?: OutputType | "same";
	onFormatChange: (format: OutputType | "same") => void;
}) {
	const heic = tool === "heic";
	const [settings, setSettings] = useState<Settings>({
		quality: initialFormat === "image/png" ? 100 : heic ? 90 : 80,
		format: initialFormat,
		targetKB: initialTargetKB,
		strict: initialStrict,
	});
	const format = settings.format ?? (heic ? "image/jpeg" : "same");
	const formatName = formatLabels[format];
	const invalidSize = !validEdge(settings.maxWidth) || !validEdge(settings.maxHeight);
	const invalidLimit = settings.targetKB !== null && !validTarget(settings.targetKB);
	const settingsError = invalidSize ? invalidEdgeMessage : invalidLimit ? invalidTargetMessage : "";
	const [rotations, setRotations] = useState(new Map<File, number>());
	const [batch, setBatch] = useState<Batch>();
	const [index, setIndex] = useState(0);
	const [packing, setPacking] = useState(false);
	const [zipError, setZipError] = useState("");
	const queue = useRef(Promise.resolve());
	const currentBatch = useRef<AbortController | null>(null);
	const singleHeic = heic && files.length === 1 ? files[0] : undefined;
	const decoded = useRef<HTMLCanvasElement | null>(null);
	const results = useRef(
		new WeakMap<File, { settings: Settings; turns: number; output: Processed }>(),
	);
	const active = Math.min(files.length - 1, index);
	const file = files[active]!;
	const rows =
		batch?.settings === settings && batch.files === files && batch.rotations === rotations
			? batch.rows
			: [];
	const current = rows[active];
	const finished = rows.length === files.length;
	const completed = rows.flatMap((row) => ("output" in row ? [row.output] : []));
	const missedTarget = completed.some((output) => output.missedTarget);
	const readyCount = settings.strict
		? completed.filter((output) => !output.missedTarget).length
		: completed.length;
	const selected = current && "output" in current ? current.output : undefined;
	// Keep the preview in place as a slider moves, but never let a user
	// download a file from an earlier quality setting or another selection.
	const previous = batch?.files[active] === file ? batch.rows[active] : undefined;
	const preview =
		selected ?? (!current && previous && "output" in previous ? previous.output : undefined);

	useEffect(() => {
		if (!singleHeic) return;
		return () => {
			if (decoded.current) release(decoded.current);
			decoded.current = null;
		};
	}, [singleHeic]);

	useEffect(() => {
		const controller = new AbortController();
		const signal = controller.signal;
		currentBatch.current = controller;
		setPacking(false);
		setZipError("");
		if (settingsError) return () => controller.abort();
		async function run() {
			if (signal.aborted) return;
			const outcomes: Outcome[] = [];
			let bytes = 0;
			for (const item of files) {
				if (signal.aborted) return;
				try {
					const cached = results.current.get(item);
					const turns = rotations.get(item) ?? 0;
					const output =
						cached?.settings === settings && cached.turns === turns
							? cached.output
							: await processPhoto(
									item,
									tool,
									settings,
									signal,
									singleHeic ? decoded : undefined,
									turns,
								);
					if (signal.aborted) return;
					if (bytes + output.blob.size > MAX_RESULT_BYTES)
						throw new ToolError("The results exceed 100 MB. Split the batch or lower the quality.");
					results.current.set(item, { settings, turns, output });
					bytes += output.blob.size;
					outcomes.push({ output });
				} catch (error) {
					outcomes.push({ error: readableError(error) });
				}
				if (!signal.aborted) setBatch({ settings, files, rows: [...outcomes], rotations });
			}
		}
		const timer = window.setTimeout(() => {
			// Let a previous native encode/decode finish before allocating another canvas.
			queue.current = queue.current.then(run, run);
		}, 180);
		return () => {
			window.clearTimeout(timer);
			controller.abort();
		};
	}, [files, settings, tool, singleHeic, rotations, settingsError]);

	async function downloadAll() {
		const signal = currentBatch.current?.signal;
		if (
			!signal ||
			signal.aborted ||
			!finished ||
			!completed.length ||
			(settings.strict && missedTarget)
		)
			return;
		setPacking(true);
		setZipError("");
		try {
			const { archivePhotos } = await import("./archive");
			const zip = await archivePhotos(completed, signal);
			if (!signal.aborted) saveFile(zip, heic ? "converted-photos.zip" : "compressed-images.zip");
		} catch {
			if (signal.aborted) return;
			setZipError(
				"Couldn’t package these files. Download them individually or try a smaller batch.",
			);
		} finally {
			if (!signal.aborted) setPacking(false);
		}
	}

	function change(update: Partial<Settings>) {
		if (update.format) onFormatChange(update.format);
		setSettings((previous) => ({
			...previous,
			...(update.format && update.format !== previous.format
				? { quality: update.format === "image/png" ? 100 : heic ? 90 : 80 }
				: {}),
			...update,
		}));
	}

	function rotate(direction: -1 | 1) {
		const next = new Map(rotations);
		next.set(file, ((rotations.get(file) ?? 0) + direction + 4) % 4);
		setRotations(next);
	}

	return (
		<div className={styles.editor}>
			<div className={styles.stage}>
				<div className={styles.toolbar}>
					<FileImage className={styles.fileIcon} size={17} />
					<strong className={styles.filename} dir="auto">
						{file.name}
					</strong>
					<button type="button" onClick={onAdd}>
						<Plus size={15} />
						Add photos
					</button>
					<button type="button" onClick={() => onChange([])}>
						Clear
					</button>
				</div>
				{preview ? (
					<div className={styles.result} aria-busy={!selected && !settingsError} key={active}>
						<Result
							file={file}
							output={preview}
							heic={heic}
							targetKB={selected ? settings.targetKB : null}
							strict={!!settings.strict}
							resizeIfNeeded={!!batch?.settings.resizeIfNeeded}
						/>
						{heic && (
							<fieldset
								className={batchStyles.rotation}
								disabled={!selected || packing}
								aria-label="Rotate this photo"
							>
								<button type="button" onClick={() => rotate(-1)}>
									<RotateCcw size={16} /> Rotate left
								</button>
								<output aria-label="Rotation">{(rotations.get(file) ?? 0) * 90}°</output>
								<button type="button" onClick={() => rotate(1)}>
									<RotateCw size={16} /> Rotate right
								</button>
							</fieldset>
						)}
						{!selected && !settingsError && (
							<span className={styles.refresh}>
								<LoaderCircle className={styles.spin} size={16} /> Updating…
							</span>
						)}
					</div>
				) : (
					<div className={styles.placeholder}>
						{settingsError ? (
							"Check your export settings."
						) : current && "error" in current ? (
							<>
								<p role="alert">{current.error}</p>
								<button type="button" onClick={() => change({})}>
									<RotateCw size={16} /> Retry
								</button>
							</>
						) : (
							<>
								<LoaderCircle className={styles.spin} aria-hidden /> Processing{" "}
								{Math.min(rows.length + 1, files.length)} of {files.length}…
							</>
						)}
					</div>
				)}
			</div>
			<div className={styles.controls}>
				<h2>
					<SlidersHorizontal size={18} />
					{files.length > 1 ? `Export all ${files.length} photos` : "Export settings"}
				</h2>
				<ExportPresets settings={settings} onChange={change} />
				<FormatPicker value={format} heic={heic} onChange={(format) => change({ format })} />
				{!heic && format === "image/jpeg" && (
					<p className={styles.note}>Transparent areas will be white.</p>
				)}
				<SizeOptions settings={settings} onChange={change} />
				<fieldset className={styles.segments} aria-label="Compression method">
					<button
						type="button"
						aria-pressed={settings.targetKB === null}
						onClick={() => change({ targetKB: null, resizeIfNeeded: false })}
					>
						Quality
					</button>
					<button
						type="button"
						aria-pressed={settings.targetKB !== null}
						onClick={() =>
							change({ targetKB: settings.targetKB ?? initialTargetKB ?? (heic ? 1000 : 200) })
						}
					>
						Target size
					</button>
				</fieldset>
				<Presets heic={heic} settings={settings} onChange={change} />
				{settings.targetKB === null ? (
					<label className={styles.field}>
						<span>
							Quality <output>{settings.quality}%</output>
						</span>
						<ToolSlider
							label="Quality"
							value={settings.quality}
							onChange={(quality) => change({ quality })}
						/>
					</label>
				) : (
					<div className={styles.field}>
						<label>
							Target per image (KB)
							<input
								type="number"
								inputMode="numeric"
								min={1}
								max={25000}
								step={1}
								value={settings.targetKB || ""}
								onChange={(event) => change({ targetKB: Number(event.target.value) })}
							/>
						</label>
						<div className={batchStyles.targetRow}>
							<ToolSlider
								min={1}
								max={Math.min(
									25_000,
									Math.max(
										1000,
										...files.map((item) => Math.ceil(item.size / 1000)),
										settings.targetKB,
									),
								)}
								label="Target size in KB"
								value={settings.targetKB}
								onChange={(targetKB) => change({ targetKB })}
							/>
							<label className={batchStyles.strict}>
								<input
									type="checkbox"
									checked={!!settings.strict}
									onChange={(event) => change({ strict: event.target.checked })}
								/>
								Strictly under
							</label>
						</div>
					</div>
				)}
				{settings.targetKB !== null &&
					(missedTarget ||
						settings.resizeIfNeeded ||
						(!finished && batch?.settings.resizeIfNeeded)) && (
						<label className={batchStyles.resize}>
							<input
								type="checkbox"
								checked={!!settings.resizeIfNeeded}
								onChange={(event) => change({ resizeIfNeeded: event.target.checked })}
							/>
							Resize only if needed
						</label>
					)}
				{settingsError && (
					<p role="alert" className={styles.warning}>
						{settingsError}
					</p>
				)}
				<p className={styles.note}>
					{settings.targetKB !== null
						? settings.resizeIfNeeded
							? "Photos over the limit can shrink further. Check the final dimensions."
							: settings.maxHeight || settings.maxWidth
								? "The byte limit won’t shrink the image beyond your pixel settings."
								: "We’ll try to reach this size without resizing the image."
						: format === "image/png"
							? "100% keeps full color. Lower values use fewer colors for a smaller PNG."
							: heic || format !== "same"
								? `Lower the quality for smaller files. Each photo becomes one still ${formatName}.`
								: "Lower quality saves space. PNG keeps transparency and uses fewer colors."}
					{format === "image/png" &&
						settings.targetKB !== null &&
						" A size limit can reduce PNG colors."}
				</p>
				<div className={`${styles.actions} ${batchStyles.downloads}`}>
					<button
						type="button"
						className={styles.primary}
						disabled={!selected || packing || (settings.strict && selected.missedTarget)}
						onClick={() => selected && saveFile(selected.blob, selected.name)}
					>
						<Download size={18} />{" "}
						{preview?.keptOriginal
							? "Download original"
							: heic
								? `Download ${formatName}`
								: "Download image"}
					</button>
					{files.length > 1 && (
						<button
							type="button"
							className={styles.secondary}
							disabled={
								!finished || !completed.length || packing || (settings.strict && missedTarget)
							}
							onClick={downloadAll}
						>
							<FileArchive size={18} />{" "}
							{packing ? "Preparing ZIP…" : `Download ZIP (${completed.length})`}
						</button>
					)}
					{zipError && <p role="alert">{zipError}</p>}
				</div>
			</div>
			<div className={styles.queue}>
				<output className={files.length === 1 ? "sr-only" : styles.note}>
					{settingsError
						? "Waiting for valid settings"
						: finished
							? `${readyCount} of ${files.length} ready${files.length > 1 && completed.length < files.length ? ". Review failed files below." : ""}`
							: `Processing ${rows.length + 1} of ${files.length}`}
				</output>
				{files.length > 1 && finished && completed.length > 0 && (
					<span className={styles.total}>
						{formatBytes(completed.reduce((sum, output) => sum + output.blob.size, 0))} total
						{missedTarget &&
							(settings.strict
								? " · ZIP disabled until all images fit"
								: " · Check sizes above target")}
					</span>
				)}
				{files.length > 1 && (
					<ul>
						{files.map((item, i) => {
							const row = rows[i];
							return (
								<li key={i} data-current={active === i}>
									<button type="button" aria-pressed={active === i} onClick={() => setIndex(i)}>
										<span className={styles.filename} dir="auto">
											{item.name}
										</span>
										{!row ? (
											"Pending"
										) : "error" in row ? (
											<span className={styles.warning}>Failed</span>
										) : (
											<span className={row.output.missedTarget ? styles.warning : undefined}>
												{row.output.missedTarget ? (
													"Above target"
												) : row.output.resizedFrom ? (
													"Resized"
												) : (
													<Check size={15} />
												)}
												{formatBytes(row.output.blob.size)}
											</span>
										)}
									</button>
									<button
										type="button"
										aria-label={`Remove photo ${i + 1}`}
										onClick={() => {
											setIndex(i < active ? active - 1 : active);
											if (rotations.has(item)) {
												const remaining = new Map(rotations);
												remaining.delete(item);
												setRotations(remaining);
											}
											onChange(files.filter((_, j) => j !== i));
										}}
									>
										<X size={16} />
									</button>
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
}
