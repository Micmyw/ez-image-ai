import { z } from "zod";

import { isGptImage26Sku } from "./image-generation-pricing";
import {
	EZPIC_PRODUCT_KEYS,
	IMAGE_ASPECT_RATIOS,
	IMAGE_BACKGROUNDS,
	IMAGE_OUTPUT_FORMATS,
	IMAGE_SKU_KEYS_BY_PRODUCT,
	MOTION_LAYERS,
	imageSkuKeySchema,
	type ImageAspectRatio,
	type ImageBackground,
	type ImageOutputFormat,
	type ImageSkuKey,
} from "./product";

export type EzPicProductKey = (typeof EZPIC_PRODUCT_KEYS)[number];
export type ImageSelectionControlKey = "outputFormat" | "background";

export interface ImageSelectionControlContract {
	key: ImageSelectionControlKey;
	defaultValue: string;
	options: readonly string[];
}

export interface ImageSkuSelectionContract {
	skuKey: ImageSkuKey;
	aspectRatios: readonly ImageAspectRatio[];
	controls: readonly ImageSelectionControlContract[];
}

export interface ImageProductSelectionContract {
	maximumInputBytes?: number;
	maximumInputPixels?: number;
	minimumPromptLength?: number;
	maximumPromptLength?: number;
	defaultSkuKey: ImageSkuKey;
	defaultAspectRatio: ImageAspectRatio;
	cells: readonly ImageSkuSelectionContract[];
}

export interface ParsedImageSelection {
	skuKey: ImageSkuKey;
	aspectRatio: ImageAspectRatio;
	outputFormat?: ImageOutputFormat;
	background?: ImageBackground;
	frameCount?: number;
	frameDurationMs?: number;
}

export const imageAspectRatioSchema = z.enum(IMAGE_ASPECT_RATIOS);
export const imageOutputFormatSchema = z.enum(IMAGE_OUTPUT_FORMATS);
export const imageBackgroundSchema = z.enum(IMAGE_BACKGROUNDS);
export const imageGifFrameCountSchema = z.number().int().min(2).max(16);
export const imageGifFrameDurationMsSchema = z.number().int().min(20).max(2000).multipleOf(10);

function gptImage26Selection(variant: "flare" | "sunburst"): ImageProductSelectionContract {
	return {
		maximumPromptLength: 4000,
		defaultSkuKey: `gpt-image-2-6-${variant}-1k`,
		defaultAspectRatio: "1:1",
		cells: (["1k", "2k", "4k"] as const).map((size) => ({
			skuKey: `gpt-image-2-6-${variant}-${size}`,
			aspectRatios: [
				"1:1",
				"3:2",
				"2:3",
				"4:3",
				"3:4",
				"5:4",
				"4:5",
				"16:9",
				"9:16",
				"2:1",
				"1:2",
				"21:9",
				"9:21",
				"3:1",
				"1:3",
			],
			controls: [
				{
					key: "outputFormat",
					defaultValue: "png",
					options: size === "1k" ? ["png", "jpeg", "svg", "gif"] : ["png", "jpeg"],
				},
				...(size === "1k"
					? [
							{
								key: "background" as const,
								defaultValue: "opaque",
								options: ["auto", "opaque", "transparent"],
							},
						]
					: []),
			],
		})),
	};
}

/**
 * Browser-safe product selection rules. Provider routes, model identifiers,
 * credentials, and upstream costs deliberately do not belong in this module.
 */
export const IMAGE_PRODUCT_SELECTION_CONTRACTS: Readonly<
	Record<EzPicProductKey, ImageProductSelectionContract>
