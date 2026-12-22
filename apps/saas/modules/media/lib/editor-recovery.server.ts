import { isReferencePair } from "@repo/api/modules/media/lib/public-generation-input";
import { signTemporaryReference } from "@repo/api/modules/media/lib/temporary-reference-token";
import {
	assertTemporaryReferenceUsable,
	getImageSkuSelectionContract,
	parseImageSelection,
	type ImageSkuKey,
	type TemporaryReference,
} from "@repo/config";
import { supportsReferencePair } from "@repo/config/reference-image-editor";

import {
	type EditorDraftInput,
	type EditorProductKey,
	type EditorRecoveryResult,
	isEditorProductKey,
} from "./editor-recovery";
import type { TemporaryReferenceReceipt } from "./temporary-reference-upload";

interface RecoveryCandidate {
	productKey: string | null;
	input: Record<string, unknown>;
}

interface RecoverySourceAsset {
	id: string;
	status: string;
	mimeType: string;
	deletedAt: Date | null;
}

interface RecoveredReceipts {
	temporaryReference?: TemporaryReferenceReceipt;
	secondaryReference?: TemporaryReferenceReceipt;
}

function recoverableAsset(asset: RecoverySourceAsset | null, id: string | undefined) {
	return (
		asset &&
		asset.id === id &&
		!asset.deletedAt &&
		["image/jpeg", "image/png", "image/webp"].includes(asset.mimeType) &&
		["READY", "VERIFYING"].includes(asset.status)
	);
}

function restoreReceipt(reference: TemporaryReference, ownerId: string, assetId: string) {
	assertTemporaryReferenceUsable(reference, ownerId, assetId);
	return { assetId, expiresAt: reference.expiresAt, token: signTemporaryReference(reference) };
}

export function buildEditAgainRecoveryCandidate(
	parent: { productKey: string; inputSnapshot: unknown },
	sourceAssetId: string,
): RecoveryCandidate {
	const input = objectRecord(parent.inputSnapshot);
	return {
		productKey: parent.productKey,
		input: {
			kind: "image-to-image",
			prompt: "",
			sourceAssetId,
			...(typeof input?.skuKey === "string" ? { skuKey: input.skuKey } : {}),
			...(typeof input?.aspectRatio === "string" ? { aspectRatio: input.aspectRatio } : {}),
			...(typeof input?.outputFormat === "string" ? { outputFormat: input.outputFormat } : {}),
			...(typeof input?.background === "string" ? { background: input.background } : {}),
			...(typeof input?.frameCount === "number" ? { frameCount: input.frameCount } : {}),
			...(typeof input?.frameDurationMs === "number"
				? { frameDurationMs: input.frameDurationMs }
				: {}),
		},
	};
}

export function resolveEditorRecovery(input: {
	requested: boolean;
	candidate: RecoveryCandidate | null;
	sourceAsset: RecoverySourceAsset | null;
	referencePair?: {
		ownerId: string;
		referenceAsset: RecoverySourceAsset | null;
		temporaryReference?: TemporaryReference;
		referenceTemporary?: TemporaryReference;
	};
	allowedProductKeys: EditorProductKey[];
	allowedImageSkuKeys?: ImageSkuKey[];
}): EditorRecoveryResult & RecoveredReceipts {
	if (!input.requested) return { initialDraft: null, restoreState: "idle", notice: null };
	if (!input.candidate) return unavailableRecovery();
	const draft = normalizedDraft(input.candidate);
	if (!draft) return unavailableRecovery();
	const pair = input.referencePair;
	if (pair && !supportsReferencePair(draft.productKey)) return unavailableRecovery();
	if (
		draft.input.kind === "image-to-image" &&
		!recoverableAsset(input.sourceAsset, draft.input.sourceAssetId)
	)
		return unavailableRecovery();
	const receipts: RecoveredReceipts = {};
	const snapshot = input.candidate.input;
	if (snapshot.referenceAssetId !== undefined) {
		// Only the owner-checked job query returns both current bindings. Never
		// turn a missing, revoked or still-pending second image into a single edit.
		if (
			!pair ||
			!isReferencePair(draft.productKey, snapshot) ||
			input.sourceAsset?.status !== "READY" ||
			pair.referenceAsset?.status !== "READY" ||
			!recoverableAsset(pair.referenceAsset, snapshot.referenceAssetId)
		)
			return unavailableRecovery();
		try {
			if (pair.temporaryReference)
				receipts.temporaryReference = restoreReceipt(
					pair.temporaryReference,
					pair.ownerId,
					snapshot.sourceAssetId,
				);
			if (pair.referenceTemporary)
				receipts.secondaryReference = restoreReceipt(
					pair.referenceTemporary,
					pair.ownerId,
					snapshot.referenceAssetId,
				);
		} catch {
			return unavailableRecovery();
		}
		draft.input.referenceAssetId = snapshot.referenceAssetId;
	}

	return {
		initialDraft: draft,
		...receipts,
		restoreState:
			draft.input.kind === "image-to-image" && input.sourceAsset?.status === "VERIFYING"
				? "verifying"
				: "ready",
		notice:
			input.allowedProductKeys.includes(draft.productKey) &&
			(!input.allowedImageSkuKeys || input.allowedImageSkuKeys.includes(draft.input.skuKey))
				? null
				: "quality-upgrade-required",
	};
}

function normalizedDraft(candidate: RecoveryCandidate): EditorDraftInput | null {
	if (candidate.input.kind !== "image-to-image" && candidate.input.kind !== "text-to-image")
		return null;
	const sourceAssetId = candidate.input.sourceAssetId;
	if (
		candidate.input.kind === "image-to-image" &&
		(typeof sourceAssetId !== "string" || sourceAssetId.length === 0)
	)
		return null;
	if (candidate.input.kind === "text-to-image" && sourceAssetId !== undefined) return null;
	const prompt = candidate.input.prompt;
	if (typeof prompt !== "string" || prompt.length > 10_000) return null;

	const { productKey } = candidate;
	if (!isEditorProductKey(productKey)) return null;
	// Editor drafts retain only controls offered by this SKU. Provider fields
	// and any unsupported background/format never become new user input.
	const { skuKey, aspectRatio, outputFormat, background, frameCount, frameDurationMs } =
		candidate.input;
	const cell = typeof skuKey === "string" && getImageSkuSelectionContract(productKey, skuKey);
	if (!cell) return null;
	const selection = parseImageSelection(productKey, {
		skuKey,
		aspectRatio,
		frameCount,
		frameDurationMs,
		...(cell.controls.some((c) => c.key === "outputFormat") && { outputFormat }),
		...(cell.controls.some((c) => c.key === "background") && { background }),
	});
	if (!selection) return null;
	return {
		productKey,
		input: {
			kind: candidate.input.kind,
			prompt: prompt.trim(),
			...(typeof sourceAssetId === "string" ? { sourceAssetId } : {}),
			...selection,
		},
	};
}

function objectRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function unavailableRecovery(): EditorRecoveryResult {
	return { initialDraft: null, restoreState: "error", notice: "unavailable" };
}
