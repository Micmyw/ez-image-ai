import { describe, expect, it, vi } from "vitest";

// These transaction tests explicitly supply their database boundary. Never
// load or replace the absent generated Prisma runtime.
vi.mock("../../client", () => ({
	getDatabaseClient: vi.fn(() => {
		throw new Error("UNEXPECTED_DEFAULT_CLIENT");
	}),
}));
import { finalizeGuestDraftFromReadyUploadTransaction } from "./drafts";
import { readGuestUploadReview } from "./guest-runtime";

const now = new Date("2026-10-19T12:00:00Z");
const validUntil = new Date("2026-10-20T12:00:00Z");
const request = {
	sessionId: "session-1",
	assetId: "asset-1",
	ownerId: "guest-owner",
	originHash: "origin-hash",
	expectedSha256: "a".repeat(64),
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
	const state = { now, expiresAt: validUntil, finalTime: now, deletedAt: null as Date | null };
	const write = vi.fn((..._args: unknown[]) => [
		{ id: "draft-1", expiresAt: validUntil, checkedAt: state.finalTime },
	]);
	const tx = {
		write,
		$executeRaw: vi.fn(),
		$queryRaw: vi.fn((parts: TemplateStringsArray, ..._args: unknown[]) => {
			const sql = parts.join("?");
			if (sql.includes("WITH token")) return value ? [{ assetId: value.id }] : [];
			if (sql.includes("JOIN media_asset asset") && value) {
				const evidence = value.moderationResults[0];
				return [
					{
						...value,
						now: state.now,
						expiresAt: state.expiresAt,
						evidence,
						validUntil: evidence?.validUntil,
						rawEnvelope: evidence && "rawEnvelope" in evidence ? evidence.rawEnvelope : null,
						deletedAt: state.deletedAt ?? value.deletedAt,
					},
				];
			}
			if (sql.includes("INSERT INTO guest_session_bootstrap")) return write(..._args);
			throw new Error("Unexpected database read");
		}),
	};
	return {
		tx,
		state,
		client: {
			$queryRaw: vi.fn(tx.$queryRaw.getMockImplementation()!),
			$transaction: vi.fn(async (operation: (tx: unknown) => unknown) => operation(tx)),
		},
	};
}
describe("guest upload terminal projection", () => {
	const blocked = { ...request, blocked: true };
	it.each([
		["QUARANTINED", "REJECTED", "SEEAPI_CONTENT_NOT_ALLOWED", "GUEST_UPLOAD_CONTENT_REJECTED"],
		["QUARANTINED", "REVIEW", "IMAGE_MANUAL_REVIEW", "GUEST_UPLOAD_REVIEW_REQUIRED"],
		["VERIFICATION_FAILED", "ERROR", "SERVICE_UNAVAILABLE", "GUEST_UPLOAD_SAFETY_UNAVAILABLE"],
	] as const)(
		"checks a blocked %s/%s without a lock or draft transaction",
		async (status, decision, reason, error) => {
			const { client } = fixture(asset(status, decision, reason));
			await expect(
				finalizeGuestDraftFromReadyUploadTransaction(blocked, client as never),
			).rejects.toThrow(error);
			expect(client.$transaction).not.toHaveBeenCalled();
			expect(client.$queryRaw).toHaveBeenCalledOnce();
			const [parts] = client.$queryRaw.mock.calls[0]!;
			expect(parts.join("?")).not.toMatch(/FOR UPDATE|advisory|INSERT|UPDATE /);
		},
	);
	it("never trusts a read-only approval if the asset changed after the blocked hint", async () => {
		const { client, tx } = fixture(asset("QUARANTINED"));
		client.$queryRaw = fixture(asset("READY", "APPROVED", "ALLOW")).client.$queryRaw;
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(blocked, client as never),
		).rejects.toThrow("GUEST_UPLOAD_CONTENT_REJECTED");
		expect(client.$queryRaw).toHaveBeenCalledOnce();
		expect(client.$transaction).toHaveBeenCalledOnce();
		expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
		expect(tx.write).not.toHaveBeenCalled();
	});
	it("leaves a blocked upload unavailable after expiry or cleanup", async () => {
		const { client, state } = fixture(asset("QUARANTINED"));
		state.deletedAt = now;
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(blocked, client as never),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		expect(client.$transaction).not.toHaveBeenCalled();
	});
	it("rereads a tombstoned asset after the cleanup binding lock and never consumes the claim", async () => {
		const value = asset("READY", "APPROVED", "ALLOW");
		const { tx, client, state } = fixture(value);
		state.deletedAt = now;
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		expect(tx.write).not.toHaveBeenCalled();
	});
	it.each(["session", "evidence", "draft"])(
		"uses the database clock after waiting when the %s deadline has elapsed",
		async (deadline) => {
			const value = asset("READY", "APPROVED", "ALLOW");
			const { tx, client, state } = fixture(value);
			const later = new Date(now.getTime() + 1_000);
			state.now = later;
			if (deadline === "session") state.expiresAt = later;
			if (deadline === "evidence") value.verificationValidUntil = later;
			await expect(
				finalizeGuestDraftFromReadyUploadTransaction(
					{ ...request, ...(deadline === "draft" ? { expiresAt: later } : {}) },
					client as never,
				),
			).rejects.toThrow(
				deadline === "evidence" ? "GUEST_UPLOAD_SAFETY_UNAVAILABLE" : "GUEST_UPLOAD_UNAVAILABLE",
			);
			expect(tx.write).not.toHaveBeenCalled();
		},
	);
	it("rechecks deadlines after the bootstrap capacity fence", async () => {
		const { state, client } = fixture(asset("READY", "APPROVED", "ALLOW"));
		state.finalTime = validUntil;
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
	});
	it("retains the original current-approved authorization and one-use claim consumption", async () => {
		const { tx, client } = fixture(asset("READY", "APPROVED", "ALLOW"));
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).resolves.toEqual({ id: "draft-1", expiresAt: validUntil });
		expect(tx.write).toHaveBeenCalledOnce();
		expect(client.$queryRaw).not.toHaveBeenCalled();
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
		expect(tx.write).toHaveBeenCalledOnce();
		expect(tx.$queryRaw.mock.calls.map(([sql]) => sql.join("?"))).toEqual([
			expect.stringContaining("WITH token AS MATERIALIZED"),
			expect.stringContaining("JOIN media_asset asset"),
			expect.stringMatching(
				/UPDATE media_upload_session[\s\S]*INSERT INTO generation_draft[\s\S]*INSERT INTO guest_session_bootstrap[\s\S]*clock_timestamp\(\)/,
			),
		]);
		expect(tx.$executeRaw).toHaveBeenCalledOnce();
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
		expect(committed.tx.write).toHaveBeenCalledExactlyOnceWith(
			...rolledBack.tx.write.mock.calls[0]!,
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
		expect(consumed.tx.write).not.toHaveBeenCalled();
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
			expect(tx.write).not.toHaveBeenCalled();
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
			expect(tx.write).not.toHaveBeenCalled();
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
		expect(tx.write).not.toHaveBeenCalled();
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
			expect(tx.write).not.toHaveBeenCalled();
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
			expect(tx.write).not.toHaveBeenCalled();
		},
	);
	it("refuses a consumed or unavailable session before creating a draft", async () => {
		const { tx, client } = fixture(null);
		await expect(
			finalizeGuestDraftFromReadyUploadTransaction(request, client as never),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		const [sql, ...args] = tx.$queryRaw.mock.calls[0]!;
		expect(sql.join("?")).toContain('"guestCompletionConsumedAt" IS NULL');
		expect(args).toContain(request.completionTokenHash);
		expect(tx.$queryRaw).toHaveBeenCalledOnce();
	});
	it("requires the signed browser binding, owner, content, approval session and current expiry on each check", async () => {
		const query = vi.fn().mockResolvedValue([]);
		const input = {
			sessionId: "session-1",
			ownerId: "owner-1",
			assetId: "asset-1",
			completionTokenHash: "owner-token-hash",
			capabilityVersion: "capability-v1",
			originHash: "origin-hash",
			expectedSha256: "a".repeat(64),
			now,
		};
		await expect(
			readGuestUploadReview(input, { $queryRaw: query } as never, ["model"]),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		expect(query).toHaveBeenCalledOnce();
		const [parts, ...bindings] = query.mock.calls[0]!;
		expect(bindings).toEqual([
			input.sessionId,
			input.assetId,
			input.ownerId,
			input.completionTokenHash,
			input.capabilityVersion,
			input.originHash,
			input.expectedSha256,
			now,
			expect.objectContaining({ values: expect.arrayContaining([["model"]]) }),
		]);
		const sql = parts.join("?");
		for (const predicate of [
			'"guestCompletionConsumedAt" IS NOT NULL',
			'"expiresAt" > greatest(?,clock_timestamp())',
			"\"retentionClass\" = 'GUEST_TRIAL'",
			'"deletedAt" IS NULL',
			"s.status = 'COMPLETED'",
			'"deleteAfter" > clock_timestamp()',
		])
			expect(sql).toContain(predicate);
	});
});
