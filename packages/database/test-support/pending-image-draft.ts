import { randomUUID } from "node:crypto";

import type { PrismaClient } from "../prisma/generated/client";

/** Seed the pre-verification state for storage transfer and verification tests. */
export async function seedPendingImageDraft(
	client: PrismaClient,
	input: {
		claimTokenHash: string;
		id: string;
		objectKey: string;
		byteSize: bigint;
		checksum: string;
	},
) {
	const id = randomUUID();
	const ownerId = `draft:${id}`;
	const { claimTokenHash, ...asset } = input;
	await client.mediaAsset.create({
		data: {
			...asset,
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			status: "VERIFYING",
			mimeType: "image/png",
			finalizedAt: new Date(),
		},
	});
	return client.generationDraft.create({
		data: {
			id,
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			claimTokenHash,
			assetId: asset.id,
			productKey: "image-nano-banana-2-lite",
			inputSnapshot: {
				kind: "image-to-image",
				prompt: "safe draft",
				skuKey: "nano-banana-2-lite-1k",
				aspectRatio: "auto",
			},
			expiresAt: new Date(Date.now() + 60_000),
		},
		select: { id: true, expiresAt: true },
	});
}
