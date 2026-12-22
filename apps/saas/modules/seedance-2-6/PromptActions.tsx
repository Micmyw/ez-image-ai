"use client";

import { Clapperboard, Check, Copy, Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { StudioCopy } from "./messages.server";
import type { Clip } from "./studio";

import styles from "./studio.module.css";

type Props = {
	clip: Clip;
	locale: string;
	apply: () => void;
	locked: boolean;
	copy: StudioCopy;
	prompt: string;
};

export function PromptActions({ clip, locale, apply, locked, copy, prompt }: Props) {
	const [notice, setNotice] = useState<"copied" | "fallback" | null>(null);
	const request = useRef<symbol | null>(null);
	useEffect(() => {
		setNotice(null);
		return () => {
			request.current = null;
		};
	}, [prompt]);
	useEffect(() => {
		if (notice !== "copied") return;
		const timeout = window.setTimeout(() => setNotice(null), 2200);
		return () => window.clearTimeout(timeout);
	}, [notice]);

	async function copyPrompt() {
		const current = Symbol();
		request.current = current;
		try {
			await navigator.clipboard.writeText(prompt);
			if (request.current === current) setNotice("copied");
		} catch {
			if (request.current === current) setNotice("fallback");
		}
	}

	function download() {
		const url = URL.createObjectURL(
			new Blob([prompt + "\n"], { type: "text/plain;charset=utf-8" }),
		);
		const link = document.createElement("a");
		link.href = url;
		link.download = `seedance-2-6-${clip.id}-${locale}.txt`;
		link.click();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	return (
		<div className={styles.actions}>
			<div className={styles.exports}>
				<button type="button" disabled={!prompt} onClick={copyPrompt}>
					{notice === "copied" ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
					<span aria-live="polite">{notice === "copied" ? copy.copied : copy.copy}</span>
				</button>
				<button type="button" disabled={!prompt} onClick={download}>
					<Download size={16} aria-hidden />
					{copy.download}
				</button>
			</div>
			<div aria-live="polite">
				{notice === "fallback" && (
					<>
						<p>{copy.fallback}</p>
						<textarea
							readOnly
							aria-label={copy.copy}
							rows={4}
							value={prompt}
							onFocus={(event) => event.currentTarget.select()}
						/>
					</>
				)}
			</div>
			<button
				type="button"
				className={styles.open}
				onClick={apply}
				disabled={!prompt || locked}
				data-test="seedance-use-all"
			>
				<Clapperboard size={16} aria-hidden />
				{copy.useAll} · {clip.seconds} s
			</button>
		</div>
	);
}
