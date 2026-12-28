import { HUNGRY_CAT_PROMPT } from "@repo/config/hungry-cat.server";
import {
	getVideoModel,
	MAGI_VIDEO_KEY,
	videoModelReceiptInputSchema,
	videoVeoTierSchema,
	VIDEO_VEO_TIER_CONTRACT_VERSION,
	type VideoModelInput,
	type VideoMode,
	type VideoVeoTier,
} from "@repo/config/video-models";
import { z } from "zod";

import { fetchJson, type HttpClientOptions } from "./http";
import { buildKieVeoFastRequest, KieVeoFastAdapter } from "./kie-veo-fast";
import {
	KieVideoV1Adapter,
	type KieVideoV1Result,
	type KieVideoV1Submission,
} from "./kie-video-v1";

export type KieVideoModelInput = VideoModelInput & {
	callbackUrl: string;
	imageUrl?: string;
	templateFixedLens?: true;
};
export type KieVideoResultContext = {
	resolution: string;
	veoTier?: VideoVeoTier;
	modelContractVersion: string;
};
const veoModels = { lite: "veo3_lite", fast: "veo3_fast", quality: "veo3" } as const;
const httpsUrl = z
	.string()
	.url()
	.max(4096)
	.refine((value) => {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password && !url.hash;
	});
const taskIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);

export function resolveKieVideoModelId(
	productKey: string,
	mode: VideoMode,
	hungryCat?: VideoModelInput["hungryCat"],
): string {
	const entry = getVideoModel(productKey);
	if (entry?.status !== "implemented" || !entry.modes.includes(mode))
		throw new Error("VIDEO_MODEL_CONTRACT_UNAVAILABLE");
	switch (productKey) {
		case "video-happywan":
			return "happywan/video";
		case "video-happywan-prime":
			return "happywan/video-prime";
		case "video-kling-2-6-v1":
			return `kling-2.6/${mode}`;
		case "video-kling-3":
			return "kling-3.0/video";
		case "video-kling-3-turbo":
			return `kling/v3-turbo-${mode}`;
		case "video-minimax-h3":
			return hungryCat ? "minimax-h3/reference-to-video" : `minimax-h3/${mode}`;
		case "video-seedance-1-pro-fast":
			return "bytedance/v1-pro-fast-image-to-video";
		case "video-seedance-1-5-pro":
			return "bytedance/seedance-1.5-pro";
		case "video-seedance-2":
		case "video-seedance-2-6":
		case "video-seedance-2-5":
		case "video-seedance-2-mini":
		case "video-seedance-2-fast":
			return `bytedance/${productKey.slice("video-".length)}`;
		case "video-gemini-omni-flash":
			return "google/gemini-omni-flash-1-1";
		case "video-veo-3-1":
			return "veo-3-1";
		case "video-veo-3-1-fast":
			return "veo3_fast";
		default:
			throw new Error("VIDEO_MODEL_CONTRACT_UNAVAILABLE");
	}
}

