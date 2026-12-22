import { call, ORPCError } from "@orpc/server";
import { MOTION_LAYERS } from "@repo/config";
import { runWithMediaJobEvents } from "@repo/jobs/realtime/context";
import { imageResultNotification } from "@repo/jobs/realtime/image-result";
import { imageResultFixture } from "@repo/jobs/realtime/image-result.fixture";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	getStatus: vi.fn(),
	heldRejection: vi.fn(),
	inputSafety: vi.fn(),
	result: vi.fn(async () => null as ReturnType<typeof imageResultFixture> | null),
	database: {},
	sign: vi.fn(async () => "https://private.test/preview"),
}));

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("@repo/database/client", () => ({
	db: mocks.database,
	getSnapshotReader: () => mocks.database,
}));
vi.mock("@repo/database/media-job-status", () => ({
	getOwnedGenerationJobStatus: mocks.getStatus,
	hasOwnedHeldKiePolicyRejection: mocks.heldRejection,
	getOwnedJobInputSexualContentConfirmation: mocks.inputSafety,
}));
vi.mock("@repo/jobs/realtime/image-result", async () => ({
	...(await vi.importActual<typeof import("@repo/jobs/realtime/image-result")>(
		"@repo/jobs/realtime/image-result",
	)),
	readImageResult: mocks.result,
}));
vi.mock("@repo/storage", () => ({ createSignedReadUrl: mocks.sign }));

import { currentMediaAssetVerificationBoundary } from "../lib/asset-authorization";
import { getJob } from "./get-job";

const boundary = currentMediaAssetVerificationBoundary();
const validUntil = new Date("2099-01-01T00:00:00Z");

const asset = (id: string, status = "READY") => ({
	id,
	ownerType: "USER",
	ownerId: "user-1",
	kind: id.includes("input") ? "INPUT" : "OUTPUT",
	status,
	mimeType: "image/png",
	byteSize: 128n,
	width: 64,
	height: 64,
	durationMillis: null,
	objectKey: `private/${id}`,
	checksum: "a".repeat(64),
	verificationEngine: "legacy",
	verificationGeneration: 1,
	verificationAttemptCount: 1,
	verificationProvider: boundary.provider,
	verificationProviderTaskId: "audit-1",
	verificationRuleVersion: boundary.ruleVersion,
	verificationPolicyVersion: boundary.policyVersion,
	verificationValidUntil: validUntil,
	deleteAfter: null,
	deletedAt: null,
	updatedAt: new Date("2026-08-25T00:00:00.000Z"),
	createdAt: new Date("2026-08-25T00:00:00.000Z"),
	moderationResults: [
		{
			id: "audit-1",
			status: "APPROVED",
			assetChecksum: "a".repeat(64),
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: id.includes("input") ? "INPUT" : "OUTPUT",
			provider: boundary.provider,
			providerTaskId: "audit-1",
			ruleVersion: boundary.ruleVersion,
			policyVersion: boundary.policyVersion,
			validUntil,
			createdAt: new Date("2026-08-25T00:00:00.000Z"),
		},
	],
});

const baseJob = {
	id: "job-1",
	status: "SUCCEEDED",
	version: 3,
	creditsReserved: 17n,
	productKey: "image-gpt-image-2",
	inputSnapshot: {
		kind: "image-to-image",
		prompt: "Private prompt",
		sourceAssetId: "asset-input",
		skuKey: "gpt-image-2-4k",
		aspectRatio: "4:5",
		providerModelId: "must-not-leak",
		providerCostMicros: 80_000,
	},
	failureCode: null,
	createdAt: new Date("2026-08-25T00:00:00.000Z"),
	updatedAt: new Date("2026-08-25T00:01:00.000Z"),
	reservation: { settledAmount: 17n, releasedAmount: 0n },
	attempt: { progress: 100, status: "SUCCEEDED", uncertainSubmission: false },
	assets: [
		{ role: "INPUT", position: 0, asset: asset("asset-input") },
		{ role: "OUTPUT", position: 0, asset: asset("asset-output") },
	],
};

function importedOutput(receipt: ReturnType<typeof imageResultFixture>) {
	const output = asset(receipt.assetId);
	output.verificationProviderTaskId = receipt.submission.moderationTaskId;
	output.moderationResults[0]!.providerTaskId = receipt.submission.moderationTaskId;
	return output;
}

