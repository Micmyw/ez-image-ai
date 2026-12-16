import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import type { PrismaClient } from "@repo/database/generated-client";
import { runWithImageProcessor } from "@repo/storage/image-processing/context";
import { createSharpImageProcessor } from "@repo/storage/image-processing/sharp";
import { runWithRemoteMediaTransport } from "@repo/storage/lib/remote-media-runtime";
import { openInspectedRemoteMedia } from "@repo/storage/lib/stream-copy";
import { runWithRequestDefer } from "@repo/utils/request-lifecycle";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../orchestration/client", () => ({ dispatchJob: dispatch }));
const archive = vi.hoisted(() => vi.fn());
vi.mock("../handlers/archive-provider-original", () => ({ archiveCapturedImage: archive }));
const persist = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
vi.mock("@repo/database/media-approved-image-result", () => ({
	persistApprovedImageResult: persist,
	readImageImportState: read,
}));

import { imageResultFixture } from "./image-result.fixture";
import { imageResultIdentity, importImageResult } from "./import-image-result";

const original = Buffer.from("89504e470d0a1a0a12345678", "hex");
const digest = (bytes: Uint8Array) => ({
	bytes: bytes.length,
	checksum: createHash("sha256").update(bytes).digest("hex"),
});
const prepared = { bytes: 32, checksum: "b".repeat(64) };
const database = {} as PrismaClient;
const transport = {
	exactHostsOnly: true,
	resolve: async () => [{ family: 4 as const, address: "8.8.8.8" }],
	request: vi.fn(async () => ({
		status: 200,
		headers: { "content-length": String(original.length) },
		stream: Readable.from([original.subarray(0, 5), original.subarray(5)]),
	})),
};

