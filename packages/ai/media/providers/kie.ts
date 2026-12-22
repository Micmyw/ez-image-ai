import {
	IMAGE_PRODUCT_SELECTION_CONTRACTS,
	MOTION_LAYERS,
	acceptsNanoBanana3Reference,
	isKieRejectionWithoutOutput,
	kieImageFailureSchema,
	kieZeroCostRejectionEvidenceSchema,
	parseImageSelection,
	isGptImage26Sku,
	type ImageBackground,
	type ImageOutputFormat,
	type ImageSkuKey,
} from "@repo/config";
import { KIE_CREDIT_COST_MICROS } from "@repo/config/kie-image-callback";
import { referencePairInputError } from "@repo/config/reference-image-editor";
import { z } from "zod";

import { kieTextImageModel } from "../catalog/image-input-routes";
import { KIE_LAYER_MODEL } from "../catalog/nano-banana-3";
import { MediaProviderError } from "../errors";
import type {
	NormalizedResult,
	ProviderRetrieveInput,
	ProviderSubmission,
	ProviderSubmitInput,
	ProviderTaskSnapshot,
} from "../types";
import { failureFrom, normalizedResult, remoteOutputs } from "./common";
import { fetchJson, rejectedHttpSubmission, type HttpClientOptions } from "./http";
import type { MediaProviderAdapter } from "./provider-adapter";

const kieCreateEnvelopeSchema = z.object({
	code: z.number(),
	msg: z.string().optional(),
	data: z.unknown().nullish(),
});

const kieCreateSuccessDataSchema = z.object({ taskId: z.string().min(1) });

const kieVeoRecordSchema = z.object({
	code: z.number().optional(),
	msg: z.string().optional(),
	data: z.object({
		taskId: z.string().min(1),
		successFlag: z.number().int(),
		response: z
			.object({
				resultUrls: z.array(z.string()).optional(),
				fullResultUrls: z.array(z.string()).optional(),
			})
			.nullish(),
		errorMessage: z.string().nullish(),
	}),
});

const kieLegacyRecordSchema = z.object({
	data: z.object({
		taskId: z.string().min(1),
		state: z.string(),
		resultUrls: z.array(z.string()).optional(),
		failMsg: z.string().optional(),
		progress: z.number().optional(),
	}),
});

const kieJobRecordSchema = z.object({
	code: z.literal(200),
	msg: z.string().optional(),
	data: z
		.object({
			taskId: z.string().min(1),
			state: z.string(),
			resultJson: z.string().nullish(),
			failCode: z.union([z.string(), z.number()]).nullish(),
			failMsg: z.string().nullish(),
			creditsConsumed: z.number().nonnegative().finite().max(Number.MAX_SAFE_INTEGER).nullish(),
		})
		.passthrough(),
});

const kieJobResultSchema = z
	.object({ resultUrls: z.array(z.string().min(1)).optional() })
	.passthrough();

// Unknown fields on a failed task may carry output in a new wire format.
// Neither the release path nor the policy charge path may assume those fields are empty.
const kieRejectionRecordFields = new Set([
	"taskId",
	"model",
	"state",
	"param",
	"paramJson",
	"resultJson",
	"failCode",
	"failMsg",
	"costTime",
	"completeTime",
	"createTime",
	"creditsConsumed",
	"operationType",
	"progress",
	"successFlag",
	"errorCode",
	"errorMessage",
]);

export interface KieProviderOptions extends HttpClientOptions {
	apiKey: string;
	baseUrl?: string;
}

export class KieProviderAdapter implements MediaProviderAdapter {
	readonly provider = "kie" as const;
	constructor(private readonly options: KieProviderOptions) {}

