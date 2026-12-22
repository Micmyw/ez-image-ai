"use client";

import {
	Check,
	Coins,
	Copy,
	History,
	ImagePlus,
	Trash2,
	Sparkles,
	Undo2,
	Volume2,
	VolumeX,
	X,
} from "lucide-react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useEffect, useRef, useState, type RefObject } from "react";

import { studioQuote } from "../magi-2/studio-price";
import { StudioAction } from "../magi-2/StudioAction";
import type { useReference } from "../magi-2/use-reference";
import { publicPagePath } from "../public-content/lib/indexing";
import { VideoModelIcon } from "../video-v1/VideoModelIcon";
import type { useVideoWorkspace } from "../video-v1/VideoWorkspace";
import type { StudioCopy } from "./messages.server";
import type { seedancePlan } from "./plan.server";
import { estimate, SEEDANCE_PATH } from "./studio";
import { VideoOptions } from "./VideoOptions";

import styles from "./studio.module.css";

type Props = {
	w: ReturnType<typeof useVideoWorkspace>;
	reference: ReturnType<typeof useReference>;
	field: RefObject<HTMLTextAreaElement | null>;
	plan: ReturnType<typeof seedancePlan>;
	locale: string;
	copy: StudioCopy;
	clearPrompt: () => void;
	useOpening: () => void;
	undo: (() => void) | null;
	clearUndo: () => void;
};

