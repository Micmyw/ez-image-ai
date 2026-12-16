import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

vi.mock("../../client", () => ({
	getDatabaseClient: () => {
		throw new Error("explicit transaction required");
	},
}));

import { completePersistedImageFinalizationInTransaction } from "./persisted-image-finalization";

function fixture(outputCount = 1) {
	const now = new Date("2026-10-22T12:00:00Z");
	const validUntil = new Date("2036-10-22T12:00:00Z");
	const checksum = "a".repeat(64);
	const input: Parameters<typeof completePersistedImageFinalizationInTransaction>[0] = {
		job: {
			id: "job",
			version: 3,
			productKey: "image-nano-banana-2-lite",
			status: "FINALIZING",
			executionEngine: "legacy",
			ownerType: "USER",
			ownerId: "owner",
			serviceClass: "STANDARD",
			guestTrialId: null,
			fundingSource: "CREDITS",
			failureCode: null,
		},
		verification: { provider: "seeapi", ruleVersion: "rule", policyVersion: "policy", now },
	};
	const attempt = { attemptId: "attempt", uncertainSubmission: false, outputCount };
	const bindings = Array.from({ length: outputCount }, (_, position) => {
		const assetId = `asset_${createHash("sha256").update(`job:attempt:${position}`).digest("base64url").slice(0, 32)}`;
		return {
			id: `binding-${position}`,
			assetId,
			assetChecksum: checksum,
			position,
			asset: {
				id: assetId,
				ownerType: "USER",
				ownerId: "owner",
				kind: "OUTPUT",
				status: "READY",
				retentionClass: "ACCOUNT",
				deleteAfter: null,
				deletedAt: null,
				objectKey: `users/owner/assets/${assetId}/original.png`,
				mimeType: "image/png",
				byteSize: 512n,
				checksum,
				finalizedAt: now,
				outputTransferToken: null,
				outputTransferLeaseExpiresAt: null,
				outputStagingObjectKey: null,
				outputPromotionMultipartUploadId: null,
				sourceUrl: `provider-output:attempt:${position}`,
				verificationEngine: "legacy",
				verificationGeneration: 1,
				verificationAttemptCount: 1,
				verificationProvider: "seeapi",
				verificationRuleVersion: "rule",
				verificationPolicyVersion: "policy",
				verificationProviderTaskId: `review-${position}`,
				verificationLeaseToken: null,
				verificationLeasedUntil: null,
				verificationSubmissionUncertain: false,
				verificationValidUntil: validUntil,
				moderationResults: [
					{
						assetChecksum: checksum,
						verificationGeneration: 1,
						attemptNumber: 1,
						evidenceKind: "OUTPUT",
						provider: "seeapi",
						providerTaskId: `review-${position}`,
						ruleVersion: "rule",
						policyVersion: "policy",
						status: "APPROVED",
						reasonCode: "SAFE",
						validUntil,
					},
				],
			},
		};
	});
	const enqueue = vi.fn(async (..._args: unknown[]) => [{ id: "settle", availableAt: now }]);
	const outputs = vi.fn(async () =>
		bindings.map(({ id, asset, ...binding }) => ({
			...binding,
			bindingId: id,
			...asset,
			evidence: asset.moderationResults[0],
		})),
	);
	const tx = {
		$queryRaw: vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
			const query = sql.join("?");
			if (query.includes("WITH latest_success")) return [attempt];
			if (query.includes("FROM generation_job_asset")) return outputs();
			if (query.includes("INSERT INTO outbox_event")) return enqueue(...values);
			throw new Error("Unexpected finalization read");
		}),
		$executeRaw: vi.fn(async (_sql: TemplateStringsArray, ..._values: unknown[]) => 1),
	};
	return {
		input,
		attempt,
		bindings,
		enqueue,
		outputs,
		tx,
		run: () => completePersistedImageFinalizationInTransaction(input, tx as never),
	};
}

