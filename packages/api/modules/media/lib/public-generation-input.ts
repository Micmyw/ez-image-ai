import { mediaAssetIdSchema, mediaModelInputSchema } from "@repo/ai/media/catalog/schemas";
import {
	EZPIC_PRODUCT_KEYS,
	MOTION_LAYERS,
	isEzPicProductKey,
	parseImageSelection,
	type ImageAspectRatio,
	type ImageBackground,
	type ImageOutputFormat,
	type ImageSkuKey,
} from "@repo/config";
import { supportsReferencePair } from "@repo/config/reference-image-editor";

export type CurrentEzPicProductKey = (typeof EZPIC_PRODUCT_KEYS)[number];

const currentEzPicProductKeys = new Set<string>(EZPIC_PRODUCT_KEYS);

// Use the immutable SKU even if an old preset prompt no longer parses in the editor.
export function isMotionLayerJob(input: unknown) {
	return (
		input !== null &&
		typeof input === "object" &&
		"skuKey" in input &&
		input.skuKey === MOTION_LAYERS.skuKey
	);
}
export function completeMotionLayers(status: string, ready: number, total: number) {
	return (
		status === "SUCCEEDED" &&
		ready === total &&
		ready >= MOTION_LAYERS.minCount &&
		ready <= MOTION_LAYERS.count
	);
}

export interface PublicImageGenerationInput {
	kind: "image-to-image" | "text-to-image";
	prompt: string;
	sourceAssetId: string | null;
	referenceAssetId?: string;
	skuKey: ImageSkuKey | null;
	aspectRatio: ImageAspectRatio | null;
	outputFormat: ImageOutputFormat | null;
	background: ImageBackground | null;
	frameCount?: number;
	frameDurationMs?: number;
}

export function isCurrentEzPicProductKey(value: string): value is CurrentEzPicProductKey {
	return currentEzPicProductKeys.has(value);
}

/** Quote and status snapshots may carry private fields outside the strict model input. */
export function isReferencePair(
	productKey: string,
	value: unknown,
): value is Record<string, unknown> & {
	kind: "image-to-image";
	sourceAssetId: string;
	referenceAssetId: string;
} {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const input = value as Record<string, unknown>;
	return (
		input.kind === "image-to-image" &&
		supportsReferencePair(productKey) &&
		input.sourceAssetId !== input.referenceAssetId &&
		mediaAssetIdSchema.safeParse(input.sourceAssetId).success &&
		mediaAssetIdSchema.safeParse(input.referenceAssetId).success
	);
}

export function isValidCurrentEzPicImageSelection(productKey: string, value: unknown): boolean {
	if (!isCurrentEzPicProductKey(productKey)) return false;
	const input = mediaModelInputSchema.safeParse(value);
	if (!input.success || !["image-to-image", "text-to-image"].includes(input.data.kind))
		return false;
	if ("strength" in input.data && input.data.strength !== undefined) return false;
	if ("width" in input.data || "height" in input.data) return false;
	if (
		input.data.kind === "image-to-image" &&
		input.data.referenceAssetId !== undefined &&
		!supportsReferencePair(productKey)
	)
		return false;
	return parseImageSelection(productKey, input.data) !== null;
}

/**
 * Projects a durable job input into the small browser-safe image contract.
 * Route snapshots, provider identifiers, costs, and unknown legacy fields are
 * intentionally discarded rather than copied from JSON stored in PostgreSQL.
 */
export function publicImageGenerationInput(
	rawProductKey: string,
	value: unknown,
): PublicImageGenerationInput | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const input = value as Record<string, unknown>;
	if (input.kind !== "image-to-image" && input.kind !== "text-to-image") return null;
	if (input.referenceAssetId !== undefined && !isReferencePair(rawProductKey, input)) return null;

	const selection = isEzPicProductKey(rawProductKey)
		? parseImageSelection(rawProductKey, input)
		: null;

	return {
		kind: input.kind,
		prompt: typeof input.prompt === "string" ? input.prompt : "",
		sourceAssetId:
			input.kind === "image-to-image" && typeof input.sourceAssetId === "string"
				? input.sourceAssetId
				: null,
		...(typeof input.referenceAssetId === "string"
			? { referenceAssetId: input.referenceAssetId }
			: {}),
		skuKey: selection?.skuKey ?? null,
		aspectRatio: selection?.aspectRatio ?? null,
		outputFormat: selection?.outputFormat ?? null,
		background: selection?.background ?? null,
		...(selection?.frameCount !== undefined ? { frameCount: selection.frameCount } : {}),
		...(selection?.frameDurationMs !== undefined
			? { frameDurationMs: selection.frameDurationMs }
			: {}),
	};
}
