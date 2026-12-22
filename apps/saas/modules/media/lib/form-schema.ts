import {
	EZPIC_PRODUCT_KEYS,
	IMAGE_ASPECT_RATIOS,
	IMAGE_BACKGROUNDS,
	IMAGE_OUTPUT_FORMATS,
} from "@repo/config/client";
import {
	imageSkuKeySchema,
	imageGifFrameCountSchema,
	imageGifFrameDurationMsSchema,
} from "@repo/config/product-schemas";
import { z } from "zod";

export const generationFormValuesSchema = z.object({
	productKey: z.enum(EZPIC_PRODUCT_KEYS),
	skuKey: imageSkuKeySchema,
	prompt: z.string().trim().min(1).max(10_000),
	sourceAssetId: z.string(),
	referenceAssetId: z.string().max(128).optional(),
	aspectRatio: z.enum(IMAGE_ASPECT_RATIOS),
	outputFormat: z.enum(IMAGE_OUTPUT_FORMATS).optional(),
	background: z.enum(IMAGE_BACKGROUNDS).optional(),
	frameCount: imageGifFrameCountSchema.optional(),
	frameDurationMs: imageGifFrameDurationMsSchema.optional(),
});

export type GenerationFormValues = z.infer<typeof generationFormValuesSchema>;

const editInputSchema = z
	.object({
		kind: z.literal("image-to-image"),
		prompt: z.string().trim().min(1).max(10_000),
		sourceAssetId: z.string().min(1),
		referenceAssetId: z.string().min(1).max(128).optional(),
		skuKey: imageSkuKeySchema,
		aspectRatio: z.enum(IMAGE_ASPECT_RATIOS).default("auto"),
		outputFormat: z.enum(IMAGE_OUTPUT_FORMATS).optional(),
		background: z.enum(IMAGE_BACKGROUNDS).optional(),
		frameCount: imageGifFrameCountSchema.optional(),
		frameDurationMs: imageGifFrameDurationMsSchema.optional(),
		strength: z.number().min(0).max(1).optional(),
	})
	.strict();

const textInputSchema = editInputSchema
	.omit({ sourceAssetId: true, referenceAssetId: true, strength: true })
	.extend({ kind: z.literal("text-to-image") })
	.strict();
const inputSchema = z
	.discriminatedUnion("kind", [editInputSchema, textInputSchema])
	.superRefine((input, context) => {
		if (input.kind === "image-to-image" && input.referenceAssetId === input.sourceAssetId)
			context.addIssue({
				code: "custom",
				path: ["referenceAssetId"],
				message: "Choose two distinct images",
			});
		if (
			input.outputFormat !== "gif" &&
			(input.frameCount !== undefined || input.frameDurationMs !== undefined)
		)
			context.addIssue({
				code: "custom",
				path: ["outputFormat"],
				message: "GIF settings require GIF output",
			});
		if (input.outputFormat === "gif" && input.aspectRatio !== "1:1")
			context.addIssue({
				code: "custom",
				path: ["aspectRatio"],
				message: "GIF frames use a square canvas",
			});
	});

export type GenerationInput = z.infer<typeof inputSchema>;

export function buildGenerationInput(value: unknown): GenerationInput {
	return inputSchema.parse(value);
}
