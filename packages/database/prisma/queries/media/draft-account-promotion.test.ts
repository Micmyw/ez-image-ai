import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./effective-subscription", () => ({ findEffectivePaidSubscription: async () => null }));

vi.mock("../../client", () => ({
	getDatabaseClient: vi.fn(),
}));

import {
	claimGenerationDraftTransaction,
	claimGuestGenerationDraftTransaction,
	transferGuestGenerationDraftToRegisteredUserInTransaction,
} from "./drafts";

const now = new Date("2026-10-19T12:00:00Z");
function fixture(
	assetPatch: Record<string, unknown> = {},
	draftPatch: Record<string, unknown> = {},
) {
	const asset = {
		id: "asset",
		ownerId: "guest",
		kind: "INPUT",
		status: "READY",
		deletedAt: null,
		retentionClass: "GUEST_TRIAL",
		deleteAfter: new Date(now.getTime() + 60_000),
		objectKey: "final-key",
		byteSize: 10n,
		...assetPatch,
	};
	const draft = {
		id: "draft",
		assetId: "asset",
		status: "SUBMITTED",
		ownerId: "guest",
		submittedByUserId: "guest",
		expiresAt: new Date(now.getTime() + 60_000),
		productKey: "image-nano-banana-2-lite",
		inputSnapshot: {
			kind: "image-to-image",
			prompt: "Keep the subject",
			skuKey: "nano-banana-2-lite-1k",
			aspectRatio: "auto",
		},
		...draftPatch,
	};
	const tx = {
		$executeRaw: vi.fn(async () => 1),
		$queryRaw: vi.fn(async (sql: TemplateStringsArray) => {
			const query = sql.join("?");
			if (query.includes("FROM generation_draft")) return [{ ...draft, disabledKeys: [] }];
			if (query.includes("FROM media_asset")) return asset.deletedAt ? [] : [asset];
			if (query.includes("LEFT JOIN storage_usage_reservation"))
				return [
					{
						referenceKey: "media-upload:session",
						id: "reservation",
						ownerType: "USER",
						ownerId: "guest",
						status: "COMMITTED",
						bytes: 10n,
					},
				];
			if (query.includes("outbox_event")) return [];
			throw new Error("Unexpected raw query");
		}),
		user: { findUnique: vi.fn(async () => ({ isAnonymous: false })) },
		generationDraft: {
			findFirst: vi.fn(async ({ where }) => {
				if (
					(where.assetId && typeof where.id !== "string") ||
					(where.expiresAt && draft.expiresAt <= where.expiresAt.gt) ||
					(where.ownerId && draft.ownerId !== where.ownerId)
				)
					return null;
				return { ...draft };
			}),
			updateMany: vi.fn(async ({ data }) => {
				Object.assign(draft, data);
				return { count: 1 };
			}),
		},
		mediaAsset: {
			updateMany: vi.fn(async ({ where, data }) => {
				if (asset.status !== where.status || asset.deletedAt) return { count: 0 };
				Object.assign(asset, data);
				return { count: 1 };
			}),
		},
		guestMediaTrial: { findFirst: vi.fn(async () => null) },
		generationJobAsset: { findFirst: vi.fn(async () => null) },
		storageUsageReservation: {
			aggregate: vi.fn(async () => ({ _sum: { bytes: 0n } })),
			update: vi.fn(async () => undefined),
		},
		outboxEvent: {
			create: vi.fn(async () => undefined),
			updateMany: vi.fn(async () => ({ count: 1 })),
		},
	};
	return { asset, tx };
}
const input = { draftId: "draft", anonymousOwnerId: "guest", registeredUserId: "account", now };
afterEach(() => vi.unstubAllEnvs());
describe("retired same-key guest input retention", () => {
	it.each(["READY", "VERIFYING"])(
		"preserves the original %s guest deadline when the new copy protocol is off",
		async (status) => {
			vi.stubEnv("ACCOUNT_INPUT_PROMOTION_ENABLED", "true");
			vi.stubEnv("ACCOUNT_INPUT_COPY_ENABLED", "false");
			const { asset, tx } = fixture({ status });
			const deadline = asset.deleteAfter;
			await transferGuestGenerationDraftToRegisteredUserInTransaction(input, tx as never);
			expect(asset).toMatchObject({
				ownerId: "account",
				retentionClass: "GUEST_TRIAL",
				deleteAfter: deadline,
				status,
			});
			expect(tx.outboxEvent.updateMany).not.toHaveBeenCalled();
		},
	);
	it("cannot transfer a cleanup tombstone", async () => {
		vi.stubEnv("ACCOUNT_INPUT_PROMOTION_ENABLED", "true");
		const { tx } = fixture({ status: "DELETED", deletedAt: now });
		await expect(
			transferGuestGenerationDraftToRegisteredUserInTransaction(input, tx as never),
		).rejects.toThrow("DRAFT_UNAVAILABLE");
		expect(tx.storageUsageReservation.update).not.toHaveBeenCalled();
	});
	it("keeps the ordinary registered claim in guest retention when the fresh copy protocol is off", async () => {
		vi.stubEnv("ACCOUNT_INPUT_PROMOTION_ENABLED", "true");
		vi.stubEnv("ACCOUNT_INPUT_COPY_ENABLED", "false");
		const { asset, tx } = fixture({}, { status: "ACTIVE" });
		await claimGenerationDraftTransaction(
			{
				claimTokenHash: "claim",
				userId: "account",
				now,
				allowedProductKeys: ["image-nano-banana-2-lite"],
			},
			{ $transaction: <T>(fn: (transaction: typeof tx) => Promise<T>) => fn(tx) } as never,
		);
		expect(asset).toMatchObject({
			retentionClass: "GUEST_TRIAL",
			deleteAfter: expect.any(Date),
			ownerId: "account",
		});
	});
	it("never starts a second ownership transaction for an unsupported response", async () => {
		const client = {
			$queryRaw: vi.fn().mockResolvedValue([{ reply: { state: "legacy" } }]),
			$transaction: vi.fn(),
		};
		await expect(
			claimGuestGenerationDraftTransaction(
				{
					claimTokenHash: "claim",
					expectedAssetId: "asset",
					selection: {
						productKey: "image-nano-banana-2-lite",
						input: {
							kind: "image-to-image",
							skuKey: "nano-banana-2-lite-1k",
							prompt: "test selection",
							aspectRatio: "auto",
						},
					},
					userId: "guest",
					now,
					allowedProductKeys: ["image-nano-banana-2-lite"],
				},
				client as never,
			),
		).rejects.toThrow("DRAFT_SERVICE_UNAVAILABLE");
		expect(client.$queryRaw).toHaveBeenCalledOnce();
		expect(client.$transaction).not.toHaveBeenCalled();
	});
	it("checks the actual registered owner even when called directly", async () => {
		const { asset, tx } = fixture();
		tx.user.findUnique.mockResolvedValue({ isAnonymous: true });
		await expect(
			transferGuestGenerationDraftToRegisteredUserInTransaction(input, tx as never),
		).rejects.toThrow("DRAFT_UNAVAILABLE");
		expect(asset.retentionClass).toBe("GUEST_TRIAL");
	});
});