	async submit(input: ProviderSubmitInput): Promise<ProviderSubmission> {
		// A persisted second ID must have been resolved, never silently dropped.
		if (
			"referenceAssetId" in input.input ||
			("referenceAsset" in input.input && input.input.kind !== "image-to-image")
		)
			throw unsupportedKieInput();
		const isImageJob =
			input.input.kind === "image-to-image" || input.input.kind === "text-to-image";
		const request = isImageJob
			? {
					path: "/api/v1/jobs/createTask",
					body: buildKieImageRequest(input),
				}
			: {
					path: "/api/v1/veo/generate",
					body: buildKieVeoRequest(input),
				};
		const { ok, status, data } = await fetchJson(
			`${this.baseUrl()}${request.path}`,
			{
				method: "POST",
				headers: this.headers(),
				body: JSON.stringify(request.body),
			},
			this.options,
		);
		if (!ok)
			return rejectedHttpSubmission({
				status,
				data,
				attemptId: input.attemptId,
				providerIdempotencySupported: false,
				sensitiveValues: [this.options.apiKey],
			});
		const envelope = kieCreateEnvelopeSchema.safeParse(data);
		if (!envelope.success) throw malformedKieResponse();
		if (envelope.data.code !== 200) {
			return rejectedHttpSubmission({
				status: providerCodeStatus(envelope.data.code),
				data: envelope.data.msg,
				attemptId: input.attemptId,
				providerIdempotencySupported: false,
				sensitiveValues: [this.options.apiKey],
			});
		}
		const successData = kieCreateSuccessDataSchema.safeParse(envelope.data.data);
		if (!successData.success) throw malformedKieResponse();
		const snapshot: ProviderTaskSnapshot = {
			providerTaskId: successData.data.taskId,
			status: "QUEUED",
			raw: envelope.data,
		};
		const statusUrl = isImageJob ? this.jobStatusUrl(snapshot.providerTaskId) : undefined;
		return {
			providerTaskId: snapshot.providerTaskId,
			status: snapshot.status,
			outcome: "accepted",
			idempotency: { providerSupported: false, replayed: false },
			reconciliation: {
				submissionToken: input.attemptId,
				...(statusUrl ? { statusUrl } : {}),
			},
			snapshot,
		};
	}

	async retrieve(input: ProviderRetrieveInput): Promise<ProviderTaskSnapshot> {
		const expectedJobStatusUrl = this.jobStatusUrl(input.providerTaskId);
		if (input.statusUrl !== undefined && input.statusUrl !== expectedJobStatusUrl) {
			throw new MediaProviderError(
				"MALFORMED_PROVIDER_RESPONSE",
				"Kie status URL was not server-derived",
				false,
			);
		}
		const imageStatusUrl =
			input.statusUrl ??
			(input.providerModelId === KIE_LAYER_MODEL ? expectedJobStatusUrl : undefined);
		const retrievalUrl =
			imageStatusUrl ??
			`${this.baseUrl()}/api/v1/veo/record-info?taskId=${encodeURIComponent(input.providerTaskId)}`;
		const { ok, data } = await fetchJson(retrievalUrl, { headers: this.headers() }, this.options);
		if (!ok) return { providerTaskId: input.providerTaskId, status: "UNKNOWN", raw: data };
		if (imageStatusUrl !== undefined) {
			const job = kieJobRecordSchema.safeParse(data);
			if (!job.success || job.data.data.taskId !== input.providerTaskId) {
				throw malformedKieResponse();
			}
			return {
				providerTaskId: job.data.data.taskId,
				status: jobStatus(job.data.data.state),
				raw: job.data,
				retrieval: {
					source: "kie-record-info",
					observedAt: new Date().toISOString(),
					...(input.providerModelId === KIE_LAYER_MODEL
						? { providerModelId: KIE_LAYER_MODEL }
						: {}),
				},
			};
		}
		const veo = kieVeoRecordSchema.safeParse(data);
		if (veo.success) {
			return {
				providerTaskId: veo.data.data.taskId,
				status: statusFromSuccessFlag(veo.data.data.successFlag),
				raw: veo.data,
				retrieval: { source: "kie-veo-record-info", observedAt: new Date().toISOString() },
			};
		}
		const legacy = kieLegacyRecordSchema.safeParse(data);
		if (!legacy.success) throw malformedKieResponse();
		return {
			providerTaskId: legacy.data.data.taskId,
			status: legacyStatus(legacy.data.data.state),
			progress: legacy.data.data.progress,
			raw: legacy.data,
			retrieval: { source: "kie-legacy-record-info", observedAt: new Date().toISOString() },
		};
	}

