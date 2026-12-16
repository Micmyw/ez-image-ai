import { describe, expect, it, vi } from "vitest";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("./generation-preflight", () => ({ readCurrentGenerationPolicy: lookup }));

vi.mock("../../client", () => ({
	getRequestSqlDatabase: (client: unknown) => client,
	getDatabaseClient: () => {
		throw new Error("explicit client required");
	},
}));
vi.mock("./credits", () => ({
	reserveNewImageJobCredits: async () => ({
		id: "credit-reservation",
		amount: 5n,
		status: "ACTIVE",
	}),
}));
vi.mock("./moderation-operations", () => ({ assertQuoteModerationPermitted: async () => {} }));

import { createGenerationJobTransaction } from "./jobs";
import { fingerprintGenerationQuoteSecurityPayload } from "./quotes";

describe("subscriber image job admission storage", () => {
	it.each([true, false])(
		"shares one current subscription read between eligibility and quota (paid=%s)",
		async (paid) => {
			const f = fixture(paid, paid ? 1_000_000_000_000n : 0n);
			Object.assign(f.quote.pricingSnapshot, { skuKey: "nano-banana-2-lite-1k" });
			f.quote.inputFingerprint = fingerprintGenerationQuoteSecurityPayload(f.quote);
			await createGenerationJobTransaction(
				{ ...f.input, validateCurrentEligibility: true },
				f.client as never,
			);
			expect(lookup).toHaveBeenCalledTimes(1);
			expect(f.jobs[0]?.pricingSnapshot).toMatchObject({
				aggregateStoragePolicy: { maximumBytes: paid ? null : "100" },
			});
		},
	);
	it.each([true, false])(
		"rechecks effective subscription inside admission (paid=%s)",
		async (paid) => {
			const f = fixture(paid);
			const result = createGenerationJobTransaction(f.input, f.client as never);
			if (!paid) {
				await expect(result).rejects.toThrow("STORAGE_QUOTA_EXCEEDED");
				expect(f.jobs).toEqual([]);
			} else {
				await result;
				expect(f.jobs).toEqual([
					expect.objectContaining({
						creditsReserved: 5n,
						pricingSnapshot: {
							credits: 5,
							costMicros: "123",
							aggregateStoragePolicy: { schemaVersion: 1, maximumBytes: null },
						},
					}),
				]);
				expect(f.quote.pricingSnapshot).toEqual({ credits: 5, costMicros: "123" });
				expect(f.quote.inputFingerprint).toBe(fingerprintGenerationQuoteSecurityPayload(f.quote));
			}
		},
	);
	it("free jobs below the quota freeze the finite cap instead of unlimited", async () => {
		const f = fixture(false, 0n);
		await createGenerationJobTransaction(f.input, f.client as never);
		expect(f.jobs[0]?.pricingSnapshot).toMatchObject({
			aggregateStoragePolicy: { schemaVersion: 1, maximumBytes: "100" },
		});
	});
});

function fixture(paid: boolean, usage = 1_000_000_000_000n) {
	const jobs: Record<string, unknown>[] = [];
	const quote = {
		id: "quote-a",
		ownerType: "USER" as const,
		ownerId: "owner-a",
		submittedByUserId: "owner-a",
		productKey: "image-nano-banana-2-lite",
		catalogVersion: "v1",
		pricingVersion: "v1",
		credits: 5n,
		costMicros: 123n,
		inputSnapshot: { kind: "text-to-image", prompt: "A vase" },
		pricingSnapshot: { credits: 5, costMicros: "123" },
		expiresAt: new Date(Date.now() + 60_000),
		moderationDecision: "ALLOW",
		moderationRuleVersion: "rule",
		moderationProvider: "mock",
		inputFingerprint: "",
	};
	quote.inputFingerprint = fingerprintGenerationQuoteSecurityPayload(quote);
	lookup.mockReset().mockResolvedValue({
		paidPlan: paid ? { metadata: { planId: "creator" }, name: "creator" } : null,
		disabled: false,
		storageUsageBytes: usage,
		dailyCostMicros: 0n,
	});
	const tx = {
		$executeRaw: async () => 1,
		$queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => {
			const sql = parts.join("?");
			if (sql.includes("FROM generation_quote")) return [quote];
			if (sql.includes("INSERT INTO generation_job")) {
				const data = {
					creditsReserved: values[8],
					pricingSnapshot: JSON.parse(String(values[11])),
				};
				jobs.push(data);
				return [{ ...data, id: "job-a", status: "RESERVED", version: 0 }];
			}
			if (sql.includes("INSERT INTO outbox_event"))
				return [{ id: "dispatch", availableAt: new Date(), now: new Date() }];
			return [{ now: new Date() }];
		},
	};
	return {
		tx,
		quote,
		jobs,
		input: {
			ownerType: "USER" as const,
			ownerId: "owner-a",
			submittedByUserId: "owner-a",
			quoteId: "quote-a",
			idempotencyKey: "create-a",
			inputAssetIds: [],
			expectedModerationRuleVersion: "rule",
			maximumStorageBytes: 100n,
		},
		client: {
			$transaction: async (operation: (value: typeof tx) => Promise<unknown>) => operation(tx),
		},
	};
}
