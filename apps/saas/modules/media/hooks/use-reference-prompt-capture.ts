"use client";

import { orpcClient } from "@shared/lib/orpc-client";
import { useEffect, useMemo } from "react";

import type { EditorProductKey } from "../lib/editor-recovery";
import { createReferencePromptSave } from "../lib/reference-prompt-save";

export function useReferencePromptCapture({
	ownerId,
	assetId,
	productKey,
	prompt,
	enabled,
}: {
	ownerId: string | null;
	assetId: string;
	productKey: EditorProductKey;
	prompt: string;
	enabled: boolean;
}) {
	const schedule = useMemo(() => {
		if (!ownerId || !assetId || !prompt.trim() || prompt.length > 10_000) return;
		return createReferencePromptSave({ assetId, productKey, prompt }, (input, signal) =>
			orpcClient.media.saveReferencePrompt(input, { signal }),
		);
	}, [ownerId, assetId, productKey, prompt]);
	useEffect(() => (enabled ? schedule?.() : undefined), [enabled, schedule]);
}
