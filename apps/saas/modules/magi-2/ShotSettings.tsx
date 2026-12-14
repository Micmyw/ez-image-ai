"use client";

import {
	AudioLines,
	ChevronDown,
	Coins,
	Minus,
	Plus,
	Ratio,
	Volume2,
	VolumeX,
	X,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";

import type { useVideoWorkspace } from "../video-v1/VideoWorkspace";
import { FORMATS, QUICK_DURATIONS, type StudioModel, type StudioPlan } from "./studio";
import { studioPrice } from "./studio-price";

import styles from "./studio.module.css";

export function ShotSettings({
	workspace,
	plan,
	locked,
	model,
}: {
	workspace: ReturnType<typeof useVideoWorkspace>;
	plan: StudioPlan;
	locked: boolean;
	model: string;
}) {
	const t = useTranslations("magi");
	const retail = useTranslations("videoV1.retail");
	const { draft, onChange } = workspace;
	const { duration, sound, aspectRatio } = draft;
	const dialog = useRef<HTMLDialogElement>(null);
	const [showPrices, setShowPrices] = useState(false);
	const [startDuration, setStartDuration] = useState(duration);
	function switchPanel(prices: boolean) {
		if (prices) setStartDuration(duration);
		setShowPrices(prices);
	}
	const step = (delta: number) =>
		onChange({ duration: Math.max(4, Math.min(30, duration + delta)) });
	const position = ((duration - 4) / 26) * 100;
	const priceFor = (seconds: number) =>
		studioPrice(workspace, plan, draft.productKey as StudioModel, seconds);
	const price = priceFor(duration);
	const priceTitle = price.estimated
		? t("estimate")
		: price.isAnnual
			? retail("annual")
			: t("cost");
	const choices = [...new Set<number>([...QUICK_DURATIONS, startDuration])].sort((a, b) => a - b);
	function open(prices: boolean) {
		switchPanel(prices);
		dialog.current?.showModal();
	}
	return (
		<>
			<button
				type="button"
				className={styles.settingsTrigger}
				disabled={locked}
				onClick={() => open(false)}
				aria-haspopup="dialog"
				data-test="magi-settings"
			>
				<Ratio size={17} aria-hidden />
				<span>
					{aspectRatio} <i>·</i> {duration} s
				</span>
				<span>
					<i>·</i> 1080p
				</span>
				<ChevronDown size={15} aria-hidden />
			</button>
			<button
				className={styles.soundQuick}
				type="button"
				role="switch"
				aria-checked={sound}
				aria-label={t("audio")}
				title={t(sound ? "soundOn" : "soundOff")}
				disabled={locked}
				onClick={() => onChange({ sound: !sound })}
			>
				{sound ? <Volume2 size={18} aria-hidden /> : <VolumeX size={18} aria-hidden />}
				<span>{t("audioShort")}</span>
			</button>
			<button
				type="button"
				className={styles.price}
				aria-haspopup="dialog"
				data-test="magi-price"
				onClick={() => open(true)}
				title={t("rates")}
				disabled={locked}
			>
				<Coins size={17} aria-hidden />
				<span aria-live="polite" aria-atomic="true">
					<small>{priceTitle}</small>
					<strong data-test="magi-credits">{t("unit", { count: price.credits })}</strong>
				</span>
				<ChevronDown size={14} aria-hidden />
			</button>
			<dialog
				ref={dialog}
				className={styles.settings}
				closedby="any"
				aria-label={model + " · 1080p"}
			>
				<div className={styles.panelHeading}>
					<h2>
						{model} <span>· 1080p</span>
					</h2>
					<button type="button" aria-label={t("dismiss")} onClick={() => dialog.current?.close()}>
						<X size={19} aria-hidden />
					</button>
				</div>
				<div className={styles.panelNav}>
					<button type="button" aria-pressed={!showPrices} onClick={() => switchPanel(false)}>
						{t("settings")}
					</button>
					<button type="button" aria-pressed={showPrices} onClick={() => switchPanel(true)}>
						{t("rates")}
					</button>
				</div>
				{showPrices ? (
					<div className={styles.rateSheet}>
						<div className={styles.rateHeader}>
							<span>{t("duration")}</span>
							<span>{retail("standard")}</span>
							<span>{retail("annual")}</span>
						</div>
						{choices.map((seconds) => {
							const row = priceFor(seconds);
							return (
								<button
									key={seconds}
									type="button"
									aria-pressed={seconds === duration}
									aria-label={[
										t("seconds", { value: seconds }),
										row.estimated ? t("estimate") : t("cost"),
										retail("standard") + " " + row.standard,
										row.annual ? retail("annual") + " " + row.annual : null,
									]
										.filter(Boolean)
										.join(", ")}
									disabled={locked}
									data-test={"magi-rate-" + seconds}
									onClick={() => {
										if (seconds !== duration) onChange({ duration: seconds });
									}}
								>
									<span>{seconds} s</span>
									<span data-price-active={!row.isAnnual}>
										{row.estimated && "≈ "}
										{row.standard}
									</span>
									<span data-price-active={row.isAnnual}>
										{row.estimated && "≈ "}
										{row.annual ?? "—"}
									</span>
								</button>
							);
						})}
						<p>{t("ratesHint")}</p>
					</div>
				) : (
					<div className={styles.properties}>
						<fieldset disabled={locked}>
							<legend>{t("ratio")}</legend>
							<div className={styles.ratios}>
								{FORMATS.map((format) => {
									const [width, height] = format.split(":").map(Number);
									const ratio = width! / height!;
									return (
										<button
											key={format}
											type="button"
											aria-pressed={draft.aspectRatio === format}
											onClick={() => onChange({ aspectRatio: format })}
										>
											<i
												aria-hidden
												style={{
													width: Math.round(19 * Math.min(1, ratio)),
													height: Math.round(15 * Math.min(1, 1 / ratio)),
												}}
											/>
											{format}
										</button>
									);
								})}
							</div>
						</fieldset>
						<div className={styles.duration}>
							<label htmlFor="magi-duration">{t("duration")}</label>
							<div>
								<button
									type="button"
									aria-label={t("shorter")}
									onClick={() => step(-1)}
									disabled={locked || duration === 4}
								>
									<Minus size={15} aria-hidden />
								</button>
								<output htmlFor="magi-duration">{duration} s</output>
								<button
									type="button"
									aria-label={t("longer")}
									onClick={() => step(1)}
									disabled={locked || duration === 30}
								>
									<Plus size={15} aria-hidden />
								</button>
							</div>
						</div>
						<input
							id="magi-duration"
							type="range"
							min={4}
							max={30}
							step={1}
							value={duration}
							disabled={locked}
							aria-valuetext={t("seconds", { value: duration })}
							style={{
								backgroundImage: `linear-gradient(to right, var(--accent) ${position}%, var(--track) ${position}%)`,
							}}
							onChange={(event) => onChange({ duration: event.currentTarget.valueAsNumber })}
						/>
						<div className={styles.ticks} aria-hidden>
							<span>4 s</span>
							<span>30 s</span>
						</div>

						<button
							type="button"
							className={styles.sound}
							role="switch"
							aria-checked={sound}
							disabled={locked}
							onClick={() => onChange({ sound: !sound })}
						>
							<AudioLines aria-hidden size={18} />
							{t("audio")}
							<i aria-hidden />
						</button>
					</div>
				)}
				<div className={styles.panelBottom}>
					<div aria-live="polite" aria-atomic="true">
						<span>
							{priceTitle} · {duration} s
						</span>
						<strong data-test="magi-panel-credits">{t("unit", { count: price.credits })}</strong>
					</div>
					<button type="button" className={styles.primary} onClick={() => dialog.current?.close()}>
						{t("done")}
					</button>
				</div>
			</dialog>
		</>
	);
}
