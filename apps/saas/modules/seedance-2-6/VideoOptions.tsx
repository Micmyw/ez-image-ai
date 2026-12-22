"use client";

import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/components/popover";
import { useMediaQuery } from "@shared/hooks/use-media-query";
import { ChevronDown, Clock3, Minus, Plus, Scan, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, type CSSProperties } from "react";

import type { VideoDraft } from "../video-v1/model";
import type { StudioCopy } from "./messages.server";
import { SETTINGS } from "./studio";

import styles from "./studio.module.css";

type Props = {
	copy: StudioCopy;
	draft: VideoDraft;
	disabled: boolean;
	change: (value: Partial<VideoDraft>) => void;
	cost: string;
};

function FrameShape({ value }: { value: string }) {
	if (value === "adaptive") return <Scan size={17} aria-hidden />;
	const [x, y] = value.split(":").map(Number);
	const scale = 18 / Math.max(x!, y!);
	return (
		<span
			aria-hidden
			className={styles.ratio}
			style={{ width: Math.round(x! * scale), height: Math.round(y! * scale) }}
		/>
	);
}

const minimum = SETTINGS.durations[0]!;
const maximum = SETTINGS.durations.at(-1)!;

export function VideoOptions({ draft, disabled, change, copy, cost }: Props) {
	const v = useTranslations("videoV1");
	const t = useTranslations("magi");
	const mobile = useMediaQuery("(max-width: 660px)");
	const sheet = useRef<HTMLDialogElement>(null);
	const [open, setOpen] = useState(false);
	const { duration, resolution, aspectRatio } = draft;
	useEffect(() => {
		if (disabled || mobile) setOpen(false);
		if (disabled || !mobile) sheet.current?.close();
	}, [disabled, mobile]);
	function close() {
		setOpen(false);
		sheet.current?.close();
	}
	const ratioName = (ratio: string) => (ratio === "adaptive" ? copy.auto : ratio);
	const sizeName = (value: string) => (value === "4k" ? "4K" : value);
	const panel = (
		<>
			<div className={styles.panelHead}>
				<strong>{v("settings")}</strong>
				<button type="button" onClick={close} aria-label={copy.close}>
					<X size={18} />
				</button>
			</div>
			<fieldset disabled={disabled}>
				<legend>{v("aspectRatio")}</legend>
				<div className={styles.ratios}>
					{SETTINGS.aspectRatios.map((value) => (
						<button
							type="button"
							key={value}
							aria-pressed={value === aspectRatio}
							onClick={() => change({ aspectRatio: value })}
						>
							<span>
								<FrameShape value={value} />
							</span>
							{ratioName(value)}
						</button>
					))}
				</div>
			</fieldset>
			<div className={styles.duration}>
				<label htmlFor="seedance-duration">{v("duration")}</label>
				<div>
					<button
						type="button"
						aria-label={t("shorter")}
						disabled={disabled || duration === minimum}
						onClick={() => change({ duration: duration - 1 })}
					>
						<Minus size={15} />
					</button>
					<output htmlFor="seedance-duration">{duration} s</output>
					<button
						type="button"
						aria-label={t("longer")}
						disabled={disabled || duration === maximum}
						onClick={() => change({ duration: duration + 1 })}
					>
						<Plus size={15} />
					</button>
				</div>
			</div>
			<input
				type="range"
				id="seedance-duration"
				aria-valuetext={t("seconds", { value: duration })}
				style={
					{ "--elapsed": ((duration - minimum) / (maximum - minimum)) * 100 + "%" } as CSSProperties
				}
				disabled={disabled}
				min={minimum}
				max={maximum}
				step={1}
				value={duration}
				onChange={(e) => change({ duration: e.currentTarget.valueAsNumber })}
			/>
			<div className={styles.ends}>
				<span>{minimum} s</span>
				<span>{maximum} s</span>
			</div>
			<fieldset disabled={disabled}>
				<legend>{v("resolution")}</legend>
				<div className={styles.sizes}>
					{SETTINGS.resolutions.map((value) => (
						<button
							type="button"
							key={value}
							aria-pressed={value === resolution}
							onClick={() => change({ resolution: value })}
						>
							{sizeName(value)}
						</button>
					))}
				</div>
			</fieldset>
			<div className={styles.panelEnd}>
				<span aria-live="polite">{cost}</span>
				<button type="button" onClick={close}>
					{copy.done}
				</button>
			</div>
		</>
	);
	const trigger = (
		<button
			type="button"
			data-test="seedance-settings"
			aria-haspopup="dialog"
			aria-expanded={open}
			disabled={disabled}
			className={styles.settings}
			onClick={
				mobile
					? () => {
							sheet.current?.showModal();
							setOpen(true);
						}
					: undefined
			}
		>
			<span className={styles.sr}>{v("settings")}</span>
			<span>
				<FrameShape value={aspectRatio} />
				{ratioName(aspectRatio)}
			</span>
			<span>
				<Clock3 size={15} aria-hidden />
				{duration} s
			</span>
			<span>{sizeName(resolution)}</span>
			<ChevronDown size={15} aria-hidden />
		</button>
	);
	if (mobile)
		return (
			<>
				{trigger}
				<dialog
					ref={sheet}
					className={styles.options}
					onClose={() => setOpen(false)}
					aria-label={v("settings")}
					closedby="any"
				>
					<div>{panel}</div>
				</dialog>
			</>
		);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger render={trigger} />
			<PopoverContent
				aria-label={v("settings")}
				sideOffset={9}
				align="start"
				className={styles.options}
			>
				{panel}
			</PopoverContent>
		</Popover>
	);
}
