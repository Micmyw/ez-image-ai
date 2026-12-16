import { Readable } from "node:stream";

import type { PrismaClient } from "@repo/database/generated-client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationTransferRequiresHeavyError } from "../contracts";
import { archiveProviderOriginal } from "./archive-provider-original";

const mocks = vi.hoisted(() => ({
	source: vi.fn(),
	claim: vi.fn(),
	reserve: vi.fn(),
	complete: vi.fn(),
	retry: vi.fn(),
	open: vi.fn(),
	write: vi.fn(),
}));
vi.mock("@repo/database", () => ({
	getProviderOriginalArchiveSource: mocks.source,
	claimProviderOriginalArchive: mocks.claim,
	reserveProviderOriginalArchive: mocks.reserve,
	completeProviderOriginalArchive: mocks.complete,
	retryProviderOriginalArchive: mocks.retry,
}));
vi.mock("@repo/storage", () => ({
	openInspectedRemoteMedia: mocks.open,
	tryWriteImmutableGenerationImage: mocks.write,
	canStreamImmutableGenerationImage: ({ contentLength }: { contentLength?: string }) =>
		contentLength === "32",
	config: { media: {} },
}));
vi.mock("@repo/storage/lib/provider-original-bytes", () => ({
	readProviderCandidateBytes: vi.fn(),
}));

const db = {} as PrismaClient;
const origin = { url: "private-source", attempts: 0 };
const asset = {
	id: "asset",
	ownerId: "owner",
	objectKey: "private-output",
	mimeType: "image/png",
	retentionClass: "ACCOUNT",
};
const token = "current-lease";
const run = () => archiveProviderOriginal(asset.id, db, process.env, "stream");

beforeEach(() => {
	vi.resetAllMocks();
	mocks.source.mockResolvedValue({ ...asset, ...origin });
	mocks.claim.mockResolvedValue({ origin, asset, token, reservedBytes: 32 });
	mocks.open.mockImplementation(async () => ({
		contentType: asset.mimeType,
		headers: { "content-length": "32" },
		stream: Readable.from([Buffer.alloc(32)]),
	}));
	mocks.reserve.mockResolvedValue(undefined);
	mocks.retry.mockResolvedValue({ id: "retry", availableAt: new Date(1234) });
});

describe("provider original streaming archive", () => {
	it("skips completed or missing sources before any storage work", async () => {
		mocks.source.mockResolvedValue(null);
		expect(await run()).toEqual({ continuation: { eventIds: [] } });
		expect(mocks.source).toHaveBeenCalledExactlyOnceWith(asset.id, db);
		expect(mocks.open).not.toHaveBeenCalled();
		expect(mocks.claim).not.toHaveBeenCalled();
	});

	it.each([{ attempts: 1 }, { retentionClass: "GUEST_TRIAL" }, { mimeType: "image/gif" }])(
		"reroutes %j before opening the original or claiming a lease",
		async (change) => {
			mocks.source.mockResolvedValue({ ...asset, ...origin, ...change });
			await expect(run()).rejects.toBeInstanceOf(GenerationTransferRequiresHeavyError);
			expect(mocks.open).not.toHaveBeenCalled();
			expect(mocks.claim).not.toHaveBeenCalled();
		},
	);

	it("closes an unknown length stream before rerouting without a claim", async () => {
		const stream = Readable.from([]);
		mocks.open.mockResolvedValue({ stream, contentType: asset.mimeType, headers: {} });
		await expect(run()).rejects.toBeInstanceOf(GenerationTransferRequiresHeavyError);
		expect(stream.destroyed).toBe(true);
		expect(mocks.claim).not.toHaveBeenCalled();
	});

	it("uses the inspected stream once and commits only the metered, hashed object", async () => {
		const sha256 = "f".repeat(64);
		mocks.write.mockImplementation(async (input: { reserve(bytes: number): Promise<void> }) => {
			await input.reserve(32);
			return { bytes: 32, sha256, etag: "etag", versionId: "version" };
		});
		expect(await run()).toEqual({ continuation: { eventIds: [] } });
		const opened = await mocks.open.mock.results[0]!.value;
		expect(opened.stream.destroyed).toBe(true);
		expect(mocks.open).toHaveBeenCalledOnce();
		expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				openedSource: opened,
				streamingOnly: true,
				key: asset.objectKey,
				freshClaim: true,
			}),
		);
		expect(mocks.claim).toHaveBeenCalledExactlyOnceWith(
			asset.id,
			db,
			expect.objectContaining({
				ownerId: asset.ownerId,
				url: origin.url,
				mimeType: asset.mimeType,
				bytes: 32,
			}),
		);
		expect(mocks.reserve).not.toHaveBeenCalled();
		expect(mocks.complete).toHaveBeenCalledExactlyOnceWith(
			{
				assetId: asset.id,
				ownerId: asset.ownerId,
				token,
				bytes: 32,
				checksum: sha256,
				etag: "etag",
				versionId: "version",
			},
			db,
		);
		expect(mocks.retry).not.toHaveBeenCalled();
	});

	it("releases a lease without writing when the locked inspection did not authorize the reservation", async () => {
		mocks.claim.mockResolvedValue({ asset, origin, token });
		expect(await run()).toEqual({ continuation: { eventIds: ["retry"], notBefore: 1234 } });
		expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(asset.id, token, db);
		expect(mocks.write).not.toHaveBeenCalled();
		expect(mocks.complete).not.toHaveBeenCalled();
		expect((await mocks.open.mock.results[0]!.value).stream.destroyed).toBe(true);
	});
	it("reserves a different canonical length before accepting the winner", async () => {
		mocks.write.mockImplementationOnce(async (input: { reserve(bytes: number): Promise<void> }) => {
			await input.reserve(32);
			await input.reserve(45);
			return { bytes: 45, sha256: "f".repeat(64), etag: "etag", versionId: null };
		});
		await run();
		expect(mocks.reserve).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ assetId: asset.id, ownerId: asset.ownerId, token, bytes: 45 }),
			db,
		);
	});

	it("disposes the inspected stream if another worker claims or completes the archive first", async () => {
		mocks.claim
			.mockResolvedValueOnce(null)
			.mockRejectedValueOnce(new Error("ORIGINAL_ARCHIVE_LEASE_HELD"));
		expect(await run()).toEqual({ continuation: { eventIds: [] } });
		await expect(run()).rejects.toThrow("ORIGINAL_ARCHIVE_LEASE_HELD");
		for (const opened of mocks.open.mock.results)
			expect((await opened.value).stream.destroyed).toBe(true);
		expect(mocks.write).not.toHaveBeenCalled();
		expect(mocks.retry).not.toHaveBeenCalled();
	});

	it("leaves another owner's lease intact when completion lost its fence", async () => {
		mocks.write.mockResolvedValue({
			bytes: 32,
			sha256: "a".repeat(64),
			etag: null,
			versionId: null,
		});
		mocks.complete.mockRejectedValue(new Error("ORIGINAL_ARCHIVE_FENCE_LOST"));
		mocks.retry.mockResolvedValue(null);
		expect(await run()).toEqual({ continuation: { eventIds: [] } });
		expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(asset.id, token, db);
		expect(mocks.write).toHaveBeenCalledOnce();
	});
});
