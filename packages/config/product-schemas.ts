import { z } from "zod";

import { CREDIT_PACK_KEYS } from "./credit-packs";
import {
	PLAN_IDS,
	PRODUCT_MODEL_KEYS,
	IMAGE_SKU_KEYS,
	MOTION_LAYERS,
	IMAGE_ASPECT_RATIOS,
	IMAGE_OUTPUT_FORMATS,
	IMAGE_BACKGROUNDS,
	GIF_FRAME_LIMITS,
} from "./product";

// Validate external data at the boundary. Importing the public catalog alone creates no schemas.
export const planIdSchema = z.enum(PLAN_IDS);
export const productModelKeySchema = z.enum(PRODUCT_MODEL_KEYS);
export const imageSkuKeySchema = z.enum([...IMAGE_SKU_KEYS, MOTION_LAYERS.skuKey]);
export const catalogVersionSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}(?:\.\d+)?$/, "Invalid catalog version");
export const pricingVersionSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}(?:\.\d+)?$/, "Invalid pricing version");

export const productConfigSchema = z.object({
	planIds: z.array(planIdSchema).min(1),
	productKeys: z.array(productModelKeySchema).min(1),
	catalogVersion: catalogVersionSchema,
	pricingVersion: pricingVersionSchema,
	brand: z.object({
		siteName: z.string().trim().min(1),
		siteDescription: z.string().trim().min(1),
		supportEmail: z.email().nullable(),
	}),
	features: z.object({
		mediaGeneration: z.boolean(),
		mediaModeration: z.boolean(),
		billing: z.boolean(),
		errorMonitoring: z.boolean(),
	}),
	uploadLimits: z.object({
		imageBytes: z.number().int().positive(),
		videoBytes: z.number().int().positive(),
	}),
	enabledLocales: z.array(z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/)).min(1),
	retention: z.object({
		inputDays: z.number().int().positive(),
		outputDays: z.number().int().positive(),
		failedJobDays: z.number().int().positive(),
	}),
	circuitBreaker: z.object({
		failureThreshold: z.number().int().positive(),
		resetAfterSeconds: z.number().int().positive(),
	}),
	budgets: z.object({
		maximumJobCostMicros: z.number().int().positive(),
		maximumDailyUserCostMicros: z.number().int().positive(),
	}),
});

export type ProductConfigInput = z.input<typeof productConfigSchema>;
export type ProductConfig = z.output<typeof productConfigSchema>;

export type CatalogVersion = z.infer<typeof catalogVersionSchema>;
export type PricingVersion = z.infer<typeof pricingVersionSchema>;

export function parseProductConfig(input: unknown): ProductConfig {
	return productConfigSchema.parse(input);
}

export const planEntitlementSchema = z.object({
	id: planIdSchema,
	monthlyCredits: z.number().int().nonnegative(),
	maximumInputBytes: z.number().int().positive(),
	allowedProducts: z.array(productModelKeySchema).min(1),
	prices: z.array(
		z.object({
			interval: z.enum(["month", "year"]),
			amount: z.number().positive(),
			currency: z.literal("USD"),
		}),
	),
});

export type PlanEntitlement = z.infer<typeof planEntitlementSchema>;

export const creditPackKeySchema = z.enum(CREDIT_PACK_KEYS);
export const imageAspectRatioSchema = z.enum(IMAGE_ASPECT_RATIOS);
export const imageOutputFormatSchema = z.enum(IMAGE_OUTPUT_FORMATS);
export const imageBackgroundSchema = z.enum(IMAGE_BACKGROUNDS);
export const imageGifFrameCountSchema = z
	.number()
	.int()
	.min(GIF_FRAME_LIMITS.minCount)
	.max(GIF_FRAME_LIMITS.maxCount);
export const imageGifFrameDurationMsSchema = z
	.number()
	.int()
	.min(GIF_FRAME_LIMITS.minDurationMs)
	.max(GIF_FRAME_LIMITS.maxDurationMs)
	.multipleOf(GIF_FRAME_LIMITS.durationStepMs);
