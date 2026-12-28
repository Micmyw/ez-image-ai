import {
	buildKieVideoModelRequest,
	type KieVideoModelInput,
} from "@repo/ai/media/providers/kie-video-models";
import { buildKieVideoV1Request } from "@repo/ai/media/providers/kie-video-v1";
import {
	FRONT_ROW_CONTRACT_VERSION,
	FRONT_ROW_SELECTION,
	frontRowPrompt,
} from "@repo/config/front-row";
import { HUNGRY_CAT_SELECTION } from "@repo/config/hungry-cat";
import { HUNGRY_CAT_CONTRACT, HUNGRY_CAT_PROMPT } from "@repo/config/hungry-cat.server";
import {
	HAPPYWAN_MODEL_CONTRACT_VERSION,
	SEEDANCE_26_VIDEO_KEY,
	SEEDANCE_26_MODEL_CONTRACT_VERSION,
	HAPPYWAN_VIDEO_KEYS,
	isHappyWanVideo,
	MAGI_MODEL_CONTRACT_VERSION,
	MAGI_VIDEO_KEY,
	getVideoModelOptions,
} from "@repo/config/video-models";
import { createVideoTextSafetyProfile } from "@repo/config/video-text-safety";
import { VIDEO_V1_RULE_VERSION } from "@repo/config/video-v1";
import { describe, expect, it, vi } from "vitest";

import { verifySeeapiVideoInputCallbackUrl } from "./seeapi-callback-url";
import {
	confirmVideoProviderResult,
	reviewVideoInput,
	submitVideoAttempt,
	type VideoSubmissionDependencies,
} from "./submission";

vi.mock("@repo/database/video-v1-execution", () => ({}));
vi.mock("@repo/database/video-template-execution", () => ({
	getVideoEffectiveInputSnapshot: vi.fn(() => {
		throw new Error("UNEXPECTED_TEMPLATE_INPUT");
	}),
}));
vi.mock("@repo/database", () => ({ getActiveRuntimeConfigOverrides: vi.fn(async () => []) }));
vi.mock("@repo/database/client", () => ({ db: {} }));
vi.mock("@repo/storage", () => ({ createSignedReadUrl: vi.fn() }));

function fixture(mode: "text-to-video" | "image-to-video" = "text-to-video", deferredClaims = 0) {
	const now = new Date("2026-10-04T00:00:00Z");
	const attempt: {
		id: string;
		providerTaskId: string | null;
		providerModelId: string;
		status: string;
	}[] = [];
	const stageData: Record<string, unknown> = {};
	const job = {
		id: "job-1",
		status: "QUEUED",
		createdAt: now,
		failureCode: null,
		inputSnapshot: {
			textSafetyProfile: createVideoTextSafetyProfile(),
			mode,
			prompt: "A red balloon",
			duration: 5,
			sound: false,
			aspectRatio: "16:9",
			requestFingerprint: "fingerprint",
			inputIdentity:
				mode === "image-to-video"
					? { objectKey: "sealed/input", checksum: "sha256", assetId: "input-1" }
					: null,
		},
		attempts: attempt,
		videoExecution: {
			stage: "QUEUED",
			inputReviewStartedAt: null,
			providerSubmitStartedAt: now,
			stageData,
		},
	};
	const store = {
		getVideoExecutionContext: vi.fn(async () => job),
		getVideoInputReviewContext: vi.fn(async () => job),
		assertVideoInputIdentity: vi.fn(),
		recordVideoInputReview: vi.fn(async (_jobId: string, patch: Record<string, unknown>) => {
			stageData.inputReview = {
				...((stageData.inputReview as Record<string, unknown>) ?? {}),
				...patch,
			};
		}),
		claimVideoImageReview: vi.fn(async (_jobId: string, metadata?: Record<string, unknown>) => {
			stageData.inputReview = {
				...((stageData.inputReview as Record<string, unknown>) ?? {}),
				...metadata,
				imageSubmissionUncertain: true,
			};
			return true;
		}),
		claimVideoProviderSubmission: vi.fn(async (input: { providerModelId: string }) => {
			if (attempt[0]) return { claimed: false, attempt: attempt[0] };
			if (deferredClaims-- > 0) return { deferred: true, retryAfterMs: 5000 };
			attempt.push({
				id: "attempt-1",
				providerTaskId: null,
				status: "SUBMISSION_UNCERTAIN",
				providerModelId: input.providerModelId,
			});
			return { claimed: true, attempt: attempt[0] };
		}),
		recordVideoSubmissionAccepted: vi.fn(
			async (_jobId: string, _attemptId: string, taskId: string) => {
				attempt[0]!.providerTaskId = taskId;
			},
		),
		markVideoSubmissionUncertain: vi.fn(async () => undefined),
		failVideoExecution: vi.fn(async () => true),
		recordVideoProviderSuccess: vi.fn(async () => undefined),
		consumeVideoProviderEvents: vi.fn(async () => undefined),
	};
	const allow = {
		decision: "ALLOW" as const,
		reasonCode: "SAFE",
		ruleVersion: VIDEO_V1_RULE_VERSION,
	};
	const provider = {
		submit: vi.fn<VideoSubmissionDependencies["provider"]["submit"]>(async () => ({
			status: "ACCEPTED" as const,
			providerTaskId: "task-1",
		})),
		retrieve: vi.fn<VideoSubmissionDependencies["provider"]["retrieve"]>(async () => ({
			status: "PENDING" as const,
		})),
	};
	const safety = {
		moderateText: vi.fn(async () => allow),
		moderateImage: vi.fn(async () => allow),
		submitVideo: vi.fn(),
		retrieveVideo: vi.fn(),
	};
	const textAllow = {
		decision: "ALLOW" as const,
		reasonCode: "WAFFO_PROMPT_ALLOWED",
		ruleVersion: createVideoTextSafetyProfile().ruleVersion,
		evidence: {
			requestId: "waffo-request-1",
			models: ["waffo-prompt-sift"],
			operations: 1,
			scores: {},
			waffo: {
				requestId: "waffo-request-1",
				action: "allow" as const,
				semanticStatus: "scored",
				matchedCategories: [],
			},
		},
	};
	const moderateText = vi.fn(async () => textAllow);
	const deps = {
		store,
		provider,
		safety,
		moderateText,
		signRead: vi.fn(async () => "https://private.example/sealed-input"),
		now: () => now,
		env: {
			KIE_API_KEY: "test-only",
			KIE_WEBHOOK_SECRET: "test-only-secret",
			VIDEO_V1_CALLBACK_BASE_URL: "https://example.test",
		},
	} as unknown as VideoSubmissionDependencies;
	return { deps, job, store, provider, safety, allow, textAllow, moderateText, attempt };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: Error) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