	async normalizeResult(snapshot: ProviderTaskSnapshot): Promise<NormalizedResult> {
		const job = kieJobRecordSchema.safeParse(snapshot.raw);
		if (job.success) {
			if (
				job.data.data.taskId !== snapshot.providerTaskId ||
				jobStatus(job.data.data.state) !== snapshot.status
			)
				throw malformedKieResponse();
			const providerCostMicros = jobCostMicros(job.data.data.creditsConsumed);
			const layers =
				snapshot.retrieval?.source === "kie-record-info" &&
				snapshot.retrieval.providerModelId === KIE_LAYER_MODEL;
			if (
				(layers && job.data.data.model != null && job.data.data.model !== KIE_LAYER_MODEL) ||
				(!layers && job.data.data.model === KIE_LAYER_MODEL)
			)
				throw malformedKieResponse();
			const urls = jobResultUrls(job.data.data.resultJson);
			if (layers && snapshot.status === "SUCCEEDED") {
				if (
					urls.length < MOTION_LAYERS.minCount ||
					urls.length > MOTION_LAYERS.count ||
					!validLayerUrls(urls)
				)
					throw malformedKieResponse();
			} else if (urls.length > 1) throw malformedKieResponse();
			const result = normalizedResult(
				snapshot,
				remoteOutputs(urls),
				failureFrom(jobFailureMessage(job.data.data.failCode, job.data.data.failMsg), [
					this.options.apiKey,
				]),
				providerCostMicros,
			);
			const data = job.data.data;
			const failCode = String(data.failCode ?? "");
			const failure =
				snapshot.status === "FAILED" &&
				data.state === "fail" &&
				snapshot.retrieval?.source === "kie-record-info" &&
				(data.model == null || typeof data.model === "string") &&
				(data.successFlag == null || data.successFlag === 2 || data.successFlag === 3) &&
				(data.errorCode == null ||
					data.errorCode === failCode ||
					data.errorCode === Number(failCode)) &&
				(data.errorMessage == null || data.errorMessage === data.failMsg) &&
				isKieRejectionWithoutOutput(
					data.resultJson,
					snapshot.providerTaskId,
					failCode,
					data.failMsg ?? "",
				) &&
				Object.keys(data).every((key) => kieRejectionRecordFields.has(key))
					? kieImageFailureSchema.safeParse({
							version: 1,
							source: "record-info",
							taskId: snapshot.providerTaskId,
							...(typeof data.model === "string" ? { model: data.model } : {}),
							state: data.state,
							consumedCredits: data.creditsConsumed ?? null,
							outputCount: result.outputs.length,
							observedAt: snapshot.retrieval.observedAt,
						})
					: null;
			const rejection = failure?.success
				? kieZeroCostRejectionEvidenceSchema.safeParse({
						...failure.data,
						provider: "kie",
						failCode,
						failMsg: data.failMsg,
						consumptionField: "creditsConsumed",
					})
				: null;
			return {
				...result,
				...(failure?.success ? { confirmedKieFailure: failure.data } : {}),
				...(rejection?.success ? { confirmedZeroCostRejection: rejection.data } : {}),
				...(snapshot.status === "FAILED" && result.outputs.length === 0
					? { confirmedTechnicalFailure: confirmedJobTechnicalFailure(job.data.data) }
					: {}),
				providerCharged:
					snapshot.status === "SUCCEEDED" ||
					(providerCostMicros !== null && providerCostMicros > 0),
			};
		}
		const veo = kieVeoRecordSchema.safeParse(snapshot.raw);
		if (veo.success) {
			const response = veo.data.data.response;
			const urls = response?.fullResultUrls?.length
				? response.fullResultUrls
				: (response?.resultUrls ?? []);
			return normalizedResult(
				snapshot,
				remoteOutputs(urls),
				failureFrom(veo.data.data.errorMessage || undefined, [this.options.apiKey]),
				null,
			);
		}
		const legacy = kieLegacyRecordSchema.safeParse(snapshot.raw);
		if (!legacy.success) throw malformedKieResponse();
		return normalizedResult(
			snapshot,
			remoteOutputs(legacy.data.data.resultUrls ?? []),
			failureFrom(legacy.data.data.failMsg, [this.options.apiKey]),
			null,
		);
	}

	private baseUrl(): string {
		return this.options.baseUrl ?? "https://api.kie.ai";
	}

	private jobStatusUrl(providerTaskId: string): string {
		return `${this.baseUrl()}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(providerTaskId)}`;
	}

	private headers(): Record<string, string> {
		return {
			Authorization: `Bearer ${this.options.apiKey}`,
			"Content-Type": "application/json",
		};
	}
}

const imageSelectionBySku = new Map(
	Object.entries(IMAGE_PRODUCT_SELECTION_CONTRACTS).flatMap(([productKey, contract]) =>
		contract.cells.map((cell) => [cell.skuKey, { productKey, contract }] as const),
	),
);

