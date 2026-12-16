"use client";

import {
	Check,
	ChevronLeft,
	ChevronRight,
	Copy,
	Expand,
	ImagePlus,
	Images,
	Film,
	MoveUpRight,
	X,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { ClipPlayer } from "./ClipPlayer";
import { CLIPS, isClip } from "./clips";
import { SHOTS, type Example, type Shot } from "./studio";

import styles from "./studio.module.css";

export function ShotPreview({
	shot,
	onShot,
	apply,
	applied,
	locked,
	aspectRatio,
	reference,
	onUseImage,
	showReference,
	onShowReference,
}: {
	shot: Example;
	onShot: (shot: Example) => void;
	apply: () => void;
	applied: boolean;
	locked: boolean;
	aspectRatio: string;
	reference: string | null;
	onUseImage: (shot: Shot) => void;
	showReference: boolean;
	onShowReference: () => void;
}) {
	const t = useTranslations("magi");
	const dialog = useRef<HTMLDialogElement>(null);
	const own = Boolean(reference && showReference);
	const video = isClip(shot) && !own;
	const group: readonly Example[] = video ? CLIPS : SHOTS;
	const index = group.indexOf(shot);
	const lastClip = useRef<Example>(CLIPS[0]);
	const lastPhoto = useRef<Example>(SHOTS[0]);
	useEffect(() => {
		if (isClip(shot)) lastClip.current = shot;
		else lastPhoto.current = shot;
	}, [shot]);
	const image = own ? reference! : `/images/magi-2/${shot}-1440.webp`;
	const alt = own ? t("refPreview") : t(`${shot}.alt`);
	const [w, h] = aspectRatio.split(":").map(Number);
	const scale = w! / h! / (16 / 9);
	const focus = own || isClip(shot) ? 0.5 : { coast: 0.67, amber: 0.5, alpine: 0.32 }[shot];
	const left = Math.min(1 - scale / 2, Math.max(scale / 2, focus));
	const step = (direction: number) =>
		onShot(
			group[((index < 0 && direction < 0 ? 0 : index) + direction + group.length) % group.length]!,
		);

	const [copied, setCopied] = useState<Example | null>(null);
	const [expanded, setExpanded] = useState<Example | null>(null);
	const [copyFailed, setCopyFailed] = useState<Example | null>(null);
	const text = useRef<HTMLParagraphElement>(null);
	const prompt = t(`${shot}.prompt`);
	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(null), 2200);
		return () => window.clearTimeout(timer);
	}, [copied]);

	async function copyExample() {
		try {
			await navigator.clipboard.writeText(prompt);
			setCopied(shot);
			setCopyFailed(null);
		} catch {
			setExpanded(shot);
			setCopyFailed(shot);
			if (text.current?.textContent === prompt)
				window.getSelection()?.selectAllChildren(text.current);
		}
	}

	return (
		<section className={styles.inspiration} aria-labelledby="example-heading">
			<div className={styles.shotBar}>
				<h2 id="example-heading">{t(video ? "videoIdeas" : own ? "yourImage" : "ideas")}</h2>
				{reference && !own && (
					<button type="button" onClick={onShowReference}>
						{t("yourImage")}
					</button>
				)}
				<button
					type="button"
					className={styles.gallerySwitch}
					aria-label={t(video ? "photoExamples" : "videoExamples")}
					title={t(video ? "photoExamples" : "videoExamples")}
					onClick={() => onShot(video ? lastPhoto.current : lastClip.current)}
				>
					{video ? <Images size={16} aria-hidden /> : <Film size={16} aria-hidden />}
					<span>{t(video ? "photoExamples" : "videoExamples")}</span>
				</button>
				<div>
					{!own && (
						<span>
							0{index + 1} <i>/</i> 0{group.length}
						</span>
					)}
					<button type="button" aria-label={t("previous")} onClick={() => step(-1)}>
						<ChevronLeft size={18} aria-hidden />
					</button>
					<button type="button" aria-label={t("next")} onClick={() => step(1)}>
						<ChevronRight size={18} aria-hidden />
					</button>
				</div>
			</div>
			<div className={styles.gallery} data-movies={video}>
				{video && isClip(shot) ? (
					<ClipPlayer key={shot} clip={shot} />
				) : (
					<div className={styles.frame} data-test="shot-preview" data-own={own}>
						<img
							className={styles.art}
							src={image}
							alt={alt}
							width="1440"
							height="810"
							fetchPriority="high"
							data-clarity-mask={own ? "true" : undefined}
						/>
						<div
							className={styles.mask}
							data-full={scale === 1}
							aria-hidden
							style={{
								left: `${scale < 1 ? left * 100 : 50}%`,
								width: `${Math.min(1, scale) * 100}%`,
								height: `${Math.min(1, 1 / scale) * 100}%`,
							}}
						/>
						<div className={styles.frameHeader}>
							<span>
								{own ? t("refPreview") : t("preview")}
								<i /> {aspectRatio}
							</span>
							<button
								type="button"
								aria-label={t("expand")}
								onClick={() => dialog.current?.showModal()}
							>
								<Expand size={18} aria-hidden />
							</button>
						</div>

						<div className={styles.frameFooter}>
							<h3>{own ? t("yourImage") : t(`${shot}.name`)}</h3>
							{!reference && !isClip(shot) && (
								<button type="button" onClick={() => onUseImage(shot)} disabled={locked}>
									<ImagePlus size={17} aria-hidden />
									{t("promptFrame")}
								</button>
							)}
						</div>
					</div>
				)}
				<div className={styles.thumbnails}>
					{group.map((item) => (
						<button
							key={item}
							type="button"
							onClick={() => onShot(item)}
							aria-pressed={item === shot && !own}
							aria-label={t(`${item}.name`)}
						>
							<img src={`/images/magi-2/${item}-384.webp`} alt="" width="384" height="216" />
							<span>{t(`${item}.kind`)}</span>
							{item === shot && !own && (
								<i>
									<Check size={13} strokeWidth={3} aria-hidden />
								</i>
							)}
						</button>
					))}
				</div>
			</div>
			{!own && (
				<div className={styles.caption} data-movie={video}>
					{video && <span className={styles.ideaLabel}>{t("exampleLabel")}</span>}
					<p
						ref={text}
						className={styles.example}
						data-expanded={expanded === shot}
						id="magi-example"
					>
						{prompt}
					</p>
					<div>
						<button
							type="button"
							className={styles.expandText}
							aria-controls="magi-example"
							aria-expanded={expanded === shot}
							onClick={() => setExpanded(expanded === shot ? null : shot)}
						>
							{t(expanded === shot ? "less" : "more")}
						</button>
						<button
							type="button"
							className={styles.copyExample}
							onClick={copyExample}
							aria-label={t("copyExample")}
							title={t("copyExample")}
						>
							{copied === shot ? <Check size={17} aria-hidden /> : <Copy size={17} aria-hidden />}
							<span aria-live="polite">{t(copied === shot ? "copied" : "copy")}</span>
						</button>
						<button
							type="button"
							className={styles.usePrompt}
							disabled={locked || applied}
							onClick={apply}
						>
							{applied ? <Check size={16} aria-hidden /> : <MoveUpRight size={16} aria-hidden />}
							{t(applied ? "applied" : "use")}
						</button>
					</div>
					{copyFailed === shot && <output>{t("copyFail")}</output>}
				</div>
			)}
			{!video && (
				<dialog ref={dialog} className={styles.lightbox} aria-label={alt} closedby="any">
					<img
						src={image}
						alt={alt}
						width="1440"
						height="810"
						data-clarity-mask={own ? "true" : undefined}
					/>
					<button type="button" onClick={() => dialog.current?.close()} aria-label={t("close")}>
						<X size={21} aria-hidden />
					</button>
				</dialog>
			)}
		</section>
	);
}
