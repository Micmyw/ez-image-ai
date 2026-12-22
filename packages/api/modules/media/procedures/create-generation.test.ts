import { afterEach, describe, expect, it, vi } from "vitest";

import { guardGenerationRequest } from "../lib/generation-authorization";
import { buildMediaQuote } from "../lib/quote";

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/client", () => ({ db: {} }));
vi.mock("@repo/database/media-editor", () => ({
	createGenerationJobTransaction: vi.fn(),
	unexpiredStorageReservations: () => ({}),
}));
vi.mock("@repo/logs", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

import { createGenerationForUser, type GenerationQuoteForCreation } from "./create-generation";

async function admitSavedQuote(
	ownerId: string,
	request: Parameters<typeof createGenerationForUser>[1],
	{
		quote,
		...dependencies
	}: NonNullable<Parameters<typeof createGenerationForUser>[3]> & {
		quote: GenerationQuoteForCreation;
	},
) {
	const { receipt: rateLimitReceipt } = await guardGenerationRequest(
		ownerId,
		async () => undefined,
	);
	return createGenerationForUser(
		ownerId,
		request,
		{ ownerId, quote, rateLimitReceipt },
		dependencies,
	);
}

const SOURCE_ASSET_ID = "asset_01J5ABCD1234EFGH5678JKLMNP";
const KIE_ROUTE_OPTIONS = {
	enabledProviders: new Set(["kie" as const]),
	generationEnabled: true,
};

const NANO_INPUT = {
	kind: "image-to-image" as const,
	prompt: "A studio product photo",
	sourceAssetId: SOURCE_ASSET_ID,
	skuKey: "nano-banana-2-lite-1k" as const,
	aspectRatio: "auto" as const,
};

const ROOT_INPUT = { ...NANO_INPUT, editContext: { kind: "ROOT", rootAssetId: SOURCE_ASSET_ID } };

afterEach(() => vi.unstubAllEnvs());

describe("createGenerationForUser", () => {
	it("passes the ordered pair to atomic admission and never uses the single temporary root shortcut", async () => {
		const first = {
			v: 1 as const,
			ownerId: "owner",
			assetId: crypto.randomUUID(),
			contentType: "image/png" as const,
			bytes: 200,
			checksum: "a".repeat(64),
			createdAt: "2026-12-18T00:00:00.000Z",
			expiresAt: "2026-12-19T00:00:00.000Z",
		};
		const second = { ...first, assetId: crypto.randomUUID(), checksum: "b".repeat(64) };
		const input = { ...NANO_INPUT, sourceAssetId: first.assetId, referenceAssetId: second.assetId };
		const priced = buildMediaQuote(
			{ productKey: "image-nano-banana-2-lite", input },
			KIE_ROUTE_OPTIONS,
		);
		const editContext = { kind: "ROOT", rootAssetId: first.assetId };
		const snapshot = {
			...input,
			editContext,
			temporaryReference: first,
			referenceTemporary: second,
		};
		const assertAllowed = vi.fn(async () => undefined);
		const createGenerationJob = vi.fn(async (_input: unknown) => ({
			job: {
				id: "job",
				status: "RESERVED",
				version: 0,
				createdAt: new Date(),
				creditsReserved: priced.credits,
			},
			replayed: false,
			continuationEventIds: ["event"],
		}));
		const admit = (inputSnapshot: unknown) =>
			admitSavedQuote(
				"owner",
				{ quoteId: "pair-quote", idempotencyKey: "request-pair" },
				{
					now: () => new Date("2026-12-18T00:01:00.000Z"),
					quote: {
						...priced,
						id: "pair-quote",
						inputSnapshot,
						expiresAt: new Date("2026-12-18T00:10:00Z"),
					},
					getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
					assertAllowed,
					createGenerationJob,
				},
			);
		await expect(admit({ ...snapshot, referenceTemporary: first })).rejects.toThrow(
			"TEMPORARY_REFERENCE_INVALID",
		);
		await expect(admit({ ...snapshot, referenceAssetId: first.assetId })).rejects.toThrow(
			"NOT_FOUND",
		);
		expect(createGenerationJob).not.toHaveBeenCalled();
		await admit(snapshot);
		expect(assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({
				input: snapshot,
				temporaryReference: first,
				referenceTemporary: second,
			}),
		);
		expect(createGenerationJob.mock.calls[0]![0]).toMatchObject({
			inputAssetIds: [first.assetId, second.assetId],
			edit: editContext,
			validateCurrentEligibility: true,
		});
		expect(createGenerationJob.mock.calls[0]![0]).not.toHaveProperty("storedTemporaryRoot");
	});
	it("rechecks the frozen paid-template restriction on an unused basic-model quote", async () => {
		const priced = buildMediaQuote(
			{ productKey: "image-nano-banana-2-lite", input: NANO_INPUT, generationAccess: "paid" },
			KIE_ROUTE_OPTIONS,
		);
		const assertAllowed = vi.fn(async () => {
			throw new Error("ENTITLEMENT_REQUIRED");
		});
		const createGenerationJob = vi.fn();
		await expect(
			admitSavedQuote(
				"owner",
				{ quoteId: "template-quote", idempotencyKey: "template-request" },
				{
					now: () => new Date("2026-11-17T00:00:00Z"),
					quote: {
						...priced,
						id: "template-quote",
						inputSnapshot: ROOT_INPUT,
						expiresAt: new Date("2026-11-17T00:10:00Z"),
					},
					getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
					assertAllowed,
					createGenerationJob,
				},
			),
		).rejects.toThrow("ENTITLEMENT_REQUIRED");
		expect(assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({ requiresPaidImageAccess: true }),
		);
		expect(createGenerationJob).not.toHaveBeenCalled();
	});
	it("passes a server-approved pending quote directly to atomic admission without another preflight", async () => {
		vi.stubEnv("MEDIA_GENERATION_ENABLED", "true");
		const priced = buildMediaQuote(
			{ productKey: "image-nano-banana-2-lite", input: NANO_INPUT },
			KIE_ROUTE_OPTIONS,
		);
		const preparedQuote = {
			...priced,
			quoteId: "atomic-quote",
			ownerType: "USER" as const,
			ownerId: "user-1",
			submittedByUserId: "user-1",
			inputSnapshot: ROOT_INPUT,
			expiresAt: new Date(Date.now() + 60_000),
			moderation: {
				decision: "ALLOW" as const,
				provider: "test",
				ruleVersion: "rule",
				reasonCode: "NO_POLICY_MATCH",
				inputFingerprint: "a".repeat(64),
			},
		};
		const getRouteGraphOptions = vi.fn();
		const assertAllowed = vi.fn();
		const createGenerationJob = vi.fn(async () => ({
			job: {
				id: "atomic-job",
				status: "RESERVED",
				version: 0,
				createdAt: new Date("2026-12-12T01:00:00Z"),
				creditsReserved: priced.credits,
			},
			replayed: false,
			continuationEventIds: ["dispatch"],
		}));
		await createGenerationForUser(
			"user-1",
			{ quoteId: preparedQuote.quoteId, idempotencyKey: "atomic-request" },
			{
				preparedQuote,
				routeGraphOptions: KIE_ROUTE_OPTIONS,
			},
			{
				now: () => new Date(),
				getRouteGraphOptions,
				assertAllowed,
				createGenerationJob,
			},
		);
		expect(getRouteGraphOptions).not.toHaveBeenCalled();
		expect(assertAllowed).not.toHaveBeenCalled();
		expect(createGenerationJob).toHaveBeenCalledWith(
			expect.objectContaining({ preparedQuote, validateCurrentEligibility: true }),
		);
	});
	it("rejects changing the funding source of a frozen pass quote before admission", async () => {
		const quote = buildMediaQuote(
			{
				...NANO_INPUT,
				productKey: "image-nano-banana-2-lite",
				input: NANO_INPUT,
				fundingSource: "IMAGE_PASS",
			},
			KIE_ROUTE_OPTIONS,
		);
		const createGenerationJob = vi.fn();
		const assertAllowed = vi.fn();
		await expect(
			admitSavedQuote(
				"user-1",
				{ quoteId: "pass-quote", idempotencyKey: "funding-change", fundingSource: "CREDITS" },
				{
					now: () => new Date(),
					quote: {
						...quote,
						id: "pass-quote",
						inputSnapshot: ROOT_INPUT,
						expiresAt: new Date(Date.now() + 60_000),
					},
					getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
					assertAllowed,
					createGenerationJob,
				},
			),
		).rejects.toThrow("GENERATION_FUNDING_CONFLICT");
		expect(createGenerationJob).not.toHaveBeenCalled();
	});
	it("creates a text job through the existing reservation transaction without input assets or an edit session", async () => {
		const input = {
			kind: "text-to-image" as const,
			prompt: "A ceramic vase",
			skuKey: "gpt-image-2-1k" as const,
			aspectRatio: "1:1" as const,
		};
		const quote = buildMediaQuote({ productKey: "image-gpt-image-2", input }, KIE_ROUTE_OPTIONS);
		const createGenerationJob = vi.fn(async (_request: unknown) => ({
			job: {
				id: "text-job",
				status: "RESERVED",
				version: 0,
				createdAt: new Date("2026-12-12T01:00:00Z"),
				creditsReserved: 5n,
			},
			replayed: false,
			continuationEventIds: ["dispatch"],
		}));
		const assertAllowed = vi.fn(async () => undefined);
		const dependencies = {
			now: () => new Date("2026-09-14T00:00:00Z"),
			quote: {
				...quote,
				id: "text-quote",
				expiresAt: new Date("2026-09-14T00:10:00Z"),
				inputSnapshot: input,
			},
			getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
			assertAllowed,
			createGenerationJob,
		};
		await admitSavedQuote(
			"user-1",
			{ quoteId: "text-quote", idempotencyKey: "text-request-1" },
			dependencies,
		);
		expect(assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({
				userId: "user-1",
				input,
				credits: 5n,
				enforceProspectiveDailyBudget: false,
			}),
		);
		expect(createGenerationJob).toHaveBeenCalledWith(
			expect.objectContaining({
				quoteId: "text-quote",
				inputAssetIds: [],
				expectedModerationRuleVersion: expect.any(String),
			}),
		);
		expect(createGenerationJob.mock.calls[0]?.[0]).not.toHaveProperty("edit");
		expect(createGenerationJob.mock.calls[0]?.[0]).not.toHaveProperty("maximumConcurrentJobs");
		createGenerationJob.mockClear();
		await expect(
			admitSavedQuote(
				"user-1",
				{
					quoteId: "text-quote",
					idempotencyKey: "text-request-2",
					parentJobId: "unrelated-parent",
				},
				dependencies,
			),
		).rejects.toThrow("NOT_FOUND");
		expect(createGenerationJob).not.toHaveBeenCalled();
	});
	it("rejects a retired OpenRouter product quote before reserving credits", async () => {
		const legacyQuote = buildMediaQuote(
			{
				productKey: "image-fast",
				input: {
					kind: "image-to-image",
					prompt: "Legacy edit",
					sourceAssetId: SOURCE_ASSET_ID,
				},
			},
			{
				enabledProviders: new Set(["openrouter"]),
				generationEnabled: true,
				openRouterImageRoutesCertified: true,
			},
		);
		const createGenerationJob = vi.fn();

		await expect(
			admitSavedQuote(
				"user-1",
				{ quoteId: "quote-legacy", idempotencyKey: "idempotency-legacy" },
				{
					now: () => new Date("2026-09-07T00:00:00.000Z"),
					quote: {
						id: "quote-legacy",
						productKey: legacyQuote.productKey,
						catalogVersion: legacyQuote.catalogVersion,
						pricingVersion: legacyQuote.pricingVersion,
						expiresAt: new Date("2026-09-07T00:10:00.000Z"),
						credits: legacyQuote.credits,
						costMicros: legacyQuote.costMicros,
						inputSnapshot: {
							kind: "image-to-image",
							prompt: "Legacy edit",
							sourceAssetId: SOURCE_ASSET_ID,
						},
						pricingSnapshot: legacyQuote.pricingSnapshot,
					},
					getRouteGraphOptions: async () => ({
						enabledProviders: new Set(["openrouter"]),
						generationEnabled: true,
						openRouterImageRoutesCertified: true,
					}),
					assertAllowed: vi.fn(async () => undefined),
					createGenerationJob,
				},
			),
		).rejects.toThrow("PRICE_CHANGED");

		expect(createGenerationJob).not.toHaveBeenCalled();
	});

	it.each([
		undefined,
		null,
		{ kind: "ROOT", rootAssetId: "different" },
		{ kind: "ROOT_RETRY", rootAssetId: SOURCE_ASSET_ID, editSessionId: "other" },
	])(
		"rejects an absent or invalid edit binding before eligibility or reservation (%j)",
		async (editContext) => {
			const priced = buildMediaQuote(
				{ productKey: "image-nano-banana-2-lite", input: NANO_INPUT },
				KIE_ROUTE_OPTIONS,
			);
			const assertAllowed = vi.fn(),
				createGenerationJob = vi.fn();
			await expect(
				admitSavedQuote(
					"owner",
					{ quoteId: "q", idempotencyKey: "request-key" },
					{
						now: () => new Date(),
						quote: {
							...priced,
							id: "q",
							expiresAt: new Date(Date.now() + 60_000),
							inputSnapshot: { ...NANO_INPUT, editContext },
						},
						getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
						assertAllowed,
						createGenerationJob,
					},
				),
			).rejects.toThrow("NOT_FOUND");
			expect(assertAllowed).not.toHaveBeenCalled();
			expect(createGenerationJob).not.toHaveBeenCalled();
		},
	);
	it("binds a first confirmed image edit as a root session transaction", async () => {
		vi.stubEnv("MEDIA_DAILY_PROVIDER_COST_BUDGET_MICROS", "250000000");
		const quote = buildMediaQuote(
			{
				productKey: "image-nano-banana-2-lite",
				input: NANO_INPUT,
			},
			KIE_ROUTE_OPTIONS,
		);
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

		await admitSavedQuote(
			"user-1",
			{ quoteId: "quote-1", idempotencyKey: "idempotency-key-1" },
			{
				now: () => new Date("2026-08-25T00:00:00.000Z"),
				quote: {
					id: "quote-1",
					productKey: quote.productKey,
					catalogVersion: quote.catalogVersion,
					pricingVersion: quote.pricingVersion,
					expiresAt: new Date("2026-08-25T00:10:00.000Z"),
					credits: quote.credits,
					costMicros: quote.costMicros,
					inputSnapshot: {
						...NANO_INPUT,
						editContext: { kind: "ROOT", rootAssetId: SOURCE_ASSET_ID },
					},
					pricingSnapshot: quote.pricingSnapshot,
				},
				getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
				assertAllowed: vi.fn(async () => undefined),
				createGenerationJob,
			},
		);

		expect(createGenerationJob).toHaveBeenCalledWith(
			expect.objectContaining({
				inputAssetIds: [SOURCE_ASSET_ID],
				edit: { kind: "ROOT", rootAssetId: SOURCE_ASSET_ID },
			}),
		);
	});

	it("uses the matching parent and session frozen in the child quote", async () => {
		const quote = buildMediaQuote(
			{
				productKey: "image-nano-banana-2-lite",
				input: {
					...NANO_INPUT,
					prompt: "A second edit",
				},
			},
			KIE_ROUTE_OPTIONS,
		);
		const createGenerationJob = vi.fn(async () => ({
			job: {
				id: "job-2",
				status: "RESERVED",
				version: 0,
				createdAt: new Date("2026-12-12T01:00:00Z"),
				creditsReserved: 5n,
			},
			replayed: false,
			continuationEventIds: ["dispatch"],
		}));

		await admitSavedQuote(
			"user-1",
			{ quoteId: "quote-2", idempotencyKey: "idempotency-key-2", parentJobId: "job-parent" },
			{
				now: () => new Date("2026-08-25T00:00:00.000Z"),
				quote: {
					id: "quote-2",
					productKey: quote.productKey,
					catalogVersion: quote.catalogVersion,
					pricingVersion: quote.pricingVersion,
					expiresAt: new Date("2026-08-25T00:10:00.000Z"),
					credits: quote.credits,
					costMicros: quote.costMicros,
					inputSnapshot: {
						...NANO_INPUT,
						prompt: "A second edit",
						editContext: {
							kind: "CHILD",
							parentJobId: "job-parent",
							editSessionId: "session-1",
							sourceAssetId: SOURCE_ASSET_ID,
						},
					},
					pricingSnapshot: quote.pricingSnapshot,
				},
				getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
				assertAllowed: vi.fn(async () => undefined),
				createGenerationJob,
			},
		);

		expect(createGenerationJob).toHaveBeenCalledWith(
			expect.objectContaining({
				inputAssetIds: [SOURCE_ASSET_ID],
				edit: {
					kind: "CHILD",
					parentJobId: "job-parent",
					editSessionId: "session-1",
					sourceAssetId: SOURCE_ASSET_ID,
				},
			}),
		);
	});

	it.each([undefined, "job-replacement"])(
		"requires the exact child parent, received %s",
		async (parentJobId) => {
			const quote = buildMediaQuote(
				{
					productKey: "image-nano-banana-2-lite",
					input: {
						...NANO_INPUT,
						prompt: "A second edit",
					},
				},
				KIE_ROUTE_OPTIONS,
			);
			const createGenerationJob = vi.fn();

			await expect(
				admitSavedQuote(
					"user-1",
					{
						quoteId: "quote-2",
						idempotencyKey: "idempotency-key-2",
						parentJobId,
					},
					{
						now: () => new Date("2026-08-25T00:00:00.000Z"),
						quote: {
							id: "quote-2",
							productKey: quote.productKey,
							catalogVersion: quote.catalogVersion,
							pricingVersion: quote.pricingVersion,
							expiresAt: new Date("2026-08-25T00:10:00.000Z"),
							credits: quote.credits,
							costMicros: quote.costMicros,
							inputSnapshot: {
								...NANO_INPUT,
								prompt: "A second edit",
								editContext: {
									kind: "CHILD",
									parentJobId: "job-parent",
									editSessionId: "session-1",
									sourceAssetId: SOURCE_ASSET_ID,
								},
							},
							pricingSnapshot: quote.pricingSnapshot,
						},
						getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
						assertAllowed: vi.fn(async () => undefined),
						createGenerationJob,
					},
				),
			).rejects.toThrow("NOT_FOUND");

			expect(createGenerationJob).not.toHaveBeenCalled();
		},
	);

	it("rejects a parent injected while confirming a root quote", async () => {
		const quote = buildMediaQuote(
			{
				productKey: "image-nano-banana-2-lite",
				input: NANO_INPUT,
			},
			KIE_ROUTE_OPTIONS,
		);
		const createGenerationJob = vi.fn();

		await expect(
			admitSavedQuote(
				"user-1",
				{
					quoteId: "quote-1",
					idempotencyKey: "idempotency-key-1",
					parentJobId: "job-injected",
				},
				{
					now: () => new Date("2026-08-25T00:00:00.000Z"),
					quote: {
						id: "quote-1",
						productKey: quote.productKey,
						catalogVersion: quote.catalogVersion,
						pricingVersion: quote.pricingVersion,
						expiresAt: new Date("2026-08-25T00:10:00.000Z"),
						credits: quote.credits,
						costMicros: quote.costMicros,
						inputSnapshot: {
							...NANO_INPUT,
							editContext: { kind: "ROOT", rootAssetId: SOURCE_ASSET_ID },
						},
						pricingSnapshot: quote.pricingSnapshot,
					},
					getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
					assertAllowed: vi.fn(async () => undefined),
					createGenerationJob,
				},
			),
		).rejects.toThrow("NOT_FOUND");

		expect(createGenerationJob).not.toHaveBeenCalled();
	});

	it("requires a requote before reserving credits when the frozen route graph is no longer executable", async () => {
		const quote = buildMediaQuote(
			{
				productKey: "image-nano-banana-2-lite",
				input: NANO_INPUT,
			},
			KIE_ROUTE_OPTIONS,
		);
		const createGenerationJob = vi.fn();

		await expect(
			admitSavedQuote(
				"user-1",
				{ quoteId: "quote-1", idempotencyKey: "idempotency-key-1" },
				{
					now: () => new Date("2026-08-23T00:00:00.000Z"),
					quote: {
						id: "quote-1",
						productKey: quote.productKey,
						catalogVersion: quote.catalogVersion,
						pricingVersion: quote.pricingVersion,
						expiresAt: new Date("2026-08-23T00:10:00.000Z"),
						credits: quote.credits,
						costMicros: quote.costMicros,
						inputSnapshot: {
							...NANO_INPUT,
						},
						pricingSnapshot: quote.pricingSnapshot,
					},
					getRouteGraphOptions: async () => ({
						enabledProviders: new Set(["fal"]),
						generationEnabled: true,
					}),
					assertAllowed: vi.fn(async () => undefined),
					createGenerationJob,
				},
			),
		).rejects.toThrow("PRICE_CHANGED");

		expect(createGenerationJob).not.toHaveBeenCalled();
	});

	it("requires a requote before reserving credits for a stale GPT Image 2 catalog", async () => {
		const quote = buildMediaQuote(
			{
				productKey: "image-gpt-image-2",
				input: {
					kind: "image-to-image",
					prompt: "A studio product photo",
					sourceAssetId: SOURCE_ASSET_ID,
					skuKey: "gpt-image-2-2k",
					aspectRatio: "1:1",
				},
			},
			KIE_ROUTE_OPTIONS,
		);
		const createGenerationJob = vi.fn();

		await expect(
			admitSavedQuote(
				"user-1",
				{ quoteId: "quote-1", idempotencyKey: "idempotency-key-1" },
				{
					now: () => new Date("2026-08-24T00:00:00.000Z"),
					quote: {
						id: "quote-1",
						productKey: quote.productKey,
						catalogVersion: "2026-08-13.1",
						pricingVersion: quote.pricingVersion,
						expiresAt: new Date("2026-08-24T00:10:00.000Z"),
						credits: quote.credits,
						costMicros: quote.costMicros,
						inputSnapshot: {
							kind: "image-to-image",
							prompt: "A studio product photo",
							sourceAssetId: SOURCE_ASSET_ID,
							skuKey: "gpt-image-2-2k",
							aspectRatio: "1:1",
						},
						pricingSnapshot: quote.pricingSnapshot,
					},
					getRouteGraphOptions: async () => KIE_ROUTE_OPTIONS,
					assertAllowed: vi.fn(async () => undefined),
					createGenerationJob,
				},
			),
		).rejects.toThrow("PRICE_CHANGED");

		expect(createGenerationJob).not.toHaveBeenCalled();
	});
});