/** Server-only mapping. A competitor label never selects a provider route. */
export function buildKieVideoModelRequest(value: KieVideoModelInput) {
	const { callbackUrl, imageUrl, templateFixedLens, ...publicInput } = value;
	// This server adapter receives frozen admitted jobs, including historical ratios.
	// New requests are restricted by the quote and admission validators before payment.
	const input = videoModelReceiptInputSchema.parse(publicInput);
	if (
		templateFixedLens !== undefined &&
		(templateFixedLens !== true ||
			input.productKey !== "video-seedance-1-5-pro" ||
			input.mode !== "image-to-video")
	)
		throw new Error("VIDEO_TEMPLATE_FIXED_LENS_UNSUPPORTED");
	httpsUrl.parse(callbackUrl);
	if (input.mode === "image-to-video") httpsUrl.parse(imageUrl);
	else if (imageUrl !== undefined) throw new Error("VIDEO_INPUT_ASSET_MODE_MISMATCH");
	if (input.productKey === "video-veo-3-1-fast") return buildKieVeoFastRequest(value);
	if (input.hungryCat && input.prompt !== HUNGRY_CAT_PROMPT)
		throw new Error("VIDEO_MODEL_CONTRACT_UNAVAILABLE");
	const model = resolveKieVideoModelId(input.productKey, input.mode, input.hungryCat);
	let parameters: Record<string, unknown> = { prompt: input.prompt };
	const image = input.mode === "image-to-video";
	switch (input.productKey) {
		case "video-happywan":
		case "video-happywan-prime":
			parameters = {
				...parameters,
				duration: input.duration,
				resolution: input.resolution.toUpperCase(),
				aspect_ratio: input.aspectRatio,
				audio: input.sound,
				output_format: "mp4",
				nsfw_checker: true,
				// A portrait supplies the guest's identity. Ordinary jobs still animate the opening frame.
				...(input.frontRow
					? { reference_image_urls: [imageUrl], reference_task_type: "reference" }
					: image
						? { first_frame_url: imageUrl }
						: {}),
			};
			break;
		case "video-kling-2-6-v1":
			parameters = {
				...parameters,
				duration: String(input.duration),
				sound: input.sound,
				...(image ? { image_urls: [imageUrl] } : { aspect_ratio: input.aspectRatio }),
			};
			break;
		case "video-kling-3":
			parameters = {
				...parameters,
				duration: String(input.duration),
				sound: input.sound,
				mode: { "720p": "std", "1080p": "pro", "4k": "4K" }[input.resolution],
				multi_shots: false,
				...(input.aspectRatio !== "source" ? { aspect_ratio: input.aspectRatio } : {}),
				...(image ? { image_urls: [imageUrl] } : {}),
			};
			break;
		case "video-kling-3-turbo":
			parameters = {
				...parameters,
				duration: String(input.duration),
				resolution: input.resolution,
				...(image ? { image_urls: [imageUrl] } : { aspect_ratio: input.aspectRatio }),
			};
			break;
		case "video-minimax-h3":
			parameters = {
				...parameters,
				duration: input.duration,
				resolution: input.resolution === "768p" ? "768P" : "2K",
				...(input.hungryCat
					? { reference_image_urls: [imageUrl], aspect_ratio: input.aspectRatio }
					: image
						? { first_frame_url: imageUrl }
						: { aspect_ratio: input.aspectRatio }),
			};
			break;
		case "video-seedance-1-pro-fast":
			parameters = {
				...parameters,
				image_url: imageUrl,
				duration: String(input.duration),
				resolution: input.resolution,
				nsfw_checker: true,
			};
			break;
		case "video-seedance-1-5-pro":
			parameters = {
				...parameters,
				duration: input.duration,
				resolution: input.resolution,
				aspect_ratio: input.aspectRatio,
				generate_audio: input.sound,
				fixed_lens: templateFixedLens === true,
				nsfw_checker: true,
				...(image ? { input_urls: [imageUrl] } : {}),
			};
			break;
		case "video-seedance-2":
		case "video-seedance-2-6":
		case "video-seedance-2-5":
		case "video-seedance-2-mini":
		case "video-seedance-2-fast":
			parameters = {
				...parameters,
				duration: input.duration,
				resolution: input.resolution,
				aspect_ratio: input.aspectRatio,
				generate_audio: input.sound,
				nsfw_checker: true,
				web_search: false,
				...(input.productKey === "video-seedance-2-5" || input.productKey === "video-seedance-2-6"
					? { output_format: "mp4" }
					: {}),
				...(image ? { first_frame_url: imageUrl } : {}),
			};
			break;
		case "video-gemini-omni-flash":
			parameters = {
				...parameters,
				duration: String(input.duration),
				resolution: input.resolution,
				aspect_ratio: input.aspectRatio,
				...(image ? { first_frame_url: imageUrl } : {}),
			};
			break;
		case "video-veo-3-1":
			parameters = {
				...parameters,
				...(input.veoTier !== undefined ? { model: veoModels[input.veoTier] } : {}),
				duration: input.duration,
				resolution: input.resolution,
				aspect_ratio: input.aspectRatio === "source" ? "Auto" : input.aspectRatio,
				enable_translation: false,
				generation_type: image ? "FIRST_AND_LAST_FRAMES_2_VIDEO" : "TEXT_2_VIDEO",
				...(image ? { image_urls: [imageUrl] } : {}),
			};
			break;
		default:
			throw new Error("VIDEO_MODEL_CONTRACT_UNAVAILABLE");
	}
	return { model, callBackUrl: callbackUrl, input: parameters };
}

