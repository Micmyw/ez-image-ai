"use client";

import { Button } from "@repo/ui/components/button";
import { orpcClient } from "@shared/lib/orpc-client";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { getEditorErrorKey, rejectedMediaCode, type EditorErrorKey } from "../lib/editor-error";
import { useToolPrompt } from "../lib/tool-prompt-context";
import { imageToolReturnHref } from "../lib/tool-return-path";

export function RetryGenerationButton({
	jobId,
	credits,
	fundingSource = "CREDITS",
}: {
	jobId: string;
	credits?: string;
	fundingSource?: "CREDITS" | "IMAGE_PASS";
}) {
	const pass = useTranslations("imagePass");
	const composer = useTranslations("studio.composer");
	const t = useTranslations("media.detail");
	const errors = useTranslations("media.create.errors");
	const router = useRouter();
	const tool = useToolPrompt();
	const request = useRef<{
		jobId: string;
		key: string;
		fundingSource: "CREDITS" | "IMAGE_PASS";
		pending: boolean;
	} | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<EditorErrorKey | null>(null);
	async function retry() {
		if (request.current?.pending) return;
		if (request.current?.jobId !== jobId || request.current.fundingSource !== fundingSource)
			request.current = { jobId, key: crypto.randomUUID(), fundingSource, pending: false };
		const current = request.current;
		current.pending = true;
		setPending(true);
		setError(null);
		try {
			const result = await orpcClient.media.retryGeneration({
				jobId,
				idempotencyKey: current.key,
				fundingSource,
			});
			router.push(imageToolReturnHref(tool?.presetOnly ? tool : null, { job: result.jobId }));
		} catch (error) {
			// Keep the same key after a lost response; a repeated click resumes the same retry.
			setError(getEditorErrorKey(error));
			if (rejectedMediaCode(error)) request.current = null;
		} finally {
			current.pending = false;
			setPending(false);
		}
	}
	return (
		<div>
			<Button variant="secondary" loading={pending} disabled={pending} onClick={() => void retry()}>
				{fundingSource === "IMAGE_PASS"
					? pass("retryPass")
					: credits
						? `${t("retry")} · ${composer("creditAmount", { credits })}`
						: t("retry")}
			</Button>
			{error && (
				<p role="alert" className="mt-2 text-sm text-destructive">
					{errors(error)}
				</p>
			)}
		</div>
	);
}
