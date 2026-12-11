/** Public stable keys only. Costs and provider routes remain in their existing catalogs. */
export const GUEST_TRIAL_ALLOWANCE_HEADER = "x-ezpic-check-trial";
export const DEFAULT_IMAGE_MODEL = {
	productKey: "image-gpt-image-2",
	skuKey: "gpt-image-2-1k",
} as const;

export const NANO_BANANA_2_LITE_1K = {
	productKey: "image-nano-banana-2-lite",
	skuKey: "nano-banana-2-lite-1k",
} as const;

// Retain these pairs and their order for existing upload receipts.
export const PREVIOUS_GUEST_TRIAL_MODELS = [
	{ productKey: "image-minimax-h3", skuKey: "minimax-h3-1k" },
	NANO_BANANA_2_LITE_1K,
] as const;

export const GUEST_TRIAL_MODELS = [...PREVIOUS_GUEST_TRIAL_MODELS, DEFAULT_IMAGE_MODEL] as const;
export const GUEST_TRIAL_PRODUCT_KEYS = GUEST_TRIAL_MODELS.map(({ productKey }) => productKey);
export const GUEST_TRIAL_SKU_KEYS = GUEST_TRIAL_MODELS.map(({ skuKey }) => skuKey);

export const GUEST_CAPABILITY_PRESENTATION_HEADER = "x-ezpic-guest-capability";
export const GUEST_CAPABILITY_CATALOG_PRESENTATION = "catalog-v1";

export type GuestTrialProductKey = (typeof GUEST_TRIAL_MODELS)[number]["productKey"];
export type GuestTrialSkuKey = (typeof GUEST_TRIAL_MODELS)[number]["skuKey"];

export function isGuestTrialModel(productKey: unknown, skuKey: unknown): boolean {
	return GUEST_TRIAL_MODELS.some(
		(model) => model.productKey === productKey && model.skuKey === skuKey,
	);
}