function buildKieImageRequest(input: ProviderSubmitInput): Record<string, unknown> {
	if (input.input.kind !== "image-to-image" && input.input.kind !== "text-to-image")
		throw unsupportedKieInput();
	const aspectRatio = input.input.aspectRatio;
	if (!aspectRatio) throw unsupportedKieInput();
	const skuKey = input.input.skuKey;
	if (!skuKey) throw unsupportedKieInput();
	if (skuKey === MOTION_LAYERS.skuKey) {
		if (
			input.providerModelId !== KIE_LAYER_MODEL ||
			input.input.kind !== "image-to-image" ||
			input.input.referenceAsset !== undefined ||
			!parseImageSelection(MOTION_LAYERS.productKey, input.input) ||
			!acceptsNanoBanana3Reference(input.input.sourceAsset.mimeType, input.input)
		)
			throw unsupportedKieInput();
		// Single-image callbacks cannot attest an ordered set. Retrieve this task via recordInfo.
		return {
			model: KIE_LAYER_MODEL,
			input: {
				image_url: input.input.sourceAsset.transferUrl,
				prompt: MOTION_LAYERS.prompt,
				resolution: "1K",
				aspect_ratio: "auto",
				num_layers: MOTION_LAYERS.count,
			},
		};
	}
	const spec: KieImageRequestSpec = KIE_IMAGE_REQUEST_SPECS[skuKey];
	const isText = input.input.kind === "text-to-image";
	if (
		!spec ||
		(isText ? kieTextImageModel(spec.providerModelId) : spec.providerModelId) !==
			input.providerModelId
	)
		throw unsupportedKieInput();
	const selection = imageSelectionBySku.get(skuKey);
	const parsedSelection = selection && parseImageSelection(selection.productKey, input.input);
	if (!selection || !parsedSelection) throw unsupportedKieInput();
	if (
		selection.productKey === "image-nano-banana-3" &&
		input.input.kind === "image-to-image" &&
		!acceptsNanoBanana3Reference(input.input.sourceAsset.mimeType, parsedSelection)
	)
		throw unsupportedKieInput();
	let imageUrls: string[] | undefined;
	if (input.input.kind === "image-to-image") {
		const { sourceAsset, referenceAsset } = input.input;
		const pair = referenceAsset !== undefined;
		if (
			pair &&
			(!sourceAsset ||
				!referenceAsset ||
				!sourceAsset.assetId ||
				!referenceAsset.assetId ||
				sourceAsset.assetId === referenceAsset.assetId ||
				sourceAsset.transferUrl === referenceAsset.transferUrl)
		)
			throw unsupportedKieInput();
		// The text refers to the subject first and the reference second.
		const images = pair ? [sourceAsset, referenceAsset] : [sourceAsset];
		const maximumInputPixels = selection.contract.maximumInputPixels;
		for (const image of images) {
			if (pair && (!image.transferUrl || referencePairInputError(selection.productKey, image)))
				throw unsupportedKieInput();
			if (maximumInputPixels === undefined) continue;
			const { width, height } = image;
			if (
				typeof width !== "number" ||
				typeof height !== "number" ||
				!Number.isSafeInteger(width) ||
				!Number.isSafeInteger(height) ||
				width <= 0 ||
				height <= 0 ||
				width * height > maximumInputPixels
			)
				throw unsupportedKieInput();
		}
		imageUrls = images.map((image) => image.transferUrl);
	}
	const prompt = input.input.prompt.trim();
	if (
		("strength" in input.input && input.input.strength !== undefined) ||
		prompt.length < (selection.contract.minimumPromptLength ?? 1) ||
		prompt.length > (selection.contract.maximumPromptLength ?? 10_000)
	)
		throw unsupportedKieInput();
	if (spec.imageSizes && !spec.imageSizes[aspectRatio]) throw unsupportedKieInput();
	const ratioParameters =
		isGptImage26Sku(skuKey) && input.input.outputFormat === "gif"
			? isText
				? { size: "512x512" }
				: {}
			: spec.imageSizes
				? { image_size: spec.imageSizes[aspectRatio] }
				: {
						aspect_ratio:
							isText && spec.textAutoAspectRatio && aspectRatio === "auto"
								? spec.textAutoAspectRatio
								: aspectRatio,
					};
	const parameters: Record<string, unknown> = { ...spec.parameters };
	if (input.input.outputFormat !== undefined) {
		const outputFormat = spec.outputFormats?.[input.input.outputFormat];
		if (!outputFormat) throw unsupportedKieInput();
		parameters.output_format = outputFormat;
	}
	if (input.input.background !== undefined) {
		const background = spec.backgrounds?.[input.input.background];
		if (!background) throw unsupportedKieInput();
		parameters.background = background;
	}
	if (isGptImage26Sku(skuKey)) {
		if (input.input.outputFormat === "gif") {
			delete parameters.resolution;
			parameters.frame_count = parsedSelection.frameCount;
			parameters.frame_duration_ms = parsedSelection.frameDurationMs;
		} else if (input.input.outputFormat === "svg") {
			parameters.svg = { model: "gpt-5.6-luna" };
		}
	}
	return {
		model: input.providerModelId,
		...(input.webhookUrl ? { callBackUrl: input.webhookUrl } : {}),
		input: {
			...(imageUrls ? { [spec.sourceField]: imageUrls } : {}),
			prompt:
				isGptImage26Sku(skuKey) && input.input.outputFormat === "svg"
					? `${prompt}\n\nCreate a static, self-contained SVG using vector shapes and paths. Convert all lettering to outline paths; do not use text or tspan elements, embedded images, external resources, scripts, animation, or stylesheets.`
					: input.input.background === "transparent" && spec.transparentPromptSuffix
						? `${prompt}\n\n${spec.transparentPromptSuffix}`
						: prompt,
			...ratioParameters,
			...parameters,
		},
	};
}