describe("versioned Kie video dispatch", () => {
	const cat = {
		...HUNGRY_CAT_SELECTION,
		resolution: "2k",
		prompt: HUNGRY_CAT_PROMPT,
		modelContractVersion: HUNGRY_CAT_CONTRACT,
		inputAssetId: "input-1",
	};
	it("submits the cat once and retrieves only the reference task", async () => {
		const f = fixture("image-to-video");
		Object.assign(f.job.inputSnapshot, cat);
		await submitVideoAttempt(f.job.id, f.deps);
		await submitVideoAttempt(f.job.id, f.deps);
		expect(f.provider.submit).toHaveBeenCalledTimes(1);
		const attempt = f.attempt[0]!;
		expect(attempt.providerModelId).toBe("minimax-h3/reference-to-video");
		Object.assign(attempt, { provider: "sand" });
		await expect(confirmVideoProviderResult(f.job.id, f.deps)).rejects.toThrow(
			"VIDEO_PROVIDER_MODEL_IDENTITY_MISMATCH",
		);
		Object.assign(attempt, { provider: "kie", providerModelId: "minimax-h3/image-to-video" });
		await expect(confirmVideoProviderResult(f.job.id, f.deps)).rejects.toThrow(
			"VIDEO_PROVIDER_MODEL_IDENTITY_MISMATCH",
		);
		expect(f.provider.retrieve).not.toHaveBeenCalled();
		attempt.providerModelId = "minimax-h3/reference-to-video";
		expect(await confirmVideoProviderResult(f.job.id, f.deps)).toMatchObject({ status: "PENDING" });
		expect(f.provider.retrieve).toHaveBeenCalledExactlyOnceWith("task-1", "video-minimax-h3");
	});
	it.each([
		{ prompt: "another script" },
		{ modelContractVersion: "other" },
		{ hungryCat: undefined },
		{ aspectRatio: "source" },
		{ inputAssetId: "another" },
		{ resolution: "1080p" },
		{ inputIdentity: null },
		{ requestKind: "template-video" },
		{ sound: false },
	])("holds an inconsistent cat receipt %j before signing", async (patch) => {
		const f = fixture("image-to-video");
		Object.assign(f.job.inputSnapshot, cat, patch);
		await expect(submitVideoAttempt(f.job.id, f.deps)).rejects.toThrow(
			"VIDEO_MODEL_CONTRACT_UNAVAILABLE",
		);
		expect(f.deps.signRead).not.toHaveBeenCalled();
		expect(f.store.claimVideoProviderSubmission).not.toHaveBeenCalled();
	});
	it("dispatches the approved portrait as the only signed subject reference, once", async () => {
		const f = fixture("image-to-video");
		Object.assign(f.job.inputSnapshot, FRONT_ROW_SELECTION, {
			frontRow: "couture-v1",
			prompt: frontRowPrompt("couture-v1", false),
			modelContractVersion: FRONT_ROW_CONTRACT_VERSION,
			inputAssetId: "input-1",
		});
		const overrides: Partial<VideoSubmissionDependencies> = { ...f.deps };
		delete overrides.provider;
		const send = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ code: 200, data: { taskId: "front-row-task" } })),
			);
		try {
			await submitVideoAttempt(f.job.id, overrides);
			await submitVideoAttempt(f.job.id, overrides);
			expect(send).toHaveBeenCalledTimes(1);
			const body = send.mock.calls[0]![1]?.body;
			if (typeof body !== "string") throw new Error("Expected a JSON task request");
			const payload = JSON.parse(body);
			expect(payload).toMatchObject({
				model: "happywan/video",
				input: {
					duration: 8,
					resolution: "720P",
					audio: false,
					aspect_ratio: "9:16",
					reference_image_urls: ["https://private.example/sealed-input"],
					reference_task_type: "reference",
					nsfw_checker: true,
				},
			});
			expect(payload.input).not.toHaveProperty("first_frame_url");
			expect(JSON.stringify(f.job.inputSnapshot)).not.toContain("https://");
			expect(f.attempt[0]?.providerTaskId).toBe("front-row-task");
		} finally {
			send.mockRestore();
		}
	});
	it.each([
		{ modelContractVersion: HAPPYWAN_MODEL_CONTRACT_VERSION },
		{ frontRow: undefined },
		{ prompt: "another shot" },
		{ duration: 6 },
		{ productKey: "video-happywan-prime" },
		{ inputAssetId: "other" },
		{ inputIdentity: undefined },
	])("rejects mismatched front row snapshot %j before signing or sending", async (patch) => {
		const f = fixture("image-to-video");
		Object.assign(
			f.job.inputSnapshot,
			FRONT_ROW_SELECTION,
			{
				frontRow: "original-v1",
				prompt: frontRowPrompt("original-v1", false),
				modelContractVersion: FRONT_ROW_CONTRACT_VERSION,
				inputAssetId: "input-1",
			},
			patch,
		);
		await expect(submitVideoAttempt(f.job.id, f.deps)).rejects.toThrow(
			"VIDEO_MODEL_CONTRACT_UNAVAILABLE",
		);
		expect(f.deps.signRead).not.toHaveBeenCalled();
		expect(f.store.claimVideoProviderSubmission).not.toHaveBeenCalled();
	});
	it.each([
		[SEEDANCE_26_VIDEO_KEY, "bytedance/seedance-2-6", "bytedance/seedance-2-5"],
		["video-happywan", "happywan/video", "happywan/video-prime"],
		["video-happywan-prime", "happywan/video-prime", "happywan/video"],
	] as const)(
		"only retrieves the frozen %s task from its original Kie model",
		async (productKey, model, other) => {
			const f = fixture();
			Object.assign(f.job.inputSnapshot, {
				productKey,
				resolution: "720p",
				modelContractVersion:
					productKey === SEEDANCE_26_VIDEO_KEY
						? SEEDANCE_26_MODEL_CONTRACT_VERSION
						: HAPPYWAN_MODEL_CONTRACT_VERSION,
			});
			await submitVideoAttempt(f.job.id, f.deps);
			const attempt = f.attempt[0]!;
			expect(attempt.providerModelId).toBe(model);
			Object.assign(attempt, { provider: "sand" });
			await expect(confirmVideoProviderResult(f.job.id, f.deps)).rejects.toThrow(
				"VIDEO_PROVIDER_MODEL_IDENTITY_MISMATCH",
			);
			Object.assign(attempt, { provider: "kie", providerModelId: other });
			await expect(confirmVideoProviderResult(f.job.id, f.deps)).rejects.toThrow(
				"VIDEO_PROVIDER_MODEL_IDENTITY_MISMATCH",
			);
			expect(f.provider.retrieve).not.toHaveBeenCalled();
			attempt.providerModelId = model;
			expect(await confirmVideoProviderResult(f.job.id, f.deps)).toMatchObject({
				status: "PENDING",
			});
			expect(f.provider.retrieve).toHaveBeenCalledExactlyOnceWith("task-1", productKey);
		},
	);
	it.each([...HAPPYWAN_VIDEO_KEYS, SEEDANCE_26_VIDEO_KEY])(
		"rejects mismatched %s orders before signing or attempting submission",
		async (productKey) => {
			const f = fixture("image-to-video");
			Object.assign(f.job.inputSnapshot, {
				productKey,
				resolution: "720p",
				inputAssetId: "input-1",
				modelContractVersion: "legacy",
			});
			await expect(submitVideoAttempt(f.job.id, f.deps)).rejects.toThrow(
				"VIDEO_MODEL_CONTRACT_UNAVAILABLE",
			);
			expect(f.deps.signRead).not.toHaveBeenCalled();
			expect(f.store.claimVideoProviderSubmission).not.toHaveBeenCalled();
		},
	);
});