describe("persisted image finalization", () => {
	it("collects the actual committed settlement identity and schedule while preserving its boolean contract", async () => {
		const state = fixture();
		state.input.settlementEvents = [];
		expect(await state.run()).toBe(true);
		expect(state.input.settlementEvents).toEqual([
			{ id: "settle", availableAt: state.input.verification.now },
		]);
	});

	it("queues settlement for the exact fully persisted and approved set without reading bodies", async () => {
		const state = fixture(2);
		state.bindings[1]!.position = 0;
		expect(await state.run()).toBe(true);
		expect(state.tx.$executeRaw).toHaveBeenCalledTimes(2);
		const [position, ...args] = state.tx.$executeRaw.mock.calls[0]!;
		expect(position.join("?")).toContain("UPDATE generation_job_asset SET position=?");
		expect(args).toEqual([
			1,
			"binding-1",
			"job",
			state.bindings[1]!.assetId,
			state.bindings[1]!.assetChecksum,
		]);
		const [job, ...guard] = state.tx.$executeRaw.mock.calls[1]!;
		expect(job.join("?")).toContain(
			'"finalizationStage"=NULL,"finalizationErrorCode"=NULL,"nextFinalizeAt"=NULL',
		);
		expect(job.join("?")).toContain(
			`version=? AND "executionEngine"='legacy' AND status='FINALIZING'`,
		);
		expect(guard).toEqual(["job", 3, state.input.job.productKey, "owner", "STANDARD", "CREDITS"]);
		expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
			"GENERATION_SETTLE",
			"job",
			"generation-settle:job",
			JSON.stringify({ jobId: "job", version: 3 }),
		);
		const query = state.tx.$queryRaw.mock.calls[0]! as unknown as [TemplateStringsArray];
		expect(query[0].join("?")).toContain("LEFT JOIN");
		expect(query[0].join("?")).toContain("jsonb_array_length");
		const projection = state.tx.$queryRaw.mock.calls[1];
		expect(JSON.stringify(projection)).not.toMatch(/rawEnvelope|responseSnapshot|transferEnvelope/);
	});
	it.each([
		["missing output", (state: ReturnType<typeof fixture>) => state.bindings.pop()],
		[
			"extra output",
			(state: ReturnType<typeof fixture>) => state.bindings.push(state.bindings[0]!),
		],
		[
			"pending sibling",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[1]!.asset.status = "VERIFYING";
			},
		],
		[
			"wrong source",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.sourceUrl = "provider-output:old:0";
			},
		],
		[
			"wrong asset",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.id = "other";
			},
		],
		[
			"wrong owner",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.ownerId = "other";
			},
		],
		[
			"wrong engine",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.verificationEngine = "video-workflow-v1";
			},
		],
		[
			"binding checksum drift",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.assetChecksum = "b".repeat(64);
			},
		],
		[
			"wrong private key",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.objectKey = "other/image.png";
			},
		],
		[
			"unsupported MIME",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.mimeType = "video/mp4";
			},
		],
		[
			"empty output",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.byteSize = 0n;
			},
		],
		[
			"uncertain review",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.verificationSubmissionUncertain = true;
			},
		],
		[
			"stale evidence generation",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.moderationResults[0]!.verificationGeneration = 0;
			},
		],
		[
			"stale review task",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.moderationResults[0]!.providerTaskId = "other-review";
			},
		],
		[
			"stale evidence checksum",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.moderationResults[0]!.assetChecksum = "b".repeat(64);
			},
		],
		[
			"unapproved evidence",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.moderationResults[0]!.status = "REVIEW";
			},
		],
		[
			"missing evidence",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.moderationResults = [];
			},
		],
		[
			"expired evidence",
			(state: ReturnType<typeof fixture>) => {
				state.bindings[0]!.asset.verificationValidUntil = new Date(0);
			},
		],
	] as const)("keeps the full finalizer for %s without writes", async (_name, mutate) => {
		const state = fixture(2);
		mutate(state);
		expect(await state.run()).toBe(false);
		expect(state.tx.$executeRaw).not.toHaveBeenCalled();
		expect(state.enqueue).not.toHaveBeenCalled();
	});
	it.each([
		["outputTransferToken", "active"],
		["outputTransferLeaseExpiresAt", new Date()],
		["outputStagingObjectKey", "staged"],
		["outputPromotionMultipartUploadId", "multipart"],
		["verificationLeaseToken", "review-lease"],
		["verificationLeasedUntil", new Date()],
		["deletedAt", new Date()],
		["deleteAfter", new Date()],
		["finalizedAt", null],
	] as const)("refuses nonterminal or expired storage field %s", async (field, value) => {
		const state = fixture();
		Object.assign(state.bindings[0]!.asset, { [field]: value });
		expect(await state.run()).toBe(false);
		expect(state.enqueue).not.toHaveBeenCalled();
	});
	it.each([null, 0, 5, 1.5])(
		"rejects unknown or invalid envelope cardinality %s",
		async (outputCount) => {
			const state = fixture();
			Object.assign(state.attempt, { outputCount });
			expect(await state.run()).toBe(false);
			expect(state.outputs).not.toHaveBeenCalled();
			expect(state.enqueue).not.toHaveBeenCalled();
		},
	);
	it("does not replace guest watermark/retention or image-pass cardinality validation", async () => {
		const guest = fixture();
		guest.input.job.serviceClass = "GUEST_SLOW";
		expect(await guest.run()).toBe(false);
		expect(guest.tx.$queryRaw).not.toHaveBeenCalled();
		const pass = fixture(2);
		pass.input.job.fundingSource = "IMAGE_PASS";
		expect(await pass.run()).toBe(false);
		expect(pass.enqueue).not.toHaveBeenCalled();
		const singlePass = fixture();
		singlePass.input.job.fundingSource = "IMAGE_PASS";
		expect(await singlePass.run()).toBe(true);
	});
	it("cannot queue settlement after the job version or binding changed", async () => {
		const staleJob = fixture();
		staleJob.tx.$executeRaw.mockResolvedValue(0);
		expect(await staleJob.run()).toBe(false);
		expect(staleJob.enqueue).not.toHaveBeenCalled();
		const staleBinding = fixture(2);
		staleBinding.bindings[1]!.position = 0;
		staleBinding.tx.$executeRaw.mockResolvedValue(0);
		expect(await staleBinding.run()).toBe(false);
		expect(staleBinding.enqueue).not.toHaveBeenCalled();
	});
});
