import {
	EZPIC_PRODUCT_KEYS,
	resolvePlanEntitlement,
	getPlanAllowedImageSkuKeys,
	type ImageAspectRatio,
	type ImageBackground,
	type ImageOutputFormat,
	type ImageSkuKey,
} from "@repo/config/client";
import { DEFAULT_IMAGE_MODEL } from "@repo/config/guest-trial";

export type EditorProductKey = (typeof EZPIC_PRODUCT_KEYS)[number];
export const DEFAULT_EDITOR_PRODUCT_KEY: EditorProductKey = DEFAULT_IMAGE_MODEL.productKey;

export function isEditorProductKey(
	productKey: string | null | undefined,
): productKey is EditorProductKey {
	return EZPIC_PRODUCT_KEYS.includes(productKey as EditorProductKey);
}

export interface EditorDraftInput {
	productKey: EditorProductKey;
	input: {
		kind: "image-to-image" | "text-to-image";
		prompt: string;
		sourceAssetId?: string;
		referenceAssetId?: string;
		skuKey: ImageSkuKey;
		aspectRatio?: ImageAspectRatio;
		outputFormat?: ImageOutputFormat;
		background?: ImageBackground;
		frameCount?: number;
		frameDurationMs?: number;
	};
}

export type EditorRestoreState = "idle" | "ready" | "verifying" | "error";
export type EditorRestoreNotice = "quality-upgrade-required" | "unavailable" | null;

export interface EditorRecoveryResult {
	initialDraft: EditorDraftInput | null;
	restoreState: EditorRestoreState;
	notice: EditorRestoreNotice;
}

export function hasEditorRecoveryRequest(
	filters: {
		draftError?: string;
		asset?: string;
		reuseJob?: string;
		parentJob?: string;
	},
	draftId: string | null | undefined,
): boolean {
	return Boolean(
		filters.draftError || filters.asset || filters.reuseJob || filters.parentJob || draftId,
	);
}

export function resolveEditorAllowedProductKeys(
	metadata: unknown,
	planName: string | undefined,
): EditorProductKey[] {
	return resolvePlanEntitlement(metadata, planName).allowedProducts.filter(
		(productKey): productKey is EditorProductKey => isEditorProductKey(productKey),
	);
}

export function resolveEditorAllowedImageSkuKeys(
	metadata: unknown,
	planName: string | undefined,
): ImageSkuKey[] {
	return getPlanAllowedImageSkuKeys(resolvePlanEntitlement(metadata, planName));
}
