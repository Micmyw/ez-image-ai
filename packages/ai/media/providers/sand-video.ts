import {
	MAGI_VIDEO_KEY,
	videoModelReceiptInputSchema,
	type VideoModelInput,
} from "@repo/config/video-models";
import { SAND_MAGI_MODEL } from "@repo/config/video-sand.server";
import { z } from "zod";

import { fetchJson, type HttpClientOptions } from "./http";
import type { VideoProviderResult, VideoProviderSubmission } from "./video-task";

const endpoint = "https://api.sand.ai/v2/generations";
const taskId = z
	.string()
	.regex(/^[1-9][0-9]{0,18}$/)
	.refine((id) => id.length < 19 || (id.length === 19 && id <= "9223372036854775807"));
const https = z
	.string()
	.max(8192)
	.url()
	.refine((value) => {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password && !value.includes("#");
	});
const rejectionCodes: Record<number, readonly string[]> = {
	400: [
		"invalid_request",
		"invalid_parameter",
		"model_not_supported",
		"content_policy_violation",
		"invalid_image",
		"image_too_large",
		"invalid_image_url",
		"image_unavailable",
		"invalid_media_url",
		"media_unavailable",
		"insufficient_credits",
	],
	401: ["invalid_api_key"],
	403: ["organization_banned", "permission_denied"],
	404: ["asset_not_found"],
	413: ["payload_too_large"],
	422: ["invalid_parameter"],
	429: ["rate_limit_exceeded"],
};
const requestError = z
	.object({
		code: z.string(),
		message: z.string(),
		details: z.record(z.string(), z.string()).optional(),
	})
	.strict();
const generation = z.object({
	id: taskId,
	status: z.enum(["queued", "processing", "succeeded", "failed", "canceled"]),
	error: z.object({ code: z.string(), message: z.string() }).nullable(),
	createdAt: z.iso.datetime(),
	safetyIdentifier: z.null(),
	output: z
		.object({
			videoUrl: https.nullable(),
			urlExpiresAt: z.iso.datetime().nullable(),
			duration: z.number().int().nullable(),
			aspectRatio: z.string().nullable(),
			resolution: z.string().nullable(),
		})
		.nullable(),
});

export function buildSandVideoRequest(value: VideoModelInput, imageUrl?: string) {
	const input = videoModelReceiptInputSchema.parse(value);
	if (
		input.productKey !== MAGI_VIDEO_KEY ||
		(input.mode === "image-to-video") !== (imageUrl !== undefined)
	)
		throw new Error("VIDEO_MODEL_CONTRACT_UNAVAILABLE");
	if (imageUrl !== undefined && !https.safeParse(imageUrl).success)
		throw new Error("VIDEO_INPUT_NOT_AVAILABLE");
	return {
		model: SAND_MAGI_MODEL,
		parts: [
			{ type: "text", text: input.prompt },
			...(imageUrl ? [{ type: "reference_image", image: { url: imageUrl } }] : []),
		],
		duration: input.duration,
		aspectRatio: input.aspectRatio,
		resolution: input.resolution,
		generateAudio: input.sound,
		enhancePrompt: false,
	};
}

type ExpectedVideo = Pick<VideoModelInput, "duration" | "resolution" | "aspectRatio">;

/** Only refresh the signed download of the existing generation. Never create another job. */
export async function refreshSandVideoOutput(input: {
	taskId: string;
	expected: ExpectedVideo;
	apiKey: string;
	outputAllowedHosts: readonly string[];
}) {
	const result = await new SandVideoAdapter({
		apiKey: input.apiKey,
		outputAllowedHosts: input.outputAllowedHosts,
	}).retrieve(input.taskId, input.expected);
	if (result.status !== "SUCCEEDED") throw new Error("VIDEO_PROVIDER_INVALID_RESPONSE");
	return result.outputUrl;
}
const uncertain = {
	status: "UNCERTAIN",
	reasonCode: "VIDEO_PROVIDER_SUBMISSION_UNCERTAIN",
} as const;