interface KieImageRequestSpec {
	providerModelId: string;
	sourceField: "image_urls" | "image_input" | "input_urls";
	parameters: Readonly<Record<string, string | boolean | number>>;
	imageSizes?: Readonly<Record<string, string>>;
	textAutoAspectRatio?: string;
	transparentPromptSuffix?: string;
	outputFormats?: Readonly<Partial<Record<ImageOutputFormat, string>>>;
	backgrounds?: Readonly<Partial<Record<ImageBackground, string>>>;
}

const SEEDREAM_4_IMAGE_SIZES: Readonly<Record<string, string>> = {
	"1:1": "square_hd",
	"4:3": "landscape_4_3",
	"3:4": "portrait_4_3",
	"16:9": "landscape_16_9",
	"9:16": "portrait_16_9",
	"2:3": "portrait_3_2",
	"3:2": "landscape_3_2",
	"21:9": "landscape_21_9",
};

const KIE_IMAGE_REQUEST_SPECS = {
	"nano-banana-3-1k": nanoBanana3RequestSpec("1K"),
	"nano-banana-3-2k": nanoBanana3RequestSpec("2K"),
	"nano-banana-3-4k": nanoBanana3RequestSpec("4K"),
	"nano-banana-3-8k": nanoBanana3RequestSpec("8K"),
	"seedream-5-5-1k": seedream55RequestSpec("1K"),
	"seedream-5-5-1-5k": seedream55RequestSpec("1.5K"),
	"seedream-5-5-2k": seedream55RequestSpec("2K"),
	"minimax-h3-1k": minimaxH3RequestSpec("1K"),
	"minimax-h3-2k": minimaxH3RequestSpec("2K"),
	"minimax-h3-4k": minimaxH3RequestSpec("4K"),
	"gpt-image-2-6-flare-1k": gptImage26RequestSpec("flare", "1K"),
	"gpt-image-2-6-flare-2k": gptImage26RequestSpec("flare", "2K"),
	"gpt-image-2-6-flare-4k": gptImage26RequestSpec("flare", "4K"),
	"gpt-image-2-6-sunburst-1k": gptImage26RequestSpec("sunburst", "1K"),
	"gpt-image-2-6-sunburst-2k": gptImage26RequestSpec("sunburst", "2K"),
	"gpt-image-2-6-sunburst-4k": gptImage26RequestSpec("sunburst", "4K"),
	"nano-banana-2-lite-1k": {
		providerModelId: "nano-banana-2-lite",
		sourceField: "image_urls",
		parameters: {},
	},
	"nano-banana-default": {
		providerModelId: "google/nano-banana-edit",
		sourceField: "image_urls",
		parameters: { output_format: "png" },
		outputFormats: { png: "png", jpeg: "jpeg" },
	},
	"nano-banana-2-1k": {
		providerModelId: "nano-banana-2",
		sourceField: "image_input",
		parameters: { resolution: "1K", output_format: "jpg" },
		outputFormats: { png: "png", jpeg: "jpg" },
	},
	"nano-banana-2-2k": {
		providerModelId: "nano-banana-2",
		sourceField: "image_input",
		parameters: { resolution: "2K", output_format: "jpg" },
		outputFormats: { png: "png", jpeg: "jpg" },
	},
	"nano-banana-2-4k": {
		providerModelId: "nano-banana-2",
		sourceField: "image_input",
		parameters: { resolution: "4K", output_format: "jpg" },
		outputFormats: { png: "png", jpeg: "jpg" },
	},
	"nano-banana-pro-1k": {
		providerModelId: "nano-banana-pro",
		sourceField: "image_input",
		parameters: { resolution: "1K", output_format: "png" },
		outputFormats: { png: "png", jpeg: "jpg" },
	},
	"nano-banana-pro-2k": {
		providerModelId: "nano-banana-pro",
		sourceField: "image_input",
		parameters: { resolution: "2K", output_format: "png" },
		outputFormats: { png: "png", jpeg: "jpg" },
	},
	"nano-banana-pro-4k": {
		providerModelId: "nano-banana-pro",
		sourceField: "image_input",
		parameters: { resolution: "4K", output_format: "png" },
		outputFormats: { png: "png", jpeg: "jpg" },
	},
	"gpt-image-1-5-medium": {
		providerModelId: "gpt-image/1.5-image-to-image",
		sourceField: "input_urls",
		parameters: { quality: "medium" },
	},
	"gpt-image-1-5-high": {
		providerModelId: "gpt-image/1.5-image-to-image",
		sourceField: "input_urls",
		parameters: { quality: "high" },
	},
	"gpt-image-2-1k": {
		providerModelId: "gpt-image-2-image-to-image",
		sourceField: "input_urls",
		parameters: { resolution: "1K", background: "opaque" },
		backgrounds: { auto: "auto", opaque: "opaque", transparent: "transparent" },
	},
	"gpt-image-2-2k": {
		providerModelId: "gpt-image-2-image-to-image",
		sourceField: "input_urls",
		parameters: { resolution: "2K" },
	},
	"gpt-image-2-4k": {
		providerModelId: "gpt-image-2-image-to-image",
		sourceField: "input_urls",
		parameters: { resolution: "4K" },
	},
	"gpt-image-2-5-flare-1k": {
		providerModelId: "gpt-image-2-5-flare-image-to-image",
		sourceField: "input_urls",
		parameters: { resolution: "1K", background: "opaque" },
		backgrounds: { auto: "auto", opaque: "opaque", transparent: "transparent" },
	},
	"gpt-image-2-5-flare-2k": {
		providerModelId: "gpt-image-2-5-flare-image-to-image",
		sourceField: "input_urls",
		parameters: { resolution: "2K", background: "opaque" },
		backgrounds: { auto: "auto", opaque: "opaque", transparent: "transparent" },
	},
	"gpt-image-2-5-flare-4k": {
		providerModelId: "gpt-image-2-5-flare-image-to-image",
		sourceField: "input_urls",
		parameters: { resolution: "4K", background: "opaque" },
		backgrounds: { auto: "auto", opaque: "opaque", transparent: "transparent" },
	},
	"gpt-image-2-5-sunburst-1k": {
		providerModelId: "gpt-image-2-5-sunburst-image-to-image",
		sourceField: "input_urls",
		parameters: { resolution: "1K", background: "opaque" },
		backgrounds: { auto: "auto", opaque: "opaque", transparent: "transparent" },
	},
	"gpt-image-2-5-sunburst-2k": {
		providerModelId: "gpt-image-2-5-sunburst-image-to-image",
		sourceField: "input_urls",
		parameters: { resolution: "2K", background: "opaque" },
		backgrounds: { auto: "auto", opaque: "opaque", transparent: "transparent" },
		transparentPromptSuffix:
			"Extract the subject and keep the background transparent. Show an isolated subject with no backdrop, scenery or shadow.",
	},
	"gpt-image-2-5-sunburst-4k": {
		providerModelId: "gpt-image-2-5-sunburst-image-to-image",
		sourceField: "input_urls",
		parameters: { resolution: "4K", background: "opaque" },
		backgrounds: { auto: "auto", opaque: "opaque", transparent: "transparent" },
		transparentPromptSuffix:
			"Extract the subject and keep the background transparent. Show an isolated subject with no backdrop, scenery or shadow.",
	},
	"seedream-4-1k": {
		providerModelId: "bytedance/seedream-v4-edit",
		sourceField: "image_urls",
		parameters: { image_resolution: "1K", max_images: 1, nsfw_checker: true },
		imageSizes: SEEDREAM_4_IMAGE_SIZES,
	},
	"seedream-4-2k": {
		providerModelId: "bytedance/seedream-v4-edit",
		sourceField: "image_urls",
		parameters: { image_resolution: "2K", max_images: 1, nsfw_checker: true },
		imageSizes: SEEDREAM_4_IMAGE_SIZES,
	},
	"seedream-4-4k": {
		providerModelId: "bytedance/seedream-v4-edit",
		sourceField: "image_urls",
		parameters: { image_resolution: "4K", max_images: 1, nsfw_checker: true },
		imageSizes: SEEDREAM_4_IMAGE_SIZES,
	},
	"seedream-4-5-basic-2k": {
		providerModelId: "seedream/4.5-edit",
		sourceField: "image_urls",
		parameters: { quality: "basic", nsfw_checker: true },
	},
	"seedream-4-5-high-4k": {
		providerModelId: "seedream/4.5-edit",
		sourceField: "image_urls",
		parameters: { quality: "high", nsfw_checker: true },
	},
	"seedream-5-lite-basic-2k": {
		providerModelId: "seedream/5-lite-image-to-image",
		sourceField: "image_urls",
		parameters: { quality: "basic", output_format: "png", nsfw_checker: true },
		outputFormats: { png: "png", jpeg: "jpeg" },
	},
	"seedream-5-lite-high-3k": {
		providerModelId: "seedream/5-lite-image-to-image",
		sourceField: "image_urls",
		parameters: { quality: "high", output_format: "png", nsfw_checker: true },
		outputFormats: { png: "png", jpeg: "jpeg" },
	},
	"seedream-5-lite-ultra-4k": {
		providerModelId: "seedream/5-lite-image-to-image",
		sourceField: "image_urls",
		parameters: { quality: "ultra", output_format: "png", nsfw_checker: true },
		outputFormats: { png: "png", jpeg: "jpeg" },
	},
	"seedream-5-pro-basic-1k": {
		providerModelId: "seedream/5-pro-image-to-image",
		sourceField: "image_urls",
		parameters: { quality: "basic", output_format: "png", nsfw_checker: true },
		outputFormats: { png: "png", jpeg: "jpeg" },
	},
	"seedream-5-pro-high-2k": {
		providerModelId: "seedream/5-pro-image-to-image",
		sourceField: "image_urls",
		parameters: { quality: "high", output_format: "png", nsfw_checker: true },
		outputFormats: { png: "png", jpeg: "jpeg" },
	},
} as const satisfies Record<Exclude<ImageSkuKey, typeof MOTION_LAYERS.skuKey>, KieImageRequestSpec>;

