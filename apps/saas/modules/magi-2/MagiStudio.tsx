"use client";

import { useSession } from "@auth/hooks/use-session";
import { useSessionQuery } from "@auth/lib/api";
import { useToolDraftSignIn } from "@media/lib/generation-mode-context";
import { getVideoModel, MAGI_VIDEO_KEY } from "@repo/config/video-models";
import type EnglishCopy from "@repo/i18n/translations/en/magi-2.json";
import {
	ArrowUpRight,
	ArrowUp,
	Clapperboard,
	Check,
	ChevronDown,
	Copy,
	History,
	ImagePlus,
	LockKeyhole,
	Sparkles,
	Trash2,
	Undo2,
	X,
} from "lucide-react";
import {
	NextIntlClientProvider,
	useMessages,
	useTranslations,
	type AbstractIntlMessages,
} from "next-intl";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import { VideoJob } from "../video-v1/VideoJob";
import { VideoModelIcon } from "../video-v1/VideoModelIcon";
import { useVideoWorkspace } from "../video-v1/VideoWorkspace";
import { ShotPreview } from "./ShotPreview";
import { ShotSettings } from "./ShotSettings";
import {
	EXAMPLES,
	type Example,
	STUDIO_MODELS,
	studioTool,
	type Shot,
	type StudioModel,
	type StudioPlan,
} from "./studio";
import { studioPrice } from "./studio-price";
import { StudioAction } from "./StudioAction";
import { useReference } from "./use-reference";

import styles from "./studio.module.css";

type StudioProps = {
	locale: string;
	copy: typeof EnglishCopy;
	initialJobId: string | null;
	plan: StudioPlan;
};
export function MagiStudio({
	videoMessages,
	...props
}: StudioProps & { videoMessages: AbstractIntlMessages }) {
	const messages = useMessages();
	const { user } = useSession();
	return (
		<NextIntlClientProvider
			locale={props.locale}
			messages={{ ...messages, videoV1: videoMessages, magi: props.copy }}
		>
			<StudioSurface key={user?.id ?? "guest"} {...props} />
		</NextIntlClientProvider>
	);
}

