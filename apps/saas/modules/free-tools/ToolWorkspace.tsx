"use client";

import {
	ArrowRight,
	Aperture,
	FileImage,
	ImagePlus,
	LoaderCircle,
	LockKeyhole,
	TrendingDown,
} from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import type { ToolId } from "./catalog";
import { Comparison } from "./Comparison";
import { examplePath, examples } from "./examples";
import { FormatPicker, formatLabels } from "./ExportControls";
import type { OutputType } from "./files";
import { validateBatch } from "./files";
import {
	invalidTargetMessage,
	targetBytes,
	targetLabel,
	targetPresets,
	validTarget,
} from "./presets";
import { ToolMark } from "./ToolMark";

import styles from "./tools.module.css";

const loading = () => <output className={styles.placeholder}>Opening photo…</output>;
const BatchEditor = dynamic(() => import("./BatchEditor").then((mod) => mod.BatchEditor), {
	loading,
});
const BlurEditor = dynamic(() => import("./BlurEditor").then((mod) => mod.BlurEditor), { loading });

const accept = {
	compress: "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp",
	blur: "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp",
	heic: "image/heic,image/heif,.heic,.heif",
};
const nextEdit = {
	compress: "Want to change what’s in the photo?",
	blur: "Want to replace the entire background?",
	heic: "Want to edit your converted photo with a prompt?",
};

const blurIntents = {
	face: "Blur faces",
	text: "Hide text",
	background: "Soften background",
} as const;
type StartingPoint = number | keyof typeof blurIntents;

function ToolHeading({ name }: { name: string }) {
	const space = name.lastIndexOf(" ");
	return (
		<h1 className={styles.title}>
			{name.slice(0, space)} <em>{name.slice(space + 1)}</em>
		</h1>
	);
}

