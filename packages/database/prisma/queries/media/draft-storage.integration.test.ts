import { randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { seedPendingImageDraft } from "../../../test-support/pending-image-draft";
import { PrismaClient } from "../../generated/client";
import { markMediaAssetDeletedTransaction } from "./assets";
import {
	claimGenerationDraftTransaction,
	expireGenerationDrafts,
	transferGuestGenerationDraftToRegisteredUserInTransaction,
} from "./drafts";

let client: PrismaClient;
const productKey = "image-nano-banana-2-lite" as const;

describe("draft ownership storage accounting", () => {
	beforeAll(async () => {
		const connectionString = process.env.TEST_DATABASE_URL;
		if (!connectionString || connectionString === process.env.DATABASE_URL)
			throw new Error("UNSAFE_TEST_DATABASE");
		const url = new URL(connectionString);
		if (
			!["localhost", "127.0.0.1", "::1"].includes(url.hostname) ||
			!/(^|[_-])(test|testing)([_-]|$)/.test(url.pathname.slice(1))
		)
			throw new Error("UNSAFE_TEST_DATABASE");
		client = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
		await client.$connect();
	});
	afterEach(() => vi.unstubAllEnvs());
	afterAll(async () => client?.$disconnect());

	it.each([false, true])(
		"expires a batch once and retains its exact cleanup intent (auto delete %s)",
		async (enabled) => {
			vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", enabled ? "true" : "TRUE");
			const first = await createDraft(40n);
			const second = await createDraft(40n);
			const other = await createDraft(40n);
			const ids = [first.id, second.id];
			const at = new Date(Date.now() + 120_000);
			const idle = { expiredDrafts: 0, cleanupDue: false };
			expect(await expireGenerationDrafts(at, client, [])).toEqual(idle);
			expect(await expireGenerationDrafts(new Date(), client, ids)).toEqual(idle);
			const counts = await Promise.all([
				expireGenerationDrafts(at, client, ids),
				expireGenerationDrafts(at, client, ids),
			]);
			expect(counts[0]!.expiredDrafts + counts[1]!.expiredDrafts).toBe(2);
			for (const batch of counts) expect(batch.cleanupDue).toBe(batch.expiredDrafts > 0);
			expect(
				await client.generationDraft.count({ where: { id: { in: ids }, status: "EXPIRED" } }),
			).toBe(2);
			expect(await client.generationDraft.findUnique({ where: { id: other.id } })).toMatchObject({
				status: "ACTIVE",
			});
			for (const draft of [first, second]) {
				const asset = await client.mediaAsset.findUniqueOrThrow({ where: { id: draft.assetId } });
				expect(asset.deletedAt).toEqual(enabled ? at : null);
				expect(asset.status).toBe(enabled ? "DELETED" : "VERIFYING");
				expect(await client.outboxEvent.findMany({ where: { aggregateId: asset.id } })).toEqual([
					expect.objectContaining({
						dedupeKey: `media-draft-expire-cleanup:${draft.id}`,
						eventType: "MEDIA_OBJECT_DELETE",
						payload: { assetId: asset.id, objectKey: asset.objectKey },
					}),
				]);
			}
		},
	);
	it("does not enqueue deletion for a transferred asset or a competing successful claim", async () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "true");
		const moved = await createDraft(40n);
		const claimed = await createDraft(40n);
		await client.generationDraft.update({
			where: { id: moved.id },
			data: { ownerId: randomUUID() },
		});
		const expiration = new Date(Date.now() + 120_000);
		let sweeping!: ReturnType<typeof expireGenerationDrafts>;
		await client.$transaction(async (tx) => {
			await tx.generationDraft.update({ where: { id: claimed.id }, data: { status: "SUBMITTED" } });
			sweeping = expireGenerationDrafts(expiration, client, [moved.id, claimed.id]);
			await tx.$queryRaw`SELECT 1`;
		});
		expect(await sweeping).toEqual({ expiredDrafts: 1, cleanupDue: false });
		const ids = [moved.assetId, claimed.assetId];
		expect(await client.outboxEvent.count({ where: { aggregateId: { in: ids } } })).toBe(0);
		expect(await client.mediaAsset.count({ where: { id: { in: ids }, deletedAt: null } })).toBe(2);
	});
	it("rolls back the whole batch if a cleanup intent conflicts", async () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "true");
		const first = await createDraft(40n);
		const second = await createDraft(40n);
		await client.outboxEvent.create({
			data: {
				eventType: "MEDIA_OBJECT_DELETE",
				aggregateType: "MEDIA_ASSET",
				aggregateId: first.assetId,
				dedupeKey: `media-draft-expire-cleanup:${first.id}`,
				payload: { assetId: first.assetId },
			},
		});
		const ids = [first.id, second.id];
		await expect(
			expireGenerationDrafts(new Date(Date.now() + 120_000), client, ids),
		).rejects.toThrow();
		expect(
			await client.generationDraft.count({ where: { id: { in: ids }, status: "ACTIVE" } }),
		).toBe(2);
		expect(
			await client.mediaAsset.count({
				where: { id: { in: [first.assetId, second.assetId] }, deletedAt: null },
			}),
		).toBe(2);
		expect(await client.outboxEvent.count({ where: { aggregateId: second.assetId } })).toBe(0);
	});
	it("rolls back ownership and verification dispatch when claiming would exceed aggregate quota", async () => {
		vi.stubEnv("MEDIA_MAX_STORAGE_BYTES", "100");
		const ownerId = randomUUID();
		await reserve(ownerId, 60n);
		const draft = await createDraft(41n);
		await expect(claim(draft.claimTokenHash, ownerId)).rejects.toThrow("STORAGE_QUOTA_EXCEEDED");
		await expect(
			client.generationDraft.findUniqueOrThrow({ where: { id: draft.id } }),
		).resolves.toMatchObject({ status: "ACTIVE" });
		await expect(
			client.mediaAsset.findUniqueOrThrow({ where: { id: draft.assetId } }),
		).resolves.toMatchObject({ ownerId: `draft:${draft.id}` });
		await expect(client.outboxEvent.count({ where: { aggregateId: draft.assetId } })).resolves.toBe(
			0,
		);
		await expect(usage(ownerId)).resolves.toBe(60n);
	});

	it("observes live product and global switches in the ownership read without consuming a disabled claim", async () => {
		const draft = await createDraft(40n);
		const userId = randomUUID();
		const take = () =>
			claimGenerationDraftTransaction(
				{
					claimTokenHash: draft.claimTokenHash,
					userId,
					allowedProductKeys: [productKey, "image-gpt-image-2"],
				},
				client,
			);
		for (const [configKey, expected] of [
			["media.generation.enabled", "DRAFT_SERVICE_UNAVAILABLE"],
			[`media.model.${productKey}.enabled`, "DRAFT_UNAVAILABLE"],
		] as const) {
			const off = await client.runtimeConfigOverride.create({
				data: {
					configKey,
					version:
						((await client.runtimeConfigOverride.aggregate({ _max: { version: true } }))._max
							.version ?? 0) + 1,
					value: false,
					reason: "draft claim switch test",
					createdByUserId: userId,
				},
			});
			try {
				await expect(take()).rejects.toThrow(expected);
				await expect(claim(draft.claimTokenHash, userId)).rejects.toThrow(
					"DRAFT_SERVICE_UNAVAILABLE",
				);
				expect(
					await client.generationDraft.findUniqueOrThrow({ where: { id: draft.id } }),
				).toMatchObject({ status: "ACTIVE" });
				expect(await usage(userId)).toBe(0n);
			} finally {
				await client.runtimeConfigOverride.update({
					where: { id: off.id },
					data: { active: false },
				});
			}
		}
		await expect(take()).resolves.toMatchObject({ id: draft.id, productKey });
		await expect(usage(userId)).resolves.toBe(40n);
	});

	it("permits only one owner when different accounts race for a draft", async () => {
		const draft = await createDraft(40n);
		const users = [randomUUID(), randomUUID()];
		const results = await Promise.allSettled(users.map((id) => claim(draft.claimTokenHash, id)));
		expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		const winner = results.findIndex((result) => result.status === "fulfilled");
		const loser = 1 - winner;
		expect(results[loser]).toMatchObject({
			reason: expect.objectContaining({ message: "DRAFT_UNAVAILABLE" }),
		});
		expect(await usage(users[winner]!)).toBe(40n);
		expect(await usage(users[loser]!)).toBe(0n);
		expect(
			await client.outboxEvent.count({
				where: { aggregateId: draft.assetId, eventType: "MEDIA_ASSET_VERIFY" },
			}),
		).toBe(1);
	});

	it("accounts exact-limit claims once across replay and retains bytes until physical cleanup", async () => {
		vi.stubEnv("MEDIA_MAX_STORAGE_BYTES", "100");
		const owner = await client.user.create({
			data: {
				email: `${randomUUID()}@test.invalid`,
				name: "Draft owner",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		await reserve(owner.id, 60n);
		const draft = await createDraft(40n);
		const results = await Promise.all([
			claim(draft.claimTokenHash, owner.id),
			claim(draft.claimTokenHash, owner.id),
		]);
		expect(results[0]).toEqual(results[1]);
		await expect(usage(owner.id)).resolves.toBe(100n);
		await expect(claim(draft.claimTokenHash, randomUUID())).rejects.toThrow("DRAFT_UNAVAILABLE");
		await markMediaAssetDeletedTransaction({ assetId: draft.assetId, ownerId: owner.id }, client);
		await expect(usage(owner.id)).resolves.toBe(100n);
		const cleanup = await client.outboxEvent.findUniqueOrThrow({
			where: { dedupeKey: `media-object-delete:${draft.assetId}` },
		});
		expect(cleanup.payload).toMatchObject({
			storageReservationReferenceKey: `media-draft:${draft.assetId}`,
		});
	});

	it("serializes different concurrent claims against the same remaining quota", async () => {
		vi.stubEnv("MEDIA_MAX_STORAGE_BYTES", "100");
		const ownerId = randomUUID();
		const drafts = await Promise.all([createDraft(60n), createDraft(60n)]);
		const results = await Promise.allSettled(
			drafts.map((draft) => claim(draft.claimTokenHash, ownerId)),
		);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
		await expect(usage(ownerId)).resolves.toBe(60n);
	});

	it("moves an existing guest upload reservation without duplicating or resetting its status", async () => {
		vi.stubEnv("MEDIA_MAX_STORAGE_BYTES", "100");
		const owner = await client.user.create({
			data: {
				email: `${randomUUID()}@test.invalid`,
				name: "Registered owner",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		const draft = await createDraft(40n);
		const anonymousOwnerId = `draft:${draft.id}`;
		await client.generationDraft.update({ where: { id: draft.id }, data: { status: "SUBMITTED" } });
		const session = await client.mediaUploadSession.create({
			data: {
				assetId: draft.assetId,
				tokenHash: randomUUID(),
				stagingObjectKey: `users/${anonymousOwnerId}/staging/${randomUUID()}.png`,
				expectedBytes: 40n,
				status: "COMPLETED",
				expiresAt: new Date(),
				completedAt: new Date(),
			},
		});
		const reservation = await reserve(anonymousOwnerId, 40n, `media-upload:${session.id}`);
		await reserve(owner.id, 60n);
		await client.$transaction((tx) =>
			transferGuestGenerationDraftToRegisteredUserInTransaction(
				{
					draftId: draft.id,
					anonymousOwnerId,
					registeredUserId: owner.id,
					now: new Date(),
				},
				tx,
			),
		);
		await expect(usage(owner.id)).resolves.toBe(100n);
		await expect(usage(anonymousOwnerId)).resolves.toBe(0n);
		await expect(
			client.storageUsageReservation.findUniqueOrThrow({ where: { id: reservation.id } }),
		).resolves.toMatchObject({ ownerId: owner.id, bytes: 40n, status: "COMMITTED" });
		await expect(
			client.storageUsageReservation.count({
				where: { referenceKey: `media-draft:${draft.assetId}` },
			}),
		).resolves.toBe(0);
	});

	it("does not double charge an already reserved asset claimed by its current owner", async () => {
		vi.stubEnv("MEDIA_MAX_STORAGE_BYTES", "40");
		const draft = await createDraft(40n);
		const ownerId = `draft:${draft.id}`;
		await reserve(ownerId, 40n, `media-draft:${draft.assetId}`);
		await claim(draft.claimTokenHash, ownerId);
		await expect(usage(ownerId)).resolves.toBe(40n);
	});
});

function claim(claimTokenHash: string, userId: string) {
	return claimGenerationDraftTransaction(
		{ claimTokenHash, userId, allowedProductKeys: [productKey] },
		client,
	);
}

async function createDraft(bytes: bigint) {
	const assetId = randomUUID();
	const claimTokenHash = randomUUID();
	const draft = await seedPendingImageDraft(client, {
		claimTokenHash,
		id: assetId,
		objectKey: `users/draft/assets/${assetId}/original.png`,
		byteSize: bytes,
		checksum: "a".repeat(64),
	});
	return { ...draft, assetId, claimTokenHash };
}

function reserve(ownerId: string, bytes: bigint, referenceKey: string = randomUUID()) {
	return client.storageUsageReservation.create({
		data: {
			ownerType: "USER",
			ownerId,
			bytes,
			referenceKey,
			status: "COMMITTED",
			expiresAt: new Date(),
		},
	});
}

async function usage(ownerId: string) {
	const result = await client.storageUsageReservation.aggregate({
		where: { ownerType: "USER", ownerId, status: { in: ["ACTIVE", "COMMITTED"] } },
		_sum: { bytes: true },
	});
	return result._sum.bytes ?? 0n;
}
