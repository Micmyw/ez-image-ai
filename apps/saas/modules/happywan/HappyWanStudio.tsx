"use client";

import { useSession } from "@auth/hooks/use-session";
import { useSessionQuery } from "@auth/lib/api";
import { useToolDraftSignIn } from "@media/lib/generation-mode-context";
import {
	getVideoModel,
	HAPPYWAN_VIDEO_KEYS,
	validHappyWanFrame,
	type HappyWanVideoKey,
} from "@repo/config/video-models";
import {
	Aperture,
	Check,
	ChevronDown,
	Clapperboard,
	Clock3,
	Coins,
	Copy,
	Frame,
	History,
	ImagePlus,
	Monitor,
	Sparkles,
	Undo2,
	Volume2,
	VolumeX,
	X,
	Zap,
} from "lucide-react";
import {
	NextIntlClientProvider,
	useMessages,
	useTranslations,
	type AbstractIntlMessages,
} from "next-intl";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import { studioQuote } from "../magi-2/studio-price";
import { StudioAction } from "../magi-2/StudioAction";
import { useReference } from "../magi-2/use-reference";
import { videoSelectionCredits, videoSelectionPricing } from "../video-v1/model";
import { VideoJob } from "../video-v1/VideoJob";
import { useVideoWorkspace } from "../video-v1/VideoWorkspace";
import { Reel } from "./Reel";
import {
	estimate,
	HAPPY_WAN_PATH,
	PRIME,
	SETTINGS,
	SHOTS,
	studioTool,
	type Shot,
	type StudioPlan,
} from "./studio";

import styles from "./studio.module.css";

type Props = { initialJobId: string | null; plan: StudioPlan };
type Workspace = ReturnType<typeof useVideoWorkspace>;
const appearance = { prefix: "happywan", returnPath: HAPPY_WAN_PATH, styles };

export function HappyWanStudio({ messages, ...props }: Props & { messages: AbstractIntlMessages }) {
	const common = useMessages();
	const { user } = useSession();
	return (
		<NextIntlClientProvider locale="en" messages={{ ...common, ...messages }}>
			<Surface {...props} key={user?.id ?? "guest"} />
		</NextIntlClientProvider>
	);
}

function priceFor(w: Workspace, plan: StudioPlan, productKey: HappyWanVideoKey) {
	const current = w.draft.productKey === productKey;
	const selection = { ...w.draft, productKey };
	const quote = current ? studioQuote(w) : null;
	const catalog = { accessAllowed: w.registered && !w.catalogError, models: w.models };
	const actual = current
		? (quote?.credits ?? w.previewCredits)
		: videoSelectionCredits(selection, catalog);
	const pricing = current
		? quote
			? quote.pricing
			: w.previewPricing
		: videoSelectionPricing(selection, catalog);
	const rate = plan[productKey].rates[selection.resolution]!;
	return {
		credits: actual ?? String(estimate(rate, selection.duration)),
		label: !actual ? "Estimate" : pricing?.audience === "annual" ? "Annual price" : "Credit cost",
	};
}