function nanoBanana3RequestSpec(resolution: "1K" | "2K" | "4K" | "8K"): KieImageRequestSpec {
	return {
		providerModelId: "nano-banana-3",
		sourceField: "image_input",
		parameters: { resolution, background: "auto", output_format: "jpeg" },
		outputFormats: { png: "png", jpeg: "jpeg" },
		backgrounds: { auto: "auto", transparent: "transparent", opaque: "opaque" },
	};
}

function seedream55RequestSpec(size: "1K" | "1.5K" | "2K"): KieImageRequestSpec {
	return {
		providerModelId: "seedream/5-5-image-to-image",
		sourceField: "image_urls",
		parameters: { size, output_format: "png", background: "auto", nsfw_checker: true },
		textAutoAspectRatio: "1:1",
		outputFormats: { png: "png", jpeg: "jpeg" },
		backgrounds: { auto: "auto", transparent: "transparent", opaque: "opaque" },
	};
}

function minimaxH3RequestSpec(resolution: "1K" | "2K" | "4K"): KieImageRequestSpec {
	return {
		providerModelId: "minimax-h3/image-edit",
		sourceField: "image_urls",
		parameters: {
			resolution,
			expand_prompt: true,
			output_format: resolution === "4K" ? "jpeg" : "png",
		},
		outputFormats: { png: "png", jpeg: "jpeg" },
	};
}

