import { TestMediaSafetyAdapter } from "@repo/ai";
import { isApprovedImageResult } from "@repo/config/image-result";
import { describe, expect, it, vi } from "vitest";

import { runWithMediaJobEvents } from "./context";
import { mergeImageResult, writeImageResult } from "./image-result";
import { imageResultFixture } from "./image-result.fixture";
import { jobEventsFixture } from "./job-events.fixture";
import { submitImageResult, pollImageResult } from "./review-image-result";

function setup() {
	const receipt = imageResultFixture();
	const order: string[] = [];
	const submitImage = vi.fn(async (input: { idempotencyKey: string; assetUrl: string }) => {
		order.push("seeapi-post");
		return {
			...receipt.submission,
			idempotency: { ...receipt.submission.idempotency, key: input.idempotencyKey },
		};
	});
	const safety = Object.assign(new TestMediaSafetyAdapter(), {
		submitImage,
		retrieveImage: vi.fn(async () => receipt.decision!),
	});
	const write = vi.fn(async (value: typeof receipt) => {
		order.push(value.decision?.decision === "ALLOW" ? "visible" : "accepted-record");
		return { receipt: value, created: true };
	});
	const prepare = vi.fn(async () => {
		order.push("convert");
		return { assetUrl: "data:image/jpeg;base64,AA==", bytes: 10, checksum: "a".repeat(64) };
	});
	return {
		receipt,
		order,
		submitImage,
		safety,
		write,
		prepare,
		claim: vi.fn(async (): Promise<typeof receipt | null> => null),
	};
}