function Surface({ initialJobId, plan }: Props) {
	const { isLoading: resolvingOwner } = useSessionQuery();
	const tool = useMemo(() => ({ ...studioTool, resolvingOwner }), [resolvingOwner]);
	const w = useVideoWorkspace(initialJobId, tool);
	const { draft, upload, onChange, jobId } = w;
	useToolDraftSignIn(!w.registered && w.ready ? w.onSignIn : null);
	const ref = useReference(w, validHappyWanFrame);
	const locked = w.locked || w.uploading || ref.reading;
	const productKey = draft.productKey as HappyWanVideoKey;
	const canGenerate = w.registered ? w.enabled : plan[productKey].ready;
	const model = getVideoModel(productKey)!.label;
	const price = priceFor(w, plan, productKey);
	const t = useTranslations("videoV1");
	const field = useRef<HTMLTextAreaElement>(null);
	const file = useRef<HTMLInputElement>(null);
	const result = useRef<HTMLDivElement>(null);
	const [shot, select] = useState<Shot>(SHOTS[0]);
	const [undo, setUndo] = useState<string | null>(null);
	const [drag, setDrag] = useState(false);
	const [copied, setCopied] = useState<"copied" | "manual" | null>(null);
	const applied = draft.prompt === shot.prompt;
	const frame = draft.mode === "image-to-video";
	useEffect(() => {
		if (jobId) result.current?.scrollIntoView({ block: "nearest" });
	}, [jobId]);
	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(null), 2400);
		return () => window.clearTimeout(timer);
	}, [copied]);

	const message = ref.reading
		? "Checking image…"
		: w.invalidFrame
			? "Replace the image. Use sides of 240–8,000 px and a maximum ratio of 8:1."
			: ref.local
				? w.registered || !canGenerate
					? "Local preview only. Your file stays in this browser."
					: "Local preview only. Select the photo again after signing in."
				: upload.error
					? t(`errors.${upload.error}`)
					: upload.status === "uploading"
						? t("uploading", { progress: upload.progress })
						: upload.status === "sealing"
							? t("sealing")
							: upload.status === "sealed"
								? t("sealed")
								: frame && !w.confirmation
									? "Choose the first frame again, or remove it to use text only."
									: null;

	async function copy() {
		try {
			await navigator.clipboard.writeText(draft.prompt);
			setCopied("copied");
		} catch {
			field.current?.focus();
			field.current?.select();
			setCopied("manual");
		}
	}
	function apply(prompt: string, previous: string | null) {
		if (locked) return;
		setUndo(previous);
		setCopied(null);
		onChange({ prompt });
		field.current?.focus({ preventScroll: true });
		field.current?.scrollIntoView({ block: "nearest" });
	}
	function tryPrompt() {
		apply(shot.prompt, draft.prompt);
	}
	return (
		<>
			<Reel shot={shot} select={select} />
			<div className={styles.container}>
				<section
					aria-label="Create a HappyWan video"
					id="create-video"
					data-test="happywan-editor"
					className={styles.composer}
				>
					<div
						role="presentation"
						onDragOver={(event) => {
							if (!event.dataTransfer.types.includes("Files")) return;
							event.preventDefault();
							if (!locked) setDrag(true);
						}}
						onDragLeave={(event) => {
							if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrag(false);
						}}
						onDrop={(event) => {
							event.preventDefault();
							setDrag(false);
							if (!locked && event.dataTransfer.files.length)
								void ref.select(event.dataTransfer.files);
						}}
					>
						{drag && <div className={styles.drop}>Drop one photo to set the first frame</div>}
						<header className={styles.composerHead}>
							<h2>
								<Clapperboard size={17} aria-hidden />
								{frame ? "Image to video" : "Text to video"}
							</h2>
							<div>
								{undo !== null && (
									<button
										type="button"
										disabled={locked}
										onClick={() => apply(undo, null)}
										aria-label="Undo prompt"
									>
										<Undo2 size={15} aria-hidden /> Undo
									</button>
								)}
								<button type="button" disabled={locked || applied} onClick={tryPrompt}>
									{applied ? <Check size={15} aria-hidden /> : <Sparkles size={15} aria-hidden />}
									{applied ? "Prompt added" : <>Use {shot.title} prompt</>}
								</button>
							</div>
						</header>
						<div className={styles.prompt}>
							<div className={styles.reference}>
								<input
									hidden
									type="file"
									ref={file}
									accept="image/jpeg,image/png,image/webp"
									aria-label="First frame image"
									disabled={locked}
									onChange={(e) => {
										if (e.currentTarget.files?.length) void ref.select(e.currentTarget.files);
										e.currentTarget.value = "";
									}}
								/>
								<button
									type="button"
									className={styles.imageButton}
									disabled={locked}
									title={"JPG, PNG or WebP · up to " + ref.maximumBytes / 1_000_000 + " MB"}
									onClick={() => (ref.uploadLocal ? ref.uploadLocal() : file.current?.click())}
								>
									{ref.preview ? (
										<img
											src={ref.preview}
											data-clarity-mask="true"
											alt=""
											width="100"
											height="86"
										/>
									) : (
										<ImagePlus size={22} strokeWidth={1.6} aria-hidden />
									)}
									<span>
										{ref.uploadLocal ? "Upload" : ref.preview ? "Replace" : "First frame"}
									</span>
								</button>
								{frame && (
									<button
										type="button"
										disabled={w.locked}
										aria-label="Remove first frame"
										className={styles.remove}
										onClick={ref.remove}
									>
										<X size={14} aria-hidden />
									</button>
								)}
							</div>
							<textarea
								ref={field}
								id="happywan-prompt"
								data-clarity-mask="true"
								value={draft.prompt}
								disabled={w.locked}
								aria-label="Video prompt"
								maxLength={10000}
								rows={3}
								placeholder={
									frame
										? "What happens after this frame? Describe the movement, camera and sound…"
										: "Describe a scene, how the camera moves and what we hear…"
								}
								onPaste={(e) => {
									if (e.clipboardData.files.length && !e.clipboardData.getData("text/plain")) {
										e.preventDefault();
										if (!locked) void ref.select(e.clipboardData.files);
									}
								}}
								onChange={(e) => {
									setUndo(null);
									setCopied(null);
									onChange({ prompt: e.currentTarget.value });
								}}
							/>
							{draft.prompt && (
								<button
									type="button"
									aria-label="Copy prompt"
									title="Copy prompt"
									disabled={!draft.prompt.trim()}
									onClick={copy}
								>
									{copied === "copied" ? (
										<Check size={16} aria-hidden />
									) : (
										<Copy size={16} aria-hidden />
									)}
								</button>
							)}
						</div>
						{w.uploading && (
							<progress value={upload.progress} max={100} aria-label={t("uploadProgress")} />
						)}
						{(ref.message || message || copied) && (
							<output className={styles.notice}>
								{ref.message ??
									(copied
										? copied === "copied"
											? "Prompt copied"
											: "Select the text to copy it manually."
										: message)}
							</output>
						)}
						<div className={styles.tools}>
							<fieldset aria-label="Video model" className={styles.models} disabled={locked}>
								{HAPPYWAN_VIDEO_KEYS.map((key) => {
									const name = getVideoModel(key)!.label;
									const cost = priceFor(w, plan, key);
									return (
										<button
											key={key}
											type="button"
											aria-pressed={key === productKey}
											aria-label={name}
											title={
												(key === PRIME ? "Faster generation" : "Lower cost") +
												" · " +
												cost.credits +
												" credits"
											}
											onClick={() => {
												if (key !== productKey) onChange({ productKey: key });
											}}
										>
											{key === PRIME ? (
												<Zap size={16} aria-hidden />
											) : (
												<Aperture size={16} aria-hidden />
											)}
											{name}
										</button>
									);
								})}
							</fieldset>
							<Settings w={w} locked={locked} />
							<a
								className={styles.cost}
								href="#compare"
								aria-live="polite"
								data-test="happywan-cost"
							>
								<Coins size={16} aria-hidden />
								<span>
									<small>{price.label}</small>
									<strong>{price.credits} credits</strong>
								</span>
							</a>
							<StudioAction
								workspace={w}
								model={model}
								tryPrompt={tryPrompt}
								canGenerate={canGenerate}
								copied={copied === "copied"}
								copy={copy}
								reading={ref.reading}
								appearance={appearance}
							/>
						</div>
					</div>
				</section>
				<div className={styles.policy}>
					<Link href="/terms#prohibited-content" prefetch={false}>
						No adult or NSFW content. Use only images you have the right to share.
					</Link>
					{w.registered && (
						<Link href="/video/history" prefetch={false}>
							<History size={14} aria-hidden /> Video history
						</Link>
					)}
				</div>
				{jobId && (
					<div className={styles.result} ref={result} data-clarity-mask="true">
						<VideoJob key={jobId} jobId={jobId} />
					</div>
				)}
			</div>
		</>
	);
}