/** Sand v2 has no callback or POST idempotency. Keep int64 task identities as strings throughout. */
export class SandVideoAdapter {
	constructor(
		private readonly options: HttpClientOptions & {
			apiKey: string;
			outputAllowedHosts: readonly string[];
			now?: () => Date;
		},
	) {}

	private request(url: string, method: "GET" | "POST", body?: string) {
		return fetchJson(
			url,
			{
				method,
				body,
				redirect: "manual",
				headers: {
					Authorization: `Bearer ${this.options.apiKey.trim()}`,
					"Content-Type": "application/json",
				},
			},
			{ ...this.options, maxResponseBytes: 64 * 1024 },
		);
	}

	async submit(
		request: ReturnType<typeof buildSandVideoRequest>,
	): Promise<VideoProviderSubmission> {
		if (!this.options.apiKey.trim() || !this.options.outputAllowedHosts.length)
			return { status: "DEFINITELY_REJECTED", reasonCode: "VIDEO_PROVIDER_CONFIGURATION_ERROR" };
		try {
			const response = await this.request(endpoint, "POST", JSON.stringify(request));
			if (response.status === 202) {
				const accepted = z.object({ id: taskId }).strict().safeParse(response.data);
				if (accepted.success) return { status: "ACCEPTED", providerTaskId: accepted.data.id };
			}
			const error = requestError.safeParse(response.data);
			if (!error.success) return uncertain;
			const id = error.data.details?.generation_id;
			if (id !== undefined)
				return taskId.safeParse(id).success
					? { status: "ACCEPTED", providerTaskId: id }
					: uncertain;
			if (rejectionCodes[response.status]?.includes(error.data.code))
				return {
					status: "DEFINITELY_REJECTED",
					reasonCode: `VIDEO_PROVIDER_REJECTED_${response.status}`,
				};
			return uncertain;
		} catch {
			return uncertain;
		}
	}

	async retrieve(id: string, expected: ExpectedVideo): Promise<VideoProviderResult> {
		if (!this.options.apiKey.trim()) throw new Error("VIDEO_PROVIDER_CONFIGURATION_ERROR");
		if (!taskId.safeParse(id).success) throw new Error("VIDEO_PROVIDER_TASK_INVALID");
		const response = await this.request(`${endpoint}/${id}`, "GET");
		const result = generation.safeParse(response.data);
		if (response.status !== 200 || !result.success || result.data.id !== id)
			throw new Error("VIDEO_PROVIDER_INVALID_RESPONSE");
		const { status, output, error } = result.data;
		if (status === "failed" || status === "canceled") {
			if (output !== null || (status === "failed" && !error))
				throw new Error("VIDEO_PROVIDER_INVALID_RESPONSE");
			return {
				status: "FAILED",
				reasonCode: "VIDEO_PROVIDER_GENERATION_FAILED",
				providerCostMicros: null,
				providerCreditsConsumed: null,
			};
		}
		if (status !== "succeeded") return { status: "PENDING" };
		if (
			error ||
			!output?.videoUrl ||
			!output.urlExpiresAt ||
			Date.parse(output.urlExpiresAt) <= (this.options.now?.() ?? new Date()).getTime() ||
			(output.duration !== null && output.duration !== expected.duration) ||
			(output.aspectRatio !== null && output.aspectRatio !== expected.aspectRatio) ||
			(output.resolution !== null && output.resolution !== expected.resolution)
		)
			throw new Error("VIDEO_PROVIDER_INVALID_RESPONSE");
		const url = new URL(output.videoUrl);
		if (url.port || !this.options.outputAllowedHosts.includes(url.hostname))
			throw new Error("VIDEO_PROVIDER_OUTPUT_HOST_INVALID");
		return {
			status: "SUCCEEDED",
			outputUrl: output.videoUrl,
			outputUrlExpiresAt: output.urlExpiresAt,
			providerCostMicros: null,
			providerCreditsConsumed: null,
			providerCompletedAt: null,
		};
	}
}
