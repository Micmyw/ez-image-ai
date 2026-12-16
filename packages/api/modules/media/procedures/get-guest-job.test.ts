import { call } from "@orpc/server";
import { runWithMediaJobEvents } from "@repo/jobs/realtime/context";
import { imageResultFixture } from "@repo/jobs/realtime/image-result.fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const databaseMocks = vi.hoisted(() => ({
	getGuestJobSnapshot: vi.fn(),
	getImageResultAccess: vi.fn(),
	readImageResult: vi.fn(async () => null as ReturnType<typeof imageResultFixture> | null),
}));

vi.mock("@repo/storage", () => ({
	createSignedReadUrl: vi.fn(async () => "https://storage.test/short-lived"),
}));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/media-guest-job-status", () => databaseMocks);
vi.mock("@repo/database/client", () => ({ db: {}, getSnapshotReader: () => ({}) }));
vi.mock("@repo/database/media-image-result-access", () => ({
	getImageResultAccess: databaseMocks.getImageResultAccess,
}));
vi.mock("@repo/jobs/realtime/image-result", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/jobs/realtime/image-result")>()),
	readImageResult: databaseMocks.readImageResult,
}));

import { auth } from "@repo/auth";
import { createSignedReadUrl } from "@repo/storage";

import { verifyImageResultReadUrl } from "../lib/image-result";
import { getGuestJob } from "./get-guest-job";

function stored(id: string) {
	const expires = new Date(Date.now() + 90_000);
	return {
		id,
		objectKey: "private/guest-key.png",
		verificationValidUntil: expires,
		deleteAfter: expires,
		resultExpiresAt: expires,
	};
}
afterEach(() => vi.unstubAllEnvs());