function StudioSurface({ initialJobId, locale, plan, copy }: StudioProps) {
	const t = useTranslations("magi");
	const v = useTranslations("videoV1");
	// Use the same cached session as StudioShell. Do not edit a transient guest draft while an account is loading.
	const { isLoading: resolvingOwner } = useSessionQuery();
	const tool = useMemo(() => ({ ...studioTool(locale), resolvingOwner }), [locale, resolvingOwner]);
	const workspace = useVideoWorkspace(initialJobId, tool);
	const { draft, upload, onChange, registered, jobId } = workspace;
	useToolDraftSignIn(!registered && workspace.ready ? workspace.onSignIn : null);
	const reference = useReference(workspace);
	const locked = workspace.locked || workspace.uploading || reference.reading;
	const [dragging, setDragging] = useState(false);
	const [showReference, setShowReference] = useState(true);
	const [hiddenJob, setHiddenJob] = useState<string | null>(null);
	const [selected, setSelected] = useState<Example | null>(null);
	const [undo, setUndo] = useState<string | null>(null);
	const [away, setAway] = useState(false);
	const [clipboard, setClipboard] = useState<"copied" | "copyFail" | null>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const editor = useRef<HTMLDivElement>(null);
	const stage = useRef<HTMLDivElement>(null);
	const lastJob = useRef(initialJobId);
	useEffect(() => {
		if (jobId && jobId !== lastJob.current && stage.current) {
			const position = stage.current.getBoundingClientRect();
			if (position.top < 64 || position.top > window.innerHeight - 160)
				stage.current.scrollIntoView({ block: "start" });
		}
		lastJob.current = jobId;
	}, [jobId]);
	const shot = selected ?? EXAMPLES.find((item) => copy[item].prompt === draft.prompt) ?? "art";
	const applied = draft.prompt === copy[shot].prompt;
	const productKey = draft.productKey as StudioModel;
	const model = getVideoModel(productKey)!.label;
	const activeJob = jobId && jobId !== hiddenJob;
	const currentPlan = plan[productKey];
	const canGenerate = registered ? workspace.enabled : currentPlan.ready;
	const activeRef = Boolean(reference.preview || draft.mode === "image-to-video");
	const feedback = reference.reading
		? t("imageLoad")
		: reference.local
			? t(registered || !currentPlan.ready ? "unavailableRef" : "localOnly")
			: upload.error
				? v(`errors.${upload.error}`)
				: upload.status === "uploading"
					? v("uploading", { progress: upload.progress })
					: upload.status === "sealing"
						? v("sealing")
						: upload.status === "sealed"
							? v("sealed")
							: draft.mode === "image-to-video" && !workspace.confirmation
								? t("reselect")
								: null;

	useEffect(() => {
		if (!clipboard) return;
		const timer = window.setTimeout(() => setClipboard(null), 2400);
		return () => window.clearTimeout(timer);
	}, [clipboard]);

	async function copyPrompt() {
		try {
			await navigator.clipboard.writeText(draft.prompt);
			setClipboard("copied");
		} catch {
			field.current?.focus();
			field.current?.select();
			setClipboard("copyFail");
		}
	}

	useEffect(() => {
		const node = editor.current;
		if (!node) return;
		const observer = new IntersectionObserver(([entry]) => {
			if (entry) setAway(!entry.isIntersecting && entry.boundingClientRect.bottom < 0);
		});
		observer.observe(node);
		return () => observer.disconnect();
	}, []);
	function focusEditor() {
		field.current?.focus({ preventScroll: true });
		editor.current?.scrollIntoView({ block: "nearest" });
	}
	function replacePrompt(prompt: string) {
		if (locked) return;
		setUndo(draft.prompt);
		setClipboard(null);
		onChange({ prompt });
		focusEditor();
	}
	function chooseShot(value: Example) {
		setShowReference(false);
		setSelected(value);
	}
	function setModel(key: StudioModel, scroll = false) {
		if (locked) return;
		if (productKey !== key) onChange({ productKey: key, resolution: "1080p" });
		if (scroll) focusEditor();
	}
	function selectReference(source: FileList | Shot) {
		if (locked) return;
		setShowReference(true);
		if (jobId) setHiddenJob(jobId);
		void reference.select(source);
	}
	const applyShot = () => replacePrompt(copy[shot].prompt);

	return (
		<>
			<div className={styles.workspace} data-test="magi-workspace">
				<div
					role="presentation"
					ref={editor}
					className={styles.editor}
					data-test="magi-editor"
					onDragOver={(event) => {
						if (!event.dataTransfer.types.includes("Files")) return;
						event.preventDefault();
						if (!locked) setDragging(true);
					}}
					onDragLeave={(event) => {
						if (!event.currentTarget.contains(event.relatedTarget as Node | null))
							setDragging(false);
					}}
					onDrop={(event) => {
						event.preventDefault();
						setDragging(false);
						if (locked || !event.dataTransfer.files.length) return;
						selectReference(event.dataTransfer.files);
					}}
				>
					<section aria-label={v("newVideo")}>
						{dragging && (
							<div className={styles.drop}>
								<ImagePlus size={32} />
								{t("drop")}
							</div>
						)}

						<div className={styles.editorHeader}>
							<span>
								<Clapperboard size={17} aria-hidden />
								{t(activeRef ? "imageMode" : "textMode")}
							</span>
							<span>
								<LockKeyhole size={14} aria-hidden />
								{t("private")}
							</span>
						</div>
						<div className={styles.promptCard}>
							<div className={styles.reference}>
								<input
									hidden
									type="file"
									ref={input}
									accept="image/jpeg,image/png,image/webp"
									aria-label={v("reference")}
									disabled={locked}
									onChange={(event) => {
										const files = event.currentTarget.files;
										if (files?.length) selectReference(files);
										event.currentTarget.value = "";
									}}
								/>
								<button
									type="button"
									className={styles.addImage}
									disabled={locked}
									onClick={() => {
										if (reference.uploadLocal) {
											reference.uploadLocal();
										} else if (reference.preview && !upload.error) {
											setShowReference(true);
											if (jobId) setHiddenJob(jobId);
											stage.current?.scrollIntoView({ block: "start" });
										} else input.current?.click();
									}}
									title={t("referenceHint", { size: reference.maximumBytes / 1_000_000 })}
								>
									{reference.preview ? (
										<img
											data-clarity-mask="true"
											alt=""
											src={reference.preview}
											width="110"
											height="116"
										/>
									) : (
										<ImagePlus size={24} strokeWidth={1.6} aria-hidden />
									)}
									<span>
										{reference.uploadLocal
											? t("uploadLocal")
											: reference.preview
												? v("reference")
												: t("referenceAdd")}
									</span>
								</button>
								{activeRef && (
									<button
										type="button"
										className={styles.remove}
										onClick={reference.remove}
										disabled={workspace.locked}
										aria-label={v("removeImage")}
									>
										<X size={16} aria-hidden />
									</button>
								)}
							</div>
							<div className={styles.field}>
								<textarea
									ref={field}
									id="magi-prompt"
									data-clarity-mask="true"
									aria-label={t("prompt")}
									value={draft.prompt}
									disabled={workspace.locked}
									rows={3}
									maxLength={10000}
									placeholder={t("placeholder")}
									onPaste={(event) => {
										const transfer = event.clipboardData;
										if (transfer.files.length && !transfer.getData("text/plain")) {
											event.preventDefault();
											selectReference(transfer.files);
										}
									}}
									onChange={(event) => {
										setUndo(null);
										setClipboard(null);
										onChange({ prompt: event.currentTarget.value });
									}}
								/>
								<div className={styles.promptTools}>
									{undo !== null && (
										<button
											type="button"
											onClick={() => {
												onChange({ prompt: undo });
												setUndo(null);
												setClipboard(null);
												field.current?.focus();
											}}
											disabled={locked}
											title={t("undo")}
											aria-label={t("undo")}
										>
											<Undo2 aria-hidden size={16} />
										</button>
									)}
									{!draft.prompt && canGenerate && (
										<button
											type="button"
											className={styles.tryPrompt}
											onClick={applyShot}
											disabled={locked}
										>
											<Sparkles size={15} aria-hidden />
											{t("tryPrompt")}
										</button>
									)}
									{draft.prompt && (
										<>
											<button
												type="button"
												onClick={() => replacePrompt("")}
												aria-label={t("clear")}
												title={t("clear")}
												disabled={locked}
											>
												<Trash2 size={16} aria-hidden />
											</button>
											<button
												type="button"
												onClick={copyPrompt}
												aria-label={t("copy")}
												title={t("copy")}
												disabled={!draft.prompt.trim()}
											>
												{clipboard === "copied" ? (
													<Check size={16} aria-hidden />
												) : (
													<Copy size={16} aria-hidden />
												)}
											</button>
										</>
									)}
									{!activeRef && !draft.prompt && !canGenerate && (
										<small className={styles.fileHint}>
											{t("referenceHint", { size: reference.maximumBytes / 1_000_000 })}
										</small>
									)}
									<span>{draft.prompt.length} / 10000</span>
								</div>
							</div>
						</div>
						{workspace.uploading && (
							<progress value={upload.progress} max={100} aria-label={v("uploadProgress")} />
						)}
						{(reference.message || feedback || clipboard) && (
							<output className={styles.notice}>
								{reference.message ?? (clipboard ? t(clipboard) : feedback)}
							</output>
						)}
						<div className={styles.toolbar}>
							<label className={styles.model}>
								<VideoModelIcon family={getVideoModel(productKey)!.family} size={17} />
								<select
									value={productKey}
									disabled={locked}
									aria-label={t("model")}
									onChange={(event) => setModel(event.currentTarget.value as StudioModel)}
								>
									{STUDIO_MODELS.map((key) => (
										<option key={key} value={key}>
											{getVideoModel(key)!.label}
										</option>
									))}
								</select>
								<strong aria-hidden>{model}</strong>
								<ChevronDown size={15} aria-hidden />
							</label>
							<ShotSettings workspace={workspace} plan={plan} locked={locked} model={model} />
							<StudioAction
								workspace={workspace}
								model={model}
								tryPrompt={applyShot}
								canGenerate={canGenerate}
								copied={clipboard === "copied"}
								copy={copyPrompt}
								reading={reference.reading}
							/>
						</div>
					</section>
				</div>
				<div className={styles.policy}>
					<Link href="/terms#prohibited-content" prefetch={false}>
						{t("safety")}
					</Link>
					{registered && (
						<Link href="/video/history" prefetch={false}>
							<History size={15} aria-hidden />
							{v("history")}
						</Link>
					)}
				</div>
				<div className={styles.stage} ref={stage}>
					{jobId && (
						<div className={styles.jobSwitch}>
							<button
								type="button"
								aria-pressed={Boolean(activeJob)}
								onClick={() => setHiddenJob(null)}
							>
								{t("yourVideo")}
							</button>
							<button type="button" aria-pressed={!activeJob} onClick={() => setHiddenJob(jobId)}>
								{t("viewIdea")}
							</button>
						</div>
					)}
					{activeJob ? (
						<VideoJob key={jobId} jobId={jobId} />
					) : (
						<ShotPreview
							shot={shot}
							onShot={chooseShot}
							applied={applied}
							locked={locked}
							apply={applyShot}
							aspectRatio={draft.aspectRatio}
							reference={reference.preview}
							showReference={showReference}
							onShowReference={() => setShowReference(true)}
							onUseImage={(image) => {
								selectReference(image);
								focusEditor();
							}}
						/>
					)}
				</div>
			</div>
			<section className={styles.compare} id="compare" aria-labelledby="magi-comparison">
				<div>
					<h2 id="magi-comparison">{t("compare")}</h2>
					<p>{t("compareLead")}</p>
					<span>{t("compareCaption", { seconds: draft.duration, ratio: draft.aspectRatio })}</span>
				</div>
				{STUDIO_MODELS.map((key) => {
					const price = studioPrice(workspace, plan, key, draft.duration);
					const selected = productKey === key;
					const name = getVideoModel(key)!.label;
					return (
						<article key={key} data-selected={selected}>
							<h3>{name}</h3>
							<strong>{t("unit", { count: price.credits })}</strong>
							<span>{t(price.estimated ? "estimate" : "cost")}</span>
							<p>{t(key === MAGI_VIDEO_KEY ? "magiNote" : "seedanceNote")}</p>
							<button
								type="button"
								disabled={locked}
								aria-pressed={selected}
								onClick={() => setModel(key, true)}
							>
								{selected ? (
									<>
										<Check size={16} aria-hidden />
										{t("active")}
									</>
								) : (
									<>
										{t("switchModel", { model: name })} <ArrowUpRight size={15} aria-hidden />
									</>
								)}
							</button>
						</article>
					);
				})}
			</section>
			{away && !activeJob && (
				<button className={styles.back} type="button" onClick={focusEditor}>
					<ArrowUp size={16} aria-hidden />
					{t("back")}
				</button>
			)}
		</>
	);
}
