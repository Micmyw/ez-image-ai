"use client";

import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type { ReferenceLook } from "../lib/reference-look";
import { referenceModeForPrompt, switchReferencePrompt } from "../lib/reference-prompt";

const modes = [
	["style", "Style"],
	["background", "Background"],
	["lighting", "Lighting"],
] as const;

export function appendReferenceExample(prompt: string, example: string, limit: number) {
	if (prompt.includes(example)) return prompt;
	const combined = prompt ? prompt + (prompt.endsWith("\n") ? "" : "\n") + example : example;
	return combined.length <= limit ? combined : null;
}

export function ReferencePair({
	primary,
	secondary,
	prompt,
	onPromptChange,
	disabled,
	maximumLength,
	hasSource,
	hasReference,
	referenceFile,
	onSample,
	onMainSample,
	onReviewChange,
}: {
	primary: ReactNode;
	secondary: ReactNode;
	prompt: string;
	onPromptChange: (value: string) => void | false;
	disabled: boolean;
	maximumLength: number;
	hasSource: boolean;
	hasReference: boolean;
	referenceFile?: File | null;
	onSample: (file: File) => void;
	onMainSample: (file: File) => void;
	onReviewChange: (needed: boolean) => void;
}) {
	const mode = referenceModeForPrompt(prompt);
	const [look, setLook] = useState<ReferenceLook>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const sample = useRef<AbortController | null>(null);
	const sampleFile = useRef<File | null>(null);
	useEffect(() => () => sample.current?.abort(), []);
	useEffect(() => {
		onReviewChange(pending);
		return () => onReviewChange(false);
	}, [pending, onReviewChange]);

	useEffect(() => {
		if (hasReference || disabled || hasSource) {
			sample.current?.abort();
			setPending(false);
			setError("");
		}
	}, [hasReference, disabled, hasSource]);

	// A palette is a visual aid. Neither analysis nor a suggested text
	// confirmation is required to submit the two actual images.
	useEffect(() => {
		setLook(undefined);
		if (!referenceFile) return;
		const controller = new AbortController();
		void import("../lib/reference-look")
			.then(({ readReferenceLook }) => readReferenceLook(referenceFile, controller.signal))
			.then((result) => {
				if (!controller.signal.aborted) setLook(result);
			})
			.catch(() => {});
		return () => controller.abort();
	}, [referenceFile]);

	const tracked = useRef<{ file: File; mode: string } | null>(null);
	useEffect(() => {
		if (
			!mode ||
			!referenceFile ||
			referenceFile === sampleFile.current ||
			(tracked.current?.file === referenceFile && tracked.current.mode === mode)
		)
			return;
		tracked.current = { file: referenceFile, mode };
		void trackBrowserGrowthEvent({
			name: "reference_look_applied",
			properties: { referenceMode: mode },
		});
	}, [mode, referenceFile]);

	async function trySample() {
		sample.current?.abort();
		const controller = new AbortController();
		sample.current = controller;
		setPending(true);
		setError("");
		try {
			async function example(url: string, name: string) {
				const response = await fetch(url, { signal: controller.signal });
				if (!response.ok) throw new Error();
				return new File([await response.blob()], name, { type: "image/webp" });
			}
			const [file, photo] = await Promise.all([
				example(
					"/images/models/variants/nano-mouse-tea-640.f98e2fa7a38db6a7.webp",
					"woodland.webp",
				),
				hasSource
					? null
					: example("/images/image-to-image/style-before-960.03273c358179.webp", "kingfisher.webp"),
			]);
			if (!controller.signal.aborted) {
				sampleFile.current = file;
				if (photo) onMainSample(photo);
				onSample(file);
			}
		} catch {
			if (!controller.signal.aborted)
				setError("Sample unavailable. Choose a reference from your device.");
		} finally {
			if (!controller.signal.aborted) setPending(false);
		}
	}

	return (
		<div data-reference-pair="" data-clarity-mask="" className="ref-pair sentry-block">
			<div className="ref-slots">
				<div className="ref-main" data-empty={!hasSource}>
					{primary}
					<strong>
						<b>1</b> Main photo
					</strong>
					<small>{hasSource ? "The photo to edit" : "Pick one or both images"}</small>
				</div>
				<div className="ref-second" data-empty={!hasReference}>
					{secondary}
					<strong>
						<b>2</b> Reference
					</strong>
					<small>
						{hasReference ? (
							"The look to borrow"
						) : (
							<button
								type="button"
								className="ref-sample"
								disabled={disabled || pending}
								onClick={() => void trySample()}
							>
								{pending ? "Loading…" : hasSource ? "Try sample" : "Try sample pair"}
							</button>
						)}
					</small>
				</div>
			</div>
			{error && (
				<p role="alert" className="ref-error">
					{error}
				</p>
			)}
			<div className="ref-direction">
				<fieldset disabled={disabled}>
					<legend>What should carry over?</legend>
					<div className="ref-modes">
						{modes.map(([key, label]) => (
							<button
								key={key}
								type="button"
								aria-pressed={key === mode}
								onClick={() => {
									const next = switchReferencePrompt(prompt, key, maximumLength);
									if (next === null) {
										setError("Shorten the prompt to make room for the new instruction.");
										return;
									}
									setError("");
									if (next !== prompt) onPromptChange(next);
								}}
							>
								{label}
							</button>
						))}
					</div>
				</fieldset>
				{look && (
					<output className="ref-analysis">
						<span className="ref-chips">
							{look.colors.map((color) => (
								<span style={{ backgroundColor: color }} key={color} title={color} />
							))}
						</span>
						<span>{look.label}</span>
					</output>
				)}
				<div className="ref-suggest">
					<strong>Prompt</strong>
					<span>{mode ? "Ready to use · edit if you like" : "Custom"}</span>
				</div>
			</div>
		</div>
	);
}
