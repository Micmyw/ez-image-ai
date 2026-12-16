import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@repo/database/client", () => ({ db: {}, getRequestSqlDatabase: () => ({}) }));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: vi.fn(async () => undefined) }));
vi.mock("@repo/logs", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("@repo/database/media-assets", () => ({
	claimMediaUploadSessionFinalizationTransaction: vi.fn(),
	clearMediaUploadPromotionMultipartTransaction: vi.fn(),
	completeMediaUploadSessionTransaction: vi.fn(),
	failMediaUploadSessionFinalizationTransaction: vi.fn(),
	recordMediaUploadPromotionMultipartTransaction: vi.fn(),
	renewMediaUploadSessionFinalizationLeaseTransaction: vi.fn(),
	MediaUploadSessionExpiredError: class MediaUploadSessionExpiredError extends Error {
		constructor() {
			super("Upload session expired");
		}
	},
}));
vi.mock("@repo/storage", () => ({
	MediaValidationError: class MediaValidationError extends Error {
		readonly stage = "TRANSFER" as const;
		readonly retryable = false as const;

		constructor(
			readonly code: string,
			message: string,
		) {
			super(message);
			this.name = "MediaValidationError";
		}
	},
	abortMultipartUpload: vi.fn(async () => undefined),
	completeMultipartUpload: vi.fn(async () => undefined),
	deleteObject: vi.fn(async () => undefined),
	listMultipartUploads: vi.fn(async () => []),
	promoteStagedObject: vi.fn(),
}));
vi.mock("../media/lib/asset-authorization", () => ({ requireOwnedUploadSession: vi.fn() }));

import {
	claimMediaUploadSessionFinalizationTransaction,
	clearMediaUploadPromotionMultipartTransaction,
	completeMediaUploadSessionTransaction,
	failMediaUploadSessionFinalizationTransaction,
	MediaUploadSessionExpiredError,
	recordMediaUploadPromotionMultipartTransaction,
	renewMediaUploadSessionFinalizationLeaseTransaction,
} from "@repo/database/media-assets";
import { dispatchJob } from "@repo/jobs/orchestration/client";
import {
	MediaValidationError,
	abortMultipartUpload,
	completeMultipartUpload,
	deleteObject,
	listMultipartUploads,
	promoteStagedObject,
} from "@repo/storage";
import { runWithRequestDefer } from "@repo/utils/request-lifecycle";

import { requireOwnedUploadSession } from "../media/lib/asset-authorization";
import { sealVideoUpload } from "./seal-upload";

function uploadSession(overrides: Record<string, unknown> = {}) {
	return {
		id: "session_1",
		assetId: "asset_1",
		status: "PENDING",
		expectedBytes: 16n,
		expiresAt: new Date("2026-08-15T00:00:00Z"),
		multipartUploadId: null,
		stagingObjectKey: "users/user_1/staging/session_1/nonce.png",
		asset: {
			id: "asset_1",
			ownerType: "USER",
			kind: "INPUT",
			verificationEngine: "video-workflow-v1",
			ownerId: "user_1",
			objectKey: "users/user_1/assets/asset_1/versions/version_1/original.png",
			mimeType: "image/png",
		},
		...overrides,
	};
}

function finalizationClaim(overrides: Record<string, unknown> = {}) {
	return {
		outcome: "CLAIMED",
		finalizationToken: "finalize_1",
		finalizationParts: null,
		multipartUploadId: null,
		stagingObjectKey: "users/user_1/staging/session_1/nonce.png",
		asset: {
			id: "asset_1",
			objectKey: "users/user_1/assets/asset_1/versions/version_1/original.png",
			mimeType: "image/png",
		},
		...overrides,
	};
}

describe("sealVideoUpload", () => {
	it("reuses the shared owned session read for a completed canonical template input", async () => {
		vi.mocked(requireOwnedUploadSession).mockResolvedValueOnce(
			uploadSession({
				status: "COMPLETED",
				asset: {
					id: "asset_1",
					kind: "INPUT",
					status: "VERIFYING",
					mimeType: "image/png",
					byteSize: 16n,
					verificationEngine: "video-workflow-v1",
					objectKey: "original.png.template-source.template-input.png",
				},
			}) as never,
		);
		await expect(
			sealVideoUpload({ sessionId: "session_1" }, "user_1", "video-template"),
		).resolves.toBeUndefined();
		expect(requireOwnedUploadSession).toHaveBeenCalledExactlyOnceWith("session_1", "user_1");
		expect(promoteStagedObject).not.toHaveBeenCalled();
		expect(dispatchJob).not.toHaveBeenCalled();
	});
	it.each(["ordinary", "output", "engine", "foreign-owner"])(
		"rejects %s at the shared template session boundary before storage work",
		async (kind) => {
			if (kind === "foreign-owner")
				vi.mocked(requireOwnedUploadSession).mockRejectedValueOnce(new Error("NOT_FOUND"));
			else
				vi.mocked(requireOwnedUploadSession).mockResolvedValueOnce(
					uploadSession({
						asset: {
							kind: kind === "output" ? "OUTPUT" : "INPUT",
							verificationEngine: kind === "engine" ? "legacy" : "video-workflow-v1",
							objectKey: kind === "ordinary" ? "original.png" : "original.png.template-source",
						},
					}) as never,
				);
			await expect(
				sealVideoUpload({ sessionId: "session_1" }, "user_1", "video-template"),
			).rejects.toThrow();
			expect(requireOwnedUploadSession).toHaveBeenCalledExactlyOnceWith("session_1", "user_1");
			expect(claimMediaUploadSessionFinalizationTransaction).not.toHaveBeenCalled();
			expect(promoteStagedObject).not.toHaveBeenCalled();
		},
	);
	it.each([undefined, "legacy"])("rejects a non-video session (%s)", async (verificationEngine) => {
		vi.mocked(requireOwnedUploadSession).mockResolvedValueOnce(
			uploadSession({ asset: { verificationEngine } }) as never,
		);
		await expect(sealVideoUpload({ sessionId: "session_1" }, "user_1", "video")).rejects.toThrow(
			"UPLOAD_ENGINE_MISMATCH",
		);
		expect(claimMediaUploadSessionFinalizationTransaction).not.toHaveBeenCalled();
		expect(promoteStagedObject).not.toHaveBeenCalled();
	});
	it.each(["session", "claim"])("does not redispatch a completed %s replay", async (replay) => {
		const asset = {
			id: "asset_1",
			kind: "INPUT",
			verificationEngine: "video-workflow-v1",
			status: "VERIFYING",
			mimeType: "image/png",
			byteSize: 16n,
		};
		if (replay === "session") {
			vi.mocked(requireOwnedUploadSession).mockResolvedValueOnce(
				uploadSession({ status: "COMPLETED", asset }) as never,
			);
		} else {
			vi.mocked(claimMediaUploadSessionFinalizationTransaction).mockResolvedValueOnce({
				outcome: "COMPLETED",
				asset,
			} as never);
		}
		await expect(
			sealVideoUpload({ sessionId: "session_1" }, "user_1", "video"),
		).resolves.toBeUndefined();
		expect(dispatchJob).not.toHaveBeenCalled();
	});
	beforeEach(() => {
		vi.resetAllMocks();
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-14T00:00:00Z"));
		vi.mocked(requireOwnedUploadSession).mockResolvedValue(uploadSession() as never);
		vi.mocked(claimMediaUploadSessionFinalizationTransaction).mockResolvedValue(
			finalizationClaim() as never,
		);
		vi.mocked(recordMediaUploadPromotionMultipartTransaction).mockImplementation(async (input) => ({
			multipartUploadId: input.multipartUploadId,
			promotionToken: input.promotionToken,
		}));
		vi.mocked(clearMediaUploadPromotionMultipartTransaction).mockResolvedValue(undefined);
		vi.mocked(renewMediaUploadSessionFinalizationLeaseTransaction).mockResolvedValue({
			finalizationLeaseExpiresAt: new Date("2026-08-14T00:05:00Z"),
		});
		vi.mocked(listMultipartUploads).mockResolvedValue(["stale-final-multipart"]);
		vi.mocked(promoteStagedObject).mockImplementation(async (input) => {
			await input.promotion?.onMultipartUploadCreated?.({ uploadId: "final-multipart-1" });
			return {
				bytes: 16,
				sha256: "a".repeat(64),
				etag: "final-etag",
				versionId: "final-version",
			};
		});
		vi.mocked(completeMediaUploadSessionTransaction).mockResolvedValue({
			id: "asset_1",
			status: "VERIFYING",
			mimeType: "image/png",
			byteSize: 16n,
		} as never);
		vi.mocked(failMediaUploadSessionFinalizationTransaction).mockResolvedValue({
			id: "asset_1",
			status: "DELETED",
		} as never);
		vi.mocked(abortMultipartUpload).mockResolvedValue(undefined);
		vi.mocked(completeMultipartUpload).mockResolvedValue(undefined);
		vi.mocked(deleteObject).mockResolvedValue(undefined);
	});

	afterEach(() => vi.useRealTimers());

	it("does not wait for a managed staging delete or repeat it after failed defer", async () => {
		const pending: Promise<unknown>[] = [];
		let settle!: () => void;
		vi.mocked(deleteObject).mockReturnValueOnce(
			new Promise<void>((done) => {
				settle = done;
			}),
		);
		await runWithRequestDefer(
			(task) => {
				pending.push(task);
			},
			() => sealVideoUpload({ sessionId: "session_1" }, "user_1", "video"),
		);
		expect(pending).toHaveLength(1);
		settle();
		await Promise.all(pending);
		await runWithRequestDefer(
			() => {
				throw new Error("closed");
			},
			() => sealVideoUpload({ sessionId: "session_1" }, "user_1", "video"),
		);
		expect(deleteObject).toHaveBeenCalledTimes(2);
	});
	it("never dispatches image verification for a sealed video input", async () => {
		vi.mocked(completeMediaUploadSessionTransaction).mockResolvedValueOnce({
			id: "asset_1",
			status: "VERIFYING",
			byteSize: 16n,
			mimeType: "image/png",
		} as never);
		await sealVideoUpload({ sessionId: "session_1" }, "user_1", "video");
		expect(dispatchJob).not.toHaveBeenCalled();
	});

	it("expires a pending upload before finalization and cleans only its staging key", async () => {
		vi.mocked(requireOwnedUploadSession).mockResolvedValueOnce(
			uploadSession({ expiresAt: new Date("2026-08-14T00:00:00Z") }) as never,
		);
		vi.mocked(claimMediaUploadSessionFinalizationTransaction).mockRejectedValueOnce(
			new MediaUploadSessionExpiredError(),
		);

		await expect(sealVideoUpload({ sessionId: "session_1" }, "user_1", "video")).rejects.toThrow(
			/expired/i,
		);
		expect(deleteObject).toHaveBeenCalledWith({
			bucket: "media",
			key: "users/user_1/staging/session_1/nonce.png",
		});
		expect(claimMediaUploadSessionFinalizationTransaction).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: "session_1", ownerId: "user_1" }),
			expect.anything(),
		);
		expect(
			vi.mocked(claimMediaUploadSessionFinalizationTransaction).mock.calls[0]?.[0],
		).not.toHaveProperty("now");
		expect(promoteStagedObject).not.toHaveBeenCalled();
	});

	it("fences exact-key stale final multipart candidates before copying", async () => {
		await expect(
			sealVideoUpload({ sessionId: "session_1" }, "user_1", "video"),
		).resolves.toBeUndefined();

		expect(listMultipartUploads).toHaveBeenCalledWith({
			bucket: "media",
			key: "users/user_1/assets/asset_1/versions/version_1/original.png",
		});
		expect(vi.mocked(promoteStagedObject).mock.calls[0]?.[0].preferSinglePut).toBeUndefined();
		expect(renewMediaUploadSessionFinalizationLeaseTransaction).toHaveBeenCalledWith(
			{
				sessionId: "session_1",
				ownerId: "user_1",
				finalizationToken: "finalize_1",
			},
			expect.anything(),
		);
		expect(abortMultipartUpload).toHaveBeenCalledWith({
			bucket: "media",
			key: "users/user_1/assets/asset_1/versions/version_1/original.png",
			uploadId: "stale-final-multipart",
		});
		expect(
			vi.mocked(renewMediaUploadSessionFinalizationLeaseTransaction).mock.invocationCallOrder[0],
		).toBeLessThan(vi.mocked(abortMultipartUpload).mock.invocationCallOrder[0] ?? Infinity);
		expect(promoteStagedObject).toHaveBeenCalledWith(
			expect.objectContaining({
				staging: { bucket: "media", key: "users/user_1/staging/session_1/nonce.png" },
				final: {
					bucket: "media",
					key: "users/user_1/assets/asset_1/versions/version_1/original.png",
				},
				contentLength: 16,
				contentType: "image/png",
				promotion: expect.objectContaining({
					onMultipartUploadCreated: expect.any(Function),
				}),
			}),
		);
		expect(recordMediaUploadPromotionMultipartTransaction).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: "session_1",
				ownerId: "user_1",
				finalizationToken: "finalize_1",
				multipartUploadId: "final-multipart-1",
				promotionToken: expect.any(String),
			}),
			expect.anything(),
		);
		expect(completeMediaUploadSessionTransaction).toHaveBeenCalledWith(
			expect.objectContaining({
				finalizationToken: "finalize_1",
				checksum: "a".repeat(64),
				promotion: {
					multipartUploadId: "final-multipart-1",
					promotionToken: expect.any(String),
				},
			}),
			expect.anything(),
		);
	});

	it("reuses a durable final multipart upload without aborting it as stale", async () => {
		vi.mocked(claimMediaUploadSessionFinalizationTransaction).mockResolvedValueOnce(
			finalizationClaim({
				promotionMultipartUploadId: "durable-final-multipart",
				promotionToken: "durable-promotion-token",
			}) as never,
		);

		await expect(
			sealVideoUpload({ sessionId: "session_1" }, "user_1", "video"),
		).resolves.toBeUndefined();

		expect(listMultipartUploads).not.toHaveBeenCalled();
		expect(renewMediaUploadSessionFinalizationLeaseTransaction).not.toHaveBeenCalled();
		expect(recordMediaUploadPromotionMultipartTransaction).not.toHaveBeenCalled();
		expect(promoteStagedObject).toHaveBeenCalledWith(
			expect.objectContaining({
				promotion: { uploadId: "durable-final-multipart" },
			}),
		);
		expect(completeMediaUploadSessionTransaction).toHaveBeenCalledWith(
			expect.objectContaining({
				promotion: {
					multipartUploadId: "durable-final-multipart",
					promotionToken: "durable-promotion-token",
				},
			}),
			expect.anything(),
		);
	});

	it("clears only a missing durable final multipart before retrying with a fresh promotion", async () => {
		vi.mocked(claimMediaUploadSessionFinalizationTransaction).mockResolvedValueOnce(
			finalizationClaim({
				promotionMultipartUploadId: "lost-final-multipart",
				promotionToken: "lost-promotion-token",
			}) as never,
		);
		vi.mocked(promoteStagedObject)
			.mockRejectedValueOnce(
				Object.assign(new Error("final multipart expired"), { name: "NoSuchUpload" }),
			)
			.mockImplementationOnce(async (input) => {
				await input.promotion?.onMultipartUploadCreated?.({
					uploadId: "replacement-final-multipart",
				});
				return {
					bytes: 16,
					sha256: "a".repeat(64),
					etag: "final-etag",
					versionId: "final-version",
				};
			});

		await expect(
			sealVideoUpload({ sessionId: "session_1" }, "user_1", "video"),
		).resolves.toBeUndefined();

		expect(clearMediaUploadPromotionMultipartTransaction).toHaveBeenCalledWith(
			{
				sessionId: "session_1",
				ownerId: "user_1",
				finalizationToken: "finalize_1",
				multipartUploadId: "lost-final-multipart",
				promotionToken: "lost-promotion-token",
			},
			expect.anything(),
		);
		expect(listMultipartUploads).toHaveBeenCalledWith({
			bucket: "media",
			key: "users/user_1/assets/asset_1/versions/version_1/original.png",
		});
		expect(recordMediaUploadPromotionMultipartTransaction).toHaveBeenCalledWith(
			expect.objectContaining({ multipartUploadId: "replacement-final-multipart" }),
			expect.anything(),
		);
		expect(promoteStagedObject).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ promotion: { uploadId: "lost-final-multipart" } }),
		);
		expect(promoteStagedObject).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				promotion: expect.objectContaining({ onMultipartUploadCreated: expect.any(Function) }),
			}),
		);
	});

	it("does not abort candidates discovered before a lost finalization lease", async () => {
		vi.mocked(listMultipartUploads).mockResolvedValueOnce(["newer-claimant-multipart"]);
		vi.mocked(renewMediaUploadSessionFinalizationLeaseTransaction).mockRejectedValueOnce(
			new Error("Upload session finalization is not owned by this token"),
		);

		await expect(sealVideoUpload({ sessionId: "session_1" }, "user_1", "video")).rejects.toThrow(
			/not owned/i,
		);

		expect(listMultipartUploads).toHaveBeenCalledOnce();
		expect(abortMultipartUpload).not.toHaveBeenCalled();
		expect(promoteStagedObject).not.toHaveBeenCalled();
	});

	it("returns an in-progress response without starting a second promotion while another lease is active", async () => {
		vi.mocked(requireOwnedUploadSession).mockResolvedValueOnce(
			uploadSession({ status: "FINALIZING", expiresAt: new Date("2026-08-13T23:59:00Z") }) as never,
		);
		vi.mocked(claimMediaUploadSessionFinalizationTransaction).mockResolvedValueOnce({
			outcome: "IN_PROGRESS",
			asset: { id: "asset_1" },
		} as never);

		await expect(sealVideoUpload({ sessionId: "session_1" }, "user_1", "video")).rejects.toThrow(
			/in progress/i,
		);
		expect(promoteStagedObject).not.toHaveBeenCalled();
		expect(completeMediaUploadSessionTransaction).not.toHaveBeenCalled();
	});

	it("recovers a multipart finalization from persisted parts after multipart completion crashed", async () => {
		const persistedParts = [{ partNumber: 1, etag: "persisted-etag" }];
		vi.mocked(requireOwnedUploadSession).mockResolvedValueOnce(
			uploadSession({
				status: "FINALIZING",
				expectedBytes: BigInt(8 * 1024 * 1024),
				expiresAt: new Date("2026-08-13T23:59:00Z"),
				multipartUploadId: "multipart_1",
				stagingObjectKey: "users/user_1/staging/session_1/nonce.mp4",
				asset: {
					id: "asset_1",
					ownerType: "USER",
					kind: "INPUT",
					verificationEngine: "video-workflow-v1",
					ownerId: "user_1",
					objectKey: "users/user_1/assets/asset_1/versions/version_1/original.mp4",
					mimeType: "video/mp4",
				},
			}) as never,
		);
		vi.mocked(claimMediaUploadSessionFinalizationTransaction).mockResolvedValueOnce(
			finalizationClaim({
				multipartUploadId: "multipart_1",
				stagingObjectKey: "users/user_1/staging/session_1/nonce.mp4",
				finalizationParts: persistedParts,
				asset: {
					id: "asset_1",
					objectKey: "users/user_1/assets/asset_1/versions/version_1/original.mp4",
					mimeType: "video/mp4",
				},
			}) as never,
		);
		vi.mocked(completeMultipartUpload).mockRejectedValueOnce(
			Object.assign(new Error("already completed"), { name: "NoSuchUpload" }),
		);
		vi.mocked(promoteStagedObject).mockResolvedValueOnce({
			bytes: 8 * 1024 * 1024,
			sha256: "b".repeat(64),
			etag: "final-etag",
			versionId: null,
		});
		vi.mocked(completeMediaUploadSessionTransaction).mockResolvedValueOnce({
			id: "asset_1",
			status: "VERIFYING",
			mimeType: "video/mp4",
			byteSize: BigInt(8 * 1024 * 1024),
		} as never);

		await expect(
			sealVideoUpload({ sessionId: "session_1" }, "user_1", "video"),
		).resolves.toBeUndefined();
		expect(completeMultipartUpload).toHaveBeenCalledWith({
			bucket: "media",
			key: "users/user_1/staging/session_1/nonce.mp4",
			uploadId: "multipart_1",
			parts: persistedParts,
		});
		expect(promoteStagedObject).toHaveBeenCalledOnce();
	});

	it("leaves a claimed session recoverable when database completion is temporarily unavailable", async () => {
		vi.mocked(completeMediaUploadSessionTransaction).mockRejectedValueOnce(
			new Error("database connection reset"),
		);

		await expect(sealVideoUpload({ sessionId: "session_1" }, "user_1", "video")).rejects.toThrow(
			/connection reset/i,
		);
		expect(promoteStagedObject).toHaveBeenCalledOnce();
		expect(deleteObject).not.toHaveBeenCalled();
		expect(dispatchJob).not.toHaveBeenCalled();
	});

	it("terminalizes a claimed session with a token CAS when staging is deterministically absent", async () => {
		vi.mocked(promoteStagedObject).mockRejectedValueOnce(
			Object.assign(new Error("staging object missing"), {
				name: "NoSuchKey",
				$metadata: { httpStatusCode: 404 },
			}),
		);

		await expect(sealVideoUpload({ sessionId: "session_1" }, "user_1", "video")).rejects.toThrow(
			/staging object missing/i,
		);
		expect(failMediaUploadSessionFinalizationTransaction).toHaveBeenCalledWith(
			{
				sessionId: "session_1",
				ownerId: "user_1",
				finalizationToken: "finalize_1",
				reason: "UPLOAD_FINALIZATION_VALIDATION_FAILED",
			},
			expect.anything(),
		);
		expect(completeMediaUploadSessionTransaction).not.toHaveBeenCalled();
	});

	it("terminalizes a claimed session when staging bytes fail deterministic media validation", async () => {
		vi.mocked(promoteStagedObject).mockRejectedValueOnce(
			new MediaValidationError(
				"OUTPUT_MEDIA_TYPE_UNSUPPORTED",
				"Provider output has an unsupported media signature",
			),
		);

		await expect(sealVideoUpload({ sessionId: "session_1" }, "user_1", "video")).rejects.toThrow(
			/unsupported media signature/i,
		);
		expect(failMediaUploadSessionFinalizationTransaction).toHaveBeenCalledWith(
			{
				sessionId: "session_1",
				ownerId: "user_1",
				finalizationToken: "finalize_1",
				reason: "UPLOAD_FINALIZATION_VALIDATION_FAILED",
			},
			expect.anything(),
		);
		expect(completeMediaUploadSessionTransaction).not.toHaveBeenCalled();
	});

	it("keeps a claimed session recoverable when staging inspection fails transiently", async () => {
		vi.mocked(promoteStagedObject).mockRejectedValueOnce(
			Object.assign(new Error("storage timeout"), {
				name: "TimeoutError",
				$metadata: { httpStatusCode: 503 },
			}),
		);

		await expect(sealVideoUpload({ sessionId: "session_1" }, "user_1", "video")).rejects.toThrow(
			/storage timeout/i,
		);
		expect(failMediaUploadSessionFinalizationTransaction).not.toHaveBeenCalled();
	});
});