describe("getJob", () => {
	it.each([false, true])(
		"requires both original ordered, approved inputs to offer a retry (compact=%s)",
		async (compact) => {
			const first = { role: "INPUT", position: 0, asset: asset("asset_inputfirst123456789") };
			const second = { role: "INPUT", position: 1, asset: asset("asset_inputsecond123456789") };
			const failed = {
				...baseJob,
				status: "FAILED",
				failureCode: "GENERATION_TIMEOUT",
				inputSnapshot: {
					...baseJob.inputSnapshot,
					sourceAssetId: first.asset.id,
					referenceAssetId: second.asset.id,
				},
				reservation: { status: "SETTLED", settledAmount: 0n, releasedAmount: 17n },
			};
			const poll = () =>
				call(
					getJob,
					{ jobId: failed.id, ...(compact ? { knownInput: true as const } : {}) },
					{ context: { headers: new Headers() } },
				);
			mocks.getStatus.mockResolvedValueOnce({ ...failed, assets: [first, second] });
			const ready = await poll();
			expect(ready.canRetry).toBe(true);
			expect(ready.inputAssets.map(({ id }) => id)).toEqual([first.asset.id, second.asset.id]);
			if (!compact) expect(ready.input?.referenceAssetId).toBe(second.asset.id);
			for (const assets of [
				[first],
				[second],
				[
					{ ...first, asset: second.asset },
					{ ...second, asset: first.asset },
				],
				[first, { ...second, asset: { ...second.asset, ownerId: "foreign" } }],
				[first, { ...second, asset: { ...second.asset, moderationResults: [] } }],
				[{ ...first, asset: { ...first.asset, deletedAt: new Date() } }, second],
			]) {
				mocks.getStatus.mockResolvedValueOnce({ ...failed, assets });
				expect(await poll()).toMatchObject({
					canRetry: false,
					inputReferenceState: "UNAVAILABLE",
					inputAssets: [],
				});
			}
			mocks.getStatus.mockResolvedValueOnce({
				...failed,
				assets: [first, { ...second, asset: { ...second.asset, deleteAfter: new Date(0) } }],
			});
			expect(await poll()).toMatchObject({
				canRetry: false,
				inputReferenceState: "EXPIRED",
				inputAssets: [],
			});
		},
	);
	it.each([
		[false, false],
		[false, true],
		[true, false],
		[true, true],
	] as const)(
		"advertises job events only when switched on (%s) and bound (%s)",
		async (enabled, bound) => {
			vi.stubEnv("MEDIA_JOB_EVENTS_ENABLED", String(enabled));
			try {
				mocks.getStatus.mockResolvedValue(baseJob);
				const binding = bound ? { idFromName: vi.fn(), get: vi.fn() } : undefined;
				const result = await runWithMediaJobEvents(binding, () =>
					call(getJob, { jobId: baseJob.id }, { context: { headers: new Headers() } }),
				);
				expect(result.eventsEnabled).toBe(enabled && bound);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it.each([
		["FINALIZING", false, 0],
		["SUCCEEDED", true, 0],
		["SUCCEEDED", false, 4],
	] as const)(
		"publishes only a complete approved layer stack (%s, hidden %s)",
		async (status, hidden, count) => {
			const assets = Array.from({ length: 4 }, (_, position) => ({
				role: "OUTPUT",
				position,
				asset: asset("layer-" + position, hidden && position === 2 ? "VERIFYING" : "READY"),
			}));
			mocks.getStatus.mockResolvedValue({
				...baseJob,
				status,
				assets,
				productKey: MOTION_LAYERS.productKey,
				inputSnapshot: {
					...baseJob.inputSnapshot,
					skuKey: MOTION_LAYERS.skuKey,
					prompt: MOTION_LAYERS.prompt,
					aspectRatio: "auto",
				},
			});
			const result = await call(
				getJob,
				{ jobId: baseJob.id },
				{ context: { headers: new Headers() } },
			);
			expect(result.assets.map(({ id }) => id)).toEqual(
				assets.slice(0, count).map(({ asset }) => asset.id),
			);
			expect(mocks.sign).toHaveBeenCalledTimes(count);
		},
	);
	it.each([true, false])(
		"reports the image outcome independently of an open reservation (verified rejection=%s)",
		async (verified) => {
			mocks.getStatus.mockResolvedValue({
				...baseJob,
				status: "NEEDS_RECONCILIATION",
				failureCode: "RECONCILIATION_TERMINAL_UNVERIFIED",
				assets: [],
				reservation: { status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n },
			});
			mocks.heldRejection.mockResolvedValue(verified);
			const result = await call(
				getJob,
				{ jobId: "job-1" },
				{ context: { headers: new Headers() } },
			);
			expect(result).toMatchObject({
				status: verified ? "FAILED" : "NEEDS_RECONCILIATION",
				failureCode: verified
					? "PROVIDER_POLICY_REJECTED_BILLING_PENDING"
					: "RECONCILIATION_TERMINAL_UNVERIFIED",
				failureReason: verified ? "CONTENT_NOT_ALLOWED" : null,
				moderationBilling: null,
				creditsReserved: "17",
				creditsCharged: "0",
				creditsReleased: "0",
				canRetry: false,
				canCancel: false,
				assets: [],
			});
		},
	);

	it("shows approved callback output before asset import or settlement", async () => {
		const receipt = imageResultFixture();
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "s".repeat(32));
		mocks.result.mockResolvedValueOnce(receipt);
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "PROVIDER_RUNNING",
			assets: [],
			attempt: {
				directReview: true,
				id: "attempt-1",
				providerTaskId: "remote-1",
				status: "RUNNING",
				uncertainSubmission: false,
			},
			reservation: { settledAmount: 0n, releasedAmount: 0n },
		});
		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		expect(result.status).toBe("FINALIZING");
		expect(result.assets[0]?.preview?.url).toContain("/api/media/original?result=");
		expect(JSON.stringify(result)).not.toContain("tempfile.aiquickdraw.com");
		expect(result.creditsCharged).toBe("0");
		expect(mocks.sign).not.toHaveBeenCalled();
	});
	it.each(["SUCCEEDED", "FINALIZING"])(
		"serves the stored original without reading the callback hub during %s",
		async (status) => {
			const receipt = imageResultFixture();
			vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
			vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "s".repeat(32));
			const output = importedOutput(receipt);
			output.objectKey = `provider-original-v1/users/user-1/assets/${output.id}/original.png`;
			mocks.getStatus.mockResolvedValue({
				...baseJob,
				status,
				assets: [{ role: "OUTPUT", position: 0, asset: output }],
				attempt: {
					directReview: true,
					id: "attempt-1",
					providerTaskId: "remote-1",
					status: "SUCCEEDED",
				},
			});
			const result = await call(
				getJob,
				{ jobId: "job-1" },
				{ context: { headers: new Headers() } },
			);
			expect(result.assets).toHaveLength(1);
			expect(result.assets[0]).toMatchObject({ id: receipt.assetId, byteSize: "128", width: 64 });
			const url = new URL(result.assets[0]!.preview!.url);
			expect(url.searchParams.get("key")).toBe(output.objectKey);
			expect(url.searchParams.has("result")).toBe(false);
			expect(mocks.result).not.toHaveBeenCalled();
			expect(mocks.sign).not.toHaveBeenCalled();
		},
	);
	it.each([
		"RESERVED",
		"DISPATCH_QUEUED",
		"SUBMITTING",
		"FAILED",
		"NEEDS_RECONCILIATION",
		"CANCELED",
		"SUCCEEDED",
	])("never probes the delivery hub for %s without a pending result", async (status) => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status,
			assets: [],
			attempt: {
				directReview: true,
				id: "attempt-1",
				providerTaskId: "remote-1",
				status: "RUNNING",
			},
		});
		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		expect(result.assets).toEqual([]);
		expect(mocks.result).not.toHaveBeenCalled();
	});
	it("does not wake the hub for accepted attempts without a signed review", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "PROVIDER_RUNNING",
			assets: [],
			attempt: {
				id: "attempt-1",
				provider: "kie",
				providerTaskId: "remote-1",
				status: "RUNNING",
				directReview: false,
			},
		});
		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		expect(result.assets).toEqual([]);
		expect(mocks.result).not.toHaveBeenCalled();
		expect(result).not.toHaveProperty("directReview");
	});
	it("checks the owner before consulting the hub and detects approval without a job version change", async () => {
		const receipt = imageResultFixture();
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "s".repeat(32));
		const pending = {
			...baseJob,
			status: "PROVIDER_RUNNING",
			attempt: {
				directReview: true,
				id: "attempt-1",
				providerTaskId: "remote-1",
				status: "RUNNING",
			},
			assets: [],
		};
		mocks.getStatus.mockImplementation(async () => {
			expect(mocks.result).toHaveBeenCalledTimes(mocks.getStatus.mock.calls.length - 1);
			return pending;
		});
		const read = () => call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		const first = await read();
		expect(first.assets).toEqual([]);
		mocks.result.mockResolvedValueOnce(receipt);
		const second = await read();
		expect(second.version).toBe(first.version);
		expect(second.assets[0]?.id).toBe(receipt.assetId);
		expect(second.observedAt).toBeGreaterThanOrEqual(first.observedAt);
	});
	it("refreshes a stored preview from current authorization without another hub read or image remount", async () => {
		const receipt = imageResultFixture();
		const output = importedOutput(receipt);
		const stored = {
			...baseJob,
			assets: [{ role: "OUTPUT", asset: output }],
			attempt: {
				directReview: true,
				id: "attempt-1",
				providerTaskId: "remote-1",
				status: "SUCCEEDED",
			},
		};
		const input = {
			jobId: stored.id,
			previews: [
				{ version: imageResultNotification(receipt).eventId, expiresAt: Date.now() + 20_000 },
			],
		};
		mocks.getStatus.mockResolvedValue(stored);
		mocks.sign.mockResolvedValueOnce("fresh-signature");
		const first = await call(getJob, input, { context: { headers: new Headers() } });
		expect(first.assets[0]).toMatchObject({
			contentVersion: input.previews[0]!.version,
			preview: { url: "fresh-signature" },
			visibleUntil: validUntil.toISOString(),
		});
		const second = await call(
			getJob,
			{
				...input,
				previews: [{ version: `mju_${"b".repeat(64)}`, expiresAt: Date.now() + 90_000 }],
			},
			{ context: { headers: new Headers() } },
		);
		expect(second.assets[0]?.contentVersion).toBe(input.previews[0]!.version);
		expect(mocks.getStatus).toHaveBeenCalledTimes(2);
		expect(mocks.result).not.toHaveBeenCalled();
		expect(mocks.sign).toHaveBeenCalledTimes(2);
	});
	it("only suppresses signatures for an authorized unchanged output within its current lifetime", async () => {
		const context = { headers: new Headers() };
		const read = (previews?: false | { version: string; expiresAt: number }[]) =>
			call(getJob, { jobId: baseJob.id, previews }, { context });
		mocks.getStatus.mockResolvedValue(baseJob);
		const first = (await read()).assets[0]!;
		const known = [
			{ version: first.contentVersion, expiresAt: Date.parse(first.preview!.expiresAt) },
		];
		const repeated = await read(known);
		expect(repeated.assets).toEqual([{ ...first, preview: null }]);
		expect((await read(false)).assets[0]?.preview).toBeNull();
		expect(mocks.sign).toHaveBeenCalledTimes(1);
		const shortened = { ...asset(first.id), deleteAfter: new Date(Date.now() + 80_000) };
		mocks.getStatus.mockResolvedValueOnce({
			...baseJob,
			assets: [{ role: "OUTPUT", asset: shortened }],
		});
		const shorter = (await read(known)).assets[0]!;
		expect(Date.parse(shorter.preview!.expiresAt)).toBeLessThanOrEqual(
			shortened.deleteAfter.getTime(),
		);
		mocks.getStatus.mockResolvedValueOnce({
			...baseJob,
			assets: [{ role: "OUTPUT", asset: { ...asset(first.id), objectKey: "private/other" } }],
		});
		const changed = (await read(known)).assets[0]!;
		expect(changed.contentVersion).not.toEqual(first.contentVersion);
		expect(changed.preview?.url).toBeTruthy();
		mocks.getStatus.mockResolvedValueOnce({ ...baseJob, promptRejected: true });
		expect((await read(known)).assets).toEqual([]);
		expect(mocks.getStatus).toHaveBeenCalledTimes(6);
		expect(mocks.sign).toHaveBeenCalledTimes(3);
	});
	it("reauthorizes the same direct result before and after import and signs again on demand", async () => {
		const receipt = imageResultFixture();
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "s".repeat(32));
		const job = {
			...baseJob,
			status: "FINALIZING",
			assets: [],
			attempt: {
				directReview: true,
				id: "attempt-1",
				providerTaskId: "remote-1",
				status: "RUNNING",
			},
		};
		const context = { headers: new Headers() };
		const request = {
			jobId: job.id,
			previews: [
				{ version: imageResultNotification(receipt).eventId, expiresAt: Date.now() + 60_000 },
			],
		};
		mocks.getStatus.mockResolvedValue(job);
		mocks.result.mockResolvedValueOnce(receipt);
		expect((await call(getJob, request, { context })).assets[0]?.preview).toBeNull();
		expect((await call(getJob, request, { context })).assets).toEqual([]);
		mocks.getStatus.mockResolvedValue({
			...job,
			assets: [{ role: "OUTPUT", asset: importedOutput(receipt) }],
		});
		expect((await call(getJob, request, { context })).assets[0]?.preview).toBeNull();
		expect(
			(await call(getJob, { jobId: job.id }, { context })).assets[0]?.preview?.url,
		).toBeTruthy();
		expect(mocks.result).toHaveBeenCalledTimes(2);
		expect(mocks.getStatus).toHaveBeenCalledTimes(4);
		expect(mocks.sign).toHaveBeenCalledTimes(1);
	});
	it("rejects retired or unbounded preview hints", async () => {
		for (const hints of [
			{ previewedAssetId: "x", previewedVersion: "x" },
			{
				previews: Array.from({ length: MOTION_LAYERS.count + 1 }, () => ({
					version: "a".repeat(64),
					expiresAt: Date.now() + 50_000,
				})),
			},
			{ previews: [{ version: "a".repeat(64), expiresAt: 1, url: "private" }] },
		]) {
			await expect(
				call(getJob, { jobId: baseJob.id, ...hints }, { context: { headers: new Headers() } }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(mocks.getStatus).not.toHaveBeenCalled();
	});
	it("falls back to the current receipt before import even with a preview hint", async () => {
		const receipt = imageResultFixture();
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "s".repeat(32));
		mocks.result.mockResolvedValueOnce(receipt);
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "PROVIDER_RUNNING",
			attempt: {
				directReview: true,
				id: "attempt-1",
				providerTaskId: "remote-1",
				status: "RUNNING",
			},
			assets: [],
		});
		const result = await call(
			getJob,
			{ jobId: "job-1", previews: [{ version: "e".repeat(64), expiresAt: Date.now() + 90_000 }] },
			{ context: { headers: new Headers() } },
		);
		expect(mocks.result).toHaveBeenCalledExactlyOnceWith("job-1", "approved");
		expect(result.assets[0]?.contentVersion).toBe(imageResultNotification(receipt).eventId);
		expect(JSON.stringify(result)).not.toContain(receipt.submission.moderationTaskId);
		expect(result.assets[0]?.preview?.url).toContain("/api/media/original?result=");
	});
	it.each([
		[null, null, 1],
		["review-1", "review-1", 1],
		["other", null, 0],
		["other", "review-1", 0],
		["review-1", "other", 0],
	] as const)(
		"checks a pending asset's task %s and latest review %s before sharing an early result",
		async (verificationProviderTaskId, providerTaskId, count) => {
			const receipt = imageResultFixture();
			vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
			vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "s".repeat(32));
			mocks.result.mockResolvedValueOnce(receipt);
			const output = {
				...asset(receipt.assetId, "VERIFYING"),
				verificationProviderTaskId,
				moderationResults: providerTaskId ? [{ status: "PENDING", providerTaskId }] : [],
			};
			mocks.getStatus.mockResolvedValue({
				...baseJob,
				status: "FINALIZING",
				assets: [{ role: "OUTPUT", asset: output }],
				attempt: {
					directReview: true,
					id: "attempt-1",
					providerTaskId: "remote-1",
					status: "SUCCEEDED",
				},
			});
			const result = await call(
				getJob,
				{
					jobId: "job-1",
					previews: [
						{ version: imageResultNotification(receipt).eventId, expiresAt: Date.now() + 90_000 },
					],
				},
				{ context: { headers: new Headers() } },
			);
			expect(result.assets).toHaveLength(count);
			expect(mocks.sign).not.toHaveBeenCalled();
		},
	);
	it("never signs beyond the stored output lifetime", async () => {
		const receipt = imageResultFixture();
		const deleteAfter = new Date(Date.now() + 60_000);
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
		vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "s".repeat(32));
		mocks.result.mockResolvedValueOnce(receipt);
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			assets: [{ role: "OUTPUT", asset: { ...importedOutput(receipt), deleteAfter } }],
			attempt: {
				directReview: true,
				id: "attempt-1",
				providerTaskId: "remote-1",
				status: "SUCCEEDED",
			},
		});
		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		expect(result.assets[0]).toMatchObject({
			visibleUntil: deleteAfter.toISOString(),
		});
		expect(Date.parse(result.assets[0]!.preview!.expiresAt)).toBeLessThanOrEqual(
			deleteAfter.getTime(),
		);
		expect(mocks.result).not.toHaveBeenCalled();
	});
	it.each([
		{ verificationValidUntil: new Date(0) },
		{ verificationEngine: "video-workflow-v1" },
		{ verificationEngine: undefined },
		{ ownerId: "foreign" },
		{ deletedAt: new Date() },
		{ deleteAfter: new Date(0) },
		{ moderationResults: [{ status: "REJECTED" }] },
		{ verificationGeneration: 2 },
	])("does not let a preview hint or callback restore a revoked output (%j)", async (changes) => {
		const receipt = imageResultFixture();
		mocks.result.mockResolvedValueOnce(receipt);
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			assets: [{ role: "OUTPUT", asset: { ...importedOutput(receipt), ...changes } }],
			attempt: {
				directReview: true,
				id: "attempt-1",
				providerTaskId: "remote-1",
				status: "SUCCEEDED",
			},
		});
		const result = await call(
			getJob,
			{
				jobId: "job-1",
				previews: [
					{ version: imageResultNotification(receipt).eventId, expiresAt: Date.now() + 90_000 },
				],
			},
			{ context: { headers: new Headers() } },
		);
		expect(result.assets).toEqual([]);
		expect(mocks.sign).not.toHaveBeenCalled();
	});
	it("reads owner-scoped state and includes an authorized preview in one response", async () => {
		mocks.getStatus.mockResolvedValue(baseJob);
		const responseHeaders = new Headers();
		const result = await call(
			getJob,
			{ jobId: "job-1" },
			{ context: { headers: new Headers(), responseHeaders, requestId: "request-1" } },
		);
		expect(responseHeaders.get("Cache-Control")).toBe("private, no-store");
		expect(result.assets[0]).toMatchObject({
			preview: { url: "https://private.test/preview" },
			contentVersion: expect.any(String),
		});
		expect(result).toMatchObject({
			requestId: "request-1",
			observedAt: expect.any(Number),
		});
		expect(mocks.getStatus).toHaveBeenCalledExactlyOnceWith(
			"job-1",
			"user-1",
			mocks.database,
			undefined,
		);
	});
	it.each(["PENDING", "REJECTED", "ERROR", "REVIEW", "BYPASSED"])(
		"does not sign %s as approved",
		async (status) => {
			const output = asset("blocked");
			output.moderationResults[0].status = status;
			mocks.getStatus.mockResolvedValue({
				...baseJob,
				assets: [{ role: "OUTPUT", asset: output }],
			});
			const result = await call(
				getJob,
				{ jobId: "job-1" },
				{ context: { headers: new Headers() } },
			);
			expect(result.assets).toEqual([]);
			expect(mocks.sign).not.toHaveBeenCalled();
		},
	);
	it("never signs historical technical-outage bypasses as approved", async () => {
		const { MODERATION_BYPASS_REASON } = await import("@repo/config");
		const output = asset("bypassed");
		Object.assign(output.moderationResults[0], {
			status: "BYPASSED",
			reasonCode: MODERATION_BYPASS_REASON,
		});
		mocks.getStatus.mockResolvedValue({ ...baseJob, assets: [{ role: "OUTPUT", asset: output }] });
		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		expect(result.assets).toEqual([]);
		expect(mocks.sign).not.toHaveBeenCalled();
	});
	it.each([
		{ deleteAfter: new Date(0) },
		{ deletedAt: new Date() },
		{ status: "QUARANTINED" },
		{ verificationValidUntil: new Date(0) },
		{ verificationGeneration: 2 },
		{ checksum: "b".repeat(64) },
		{ verificationPolicyVersion: "old-policy" },
		{ ownerType: "GUEST" },
	])("never signs expired, revoked, mismatched or guest assets: %j", async (changes) => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			assets: [{ role: "OUTPUT", asset: { ...asset("blocked"), ...changes } }],
		});
		expect(
			(await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } })).assets,
		).toEqual([]);
		expect(mocks.sign).not.toHaveBeenCalled();
	});
	it("removes the preview after revocation even when the job version is unchanged", async () => {
		mocks.getStatus.mockResolvedValue(baseJob);
		const before = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		mocks.getStatus.mockResolvedValue({ ...baseJob, assets: [] });
		const after = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		expect(after.version).toBe(before.version);
		expect(before.assets).toHaveLength(1);
		expect(after.assets).toEqual([]);
		expect(after.observedAt).toBeGreaterThanOrEqual(before.observedAt);
	});
	it.each(["GENERATION_TIMEOUT", "GENERATION_SERVICE_UNAVAILABLE"])(
		"returns %s with retry only after credits settle",
		async (failureCode) => {
			const failed = {
				...baseJob,
				status: "FAILED",
				failureCode,
				assets: [{ role: "INPUT", position: 0, asset: asset("asset-input") }],
				reservation: { status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n },
			};
			mocks.getStatus.mockResolvedValue(failed);
			expect(
				await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
			).toMatchObject({ failureReason: failureCode, creditsReleased: "0", canRetry: false });
			mocks.getStatus.mockResolvedValue({
				...failed,
				reservation: { status: "SETTLED", settledAmount: 0n, releasedAmount: 17n },
			});
			expect(
				await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
			).toMatchObject({ failureReason: failureCode, creditsReleased: "17", canRetry: true });
			mocks.getStatus.mockResolvedValue({ ...failed, status: "NEEDS_RECONCILIATION" });
			expect(
				await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
			).toMatchObject({ canRetry: false });
		},
	);

	it("does not offer one-click retry after the reference expires", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "FAILED",
			failureCode: "GENERATION_TIMEOUT",
			reservation: { status: "SETTLED", settledAmount: 0n, releasedAmount: 17n },
			assets: [{ role: "INPUT", asset: { ...asset("asset-input"), deleteAfter: new Date(0) } }],
		});
		expect(
			await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
		).toMatchObject({
			failureReason: "GENERATION_TIMEOUT",
			canRetry: false,
			inputReferenceState: "EXPIRED",
		});
	});
	it("shows a charged Kie policy rejection as blocked even without an output image", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "FAILED",
			failureCode: "PROVIDER_POLICY_REJECTED_CHARGED",
			assets: [],
			reservation: { status: "SETTLED", settledAmount: 17n, releasedAmount: 0n },
		});
		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		expect(result).toMatchObject({
			failureReason: "CONTENT_NOT_ALLOWED",
			moderationBilling: "CHARGED",
			creditsCharged: "17",
			canRetry: false,
		});
	});
	it.each(["WAIVED", "CHARGED"])(
		"preserves the %s moderation billing outcome after output cleanup",
		async (outcome) => {
			mocks.getStatus.mockResolvedValue({
				...baseJob,
				status: "FAILED",
				failureCode: `OUTPUT_CONTENT_BLOCKED_${outcome}`,
				assets: [],
				reservation: {
					settledAmount: outcome === "CHARGED" ? 17n : 0n,
					releasedAmount: outcome === "WAIVED" ? 17n : 0n,
				},
			});
			const result = await call(
				getJob,
				{ jobId: "job-1" },
				{ context: { headers: new Headers() } },
			);
			expect(result).toMatchObject({
				failureReason: "CONTENT_NOT_ALLOWED",
				moderationBilling: outcome,
			});
		},
	);

	it("does not describe a review requirement as a confirmed content violation", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "FAILED",
			assets: [
				{
					role: "OUTPUT",
					asset: { ...asset("review", "QUARANTINED"), moderationResults: [{ status: "REVIEW" }] },
				},
			],
		});
		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		expect(result.failureReason).toBe("SAFETY_CHECK_UNAVAILABLE");
		expect(result).toHaveProperty("moderationReason", null);
		expect(result.assets).toEqual([]);
	});
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.result.mockReset();
		mocks.getSession.mockResolvedValue({
			user: { id: "user-1" },
			session: { id: "session-1" },
		} as never);
	});

	it("projects the earlier review or retention deadline for an approved comparison only", async () => {
		const source = asset("asset-input");
		const deleteAfter = new Date("2098-01-01T00:00:00Z");
		const poll = () =>
			call(getJob, { jobId: "job-1", knownInput: true }, { context: { headers: new Headers() } });
		for (const change of [{ deleteAfter }, {}]) {
			mocks.getStatus.mockResolvedValueOnce({
				...baseJob,
				assets: [{ role: "INPUT", asset: { ...source, ...change } }],
			});
			expect((await poll()).inputAssets).toEqual([
				{
					id: source.id,
					kind: "INPUT",
					mimeType: "image/png",
					visibleUntil: (change.deleteAfter ?? validUntil).getTime(),
				},
			]);
		}
		for (const change of [
			{ moderationResults: [] },
			{ verificationGeneration: 2 },
			{ verificationValidUntil: new Date(0) },
			{ checksum: "b".repeat(64) },
			{ deletedAt: new Date(0) },
		]) {
			mocks.getStatus.mockResolvedValueOnce({
				...baseJob,
				assets: [
					{ role: "INPUT", asset: { ...source, ...change } },
					{ role: "OUTPUT", asset: asset("asset-output") },
				],
			});
			const result = await poll();
			expect(result.inputAssets).toEqual([]);
			expect(result.inputReferenceState).toBe("UNAVAILABLE");
			expect(result.assets).toHaveLength(1);
		}
	});
	it("omits only immutable details on an authorized repeat read and still hides revoked assets", async () => {
		const poll = () =>
			call(getJob, { jobId: "job-1", knownInput: true }, { context: { headers: new Headers() } });
		mocks.getStatus
			.mockResolvedValueOnce(baseJob)
			.mockResolvedValueOnce({
				...baseJob,
				assets: [{ role: "OUTPUT", asset: { ...asset("asset-output"), deletedAt: new Date(0) } }],
			})
			.mockResolvedValueOnce(null);
		const update = await poll();
		expect(mocks.getStatus).toHaveBeenCalledWith("job-1", "user-1", mocks.database, true);
		expect(update).not.toHaveProperty("input");
		expect(update).not.toHaveProperty("skuKey");
		expect(JSON.stringify(update)).not.toContain("Private prompt");
		expect(update.assets).toHaveLength(1);
		const revoked = await poll();
		expect(revoked.assets).toEqual([]);
		expect(revoked.inputAssets).toEqual([]);
		expect(revoked.version).toBe(update.version);
		await expect(poll()).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it.each([
		["text-to-image", true],
		["image-to-image", false],
	])("keeps %s retry eligibility on compact reads", async (kind, canRetry) => {
		mocks.getStatus.mockResolvedValueOnce({
			...baseJob,
			status: "FAILED",
			assets: [],
			inputSnapshot: { kind, skuKey: "gpt-image-2-4k" },
		});
		const result = await call(
			getJob,
			{ jobId: "job-1", knownInput: true },
			{ context: { headers: new Headers() } },
		);
		expect(result.canRetry).toBe(canRetry);
		expect(result).not.toHaveProperty("input");
	});
	it("preserves terminal job charges after the test ledger is archived", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			reservation: null,
			archivedCreditsCharged: 12n,
			archivedCreditsReleased: 5n,
		} as never);
		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });
		expect(result).toMatchObject({ creditsCharged: "12", creditsReleased: "5", canCancel: false });
		expect(result.assets.map(({ id }) => id)).toEqual(["asset-output"]);
	});

	it.each(["FINALIZING", "SUCCEEDED"])(
		"returns approved %s outputs independently of settlement without private routing data",
		async (status) => {
			mocks.getStatus.mockResolvedValue({
				...baseJob,
				status,
				...(status === "FINALIZING"
					? { reservation: { settledAmount: 0n, releasedAmount: 0n } }
					: {}),
			});

			const result = await call(
				getJob,
				{ jobId: "job-1" },
				{ context: { headers: new Headers() } },
			);

			expect(result.inputAssets.map(({ id }) => id)).toEqual(["asset-input"]);
			expect(result.assets.map(({ id }) => id)).toEqual(["asset-output"]);
			expect(result).toMatchObject({
				status,
				creditsCharged: status === "FINALIZING" ? "0" : "17",
				canCancel: false,
				failureReason: null,
				skuKey: "gpt-image-2-4k",
				aspectRatio: "4:5",
				input: {
					kind: "image-to-image",
					prompt: "Private prompt",
					sourceAssetId: "asset-input",
					skuKey: "gpt-image-2-4k",
					aspectRatio: "4:5",
				},
			});
			expect(JSON.stringify(result)).not.toMatch(
				/must-not-leak|providerModelId|providerCostMicros|objectKey|assetChecksum/,
			);
			expect(mocks.getStatus).toHaveBeenCalledWith("job-1", "user-1", mocks.database, undefined);
		},
	);

	it("marks only server-cancelable states as cancelable", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "PROVIDER_RUNNING",
			attempt: {
				progress: 42,
				status: "RUNNING",
				uncertainSubmission: false,
				provider: "replicate",
				providerTaskId: "task-1",
			},
		} as never);

		await expect(
			call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
		).resolves.toMatchObject({ canCancel: true });

		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "SUBMITTING",
			attempt: { progress: null, status: "SUBMITTING", uncertainSubmission: false },
		} as never);
		await expect(
			call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
		).resolves.toMatchObject({ canCancel: false });
	});

	it.each(["kie", "gemini", "fal", "openrouter"])(
		"does not expose cancellation for the unsupported %s adapter",
		async (provider) => {
			mocks.getStatus.mockResolvedValue({
				...baseJob,
				status: "PROVIDER_RUNNING",
				attempt: {
					progress: 42,
					status: "RUNNING",
					uncertainSubmission: false,
					provider,
					providerTaskId: "private-task",
				},
			});
			const result = await call(
				getJob,
				{ jobId: "job-1" },
				{ context: { headers: new Headers() } },
			);
			expect(result.canCancel).toBe(false);
			expect(JSON.stringify(result)).not.toContain("private-task");
			expect(result).not.toHaveProperty("provider");
		},
	);
	it.each(["RESERVED", "DISPATCH_QUEUED"])(
		"allows %s cancellation before any supplier submission",
		async (status) => {
			mocks.getStatus.mockResolvedValue({ ...baseJob, status, attempt: null });
			await expect(
				call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
			).resolves.toMatchObject({ canCancel: true });
		},
	);

	it("disables cancellation when any attempt still requires reconciliation", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "PROVIDER_RUNNING",
			attempt: {
				progress: 42,
				status: "RUNNING",
				uncertainSubmission: false,
				provider: "replicate",
				providerTaskId: "task-1",
				unresolved: true,
			},
		} as never);

		await expect(
			call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
		).resolves.toMatchObject({ canCancel: false });
	});

	it("exposes a safe moderation-rejection reason without returning the quarantined output", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			status: "FAILED",
			reservation: { settledAmount: 0n, releasedAmount: 17n },
			assets: [
				{ role: "INPUT", position: 0, asset: asset("asset-input") },
				{
					role: "OUTPUT",
					position: 0,
					asset: {
						...asset("asset-quarantined", "QUARANTINED"),
						moderationResults: [{ status: "REJECTED", reasonCode: "SEXUAL_CONTENT" }],
					},
				},
			],
		} as never);

		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });

		expect(result.failureReason).toBe("CONTENT_NOT_ALLOWED");
		expect(result).toHaveProperty("moderationReason", "sexualContent");
		expect(result.assets).toEqual([]);
		expect(JSON.stringify(result)).not.toContain("asset-quarantined");
	});

	it.each([
		[true, "sexualContent"],
		[false, "restrictedContent"],
	] as const)(
		"uses the safe reason only for a confirmed owned reference (%s)",
		async (confirmed, reason) => {
			mocks.inputSafety.mockResolvedValueOnce(confirmed);
			mocks.getStatus.mockResolvedValue({
				...baseJob,
				status: "FAILED",
				attempt: null,
				failureCode: "NO_USABLE_OUTPUT",
				reservation: { settledAmount: 0n, releasedAmount: 17n },
				assets: [
					{
						role: "INPUT",
						position: 0,
						asset: {
							...asset("asset-input", "QUARANTINED"),
							moderationResults: [{ status: "REJECTED", reasonCode: "SEEAPI_CONTENT_NOT_ALLOWED" }],
						},
					},
				],
			});

			const result = await call(
				getJob,
				{ jobId: "job-1" },
				{ context: { headers: new Headers() } },
			);
			expect(result).toMatchObject({
				failureReason: "CONTENT_NOT_ALLOWED",
				moderationStage: "input",
				moderationReason: reason,
				creditsCharged: "0",
				canRetry: false,
				inputAssets: [],
				assets: [],
			});
			expect(mocks.inputSafety).toHaveBeenCalledExactlyOnceWith(
				"job-1",
				"user-1",
				"asset-input",
				mocks.database,
			);
			expect(JSON.stringify(result)).not.toContain("rawEnvelope");
		},
	);

	it("returns not found for a job outside the authenticated tenant boundary", async () => {
		mocks.getStatus.mockResolvedValue(null);

		await expect(
			call(getJob, { jobId: "job-other" }, { context: { headers: new Headers() } }),
		).rejects.toBeInstanceOf(ORPCError);
		expect(mocks.getStatus).toHaveBeenCalledWith("job-other", "user-1", mocks.database, undefined);
		expect(mocks.result).not.toHaveBeenCalled();
	});

	it("does not expose an asset binding owned by another tenant", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			assets: [
				{
					role: "INPUT",
					position: 0,
					asset: { ...asset("asset-foreign-input"), ownerId: "user-2" },
				},
				{
					role: "OUTPUT",
					position: 0,
					asset: { ...asset("asset-foreign-output"), ownerId: "user-2" },
				},
			],
		} as never);

		const result = await call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } });

		expect(result.inputAssets).toEqual([]);
		expect(result.assets).toEqual([]);
		expect(JSON.stringify(result)).not.toContain("asset-foreign");
	});

	it("does not present a legacy job as a current Kie SKU", async () => {
		mocks.getStatus.mockResolvedValue({
			...baseJob,
			productKey: "image-fast",
			inputSnapshot: {
				kind: "image-to-image",
				prompt: "Legacy prompt",
				sourceAssetId: "asset-input",
				aspectRatio: "16:9",
			},
		} as never);

		await expect(
			call(getJob, { jobId: "job-1" }, { context: { headers: new Headers() } }),
		).resolves.toMatchObject({
			productKey: "image-fast",
			skuKey: null,
			aspectRatio: null,
		});
	});
});
