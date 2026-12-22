import { call, ORPCError } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	getImageEditSessionForOwner: vi.fn(),
}));

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("@repo/database/media-edit-sessions", () => ({
	getImageEditSessionForOwner: mocks.getImageEditSessionForOwner,
}));
vi.mock("@repo/database/client", () => ({ getSnapshotReader: () => ({}) }));

import { getEditSession } from "./get-edit-session";

describe("getEditSession", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getSession.mockResolvedValue({
			user: { id: "user-1" },
			session: { id: "auth-session-1" },
		} as never);
	});

	it.each(["SUCCEEDED", "FINALIZING"])(
		"returns an editable private prompt timeline for %s without provider, model, cost, or signed URLs",
		async (status) => {
			mocks.getImageEditSessionForOwner.mockResolvedValue({
				id: "session-1",
				ownerType: "USER",
				ownerId: "user-1",
				rootAssetId: "asset-root",
				title: "Hero revisions",
				createdAt: new Date("2026-08-25T00:00:00.000Z"),
				updatedAt: new Date("2026-08-25T02:00:00.000Z"),
				jobs: [
					{
						id: "job-root",
						parentJobId: null,
						productKey: "image-fast",
						status,
						credits: "4",
						inputSnapshot: {
							kind: "image-to-image",
							prompt: "Make the background warm",
							sourceAssetId: "asset-root",
						},
						pricingSnapshot: { providerModelId: "must-not-leak", costMicros: "42" },
						createdAt: new Date("2026-08-25T00:01:00.000Z"),
						reservation: { settledAmount: 4n, releasedAmount: 0n },
						outputId: "asset-output-1",
						mimeType: "image/png",
						deleted: false,
					},
					{
						id: "job-child-failed",
						parentJobId: "job-root",
						productKey: "image-gpt-image-2",
						status: "FAILED",
						credits: "11",
						inputSnapshot: {
							kind: "image-to-image",
							prompt: "Try a softer shadow",
							aspectRatio: "16:9",
							skuKey: "gpt-image-2-2k",
							sourceAssetId: "asset-output-1",
						},
						createdAt: new Date("2026-08-25T00:02:00.000Z"),
						reservation: { settledAmount: 0n, releasedAmount: 11n },
						deleted: true,
						outputId: null,
						mimeType: "image/png",
					},
				],
			});

			const result = await call(
				getEditSession,
				{ sessionId: "session-1" },
				{ context: { headers: new Headers() } },
			);

			expect(result).toMatchObject({
				id: "session-1",
				title: "Hero revisions",
				rootAssetId: "asset-root",
				versions: [
					{
						id: "job-root",
						parentJobId: null,
						productKey: "image-fast",
						prompt: "Make the background warm",
						sourceAssetId: "asset-root",
						credits: "4",
						status,
						output: { state: "READY", assetId: "asset-output-1" },
						canEditAgain: true,
					},
					{
						id: "job-child-failed",
						parentJobId: "job-root",
						productKey: "image-gpt-image-2",
						prompt: "Try a softer shadow",
						aspectRatio: "16:9",
						skuKey: "gpt-image-2-2k",
						credits: "11",
						status: "FAILED",
						output: { state: "DELETED", assetId: null },
						canEditAgain: false,
					},
				],
			});
			const serialized = JSON.stringify(result);
			expect(serialized).not.toMatch(/provider|model|cost|objectKey|https?:\/\//i);
			expect(mocks.getImageEditSessionForOwner).toHaveBeenCalledWith(
				{
					ownerType: "USER",
					ownerId: "user-1",
					sessionId: "session-1",
					verification: expect.objectContaining({ now: expect.any(Date) }),
				},
				expect.anything(),
			);
		},
	);

	it("returns the same NOT_FOUND boundary for a session outside the current owner", async () => {
		mocks.getImageEditSessionForOwner.mockResolvedValue(null);

		await expect(
			call(
				getEditSession,
				{ sessionId: "session-foreign" },
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" } satisfies Partial<ORPCError<string, unknown>>);
	});
	it("includes the reference ID in an owner's two-image history without exposing either receipt", async () => {
		const sourceAssetId = crypto.randomUUID();
		const referenceAssetId = crypto.randomUUID();
		mocks.getImageEditSessionForOwner.mockResolvedValue({
			id: "session-1",
			rootAssetId: sourceAssetId,
			title: "Revision",
			createdAt: new Date(),
			updatedAt: new Date(),
			jobs: [
				{
					id: "job-root",
					parentJobId: null,
					productKey: "image-gpt-image-2",
					status: "SUCCEEDED",
					credits: "5",
					inputSnapshot: {
						kind: "image-to-image",
						prompt: "Edit",
						sourceAssetId,
						referenceAssetId,
						skuKey: "gpt-image-2-1k",
						aspectRatio: "1:1",
						temporaryReference: { checksum: "private" },
						referenceTemporary: { checksum: "private" },
					},
					createdAt: new Date(),
					outputId: "asset-output",
					mimeType: "image/png",
					deleted: false,
				},
			],
		});
		const result = await call(
			getEditSession,
			{ sessionId: "session-1" },
			{ context: { headers: new Headers() } },
		);
		expect(result.versions[0]).toMatchObject({ sourceAssetId, referenceAssetId });
		expect(JSON.stringify(result)).not.toContain("private");
	});
	it.each(["image/gif", "image/svg+xml"])(
		"keeps %s visible in history without allowing an incompatible edit input",
		async (mimeType) => {
			mocks.getImageEditSessionForOwner.mockResolvedValue({
				id: "session-1",
				rootAssetId: "asset-root",
				title: "New output",
				createdAt: new Date(),
				updatedAt: new Date(),
				jobs: [
					{
						id: "job-root",
						parentJobId: null,
						productKey: "image-gpt-image-2-6-flare",
						status: "SUCCEEDED",
						credits: "80",
						inputSnapshot: {
							kind: "image-to-image",
							prompt: "Animate a leaf",
							sourceAssetId: "asset-root",
							skuKey: "gpt-image-2-6-flare-1k",
							aspectRatio: "1:1",
						},
						createdAt: new Date(),
						outputId: "asset-output-1",
						mimeType,
						deleted: false,
					},
				],
			});
			const result = await call(
				getEditSession,
				{ sessionId: "session-1" },
				{ context: { headers: new Headers() } },
			);
			expect(result.versions[0]).toMatchObject({
				output: { state: "READY", assetId: "asset-output-1" },
				canEditAgain: false,
			});
		},
	);
});
