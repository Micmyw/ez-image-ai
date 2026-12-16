import { describe, expect, it, vi } from "vitest";

import { Prisma } from "#prisma-runtime-client";

import { createGuestGenerationTransaction } from "./guest-admission";
import { getGuestJobSnapshot } from "./guest-job-status";

describe("guest admission credit contract", () => {
	it.each([undefined, "unlimited", 0n, -1n])(
		"rejects a missing or invalid internal budget %s before opening a transaction",
		async (budget) => {
			const transaction = vi.fn();
			await expect(
				createGuestGenerationTransaction(
					{ ...guestInput(5n), riskBudgetMicros: budget as never },
					clientWith(transaction),
					vi.fn() as never,
				),
			).rejects.toThrow("GUEST_CONFIGURATION_ERROR");
			expect(transaction).not.toHaveBeenCalled();
		},
	);
	it("accepts a null budget as uncapped while still entering the normal transaction", async () => {
		const reached = new Error("TRANSACTION_REACHED");
		const transaction = vi.fn(async () => {
			throw reached;
		});
		await expect(
			createGuestGenerationTransaction(
				{ ...guestInput(5n), riskBudgetMicros: null },
				clientWith(transaction),
				vi.fn() as never,
			),
		).rejects.toBe(reached);
		expect(transaction).toHaveBeenCalledOnce();
	});
	it("accepts the current five-credit sponsor value at the database boundary", async () => {
		const transactionReached = new Error("TRANSACTION_REACHED");
		const transaction = vi.fn(async () => {
			throw transactionReached;
		});

		await expect(
			createGuestGenerationTransaction(guestInput(5n), clientWith(transaction), vi.fn() as never),
		).rejects.toBe(transactionReached);
		expect(transaction).toHaveBeenCalledOnce();
	});

	it("rejects the retired four-credit sponsor value before opening a transaction", async () => {
		const transaction = vi.fn();

		await expect(
			createGuestGenerationTransaction(guestInput(4n), clientWith(transaction), vi.fn() as never),
		).rejects.toThrow("GUEST_PRICE_CHANGED");
		expect(transaction).not.toHaveBeenCalled();
	});

	it("rejects a legacy OpenRouter guest quote before opening a transaction", async () => {
		const transaction = vi.fn();
		const input = guestInput(5n);

		await expect(
			createGuestGenerationTransaction(
				{ ...input, quote: { ...input.quote, productKey: "image-fast" } },
				clientWith(transaction),
				vi.fn() as never,
			),
		).rejects.toThrow("GUEST_PRICE_CHANGED");
		expect(transaction).not.toHaveBeenCalled();
	});
});

function clientWith(transaction: ReturnType<typeof vi.fn>) {
	return {
		$transaction: transaction,
		guestAbuseBucket: { upsert: vi.fn(async () => ({})) },
	} as never;
}

function guestInput(sponsorCredits: bigint) {
	const now = new Date("2026-09-05T00:00:00.000Z");
	const ownerId = "guest-owner";
	const hash = "a".repeat(64);
	return {
		ownerId,
		promotionPeriod: "pricing-v1",
		capabilityVersion: "capability-v1",
		sourceSessionHash: hash,
		browserSubjectHash: hash,
		freeEligibility: "eligible" as const,
		deviceHash: hash,
		ipHash: hash,
		subnetHash: hash,
		idempotencyKey: "guest-test-1",
		idempotencyFingerprint: hash,
		denialSubjectHash: hash,
		turnstile: {
			tokenHash: hash,
			challengeTimestamp: now,
			expiresAt: new Date(now.getTime() + 60_000),
		},
		sourceDraftId: "draft-1",
		sourceBootstrapId: "bootstrap-1",
		sourceAssetId: "asset-1",
		sourceAssetChecksum: hash,
		now,
		retentionMs: 60_000,
		serviceTimeMs: 1_000,
		maximumBytes: 10 * 1024 * 1024,
		maximumGlobalRequestsPerMinute: 10,
		maximumGlobalRequestsPerHour: 10,
		abuseEvidenceTtlMs: 60_000,
		riskBudgetMicros: 230_000n,
		sponsorCredits,
		assetModeration: {
			provider: "test",
			ruleVersion: "rule-v1",
			policyVersion: "policy-v1",
		},
		quote: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			productKey: "image-nano-banana-2-lite",
			catalogVersion: "catalog-v1",
			pricingVersion: "pricing-v1",
			credits: sponsorCredits,
			costMicros: 23_000n,
			inputSnapshot: {
				kind: "image-to-image",
				prompt: "Make the sky violet",
				sourceAssetId: "asset-1",
				skuKey: "nano-banana-2-lite-1k",
				aspectRatio: "16:9",
			},
			pricingSnapshot: {},
			expiresAt: new Date(now.getTime() + 60_000),
			moderation: {
				decision: "ALLOW",
				provider: "test",
				ruleVersion: "rule-v1",
				reasonCode: "TEST_ALLOW",
				inputFingerprint: hash,
			},
		},
	} satisfies Parameters<typeof createGuestGenerationTransaction>[0];
}