describe("native MAGI-2 dispatch", () => {
	function magi() {
		const f = fixture("image-to-video");
		Object.assign(f.job.inputSnapshot, {
			productKey: MAGI_VIDEO_KEY,
			modelContractVersion: MAGI_MODEL_CONTRACT_VERSION,
			resolution: "1080p",
			inputAssetId: "input-1",
		});
		const sandProvider = {
			submit: vi.fn<VideoSubmissionDependencies["sandProvider"]["submit"]>(async () => ({
				status: "ACCEPTED",
				providerTaskId: "987654321",
			})),
			retrieve: vi.fn<VideoSubmissionDependencies["sandProvider"]["retrieve"]>(async () => ({
				status: "PENDING",
			})),
		};
		return { ...f, sandProvider, deps: { ...f.deps, env: {}, sandProvider } };
	}
	it("signs the sealed asset, submits once, polls without Kie callbacks and reuses the receipt", async () => {
		const f = magi();
		expect(await submitVideoAttempt(f.job.id, f.deps)).toMatchObject({
			status: "ACCEPTED",
			providerTaskId: "987654321",
		});
		expect(f.sandProvider.submit).toHaveBeenCalledWith({
			model: "magi-2",
			parts: [
				{ type: "text", text: "A red balloon" },
				{ type: "reference_image", image: { url: "https://private.example/sealed-input" } },
			],
			duration: 5,
			aspectRatio: "16:9",
			resolution: "1080p",
			generateAudio: false,
			enhancePrompt: false,
		});
		expect(f.store.claimVideoProviderSubmission).toHaveBeenCalledWith(
			expect.objectContaining({ providerModelId: "magi-2" }),
		);
		expect(await submitVideoAttempt(f.job.id, f.deps)).toMatchObject({ status: "ACCEPTED" });
		expect(f.sandProvider.submit).toHaveBeenCalledOnce();
		await expect(confirmVideoProviderResult(f.job.id, f.deps)).rejects.toThrow(
			"VIDEO_PROVIDER_MODEL_IDENTITY_MISMATCH",
		);
		Object.assign(f.attempt[0]!, { provider: "sand" });
		expect(await confirmVideoProviderResult(f.job.id, f.deps)).toMatchObject({
			status: "PENDING",
			retryAfterSeconds: 30,
		});
		expect(f.sandProvider.retrieve).toHaveBeenCalledWith("987654321", f.job.inputSnapshot);
		const outputUrlExpiresAt = new Date(Date.now() + 3600_000).toISOString();
		f.sandProvider.retrieve.mockResolvedValueOnce({
			status: "SUCCEEDED",
			outputUrl: "https://output.example.test/movie.mp4",
			outputUrlExpiresAt,
			providerCompletedAt: null,
			providerCostMicros: null,
			providerCreditsConsumed: null,
		});
		expect(await confirmVideoProviderResult(f.job.id, f.deps)).toMatchObject({
			status: "SUCCEEDED",
		});
		expect(f.store.recordVideoProviderSuccess).toHaveBeenCalledWith(
			expect.objectContaining({ providerTaskId: "987654321", outputUrlExpiresAt }),
		);
		expect(f.provider.submit).not.toHaveBeenCalled();
		expect(f.provider.retrieve).not.toHaveBeenCalled();
		expect(f.store.consumeVideoProviderEvents).not.toHaveBeenCalled();
	});
	it("keeps the existing attempt on a lost response and never reroutes it", async () => {
		const f = magi();
		f.sandProvider.submit.mockRejectedValueOnce(new Error("timeout"));
		for (let i = 0; i < 2; i++)
			expect(await submitVideoAttempt(f.job.id, f.deps)).toMatchObject({ status: "UNCERTAIN" });
		expect(f.sandProvider.submit).toHaveBeenCalledOnce();
		expect(f.provider.submit).not.toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it("does not claim an order with a mismatched contract", async () => {
		const f = magi();
		Object.assign(f.job.inputSnapshot, { modelContractVersion: "legacy" });
		await expect(submitVideoAttempt(f.job.id, f.deps)).rejects.toThrow(
			"VIDEO_MODEL_CONTRACT_UNAVAILABLE",
		);
		expect(f.store.claimVideoProviderSubmission).not.toHaveBeenCalled();
	});
});

describe("video V1 paid submission fence", () => {
	it("prepares image review bytes before claiming a SeeAPI 2.0 submission", async () => {
		const f = fixture("image-to-video");
		f.deps.safety.imageInputProfile = "seeapi-nsfw-filter-2";
		const submitImage = vi.fn();
		f.deps.safety.submitImage = submitImage;
		f.deps.safety.retrieveImage = vi.fn();
		f.deps.prepareImageModeration = vi.fn(async () => {
			throw new Error("preparation failed");
		});
		await expect(reviewVideoInput("job-1", f.deps)).rejects.toThrow("preparation failed");
		expect(f.store.claimVideoImageReview).not.toHaveBeenCalled();
		expect(submitImage).not.toHaveBeenCalled();
	});
	it("does not renew an expired visual approval with only a fresh text review", async () => {
		const f = fixture("image-to-video");
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		const review = f.job.videoExecution.stageData.inputReview as Record<string, unknown>;
		const originalDeadline = review.validUntil;
		f.deps.now = () => new Date("2026-10-04T01:00:01Z");
		f.moderateText.mockClear();
		f.safety.moderateImage.mockClear();
		f.store.recordVideoInputReview.mockClear();
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({
			status: "ERROR",
			reasonCode: "VIDEO_INPUT_REVIEW_REQUIRED",
			retryable: false,
		});
		expect(f.moderateText).not.toHaveBeenCalled();
		expect(f.safety.moderateImage).not.toHaveBeenCalled();
		expect(f.store.recordVideoInputReview).not.toHaveBeenCalled();
		expect(review.validUntil).toBe(originalDeadline);
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it("renews an expired text-only approval with a new text decision", async () => {
		const f = fixture();
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		f.deps.now = () => new Date("2026-10-04T01:00:01Z");
		f.moderateText.mockClear();
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		expect(f.moderateText).toHaveBeenCalledOnce();
		expect(f.safety.moderateImage).not.toHaveBeenCalled();
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it("returns expired input approval for review without sending or treating it as provider uncertainty", async () => {
		const f = fixture();
		f.store.claimVideoProviderSubmission.mockRejectedValueOnce(
			new Error("VIDEO_INPUT_REVIEW_REQUIRED"),
		);
		expect(await submitVideoAttempt("job-1", f.deps)).toEqual({
			status: "INPUT_REVIEW_REQUIRED",
		});
		expect(f.attempt).toHaveLength(0);
		expect(f.provider.submit).not.toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
		expect(f.store.markVideoSubmissionUncertain).not.toHaveBeenCalled();
	});
	it("replays a competing uncertain attempt when an input-review claim lost the race", async () => {
		const f = fixture();
		f.store.claimVideoProviderSubmission.mockImplementationOnce(async () => {
			f.attempt.push({
				id: "competing-attempt",
				providerTaskId: null,
				providerModelId: "kling-2.6/text-to-video",
				status: "SUBMISSION_UNCERTAIN",
			});
			throw new Error("VIDEO_INPUT_REVIEW_REQUIRED");
		});
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({
			status: "UNCERTAIN",
			attemptId: "competing-attempt",
		});
		expect(f.provider.submit).not.toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it.each([
		"video-kling-2-6-v1",
		"video-kling-3",
		"video-seedance-1-5-pro",
		"video-seedance-2",
		"video-seedance-2-5",
		SEEDANCE_26_VIDEO_KEY,
		...HAPPYWAN_VIDEO_KEYS,
		"video-seedance-2-mini",
		"video-seedance-2-fast",
	])(
		"preserves explicit audio=false from the frozen %s request through the real adapter and replay fence",
		async (productKey) => {
			for (const mode of ["text-to-video", "image-to-video"] as const) {
				for (const response of ["ACCEPTED", "UNCERTAIN"] as const) {
					const f = fixture(mode);
					const selection = getVideoModelOptions(productKey, mode).find(
						(option) => option.sound === false,
					)!;
					Object.assign(
						f.job.inputSnapshot,
						JSON.parse(
							JSON.stringify({
								productKey,
								...(productKey === SEEDANCE_26_VIDEO_KEY
									? { modelContractVersion: SEEDANCE_26_MODEL_CONTRACT_VERSION }
									: isHappyWanVideo(productKey)
										? { modelContractVersion: HAPPYWAN_MODEL_CONTRACT_VERSION }
										: {}),
								...selection,
								...(mode === "image-to-video" ? { inputAssetId: "input-1" } : {}),
							}),
						),
					);
					const overrides: Partial<VideoSubmissionDependencies> = { ...f.deps };
					delete overrides.provider;
					const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
						if (response === "UNCERTAIN") throw new Error("fixture response lost");
						return Response.json({ code: 200, data: { taskId: "fixture_audio_false" } });
					});
					try {
						for (let replay = 0; replay < 3; replay++)
							expect(await submitVideoAttempt(f.job.id, overrides)).toMatchObject({
								status: response,
							});
						expect(fetch).toHaveBeenCalledTimes(1);
						const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string);
						expect(body.input).toHaveProperty(
							isHappyWanVideo(productKey)
								? "audio"
								: productKey.startsWith("video-kling")
									? "sound"
									: "generate_audio",
							false,
						);
						expect(Number(body.input.duration)).toBe(selection.duration);
						if (productKey.startsWith("video-seedance"))
							expect(body.input).toMatchObject({
								resolution: selection.resolution,
								nsfw_checker: true,
							});
						expect(f.attempt).toHaveLength(1);
						expect(f.store.failVideoExecution).not.toHaveBeenCalled();
					} finally {
						fetch.mockRestore();
					}
				}
			}
		},
	);
	it.each(["lite", "fast", "quality"] as const)(
		"bridges frozen %s through one send and immutable result context",
		async (veoTier) => {
			const { job, deps, provider, store } = fixture();
			Object.assign(job.inputSnapshot, {
				productKey: "video-veo-3-1",
				duration: 4,
				sound: true,
				resolution: "4k",
				veoTier,
				modelContractVersion: "video-models-2026-10-08.1",
				resolutionPolicy: { schemaVersion: 1, kind: "minimum-short-edge", minimumShortEdge: 2160 },
			});
			await expect(submitVideoAttempt(job.id, deps)).resolves.toMatchObject({ status: "ACCEPTED" });
			await expect(submitVideoAttempt(job.id, deps)).resolves.toMatchObject({ status: "ACCEPTED" });
			expect(provider.submit).toHaveBeenCalledTimes(1);
			expect(provider.submit).toHaveBeenCalledWith(
				expect.objectContaining({ veoTier, resolution: "4k" }),
			);
			const body = buildKieVideoModelRequest(
				provider.submit.mock.calls[0]![0] as KieVideoModelInput,
			);
			if (!("input" in body)) throw new Error("Expected the generic Market payload");
			expect(body.input).toMatchObject({
				model: { lite: "veo3_lite", fast: "veo3_fast", quality: "veo3" }[veoTier],
			});
			expect(store.claimVideoProviderSubmission).toHaveBeenCalledWith(
				expect.objectContaining({ providerModelId: "veo-3-1" }),
			);
			await confirmVideoProviderResult(job.id, deps);
			expect(provider.retrieve).toHaveBeenCalledWith("task-1", "video-veo-3-1", {
				resolution: "4k",
				veoTier,
				modelContractVersion: "video-models-2026-10-08.1",
			});
		},
	);
	it.each(["video-models-2026-10-04.2", "video-models-2099-01-01.1"])(
		"rejects unsupported explicit-tier submission version %s before the send fence",
		async (modelContractVersion) => {
			const { job, deps, provider, store } = fixture();
			Object.assign(job.inputSnapshot, {
				productKey: "video-veo-3-1",
				duration: 4,
				sound: true,
				resolution: "1080p",
				veoTier: "lite",
				modelContractVersion,
			});
			await expect(submitVideoAttempt(job.id, deps)).rejects.toThrow(
				"VIDEO_MODEL_CONTRACT_UNAVAILABLE",
			);
			expect(provider.submit).not.toHaveBeenCalled();
			expect(store.claimVideoProviderSubmission).not.toHaveBeenCalled();
		},
	);
	it("preserves the exact legacy no-productKey Kling 2.6 request", async () => {
		const f = fixture();
		await submitVideoAttempt("job-1", f.deps);
		const submitted = f.provider.submit.mock.calls[0]![0];
		expect(submitted).not.toHaveProperty("productKey");
		expect(buildKieVideoV1Request(submitted)).toEqual({
			model: "kling-2.6/text-to-video",
			callBackUrl: expect.any(String),
			input: { prompt: "A red balloon", duration: "5", sound: false, aspect_ratio: "16:9" },
		});
	});
	it.each([
		["text-to-video", "video-seedance-2", 8, "1080p", "16:9", true, "bytedance/seedance-2"],
		["image-to-video", "video-minimax-h3", 10, "768p", "source", true, "minimax-h3/image-to-video"],
		["text-to-video", "video-veo-3-1-fast", 4, "720p", "16:9", true, "veo3_fast"],
		["image-to-video", "video-veo-3-1-fast", 8, "1080p", "source", true, "veo3_fast"],
	] as const)(
		"builds the persisted %s model contract before fencing one paid request",
		async (mode, productKey, duration, resolution, aspectRatio, sound, providerModelId) => {
			const f = fixture(mode);
			Object.assign(f.job.inputSnapshot, {
				productKey,
				duration,
				resolution,
				aspectRatio,
				sound,
				...(mode === "image-to-video" ? { inputAssetId: "input-1" } : {}),
			});
			await submitVideoAttempt("job-1", f.deps);
			const submitted = f.provider.submit.mock.calls[0]![0];
			expect(submitted).toMatchObject({ productKey, duration, resolution, aspectRatio, sound });
			expect(buildKieVideoModelRequest(submitted as KieVideoModelInput)).toMatchObject({
				model: providerModelId,
			});
			expect(f.store.claimVideoProviderSubmission).toHaveBeenCalledWith(
				expect.objectContaining({ providerModelId }),
			);
			expect(f.store.claimVideoProviderSubmission.mock.invocationCallOrder[0]).toBeLessThan(
				f.provider.submit.mock.invocationCallOrder[0]!,
			);
		},
	);
	it.each([
		{ duration: 10 }, // Legacy requests stay fixed at five seconds.
		{ productKey: "unknown", resolution: "720p" },
		{ productKey: "video-seedance-2", duration: 99, resolution: "720p" },
		{ productKey: "video-minimax-h3-turbo", duration: 5, resolution: "768p", sound: true },
	])("rejects invalid persisted input before claim or paid call: %j", async (patch) => {
		const f = fixture();
		Object.assign(f.job.inputSnapshot, patch);
		await expect(submitVideoAttempt("job-1", f.deps)).rejects.toThrow();
		expect(f.store.claimVideoProviderSubmission).not.toHaveBeenCalled();
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it("rejects an invalid signed input URL before the irreversible send fence", async () => {
		const f = fixture("image-to-video");
		f.deps.signRead = vi.fn(async () => "http://private.example/unsealed");
		await expect(submitVideoAttempt("job-1", f.deps)).rejects.toThrow();
		expect(f.store.claimVideoProviderSubmission).not.toHaveBeenCalled();
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it("dispatches the selected persisted model through the real adapter with one mocked HTTP send", async () => {
		const f = fixture();
		Object.assign(f.job.inputSnapshot, {
			productKey: "video-seedance-2",
			duration: 8,
			resolution: "1080p",
			sound: true,
		});
		const overrides: Partial<VideoSubmissionDependencies> = { ...f.deps };
		delete overrides.provider;
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ code: 200, data: { taskId: "real-adapter-mock-task" } })),
			);
		try {
			expect(await submitVideoAttempt("job-1", overrides)).toMatchObject({
				status: "ACCEPTED",
				providerTaskId: "real-adapter-mock-task",
			});
			expect(fetch).toHaveBeenCalledTimes(1);
			const [url, options] = fetch.mock.calls[0]!;
			expect(url).toBe("https://api.kie.ai/api/v1/jobs/createTask");
			if (typeof options?.body !== "string") throw new Error("Expected JSON request body");
			expect(JSON.parse(options.body)).toMatchObject({
				model: "bytedance/seedance-2",
				input: { duration: 8, generate_audio: true, resolution: "1080p" },
			});
			expect(f.attempt[0]!.providerModelId).toBe("bytedance/seedance-2");
		} finally {
			fetch.mockRestore();
		}
	});
	it("waits for provider capacity without sending or creating an uncertain attempt, then submits once", async () => {
		const f = fixture("text-to-video", 2);
		for (let round = 0; round < 2; round++) {
			expect(await submitVideoAttempt("job-1", f.deps)).toEqual({
				status: "DEFERRED",
				retryAfterMs: 5000,
			});
			expect(f.attempt).toEqual([]);
			expect(f.provider.submit).not.toHaveBeenCalled();
			expect(f.store.markVideoSubmissionUncertain).not.toHaveBeenCalled();
			expect(f.store.failVideoExecution).not.toHaveBeenCalled();
		}
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({ status: "ACCEPTED" });
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({ status: "ACCEPTED" });
		expect(f.provider.submit).toHaveBeenCalledTimes(1);
	});
	it("a replay after accepted taskId persistence fails never submits a second paid request", async () => {
		const f = fixture();
		f.store.recordVideoSubmissionAccepted.mockRejectedValueOnce(new Error("database disconnected"));
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({
			status: "UNCERTAIN",
			attemptId: "attempt-1",
		});
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({
			status: "UNCERTAIN",
			attemptId: "attempt-1",
		});
		expect(f.provider.submit).toHaveBeenCalledTimes(1);
		expect(f.store.claimVideoProviderSubmission).toHaveBeenCalledTimes(1);
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it("never repeats an ambiguous old-Veo POST and recovers only the original callback task", async () => {
		const f = fixture();
		Object.assign(f.job.inputSnapshot, {
			productKey: "video-veo-3-1-fast",
			duration: 4,
			resolution: "720p",
			sound: true,
		});
		const overrides: Partial<VideoSubmissionDependencies> = { ...f.deps };
		delete overrides.provider;
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(Response.json({ code: 400, msg: "Processing, check back shortly" }))
			.mockResolvedValueOnce(
				Response.json({ code: 200, data: { taskId: "original-veo-task", successFlag: 0 } }),
			);
		try {
			for (let replay = 0; replay < 3; replay++)
				expect(await submitVideoAttempt("job-1", overrides)).toMatchObject({ status: "UNCERTAIN" });
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(f.attempt).toHaveLength(1);
			expect(f.attempt[0]!.providerModelId).toBe("veo3_fast");
			expect(f.store.failVideoExecution).not.toHaveBeenCalled();
			// The verified durable callback inbox may restore the fenced attempt's task ID.
			f.attempt[0]!.providerTaskId = "original-veo-task";
			expect(await confirmVideoProviderResult("job-1", overrides)).toMatchObject({
				status: "PENDING",
			});
			expect(fetch.mock.calls.map(([url]) => url)).toEqual([
				"https://api.kie.ai/api/v1/veo/generate",
				"https://api.kie.ai/api/v1/veo/record-info?taskId=original-veo-task",
			]);
			expect(await submitVideoAttempt("job-1", overrides)).toMatchObject({
				status: "ACCEPTED",
				providerTaskId: "original-veo-task",
			});
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally {
			fetch.mockRestore();
		}
	});
	it("simultaneous replays share the durable claim and one paid call", async () => {
		const f = fixture();
		await Promise.all(Array.from({ length: 20 }, () => submitVideoAttempt("job-1", f.deps)));
		expect(f.provider.submit).toHaveBeenCalledTimes(1);
		expect(f.attempt).toHaveLength(1);
	});
	it("a timeout keeps the same attempt and does not release credits", async () => {
		const f = fixture();
		f.provider.submit.mockRejectedValueOnce(new Error("network timeout"));
		await submitVideoAttempt("job-1", f.deps);
		await submitVideoAttempt("job-1", f.deps);
		expect(f.provider.submit).toHaveBeenCalledTimes(1);
		expect(f.store.markVideoSubmissionUncertain).toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it("does not send if the durable database claim fails", async () => {
		const f = fixture();
		f.store.claimVideoProviderSubmission.mockRejectedValueOnce(new Error("claim rolled back"));
		await expect(submitVideoAttempt("job-1", f.deps)).rejects.toThrow("claim rolled back");
		expect(f.provider.submit).not.toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it.each(["VIDEO_PRICE_INVALID", "VIDEO_PRICE_EXPIRED", "VIDEO_FUNDING_POLICY_CHANGED"])(
		"safely rejects %s before any paid request or attempt and asks for guarded release",
		async (reasonCode) => {
			const f = fixture();
			f.store.claimVideoProviderSubmission.mockRejectedValueOnce(new Error(reasonCode));
			expect(await submitVideoAttempt("job-1", f.deps)).toEqual({
				status: "DEFINITELY_REJECTED",
				reasonCode,
			});
			expect(f.store.failVideoExecution).toHaveBeenCalledWith("job-1", reasonCode, false, false, {
				onlyBeforeSubmission: true,
			});
			expect(f.provider.submit).not.toHaveBeenCalled();
			expect(f.attempt).toHaveLength(0);
			expect(f.store.markVideoSubmissionUncertain).not.toHaveBeenCalled();
		},
	);
	it.each(["uncertain", "accepted"])(
		"preserves a racing %s attempt when a rejected claim cannot obtain guarded release",
		async (state) => {
			const f = fixture();
			f.store.claimVideoProviderSubmission.mockImplementationOnce(async () => {
				// Another claimant may have committed before this caller saw the deadline.
				f.attempt.push({
					id: "racing-attempt",
					providerModelId: "kling-2.6/text-to-video",
					providerTaskId: state === "accepted" ? "original-task" : null,
					status: state === "accepted" ? "SUBMITTED" : "SUBMISSION_UNCERTAIN",
				});
				throw new Error("VIDEO_PRICE_EXPIRED");
			});
			f.store.failVideoExecution.mockResolvedValueOnce(false);
			expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({
				status: state === "accepted" ? "ACCEPTED" : "UNCERTAIN",
				attemptId: "racing-attempt",
			});
			expect(f.store.failVideoExecution).toHaveBeenCalledWith(
				"job-1",
				"VIDEO_PRICE_EXPIRED",
				false,
				false,
				{ onlyBeforeSubmission: true },
			);
			expect(f.provider.submit).not.toHaveBeenCalled();
			expect(f.attempt).toHaveLength(1);
		},
	);
	it("replays a concurrent pre-submission failure without inventing an attempt", async () => {
		const f = fixture();
		f.store.claimVideoProviderSubmission.mockRejectedValueOnce(new Error("VIDEO_PRICE_EXPIRED"));
		f.store.failVideoExecution.mockImplementationOnce(async () => {
			Object.assign(f.job, { status: "FAILED", failureCode: "VIDEO_PRICE_EXPIRED" });
			return false;
		});
		expect(await submitVideoAttempt("job-1", f.deps)).toEqual({
			status: "DEFINITELY_REJECTED",
			reasonCode: "VIDEO_PRICE_EXPIRED",
		});
		expect(f.provider.submit).not.toHaveBeenCalled();
		expect(f.attempt).toHaveLength(0);
	});
	it("generates a secret callback token but stores only its hash", async () => {
		const f = fixture();
		await submitVideoAttempt("job-1", f.deps);
		const callback = (f.provider.submit.mock.calls[0] as unknown as [{ callbackUrl: string }])[0]
			.callbackUrl;
		const hash = (
			f.store.claimVideoProviderSubmission.mock.calls[0] as unknown as [
				{ callbackTokenHash: string },
			]
		)[0].callbackTokenHash;
		expect(callback.split("/").at(-1)).toMatch(/^[a-f0-9]{64}$/);
		expect(callback).not.toContain(hash);
	});
});

describe("input moderation", () => {
	it("starts independent text and image reviews together only after the durable send fence", async () => {
		const f = fixture("image-to-video");
		const textGate = deferred<typeof f.textAllow>();
		const imageGate =
			deferred<
				Awaited<ReturnType<NonNullable<VideoSubmissionDependencies["safety"]["submitImage"]>>>
			>();
		const textStarted = deferred<void>();
		const imageStarted = deferred<void>();
		f.deps.moderateText = vi.fn(() => {
			textStarted.resolve();
			return textGate.promise;
		});
		const submitImage = vi.fn(() => {
			expect(f.job.videoExecution.stageData.inputReview).toMatchObject({
				imageSubmissionUncertain: true,
				requestFingerprint: "fingerprint",
				textSafetyProfile: createVideoTextSafetyProfile(),
			});
			imageStarted.resolve();
			return imageGate.promise;
		});
		const retrieveImage = vi.fn();
		f.deps.safety = { ...f.safety, submitImage, retrieveImage };
		const pending = reviewVideoInput("job-1", f.deps);
		await Promise.all([textStarted.promise, imageStarted.promise]);
		expect(f.store.claimVideoImageReview).toHaveBeenCalledTimes(1);
		expect(f.store.claimVideoImageReview.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(f.deps.moderateText).mock.invocationCallOrder[0]!,
		);
		expect(f.store.claimVideoImageReview.mock.invocationCallOrder[0]).toBeLessThan(
			submitImage.mock.invocationCallOrder[0]!,
		);
		imageGate.resolve({
			moderationTaskId: "image-review",
			status: "RUNNING",
			ruleVersion: VIDEO_V1_RULE_VERSION,
			idempotency: { key: "stable", providerSupported: false, replayed: false },
			completedDecision: f.allow,
		});
		await vi.waitFor(() =>
			expect(f.job.videoExecution.stageData.inputReview).toMatchObject({
				imageTaskId: "image-review",
			}),
		);
		textGate.resolve(f.textAllow);
		expect(await pending).toEqual({ status: "ALLOW" });
		expect(f.store.getVideoInputReviewContext).toHaveBeenCalledOnce();
		expect(f.store.getVideoExecutionContext).not.toHaveBeenCalled();
		// Metadata + send fence, task ID, then decisions + final approval: three commits.
		expect(f.store.recordVideoInputReview).toHaveBeenCalledTimes(2);
		expect(retrieveImage).not.toHaveBeenCalled();
		expect(f.store.recordVideoInputReview).toHaveBeenLastCalledWith(
			"job-1",
			expect.objectContaining({
				textDecision: f.textAllow,
				imageDecision: f.allow,
				status: "ALLOW",
			}),
		);
	});
	it("preserves the completed image branch when text throws and never submits the same image review twice", async () => {
		const f = fixture("image-to-video");
		f.deps.moderateText = vi
			.fn()
			.mockRejectedValueOnce(new Error("TEXT_TRANSPORT_FAILED"))
			.mockResolvedValue(f.textAllow);
		const submitImage = vi.fn(async () => ({
			moderationTaskId: "review-completed",
			status: "RUNNING" as const,
			ruleVersion: VIDEO_V1_RULE_VERSION,
			idempotency: { key: "stable", providerSupported: false, replayed: false },
			completedDecision: f.allow,
		}));
		f.deps.safety = { ...f.safety, submitImage, retrieveImage: vi.fn() };
		await expect(reviewVideoInput("job-1", f.deps)).rejects.toThrow("TEXT_TRANSPORT_FAILED");
		expect(f.job.videoExecution.stageData.inputReview).toMatchObject({
			imageTaskId: "review-completed",
			imageDecision: f.allow,
			imageSubmissionUncertain: false,
		});
		expect(f.job.videoExecution.stageData.inputReview).not.toHaveProperty("status", "ALLOW");
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		expect(submitImage).toHaveBeenCalledOnce();
	});
	it("preserves text evidence and the uncertainty fence after a lost image submission response", async () => {
		const f = fixture("image-to-video");
		const submitImage = vi.fn(async () => {
			throw new Error("IMAGE_RESPONSE_LOST");
		});
		f.deps.safety = { ...f.safety, submitImage, retrieveImage: vi.fn() };
		expect(await reviewVideoInput("job-1", f.deps)).toMatchObject({
			status: "ERROR",
			reasonCode: "VIDEO_IMAGE_REVIEW_SUBMISSION_UNCERTAIN",
		});
		expect(f.job.videoExecution.stageData.inputReview).toMatchObject({
			textDecision: f.textAllow,
			imageSubmissionUncertain: true,
		});
		expect(await reviewVideoInput("job-1", f.deps)).toMatchObject({
			status: "ERROR",
			reasonCode: "VIDEO_IMAGE_REVIEW_SUBMISSION_UNCERTAIN",
		});
		expect(submitImage).toHaveBeenCalledOnce();
		expect(f.moderateText).toHaveBeenCalledOnce();
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it("never starts image work for a persisted text rejection", async () => {
		const f = fixture("image-to-video");
		f.job.videoExecution.stageData.inputReview = {
			requestFingerprint: "fingerprint",
			textSafetyProfile: createVideoTextSafetyProfile(),
			textDecision: { ...f.textAllow, decision: "REJECT", reasonCode: "TEXT_REJECTED" },
		};
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({
			status: "REJECT",
			reasonCode: "TEXT_REJECTED",
		});
		expect(f.safety.moderateImage).not.toHaveBeenCalled();
		expect(f.store.claimVideoImageReview).not.toHaveBeenCalled();
	});
	it("sends a purpose-bound input callback using the same token committed before submit", async () => {
		const f = fixture("image-to-video");
		Object.assign(f.deps.env, {
			NEXT_PUBLIC_SAAS_URL: "https://example.test",
			VIDEO_SEEAPI_CALLBACK_SECRET: "fixture-only-callback-secret-abcdefghijklmnopqrstuvwxyz",
			SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({
				whkey_fixture: "whsec_fixture-only-signing-key-abcdefghijklmnopqrstuvwxyz",
			}),
		});
		const submitImage = vi.fn<NonNullable<VideoSubmissionDependencies["safety"]["submitImage"]>>(
			async () => ({
				moderationTaskId: "callback-review",
				status: "RUNNING",
				ruleVersion: VIDEO_V1_RULE_VERSION,
				idempotency: { key: "stable", providerSupported: false, replayed: false },
				completedDecision: f.allow,
			}),
		);
		f.deps.safety = { ...f.safety, submitImage, retrieveImage: vi.fn() };
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		const token = f.store.claimVideoImageReview.mock.calls[0]![1]!.callbackToken;
		expect(token).toEqual(expect.any(String));
		expect(
			await verifySeeapiVideoInputCallbackUrl(
				submitImage.mock.calls[0]![0].callbackUrl!,
				f.deps.env,
			),
		).toEqual({ jobId: "job-1", assetId: "input-1", submissionToken: token });
	});
	it("consumes synchronous input moderation and submits immediately without a polling delay", async () => {
		const f = fixture("image-to-video");
		const retrieveImage = vi.fn();
		f.deps.safety = {
			...f.safety,
			submitImage: vi.fn(async () => ({
				moderationTaskId: "review-1",
				status: "RUNNING" as const,
				ruleVersion: VIDEO_V1_RULE_VERSION,
				idempotency: { key: "test", providerSupported: false, replayed: false },
				completedDecision: f.allow,
			})),
			retrieveImage,
		};
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		expect(retrieveImage).not.toHaveBeenCalled();
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({ status: "ACCEPTED" });
		expect(f.provider.submit).toHaveBeenCalledTimes(1);
	});
	it("does not resubmit asynchronous image review on subsequent pending checks", async () => {
		const f = fixture("image-to-video");
		const submitImage = vi.fn(async () => ({
			moderationTaskId: "review-1",
			status: "RUNNING" as const,
			ruleVersion: VIDEO_V1_RULE_VERSION,
			idempotency: { key: "test", providerSupported: false, replayed: false },
		}));
		const retrieveImage = vi
			.fn()
			.mockResolvedValueOnce({
				decision: "REVIEW",
				reasonCode: "IMAGE_PROCESSING",
				ruleVersion: VIDEO_V1_RULE_VERSION,
			})
			.mockResolvedValueOnce(f.allow);
		f.deps.safety = { ...f.safety, submitImage, retrieveImage };
		expect(await reviewVideoInput("job-1", f.deps)).toMatchObject({ status: "PENDING" });
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		expect(submitImage).toHaveBeenCalledTimes(1);
		expect(retrieveImage).toHaveBeenCalledTimes(2);
	});
	it("never treats unavailable text review as approval", async () => {
		const f = fixture();
		f.deps.moderateText = vi.fn(async () => ({
			decision: "ERROR" as const,
			reasonCode: "NOT_CONFIGURED",
			ruleVersion: createVideoTextSafetyProfile().ruleVersion,
		}));
		expect(await reviewVideoInput("job-1", f.deps)).toMatchObject({
			status: "ERROR",
			reasonCode: "NOT_CONFIGURED",
		});
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it("rejects a changed immutable asset before moderation or submission", async () => {
		const f = fixture("image-to-video");
		f.store.assertVideoInputIdentity.mockImplementationOnce(() => {
			throw new Error("identity changed");
		});
		expect(await reviewVideoInput("job-1", f.deps)).toMatchObject({
			status: "REJECT",
			reasonCode: "VIDEO_INPUT_IDENTITY_CHANGED",
		});
		expect(f.moderateText).not.toHaveBeenCalled();
	});
	it("uses only the Waffo path and binds its actual rule to the persisted input", async () => {
		const f = fixture();
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		expect(f.moderateText).toHaveBeenCalledWith({
			text: "A red balloon",
			ruleVersion: createVideoTextSafetyProfile().ruleVersion,
		});
		expect(f.safety.moderateText).not.toHaveBeenCalled();
		expect(f.store.recordVideoInputReview).toHaveBeenLastCalledWith(
			"job-1",
			expect.objectContaining({
				status: "ALLOW",
				textSafetyProfile: createVideoTextSafetyProfile(),
			}),
		);
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		expect(f.moderateText).toHaveBeenCalledTimes(1);
	});

	it("holds an expired visual approval instead of renewing it through text while waiting for capacity", async () => {
		const f = fixture("image-to-video");
		await reviewVideoInput("job-1", f.deps);
		const review = f.job.videoExecution.stageData.inputReview as Record<string, unknown>;
		review.validUntil = "2026-10-03T00:00:00Z";
		f.moderateText.mockClear();
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({
			status: "ERROR",
			reasonCode: "VIDEO_INPUT_REVIEW_REQUIRED",
			retryable: false,
		});
		expect(f.moderateText).not.toHaveBeenCalled();
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it.each(["missing", "wrong-rule", "wrong-fingerprint", "expired"])(
		"does not reuse a %s cached approval",
		async (mutation) => {
			const f = fixture();
			await reviewVideoInput("job-1", f.deps);
			const review = f.job.videoExecution.stageData.inputReview as Record<string, unknown>;
			if (mutation === "missing") delete review.textSafetyProfile;
			if (mutation === "wrong-rule")
				review.textSafetyProfile = { ...createVideoTextSafetyProfile(), ruleVersion: "old-rule" };
			if (mutation === "wrong-fingerprint") review.requestFingerprint = "other-prompt";
			if (mutation === "expired") review.validUntil = "2026-10-03T00:00:00Z";
			expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
			expect(f.moderateText).toHaveBeenCalledTimes(2);
		},
	);
	it("does not create new paid work for historical input without a text profile", async () => {
		const f = fixture();
		delete (f.job.inputSnapshot as { textSafetyProfile?: unknown }).textSafetyProfile;
		expect(await reviewVideoInput("job-1", f.deps)).toMatchObject({
			status: "ERROR",
			reasonCode: "VIDEO_TEXT_SAFETY_PROFILE_INVALID",
		});
		await expect(submitVideoAttempt("job-1", f.deps)).rejects.toThrow(
			"VIDEO_TEXT_SAFETY_PROFILE_INVALID",
		);
		expect(f.moderateText).not.toHaveBeenCalled();
		expect(f.store.claimVideoProviderSubmission).not.toHaveBeenCalled();
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it("preserves historical accepted attempts without reinterpreting text evidence", async () => {
		const f = fixture();
		delete (f.job.inputSnapshot as { textSafetyProfile?: unknown }).textSafetyProfile;
		f.attempt.push({
			id: "old-attempt",
			providerTaskId: "old-task",
			providerModelId: "kling-2.6/text-to-video",
			status: "SUBMITTED",
		});
		expect(await reviewVideoInput("job-1", f.deps)).toEqual({ status: "ALLOW" });
		expect(await submitVideoAttempt("job-1", f.deps)).toEqual({
			status: "ACCEPTED",
			attemptId: "old-attempt",
			providerTaskId: "old-task",
		});
		expect(f.moderateText).not.toHaveBeenCalled();
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it("rejects an ALLOW-shaped decision without the full enforced Waffo evidence", async () => {
		const f = fixture();
		f.deps.moderateText = vi.fn(async () => ({
			...f.allow,
			ruleVersion: createVideoTextSafetyProfile().ruleVersion,
		}));
		expect(await reviewVideoInput("job-1", f.deps)).toMatchObject({
			status: "ERROR",
			reasonCode: "VIDEO_TEXT_REVIEW_INVALID",
		});
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
});

describe("authoritative provider confirmation", () => {
	it("queries the same paid task and persists only authenticated output", async () => {
		const f = fixture();
		f.attempt.push({
			id: "attempt-1",
			providerTaskId: "task-1",
			status: "SUBMITTED",
			providerModelId: "kling-2.6/text-to-video",
		});
		const retrieve = vi.fn(async () => ({
			status: "SUCCEEDED" as const,
			outputUrl: "https://authoritative.example/video.mp4",
			providerCostMicros: null,
			providerCreditsConsumed: null,
			providerCompletedAt: null,
		}));
		f.deps.provider.retrieve = retrieve;
		expect(await confirmVideoProviderResult("job-1", f.deps)).toEqual({
			status: "SUCCEEDED",
			attemptId: "attempt-1",
		});
		expect(retrieve).toHaveBeenCalledWith("task-1");
		expect(f.store.recordVideoProviderSuccess).toHaveBeenCalledWith(
			expect.objectContaining({ outputUrl: "https://authoritative.example/video.mp4" }),
		);
		expect(f.provider.submit).not.toHaveBeenCalled();
	});
	it("keeps unknown submissions pending without querying invented task IDs or resending", async () => {
		const f = fixture();
		f.attempt.push({
			id: "attempt-1",
			providerTaskId: null,
			status: "SUBMISSION_UNCERTAIN",
			providerModelId: "kling-2.6/text-to-video",
		});
		expect(await confirmVideoProviderResult("job-1", f.deps)).toMatchObject({
			status: "PENDING",
			deadlineAt: "2026-10-04T00:30:00.000Z",
		});
		expect(f.provider.retrieve).not.toHaveBeenCalled();
		expect(f.provider.submit).not.toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it("retrieves using only the persisted product and matching provider model", async () => {
		const f = fixture();
		Object.assign(f.job.inputSnapshot, {
			productKey: "video-seedance-2",
			duration: 8,
			resolution: "1080p",
			sound: true,
		});
		await submitVideoAttempt("job-1", f.deps);
		expect(await confirmVideoProviderResult("job-1", f.deps)).toMatchObject({ status: "PENDING" });
		expect(f.provider.retrieve).toHaveBeenCalledWith("task-1", "video-seedance-2");
		f.attempt[0]!.providerModelId = "kling-2.6/text-to-video";
		f.provider.retrieve.mockClear();
		await expect(confirmVideoProviderResult("job-1", f.deps)).rejects.toThrow(
			"VIDEO_PROVIDER_MODEL_IDENTITY_MISMATCH",
		);
		expect(f.provider.retrieve).not.toHaveBeenCalled();
		expect(f.store.recordVideoProviderSuccess).not.toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it("an uncertain new-model submission never falls back to legacy Kling or resubmits", async () => {
		const f = fixture();
		Object.assign(f.job.inputSnapshot, {
			productKey: "video-seedance-2",
			duration: 8,
			resolution: "1080p",
			sound: true,
		});
		f.provider.submit.mockRejectedValueOnce(new Error("provider timeout"));
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({ status: "UNCERTAIN" });
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({ status: "UNCERTAIN" });
		expect(f.provider.submit).toHaveBeenCalledTimes(1);
		expect(f.attempt[0]!.providerModelId).toBe("bytedance/seedance-2");
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it("requires the frozen Veo Fast model before selecting its status route", async () => {
		const f = fixture();
		Object.assign(f.job.inputSnapshot, {
			productKey: "video-veo-3-1-fast",
			duration: 4,
			resolution: "720p",
			sound: true,
		});
		await submitVideoAttempt("job-1", f.deps);
		expect(await confirmVideoProviderResult("job-1", f.deps)).toMatchObject({ status: "PENDING" });
		expect(f.provider.retrieve).toHaveBeenCalledWith("task-1", "video-veo-3-1-fast");
		f.attempt[0]!.providerModelId = "veo-3-1";
		f.provider.retrieve.mockClear();
		await expect(confirmVideoProviderResult("job-1", f.deps)).rejects.toThrow(
			"VIDEO_PROVIDER_MODEL_IDENTITY_MISMATCH",
		);
		expect(f.provider.retrieve).not.toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it("queries a retired Seedance 1.5 Pro 1080p attempt using its original model and never submits a replacement", async () => {
		const f = fixture();
		Object.assign(f.job.inputSnapshot, {
			productKey: "video-seedance-1-5-pro",
			duration: 10,
			resolution: "1080p",
			sound: false,
			modelContractVersion: "video-models-2026-10-08.1",
		});
		f.attempt.push({
			id: "accepted-seedance-15",
			providerTaskId: "original-seedance-15-task",
			providerModelId: "bytedance/seedance-1.5-pro",
			status: "SUBMITTED",
		});
		Object.assign(f.deps.env, {
			VIDEO_V1_ENABLED: "false",
			VIDEO_MODEL_CONTRACT_VERSION: "unconfirmed",
		});
		expect(await confirmVideoProviderResult("job-1", f.deps)).toMatchObject({ status: "PENDING" });
		expect(f.provider.retrieve).toHaveBeenCalledWith(
			"original-seedance-15-task",
			"video-seedance-1-5-pro",
		);
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({
			status: "ACCEPTED",
			providerTaskId: "original-seedance-15-task",
		});
		expect(f.provider.submit).not.toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
	it("continues an accepted previous-catalog attempt after admission settings advance", async () => {
		const f = fixture();
		Object.assign(f.job.inputSnapshot, {
			productKey: "video-seedance-2",
			duration: 4,
			resolution: "480p",
			sound: false,
			modelContractVersion: "video-models-2026-10-04.1",
			pricingVersion: "kie-public-2026-10-04.2",
		});
		f.attempt.push({
			id: "accepted-before-catalog-update",
			providerTaskId: "original-task",
			providerModelId: "bytedance/seedance-2",
			status: "SUBMITTED",
		});
		Object.assign(f.deps.env, {
			VIDEO_MODEL_CONTRACT_VERSION: "video-models-2026-10-04.2",
			VIDEO_PRICE_ACCEPTED_VERSION: "kie-public-2026-10-04.3",
			VIDEO_V1_ENABLED: "false",
		});
		expect(await confirmVideoProviderResult("job-1", f.deps)).toMatchObject({ status: "PENDING" });
		expect(f.provider.retrieve).toHaveBeenCalledWith("original-task", "video-seedance-2");
		expect(await submitVideoAttempt("job-1", f.deps)).toMatchObject({
			status: "ACCEPTED",
			providerTaskId: "original-task",
		});
		expect(f.provider.submit).not.toHaveBeenCalled();
		expect(f.store.failVideoExecution).not.toHaveBeenCalled();
	});
});
