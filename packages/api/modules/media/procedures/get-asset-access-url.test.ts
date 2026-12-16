import { call, ORPCError } from "@orpc/server";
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
	createSignedReadUrl: vi.fn(async () => "https://storage.test/private-asset"),
}));
vi.mock("@repo/database/client", () => ({ db: {}, getSnapshotReader: () => ({}) }));
vi.mock("../lib/asset-authorization", () => ({
	currentMediaAssetVerificationBoundary: vi.fn(() => ({
		provider: "test",
		ruleVersion: "rule-v1",
		policyVersion: "policy-v1",
	})),
	requireReadyOwnedMediaAsset: vi.fn(),
}));

import { auth } from "@repo/auth";
import { createSignedReadUrl } from "@repo/storage";

import { requireReadyOwnedMediaAsset } from "../lib/asset-authorization";
import { verifyImageResultReadUrl } from "../lib/image-result";
import { getAssetAccessUrl } from "./get-asset-access-url";

describe("getAssetAccessUrl", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-24T00:00:00.000Z"));
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "user-1" },
			session: { id: "auth-session-1" },
		} as never);
		vi.mocked(requireReadyOwnedMediaAsset).mockResolvedValue({
			id: "asset-1",
			objectKey: "users/user-1/assets/asset-1/original.png",
			verificationValidUntil: new Date("2026-08-24T00:02:00.000Z"),
		} as never);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("signs a stored output without contacting the receipt hub, even for a direct result id", async () => {
		const {
			assetId,
			context: { jobId },
		} = imageResultFixture();
		vi.mocked(requireReadyOwnedMediaAsset).mockResolvedValueOnce({
			id: assetId,
			objectKey: `users/user-1/assets/${assetId}/original.png`,
			verificationValidUntil: new Date(Date.now() + 120_000),
		} as never);
		const responseHeaders = new Headers();
		await expect(
			call(
				getAssetAccessUrl,
				{ assetId, jobId, disposition: "attachment" },
				{ context: { headers: new Headers(), responseHeaders } },
			),
		).resolves.toMatchObject({
			assetId,
			expiresIn: 120,
			url: "https://storage.test/private-asset",
		});
		expect(responseHeaders.get("Cache-Control")).toContain("no-store");
		expect(hub.receipt).not.toHaveBeenCalled();
		expect(hub.access).not.toHaveBeenCalled();
	});

	it.each(["NOT_FOUND", "ASSET_SAFETY_PENDING"])(
		"allows only the exact current direct result before import (%s)",
		async (reason) => {
			vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
			vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "early-access-test-provider-original-secret");
			const receipt = imageResultFixture();
			const {
				assetId,
				context: { jobId, ownerId, attemptId },
			} = receipt;
			vi.mocked(requireReadyOwnedMediaAsset).mockRejectedValueOnce(
				reason === "NOT_FOUND"
					? new ORPCError("NOT_FOUND")
					: new ORPCError("PRECONDITION_FAILED", { message: reason }),
			);
			hub.receipt.mockResolvedValueOnce(receipt);
			const expires = Date.now() + 22_000;
			hub.access.mockResolvedValueOnce({
				ownerId,
				attemptId,
				providerTaskId: receipt.completion.providerTaskId,
				status: "FINALIZING",
				assetStatus: "VERIFYING",
				verificationValidUntil: new Date(Date.now() + 40_000),
				deleteAfter: new Date(expires),
			});
			const grant = await call(
				getAssetAccessUrl,
				{ assetId, jobId, disposition: "attachment" },
				{ context: { headers: new Headers() } },
			);
			expect(verifyImageResultReadUrl(new URL(grant.url))).toMatchObject({
				assetId,
				jobId,
				ownerId,
				expires,
				disposition: "attachment",
			});
			expect(hub.receipt).toHaveBeenCalledExactlyOnceWith(jobId, "approved");
			expect(hub.access).toHaveBeenCalledOnce();
			expect(createSignedReadUrl).not.toHaveBeenCalled();
		},
	);

	it.each(["ASSET_CONTENT_NOT_ALLOWED", "ASSET_SAFETY_UNAVAILABLE"])(
		"never substitutes an early receipt on %s",
		async (message) => {
			const receipt = imageResultFixture();
			vi.mocked(requireReadyOwnedMediaAsset).mockRejectedValueOnce(
				new ORPCError("PRECONDITION_FAILED", { message }),
			);
			await expect(
				call(
					getAssetAccessUrl,
					{ assetId: receipt.assetId, jobId: receipt.context.jobId, disposition: "inline" },
					{ context: { headers: new Headers() } },
				),
			).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message });
			expect(hub.receipt).not.toHaveBeenCalled();
			expect(createSignedReadUrl).not.toHaveBeenCalled();
		},
	);

	it("never signs a URL beyond the moderation evidence lifetime", async () => {
		await expect(
			call(
				getAssetAccessUrl,
				{ assetId: "asset-1", disposition: "inline" },
				{ context: { headers: new Headers() } },
			),
		).resolves.toMatchObject({ assetId: "asset-1", expiresIn: 120 });
		expect(createSignedReadUrl).toHaveBeenCalledWith(expect.objectContaining({ expiresIn: 120 }));
	});

	it("fails closed if the evidence expires between authorization and signing", async () => {
		vi.mocked(requireReadyOwnedMediaAsset).mockResolvedValue({
			id: "asset-1",
			objectKey: "users/user-1/assets/asset-1/original.png",
			verificationValidUntil: new Date("2026-08-24T00:00:00.000Z"),
		} as never);

		await expect(
			call(
				getAssetAccessUrl,
				{ assetId: "asset-1", disposition: "inline" },
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		expect(createSignedReadUrl).not.toHaveBeenCalled();
	});

	it("authorizes every preview and download against the authenticated owner", async () => {
		await call(
			getAssetAccessUrl,
			{ assetId: "asset-1", disposition: "attachment" },
			{ context: { headers: new Headers() } },
		);

		expect(requireReadyOwnedMediaAsset).toHaveBeenCalledWith("asset-1", "user-1");
		expect(createSignedReadUrl).toHaveBeenCalledWith(
			expect.objectContaining({
				responseContentDisposition: 'attachment; filename="asset-1.png"',
			}),
		);
	});

	it("does not treat a guest grant as ownership or sign a missing asset", async () => {
		vi.mocked(requireReadyOwnedMediaAsset).mockRejectedValue(new ORPCError("NOT_FOUND"));
		await expect(
			call(
				getAssetAccessUrl,
				{ assetId: "guest-output-1", disposition: "inline" },
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(hub.receipt).not.toHaveBeenCalled();
		expect(createSignedReadUrl).not.toHaveBeenCalled();
	});
});