describe("approved result background import", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("S3_ENDPOINT", undefined);
		read.mockResolvedValue({ state: "new" });
		persist.mockResolvedValue({ archiveEventId: null });
		dispatch.mockResolvedValue(undefined);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each(["s3", "r2"])(
		"archives approved callback bytes once with %s and only wakes a committed retry",
		async (kind) => {
			const privateImageWriter = kind === "s3" ? "s3" : { put: vi.fn() };
			if (kind === "s3") {
				vi.stubEnv("S3_ENDPOINT", "http://127.0.0.1:9540");
				vi.stubEnv("S3_ACCESS_KEY_ID", "fixture");
				vi.stubEnv("S3_SECRET_ACCESS_KEY", "fixture");
			}
			const receipt = imageResultFixture();
			const work: Promise<unknown>[] = [];
			persist.mockResolvedValueOnce({ archiveEventId: "archive-event" });
			archive.mockResolvedValueOnce("archive-retry");
			const imported = await runWithRequestDefer(
				(job) => work.push(job),
				() =>
					runWithRemoteMediaTransport({ ...transport, privateImageWriter }, () =>
						importImageResult(receipt, database, "callback"),
					),
			);
			await Promise.all(work);
			expect(imported).toBe(true);
			expect(transport.request).toHaveBeenCalledOnce();
			expect(persist).toHaveBeenCalledBefore(archive);
			expect(archive).toHaveBeenCalledExactlyOnceWith(
				"archive-event",
				receipt,
				original,
				digest(original).checksum,
				database,
			);
			expect(dispatch).toHaveBeenCalledExactlyOnceWith(
				"media-deliver-events",
				{ eventIds: ["archive-retry"] },
				{ idempotencyKey: "original-archive:archive-retry", timeoutMs: 1000 },
			);
		},
	);

	it("delegates a read-only import to the committed archive even with S3 credentials", async () => {
		vi.stubEnv("S3_ENDPOINT", "http://127.0.0.1:9540");
		vi.stubEnv("S3_ACCESS_KEY_ID", "fixture");
		vi.stubEnv("S3_SECRET_ACCESS_KEY", "fixture");
		const receipt = imageResultFixture();
		let finish!: () => void;
		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const work: Promise<unknown>[] = [];
		persist.mockResolvedValueOnce({ archiveEventId: "archive-event" });
		dispatch.mockReturnValueOnce(pending);
		try {
			const imported = await runWithRequestDefer(
				(job) => work.push(job),
				() =>
					runWithRemoteMediaTransport(transport, () =>
						importImageResult(receipt, database, "callback"),
					),
			);
			expect(imported).toBe(true);
			expect(work).toHaveLength(1);
			expect(archive).not.toHaveBeenCalled();
			expect(persist).toHaveBeenCalledBefore(dispatch);
			expect(dispatch).toHaveBeenCalledExactlyOnceWith(
				"media-deliver-events",
				{ eventIds: ["archive-event"] },
				{ idempotencyKey: "original-archive:archive-event", timeoutMs: 1000 },
			);
		} finally {
			finish();
			await Promise.all(work);
		}
		await runWithRemoteMediaTransport(transport, async () => {
			expect(await importImageResult(receipt, database)).toBe(true);
			persist.mockResolvedValueOnce(null);
			expect(await importImageResult(receipt, database)).toBe(false);
		});
		expect(dispatch).toHaveBeenCalledOnce();
	});

	it("keeps the committed result and drains a failed archive notification without a second dispatch", async () => {
		const receipt = imageResultFixture();
		persist.mockResolvedValueOnce({ archiveEventId: "edit-archive" });
		dispatch.mockRejectedValueOnce(new Error("unknown response"));
		expect(
			await runWithRemoteMediaTransport(transport, () => importImageResult(receipt, database)),
		).toBe(true);
		expect(dispatch).toHaveBeenCalledOnce();
	});

	it("reuses the full identity computed by thumbnail preparation without downloading again", async () => {
		const receipt = {
			...imageResultFixture(),
			reviewInput: "thumbnail" as const,
			preparedIdentity: prepared,
		};
		await runWithRemoteMediaTransport(transport, () => importImageResult(receipt, database));
		expect(read).not.toHaveBeenCalled();
		expect(transport.request).not.toHaveBeenCalled();
		expect(persist).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ receipt, ...prepared }),
			database,
		);
	});

	it("streams the original when a URL approval has no converted image", async () => {
		const receipt = { ...imageResultFixture(), preparedIdentity: prepared };
		await runWithRemoteMediaTransport(transport, () => importImageResult(receipt, database));
		expect(transport.request).toHaveBeenCalledOnce();
		expect(persist).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining(digest(original)),
			database,
		);
	});

	it("reuses the finalizer's inspected stream through EOF for the same candidate", async () => {
		const receipt = imageResultFixture();
		const url = receipt.completion.outputUrl;
		const allowedHosts = [new URL(url).hostname];
		await runWithRemoteMediaTransport(transport, async () => {
			const source = await openInspectedRemoteMedia(url, {
				allowedHosts,
				maxRedirects: 0,
				expectedKind: "image",
			});
			const identity = await imageResultIdentity(receipt, {
				url,
				allowedHosts,
				source,
				mimeType: receipt.mimeType,
			});
			expect(identity).toEqual(digest(original));
			expect(source.stream.destroyed).toBe(true);
		});
		expect(transport.request).toHaveBeenCalledOnce();
	});

	it("leaves a claimed output to its finalizer while keeping an explicit edit immediate", async () => {
		const receipt = imageResultFixture();
		read.mockResolvedValue({ state: "pending" });
		await runWithRemoteMediaTransport(transport, async () => {
			expect(await importImageResult(receipt, database, "callback")).toBe(false);
			expect(transport.request).not.toHaveBeenCalled();
			expect(persist).not.toHaveBeenCalled();
			expect(await importImageResult(receipt, database, "edit")).toBe(true);
			expect(transport.request).toHaveBeenCalledOnce();
		});
	});
	it("hashes only the watermarked guest derivative even when the source already has a digest", async () => {
		const receipt = imageResultFixture();
		receipt.context.guest = true;
		receipt.reviewInput = "thumbnail";
		receipt.preparedIdentity = prepared;
		const marked = new Uint8Array([1, 2, 3]);
		const watermark = vi.fn(async () => new Blob([marked]).stream());
		await runWithRemoteMediaTransport(transport, () =>
			runWithImageProcessor(
				{
					...createSharpImageProcessor(),
					inspect: async () => ({ width: 160, height: 160 }),
					watermark,
				},
				() => importImageResult(receipt, database),
			),
		);
		expect(transport.request).toHaveBeenCalledOnce();
		expect(watermark).toHaveBeenCalledOnce();
		expect(persist).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining(digest(marked)),
			database,
		);
	});

	it("refuses an invalid thumbnail identity and conflicting source, MIME or guest state", async () => {
		const receipt = {
			...imageResultFixture(),
			reviewInput: "thumbnail" as const,
			preparedIdentity: prepared,
		};
		const input = {
			url: receipt.completion.outputUrl,
			mimeType: receipt.mimeType,
			allowedHosts: ["tempfile.aiquickdraw.com"],
		};
		for (const change of [
			{ url: input.url + "?changed" },
			{ mimeType: "image/jpeg" },
			{ watermark: true },
		]) {
			await expect(imageResultIdentity(receipt, { ...input, ...change })).rejects.toThrow(
				"IMAGE_RESULT_IDENTITY_CONFLICT",
			);
		}
		await expect(
			imageResultIdentity(receipt, { ...input, allowedHosts: [] }),
		).rejects.toMatchObject({
			code: "OUTPUT_REMOTE_URL_HOST_NOT_ALLOWED",
		});
		const insecure = input.url.replace("https:", "http:");
		await expect(
			imageResultIdentity(
				{ ...receipt, completion: { ...receipt.completion, outputUrl: insecure } },
				{ ...input, url: insecure },
			),
		).rejects.toMatchObject({ code: "OUTPUT_REMOTE_URL_HTTPS_REQUIRED" });
		const source = {
			url: new URL(input.url),
			contentType: input.mimeType,
			headers: { "content-length": String(prepared.bytes + 1) },
			stream: Readable.from([original]),
			status: 200,
		};
		await expect(imageResultIdentity(receipt, { ...input, source })).rejects.toThrow(
			"IMAGE_RESULT_IDENTITY_CONFLICT",
		);
		expect(source.stream.destroyed).toBe(true);
		for (const change of [{ bytes: 0 }, { bytes: 25 * 1024 * 1024 + 1 }, { checksum: "invalid" }]) {
			await expect(
				importImageResult({ ...receipt, preparedIdentity: { ...prepared, ...change } }, database),
			).rejects.toThrow("IMAGE_RESULT_IDENTITY_CONFLICT");
		}
		expect(persist).not.toHaveBeenCalled();
	});

	it("does no source work for unapproved receipts or an already imported result", async () => {
		const receipt = imageResultFixture();
		read.mockResolvedValue({ state: "ready" });
		await runWithRemoteMediaTransport(transport, async () => {
			expect(await importImageResult({ ...receipt, decision: undefined }, database)).toBe(false);
			expect(await importImageResult(receipt, database)).toBe(true);
		});
		expect(read).toHaveBeenCalledOnce();
		expect(transport.request).not.toHaveBeenCalled();
		expect(persist).not.toHaveBeenCalled();
	});
});