export function SeedanceComposer({
	w,
	reference,
	field,
	plan,
	locale,
	copy,
	clearPrompt,
	useOpening,
	undo,
	clearUndo,
}: Props) {
	const t = useTranslations("magi");
	const v = useTranslations("videoV1");
	const { draft, upload, onChange } = w;
	const file = useRef<HTMLInputElement>(null);
	const [copied, setCopied] = useState<"copied" | "copyFail" | null>(null);
	const [drag, setDrag] = useState(false);
	const locked = w.locked || w.uploading || reference.reading;
	const frame = draft.mode === "image-to-video";
	const ready = w.registered ? w.enabled : plan.ready;
	const quote = studioQuote(w);
	const credits = quote?.credits ?? w.previewCredits;
	const pricing = quote ? quote.pricing : w.previewPricing;
	const estimateCredits = estimate(plan.rates[draft.resolution]!, draft.duration);
	const cost = t("unit", { count: credits ?? String(estimateCredits) });
	const costKind = !credits
		? t("estimate")
		: pricing?.audience === "annual"
			? v("retail.annual")
			: t("cost");
	const notice =
		reference.message ??
		(reference.reading
			? t("imageLoad")
			: w.invalidFrame
				? v("seedance26Frame")
				: reference.local
					? t(w.registered || !ready ? "unavailableRef" : "localOnly")
					: upload.error
						? v(`errors.${upload.error}`)
						: upload.status === "uploading"
							? v("uploading", { progress: upload.progress })
							: upload.status === "sealing"
								? v("sealing")
								: upload.status === "sealed"
									? v("sealed")
									: frame && !w.confirmation
										? t("reselect")
										: null);

	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(null), 2300);
		return () => window.clearTimeout(timer);
	}, [copied]);
	async function copyDraft() {
		try {
			await navigator.clipboard.writeText(draft.prompt);
			setCopied("copied");
		} catch {
			field.current?.select();
			setCopied("copyFail");
		}
	}

	return (
		<section
			className={styles.composer}
			aria-labelledby="seedance-prompt-label"
			data-test="seedance-editor"
			data-clarity-mask="true"
		>
			<div
				role="presentation"
				className={styles.pad}
				onDragOver={(event) => {
					if (!event.dataTransfer.types.includes("Files")) return;
					event.preventDefault();
					if (!locked) setDrag(true);
				}}
				onDragLeave={(event) => {
					if (
						!(
							event.relatedTarget instanceof Node &&
							event.currentTarget.contains(event.relatedTarget)
						)
					)
						setDrag(false);
				}}
				onDrop={(event) => {
					if (!event.dataTransfer.types.includes("Files")) return;
					event.preventDefault();
					setDrag(false);
					if (!locked && event.dataTransfer.files.length)
						void reference.select(event.dataTransfer.files);
				}}
			>
				{drag && <div className={styles.drop}>{copy.firstFrame}</div>}

				<h2 className={styles.sr} id="seedance-prompt-label">
					{v(frame ? "imageMode" : "textMode")}
				</h2>
				<div className={styles.inputArea}>
					<div className={styles.frame}>
						<input
							type="file"
							ref={file}
							accept="image/png,image/jpeg,image/webp"
							hidden
							aria-label={copy.firstFrame}
							disabled={locked}
							onChange={(event) => {
								if (event.currentTarget.files?.length)
									void reference.select(event.currentTarget.files);
								event.currentTarget.value = "";
							}}
						/>
						<button
							aria-label={
								reference.uploadLocal
									? t("uploadLocal")
									: reference.preview
										? copy.replaceFrame
										: copy.firstFrame
							}
							title={t("referenceHint", { size: reference.maximumBytes / 1_000_000 })}
							type="button"
							disabled={locked}
							onClick={() =>
								reference.uploadLocal ? reference.uploadLocal() : file.current?.click()
							}
						>
							{reference.preview ? (
								<img src={reference.preview} width={88} height={100} alt="" />
							) : (
								<ImagePlus size={22} aria-hidden />
							)}
							<span>
								{reference.uploadLocal
									? t("uploadLocal")
									: reference.preview
										? copy.replaceFrame
										: copy.frame}
							</span>
						</button>
						{frame && (
							<button
								type="button"
								className={styles.remove}
								aria-label={v("removeImage")}
								disabled={w.locked}
								onClick={reference.remove}
							>
								<X size={16} aria-hidden />
							</button>
						)}
					</div>

					<div className={styles.prompt}>
						<textarea
							ref={field}
							aria-label={v("prompt")}
							maxLength={10000}
							rows={3}
							disabled={w.locked}
							spellCheck
							placeholder={frame ? v("motionPlaceholder") : copy.placeholder}
							value={draft.prompt}
							onPaste={(event) => {
								if (
									event.clipboardData.files.length &&
									!event.clipboardData.getData("text/plain")
								) {
									event.preventDefault();
									if (!locked) void reference.select(event.clipboardData.files);
								}
							}}
							onChange={(event) => {
								clearUndo();
								setCopied(null);
								onChange({ prompt: event.currentTarget.value });
							}}
						/>

						<div className={styles.helpers}>
							{(ready || draft.prompt.trim()) && (
								<button
									type="button"
									data-test="seedance-opening"
									disabled={locked}
									onClick={useOpening}
								>
									<Sparkles size={15} aria-hidden />
									{copy.opening}
								</button>
							)}
							{undo && (
								<button type="button" disabled={locked} onClick={undo}>
									<Undo2 size={15} aria-hidden />
									{t("undo")}
								</button>
							)}
							{draft.prompt.length > 0 && (
								<div className={styles.counter}>
									<span>
										{draft.prompt.length.toLocaleString(locale)} / {(10000).toLocaleString(locale)}
									</span>
									<button
										type="button"
										onClick={copyDraft}
										aria-label={copy.copy}
										title={copy.copy}
									>
										{copied === "copied" ? (
											<Check size={15} aria-hidden />
										) : (
											<Copy size={15} aria-hidden />
										)}
									</button>
									<button
										type="button"
										disabled={locked}
										onClick={clearPrompt}
										aria-label={copy.clear}
										title={copy.clear}
									>
										<Trash2 size={15} aria-hidden />
									</button>
								</div>
							)}
						</div>
					</div>
				</div>
				{w.uploading && (
					<progress value={upload.progress} max={100} aria-label={v("uploadProgress")} />
				)}
				{(notice || copied) && (
					<output className={styles.notice}>{copied ? t(copied) : notice}</output>
				)}
				<div className={styles.toolbar}>
					<div className={styles.tools}>
						<span className={styles.model}>
							<VideoModelIcon family="Seedance" size={20} />
							Seedance 2.6
						</span>
						<VideoOptions
							copy={copy}
							cost={costKind + " · " + cost}
							draft={draft}
							disabled={locked}
							change={(patch) => {
								clearUndo();
								onChange(patch);
							}}
						/>
						<button
							type="button"
							className={styles.audio}
							role="switch"
							aria-checked={draft.sound}
							aria-label={v("sound")}
							disabled={locked}
							onClick={() => onChange({ sound: !draft.sound })}
						>
							{draft.sound ? <Volume2 size={16} aria-hidden /> : <VolumeX size={16} aria-hidden />}
							<span>{v("sound")}</span>
							<i aria-hidden />
						</button>
					</div>
					<div
						className={styles.cost}
						data-test="seedance-cost"
						aria-live="polite"
						title={costKind}
					>
						<small>{costKind}</small>
						<strong>
							<Coins size={15} aria-hidden />
							{cost}
						</strong>
					</div>
					<StudioAction
						workspace={w}
						model="Seedance 2.6"
						tryPrompt={useOpening}
						canGenerate={ready}
						copied={copied === "copied"}
						copy={copyDraft}
						reading={reference.reading}
						appearance={{
							prefix: "seedance",
							compact: true,
							autoLabel: copy.auto,
							returnPath: publicPagePath(SEEDANCE_PATH, locale),
							styles,
						}}
					/>
				</div>
			</div>
			<div className={styles.policy}>
				<Link href={publicPagePath("/terms", locale) + "#prohibited-content"} prefetch={false}>
					{t("safety")}
				</Link>
				{w.registered && (
					<Link href="/video/history" prefetch={false}>
						<History size={14} aria-hidden />
						{v("history")}
					</Link>
				)}
			</div>
		</section>
	);
}
