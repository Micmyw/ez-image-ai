/** Public stable keys only. Costs and provider routes remain in their existing catalogs. */
export const GUEST_TRIAL_ALLOWANCE_HEADER = "x-ezpic-check-trial";
export const GUEST_UPLOAD_RETRY_HEADER = "x-ezpic-upload-retry-after";
export const DEFAULT_IMAGE_MODEL = {
	productKey: "image-gpt-image-2",
	skuKey: "gpt-image-2-1k",
} as const;

export const NANO_BANANA_2_LITE_1K = {
	productKey: "image-nano-banana-2-lite",
	skuKey: "nano-banana-2-lite-1k",
} as const;

export const GUEST_TRIAL_MODELS = [
	{ productKey: "image-minimax-h3", skuKey: "minimax-h3-1k" },
	NANO_BANANA_2_LITE_1K,
	DEFAULT_IMAGE_MODEL,
] as const;
export const GUEST_MEDIA_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const EFFECT_EDITOR_RETURN_COOKIE = "media_effect_return";
export const GUEST_DRAFT_HANDOFFS = ["SESSION_READY", "LOGIN_REQUIRED", "ACCOUNT_READY"] as const;
export type GuestDraftHandoff = (typeof GUEST_DRAFT_HANDOFFS)[number];
export const GUEST_UPLOAD_PATH = "/api/media/guest-drafts/upload";
export const GUEST_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const GUEST_TRIAL_PRODUCT_KEYS = GUEST_TRIAL_MODELS.map(({ productKey }) => productKey);
export const GUEST_TRIAL_SKU_KEYS = GUEST_TRIAL_MODELS.map(({ skuKey }) => skuKey);

export type GuestTrialProductKey = (typeof GUEST_TRIAL_MODELS)[number]["productKey"];
export type GuestTrialSkuKey = (typeof GUEST_TRIAL_MODELS)[number]["skuKey"];

export function isGuestTrialModel(productKey: unknown, skuKey: unknown): boolean {
	return GUEST_TRIAL_MODELS.some(
		(model) => model.productKey === productKey && model.skuKey === skuKey,
	);
}