/** Exactly one documented create request. Uncertain acceptance never retries or changes routes. */
export class KieVideoModelsAdapter {
	constructor(private readonly options: HttpClientOptions & { apiKey: string }) {}
	async submit(value: KieVideoModelInput): Promise<KieVideoV1Submission> {
		if (value.productKey === "video-veo-3-1-fast")
			return new KieVeoFastAdapter(this.options).submit(value);
		const body = buildKieVideoModelRequest(value);
		if (!this.options.apiKey.trim())
			return { status: "DEFINITELY_REJECTED", reasonCode: "VIDEO_PROVIDER_CONFIGURATION_ERROR" };
		try {
			const response = await fetchJson(
				"https://api.kie.ai/api/v1/jobs/createTask",
				{
					method: "POST",
					redirect: "manual",
					headers: this.headers(),
					body: JSON.stringify(body),
				},
				{ ...this.options, maxResponseBytes: 64 * 1024 },
			);
			const envelope = z
				.object({ code: z.number(), data: z.unknown().nullish() })
				.safeParse(response.data);
			if (response.ok && envelope.success && envelope.data.code === 200) {
				const accepted = z.object({ taskId: taskIdSchema }).safeParse(envelope.data.data);
				if (accepted.success) return { status: "ACCEPTED", providerTaskId: accepted.data.taskId };
			}
			const code = response.ok && envelope.success ? envelope.data.code : response.status;
			if ([400, 401, 402, 403, 404, 422].includes(code))
				return { status: "DEFINITELY_REJECTED", reasonCode: `VIDEO_PROVIDER_REJECTED_${code}` };
			return { status: "UNCERTAIN", reasonCode: "VIDEO_PROVIDER_SUBMISSION_UNCERTAIN" };
		} catch {
			return { status: "UNCERTAIN", reasonCode: "VIDEO_PROVIDER_SUBMISSION_UNCERTAIN" };
		}
	}
	/** Caller binds the product to the frozen request/attempt; callback fields never select a route. */
	async retrieve(
		providerTaskId: string,
		productKey?: string,
		context?: KieVideoResultContext,
	): Promise<KieVideoV1Result> {
		if (
			productKey &&
			(productKey === MAGI_VIDEO_KEY || getVideoModel(productKey)?.status !== "implemented")
		)
			throw new Error("VIDEO_MODEL_CONTRACT_UNAVAILABLE");
		if (context?.veoTier !== undefined) {
			// A frozen known contract remains readable when the live catalog changes.
			if (
				productKey !== "video-veo-3-1" ||
				context.modelContractVersion !== VIDEO_VEO_TIER_CONTRACT_VERSION ||
				!videoVeoTierSchema.safeParse(context.veoTier).success ||
				!["720p", "1080p", "4k"].includes(context.resolution)
			)
				throw new Error("VIDEO_MODEL_CONTRACT_UNAVAILABLE");
			return new KieVideoV1Adapter(this.options).retrieveVeo(providerTaskId, {
				resolution: context.resolution,
				model: veoModels[context.veoTier],
			});
		}
		if (productKey === "video-veo-3-1-fast")
			return new KieVeoFastAdapter(this.options).retrieve(providerTaskId);
		return new KieVideoV1Adapter(this.options).retrieve(providerTaskId);
	}
	private headers() {
		return { Authorization: `Bearer ${this.options.apiKey}`, "Content-Type": "application/json" };
	}
}
