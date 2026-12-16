import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/client", () => ({ db: {} }));
vi.mock("@repo/jobs", () => ({ resolveDatabaseDispatchRoute: vi.fn() }));
vi.mock("@repo/logs", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: vi.fn() }));

import { guardGenerationRequest } from "../lib/generation-authorization";
import { buildMediaQuote } from "../lib/quote";
import { createGenerationForUser } from "./create-generation";
import { createQuoteForUser, preparableQuoteInputSchema } from "./create-quote";
import { submitGenerationInputSchema } from "./submit-generation";

const routeGraphOptions = { enabledProviders: new Set(["kie" as const]), generationEnabled: true };
const input = {
	productKey: "image-nano-banana-2-lite" as const,
	input: {
		kind: "text-to-image" as const,
		prompt: "private",
		skuKey: "nano-banana-2-lite-1k" as const,
		aspectRatio: "auto" as const,
	},
};

function approvedQuote() {
	return {
		...buildMediaQuote(input, routeGraphOptions),
		quoteId: "quote-1",
		ownerType: "USER" as const,
		ownerId: "owner",
		submittedByUserId: "owner",
		inputSnapshot: input.input,
		expiresAt: new Date(Date.now() + 60_000),
		moderation: {
			decision: "ALLOW" as const,
			provider: "test",
			ruleVersion: "rule",
			reasonCode: "NO_POLICY_MATCH",
			inputFingerprint: "a".repeat(64),
		},
	};
}

describe("request-local generation admission", () => {
	afterEach(() => vi.unstubAllEnvs());
	it("requires the current price and request identity and rejects retired flags", () => {
		const preparation = { idempotencyKey: "request-1", expectedCredits: "5" };
		expect(preparableQuoteInputSchema.safeParse(input).success).toBe(false);
		expect(preparableQuoteInputSchema.safeParse({ ...input, preparation }).success).toBe(true);
		expect(
			preparableQuoteInputSchema.safeParse({ ...input, preparation, includePromptMatch: true })
				.success,
		).toBe(false);
		expect(submitGenerationInputSchema.safeParse({ ...input, ...preparation }).success).toBe(true);
		expect(
			submitGenerationInputSchema.safeParse({ ...input, ...preparation, quoteId: "retired" })
				.success,
		).toBe(false);
		expect(
			submitGenerationInputSchema.safeParse({
				...input,
				idempotencyKey: preparation.idempotencyKey,
			}).success,
		).toBe(false);
	});
	it("uses the text-approved snapshot while delegating mutable rechecks to the job transaction", async () => {
		vi.stubEnv("MEDIA_GENERATION_ENABLED", "true");
		const preparedQuote = approvedQuote();
		const createGenerationJob = vi.fn(async () => ({
			job: {
				id: "job-1",
				status: "RESERVED",
				version: 0,
				createdAt: new Date("2026-12-12T01:00:00Z"),
				creditsReserved: 5n,
			},
			replayed: false,
			continuationEventIds: ["dispatch"],
		}));
		const dependencies = {
			now: () => new Date(),
			createGenerationJob,
			getRouteGraphOptions: vi.fn(),
			assertAllowed: vi.fn(),
		};
		await createGenerationForUser(
			"owner",
			{ quoteId: preparedQuote.quoteId, idempotencyKey: "request-1" },
			{ preparedQuote, routeGraphOptions },
			dependencies,
		);
		expect(createGenerationJob).toHaveBeenCalledWith(
			expect.objectContaining({
				validateCurrentEligibility: true,
				quoteId: preparedQuote.quoteId,
				preparedQuote,
				ownerId: "owner",
				maximumDailyCostMicros: expect.any(BigInt),
			}),
		);
		for (const method of [dependencies.getRouteGraphOptions, dependencies.assertAllowed])
			expect(method).not.toHaveBeenCalled();
	});
	it("does not reuse a prepared quote for another submission identity", async () => {
		const createGenerationJob = vi.fn();
		await expect(
			createGenerationForUser(
				"owner",
				{ quoteId: "other-quote", idempotencyKey: "request-1" },
				{ preparedQuote: approvedQuote(), routeGraphOptions },
				{ now: () => new Date(), createGenerationJob } as never,
			),
		).rejects.toThrow("NOT_FOUND");
		expect(createGenerationJob).not.toHaveBeenCalled();
	});
	it("retains qualification before paid Waffo and Waffo before the quote transaction", async () => {
		const order: string[] = [];
		const result = await createQuoteForUser(
			"owner",
			input,
			{
				now: () => new Date(),
				getRouteGraphOptions: async () => routeGraphOptions,
				assertAllowed: async () => {
					order.push("qualification");
				},
				createAdapter: () => ({
					provider: "waffo",
					adapter: {
						moderateText: async ({ ruleVersion }) => {
							order.push("waffo");
							return { decision: "ALLOW", reasonCode: "NO_POLICY_MATCH", ruleVersion };
						},
					},
				}),
				persistApproved: async (quote) => {
					expect(quote.inputSnapshot).toMatchObject({ submissionFingerprint: "fingerprint" });
					order.push("quoteTransaction");
					return { ...quote, id: "quote-1" };
				},
				recordDenied: vi.fn(),
			},
			{
				quoteId: "quote-1",
				fingerprint: "fingerprint",
				expectedCredits: "5",
				mode: "prepare",
				rateLimitReceipt: (
					await guardGenerationRequest("owner", async () => undefined, "media:quote")
				).receipt,
			},
		);
		expect(order).toEqual(["qualification", "waffo", "quoteTransaction"]);
		expect(result.admission).toBeUndefined();
	});
});