> = {
	"image-seedream-5-5": {
		maximumInputBytes: 10_000_000,
		minimumPromptLength: 5,
		maximumPromptLength: 5000,
		defaultSkuKey: "seedream-5-5-1-5k",
		defaultAspectRatio: "1:1",
		cells: (["1k", "1-5k", "2k"] as const).map((resolution) => ({
			skuKey: `seedream-5-5-${resolution}`,
			aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9", "auto"],
			controls: [
				{ key: "outputFormat", defaultValue: "png", options: ["png", "jpeg"] },
				{ key: "background", defaultValue: "auto", options: ["auto", "transparent", "opaque"] },
			],
		})),
	},
	"image-minimax-h3": {
		maximumInputBytes: 20_000_000,
		maximumInputPixels: 64_000_000,
		maximumPromptLength: 5000,
		defaultSkuKey: "minimax-h3-1k",
		defaultAspectRatio: "auto",
		cells: (["1k", "2k", "4k"] as const).map((resolution) => ({
			skuKey: `minimax-h3-${resolution}`,
			aspectRatios: [
				"auto",
				"1:1",
				"5:4",
				"4:3",
				"3:2",
				"16:9",
				"21:9",
				"4:5",
				"3:4",
				"2:3",
				"9:16",
			],
			controls: [
				{
					key: "outputFormat",
					defaultValue: resolution === "4k" ? "jpeg" : "png",
					options: ["png", "jpeg"],
				},
			],
		})),
	},
	"image-gpt-image-2-6-flare": gptImage26Selection("flare"),
	"image-gpt-image-2-6-sunburst": gptImage26Selection("sunburst"),
	"image-nano-banana-3": {
		maximumPromptLength: 10_000,
		defaultSkuKey: "nano-banana-3-1k",
		defaultAspectRatio: "auto",
		cells: IMAGE_SKU_KEYS_BY_PRODUCT["image-nano-banana-3"].map((skuKey) => ({
			skuKey,
			aspectRatios: [
				"auto",
				"1:1",
				"2:3",
				"3:2",
				"1:4",
				"4:1",
				"3:4",
				"4:3",
				"4:5",
				"5:4",
				"1:8",
				"8:1",
				"9:16",
				"16:9",
				"21:9",
			],
			controls: [
				{ key: "outputFormat", defaultValue: "jpeg", options: ["jpeg", "png"] },
				{ key: "background", defaultValue: "auto", options: ["auto", "transparent", "opaque"] },
			],
		})),
	},
	"image-nano-banana-2-lite": {
		maximumPromptLength: 10_000,
		defaultSkuKey: "nano-banana-2-lite-1k",
		defaultAspectRatio: "auto",
		cells: [
			{
				skuKey: "nano-banana-2-lite-1k",
				aspectRatios: [
					"auto",
					"1:1",
					"1:4",
					"1:8",
					"2:3",
					"3:2",
					"3:4",
					"4:1",
					"4:3",
					"4:5",
					"5:4",
					"8:1",
					"9:16",
					"16:9",
					"21:9",
				],
				controls: [],
			},
		],
	},
	"image-nano-banana": {
		maximumInputBytes: 10_000_000,
		maximumPromptLength: 5000,
		defaultSkuKey: "nano-banana-default",
		defaultAspectRatio: "auto",
		cells: [
			{
				skuKey: "nano-banana-default",
				aspectRatios: [
					"auto",
					"1:1",
					"9:16",
					"16:9",
					"3:4",
					"4:3",
					"3:2",
					"2:3",
					"5:4",
					"4:5",
					"21:9",
				],
				controls: [{ key: "outputFormat", defaultValue: "png", options: ["png", "jpeg"] }],
			},
		],
	},
	"image-nano-banana-2": {
		maximumPromptLength: 10_000,
		defaultSkuKey: "nano-banana-2-1k",
		defaultAspectRatio: "auto",
		cells: [
			...(["nano-banana-2-1k", "nano-banana-2-2k", "nano-banana-2-4k"] as const).map((skuKey) => ({
				skuKey,
				aspectRatios: [
					"auto",
					"1:1",
					"1:4",
					"1:8",
					"2:3",
					"3:2",
					"3:4",
					"4:1",
					"4:3",
					"4:5",
					"5:4",
					"8:1",
					"9:16",
					"16:9",
					"21:9",
				] as const,
				controls: [
					{ key: "outputFormat" as const, defaultValue: "jpeg", options: ["png", "jpeg"] },
				],
			})),
		],
	},
	"image-nano-banana-pro": {
		maximumPromptLength: 10_000,
		defaultSkuKey: "nano-banana-pro-1k",
		defaultAspectRatio: "auto",
		cells: [
			...(["nano-banana-pro-1k", "nano-banana-pro-2k", "nano-banana-pro-4k"] as const).map(
				(skuKey) => ({
					skuKey,
					aspectRatios: [
						"auto",
						"1:1",
						"2:3",
						"3:2",
						"3:4",
						"4:3",
						"4:5",
						"5:4",
						"9:16",
						"16:9",
						"21:9",
					] as const,
					controls: [
						{ key: "outputFormat" as const, defaultValue: "png", options: ["png", "jpeg"] },
					],
				}),
			),
		],
	},
	"image-gpt-image-1-5": {
		maximumInputBytes: 10_000_000,
		maximumPromptLength: 10_000,
		defaultSkuKey: "gpt-image-1-5-medium",
		defaultAspectRatio: "1:1",
		cells: [
			...(["gpt-image-1-5-medium", "gpt-image-1-5-high"] as const).map((skuKey) => ({
				skuKey,
				aspectRatios: ["1:1", "2:3", "3:2"] as const,
				controls: [],
			})),
		],
	},
	"image-gpt-image-2": {
		maximumPromptLength: 10_000,
		defaultSkuKey: "gpt-image-2-1k",
		defaultAspectRatio: "auto",
		cells: [
			{
				skuKey: "gpt-image-2-1k",
				aspectRatios: [
					"auto",
					"1:1",
					"3:2",
					"2:3",
					"4:3",
					"3:4",
					"5:4",
					"4:5",
					"16:9",
					"9:16",
					"2:1",
					"1:2",
					"3:1",
					"1:3",
					"21:9",
					"9:21",
				],
				controls: [
					{
						key: "background",
						defaultValue: "opaque",
						options: ["auto", "opaque", "transparent"],
					},
				],
			},
			{
				skuKey: "gpt-image-2-2k",
				aspectRatios: ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "2:1", "1:2", "21:9"],
				controls: [],
			},
			{
				skuKey: "gpt-image-2-4k",
				aspectRatios: [
					"3:2",
					"2:3",
					"4:3",
					"3:4",
					"4:5",
					"5:4",
					"16:9",
					"9:16",
					"2:1",
					"1:2",
					"21:9",
				],
				controls: [],
			},
		],
	},
	"image-gpt-image-2-5-flare": {
		maximumPromptLength: 10_000,
		defaultSkuKey: "gpt-image-2-5-flare-1k",
		defaultAspectRatio: "auto",
		cells: [
			{
				skuKey: "gpt-image-2-5-flare-1k",
				aspectRatios: [
					"auto",
					"1:1",
					"3:2",
					"2:3",
					"4:3",
					"3:4",
					"16:9",
					"9:16",
					"21:9",
					"27:16",
					"16:27",
					"9:8",
					"8:9",
				],
				controls: [
					{ key: "background", defaultValue: "opaque", options: ["auto", "opaque", "transparent"] },
				],
			},
			{
				skuKey: "gpt-image-2-5-flare-2k",
				aspectRatios: ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"],
				controls: [
					{ key: "background", defaultValue: "opaque", options: ["auto", "opaque", "transparent"] },
				],
			},
			{
				skuKey: "gpt-image-2-5-flare-4k",
				aspectRatios: ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"],
				controls: [
					{ key: "background", defaultValue: "opaque", options: ["auto", "opaque", "transparent"] },
				],
			},
		],
	},
	"image-gpt-image-2-5-sunburst": {
		maximumPromptLength: 10_000,
		defaultSkuKey: "gpt-image-2-5-sunburst-1k",
		defaultAspectRatio: "auto",
		cells: [
			{
				skuKey: "gpt-image-2-5-sunburst-1k",
				aspectRatios: [
					"auto",
					"1:1",
					"3:2",
					"2:3",
					"4:3",
					"3:4",
					"16:9",
					"9:16",
					"21:9",
					"27:16",
					"16:27",
					"9:8",
					"8:9",
				],
				controls: [
					{ key: "background", defaultValue: "opaque", options: ["auto", "opaque", "transparent"] },
				],
			},
			{
				skuKey: "gpt-image-2-5-sunburst-2k",
				aspectRatios: ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"],
				controls: [
					{ key: "background", defaultValue: "opaque", options: ["auto", "opaque", "transparent"] },
				],
			},
			{
				skuKey: "gpt-image-2-5-sunburst-4k",
				aspectRatios: ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"],
				controls: [
					{ key: "background", defaultValue: "opaque", options: ["auto", "opaque", "transparent"] },
				],
			},
		],
	},
	"image-seedream-4": {
		maximumPromptLength: 5000,
		defaultSkuKey: "seedream-4-1k",
		defaultAspectRatio: "1:1",
		cells: [
			{
				skuKey: "seedream-4-1k",
				aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9"],
				controls: [],
			},
			{
				skuKey: "seedream-4-2k",
				aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9"],
				controls: [],
			},
			{
				skuKey: "seedream-4-4k",
				aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9"],
				controls: [],
			},
		],
	},
	"image-seedream-4-5": {
		maximumPromptLength: 3000,
		defaultSkuKey: "seedream-4-5-basic-2k",
		defaultAspectRatio: "1:1",
		cells: [
			...(["seedream-4-5-basic-2k", "seedream-4-5-high-4k"] as const).map((skuKey) => ({
				skuKey,
				aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9"] as const,
				controls: [],
			})),
		],
	},
	"image-seedream-5-lite": {
		minimumPromptLength: 3,
		maximumPromptLength: 3000,
		defaultSkuKey: "seedream-5-lite-basic-2k",
		defaultAspectRatio: "1:1",
		cells: [
			...(
				["seedream-5-lite-basic-2k", "seedream-5-lite-high-3k", "seedream-5-lite-ultra-4k"] as const
			).map((skuKey) => ({
				skuKey,
				aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9"] as const,
				controls: [{ key: "outputFormat" as const, defaultValue: "png", options: ["png", "jpeg"] }],
			})),
		],
	},
	"image-seedream-5-pro": {
		minimumPromptLength: 3,
		maximumPromptLength: 5000,
		defaultSkuKey: "seedream-5-pro-basic-1k",
		defaultAspectRatio: "1:1",
		cells: [
			...(["seedream-5-pro-basic-1k", "seedream-5-pro-high-2k"] as const).map((skuKey) => ({
				skuKey,
				aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9"] as const,
				controls: [{ key: "outputFormat" as const, defaultValue: "png", options: ["png", "jpeg"] }],
			})),
		],
	},
};

