import { Readable } from "node:stream";

import { MEDIA_VERIFICATION_POLICY_VERSION, MEDIA_VERIFICATION_RULE_VERSION } from "@repo/ai";
import { imageResultFixture } from "@repo/jobs/realtime/image-result.fixture";
import { createProviderOriginalReadUrl } from "@repo/storage/lib/provider-original-access";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { authorizeImageResult, signImageResultReadUrl } from "./lib/image-result";
const mocks = vi.hoisted(() => ({
	reader: { $queryRaw: vi.fn() },
	asset: vi.fn(),
	remote: vi.fn(),
	stored: vi.fn(),
	result: vi.fn(),
	access: vi.fn(),
	open: vi.fn(),
	candidate: vi.fn(),
}));
vi.mock("@repo/database/client", () => ({
	db: {},
	getSnapshotReader: () => mocks.reader,
}));
vi.mock("@repo/storage/lib/provider-original-bytes", () => ({
	readProviderOriginalBytes: mocks.remote,
	readProviderCandidateBytes: mocks.candidate,
}));
vi.mock("@repo/database/media-image-result-access", () => ({
	getImageResultAccess: mocks.access,
	getProviderOriginalAccess: mocks.asset,
}));
vi.mock("@repo/jobs/realtime/image-result", async () => ({
	...(await vi.importActual<typeof import("@repo/jobs/realtime/image-result")>(
		"@repo/jobs/realtime/image-result",
	)),
	readImageDelivery: mocks.result,
}));
vi.mock("@repo/storage", async () => ({
	...(await vi.importActual<typeof import("@repo/storage")>("@repo/storage")),
	readArchivedMediaStream: mocks.stored,
	openInspectedRemoteBody: mocks.open,
}));
import { serveProviderOriginal } from "./provider-original";

