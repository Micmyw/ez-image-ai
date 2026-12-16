"use client";

import { ArrowRight, Check, Copy, Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { StudioCopy } from "./messages.server";
import type { Clip } from "./studio";

import styles from "./studio.module.css";

type Props = {
	clip: Clip;
	locale: string;
	owner: string | null;
	copy: StudioCopy;
	prompt: string;
};

export function PromptActions({ clip, locale, owner, copy, prompt }: Props) {
	const [notice, setNotice] = useState<
		"copied" | "fallback" | "pending" | "storage" | "opening" | null
	>(null);
	const request = useRef<symbol | null>(null);
	const editor = "/create?mode=video" + (locale === "en" ? "" : "&lang=" + locale);
	useEffect(() => {
		setNotice(null);
		return () => {
			request.current = null;
		};
	}, [prompt, owner]);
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

	async function openDraft() {
		if (!owner || !prompt) return;
		const current = Symbol();
		request.current = current;
		setNotice("opening");
		try {
			const { saveSeedanceDraft } = await import("./draft");
			if (request.current !== current) return;
			const result = saveSeedanceDraft(sessionStorage, owner, clip, prompt, () =>
				window.confirm(copy.replace),
			);
			if (result === "saved") window.location.assign(editor);
			else setNotice(result === "pending" ? "pending" : null);
		} catch {
			if (request.current === current) setNotice("storage");
		}
	}

	return (
		<div className={styles.actions}>
			<div className={styles.exports}>
				<button type="button" disabled={!prompt || notice === "opening"} onClick={copyPrompt}>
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
				{(notice === "pending" || notice === "storage") && (
					<p>
						{copy[notice]} <a href={editor}>{copy.editor}</a>
					</p>
				)}
			</div>
			<button
				type="button"
				className={styles.open}
				onClick={openDraft}
				disabled={!prompt || !owner || notice === "opening"}
			>
				{copy.open}
				<ArrowRight size={16} aria-hidden />
			</button>
			<p>{copy.note}</p>
		</div>
	);
}