const currentProductKeys = new Set<string>(EZPIC_PRODUCT_KEYS);

export function isEzPicProductKey(value: string): value is EzPicProductKey {
	return currentProductKeys.has(value);
}

export function getImageProductSelectionContract(
	productKey: string,
): ImageProductSelectionContract | undefined {
	return isEzPicProductKey(productKey) ? IMAGE_PRODUCT_SELECTION_CONTRACTS[productKey] : undefined;
}

export function getImageSkuSelectionContract(
	productKey: string,
	skuKey: string,
): ImageSkuSelectionContract | undefined {
	return getImageProductSelectionContract(productKey)?.cells.find((cell) => cell.skuKey === skuKey);
}

export function parseImageSelection(
	productKey: string,
	value: unknown,
): ParsedImageSelection | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const input = value as Record<string, unknown>;
	const skuKey = imageSkuKeySchema.safeParse(input.skuKey);
	const aspectRatio = imageAspectRatioSchema.safeParse(input.aspectRatio);
	if (!skuKey.success || !aspectRatio.success) return null;
	if (skuKey.data === MOTION_LAYERS.skuKey) {
		if (
			productKey !== MOTION_LAYERS.productKey ||
			input.kind !== "image-to-image" ||
			input.prompt !== MOTION_LAYERS.prompt ||
			aspectRatio.data !== "auto" ||
			["background", "outputFormat", "strength", "frameCount", "frameDurationMs"].some(
				(key) => input[key] !== undefined,
			)
		)
			return null;
		return { skuKey: skuKey.data, aspectRatio: "auto" };
	}
	const cell = getImageSkuSelectionContract(productKey, skuKey.data);
	if (!cell?.aspectRatios.includes(aspectRatio.data)) return null;

	const selection: ParsedImageSelection = {
		skuKey: skuKey.data,
		aspectRatio: aspectRatio.data,
	};
	if (input.outputFormat !== undefined) {
		const outputFormat = imageOutputFormatSchema.safeParse(input.outputFormat);
		const control = cell.controls.find((candidate) => candidate.key === "outputFormat");
		if (!outputFormat.success || !control?.options.includes(outputFormat.data)) return null;
		selection.outputFormat = outputFormat.data;
	}
	if (input.background !== undefined) {
		const background = imageBackgroundSchema.safeParse(input.background);
		const control = cell.controls.find((candidate) => candidate.key === "background");
		if (!background.success || !control?.options.includes(background.data)) return null;
		selection.background = background.data;
	}
	if (
		productKey === "image-nano-banana-3" &&
		selection.background === "transparent" &&
		(selection.outputFormat ?? "jpeg") !== "png"
	)
		return null;
	if (
		productKey === "image-seedream-5-5" &&
		selection.background === "transparent" &&
		(selection.outputFormat ?? "png") !== "png"
	)
		return null;
	if (isGptImage26Sku(selection.skuKey)) {
		const format = selection.outputFormat ?? "png";
		if (selection.background === "transparent" && format !== "png") return null;
		if (format === "gif") {
			if (selection.aspectRatio !== "1:1") return null;
			const frames = imageGifFrameCountSchema.safeParse(input.frameCount ?? 9);
			const duration = imageGifFrameDurationMsSchema.safeParse(input.frameDurationMs ?? 200);
			if (!frames.success || !duration.success) return null;
			selection.frameCount = frames.data;
			selection.frameDurationMs = duration.data;
		} else if (input.frameCount !== undefined || input.frameDurationMs !== undefined) return null;
	} else if (input.frameCount !== undefined || input.frameDurationMs !== undefined) return null;
	return selection;
}

/** Only automatic backgrounds on ordinary single images can use WebP. */
export function acceptsNanoBanana3Reference(
	mimeType: string | undefined,
	selection: { skuKey?: ImageSkuKey; background?: ImageBackground },
): boolean {
	return (
		mimeType === "image/png" ||
		mimeType === "image/jpeg" ||
		(mimeType === "image/webp" &&
			selection.skuKey !== MOTION_LAYERS.skuKey &&
			(selection.background ?? "auto") === "auto")
	);
}

export function isValidImageSelection(productKey: string, value: unknown): boolean {
	return parseImageSelection(productKey, value) !== null;
}
