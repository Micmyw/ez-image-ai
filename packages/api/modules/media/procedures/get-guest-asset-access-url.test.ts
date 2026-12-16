import { call } from "@orpc/server";
import { imageResultFixture } from "@repo/jobs/realtime/image-result.fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hub = vi.hoisted(() => ({ receipt: vi.fn(), access: vi.fn() }));
vi.mock("@repo/jobs/realtime/image-result", async (load) => ({
	...(await load<typeof import("@repo/jobs/realtime/image-result")>()),
	readImageResult: hub.receipt,
}));
vi.mock("@repo/database/media-image-result-access", () => ({ getImageResultAccess: hub.access }));

vi.mock("@repo/auth", () => ({
	auth: { api: { getSession: vi.fn() } },
}));
vi.mock("@repo/storage", () => ({
	createSignedReadUrl: vi.fn(async () => "https://storage.test/guest-result"),
}));
vi.mock("@repo/database/media-guest-job-status", () => ({
	getGuestJobSnapshot: vi.fn(),
}));
vi.mock("@repo/database/client", () => ({ db: {}, getSnapshotReader: () => ({}) }));
vi.mock("../lib/asset-authorization", () => ({
	currentMediaAssetVerificationBoundary: vi.fn(() => ({
		provider: "test",
		ruleVersion: "rule-v1",
		policyVersion: "policy-v1",
	})),
}));

import { auth } from "@repo/auth";
import { getGuestJobSnapshot } from "@repo/database/media-guest-job-status";
import { createSignedReadUrl } from "@repo/storage";
import { verifyProviderOriginalReadUrl } from "@repo/storage/lib/provider-original-access";

import { getGuestAssetAccessUrl } from "./get-guest-job";

function snapshot(
	approvedResult: NonNullable<Awaited<ReturnType<typeof getGuestJobSnapshot>>>["approvedResult"],
) {
	const expires = new Date(Date.now() + 90_000);
	return {
		jobId: "job-1",
		stage: approvedResult ? ("READY" as const) : ("FINISHING" as const),
		projectedDispatchAt: new Date(),
		estimateExpiresAt: expires,
		resultExpiresAt: expires,
		approvedResult,
		trialConsumed: true,
		linkReady: false,
	};
}