export function ToolWorkspace({
	tool,
	name,
	subtitle,
}: {
	tool: ToolId;
	name: string;
	subtitle: string;
}) {
	const [ready, setReady] = useState(false);
	const [files, setFiles] = useState<File[]>([]);
	const [demo, setDemo] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [opening, setOpening] = useState(false);
	const [problem, setProblem] = useState("");
	const [preset, setPreset] = useState<StartingPoint | null>(null);
	const [customKB, setCustomKB] = useState("");
	const [strict, setStrict] = useState(false);
	const [format, setFormat] = useState<OutputType | "same">(
		tool === "heic" ? "image/jpeg" : "same",
	);
	const title = tool === "heic" ? `HEIC to ${formatLabels[format]}` : name;
	const start = customKB ? Number(customKB) : preset;
	const invalidLimit = typeof start === "number" && !validTarget(start);
	const picker = useRef<HTMLInputElement>(null);
	const choose = useRef<HTMLButtonElement>(null);
	const bench = useRef<HTMLDivElement>(null);
	const editing = files.length > 0;
	const wasEditing = useRef(false);
	const request = useRef<AbortController | null>(null);
	const example = examples[tool];
	const choices: readonly StartingPoint[] =
		tool === "blur" ? ["face", "text", "background"] : targetPresets[tool];

	function select(incoming: File[]) {
		if (!incoming.length || invalidLimit) return;
		const batch = [...files, ...incoming];
		const invalid = validateBatch(batch, tool);
		if (invalid) {
			setProblem(invalid);
			return;
		}
		request.current?.abort();
		setOpening(false);
		setDemo(false);
		setProblem("");
		setFiles(batch);
	}

	useEffect(() => {
		setReady(true);
		return () => request.current?.abort();
	}, []);
	useEffect(() => {
		if (editing === wasEditing.current) return;
		wasEditing.current = editing;
		if (editing) {
			bench.current?.focus({ preventScroll: true });
		} else {
			choose.current?.focus({ preventScroll: true });
		}
		// After the sample or picker disappears, start at the photo on phones.
		if (window.matchMedia("(max-width: 820px)").matches)
			bench.current?.scrollIntoView({ block: "start", behavior: "instant" });
	}, [editing]);
	useEffect(() => {
		if (files.length) return;
		const paste = (event: ClipboardEvent) => {
			const pasted = Array.from(event.clipboardData?.files ?? []);
			if (pasted.length) {
				event.preventDefault();
				select(pasted);
			}
		};
		window.addEventListener("paste", paste);
		return () => window.removeEventListener("paste", paste);
	});

	async function openDemo() {
		setProblem("");
		setOpening(true);
		const controller = new AbortController();
		request.current = controller;
		try {
			const response = await fetch(examplePath(example.file), { signal: controller.signal });
			if (!response.ok) throw new Error("Missing example");
			const blob = await response.blob();
			if (controller.signal.aborted) return;
			setDemo(true);
			setFiles([
				new File([blob], example.file, { type: tool === "heic" ? "image/heic" : "image/jpeg" }),
			]);
		} catch {
			if (!controller.signal.aborted)
				setProblem("The example couldn’t load. Try again or choose a photo.");
		} finally {
			if (!controller.signal.aborted) setOpening(false);
		}
	}

	function change(files: File[]) {
		setFiles(files);
		setProblem("");
		if (!files.length) setDemo(false);
	}

	return (
		<div
			ref={bench}
			tabIndex={-1}
			className={styles.workbench}
			data-editing={editing}
			id="tool"
			data-clarity-mask="true"
			data-sentry-block=""
		>
			<input
				ref={picker}
				type="file"
				hidden
				aria-label="Select local images"
				multiple={tool !== "blur"}
				accept={accept[tool]}
				onChange={(event) => {
					select(Array.from(event.target.files ?? []));
					event.target.value = "";
				}}
			/>
			{problem && (
				<p role="alert" className={styles.warning}>
					{problem}
				</p>
			)}
			{!files.length ? (
				<div
					role="presentation"
					data-dragging={dragging}
					onDragOver={(event) => {
						if (!event.dataTransfer.types.includes("Files")) return;
						event.preventDefault();
						setDragging(true);
					}}
					onDragLeave={(event) => {
						if (!event.currentTarget.contains(event.relatedTarget as Node | null))
							setDragging(false);
					}}
					onDrop={(event) => {
						event.preventDefault();
						setDragging(false);
						select(Array.from(event.dataTransfer.files));
					}}
				>
					<fieldset
						disabled={!ready}
						aria-label="Choose a photo or try the example"
						className={styles.start}
					>
						<div className={styles.pick}>
							<div className={styles.eyeline}>
								<ToolMark tool={tool} className={styles.mark} />
								Free browser tool
							</div>
							<ToolHeading name={title} />
							<p className={styles.subtitle}>{subtitle}</p>
							{tool !== "blur" && (
								<div className={styles.startFormat}>
									<FormatPicker
										value={format}
										heic={tool === "heic"}
										onChange={setFormat}
										disabled={opening}
									/>
								</div>
							)}
							<fieldset className={styles.startingPoints} disabled={opening}>
								<legend>
									{tool === "blur"
										? "Choose a starting tool"
										: tool === "heic"
											? `${formatLabels[format]} size limit per photo`
											: "Target per image (KB)"}
									<span> · Optional</span>
								</legend>
								<div>
									{choices.map((value) => (
										<button
											key={value}
											type="button"
											aria-pressed={preset === value}
											onClick={() => {
												setCustomKB("");
												setPreset(preset === value ? null : value);
											}}
										>
											{typeof value === "number" ? targetLabel(value) : blurIntents[value]}
										</button>
									))}
									{tool !== "blur" && (
										<input
											type="number"
											inputMode="numeric"
											aria-label="Custom limit in KB"
											aria-invalid={invalidLimit}
											placeholder="Custom"
											className={styles.customLimit}
											min={1}
											max={25000}
											value={customKB}
											onChange={(event) => {
												setPreset(null);
												setCustomKB(event.target.value);
											}}
										/>
									)}
								</div>
								{tool !== "blur" &&
									typeof start === "number" &&
									(invalidLimit ? (
										<p className={styles.warning} role="alert">
											{invalidTargetMessage}
										</p>
									) : (
										<label className={styles.strictLimit}>
											<input
												type="checkbox"
												checked={strict}
												onChange={(event) => setStrict(event.target.checked)}
											/>
											Strictly under {start} KB
											<span>Max {targetBytes(start, strict).toLocaleString("en-US")} bytes</span>
										</label>
									))}
							</fieldset>
							<div className={styles.importArea}>
								<button
									ref={choose}
									disabled={invalidLimit}
									className={styles.primary}
									type="button"
									onClick={() => picker.current?.click()}
								>
									<ImagePlus size={22} />
									{tool === "blur"
										? "Choose image"
										: tool === "heic"
											? "Choose HEIC photos"
											: "Choose images"}
								</button>
								<p className={styles.dropHint}>
									{tool === "heic" ? "or drop HEIC files here" : "Drag and drop or paste"}
								</p>
							</div>
							<small>
								{tool === "heic" ? "HEIC or HEIF" : "JPG, PNG or WebP"} ·{" "}
								{tool === "blur" ? "Up to 25 MB" : "25 MB each · 10 files · 80 MB total"}
							</small>
							<span className={styles.trust}>
								<LockKeyhole size={15} /> No uploads, sign-in or watermarks
							</span>
						</div>
						<figure className={styles.example}>
							<Comparison
								before={examplePath(example.before)}
								after={examplePath(example.after)}
								left={example.left}
								right={
									start === null && (tool === "heic" ? format === "image/jpeg" : format === "same")
										? example.right
										: "Example"
								}
								width={example.width}
								height={example.height}
								alt={example.alt}
								example
								initialSplit={tool === "blur" ? 40 : 46}
								focus={
									tool === "compress"
										? { x: 0.26, y: 0.25 }
										: tool === "heic"
											? { x: 0.28, y: 0.51 }
											: { x: 0.44, y: 0.45 }
								}
							/>
							<figcaption>
								<span className={styles.sampleInfo}>
									{tool === "compress" ? (
										<>
											<TrendingDown size={18} />{" "}
											{start === null && format === "same" ? "61% smaller" : "Sample · 160 KB"}
										</>
									) : tool === "blur" ? (
										<>
											<Aperture size={18} />{" "}
											{start === null ? "Ellipse · 65% blur" : "Sample · 65% blur"}
										</>
									) : (
										<>
											<FileImage size={18} />{" "}
											{start === null && format === "image/jpeg"
												? "JPG · 90% quality"
												: "Sample · 90% JPG"}
										</>
									)}
								</span>
								<button type="button" onClick={openDemo} disabled={opening || invalidLimit}>
									{opening ? (
										<>
											Opening… <LoaderCircle className={styles.spin} size={15} />
										</>
									) : (
										<>
											Try this photo <ArrowRight size={15} />
										</>
									)}
								</button>
							</figcaption>
						</figure>
					</fieldset>
					{dragging && (
						<div className={styles.dropTarget}>
							<ImagePlus size={40} />
							Drop here
						</div>
					)}
				</div>
			) : (
				<>
					<div className={styles.activeTitle}>
						<ToolMark tool={tool} className={styles.mark} />
						<ToolHeading name={title} />
						<span>
							<LockKeyhole size={14} /> On your device
						</span>
					</div>
					{tool === "blur" ? (
						<BlurEditor
							file={files[0]!}
							demo={demo}
							initialIntent={typeof start === "string" ? start : undefined}
							onClear={() => change([])}
						/>
					) : (
						<BatchEditor
							files={files}
							tool={tool}
							initialFormat={format}
							onFormatChange={setFormat}
							initialTargetKB={typeof start === "number" ? start : null}
							initialStrict={strict && typeof start === "number"}
							onChange={change}
							onAdd={() => picker.current?.click()}
						/>
					)}
					<div className={styles.next}>
						<span>
							{nextEdit[tool]}{" "}
							<Link prefetch={false} href="/">
								AI image editor <ArrowRight size={14} />
							</Link>
						</span>
						<small>Your files stay here. Choose a photo separately in the editor.</small>
					</div>
				</>
			)}
		</div>
	);
}