describe("callback output critical path", () => {
	it("never retries a disconnected RPC write over HTTP", async () => {
		const write = vi.fn().mockRejectedValue(new Error("DISCONNECTED"));
		const stub = { fetch: vi.fn(), imageResult: write };
		const binding = jobEventsFixture(stub);
		const http = vi.fn();
		vi.stubGlobal("fetch", http);
		vi.stubEnv("WORKFLOWS_DISPATCH_URL", "https://jobs.example/dispatch");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "x".repeat(32));
		try {
			await expect(
				runWithMediaJobEvents(binding, () => writeImageResult(imageResultFixture())),
			).rejects.toThrow("DISCONNECTED");
			expect(write).toHaveBeenCalledOnce();
			expect(stub.fetch).not.toHaveBeenCalled();
			expect(http).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
		}
	});
	it.each(["png", "jpg"])(
		"submits %s URL before recording; never downloads/converts the source",
		async (format) => {
			const f = setup();
			const completion = {
				...f.receipt.completion,
				outputUrl: `https://tempfile.aiquickdraw.com/result.${format}`,
			};
			const { receipt } = await submitImageResult(f.receipt.context, completion, f);
			expect(f.order).toEqual(["seeapi-post", "accepted-record"]);
			expect(f.prepare).not.toHaveBeenCalled();
			expect(f.submitImage.mock.calls[0]![0]).toMatchObject({ assetUrl: completion.outputUrl });
			expect(receipt.preparedIdentity).toBeUndefined();
		},
	);
	it.each(["gif", "svg", "webp"])("uses the shared thumbnail converter for %s", async (format) => {
		const f = setup();
		await submitImageResult(
			f.receipt.context,
			{ ...f.receipt.completion, outputUrl: `https://tempfile.aiquickdraw.com/result.${format}` },
			f,
		);
		expect(f.order).toEqual(["convert", "seeapi-post", "accepted-record"]);
		expect(f.submitImage.mock.calls[0]![0]).toMatchObject({
			assetUrl: "data:image/jpeg;base64,AA==",
		});
	});
	it("replays the same provider key and body after a lost acceptance record", async () => {
		const f = setup();
		f.write.mockRejectedValueOnce(new Error("storage unavailable"));
		await expect(submitImageResult(f.receipt.context, f.receipt.completion, f)).rejects.toThrow();
		await submitImageResult(f.receipt.context, f.receipt.completion, f);
		expect(f.submitImage.mock.calls[0]).toEqual(f.submitImage.mock.calls[1]);
	});
	it("publishes authentic ALLOW without a database, archive or settlement dependency", async () => {
		const f = setup();
		let { receipt } = await submitImageResult(f.receipt.context, f.receipt.completion, f);
		receipt = await pollImageResult(receipt, { ...f, wait: async () => {}, maximumQueries: 1 });
		expect(isApprovedImageResult(receipt)).toBe(true);
		expect(f.order).toEqual(["seeapi-post", "accepted-record", "visible"]);
		expect(f.submitImage).toHaveBeenCalledTimes(1);
	});
	it("respects first 2-second and subsequent Retry-After delays", async () => {
		const f = setup();
		let now = Date.now();
		f.safety.retrieveImage.mockResolvedValueOnce({
			decision: "REVIEW",
			reasonCode: "IMAGE_PROCESSING",
			ruleVersion: f.receipt.submission.ruleVersion,
			retryAfterMs: 3500,
		});
		const wait = vi.fn(async (ms: number) => {
			now += ms;
		});
		await pollImageResult(
			(await submitImageResult(f.receipt.context, f.receipt.completion, { ...f, now: () => now }))
				.receipt,
			{ ...f, now: () => now, wait },
		);
		expect(wait.mock.calls.map(([ms]) => ms)).toEqual([2000, 3500]);
	});
	it.each(["active", "stopped"] as const)(
		"follows the %s callback and only retrieves a stalled task",
		async (mode) => {
			const f = setup();
			let now = Date.now();
			const wait = vi.fn(async (ms: number) => {
				now += ms;
			});
			const { receipt: initial } = await submitImageResult(
				f.receipt.context,
				f.receipt.completion,
				{
					...f,
					now: () => now,
				},
			);
			const progress = {
				...initial,
				decision: {
					decision: "REVIEW" as const,
					reasonCode: "IMAGE_PROCESSING",
					ruleVersion: initial.submission.ruleVersion,
				},
				nextQueryAt: initial.nextQueryAt + 3500,
			};
			const current = {
				...progress,
				decision: f.receipt.decision,
				approvedAt: initial.nextQueryAt + 3500,
			};
			f.claim.mockResolvedValueOnce(progress);
			if (mode === "active") f.claim.mockResolvedValueOnce(current);
			const result = await pollImageResult(initial, {
				...f,
				now: () => now,
				wait,
			});
			expect(isApprovedImageResult(result, now)).toBe(true);
			expect(wait.mock.calls.map(([ms]) => ms)).toEqual([2000, 3500]);
			expect(f.safety.retrieveImage).toHaveBeenCalledTimes(mode === "active" ? 0 : 1);
			expect(f.submitImage).toHaveBeenCalledOnce();
			expect(f.claim).toHaveBeenCalledTimes(2);
		},
	);
	it("coalesces a delayed timer and a concurrent polling owner without another provider query", async () => {
		const f = setup();
		let now = Date.now();
		const { receipt } = await submitImageResult(f.receipt.context, f.receipt.completion, {
			...f,
			now: () => now,
		});
		now = receipt.nextQueryAt + 3_000;
		f.claim
			.mockResolvedValueOnce(receipt)
			.mockResolvedValueOnce({ ...receipt, decision: f.receipt.decision, approvedAt: now });
		const result = await pollImageResult(receipt, {
			...f,
			now: () => now,
			wait: async (ms) => {
				now += ms;
			},
		});
		expect(isApprovedImageResult(result, now)).toBe(true);
		expect(f.claim).toHaveBeenCalledTimes(2);
		expect(f.safety.retrieveImage).not.toHaveBeenCalled();
		expect(f.submitImage).toHaveBeenCalledOnce();
	});

	it.each([20, 1000])(
		"uses a grant returned %ims after the last due instant only if there is enough lease left",
		async (lag) => {
			const f = setup();
			let now = Date.now();
			const { receipt } = await submitImageResult(f.receipt.context, f.receipt.completion, {
				...f,
				now: () => now,
			});
			receipt.nextQueryAt = now + 15_000;
			f.claim.mockImplementationOnce(async () => {
				now += lag;
				return null;
			});
			await pollImageResult(receipt, {
				...f,
				now: () => now,
				wait: async (ms) => {
					now += ms;
				},
			});
			expect(f.claim).toHaveBeenCalledOnce();
			expect(f.safety.retrieveImage).toHaveBeenCalledTimes(lag < 1000 ? 1 : 0);
		},
	);

	it("does not query on an unknown grant or re-submit the review", async () => {
		const f = setup();
		const { receipt } = await submitImageResult(f.receipt.context, f.receipt.completion, f);
		f.claim.mockRejectedValueOnce(new Error("unconfirmed"));
		await expect(pollImageResult(receipt, { ...f, wait: async () => {} })).rejects.toThrow(
			"unconfirmed",
		);
		expect(f.safety.retrieveImage).not.toHaveBeenCalled();
		expect(f.submitImage).toHaveBeenCalledOnce();
	});

	it("keeps a later due time on a stale acceptance response or query", () => {
		const fixture = imageResultFixture();
		const current = {
			...fixture,
			approvedAt: undefined,
			decision: {
				decision: "REVIEW" as const,
				reasonCode: "IMAGE_PROCESSING",
				ruleVersion: fixture.submission.ruleVersion,
			},
			nextQueryAt: Date.now() + 8000,
		};
		expect(
			mergeImageResult(current, {
				...current,
				decision: undefined,
				nextQueryAt: Date.now() + 9000,
			}),
		).toBe(current);
		expect(mergeImageResult(current, { ...current, nextQueryAt: Date.now() + 2000 })).toBe(current);
		expect(mergeImageResult(current, fixture).decision?.decision).toBe("ALLOW");
	});
	it("never exposes pending, rejected, forged-task or expired results", () => {
		const f = imageResultFixture();
		for (const decision of [
			undefined,
			{ ...f.decision!, decision: "REJECT" as const },
			{ ...f.decision!, evidence: { ...f.decision!.evidence!, requestId: "other" } },
		])
			expect(isApprovedImageResult({ ...f, decision })).toBe(false);
		expect(isApprovedImageResult(f, f.context.expiresAt + 1)).toBe(false);
	});
	it("converts proven invalid media once and retains the failed task for diagnostics", async () => {
		const f = setup();
		const { receipt: initial } = await submitImageResult(
			f.receipt.context,
			f.receipt.completion,
			f,
		);
		const invalid = {
			...initial,
			decision: {
				decision: "ERROR" as const,
				reasonCode: "MODERATION_MEDIA_INVALID",
				ruleVersion: initial.submission.ruleVersion,
				evidence: {
					requestId: initial.submission.moderationTaskId,
					models: ["nsfw-filter-2"],
					operations: 1,
					scores: {},
					seeapiFailure: {
						taskId: initial.submission.moderationTaskId,
						status: "failed" as const,
						code: "MEDIA_INVALID",
					},
				},
			},
		};
		f.submitImage.mockImplementationOnce(async (input) => ({
			...initial.submission,
			moderationTaskId: "thumbnail-review",
			idempotency: { ...initial.submission.idempotency, key: input.idempotencyKey },
		}));
		const converted = await pollImageResult(invalid, { ...f, maximumQueries: 0 });
		expect(converted.reviewInput).toBe("thumbnail");
		expect(converted.priorReview?.decision).toEqual(invalid.decision);
		expect(converted.submission.idempotency.key).not.toBe(initial.submission.idempotency.key);
		expect(f.prepare).toHaveBeenCalledOnce();
		expect(mergeImageResult(invalid, converted)).toMatchObject({ reviewInput: "thumbnail" });
		expect(mergeImageResult(converted, initial)).toBe(converted);
		for (const malformed of [
			{ ...invalid, decision: { ...invalid.decision, decision: "REJECT" as const } },
			{
				...invalid,
				decision: {
					...invalid.decision,
					evidence: { ...invalid.decision.evidence, requestId: "wrong-task" },
				},
			},
		]) {
			await pollImageResult(malformed, { ...f, maximumQueries: 0 });
		}
		expect(f.prepare).toHaveBeenCalledOnce();
	});
	it.each(["ALLOW", "REJECT", "ERROR"] as const)(
		"rechecks a verified technical failure on the same guest WebP once (%s)",
		async (verdict) => {
			const f = setup();
			const context = { ...f.receipt.context, guest: true, format: "webp" as const };
			const completion = {
				...f.receipt.completion,
				outputUrl: "https://tempfile.aiquickdraw.com/result.webp",
			};
			const { receipt: initial } = await submitImageResult(context, completion, f);
			const fail = (task: string) => ({
				decision: "ERROR" as const,
				reasonCode: "MODERATION_UNAVAILABLE",
				ruleVersion: initial.submission.ruleVersion,
				evidence: {
					requestId: task,
					models: ["nsfw-filter-2"],
					operations: 1,
					scores: {},
					seeapiFailure: { taskId: task, status: "failed" as const, code: "UNKNOWN" },
				},
			});
			const failed = { ...initial, decision: fail(initial.submission.moderationTaskId) };
			const retryTask = "rechecked-task";
			f.submitImage.mockImplementation(async (input) => ({
				...initial.submission,
				moderationTaskId: retryTask,
				idempotency: { ...initial.submission.idempotency, key: input.idempotencyKey },
			}));
			const retry = await pollImageResult(failed, { ...f, maximumQueries: 0 });
			expect(f.submitImage).toHaveBeenCalledTimes(2);
			expect(retry.submission.moderationTaskId).toBe(retryTask);
			expect(retry.submission.idempotency.key).not.toBe(initial.submission.idempotency.key);
			expect(f.submitImage.mock.calls[0]![0]).toMatchObject({
				assetUrl: f.submitImage.mock.calls[1]![0].assetUrl,
			});
			expect(retry.priorReview?.decision).toEqual(failed.decision);
			expect(mergeImageResult(failed, retry).submission).toEqual(retry.submission);
			expect(mergeImageResult(retry, failed)).toBe(retry);
			expect(isApprovedImageResult(retry)).toBe(false);
			const evidence = f.receipt.decision!.evidence!;
			f.safety.retrieveImage.mockResolvedValueOnce(
				verdict === "ERROR"
					? fail(retryTask)
					: {
							...f.receipt.decision!,
							decision: verdict,
							evidence: {
								...evidence,
								requestId: retryTask,
								seeapi: {
									...evidence.seeapi!,
									taskId: retryTask,
									flagged: verdict === "REJECT",
									nsfw: verdict === "REJECT" ? ["nudity"] : [],
								},
							},
						},
			);
			const final = await pollImageResult(retry, { ...f, wait: async () => {}, maximumQueries: 1 });
			expect(final.decision?.decision).toBe(verdict);
			expect(isApprovedImageResult(final)).toBe(verdict === "ALLOW");
			expect(f.submitImage).toHaveBeenCalledTimes(2);
		},
	);
	it("does not send a second task for changed bytes, stale expiry, uncertain lookup or confirmed rejection", async () => {
		const f = setup();
		const context = { ...f.receipt.context, guest: true, format: "webp" as const };
		const completion = {
			...f.receipt.completion,
			outputUrl: "https://tempfile.aiquickdraw.com/result.webp",
		};
		const { receipt: initial } = await submitImageResult(context, completion, f);
		const task = initial.submission.moderationTaskId;
		const failure = {
			decision: "ERROR" as const,
			reasonCode: "MODERATION_UNAVAILABLE",
			ruleVersion: initial.submission.ruleVersion,
			evidence: {
				requestId: task,
				models: ["nsfw-filter-2"],
				operations: 1,
				scores: {},
				seeapiFailure: { taskId: task, status: "failed" as const, code: "UNKNOWN" },
			},
		};
		for (const decision of [
			{ ...failure, decision: "REJECT" as const },
			{ ...failure, evidence: undefined },
			{ ...failure, evidence: { ...failure.evidence, requestId: "other" } },
		]) {
			const r = { ...initial, decision };
			expect(await pollImageResult(r, { ...f, maximumQueries: 0 })).toBe(r);
		}
		const failed = { ...initial, decision: failure };
		await pollImageResult(failed, { ...f, maximumQueries: 0, now: () => context.expiresAt });
		expect(f.prepare).toHaveBeenCalledOnce();
		f.prepare.mockResolvedValueOnce({
			assetUrl: "data:image/jpeg;base64,AA==",
			bytes: 10,
			checksum: "b".repeat(64),
		});
		expect(await pollImageResult(failed, { ...f, maximumQueries: 0 })).toBe(failed);
		expect(f.submitImage).toHaveBeenCalledOnce();
	});
	it("refuses replacement URLs and never downgrades an approved receipt", () => {
		const f = imageResultFixture();
		expect(mergeImageResult(f, { ...f, decision: undefined, approvedAt: undefined })).toBe(f);
		expect(() =>
			mergeImageResult(f, {
				...f,
				completion: { ...f.completion, outputUrl: "https://tempfile.aiquickdraw.com/changed.png" },
			}),
		).toThrow("CONFLICT");
	});
});
