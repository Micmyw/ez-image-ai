import {
	IMAGE_ASPECT_RATIOS,
	IMAGE_BACKGROUNDS,
	IMAGE_OUTPUT_FORMATS,
	imageSkuKeySchema,
	imageGifFrameCountSchema,
	imageGifFrameDurationMsSchema,
} from "@repo/config";
import { z } from "zod";

export const promptSchema = z
	.string()
	.trim()
	.min(1)
	.max(10_000)
	.superRefine((prompt, context) => {
		// Preserve the moderation UTF-16 limit when Zod counts Unicode code points.
		if (prompt.length > 10_000)
			context.addIssue({ code: "too_big", origin: "string", maximum: 10_000, inclusive: true });
	});
// Upload sessions use UUIDs, Prisma-created outputs use CUIDs, and older
// fixtures/assets retain their prefix. Ownership is checked against the DB.
export const mediaAssetIdSchema = z.union([
	z.uuid(),
	z.string().regex(/^c[a-z0-9]{24}$/),
	z.string().regex(/^asset_[A-Za-z0-9_-]{16,64}$/),
]);
export const imageAspectRatioSchema = z.enum(IMAGE_ASPECT_RATIOS);
export const imageOutputFormatSchema = z.enum(IMAGE_OUTPUT_FORMATS);
export const imageBackgroundSchema = z.enum(IMAGE_BACKGROUNDS);

export const mediaModelInputSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("text-to-image"),
			prompt: promptSchema,
			skuKey: imageSkuKeySchema.optional(),
			aspectRatio: imageAspectRatioSchema.optional(),
			outputFormat: imageOutputFormatSchema.optional(),
			background: imageBackgroundSchema.optional(),
			frameCount: imageGifFrameCountSchema.optional(),
			frameDurationMs: imageGifFrameDurationMsSchema.optional(),
			width: z.number().int().min(256).max(2048).optional(),
			height: z.number().int().min(256).max(2048).optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("image-to-image"),
			prompt: promptSchema,
			sourceAssetId: mediaAssetIdSchema,
			referenceAssetId: mediaAssetIdSchema.optional(),
			skuKey: imageSkuKeySchema.optional(),
			aspectRatio: imageAspectRatioSchema.optional(),
			outputFormat: imageOutputFormatSchema.optional(),
			background: imageBackgroundSchema.optional(),
			frameCount: imageGifFrameCountSchema.optional(),
			frameDurationMs: imageGifFrameDurationMsSchema.optional(),
			strength: z.number().min(0).max(1).optional(),
		})
		.strict()
		.refine((input) => input.referenceAssetId !== input.sourceAssetId, {
			path: ["referenceAssetId"],
			message: "Choose a different image for the reference.",
		}),
	z.object({
		kind: z.literal("text-to-video"),
		prompt: promptSchema,
		durationSeconds: z.number().int().min(1).max(30).optional(),
	}),
	z.object({
		kind: z.literal("image-to-video"),
		prompt: promptSchema,
		sourceAssetId: mediaAssetIdSchema,
		durationSeconds: z.number().int().min(1).max(30).optional(),
	}),
]);

export type MediaModelInput = z.infer<typeof mediaModelInputSchema>;
export type ImageAspectRatio = z.infer<typeof imageAspectRatioSchema>;
