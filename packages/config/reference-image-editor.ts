import { getImageProductSelectionContract, type EzPicProductKey } from "./image-product-contract";

/** Stable public product keys. This capability does not grant trial or paid access. */
export const REFERENCE_IMAGE_PRODUCTS = [
	"image-minimax-h3",
	"image-gpt-image-2",
	"image-nano-banana-2-lite",
	"image-gpt-image-2-6-flare",
	"image-gpt-image-2-6-sunburst",
] as const satisfies readonly EzPicProductKey[];
export const DEFAULT_REFERENCE_IMAGE_PRODUCT = REFERENCE_IMAGE_PRODUCTS[0];

export function supportsReferencePair(key: string): boolean {
	return REFERENCE_IMAGE_PRODUCTS.some((product) => product === key);
}

/** Apply to each private asset separately, in addition to the owner's upload allowance. */
export function referencePairInputError(
	productKey: string,
	asset: {
		byteSize?: number | bigint | null;
		mimeType?: string | null;
		width?: number | null;
		height?: number | null;
	},
) {
	if (!supportsReferencePair(productKey)) return "REFERENCE_PAIR_UNSUPPORTED";
	const contract = getImageProductSelectionContract(productKey);
	const { byteSize, mimeType, width, height } = asset;
	if (
		(typeof byteSize !== "bigint" &&
			(typeof byteSize !== "number" || !Number.isSafeInteger(byteSize))) ||
		byteSize <= 0 ||
		byteSize > (contract?.maximumInputBytes ?? 25 * 1024 * 1024)
	)
		return "INPUT_TOO_LARGE";
	if (mimeType !== "image/jpeg" && mimeType !== "image/png" && mimeType !== "image/webp")
		return "IMAGE_INPUT_TYPE_UNSUPPORTED";
	// Some older assets have no dimensions. Models with a pixel limit require
	// checksum-bound inspection at dispatch before any provider submission.
	if (width == null && height == null) return null;
	if (
		typeof width !== "number" ||
		typeof height !== "number" ||
		!Number.isSafeInteger(width) ||
		!Number.isSafeInteger(height) ||
		width <= 0 ||
		height <= 0 ||
		width * height > (contract?.maximumInputPixels ?? 100_000_000)
	)
		return "IMAGE_INPUT_DIMENSIONS_INVALID";
	return null;
}
