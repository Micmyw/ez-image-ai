import { describe, expect, it, vi } from "vitest";

// These transaction tests explicitly supply their database boundary. Never
// load or replace the absent generated Prisma runtime.
vi.mock("../../client", () => ({
	getDatabaseClient: vi.fn(() => {
		throw new Error("UNEXPECTED_DEFAULT_CLIENT");
	}),
}));
import { finalizeGuestDraftFromReadyUploadTransaction } from "./drafts";
import { loadGuestUploadCompletion } from "./guest-bootstrap";

const now = new Date("2026-10-19T12:00:00Z");
const validUntil = new Date("2026-10-20T12:00:00Z");
const request = {
	sessionId: "session-1",
	completionTokenHash: "b".repeat(64),
	consumedTokenHash: "c".repeat(64),
	claimTokenHash: "d".repeat(64),
	capabilityVersion: "capability-v1",
	promotionPeriod: "launch",
	maximumOutstandingBootstraps: 25,
	productKey: "image-nano-banana-2-lite" as const,
	skuKey: "nano-banana-2-lite-1k" as const,
	prompt: "Preserve the reference",
	expiresAt: validUntil,
	verification: { provider: "seeapi", ruleVersion: "rule-v1", policyVersion: "policy-v1", now },
};
function asset(
	status: string,
	evidenceStatus = "REJECTED",
	reasonCode = "SEEAPI_CONTENT_NOT_ALLOWED",
) {
	return {
		id: "asset-1",
		ownerType: "USER",
		ownerId: "guest-owner",
		kind: "INPUT",
		mimeType: "image/png",
		status,
		deletedAt: null,
		checksum: "a".repeat(64),
		verificationGeneration: 1,
		verificationAttemptCount: 1,
		verificationProvider: "seeapi",
		verificationProviderTaskId: "task-1",
		verificationRuleVersion: "rule-v1",
		verificationPolicyVersion: "policy-v1",
		verificationValidUntil: evidenceStatus === "APPROVED" ? validUntil : null,
		moderationResults: [
			{
				status: evidenceStatus,
				reasonCode,
				assetChecksum: "a".repeat(64),
				verificationGeneration: 1,
				attemptNumber: 1,
				evidenceKind: "INPUT",
				provider: "seeapi",
				providerTaskId: "task-1",
				ruleVersion: "rule-v1",
				policyVersion: "policy-v1",
				validUntil: evidenceStatus === "APPROVED" ? validUntil : null,
			},
		],
		jobBindings: [],
	};
}
function fixture(value: ReturnType<typeof asset> | null) {
	const tx = {
		$executeRaw: vi.fn(),
		$queryRaw: vi.fn().mockResolvedValue([{ now }]),
		mediaUploadSession: {
			findFirst: vi
				.fn()
				.mockResolvedValue(
					value
						? { id: "session-1", assetId: value.id, asset: value, expiresAt: validUntil }
						: null,
				),
			updateMany: vi.fn().mockResolvedValue({ count: 1 }),
		},
		generationDraft: {
			create: vi.fn().mockResolvedValue({ id: "draft-1", expiresAt: validUntil }),
		},
		guestSessionBootstrap: {
			count: vi.fn().mockResolvedValue(0),
			create: vi.fn().mockResolvedValue({ id: "bootstrap-1" }),
		},
	};
	return {
		tx,
		client: { $transaction: async (operation: (tx: unknown) => unknown) => operation(tx) },
	};
}
describe("guest upload terminal projection", () => {
	it("rereads a tombstoned asset after the cleanup binding lock and never consumes the claim", async () => {
		const value = asset("READY", "APPROVED", "ALLOW");
		const { tx, client } = fixture(value);
		tx.mediaUploadSession.findFirst
			.mockResolvedValueOnce({ assetId: value.id } as never)
			.mockResolvedValueOnce({
				id: "session-1",
				assetId: value.id,
				asset: { ...value, status: "DELETED", deletedAt: now },
				expiresAt: validUntil,
			} as never);
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		expect(tx.mediaUploadSession.updateMany).not.toHaveBeenCalled();
		expect(tx.generationDraft.create).not.toHaveBeenCalled();
	});
	it.each(["session", "evidence", "draft"])(
		"uses the database clock after waiting when the %s deadline has elapsed",
		async (deadline) => {
			const value = asset("READY", "APPROVED", "ALLOW");
			const { tx, client } = fixture(value);
			const later = new Date(now.getTime() + 1_000);
			tx.$queryRaw.mockResolvedValue([{ now: later }]);
			if (deadline === "session")
				tx.mediaUploadSession.findFirst.mockResolvedValue({
					id: "session-1",
					assetId: value.id,
					asset: value,
					expiresAt: later,
				});
			if (deadline === "evidence") value.verificationValidUntil = later;
			await expect(
				finalizeGuestDraftFromReadyUploadTransaction(
					{ ...request, ...(deadline === "draft" ? { expiresAt: later } : {}) },
					client as never,
				),
			).rejects.toThrow(
				deadline === "evidence" ? "GUEST_UPLOAD_SAFETY_UNAVAILABLE" : "GUEST_UPLOAD_UNAVAILABLE",
			);
			expect(tx.mediaUploadSession.updateMany).not.toHaveBeenCalled();
			expect(tx.generationDraft.create).not.toHaveBeenCalled();
		},
	);
	it("rechecks deadlines after the bootstrap capacity fence", async () => {
		const { tx, client } = fixture(asset("READY", "APPROVED", "ALLOW"));
		tx.$queryRaw.mockResolvedValueOnce([{ now }]).mockResolvedValueOnce([{ now: validUntil }]);
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
	});
	it("retains the original current-approved authorization and one-use claim consumption", async () => {
		const { tx, client } = fixture(asset("READY", "APPROVED", "ALLOW"));
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).resolves.toEqual({ id: "draft-1", expiresAt: validUntil });
		expect(tx.mediaUploadSession.updateMany).toHaveBeenCalledOnce();
		expect(tx.generationDraft.create).toHaveBeenCalledOnce();
	});
	it("can commit a valid upload when the locked work takes just over six seconds", async () => {
		const { tx, client } = fixture(asset("READY", "APPROVED", "ALLOW"));
		const elapsedMs = 6_100;
		const expired = Object.assign(
			new Error("Transaction API error: A commit cannot be executed on an expired transaction."),
			{ code: "P2028" },
		);
		const transaction = vi.fn(
			async (operation: (tx: unknown) => unknown, options?: { timeout?: number }) => {
				const result = await client.$transaction(operation);
				if ((options?.timeout ?? 5_000) < elapsedMs) throw expired;
				return result;
			},
		);
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, { $transaction: transaction } as never),
		).resolves.toEqual({ id: "draft-1", expiresAt: validUntil });
		expect(transaction).toHaveBeenCalledOnce();
		expect(tx.mediaUploadSession.updateMany).toHaveBeenCalledOnce();
		expect(tx.generationDraft.create).toHaveBeenCalledOnce();
		expect(tx.guestSessionBootstrap.create).toHaveBeenCalledOnce();
	});

	it("retries the same guarded draft transaction once after an expired commit", async () => {
		const rolledBack = fixture(asset("READY", "APPROVED", "ALLOW"));
		const committed = fixture(asset("READY", "APPROVED", "ALLOW"));
		const expired = Object.assign(
			new Error(
				"Transaction API error: A commit cannot be executed on an expired transaction. More detail.",
			),
			{ code: "P2028" },
		);
		const transaction = vi
			.fn(committed.client.$transaction)
			.mockImplementationOnce(async (operation) => {
				await rolledBack.client.$transaction(operation);
				throw expired;
			});
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, { $transaction: transaction } as never),
		).resolves.toEqual({ id: "draft-1", expiresAt: validUntil });
		expect(transaction).toHaveBeenCalledTimes(2);
		expect(committed.tx.mediaUploadSession.updateMany).toHaveBeenCalledExactlyOnceWith(
			rolledBack.tx.mediaUploadSession.updateMany.mock.calls[0]?.[0],
		);
		expect(committed.tx.generationDraft.create).toHaveBeenCalledExactlyOnceWith(
			rolledBack.tx.generationDraft.create.mock.calls[0]?.[0],
		);
	});

	it("never retries a third time and does not convert other transaction codes into retries", async () => {
		const expired = Object.assign(
			new Error("Transaction API error: A commit cannot be executed on an expired transaction."),
			{ code: "P2028" },
		);
		const closedRead = Object.assign(
			new Error("Transaction API error: A query cannot be executed on an expired transaction."),
			{ code: "P2028" },
		);
		for (const [error, attempts] of [
			[expired, 2],
			[closedRead, 1],
		] as const) {
			const transaction = vi.fn().mockRejectedValue(error);
			await expect(
				finalizeGuestDraftFromReadyUploadTransaction(request, {
					$transaction: transaction,
				} as never),
			).rejects.toBe(error);
			expect(transaction).toHaveBeenCalledTimes(attempts);
		}
	});

	it("does not bypass the one-use lock if another request has consumed the upload", async () => {
		const consumed = fixture(null);
		const transaction = vi
			.fn(consumed.client.$transaction)
			.mockRejectedValueOnce(
				Object.assign(
					new Error(
						"Transaction API error: A commit cannot be executed on an expired transaction.",
					),
					{ code: "P2028" },
				),
			);
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, { $transaction: transaction } as never),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		expect(consumed.tx.mediaUploadSession.updateMany).not.toHaveBeenCalled();
		expect(consumed.tx.generationDraft.create).not.toHaveBeenCalled();
	});
	it.each([{ deletedAt: now }, { deleteAfter: now }])(
		"rejects a no-longer-available asset even with an otherwise valid approval %s",
		async (patch) => {
			const value = asset("READY", "APPROVED", "ALLOW");
			Object.assign(value, patch);
			const { tx, client } = fixture(value);
			await expect(
				finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
			).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
			expect(tx.generationDraft.create).not.toHaveBeenCalled();
		},
	);
	it("does not label an unrecognized technical rejection as prohibited content", async () => {
		const { client } = fixture(asset("QUARANTINED", "REJECTED", "PROVIDER_REQUEST_FAILED"));
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).rejects.toThrow("GUEST_UPLOAD_SAFETY_UNAVAILABLE");
	});
	it.each([
		["QUARANTINED", "REJECTED", "SEEAPI_CONTENT_NOT_ALLOWED", "GUEST_UPLOAD_CONTENT_REJECTED"],
		["QUARANTINED", "REVIEW", "IMAGE_MANUAL_REVIEW", "GUEST_UPLOAD_REVIEW_REQUIRED"],
		["VERIFICATION_FAILED", "ERROR", "SERVICE_UNAVAILABLE", "GUEST_UPLOAD_SAFETY_UNAVAILABLE"],
	] as const)(
		"returns a stable terminal outcome for %s/%s",
		async (status, evidenceStatus, reason, error) => {
			const { tx, client } = fixture(asset(status, evidenceStatus, reason));
			await expect(
				finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
			).rejects.toThrow(error);
			expect(tx.mediaUploadSession.updateMany).not.toHaveBeenCalled();
			expect(tx.generationDraft.create).not.toHaveBeenCalled();
		},
	);
	it("offers a separate project only for matched adult-only evidence and never issues a rejected draft", async () => {
		const value = asset("QUARANTINED", "REJECTED", "SEEAPI_CONTENT_NOT_ALLOWED");
		const seeapi = {
			taskId: "task-1",
			flagged: true,
			nsfw: ["nudity"],
			specialCare: [] as string[],
		};
		Object.assign(value.moderationResults[0]!, {
			rawEnvelope: { evidence: { models: ["nsfw-filter-2"], requestId: "task-1", seeapi } },
		});
		const { tx, client } = fixture(value);
		const run = () => finalizeGuestDraftFromReadyUploadTransaction(request, client as never);
		await expect(run()).rejects.toMatchObject({
			message: "GUEST_UPLOAD_CONTENT_REJECTED",
			moderationReason: "sexualContent",
		});
		seeapi.specialCare.push("other safety flag");
		await expect(run()).rejects.not.toHaveProperty("moderationReason");
		expect(tx.generationDraft.create).not.toHaveBeenCalled();
	});
	it("keeps a genuinely unfinished review pending before issuing a draft", async () => {
		const { client } = fixture(asset("VERIFYING", "PENDING", "IMAGE_PROCESSING"));
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).rejects.toThrow("GUEST_UPLOAD_NOT_READY");
	});
	it.each([
		"assetChecksum",
		"provider",
		"providerTaskId",
		"ruleVersion",
		"policyVersion",
		"verificationGeneration",
		"attemptNumber",
		"evidenceKind",
	])("does not call stale %s evidence a content violation", async (field) => {
		const value = asset("QUARANTINED");
		Object.assign(value.moderationResults[0]!, {
			[field]: ["verificationGeneration", "attemptNumber"].includes(field) ? 0 : "stale",
		});
		const { client } = fixture(value);
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).rejects.toThrow("GUEST_UPLOAD_SAFETY_UNAVAILABLE");
	});
	it.each(["REJECTED", "REVIEW"])(
		"never authorizes a READY asset from untimed %s evidence",
		async (status) => {
			const { tx, client } = fixture(asset("READY", status));
			await expect(
				finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
			).rejects.toThrow("GUEST_UPLOAD_SAFETY_UNAVAILABLE");
			expect(tx.mediaUploadSession.updateMany).not.toHaveBeenCalled();
			expect(tx.generationDraft.create).not.toHaveBeenCalled();
		},
	);
	it.each([
		[validUntil, validUntil, "GUEST_UPLOAD_CONTENT_REJECTED"],
		[now, now, "GUEST_UPLOAD_SAFETY_UNAVAILABLE"],
		[validUntil, null, "GUEST_UPLOAD_SAFETY_UNAVAILABLE"],
		[null, validUntil, "GUEST_UPLOAD_SAFETY_UNAVAILABLE"],
		[validUntil, new Date(validUntil.getTime() + 1), "GUEST_UPLOAD_SAFETY_UNAVAILABLE"],
	] as const)(
		"requires historical terminal evidence deadlines to match and remain current: %s/%s",
		async (assetExpiry, evidenceExpiry, code) => {
			const value = asset("QUARANTINED");
			value.verificationValidUntil = assetExpiry;
			value.moderationResults[0]!.validUntil = evidenceExpiry;
			const { tx, client } = fixture(value);
			await expect(
				finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
			).rejects.toThrow(code);
			expect(tx.generationDraft.create).not.toHaveBeenCalled();
			expect(tx.mediaUploadSession.updateMany).not.toHaveBeenCalled();
		},
	);
	it("refuses a consumed or unavailable session before creating a draft", async () => {
		const { tx, client } = fixture(null);
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		expect(tx.mediaUploadSession.findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					tokenHash: request.completionTokenHash,
					guestCompletionConsumedAt: null,
				}),
			}),
		);
	});
	it.each([
		["COMPLETED", "VERIFYING", validUntil, true],
		["COMPLETED", "VERIFYING", null, true],
		["COMPLETED", "VERIFYING", now, false],
		["PENDING", "VERIFYING", validUntil, false],
		["COMPLETED", "READY", validUntil, false],
		["COMPLETED", "QUARANTINED", validUntil, false],
	] as const)(
		"projects a wait hint only for a sealed, live review (%s, %s, %s)",
		async (status, assetStatus, deleteAfter, reviewPending) => {
			const session = {
				status,
				assetId: "asset-1",
				expectedBytes: 4n,
				stagingObjectKey: "stage",
				guestCapabilityVersion: "v1",
				guestExpectedSha256: "a".repeat(64),
				ownerId: "guest",
				mimeType: "image/png",
				assetStatus,
				deleteAfter,
			};
			const result = await loadGuestUploadCompletion(
				{
					sessionId: "session-1",
					completionTokenHash: "token-hash",
					originHash: "origin-hash",
					capabilityVersion: "v1",
					expectedSha256: session.guestExpectedSha256,
					now,
				},
				{ $queryRaw: vi.fn().mockResolvedValue([session]) } as never,
			);
			expect(result).toMatchObject({ assetId: "asset-1", reviewPending });
		},
	);
	it("retains the original secret/origin/content and expiry checks on completion retry", async () => {
		const query = vi.fn().mockResolvedValue([]);
		const input = {
			sessionId: "session-1",
			completionTokenHash: "owner-token-hash",
			capabilityVersion: "capability-v1",
			originHash: "origin-hash",
			expectedSha256: "a".repeat(64),
			now,
		};
		await expect(loadGuestUploadCompletion(input, { $queryRaw: query } as never)).rejects.toThrow(
			"GUEST_UPLOAD_UNAVAILABLE",
		);
		expect(query).toHaveBeenCalledOnce();
		const [parts, ...bindings] = query.mock.calls[0]!;
		expect(bindings).toEqual([
			input.sessionId,
			input.completionTokenHash,
			input.capabilityVersion,
			input.originHash,
			input.expectedSha256,
			now,
		]);
		const sql = parts.join("?");
		for (const predicate of [
			'"guestCompletionConsumedAt" IS NULL',
			'"expiresAt" > ?',
			"\"retentionClass\" = 'GUEST_TRIAL'",
			'"deletedAt" IS NULL',
		])
			expect(sql).toContain(predicate);
	});
});