describe("getGuestJob", () => {
	it("skips access reads until approval and rechecks receipt expiry after each access read", async () => {
		const receipt = imageResultFixture();
		receipt.context.guest = true;
		receipt.context.ownerId = "guest-1";
		const expiresAt = new Date(receipt.context.expiresAt);
		databaseMocks.getGuestJobSnapshot.mockResolvedValue({
			jobId: "job-1",
			stage: "FINISHING",
			directReview: true,
			projectedDispatchAt: new Date(),
			estimateExpiresAt: expiresAt,
			resultExpiresAt: expiresAt,
			approvedResult: null,
			trialConsumed: true,
			linkReady: false,
		});
		const access = {
			ownerId: "guest-1",
			status: "FINALIZING",
			attemptId: "attempt-1",
			providerTaskId: "remote-1",
			guestExpiresAt: expiresAt,
		};
		const poll = () =>
			call(getGuestJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		databaseMocks.readImageResult
			.mockResolvedValueOnce({ ...receipt, decision: undefined, approvedAt: undefined })
			.mockResolvedValueOnce(receipt)
			.mockResolvedValueOnce(receipt);
		expect((await poll()).stage).toBe("FINISHING");
		expect(databaseMocks.getImageResultAccess).not.toHaveBeenCalled();
		databaseMocks.getImageResultAccess.mockResolvedValueOnce(access);
		const early = await poll();
		expect(early).not.toHaveProperty("directReview");
		expect(early).toMatchObject({ stage: "READY", resultAssetId: receipt.assetId });
		expect(verifyImageResultReadUrl(new URL(early.previewUrl!))).toMatchObject({
			ownerId: "guest-1",
			assetId: receipt.assetId,
			disposition: "inline",
		});
		expect(createSignedReadUrl).not.toHaveBeenCalled();
		expect(databaseMocks.getImageResultAccess).toHaveBeenCalledTimes(1);
		databaseMocks.getImageResultAccess.mockImplementationOnce(async () => {
			receipt.context.expiresAt = Date.now();
			return access;
		});
		expect((await poll()).stage).toBe("FINISHING");
		expect(databaseMocks.getImageResultAccess).toHaveBeenCalledTimes(2);
		expect(databaseMocks.getGuestJobSnapshot).toHaveBeenCalledTimes(3);
	});
	it.each(["WAITING", "EDITING", "FINISHING", "READY", "EXPIRED", "FAILED", "REJECTED"])(
		"does not wake the delivery hub or query early access for %s",
		async (stage) => {
			const resultAssetId = stage === "READY" ? "saved-watermarked" : null;
			databaseMocks.getGuestJobSnapshot.mockResolvedValueOnce({
				jobId: "job-1",
				stage,
				projectedDispatchAt: new Date(),
				estimateExpiresAt: new Date(),
				resultExpiresAt: new Date(Date.now() + 60_000),
				approvedResult: resultAssetId ? stored(resultAssetId) : null,
				trialConsumed: true,
				linkReady: false,
			});
			vi.stubEnv("MEDIA_JOB_EVENTS_ENABLED", "true");
			const result = await runWithMediaJobEvents({ idFromName: vi.fn(), get: vi.fn() }, () =>
				call(getGuestJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
			);
			expect(result.eventsEnabled).toBe(
				["WAITING", "EDITING", "FINISHING"].includes(stage) ? true : undefined,
			);
			expect(result).toMatchObject({ stage, resultAssetId });
			expect(databaseMocks.readImageResult).not.toHaveBeenCalled();
			expect(createSignedReadUrl).toHaveBeenCalledTimes(stage === "READY" ? 1 : 0);
			if (stage !== "READY") expect(result.previewUrl).toBeUndefined();
			expect(databaseMocks.getImageResultAccess).not.toHaveBeenCalled();
		},
	);
	it("shows a verified provider rejection to the guest without disclosing private evidence", async () => {
		databaseMocks.getGuestJobSnapshot.mockResolvedValue({
			jobId: "job-1",
			stage: "REJECTED",
			providerPolicyRejected: true,
			projectedDispatchAt: new Date("2035-01-01T00:00:00Z"),
			estimateExpiresAt: new Date("2035-01-01T00:01:00Z"),
			resultExpiresAt: new Date("2035-01-02T00:00:00Z"),
			approvedResult: null,
			trialConsumed: true,
			linkReady: false,
		});
		const result = await call(
			getGuestJob,
			{ jobId: "job-1" },
			{ context: { headers: new Headers() } },
		);
		expect(result).toMatchObject({
			stage: "REJECTED",
			trialConsumed: true,
			resultAssetId: null,
			safety: { outcome: "blocked", reason: "restrictedContent", providerRejection: true },
		});
	});

	it("returns only the public preset header from this owner's frozen prompt", async () => {
		const header =
			"Coastal artwork preset gta-coastal-v1. Task wallpaper. Scene beach-sunset. Input photo. Format phone. Portrait right.";
		databaseMocks.getGuestJobSnapshot.mockResolvedValue({
			jobId: "job-1",
			stage: "READY",
			projectedDispatchAt: new Date("2035-01-01T00:00:00Z"),
			estimateExpiresAt: new Date("2035-01-01T00:01:00Z"),
			resultExpiresAt: new Date("2035-01-02T00:00:00Z"),
			approvedResult: stored("output"),
			trialConsumed: true,
			linkReady: true,
			inputPrompt: `${header}\n\nPrivate text and customer name and sourceAssetId`,
			versionSelection: {
				productKey: "image-gpt-image-2",
				skuKey: "gpt-image-2-1k",
				aspectRatio: "1:1",
			},
		});
		const result = await call(
			getGuestJob,
			{ jobId: "job-1" },
			{ context: { headers: new Headers() } },
		);
		expect(result.toolPrompt).toBe(header);
		expect(result.versionSelection).toEqual({
			productKey: "image-gpt-image-2",
			skuKey: "gpt-image-2-1k",
			aspectRatio: "1:1",
		});
		expect(JSON.stringify(result)).not.toMatch(
			/Private text|customer name|sourceAssetId|inputPrompt/,
		);
	});
	it.each([
		["REJECTED", "SEEAPI_CONTENT_NOT_ALLOWED", false, "blocked", "restrictedContent"],
		["REJECTED", "SEEAPI_CONTENT_NOT_ALLOWED", true, "blocked", "sexualContent"],
		["REJECTED", "SEXUAL_CONTENT", true, "blocked", "sexualContent"],
		["REJECTED", "SEXUAL_CONTENT", false, "blocked", "restrictedContent"],
		["REVIEW", "SEEAPI_CONTENT_NOT_ALLOWED", false, "unavailable", null],
		["ERROR", "SEEAPI_CONTENT_NOT_ALLOWED", true, "unavailable", null],
	])(
		"explains a guest output %s (%s) without exposing diagnostics",
		async (status, reasonCode, sexualContentConfirmed, outcome, reason) => {
			databaseMocks.getGuestJobSnapshot.mockResolvedValue({
				jobId: "job-1",
				stage: "FAILED",
				projectedDispatchAt: new Date("2035-01-01T00:00:00Z"),
				estimateExpiresAt: new Date("2035-01-01T00:01:00Z"),
				resultExpiresAt: new Date("2035-01-02T00:00:00Z"),
				approvedResult: null,
				trialConsumed: true,
				linkReady: true,
				outputSafety: {
					status,
					reasonCode,
					...(sexualContentConfirmed ? { sexualContentConfirmed } : {}),
					rawEnvelope: { private: "detail" },
				},
			});
			const result = await call(
				getGuestJob,
				{ jobId: "job-1" },
				{ context: { headers: new Headers() } },
			);
			expect(result).toMatchObject({
				stage: "FAILED",
				resultAssetId: null,
				trialConsumed: true,
				safety: { outcome, reason },
			});
			expect(JSON.stringify(result)).not.toMatch(
				/seeapi|SEXUAL_CONTENT|rawEnvelope|private|reasonCode|sexualContentConfirmed/i,
			);
		},
	);
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "snapshot-test-secret-only".repeat(3));
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://site.test");
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "guest-1", isAnonymous: true },
			session: { id: "guest-session-1", userId: "guest-1" },
		} as never);
	});

	it("binds a linked early preview to the registered reader and limits it to the trial deadline", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValueOnce({
			user: { id: "registered", isAnonymous: false },
			session: { id: "reg-session", userId: "registered" },
		} as never);
		const receipt = imageResultFixture();
		receipt.context.guest = true;
		const expires = new Date(Date.now() + 12_000);
		databaseMocks.getGuestJobSnapshot.mockResolvedValueOnce({
			jobId: "job-1",
			stage: "EDITING",
			directReview: true,
			projectedDispatchAt: new Date(),
			estimateExpiresAt: expires,
			resultExpiresAt: expires,
			approvedResult: null,
			trialConsumed: false,
			linkReady: false,
		});
		databaseMocks.readImageResult.mockResolvedValueOnce(receipt);
		databaseMocks.getImageResultAccess.mockResolvedValueOnce({
			ownerId: receipt.context.ownerId,
			status: "FINALIZING",
			attemptId: receipt.context.attemptId,
			providerTaskId: receipt.completion.providerTaskId,
			grantedUserId: "registered",
			guestExpiresAt: expires,
		});
		const result = await call(
			getGuestJob,
			{ jobId: "job-1" },
			{ context: { headers: new Headers() } },
		);
		expect(databaseMocks.getGuestJobSnapshot).toHaveBeenCalledWith(
			expect.objectContaining({ registeredUserId: "registered", jobId: "job-1" }),
			expect.anything(),
		);
		expect(databaseMocks.getGuestJobSnapshot.mock.calls[0]![0]).not.toHaveProperty("ownerId");
		expect(verifyImageResultReadUrl(new URL(result.previewUrl!))).toMatchObject({
			ownerId: "registered",
			assetId: receipt.assetId,
			expires: expires.getTime(),
		});
		expect(createSignedReadUrl).not.toHaveBeenCalled();
	});
	it.each([undefined, true] as const)(
		"checks ownership even when knownInput is %s",
		async (knownInput) => {
			databaseMocks.getGuestJobSnapshot.mockResolvedValueOnce(null);
			const responseHeaders = new Headers();
			await expect(
				call(
					getGuestJob,
					{ jobId: "job-1", knownInput },
					{ context: { headers: new Headers(), responseHeaders } },
				),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(databaseMocks.getGuestJobSnapshot).toHaveBeenCalledWith(
				expect.objectContaining({ jobId: "job-1", ownerId: "guest-1", knownInput }),
				expect.anything(),
			);
			expect(responseHeaders.get("cache-control")).toBe("private, no-store");
			expect(databaseMocks.readImageResult).not.toHaveBeenCalled();
			expect(databaseMocks.getImageResultAccess).not.toHaveBeenCalled();
			expect(createSignedReadUrl).not.toHaveBeenCalled();
		},
	);
	it.each(["verificationValidUntil", "deleteAfter", "resultExpiresAt"])(
		"does not sign if %s expired while reading approval",
		async (deadline) => {
			databaseMocks.getGuestJobSnapshot.mockResolvedValueOnce({
				jobId: "job-1",
				stage: "READY",
				projectedDispatchAt: new Date(),
				estimateExpiresAt: new Date(),
				resultExpiresAt: new Date(Date.now() + 60_000),
				approvedResult: { ...stored("output"), [deadline]: new Date(0) },
				trialConsumed: true,
				linkReady: false,
			});
			const result = await call(
				getGuestJob,
				{ jobId: "job-1" },
				{ context: { headers: new Headers() } },
			);
			expect(result.previewUrl).toBeNull();
			expect(createSignedReadUrl).not.toHaveBeenCalled();
		},
	);
	it("does not retry a failed signature behind the user's back or disclose a private key", async () => {
		databaseMocks.getGuestJobSnapshot.mockResolvedValueOnce({
			jobId: "job-1",
			stage: "READY",
			projectedDispatchAt: new Date(),
			estimateExpiresAt: new Date(),
			resultExpiresAt: new Date(Date.now() + 60_000),
			approvedResult: stored("output"),
			trialConsumed: true,
			linkReady: false,
		});
		vi.mocked(createSignedReadUrl).mockRejectedValueOnce(new Error("private/guest-key.png"));
		const result = await call(
			getGuestJob,
			{ jobId: "job-1" },
			{ context: { headers: new Headers() } },
		);
		expect(result.previewUrl).toBeNull();
		expect(JSON.stringify(result)).not.toContain("guest-key");
		expect(createSignedReadUrl).toHaveBeenCalledTimes(1);
	});

	it("signs an approved watermarked preview directly without exposing the storage record", async () => {
		databaseMocks.getGuestJobSnapshot.mockResolvedValue({
			jobId: "job-1",
			stage: "READY",
			projectedDispatchAt: new Date("2026-08-28T00:00:00.000Z"),
			estimateExpiresAt: new Date("2026-08-28T00:01:00.000Z"),
			resultExpiresAt: new Date("2035-08-29T00:00:00.000Z"),
			approvedResult: stored("guest-output-1"),
			trialConsumed: true,
			linkReady: true,
		});

		const result = await call(
			getGuestJob,
			{ jobId: "job-1" },
			{ context: { headers: new Headers() } },
		);

		expect(result).toEqual({
			jobId: "job-1",
			stage: "READY",
			projectedDispatchAt: "2026-08-28T00:00:00.000Z",
			estimateExpiresAt: "2026-08-28T00:01:00.000Z",
			resultExpiresAt: "2035-08-29T00:00:00.000Z",
			resultAssetId: "guest-output-1",
			watermarked: true,
			previewUrl: "https://storage.test/short-lived",
			trialConsumed: true,
			linkReady: true,
		});
		expect(JSON.stringify(result)).not.toMatch(
			/objectKey|guest-key|approvedResult|provider|model|cost/i,
		);
		expect(createSignedReadUrl).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				key: "private/guest-key.png",
				responseContentDisposition: "inline",
				expiresIn: expect.any(Number),
			}),
		);
		expect(vi.mocked(createSignedReadUrl).mock.calls[0]![0].expiresIn).toBeLessThanOrEqual(90);
	});
});