function gptImage26RequestSpec(
	variant: "flare" | "sunburst",
	resolution: "1K" | "2K" | "4K",
): KieImageRequestSpec {
	return {
		providerModelId: `gpt-image-2-6/${variant}-image-to-image`,
		sourceField: "input_urls",
		parameters: {
			resolution,
			quality: variant === "flare" ? "medium" : "high",
			complexity: "high",
			moderation: "auto",
			output_format: "png",
			...(resolution === "1K" ? { background: "opaque" } : {}),
		},
		outputFormats:
			resolution === "1K"
				? { png: "png", jpeg: "jpeg", svg: "svg", gif: "gif" }
				: { png: "png", jpeg: "jpeg" },
		...(resolution === "1K"
			? { backgrounds: { auto: "auto", opaque: "opaque", transparent: "transparent" } }
			: {}),
	};
}

function buildKieVeoRequest(input: ProviderSubmitInput): Record<string, unknown> {
	if (
		"durationSeconds" in input.input &&
		input.input.durationSeconds !== undefined &&
		![4, 6, 8].includes(input.input.durationSeconds)
	) {
		throw new MediaProviderError(
			"MALFORMED_PROVIDER_RESPONSE",
			"Kie Veo duration must be 4, 6, or 8 seconds",
			false,
		);
	}
	return {
		model: input.providerModelId,
		prompt: input.input.prompt,
		...("sourceAsset" in input.input ? { imageUrls: [input.input.sourceAsset.transferUrl] } : {}),
		...("durationSeconds" in input.input ? { duration: input.input.durationSeconds } : {}),
	};
}

