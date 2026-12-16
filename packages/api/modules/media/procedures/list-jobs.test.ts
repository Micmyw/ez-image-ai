import { call } from "@orpc/server";
import { MOTION_LAYERS } from "@repo/config";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getSession: vi.fn(), read: vi.fn(), heldIds: vi.fn() }));
vi.mock("@repo/database/media-job-status", () => ({
	listOwnedHeldKiePolicyRejectionIds: mocks.heldIds,
	listOwnedImageJobs: mocks.read,
}));

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("@repo/database/client", () => ({
	getSnapshotReader: () => ({}),
}));

import { listJobs } from "./list-jobs";

function job(input: { id: string; productKey: string; inputSnapshot: Record<string, unknown> }) {
	return {
		...input,
		status: "SUCCEEDED",
		version: 2,
		creditsReserved: 17n,
		creditsCharged: 17n,
		creditsReleased: 0n,
		total: 1,
		ready: 1,
		createdAt: new Date("2026-09-07T08:00:00.000Z"),
	};
}

describe("listJobs", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getSession.mockResolvedValue({
			user: { id: "user-1" },
			session: { id: "session-1" },
		} as never);
	});

	it("counts a set only after all its layers are ready", async () => {
		const base = job({
			id: "layers",
			productKey: MOTION_LAYERS.productKey,
			inputSnapshot: { skuKey: MOTION_LAYERS.skuKey },
		});
		mocks.read.mockResolvedValue([
			{ ...base, total: 3, ready: 3 },
			{ ...base, id: "pending", total: 3, ready: 3, status: "FINALIZING" },
			{ ...base, id: "hidden", total: 4, ready: 3 },
		]);
		const result = await call(listJobs, {}, { context: { headers: new Headers() } });
		expect(result.items.map((item) => item.outputCount)).toEqual([3, 0, 0]);
	});

	it("keeps archived settlement amounts in history without replacing current settlements", async () => {
		const original = job({ id: "archived-job", productKey: "image-fast", inputSnapshot: {} });
		mocks.read.mockResolvedValue([
			{ ...original, creditsCharged: 12n, creditsReleased: 5n },
			{ ...original, id: "current-job" },
		] as never);
		const result = await call(listJobs, {}, { context: { headers: new Headers() } });
		expect(result.items).toMatchObject([
			{ id: "archived-job", creditsCharged: "12", creditsReleased: "5" },
			{ id: "current-job", creditsCharged: "17", creditsReleased: "0" },
		]);
	});

	it.each(["failed", "active"] as const)(
		"paginates %s history by the verified image outcome",
		async (status) => {
			const held = (id: string) => ({
				...job({ id, productKey: "image-gpt-image-2", inputSnapshot: {} }),
				status: "NEEDS_RECONCILIATION",
				failureCode: "RECONCILIATION_TERMINAL_UNVERIFIED",
				total: 0,
				ready: 0,
				creditsCharged: 0n,
				creditsReleased: 0n,
			});
			mocks.read
				.mockResolvedValueOnce([held("4"), held("3")])
				.mockResolvedValueOnce([held("2"), held("1")]);
			mocks.heldIds.mockImplementation(
				async (ids: string[]) => new Set(ids.filter((id) => id === "3" || id === "1")),
			);
			const result = await call(
				listJobs,
				{ status, limit: 1 },
				{ context: { headers: new Headers() } },
			);
			expect(result.items).toMatchObject([
				{
					id: status === "failed" ? "3" : "4",
					status: status === "failed" ? "FAILED" : "NEEDS_RECONCILIATION",
					creditsCharged: "0",
					creditsReleased: "0",
				},
			]);
			expect(result.nextCursor).toBeTruthy();
			expect(mocks.read).toHaveBeenCalledTimes(2);
			expect(mocks.heldIds).toHaveBeenCalledTimes(2);
		},
	);

	it("returns matrix-validated current selections and keeps legacy jobs unclassified", async () => {
		mocks.read.mockResolvedValue([
			job({
				id: "job-current",
				productKey: "image-gpt-image-2",
				inputSnapshot: {
					kind: "image-to-image",
					prompt: "Current",
					sourceAssetId: "asset-current",
					skuKey: "gpt-image-2-4k",
					aspectRatio: "4:5",
					providerModelId: "must-not-leak",
				},
			}),
			job({
				id: "job-legacy",
				productKey: "image-quality",
				inputSnapshot: {
					kind: "image-to-image",
					prompt: "Legacy",
					sourceAssetId: "asset-legacy",
					aspectRatio: "1:1",
				},
			}),
		] as never);

		const result = await call(listJobs, {}, { context: { headers: new Headers() } });

		expect(result.items).toEqual([
			expect.objectContaining({
				id: "job-current",
				productKey: "image-gpt-image-2",
				skuKey: "gpt-image-2-4k",
				aspectRatio: "4:5",
			}),
			expect.objectContaining({
				id: "job-legacy",
				productKey: "image-quality",
				skuKey: null,
				aspectRatio: null,
			}),
		]);
		expect(JSON.stringify(result)).not.toMatch(/provider|cost|prompt|sourceAsset/i);
	});

	it("shows finalizing rejections as failed only when the job has no output binding", async () => {
		const original = {
			...job({ id: "held", productKey: "image-gpt-image-2", inputSnapshot: {} }),
			status: "FINALIZING",
			failureCode: "PROVIDER_POLICY_REJECTED_NO_CHARGE",
		};
		mocks.read.mockResolvedValue([
			{ ...original, total: 0, ready: 0 },
			{
				...original,
				id: "verifying",
				total: 1,
				ready: 0,
			},
		]);
		const result = await call(listJobs, {}, { context: { headers: new Headers() } });
		expect(result.items).toMatchObject([
			{ id: "held", status: "FAILED", outputCount: 0 },
			{ id: "verifying", status: "FINALIZING", outputCount: 0 },
		]);
	});

	it("scopes a current-product filter to the authenticated user", async () => {
		mocks.read.mockResolvedValue([]);

		await call(
			listJobs,
			{ productKey: "image-seedream-5-pro", status: "succeeded" },
			{ context: { headers: new Headers() } },
		);

		expect(mocks.read.mock.calls[0]![0]).toMatchObject({
			ownerId: "user-1",
			productKey: "image-seedream-5-pro",
			status: "succeeded",
			take: 21,
		});
	});

	it("projects just three recent editor jobs without a pagination probe", async () => {
		mocks.read.mockResolvedValue([]);
		await call(listJobs, { recent: true }, { context: { headers: new Headers() } });
		expect(mocks.read).toHaveBeenCalledTimes(1);
		expect(mocks.read.mock.calls[0]![0]).toMatchObject({
			ownerId: "user-1",
			recent: true,
			take: 3,
		});
	});

	it("reads up to 50 selected jobs once, without returning prompts, evidence or preview URLs", async () => {
		const jobIds = Array.from({ length: 50 }, (_, i) => "job-" + i);
		mocks.read.mockResolvedValue([
			job({
				id: jobIds[0]!,
				productKey: "image-gpt-image-2",
				inputSnapshot: { kind: "text-to-image", prompt: "secret" },
			}),
		]);
		const responseHeaders = new Headers();
		const result = await call(
			listJobs,
			{ jobIds },
			{ context: { headers: new Headers(), responseHeaders } },
		);
		expect(responseHeaders.get("Cache-Control")).toBe("private, no-store");
		expect(mocks.read).toHaveBeenCalledTimes(1);
		expect(mocks.read.mock.calls[0]![0]).toMatchObject({ ownerId: "user-1", jobIds, take: 50 });
		expect(mocks.heldIds).not.toHaveBeenCalled();
		expect(result).toStrictEqual({
			items: [
				{
					id: jobIds[0],
					status: "SUCCEEDED",
					version: 2,
					creditsReserved: "17",
					creditsCharged: "17",
					creditsReleased: "0",
					outputCount: 1,
				},
			],
		});
	});

	it.each([
		{ jobIds: [] },
		{ jobIds: [""] },
		{ jobIds: ["a".repeat(129)] },
		{ jobIds: Array(51).fill("job") },
		{ jobIds: ["job"], cursor: "cursor" },
		{ jobIds: ["job"], limit: 1 },
		{ jobIds: ["job"], status: "active" },
		{ jobIds: ["job"], productKey: "image-gpt-image-2" },
		{ jobIds: ["job"], recent: true },
		{ recent: true, limit: 3 },
	])("rejects unbounded or mixed filters before reading any jobs", async (input) => {
		await expect(
			call(listJobs, input as never, { context: { headers: new Headers() } }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.read).not.toHaveBeenCalled();
	});
});