function Settings({ w, locked }: { w: Workspace; locked: boolean }) {
	const { draft, onChange } = w;
	return (
		<fieldset className={styles.settings} disabled={locked} aria-label="Video settings">
			<label>
				<Clock3 size={15} aria-hidden />
				<select
					aria-label="Duration"
					value={draft.duration}
					onChange={(e) => onChange({ duration: Number(e.currentTarget.value) })}
				>
					{SETTINGS.durations.map((s) => (
						<option key={s} value={s}>
							{s}s
						</option>
					))}
				</select>
				<span aria-hidden>{draft.duration}s</span>
				<ChevronDown size={13} aria-hidden />
			</label>
			<label>
				<Frame size={15} aria-hidden />
				<select
					aria-label="Aspect ratio"
					value={draft.aspectRatio}
					onChange={(e) => onChange({ aspectRatio: e.currentTarget.value })}
				>
					{SETTINGS.aspectRatios.map((ratio) => (
						<option key={ratio} value={ratio}>
							{ratio === "adaptive" ? "Adaptive" : ratio}
						</option>
					))}
				</select>
				<span aria-hidden>{draft.aspectRatio === "adaptive" ? "Adaptive" : draft.aspectRatio}</span>
				<ChevronDown size={13} aria-hidden />
			</label>
			<label>
				<Monitor size={15} aria-hidden />
				<select
					aria-label="Resolution"
					value={draft.resolution}
					onChange={(e) => onChange({ resolution: e.currentTarget.value })}
				>
					{SETTINGS.resolutions.map((resolution) => (
						<option key={resolution}>{resolution}</option>
					))}
				</select>
				<span aria-hidden>{draft.resolution}</span>
				<ChevronDown size={13} aria-hidden />
			</label>
			<button
				type="button"
				aria-label="Generate audio"
				aria-pressed={draft.sound}
				title={draft.sound ? "Generate with sound" : "Generate without sound"}
				onClick={() => onChange({ sound: !draft.sound })}
			>
				{draft.sound ? <Volume2 size={18} aria-hidden /> : <VolumeX size={18} aria-hidden />}
			</button>
		</fieldset>
	);
}
