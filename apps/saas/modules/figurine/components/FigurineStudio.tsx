"use client";

import { ToolPromptProvider, useToolPrompt } from "@media/lib/tool-prompt-context";
import { ArrowRightIcon, CheckIcon, RotateCcwIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import Image from "next/image";
import Link from "next/link";
import { useEffect, useId, useRef, useState, type PointerEvent, type ReactNode } from "react";

import {
	buildFigurinePrompt,
	FIGURINE_PATH,
	FIGURINE_PRESETS,
	figurineHref,
	parseFigurinePreset,
	type FigurinePreset,
} from "../lib/presets";

import styles from "./figurine-studio.module.css";

type StudioProps = {
	variant: "home" | "tool";
	locale: string;
	initialPreset?: FigurinePreset;
	children?: ReactNode;
};

export function FigurineStudio({ initialPreset = "camera", ...props }: StudioProps) {
	const [selected, setSelected] = useState(initialPreset);
	const studio = (
		<Workbench
			{...props}
			initialPreset={initialPreset}
			selected={selected}
			setSelected={setSelected}
		/>
	);
	if (props.variant === "home") return studio;
	return (
		<ToolPromptProvider
			initialPrompt={buildFigurinePrompt(selected)}
			initialAspectRatio="1:1"
			returnPath={FIGURINE_PATH}
			returnLook={selected}
			returnLocale={props.locale}
			requireReference
			rasterOnly
			lockAspectRatio
			presetOnly
		>
			{studio}
		</ToolPromptProvider>
	);
}

function Workbench({
	variant,
	locale,
	initialPreset,
	selected,
	setSelected,
	children,
}: StudioProps & { selected: FigurinePreset; setSelected: (preset: FigurinePreset) => void }) {
	const t = useTranslations("figurine.studio");
	const tool = useTranslations("figurine");
	const editor = useToolPrompt();
	const id = useId();
	const [open, setOpen] = useState(false);
	const choiceTouch = useRef<{ pointerId: number; x: number; y: number } | null>(null);
	const isTool = variant === "tool";
	const locked = isTool && (!editor?.ready || editor.busy);
	const Heading = isTool ? "h1" : "h2";

	useEffect(() => {
		if (!isTool || locked) return;
		function restoreLook() {
			const look = new URLSearchParams(window.location.search).get("look");
			setSelected(parseFigurinePreset(look ?? initialPreset));
		}
		restoreLook();
		window.addEventListener("popstate", restoreLook);
		return () => window.removeEventListener("popstate", restoreLook);
	}, [initialPreset, isTool, locked, setSelected]);

	function chooseLook(next: FigurinePreset) {
		if (locked) return;
		if (isTool && next !== selected) {
			const url = new URL(window.location.href);
			url.searchParams.set("look", next);
			window.history.replaceState(null, "", url.pathname + url.search + url.hash);
		}
		setSelected(next);
		setOpen(true);
	}

	function startChoiceTouch(event: PointerEvent<HTMLInputElement>) {
		choiceTouch.current =
			event.pointerType === "touch" && event.isPrimary
				? { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
				: null;
	}

	function finishChoiceTouch(event: PointerEvent<HTMLInputElement>, preset: FigurinePreset) {
		const start = choiceTouch.current;
		choiceTouch.current = null;
		// A tap immediately after a box drag can end without a click. Leave swipes to the browser.
		if (
			start?.pointerId === event.pointerId &&
			Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 8
		)
			chooseLook(preset);
	}

	return (
		<section
			className={styles.studio}
			data-variant={variant}
			data-editor-dock-clear={isTool ? undefined : ""}
			data-test="figurine-studio"
			aria-labelledby={`${id}-title`}
		>
			<div className={styles.sheet}>
				<div className={styles.introduction}>
					<Heading id={`${id}-title`} className={styles.title}>
						<span className={styles.toolName}>{tool("name")}</span>
						<span className={styles.headline}>{t("title")}</span>
					</Heading>
					<p className={styles.intro}>{t("intro")}</p>
				</div>
				<SampleBox selected={selected} open={open} setOpen={setOpen} eager={isTool} />
				<div className={styles.actions}>
					<fieldset className={styles.choices} disabled={locked}>
						<legend>{t("choices")}</legend>
						<div className={styles.tray}>
							{FIGURINE_PRESETS.map((preset) => (
								<label className={styles.choice} key={preset}>
									<input
										className={styles.choiceInput}
										type="radio"
										name={`${id}-look`}
										value={preset}
										checked={selected === preset}
										onPointerDown={startChoiceTouch}
										onPointerUp={(event) => finishChoiceTouch(event, preset)}
										onPointerCancel={() => {
											choiceTouch.current = null;
										}}
										onClick={() => setOpen(true)}
										onChange={() => chooseLook(preset)}
									/>
									<span className={styles.thumbnail}>
										<Image src={`/images/figurine/prop-${preset}.webp`} alt="" fill sizes="90px" />
										<CheckIcon className={styles.check} aria-hidden="true" />
									</span>
									<span className={styles.choiceName}>{t(`presets.${preset}`)}</span>
								</label>
							))}
						</div>
					</fieldset>
					<Link
						className={styles.usePhoto}
						href={isTool ? "#image-editor" : `${figurineHref(locale, selected)}#image-editor`}
						prefetch={false}
					>
						{t("usePhoto")} <ArrowRightIcon aria-hidden="true" />
					</Link>
				</div>
			</div>
			{isTool && (
				<section className={styles.editor} id="image-editor" aria-labelledby={`${id}-editor-title`}>
					<header className={styles.editorHeader}>
						<div>
							<h2 id={`${id}-editor-title`}>{t("editorTitle")}</h2>
							<p>{t("editorIntro")}</p>
						</div>
						<span className={styles.editorLook}>
							<Image src={`/images/figurine/${selected}.webp`} alt="" width={50} height={50} />
							{t(`presets.${selected}`)}
						</span>
					</header>
					{children}
				</section>
			)}
		</section>
	);
}

function SampleBox({
	selected,
	open,
	setOpen,
	eager,
}: {
	selected: FigurinePreset;
	open: boolean;
	setOpen: (open: boolean) => void;
	eager: boolean;
}) {
	const t = useTranslations("figurine.studio");
	const windowId = useId();
	const stage = useRef<HTMLDivElement>(null);
	const origin = useRef<{ pointerId: number; x: number; y: number } | null>(null);
	const openedByDrag = useRef(false);

	function startPull(event: PointerEvent<HTMLButtonElement>) {
		openedByDrag.current = false;
		if (open || event.button !== 0 || !event.isPrimary) return;
		origin.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
		event.currentTarget.setPointerCapture(event.pointerId);
	}
	function movePull(event: PointerEvent<HTMLButtonElement>) {
		const start = origin.current;
		if (!start || start.pointerId !== event.pointerId) return;
		const offset = Math.max(0, Math.min(event.clientX - start.x, 36));
		stage.current?.style.setProperty("--pull", `${offset}px`);
	}
	function resetPull() {
		origin.current = null;
		stage.current?.style.removeProperty("--pull");
	}
	function finishPull(event: PointerEvent<HTMLButtonElement>) {
		const start = origin.current;
		if (!start || start.pointerId !== event.pointerId) return;
		const distance = event.clientX - start.x;
		if (distance >= 32 && distance > Math.abs(event.clientY - start.y)) {
			openedByDrag.current = true;
			setOpen(true);
		}
		resetPull();
	}

	return (
		<div className={styles.scene} ref={stage} data-open={open} data-test="figurine-sample-box">
			<div className={styles.carton}>
				<div className={styles.boxFace}>
					<div className={styles.boxPrint} aria-hidden="true">
						<span>{t(`presets.${selected}`)}</span>
						<span className={styles.stamp} />
					</div>
					<div className={styles.window} id={windowId}>
						<Image
							className={styles.artwork}
							src={`/images/figurine/${selected}.webp`}
							alt={t(`artAlt.${selected}`)}
							key={selected}
							fill
							sizes="(max-width: 720px) 62vw, (max-width: 1150px) 38vw, 460px"
							loading={eager ? "eager" : "lazy"}
							fetchPriority={eager ? "high" : undefined}
							draggable={false}
						/>
						<div className={styles.paperStrip} aria-hidden="true" />
					</div>
				</div>
				<button
					className={styles.pullTab}
					type="button"
					aria-controls={windowId}
					aria-expanded={open}
					onPointerDown={startPull}
					onPointerMove={movePull}
					onPointerUp={finishPull}
					onPointerCancel={resetPull}
					onLostPointerCapture={resetPull}
					onClick={(event) => {
						if (!event.detail || !openedByDrag.current) setOpen(!open);
						openedByDrag.current = false;
					}}
				>
					<span>{t(open ? "repack" : "reveal")}</span>
					{open ? <RotateCcwIcon aria-hidden="true" /> : <ArrowRightIcon aria-hidden="true" />}
				</button>
			</div>
			<figure className={styles.sourcePhoto}>
				<div className={styles.sourceImage}>
					<Image
						src="/images/figurine/source.webp"
						alt={t("sourceAlt")}
						fill
						sizes="(max-width: 720px) 28vw, 166px"
						draggable={false}
					/>
				</div>
				<figcaption>{t("sourceCaption")}</figcaption>
			</figure>
		</div>
	);
}