const key = "provider-original-v1/users/owner/assets/asset/original.png";
const checksum = "a".repeat(64);
function asset(archiveState = "PENDING") {
	const validUntil = new Date("2099-01-01");
	return {
		url: "https://tempfile.aiquickdraw.com/original.png",
		archiveState,
		archiveChecksum: archiveState === "ARCHIVED" ? checksum : null,
		archiveBytes: archiveState === "ARCHIVED" ? 3n : null,
		id: "asset",
		customerReadable: true,
		ownerId: "owner",
		ownerType: "USER",
		kind: "OUTPUT",
		status: "READY",
		deletedAt: null,
		deleteAfter: null,
		verificationEngine: "legacy",
		mimeType: "image/png",
		checksum,
		byteSize: 3n,
		objectKey: key,
		verificationGeneration: 1,
		verificationAttemptCount: 1,
		verificationProvider: "test",
		verificationProviderTaskId: null,
		verificationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
		verificationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
		verificationValidUntil: validUntil,
		moderationResults: [
			{
				assetChecksum: checksum,
				status: "APPROVED",
				verificationGeneration: 1,
				attemptNumber: 1,
				evidenceKind: "OUTPUT",
				provider: "test",
				providerTaskId: null,
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				validUntil,
			},
		],
	};
}
function request(disposition = "inline") {
	return new Request(
		createProviderOriginalReadUrl({ key, responseContentDisposition: disposition }),
	);
}
beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "original-access-private-key-test-32-characters");
	vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
	vi.stubEnv("MEDIA_SAFETY_ADAPTER", "test");
	vi.stubEnv("MEDIA_ALLOW_TEST_SAFETY_ADAPTER", "true");
	mocks.asset.mockResolvedValue(asset());
	mocks.remote.mockResolvedValue(new Uint8Array([1, 2, 3]));
});
describe("provider original access", () => {
	it.each([true, false])(
		"checks live guest authority after sharing a render (revoked=%s)",
		async (revoked) => {
			const receipt = imageResultFixture();
			receipt.context.guest = true;
			mocks.result.mockResolvedValue({ receipt });
			const url = signImageResultReadUrl(receipt, "inline", "linked").url;
			mocks.result.mockImplementationOnce(async () => {
				expect(mocks.access).not.toHaveBeenCalled();
				mocks.access.mockResolvedValueOnce({
					ownerId: receipt.context.ownerId,
					status: "FINALIZING",
					attemptId: receipt.context.attemptId,
					providerTaskId: receipt.completion.providerTaskId,
					guestExpiresAt: new Date(receipt.context.expiresAt),
					grantedUserId: revoked ? null : "linked",
				});
				return { receipt, preview: new Uint8Array([8, 9]) };
			});
			const response = await serveProviderOriginal(new Request(url));
			expect(mocks.result).toHaveBeenCalledExactlyOnceWith(receipt.context.jobId, receipt.assetId);
			expect(mocks.candidate).not.toHaveBeenCalled();
			expect(mocks.access).toHaveBeenCalledOnce();
			expect(response.status).toBe(revoked ? 404 : 200);
			expect(response.headers.get("cache-control")).toBe("private, no-store");
			expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(revoked ? [] : [8, 9]);
		},
	);
	it.each([false, true])(
		"authorizes early HEAD without pulling image bytes (guest=%s)",
		async (guest) => {
			const receipt = imageResultFixture();
			receipt.context.guest = guest;
			mocks.result.mockResolvedValue({ receipt });
			mocks.access.mockResolvedValue({
				ownerId: receipt.context.ownerId,
				status: "PROVIDER_RUNNING",
				attemptId: receipt.context.attemptId,
				providerTaskId: receipt.completion.providerTaskId,
				guestExpiresAt: guest ? new Date(receipt.context.expiresAt) : null,
			});
			const url = signImageResultReadUrl(receipt).url;
			const head = () => serveProviderOriginal(new Request(url, { method: "HEAD" }));
			const response = await head();
			expect(mocks.result).toHaveBeenCalledExactlyOnceWith(receipt.context.jobId, undefined);
			expect(response.status).toBe(200);
			expect(response.body).toBeNull();
			expect(response.headers.get("content-type")).toBe("image/png");
			expect(response.headers.has("content-length")).toBe(false);
			expect(response.headers.get("cache-control")).toBe("private, no-store");
			mocks.access.mockResolvedValueOnce(null);
			expect((await head()).status).toBe(404);
			expect(mocks.access).toHaveBeenCalledTimes(2);
			expect(mocks.open).not.toHaveBeenCalled();
			expect(mocks.candidate).not.toHaveBeenCalled();
			expect(mocks.stored).not.toHaveBeenCalled();
		},
	);
	it("streams an approved callback source before bytes finish and without R2 or hash reads", async () => {
		const receipt = imageResultFixture();
		mocks.result.mockResolvedValue({ receipt, firstPreview: true });
		mocks.access.mockResolvedValue({
			ownerId: "user-1",
			status: "PROVIDER_RUNNING",
			attemptId: "attempt-1",
			providerTaskId: "remote-1",
			uncertainSubmission: false,
		});
		const source = new Readable({ read() {} });
		mocks.open.mockResolvedValue({
			contentType: "image/png",
			headers: {},
			body: Readable.toWeb(source),
		});
		const response = await serveProviderOriginal(new Request(signImageResultReadUrl(receipt).url));
		expect(response.status).toBe(200);
		expect(source.readableEnded).toBe(false);
		expect(mocks.remote).not.toHaveBeenCalled();
		expect(mocks.stored).not.toHaveBeenCalled();
		expect(mocks.asset).not.toHaveBeenCalled();
		source.push(Buffer.from([1, 2, 3]));
		source.push(null);
		expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
	});
	it("does not open a non-guest receipt for a different recipient", async () => {
		const receipt = imageResultFixture();
		mocks.result.mockResolvedValue({ receipt, firstPreview: true });
		const url = signImageResultReadUrl(receipt, "inline", "unrelated").url;
		expect((await serveProviderOriginal(new Request(url))).status).toBe(404);
		expect(mocks.access).not.toHaveBeenCalled();
		expect(mocks.open).not.toHaveBeenCalled();
		expect(mocks.stored).not.toHaveBeenCalled();
	});
	it.each(["DELETED", "QUARANTINED", "REVERIFY"])(
		"checks %s after source setup using one fresh authorization",
		async (change) => {
			const receipt = imageResultFixture();
			mocks.result.mockResolvedValue({ receipt, firstPreview: true });
			const access = {
				ownerId: "user-1",
				status: "FINALIZING",
				attemptId: "attempt-1",
				providerTaskId: "remote-1",
				assetStatus: "VERIFYING",
				verificationGeneration: 1,
			};
			mocks.access.mockImplementation(async () => access);
			const source = new Readable({ read() {} });
			mocks.open.mockImplementationOnce(async () => {
				expect(mocks.access).not.toHaveBeenCalled();
				if (change === "REVERIFY") access.verificationGeneration = 2;
				else access.assetStatus = change;
				return { contentType: "image/png", headers: {}, body: Readable.toWeb(source) };
			});
			expect(
				(await serveProviderOriginal(new Request(signImageResultReadUrl(receipt).url))).status,
			).toBe(404);
			expect(source.destroyed).toBe(true);
			expect(mocks.access).toHaveBeenCalledOnce();
		},
	);
	it("denies an old policy receipt and keeps registered guest delivery watermarked", async () => {
		const receipt = imageResultFixture();
		receipt.context.guest = true;
		mocks.result.mockResolvedValue({ receipt });
		mocks.candidate.mockResolvedValue(new Uint8Array([1, 2, 3]));
		mocks.access.mockResolvedValue({
			ownerId: "user-1",
			status: "FINALIZING",
			attemptId: "attempt-1",
			providerTaskId: "remote-1",
			grantedUserId: "registered-1",
			guestExpiresAt: new Date(receipt.context.expiresAt),
		});
		const url = signImageResultReadUrl(receipt, "attachment", "registered-1").url;
		const response = await serveProviderOriginal(new Request(url));
		expect(response.status).toBe(200);
		expect(mocks.candidate).toHaveBeenCalledWith(expect.objectContaining({ watermark: true }));
		expect(mocks.access).toHaveBeenCalledWith(
			"job-1",
			receipt.assetId,
			mocks.reader,
			"registered-1",
			expect.objectContaining({
				provider: "test",
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			}),
			receipt,
		);
		expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
		mocks.result.mockResolvedValue({ receipt: { ...receipt, policyVersion: "obsolete-policy" } });
		expect((await serveProviderOriginal(new Request(url))).status).toBe(404);
		expect(mocks.candidate).toHaveBeenCalledOnce();
		mocks.result.mockResolvedValue({ receipt });
		mocks.access.mockResolvedValue({
			ownerId: "user-1",
			status: "FINALIZING",
			attemptId: "attempt-1",
			providerTaskId: "remote-1",
			guestExpiresAt: new Date(receipt.context.expiresAt),
			grantedUserId: "different-user",
		});
		expect((await serveProviderOriginal(new Request(url))).status).toBe(404);
		expect(mocks.candidate).toHaveBeenCalledOnce();
	});
	it.each(["inline", "attachment"] as const)(
		"stops a revoked %s read before fetching an original",
		async (disposition) => {
			const receipt = imageResultFixture();
			mocks.result.mockResolvedValue({ receipt, firstPreview: disposition === "attachment" });
			mocks.access.mockResolvedValue(null);
			const response = await serveProviderOriginal(
				new Request(signImageResultReadUrl(receipt, disposition).url),
			);
			expect(response.status).toBe(404);
			expect(mocks.access).toHaveBeenCalledOnce();
			expect(mocks.remote).not.toHaveBeenCalled();
			expect(mocks.open).not.toHaveBeenCalled();
			expect(mocks.stored).not.toHaveBeenCalled();
		},
	);
	it("rechecks authorization after opening a repeated, not yet imported original", async () => {
		const receipt = imageResultFixture();
		mocks.result.mockResolvedValue({ receipt });
		mocks.access
			.mockResolvedValueOnce({
				ownerId: "user-1",
				status: "PROVIDER_RUNNING",
				attemptId: "attempt-1",
				providerTaskId: "remote-1",
			})
			.mockResolvedValueOnce(null);
		const source = new Readable({ read() {} });
		mocks.open.mockResolvedValueOnce({
			contentType: "image/png",
			headers: {},
			body: Readable.toWeb(source),
		});
		const result = await serveProviderOriginal(new Request(signImageResultReadUrl(receipt).url));
		expect(result.status).toBe(404);
		expect(result.body).toBeNull();
		expect(source.destroyed).toBe(true);
		expect(mocks.access).toHaveBeenCalledTimes(2);
	});
	it.each(
		[true, false].flatMap((guest) =>
			["ok", "revoked", "replaced", "wrong-key", "outage"].map((scenario) => ({ guest, scenario })),
		),
	)(
		"reuses only a bound, still authorized archive ($scenario, guest=$guest)",
		async ({ guest, scenario }) => {
			const receipt = imageResultFixture();
			receipt.context.guest = guest;
			mocks.result.mockResolvedValue({ receipt });
			const url = signImageResultReadUrl(
				receipt,
				guest ? "attachment" : "inline",
				guest ? "linked" : "user-1",
			).url;
			const key = `provider-original-v1/users/user-1/assets/${receipt.assetId}/original.png`;
			const access = {
				ownerId: "user-1",
				status: "SUCCEEDED",
				attemptId: "attempt-1",
				providerTaskId: "remote-1",
				assetStatus: "READY",
				verificationValidUntil: new Date(receipt.context.expiresAt),
				approvedTaskId: receipt.submission.moderationTaskId,
				guestExpiresAt: guest ? new Date(receipt.context.expiresAt) : null,
				grantedUserId: guest ? "linked" : null,
				checksum,
				original: scenario === "wrong-key" ? null : { key, bytes: 3, archived: true },
			};
			mocks.access.mockResolvedValue(access).mockResolvedValueOnce(access);
			if (scenario === "revoked") mocks.access.mockResolvedValueOnce(null);
			if (scenario === "replaced")
				mocks.access.mockResolvedValueOnce({ ...access, checksum: "b".repeat(64) });
			const cancel = vi.fn();
			if (scenario === "outage") mocks.stored.mockRejectedValueOnce(new Error("unavailable"));
			else if (scenario !== "wrong-key")
				mocks.stored.mockResolvedValueOnce({
					contentLength: 3,
					contentType: "image/png",
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(new Uint8Array([4, 5, 6]));
							if (scenario === "ok") controller.close();
						},
						cancel,
					}),
				});
			const response = await serveProviderOriginal(new Request(url));
			expect(mocks.candidate).not.toHaveBeenCalled();
			if (scenario === "wrong-key") {
				expect(response.status).toBe(404);
				expect(mocks.stored).not.toHaveBeenCalled();
				expect(mocks.remote).not.toHaveBeenCalled();
				return;
			}
			expect(mocks.stored).toHaveBeenCalledExactlyOnceWith({ bucket: "media", key });
			expect(mocks.access).toHaveBeenCalledTimes(2);
			if (scenario === "outage") {
				expect(mocks.remote.mock.calls[0]?.[0].watermark).toBe(guest ? true : undefined);
				expect(mocks.remote).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						...(guest ? { watermark: true } : {}),
						checksum,
						bytes: 3,
						url: receipt.completion.outputUrl,
					}),
				);
				expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
				return;
			}
			expect(mocks.remote).not.toHaveBeenCalled();
			if (scenario === "ok") {
				expect(response.status).toBe(200);
				expect(response.headers.get("content-length")).toBe("3");
				expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([4, 5, 6]);
			} else {
				expect(response.status).toBe(404);
				expect(cancel).toHaveBeenCalledOnce();
				expect(response.body).toBeNull();
			}
		},
	);
	it("stops a guest render miss before download if the trial expired", async () => {
		const receipt = imageResultFixture();
		receipt.context.guest = true;
		mocks.result.mockResolvedValue({ receipt });
		mocks.access.mockResolvedValue({
			ownerId: "user-1",
			status: "FINALIZING",
			attemptId: "attempt-1",
			providerTaskId: "remote-1",
			guestExpiresAt: new Date(0),
		});
		const response = await serveProviderOriginal(new Request(signImageResultReadUrl(receipt).url));
		expect(response.status).toBe(404);
		expect(mocks.access).toHaveBeenCalledOnce();
		expect(mocks.open).not.toHaveBeenCalled();
		expect(mocks.candidate).not.toHaveBeenCalled();
		expect(mocks.stored).not.toHaveBeenCalled();
		expect(mocks.remote).not.toHaveBeenCalled();
	});
	it.each([
		["READY", "review-1", "APPROVED", "review-1", 200],
		["READY", null, "APPROVED", null, 404],
		["READY", "different-task", "APPROVED", "different-task", 404],
		["VERIFYING", null, "PENDING", null, 200],
		["VERIFYING", "review-1", "PENDING", "review-1", 200],
		["VERIFYING", "other", "PENDING", "review-1", 404],
		["VERIFYING", "review-1", "PENDING", "other", 404],
		["VERIFYING", null, "REJECTED", null, 404],
		["VERIFYING", null, "BYPASSED", null, 404],
	] as const)(
		"checks one fresh %s approval for task %s / latest review %s (%s)",
		async (assetStatus, taskId, latestReviewStatus, latestReviewTaskId, expected) => {
			const receipt = imageResultFixture();
			mocks.result.mockResolvedValue({ receipt, firstPreview: true });
			mocks.access.mockResolvedValue({
				ownerId: "user-1",
				status: "FINALIZING",
				attemptId: "attempt-1",
				providerTaskId: "remote-1",
				verificationGeneration: 1,
				assetStatus,
				verificationValidUntil: new Date("2099-01-01"),
				approvedTaskId: assetStatus === "READY" ? taskId : null,
				verificationProviderTaskId: taskId,
				latestReviewStatus,
				latestReviewTaskId,
			});
			const source = Readable.from([new Uint8Array([1, 2, 3])]);
			mocks.open.mockResolvedValueOnce({
				contentType: "image/png",
				headers: {},
				body: Readable.toWeb(source),
			});
			const response = await serveProviderOriginal(
				new Request(signImageResultReadUrl(receipt).url),
			);
			expect(response.status).toBe(expected);
			if (expected === 200) expect((await response.arrayBuffer()).byteLength).toBe(3);
			else expect(source.destroyed).toBe(true);
			expect(mocks.access).toHaveBeenCalledOnce();
			expect(mocks.asset).not.toHaveBeenCalled();
		},
	);
	it.each([false, true])(
		"accepts the previous pending task only with proven conversion or retry (guest=%s)",
		async (guest) => {
			const receipt = imageResultFixture();
			receipt.context.guest = guest;
			receipt.reviewInput = "thumbnail";
			receipt.preparedIdentity = { checksum, bytes: 3 };
			const failure = {
				taskId: "previous",
				status: "failed" as const,
				code: guest ? "PROVIDER_TIMEOUT" : "MEDIA_INVALID",
			};
			receipt.priorReview = {
				moderationTaskId: "previous",
				idempotencyKey: "previous-key",
				decision: {
					decision: "ERROR",
					ruleVersion: receipt.submission.ruleVersion,
					reasonCode: guest ? "MODERATION_TIMEOUT" : "MODERATION_MEDIA_INVALID",
					evidence: {
						requestId: "previous",
						models: ["nsfw-filter-2"],
						operations: 1,
						scores: {},
						seeapiFailure: failure,
					},
				},
			};
			mocks.access.mockResolvedValue({
				ownerId: "user-1",
				status: "FINALIZING",
				attemptId: "attempt-1",
				providerTaskId: "remote-1",
				assetStatus: "VERIFYING",
				verificationProviderTaskId: "previous",
				latestReviewStatus: "PENDING",
				latestReviewTaskId: "previous",
				guestExpiresAt: guest ? new Date(receipt.context.expiresAt) : null,
			});
			expect(await authorizeImageResult(receipt, "user-1")).toMatchObject({ ownerId: "user-1" });
			failure.taskId = "unrelated";
			expect(await authorizeImageResult(receipt, "user-1")).toBeNull();
		},
	);
	it.each(["svg", "gif"] as const)(
		"serves an approved %s original before archival",
		async (format) => {
			const originalKey = key.replace(".png", `.${format}`);
			const mimeType = format === "svg" ? "image/svg+xml" : "image/gif";
			mocks.asset.mockResolvedValue({ ...asset(), mimeType, objectKey: originalKey });
			const response = await serveProviderOriginal(
				new Request(
					createProviderOriginalReadUrl({
						key: originalKey,
						responseContentDisposition: `attachment; filename="asset.${format}"`,
					}),
				),
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe(mimeType);
			expect(response.headers.get("content-disposition")).toBe(
				`attachment; filename="asset.${format}"`,
			);
			if (format === "svg")
				expect(response.headers.get("content-security-policy")).toContain("sandbox");
			expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
			expect(mocks.remote).toHaveBeenCalledWith(expect.objectContaining({ mimeType }));
			expect(mocks.stored).not.toHaveBeenCalled();
		},
	);
	it("serves the full approved original and attachment before archive without exposing its provider URL", async () => {
		const response = await serveProviderOriginal(request('attachment; filename="asset.png"'));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-disposition")).toBe('attachment; filename="asset.png"');
		expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
		expect(mocks.stored).not.toHaveBeenCalled();
		expect(response.headers.get("location")).toBeNull();
	});
	it.each(["VERIFYING", "QUARANTINED", "VERIFICATION_FAILED", "DELETED"])(
		"denies %s even with an otherwise valid signed capability",
		async (status) => {
			mocks.asset.mockResolvedValue({ ...asset(), status });
			expect((await serveProviderOriginal(request())).status).toBe(404);
			expect(mocks.remote).not.toHaveBeenCalled();
		},
	);
	it.each(["before", "during"])(
		"withholds an original when authorization is withdrawn %s the transfer",
		async (when) => {
			const withdrawn = { ...asset(), customerReadable: false };
			if (when === "during") mocks.asset.mockResolvedValueOnce(asset());
			mocks.asset.mockResolvedValueOnce(withdrawn);
			const response = await serveProviderOriginal(request());
			expect(response.status).toBe(404);
			expect(await response.text()).toBe("");
			expect(mocks.remote).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
		},
	);

	it("checks the signed guest grant again before releasing stored bytes", async () => {
		const url = new URL(createProviderOriginalReadUrl({ key, guestGrantId: "grant-1" }));
		mocks.asset
			.mockResolvedValueOnce(asset())
			.mockResolvedValueOnce({ ...asset(), customerReadable: false });
		expect((await serveProviderOriginal(new Request(url))).status).toBe(404);
		expect(mocks.asset.mock.calls.map((args) => args[2])).toEqual(["grant-1", "grant-1"]);
		for (const scope of ["approved", "admin", "grant:other", "grant:"]) {
			url.searchParams.set("scope", scope);
			expect((await serveProviderOriginal(new Request(url))).status).toBe(403);
		}
		expect(mocks.asset).toHaveBeenCalledTimes(2);
	});
	it("rejects token tampering before any database or provider read", async () => {
		const url = new URL(request().url);
		url.searchParams.set("key", key.replace("owner", "other"));
		expect((await serveProviderOriginal(new Request(url))).status).toBe(403);
		expect(mocks.asset).not.toHaveBeenCalled();
	});
	it("does not allow a customer capability to escalate to administrator scope", async () => {
		const url = new URL(request().url);
		url.searchParams.set("scope", "admin");
		expect((await serveProviderOriginal(new Request(url))).status).toBe(403);
		expect(mocks.asset).not.toHaveBeenCalled();
	});
	it("allows an independently signed administrator grant to inspect rejected output", async () => {
		mocks.asset.mockResolvedValue({ ...asset(), customerReadable: false, status: "QUARANTINED" });
		const response = await serveProviderOriginal(
			new Request(createProviderOriginalReadUrl({ key, scope: "admin" })),
		);
		expect(response.status).toBe(200);
		expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
	});
	it.each([{ ownerId: "another" }, { id: "different" }, { ownerType: "ORGANIZATION" }])(
		"binds a signed read to its current owner and asset %j",
		async (change) => {
			mocks.asset.mockResolvedValue({ ...asset(), ...change });
			expect((await serveProviderOriginal(request())).status).toBe(404);
			expect(mocks.remote).not.toHaveBeenCalled();
		},
	);
	it("closes the archive stream if the final authority read fails", async () => {
		const cancel = vi.fn();
		mocks.stored.mockResolvedValueOnce({
			contentLength: 3,
			contentType: "image/png",
			body: new ReadableStream({ cancel }),
		});
		mocks.asset
			.mockResolvedValueOnce(asset("ARCHIVED"))
			.mockRejectedValueOnce(new Error("unavailable"));
		expect((await serveProviderOriginal(request())).status).toBe(503);
		expect(cancel).toHaveBeenCalledOnce();
		expect(mocks.remote).not.toHaveBeenCalled();
	});
	it("rechecks the signed deadline after loading remote bytes", async () => {
		vi.useFakeTimers();
		try {
			const signed = new Request(createProviderOriginalReadUrl({ key, expiresIn: 1 }));
			mocks.remote.mockImplementationOnce(async () => {
				vi.advanceTimersByTime(1000);
				return new Uint8Array([1, 2, 3]);
			});
			expect((await serveProviderOriginal(signed)).status).toBe(404);
			expect(mocks.asset).toHaveBeenCalledTimes(2);
			expect(mocks.asset).toHaveBeenCalledWith(key, mocks.reader, undefined);
		} finally {
			vi.useRealTimers();
		}
	});
	it.each([true, false])(
		"does not deliver a different image type under a callback receipt (first=%s)",
		async (firstPreview) => {
			const receipt = imageResultFixture();
			mocks.result.mockResolvedValue({ receipt, firstPreview });
			mocks.access.mockResolvedValue({
				ownerId: receipt.context.ownerId,
				status: "PROVIDER_RUNNING",
				attemptId: receipt.context.attemptId,
				providerTaskId: receipt.completion.providerTaskId,
			});
			const source = new Readable({ read() {} });
			mocks.open.mockResolvedValueOnce({
				contentType: "image/svg+xml",
				headers: {},
				body: Readable.toWeb(source),
			});
			expect(
				(await serveProviderOriginal(new Request(signImageResultReadUrl(receipt).url))).status,
			).toBe(503);
			expect(source.destroyed).toBe(true);
			expect(mocks.access).toHaveBeenCalledTimes(firstPreview ? 0 : 1);
		},
	);
	it("withdraws an expired review even when a matching archived copy exists", async () => {
		mocks.asset.mockResolvedValue(asset("ARCHIVED"));
		const cancel = vi.fn();
		mocks.stored.mockResolvedValue({
			contentLength: 3,
			contentType: "image/png",
			body: new ReadableStream({ cancel }),
		});
		mocks.asset
			.mockResolvedValueOnce(asset("ARCHIVED"))
			.mockResolvedValueOnce({ ...asset("ARCHIVED"), verificationValidUntil: new Date(0) });
		expect((await serveProviderOriginal(request())).status).toBe(404);
		expect(cancel).toHaveBeenCalledOnce();
	});
	it("uses only a matching archived identity and falls back during storage outage", async () => {
		mocks.asset.mockResolvedValue(asset("ARCHIVED"));
		mocks.stored.mockRejectedValue(new Error("unavailable"));
		expect((await serveProviderOriginal(request())).status).toBe(200);
		expect(mocks.remote).toHaveBeenCalledOnce();
	});
	it("never sends provider bytes after identity failure or deletion during the fetch", async () => {
		mocks.remote.mockRejectedValueOnce(new Error("ORIGINAL_IDENTITY_CHANGED"));
		expect((await serveProviderOriginal(request())).status).toBe(503);
		mocks.asset
			.mockResolvedValueOnce(asset())
			.mockResolvedValueOnce({ ...asset(), status: "DELETED" });
		expect((await serveProviderOriginal(request())).status).toBe(404);
	});
});