describe("getGuestAssetAccessUrl", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-24T00:00:00.000Z"));
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "guest-1", isAnonymous: true },
			session: { id: "anonymous-session-1", userId: "guest-1" },
		} as never);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("uses the stored watermarked delivery without loading an early receipt", async () => {
		const {
			assetId,
			context: { jobId },
		} = imageResultFixture();
		const until = new Date(Date.now() + 30_000);
		vi.mocked(getGuestJobSnapshot).mockResolvedValueOnce(
			snapshot({
				id: assetId,
				objectKey: "private/watermarked.png",
				verificationValidUntil: until,
				deleteAfter: until,
				resultExpiresAt: until,
			}),
		);
		const responseHeaders = new Headers();
		await expect(
			call(
				getGuestAssetAccessUrl,
				{ jobId, assetId, disposition: "attachment" },
				{ context: { headers: new Headers(), responseHeaders } },
			),
		).resolves.toEqual({ assetId, expiresIn: 30, url: "https://storage.test/guest-result" });
		expect(responseHeaders.get("Cache-Control")).toContain("no-store");
		expect(hub.receipt).not.toHaveBeenCalled();
	});

	it("bounds a pre-import download by the current guest trial, even when the receipt lives longer", async () => {
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "early-access-test-provider-original-secret");
		const receipt = imageResultFixture();
		receipt.context.guest = true;
		receipt.context.ownerId = "guest-1";
		vi.mocked(getGuestJobSnapshot).mockResolvedValueOnce({ ...snapshot(null), directReview: true });
		hub.receipt.mockResolvedValueOnce(receipt);
		hub.access.mockResolvedValueOnce({
			ownerId: receipt.context.ownerId,
			attemptId: receipt.context.attemptId,
			providerTaskId: receipt.completion.providerTaskId,
			status: "FINALIZING",
			guestExpiresAt: new Date(Date.now() + 12_000),
		});
		const result = await call(
			getGuestAssetAccessUrl,
			{ jobId: receipt.context.jobId, assetId: receipt.assetId, disposition: "attachment" },
			{ context: { headers: new Headers() } },
		);
		expect(result.expiresIn).toBe(12);
		expect(new URL(result.url).searchParams.has("result")).toBe(true);
		expect(hub.access).toHaveBeenCalledOnce();
		expect(createSignedReadUrl).not.toHaveBeenCalled();
	});

	it.each(["missing", "mismatch", "pending"] as const)(
		"does not wake the hub on a %s stored authorization",
		async (scenario) => {
			const {
				assetId,
				context: { jobId },
			} = imageResultFixture();
			const until = new Date(Date.now() + 45_000);
			vi.mocked(getGuestJobSnapshot).mockResolvedValueOnce(
				scenario === "missing"
					? null
					: snapshot(
							scenario === "pending"
								? null
								: {
										id: "other",
										objectKey: "private/other.png",
										verificationValidUntil: until,
										deleteAfter: until,
										resultExpiresAt: until,
									},
						),
			);
			await expect(
				call(
					getGuestAssetAccessUrl,
					{ jobId, assetId, disposition: "inline" },
					{ context: { headers: new Headers() } },
				),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(hub.receipt).not.toHaveBeenCalled();
			expect(createSignedReadUrl).not.toHaveBeenCalled();
		},
	);

	it.each([
		["deleteAfter", 0],
		["resultExpiresAt", 1],
		["verificationValidUntil", 1],
	] as const)("denies a linked result when %s elapses before signing", async (field, seconds) => {
		vi.mocked(auth.api.getSession).mockResolvedValueOnce({
			user: { id: "registered" },
			session: { userId: "registered" },
		} as never);
		const expires = new Date(Date.now() + 120_000);
		vi.mocked(getGuestJobSnapshot).mockImplementationOnce(async () => {
			const limit = new Date(Date.now() + seconds * 1_000);
			vi.advanceTimersByTime(1_000);
			return snapshot({
				id: "asset",
				guestGrantId: "grant-1",
				objectKey: "private/guest.png",
				verificationValidUntil: expires,
				deleteAfter: expires,
				resultExpiresAt: expires,
				[field]: limit,
			});
		});
		await expect(
			call(
				getGuestAssetAccessUrl,
				{ jobId: "job-1", assetId: "asset", disposition: "attachment" },
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		expect(hub.receipt).not.toHaveBeenCalled();
		expect(createSignedReadUrl).not.toHaveBeenCalled();
	});

	it("issues the linked grant in one authorized snapshot, bounded by deletion", async () => {
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "early-access-test-provider-original-secret");
		vi.mocked(auth.api.getSession).mockResolvedValueOnce({
			user: { id: "registered" },
			session: { userId: "registered" },
		} as never);
		const {
			assetId,
			context: { jobId },
		} = imageResultFixture();
		const expires = new Date(Date.now() + 120_000);
		vi.mocked(getGuestJobSnapshot).mockResolvedValueOnce(
			snapshot({
				id: assetId,
				guestGrantId: "grant-1",
				objectKey: `provider-original-v1/users/guest-1/assets/${assetId}/original.png`,
				verificationValidUntil: expires,
				deleteAfter: new Date(Date.now() + 45_000),
				resultExpiresAt: expires,
			}),
		);
		const result = await call(
			getGuestAssetAccessUrl,
			{ jobId, assetId, disposition: "attachment" },
			{ context: { headers: new Headers() } },
		);
		expect(result.expiresIn).toBe(45);
		expect(getGuestJobSnapshot).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ registeredUserId: "registered", jobId, assetId }),
			expect.anything(),
		);
		expect(vi.mocked(getGuestJobSnapshot).mock.calls[0]![0]).not.toHaveProperty("ownerId");
		expect(hub.receipt).not.toHaveBeenCalled();
		expect(hub.access).not.toHaveBeenCalled();
		expect(verifyProviderOriginalReadUrl(new URL(result.url))).toMatchObject({
			guestGrantId: "grant-1",
		});
	});
});