describe("guest safety feedback ownership", () => {
	it.each([
		["AUTHENTICATED_RETRIEVAL", 60_000, "REJECTED"],
		["CALLBACK_DIAGNOSTIC", 60_000, "FINISHING"],
		["AUTHENTICATED_RETRIEVAL", -1, "EXPIRED"],
	] as const)(
		"projects a held guest edit with %s and expiry offset %i",
		async (source, expiresIn, stage) => {
			const now = new Date("2026-01-20T12:00:00.000Z");
			const expiresAt = new Date(now.getTime() + expiresIn);
			const identity = { provider: "kie", attemptId: "attempt-1", providerTaskId: "kie-task" };
			const query = vi
				.fn()
				.mockResolvedValueOnce([
					{
						id: "job-1",
						ownerId: "guest-1",
						status: "NEEDS_RECONCILIATION",
						failureCode: "RECONCILIATION_TERMINAL_UNVERIFIED",
						trialConsumed: true,
						expiresAt,
						projectedDispatchAt: now,
						estimateExpiresAt: expiresAt,
						hasLinkIntent: false,
						output: null,
					},
				])
				.mockResolvedValueOnce([
					{
						jobId: "job-1",
						id: identity.attemptId,
						provider: identity.provider,
						providerTaskId: identity.providerTaskId,
						terminal: {
							...identity,
							version: 1,
							source: "kie-record-info",
							status: "FAILED",
							verifiedAt: now.toISOString(),
						},
						diagnostic: {
							...identity,
							version: 1,
							source,
							observedAt: now.toISOString(),
							message: "Sorry, but the image we created may violate OpenAI's content policies.",
						},
					},
				]);
			const result = await getGuestJobSnapshot(
				{
					ownerId: "guest-1",
					jobId: "job-1",
					now,
					verification: { provider: "test", ruleVersion: "test", policyVersion: "test" },
				},
				{ $queryRaw: query } as never,
			);
			expect(result).toMatchObject({ stage, trialConsumed: true, approvedResult: null });
			expect(result?.providerPolicyRejected).toBe(stage === "REJECTED" ? true : undefined);
			expect(query).toHaveBeenCalledTimes(expiresIn > 0 ? 2 : 1);
		},
	);

	it.each([true, false])(
		"shows a finalizing guest output only after approval (approved=%s)",
		async (approved) => {
			const now = new Date("2026-09-19T00:00:00Z");
			const expiresAt = new Date(now.getTime() + 60_000);
			const checksum = "a".repeat(64);
			const asset = {
				id: "output",
				objectKey: "private/watermarked.png",
				verificationEngine: "legacy",
				ownerType: "USER",
				ownerId: "guest-1",
				kind: "OUTPUT",
				status: approved ? "READY" : "VERIFYING",
				deletedAt: null,
				checksum,
				retentionClass: "GUEST_TRIAL",
				deleteAfter: expiresAt,
				watermarkVersion: "v1",
				watermarkedAt: now,
				cleanStagingDeletedAt: now,
				verificationValidUntil: expiresAt,
				verificationGeneration: 1,
				verificationAttemptCount: 1,
				verificationProvider: "test",
				verificationProviderTaskId: "check",
				verificationRuleVersion: "test",
				verificationPolicyVersion: "test",
				moderationResults: [
					{
						status: "APPROVED",
						assetChecksum: checksum,
						verificationGeneration: 1,
						attemptNumber: 1,
						evidenceKind: "OUTPUT",
						provider: "test",
						providerTaskId: "check",
						ruleVersion: "test",
						policyVersion: "test",
						validUntil: expiresAt,
					},
				],
			};
			const query = vi.fn().mockResolvedValue([
				{
					id: "job-1",
					status: "FINALIZING",
					ownerId: "guest-1",
					trialConsumed: true,
					hasLinkIntent: false,
					expiresAt,
					projectedDispatchAt: now,
					estimateExpiresAt: expiresAt,
					output: {
						role: "OUTPUT",
						assetChecksum: checksum,
						...asset,
						evidence: asset.moderationResults[0],
					},
				},
			]);
			const result = await getGuestJobSnapshot(
				{
					ownerId: "guest-1",
					jobId: "job-1",
					now,
					verification: { provider: "test", ruleVersion: "test", policyVersion: "test" },
				},
				{ $queryRaw: query } as never,
			);
			expect(result).toMatchObject({
				stage: approved ? "READY" : "FINISHING",
				approvedResult: approved ? { id: "output", objectKey: "private/watermarked.png" } : null,
			});
		},
	);

	it.each(["guest-1", "foreign-owner"])(
		"only includes rejection evidence belonging to %s",
		async (assetOwner) => {
			const query = vi.fn().mockResolvedValue([
				{
					id: "job-1",
					status: "FAILED",
					ownerId: "guest-1",
					trialConsumed: true,
					hasLinkIntent: false,
					expiresAt: new Date("2026-09-17T00:00:00Z"),
					projectedDispatchAt: new Date("2026-09-16T00:00:00Z"),
					estimateExpiresAt: new Date("2026-09-16T00:01:00Z"),
					output: {
						role: "OUTPUT",
						ownerType: "USER",
						ownerId: assetOwner,
						kind: "OUTPUT",
						status: "QUARANTINED",
						deletedAt: null,
						evidence: {
							status: "REJECTED",
							reasonCode: "SEEAPI_CONTENT_NOT_ALLOWED",
							rawEnvelope: { private: true },
						},
					},
				},
			]);
			const result = await getGuestJobSnapshot(
				{
					ownerId: "guest-1",
					jobId: "job-1",
					now: new Date("2026-09-16T01:00:00Z"),
					verification: { provider: "test", ruleVersion: "test", policyVersion: "test" },
				},
				{ $queryRaw: query } as never,
			);
			expect(result?.approvedResult).toBeNull();
			expect(result?.outputSafety).toEqual(
				assetOwner === "guest-1"
					? { status: "REJECTED", reasonCode: "SEEAPI_CONTENT_NOT_ALLOWED" }
					: undefined,
			);
			expect(JSON.stringify(result)).not.toMatch(/private|rawEnvelope/);
			expect(query).toHaveBeenCalledOnce();
			const [parts, ...args] = query.mock.calls[0]!;
			const { text, values } = Prisma.sql(parts, ...args);
			expect(text).toContain(`AND job."ownerId"=$${values.indexOf("guest-1") + 1}`);
			expect(text).toContain(`WHERE job."id"=$${values.indexOf("job-1") + 1}`);
		},
	);
	it.each([
		{ name: "current suggestive evidence", expected: true },
		{ name: "current sexual activity evidence", nsfw: ["sexual_activity"], expected: true },
		{ name: "generic rejection without normalized evidence", omitEnvelope: true },
		{ name: "malformed flag", flagged: "true" },
		{ name: "not flagged", flagged: false },
		{ name: "documented nudity label", nsfw: ["nudity"], expected: true },
		{ name: "unknown label", nsfw: ["not-an-image-category"] },
		{
			name: "multiple documented adult labels",
			nsfw: ["sexual_suggestive", "sexual_activity", "nudity"],
			expected: true,
		},
		{ name: "no adult labels", nsfw: [] },
		{ name: "mixed unknown", nsfw: ["sexual_suggestive", "unknown"] },
		{ name: "special care", specialCare: ["sexual_minors"] },
		{ name: "unknown model", model: "other-model" },
		{ name: "missing special care bucket", specialCare: null },
		{ name: "mismatched task", recordedTask: "other-task" },
		{ name: "stale evidence checksum", evidenceChanges: { assetChecksum: "b".repeat(64) } },
		{ name: "stale job binding checksum", bindingChecksum: "b".repeat(64) },
		{ name: "stale verification generation", evidenceChanges: { verificationGeneration: 1 } },
		{ name: "stale verification attempt", evidenceChanges: { attemptNumber: 1 } },
		{ name: "stale policy", evidenceChanges: { policyVersion: "old-policy" } },
		{ name: "input evidence on an output", evidenceChanges: { evidenceKind: "INPUT" } },
		{
			name: "current explicit trusted code",
			evidenceChanges: { reasonCode: "SEXUAL_CONTENT" },
			omitEnvelope: true,
			expected: true,
		},
		{
			name: "stale explicit trusted code",
			evidenceChanges: { reasonCode: "SEXUAL_CONTENT", attemptNumber: 1 },
			omitEnvelope: true,
		},
		{
			name: "safety unavailable",
			evidenceChanges: { status: "ERROR" },
			assetChanges: { status: "VERIFICATION_FAILED" },
		},
		{ name: "unrelated media kind", assetChanges: { kind: "INPUT" }, noSafety: true },
		{ name: "unrelated binding role", bindingRole: "INPUT", noSafety: true },
		{
			name: "deleted output",
			assetChanges: { deletedAt: new Date("2035-01-02T00:00:00Z") },
			noSafety: true,
		},
	])("uses only current and unambiguous guest output evidence: $name", async (scenario) => {
		const checksum = "a".repeat(64);
		const now = new Date("2035-01-01T00:00:00Z");
		const expiresAt = new Date("2035-01-02T00:00:00Z");
		const evidence = {
			assetChecksum: checksum,
			verificationGeneration: 2,
			attemptNumber: 2,
			evidenceKind: "OUTPUT",
			provider: "seeapi",
			providerTaskId: "fixture-task",
			ruleVersion: "fixture-rule",
			policyVersion: "fixture-policy",
			status: "REJECTED",
			reasonCode: "SEEAPI_CONTENT_NOT_ALLOWED",
			rawEnvelope: scenario.omitEnvelope
				? {}
				: {
						evidence: {
							requestId: "fixture-task",
							models: [scenario.model ?? "nsfw-filter-2"],
							seeapi: {
								taskId: scenario.recordedTask ?? "fixture-task",
								flagged: scenario.flagged ?? true,
								nsfw: scenario.nsfw ?? ["sexual_suggestive"],
								specialCare:
									scenario.specialCare === null ? undefined : (scenario.specialCare ?? []),
							},
						},
					},
			...scenario.evidenceChanges,
		};
		const query = vi.fn().mockResolvedValue([
			{
				id: "job-1",
				status: "FAILED",
				ownerId: "guest-1",
				trialConsumed: true,
				hasLinkIntent: false,
				expiresAt,
				projectedDispatchAt: now,
				estimateExpiresAt: expiresAt,
				output: {
					role: scenario.bindingRole ?? "OUTPUT",
					assetChecksum: scenario.bindingChecksum ?? checksum,
					ownerType: "USER",
					ownerId: "guest-1",
					kind: "OUTPUT",
					status: "QUARANTINED",
					deletedAt: null,
					checksum,
					verificationGeneration: 2,
					verificationAttemptCount: 2,
					verificationProvider: "seeapi",
					verificationProviderTaskId: "fixture-task",
					verificationRuleVersion: "fixture-rule",
					verificationPolicyVersion: "fixture-policy",
					evidence,
					...scenario.assetChanges,
				},
			},
		]);
		const result = await getGuestJobSnapshot(
			{
				ownerId: "guest-1",
				jobId: "job-1",
				now,
				verification: {
					provider: "seeapi",
					ruleVersion: "fixture-rule",
					policyVersion: "fixture-policy",
				},
			},
			{ $queryRaw: query } as never,
		);
		expect(result?.approvedResult).toBeNull();
		expect(result?.outputSafety).toEqual(
			scenario.noSafety
				? undefined
				: {
						status: evidence.status,
						reasonCode: evidence.reasonCode,
						...(scenario.expected ? { sexualContentConfirmed: true } : {}),
					},
		);
		expect(JSON.stringify(result)).not.toMatch(
			/fixture-task|rawEnvelope|sexual_suggestive|nsfw-filter-2/,
		);
	});
});