function unsupportedKieInput(): MediaProviderError {
	return new MediaProviderError(
		"UNSUPPORTED_INPUT",
		"Kie route input did not match a server-approved model and SKU",
		false,
	);
}

function jobStatus(value: string): ProviderTaskSnapshot["status"] {
	switch (value.toLowerCase()) {
		case "waiting":
		case "queuing":
			return "QUEUED";
		case "generating":
			return "RUNNING";
		case "success":
			return "SUCCEEDED";
		case "fail":
			return "FAILED";
		default:
			return "UNKNOWN";
	}
}

function validLayerUrls(urls: string[]) {
	const unique = new Set<string>();
	for (const address of urls) {
		if (address.length > 4096 || address.trim() !== address) return false;
		let url: URL;
		try {
			url = new URL(address);
		} catch {
			return false;
		}
		if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port)
			return false;
		unique.add(url.href);
	}
	return unique.size === urls.length;
}

function jobResultUrls(value: string | null | undefined): string[] {
	if (!value) return [];
	try {
		const parsed = kieJobResultSchema.safeParse(JSON.parse(value) as unknown);
		if (!parsed.success) throw malformedKieResponse();
		return parsed.data.resultUrls ?? [];
	} catch (error) {
		if (error instanceof MediaProviderError) throw error;
		throw malformedKieResponse();
	}
}

function jobFailureMessage(
	failCode: string | number | null | undefined,
	failMsg: string | null | undefined,
): string | undefined {
	return (
		failMsg?.trim() || (failCode === null || failCode === undefined ? undefined : String(failCode))
	);
}

function jobCostMicros(creditsConsumed: number | null | undefined): number | null {
	if (creditsConsumed === null || creditsConsumed === undefined) return null;
	const cost = creditsConsumed * KIE_CREDIT_COST_MICROS;
	if (!Number.isSafeInteger(cost)) throw malformedKieResponse();
	return cost;
}

function confirmedJobTechnicalFailure(data: {
	failCode?: string | number | null;
	failMsg?: string | null;
}): NormalizedResult["confirmedTechnicalFailure"] {
	const code = String(data.failCode ?? "");
	const message = data.failMsg?.trim() ?? "";
	// Do not turn content rejection (or a safety-check timeout) into a technical refund.
	if (
		/content|policy|nsfw|safety|moderat|prohibit|block|violation|illegal|违规|审核/i.test(
			`${code} ${message}`,
		)
	)
		return undefined;
	// These codes belong to a validated FAILED task, not the HTTP request to retrieve it.
	if (
		["408", "504", "524"].includes(code) ||
		/^(?:generate|generation) task (?:timeout|timed out)[.!]?$/i.test(message)
	)
		return "GENERATION_TIMEOUT";
	if (
		["500", "502", "503"].includes(code) ||
		/^(?:(?:service|server) (?:is )?)?(?:temporarily unavailable|overloaded|internal server error)[.!]?$/i.test(
			message,
		)
	)
		return "GENERATION_SERVICE_UNAVAILABLE";
	return undefined;
}

function statusFromSuccessFlag(value: number): ProviderTaskSnapshot["status"] {
	if (value === 0) return "RUNNING";
	if (value === 1) return "SUCCEEDED";
	if (value === 2 || value === 3) return "FAILED";
	return "UNKNOWN";
}

function legacyStatus(value: string): ProviderTaskSnapshot["status"] {
	const normalized = value.toLowerCase();
	if (["starting", "pending", "queued", "waiting"].includes(normalized)) return "QUEUED";
	if (["processing", "running"].includes(normalized)) return "RUNNING";
	if (["success", "succeeded", "completed"].includes(normalized)) return "SUCCEEDED";
	if (["failed", "error"].includes(normalized)) return "FAILED";
	if (["canceled", "cancelled"].includes(normalized)) return "CANCELED";
	return "UNKNOWN";
}

function providerCodeStatus(code: number): number {
	return code >= 400 && code <= 599 ? code : 500;
}

function malformedKieResponse(): MediaProviderError {
	return new MediaProviderError("MALFORMED_PROVIDER_RESPONSE", "Kie response was malformed", false);
}
