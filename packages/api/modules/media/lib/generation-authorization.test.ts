import { EZPIC_PRODUCT_KEYS, IMAGE_SKU_KEYS_BY_PRODUCT, MOTION_LAYERS } from "@repo/config";
import { describe, expect, it, vi } from "vitest";

const timingLog = vi.hoisted(() => vi.fn());
vi.mock("@repo/logs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@repo/logs")>();
	return {
		...actual,
		logger: new Proxy(actual.logger, {
			get: (target, key) => (key === "info" ? timingLog : Reflect.get(target, key)),
		}),
	};
});

const production = vi.hoisted(() => ({
	freeCredits: vi.fn(),
	planAccess: vi.fn(),
	adminTestSkus: vi.fn(async () => [] as string[]),
	rateLimit: vi.fn(),
	preflight: vi.fn(),
}));
vi.mock("@repo/database/client", () => ({ getSnapshotReader: () => ({}), db: {} }));
vi.mock("@repo/database/media-generation-preflight", () => ({
	readGenerationPreflight: production.preflight,
}));
vi.mock("./free-plan-credits", () => ({
	grantMissingLoginBonus: production.freeCredits,
}));
vi.mock("@repo/database/media-effective-subscription", () => ({
	findEffectivePaidSubscription: production.planAccess,
}));
vi.mock("@repo/database/media-image-admin-test-access", () => ({
	loadImageAdminTestSkuKeys: production.adminTestSkus,
}));
vi.mock("./rate-limit", () => ({ enforceMediaRateLimit: production.rateLimit }));

import { createFlowTiming } from "./flow-timing";
import {
	assertGenerationAllowed,
	guardGenerationRequest,
	isCatalogModelEnabled,
	isUsableGenerationSourceAsset,
	type GenerationAccessSnapshot,
} from "./generation-authorization";
import { buildMediaQuote } from "./quote";

const IMAGE_EDIT_INPUT = {
	kind: "image-to-image" as const,
	prompt: "x",
	sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
};

const FREE_IMAGE_PRODUCT = "image-nano-banana-2-lite" as const;
const PAID_IMAGE_PRODUCT = "image-nano-banana-2" as const;
const KIE_IMAGE_ROUTE_GRAPH = {
	enabledProviders: new Set(["kie" as const]),
	generationEnabled: true,
};

const BASE_SNAPSHOT = {
	generationEnabled: true,
	modelDisabled: false,
	spendableCredits: 100n,
	creditDebt: 0n,
	dailyCostMicros: 0n,
	storageUsageBytes: 0n,
	maximumStorageBytes: 2n * 1024n * 1024n * 1024n,
	planId: "studio",
	sourceAssetReady: true,
	sourceAssetBytes: 1n,
} satisfies GenerationAccessSnapshot;

describe("eligibility timing diagnostics", () => {
	const request = {
		userId: "synthetic-user",
		productKey: FREE_IMAGE_PRODUCT,
		input: IMAGE_EDIT_INPUT,
		credits: 5n,
		costMicros: 10n,
		routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
	};
	const measure = (loadAccess: () => Promise<GenerationAccessSnapshot>, paid = false) =>
		createFlowTiming({ requestId: "synthetic-request" }).measure("admission.eligibility", () =>
			assertGenerationAllowed(
				{ ...request, requiresPaidImageAccess: paid },
				{
					isEnvironmentGenerationEnabled: () => true,
					enforceRateLimit: async () => {},
					loadAccess,
				},
			),
		);

	it.each([
		["ASSET_NOT_READY", { sourceAssetReady: false }, false],
		["ENTITLEMENT_REQUIRED", { hasPaidImageAccess: false }, true],
		["INSUFFICIENT_CREDITS", { spendableCredits: 0n }, false],
	] as const)(
		"records explicit %s without replacing the public error",
		async (reason, overrides, paid) => {
			await expect(measure(async () => ({ ...BASE_SNAPSHOT, ...overrides }), paid)).rejects.toThrow(
				reason,
			);
			expect(timingLog).toHaveBeenLastCalledWith(
				"media.flow.timing",
				expect.objectContaining({
					stage: "admission.eligibility",
					requestId: "synthetic-request",
					outcome: "error",
					eligibilityReason: reason,
				}),
			);
		},
	);

	it.each(["asset loader timed out", "credit loader timed out", "ASSET_NOT_READY"])(
		"does not assign a domain reason to an unrelated failure: %s",
		async (message) => {
			const error = new Error(message);
			await expect(
				measure(async () => {
					throw error;
				}),
			).rejects.toBe(error);
			expect(timingLog).toHaveBeenLastCalledWith(
				"media.flow.timing",
				expect.objectContaining({
					outcome: "error",
					eligibilityReason: "unknown",
				}),
			);
			expect(JSON.stringify(timingLog.mock.lastCall)).not.toContain(message);
		},
	);

	it("does not attach a reason to an authorized generation", async () => {
		await expect(measure(async () => BASE_SNAPSHOT)).resolves.toBeUndefined();
		const fields = timingLog.mock.lastCall?.[1];
		expect(fields).toMatchObject({ stage: "admission.eligibility", outcome: "ok" });
		expect(fields).not.toHaveProperty("eligibilityReason");
	});
});

describe("generation authorization", () => {
	it("requires two approved assets in the same owner preflight even for signed temporary images", async () => {
		const first = {
			v: 1 as const,
			ownerId: "owner",
			assetId: crypto.randomUUID(),
			contentType: "image/png" as const,
			bytes: 100,
			checksum: "a".repeat(64),
			createdAt: new Date(Date.now() - 1000).toISOString(),
			expiresAt: "",
		};
		first.expiresAt = new Date(Date.parse(first.createdAt) + 86_400_000).toISOString();
		const second = { ...first, assetId: crypto.randomUUID(), checksum: "b".repeat(64) };
		const request = {
			userId: "owner",
			productKey: FREE_IMAGE_PRODUCT,
			credits: 5n,
			costMicros: 20_000n,
			input: {
				...IMAGE_EDIT_INPUT,
				sourceAssetId: first.assetId,
				referenceAssetId: second.assetId,
				skuKey: "nano-banana-2-lite-1k" as const,
				aspectRatio: "auto" as const,
			},
			routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
			temporaryReference: first,
			referenceTemporary: second,
		};
		const both = {
			creditDebt: 0n,
			spendableCredits: 100n,
			hasPaidCredits: false,
			dailyCostMicros: 0n,
			storageUsageBytes: 0n,
			paidPlan: null,
			disabled: false,
			mimeType: "image/png",
			byteSize: 100n,
			width: 64,
			height: 64,
			referenceMimeType: "image/png",
			referenceByteSize: 100n,
			referenceWidth: 64,
			referenceHeight: 64,
		};
		production.preflight.mockResolvedValueOnce(both);
		await expect(assertGenerationAllowed(request)).resolves.toBeUndefined();
		expect(production.preflight).toHaveBeenCalledWith(
			expect.objectContaining({
				ownerId: "owner",
				sourceAssetId: first.assetId,
				referenceAssetId: second.assetId,
				verification: expect.objectContaining({
					ruleVersion: expect.any(String),
					policyVersion: expect.any(String),
				}),
				temporaryReference: first,
				referenceTemporary: second,
			}),
			expect.anything(),
		);
		for (const [change, error] of [
			[{ mimeType: null }, "ASSET_NOT_READY"],
			[{ referenceMimeType: null }, "ASSET_NOT_READY"],
			[{ referenceMimeType: "video/mp4" }, "IMAGE_INPUT_TYPE_UNSUPPORTED"],
			[{ referenceByteSize: 50_000_000n }, "INPUT_TOO_LARGE"],
			[{ height: 10_001, width: 10_001 }, "INPUT_TOO_LARGE"],
			[{ referenceHeight: 10_001, referenceWidth: 10_001 }, "INPUT_TOO_LARGE"],
		] as const) {
			production.preflight.mockResolvedValueOnce({ ...both, ...change });
			await expect(assertGenerationAllowed(request)).rejects.toThrow(error);
		}
		await expect(
			assertGenerationAllowed({ ...request, referenceTemporary: first }),
		).rejects.toThrow("TEMPORARY_REFERENCE_INVALID");
	});
	it.each([
		["image/png", true, null],
		["image/jpeg", true, null],
		["image/webp", true, "IMAGE_INPUT_TYPE_UNSUPPORTED"],
		["image/png", false, "ENTITLEMENT_REQUIRED"],
	] as const)(
		"checks fine layer input %s and paid credit access %s",
		async (sourceAssetMimeType, hasPaidImageAccess, error) => {
			const { productKey, skuKey, prompt } = MOTION_LAYERS;
			const input = { ...IMAGE_EDIT_INPUT, skuKey, prompt, aspectRatio: "auto" } as const;
			const quote = buildMediaQuote({ productKey, input }, KIE_IMAGE_ROUTE_GRAPH);
			const check = assertGenerationAllowed(
				{
					userId: "pack-owner",
					productKey,
					input,
					credits: quote.credits,
					costMicros: quote.costMicros,
					requiresPaidImageAccess: quote.pricingSnapshot.requiresPaidImageAccess === true,
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					isEnvironmentGenerationEnabled: () => true,
					enforceRateLimit: async () => {},
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						planId: "free",
						hasPaidImageAccess,
						sourceAssetMimeType,
					}),
				},
			);
			if (error) await expect(check).rejects.toThrow(error);
			else await expect(check).resolves.toBeUndefined();
		},
	);
	it.each([
		["image/webp", "auto", true],
		["image/webp", "transparent", false],
		["image/webp", "opaque", false],
		["image/png", "transparent", true],
		["image/jpeg", "opaque", true],
	] as const)(
		"checks the owned Nano Banana 3 reference %s for a %s background",
		async (sourceAssetMimeType, background, supported) => {
			const productKey = "image-nano-banana-3";
			const input = {
				...IMAGE_EDIT_INPUT,
				skuKey: "nano-banana-3-1k",
				aspectRatio: "1:1",
				outputFormat: "png",
				background,
			} as const;
			const quote = buildMediaQuote({ productKey, input }, KIE_IMAGE_ROUTE_GRAPH);
			const authorization = assertGenerationAllowed(
				{
					userId: "pack-owner",
					productKey,
					input,
					credits: quote.credits,
					costMicros: quote.costMicros,
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					isEnvironmentGenerationEnabled: () => true,
					enforceRateLimit: async () => {},
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						hasPaidImageAccess: true,
						sourceAssetMimeType,
					}),
				},
			);
			if (supported) await expect(authorization).resolves.toBeUndefined();
			else await expect(authorization).rejects.toThrow("IMAGE_INPUT_TYPE_UNSUPPORTED");
		},
	);
	it.each(["gift", "subscription", "credit-pack", "image-pass"] as const)(
		"requires paid access for an editable template on a basic SKU (%s)",
		async (funding) => {
			const ensureFreeCredits = vi.fn();
			const result = assertGenerationAllowed(
				{
					userId: "owner",
					productKey: FREE_IMAGE_PRODUCT,
					credits: 5n,
					costMicros: 1000n,
					requiresPaidImageAccess: true,
					fundingSource: funding === "image-pass" ? "IMAGE_PASS" : "CREDITS",
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
					input: { ...IMAGE_EDIT_INPUT, skuKey: "nano-banana-2-lite-1k", aspectRatio: "auto" },
				},
				{
					enforceRateLimit: async () => {},
					isEnvironmentGenerationEnabled: () => true,
					ensureFreeCredits,
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						planId: funding === "subscription" ? "studio" : "free",
						hasPaidImageAccess: funding === "subscription" || funding === "credit-pack",
						imagePassAvailable: funding === "image-pass",
						imagePassIncludesModelAccess: funding === "image-pass",
					}),
				},
			);
			if (funding === "gift") await expect(result).rejects.toThrow("ENTITLEMENT_REQUIRED");
			else await expect(result).resolves.toBeUndefined();
			expect(ensureFreeCredits).not.toHaveBeenCalled();
		},
	);
	it.each(EZPIC_PRODUCT_KEYS)(
		"accepts purchased shared credits for %s without a subscription",
		async (productKey) => {
			const input = {
				kind: "text-to-image" as const,
				prompt: "A coastal scene",
				skuKey: IMAGE_SKU_KEYS_BY_PRODUCT[productKey][0],
				aspectRatio: "1:1" as const,
			};
			const quote = buildMediaQuote({ productKey, input }, KIE_IMAGE_ROUTE_GRAPH);
			await expect(
				assertGenerationAllowed(
					{
						userId: "pack-owner",
						productKey,
						input,
						credits: quote.credits,
						costMicros: quote.costMicros,
						routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
					},
					{
						enforceRateLimit: async () => {},
						isEnvironmentGenerationEnabled: () => true,
						loadAccess: async () => ({
							...BASE_SNAPSHOT,
							planId: "free",
							hasPaidImageAccess: true,
						}),
					},
				),
			).resolves.toBeUndefined();
		},
	);
	it.each([false, true])(
		"GTA basic model still requires paid access (%s)",
		async (hasPaidImageAccess) => {
			const ensureFreeCredits = vi.fn();
			const result = assertGenerationAllowed(
				{
					userId: "owner",
					productKey: "image-minimax-h3",
					credits: 5n,
					costMicros: 1000n,
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
					input: {
						kind: "text-to-image",
						skuKey: "minimax-h3-1k",
						prompt:
							"Coastal artwork preset gta-coastal-v1. Task wallpaper. Scene beach-sunset. Input scene. Format phone. Portrait left.",
						aspectRatio: "9:16",
					},
				},
				{
					enforceRateLimit: async () => {},
					isEnvironmentGenerationEnabled: () => true,
					ensureFreeCredits,
					loadAccess: async () => ({ ...BASE_SNAPSHOT, planId: "free", hasPaidImageAccess }),
				},
			);
			if (hasPaidImageAccess) await expect(result).resolves.toBeUndefined();
			else await expect(result).rejects.toThrow("ENTITLEMENT_REQUIRED");
			expect(ensureFreeCredits).not.toHaveBeenCalled();
		},
	);
	it.each([10_000_000n, 10_000_001n])(
		"enforces Seedream's reference byte boundary at %s",
		async (sourceAssetBytes) => {
			const input = {
				...IMAGE_EDIT_INPUT,
				prompt: "A ceramic vase",
				skuKey: "seedream-5-5-1-5k" as const,
				aspectRatio: "1:1" as const,
			};
			const productKey = "image-seedream-5-5" as const;
			const quote = buildMediaQuote({ productKey, input }, KIE_IMAGE_ROUTE_GRAPH);
			const result = assertGenerationAllowed(
				{
					userId: "credit-owner",
					productKey,
					input,
					credits: quote.credits,
					costMicros: quote.costMicros,
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					enforceRateLimit: async () => {},
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						planId: "creator",
						spendableCredits: 377n,
						sourceAssetBytes,
					}),
				},
			);
			if (sourceAssetBytes === 10_000_000n) await expect(result).resolves.toBeUndefined();
			else await expect(result).rejects.toThrow("INPUT_TOO_LARGE");
		},
	);
	it.each(
		EZPIC_PRODUCT_KEYS.flatMap((productKey) =>
			IMAGE_SKU_KEYS_BY_PRODUCT[productKey].map((skuKey) => ({ productKey, skuKey })),
		),
	)(
		"enforces subscription model access for $productKey / $skuKey despite a funded balance",
		async ({ productKey, skuKey }) => {
			const input = {
				kind: "text-to-image" as const,
				prompt: "A ceramic vase in a sunlit room",
				skuKey,
				aspectRatio: skuKey === "gpt-image-2-4k" ? ("3:2" as const) : ("1:1" as const),
			};
			const quote = buildMediaQuote({ productKey, input }, KIE_IMAGE_ROUTE_GRAPH);
			const authorization = assertGenerationAllowed(
				{
					userId: "credit-owner",
					productKey,
					input,
					credits: quote.credits,
					costMicros: quote.costMicros,
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					enforceRateLimit: async () => {},
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: async () => ({ ...BASE_SNAPSHOT, planId: "free", spendableCredits: 377n }),
				},
			);
			if (
				productKey === FREE_IMAGE_PRODUCT ||
				(productKey === "image-minimax-h3" && skuKey === "minimax-h3-1k") ||
				(productKey === "image-gpt-image-2" && skuKey === "gpt-image-2-1k")
			)
				await expect(authorization).resolves.toBeUndefined();
			else await expect(authorization).rejects.toThrow("ENTITLEMENT_REQUIRED");
			await expect(
				assertGenerationAllowed(
					{
						userId: "credit-owner",
						productKey,
						input,
						credits: quote.credits,
						costMicros: quote.costMicros,
						routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
					},
					{
						enforceRateLimit: async () => {},
						isEnvironmentGenerationEnabled: () => true,
						loadAccess: async () => ({
							...BASE_SNAPSHOT,
							planId: "creator",
							spendableCredits: 377n,
						}),
					},
				),
			).resolves.toBeUndefined();
		},
	);
	it.each(["text-to-image", "image-to-image"] as const)(
		"allows subscriber shared credits for the unchanged Sunburst 1K %s quote",
		async (kind) => {
			const input = {
				kind,
				prompt: "A ceramic vase in a sunlit room",
				skuKey: "gpt-image-2-5-sunburst-1k" as const,
				aspectRatio: "1:1" as const,
				...(kind === "image-to-image" ? { sourceAssetId: IMAGE_EDIT_INPUT.sourceAssetId } : {}),
			} as Parameters<typeof buildMediaQuote>[0]["input"];
			const productKey = "image-gpt-image-2-5-sunburst" as const;
			const quote = buildMediaQuote({ productKey, input }, KIE_IMAGE_ROUTE_GRAPH);
			expect(quote).toMatchObject({ credits: 7n, costMicros: 30_000n });
			const request = {
				userId: "credit-owner",
				productKey,
				input,
				credits: quote.credits,
				costMicros: quote.costMicros,
				routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
			};
			const dependencies = {
				enforceRateLimit: async () => {},
				isEnvironmentGenerationEnabled: () => true,
				loadAccess: async () => ({
					...BASE_SNAPSHOT,
					planId: "creator" as const,
					spendableCredits: 7n,
				}),
			};
			await expect(assertGenerationAllowed(request, dependencies)).resolves.toBeUndefined();
			await expect(
				assertGenerationAllowed(request, {
					...dependencies,
					loadAccess: async () => ({ ...BASE_SNAPSHOT, planId: "creator", spendableCredits: 6n }),
				}),
			).rejects.toThrow("INSUFFICIENT_CREDITS");
		},
	);
	it("does not let an available historical image pass unlock a premium model for a free owner", async () => {
		await expect(
			assertGenerationAllowed(
				{
					userId: "pass-owner",
					productKey: "image-nano-banana-pro",
					credits: 25n,
					costMicros: 120000n,
					fundingSource: "IMAGE_PASS",
					input: {
						kind: "text-to-image",
						prompt: "A vase",
						skuKey: "nano-banana-pro-4k",
						aspectRatio: "1:1",
					},
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					enforceRateLimit: async () => {},
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						planId: "free",
						spendableCredits: 0n,
						imagePassAvailable: true,
					}),
				},
			),
		).rejects.toThrow("ENTITLEMENT_REQUIRED");
	});
	it.each(
		EZPIC_PRODUCT_KEYS.flatMap((productKey) =>
			IMAGE_SKU_KEYS_BY_PRODUCT[productKey].map((skuKey) => ({ productKey, skuKey })),
		),
	)("keeps frozen pass coverage for $productKey / $skuKey", async ({ productKey, skuKey }) => {
		const input = {
			kind: "text-to-image" as const,
			prompt: "A ceramic vase",
			skuKey,
			aspectRatio: skuKey === "gpt-image-2-4k" ? ("3:2" as const) : ("1:1" as const),
		};

		const quote = buildMediaQuote(
			{ productKey, input, fundingSource: "IMAGE_PASS" },
			KIE_IMAGE_ROUTE_GRAPH,
		);
		await expect(
			assertGenerationAllowed(
				{
					userId: "pass-owner",
					productKey,
					input,
					credits: quote.credits,
					costMicros: quote.costMicros,
					fundingSource: "IMAGE_PASS",
					imagePassBenefitPolicy: quote.pricingSnapshot.imagePassBenefitPolicy,
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					enforceRateLimit: async () => {},
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						planId: "free",
						spendableCredits: 0n,
						imagePassAvailable: true,
						imagePassIncludesModelAccess: true,
					}),
				},
			),
		).resolves.toBeUndefined();
	});
	it.each([
		{ override: { creditDebt: 1n }, error: "CREDIT_DEBT_OUTSTANDING" },
		{
			override: { storageUsageBytes: 3n * 1024n * 1024n * 1024n },
			error: "STORAGE_QUOTA_EXCEEDED",
		},
		{ override: { sourceAssetReady: false }, error: "ASSET_NOT_READY" },
		{ override: { imagePassAvailable: false }, error: "IMAGE_PASS_INSUFFICIENT" },
		{ override: { modelDisabled: true }, error: "MODEL_DISABLED" },
	])("retains $error protection with a subscription-free pass", async ({ override, error }) => {
		await expect(
			assertGenerationAllowed(
				{
					userId: "pass-owner",
					productKey: "image-nano-banana-pro",
					credits: 25n,
					costMicros: 120_000n,
					fundingSource: "IMAGE_PASS",
					input: {
						kind: "text-to-image",
						prompt: "A vase",
						skuKey: "nano-banana-pro-4k",
						aspectRatio: "1:1",
					},
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					enforceRateLimit: async () => {},
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						planId: "free",
						spendableCredits: 0n,
						imagePassAvailable: true,
						imagePassIncludesModelAccess: true,
						...override,
					}),
				},
			),
		).rejects.toThrow(error);
	});
	it("allows a subscribed owner to use an image pass without ordinary credits", async () => {
		await expect(
			assertGenerationAllowed(
				{
					userId: "pass-owner",
					productKey: "image-nano-banana-pro",
					credits: 25n,
					costMicros: 120_000n,
					fundingSource: "IMAGE_PASS",
					input: {
						kind: "text-to-image",
						prompt: "A vase",
						skuKey: "nano-banana-pro-4k",
						aspectRatio: "1:1",
					},
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					enforceRateLimit: async () => {},
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						planId: "creator",
						spendableCredits: 0n,
						imagePassAvailable: true,
					}),
				},
			),
		).resolves.toBeUndefined();
	});
	it("does not switch to plentiful ordinary credits when the selected pass is empty", async () => {
		await expect(
			assertGenerationAllowed(
				{
					userId: "pass-owner",
					productKey: "image-nano-banana-pro",
					credits: 25n,
					costMicros: 120000n,
					fundingSource: "IMAGE_PASS",
					input: {
						kind: "text-to-image",
						prompt: "A vase",
						skuKey: "nano-banana-pro-4k",
						aspectRatio: "1:1",
					},
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					enforceRateLimit: async () => {},
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						planId: "free",
						spendableCredits: 1000n,
						imagePassAvailable: false,
					}),
				},
			),
		).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
	});
	it("does not reject an authoritative unlimited aggregate quota at high usage", async () => {
		await expect(
			assertGenerationAllowed(
				{
					userId: "user-1",
					productKey: PAID_IMAGE_PRODUCT,
					credits: 9n,
					costMicros: 40_000n,
					input: IMAGE_EDIT_INPUT,
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				{
					enforceRateLimit: vi.fn(),
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: async () => ({
						...BASE_SNAPSHOT,
						storageUsageBytes: 100_000_000_000n,
						maximumStorageBytes: null,
					}),
				},
			),
		).resolves.toBeUndefined();
	});
	it.each([undefined, "0", "200000"])(
		"ignores retired global budget %s and only reads owner costs",
		async (budget) => {
			vi.clearAllMocks();
			vi.stubEnv("MEDIA_DAILY_PROVIDER_COST_BUDGET_MICROS", budget);
			production.preflight.mockResolvedValue({
				creditDebt: 0n,
				spendableCredits: 100n,
				hasPaidCredits: false,
				dailyCostMicros: 0n,
				storageUsageBytes: 0n,
				paidPlan: null,
				disabled: false,
				mimeType: null,
				byteSize: null,
			});
			const check = assertGenerationAllowed({
				userId: "user-1",
				productKey: FREE_IMAGE_PRODUCT,
				credits: 5n,
				costMicros: 20_000n,
				input: {
					kind: "text-to-image",
					prompt: "A vase",
					skuKey: "nano-banana-2-lite-1k",
					aspectRatio: "1:1",
				},
				routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
			});
			await expect(check).resolves.toBeUndefined();
			expect(production.freeCredits).not.toHaveBeenCalled();
			expect(production.preflight).toHaveBeenCalledExactlyOnceWith(
				{
					ownerId: "user-1",
					now: expect.any(Date),
					checkDailyCost: true,
					imagePass: false,
					checkProduct: undefined,
					sourceAssetId: undefined,
				},
				{},
			);
			expect(production.planAccess).not.toHaveBeenCalled();
			vi.unstubAllEnvs();
		},
	);
	it("requires the same account credit checks for a source-free request", async () => {
		const input = {
			kind: "text-to-image" as const,
			prompt: "A ceramic vase",
			skuKey: "nano-banana-2-lite-1k" as const,
			aspectRatio: "1:1" as const,
		};
		expect(isUsableGenerationSourceAsset(input, null)).toBe(true);
		const request = {
			userId: "user-1",
			productKey: FREE_IMAGE_PRODUCT,
			credits: 5n,
			costMicros: 20_000n,
			input,
			routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
		};
		const dependencies = {
			enforceRateLimit: vi.fn(),
			isEnvironmentGenerationEnabled: () => true,
			loadAccess: vi.fn(async () => ({
				...BASE_SNAPSHOT,
				sourceAssetBytes: null,
				planId: "free" as const,
			})),
		};
		await expect(assertGenerationAllowed(request, dependencies)).resolves.toBeUndefined();
		dependencies.loadAccess.mockResolvedValue({
			...BASE_SNAPSHOT,
			sourceAssetBytes: null,
			planId: "free",
			spendableCredits: 0n,
		});
		await expect(assertGenerationAllowed(request, dependencies)).rejects.toThrow(
			"INSUFFICIENT_CREDITS",
		);
		expect(dependencies.enforceRateLimit).toHaveBeenCalled();
	});
	it.each(["image-nano-banana", "image-gpt-image-1-5"] as const)(
		"enforces %s's 10 MB provider input limit even on a 20 MB plan",
		async (productKey) => {
			const input = {
				userId: "user-1",
				productKey,
				credits: 5n,
				costMicros: 20_000n,
				input: IMAGE_EDIT_INPUT,
				routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
			};
			const dependencies = {
				enforceRateLimit: vi.fn(),
				isEnvironmentGenerationEnabled: () => true,
				loadAccess: vi.fn(async () => ({ ...BASE_SNAPSHOT, sourceAssetBytes: 10_000_001n })),
			};
			await expect(assertGenerationAllowed(input, dependencies)).rejects.toThrow("INPUT_TOO_LARGE");
			dependencies.loadAccess.mockResolvedValue({
				...BASE_SNAPSHOT,
				sourceAssetBytes: 10_000_000n,
			});
			await expect(assertGenerationAllowed(input, dependencies)).resolves.toBeUndefined();
		},
	);

	it("does not repeat preflight when the short balance cannot receive another allowance", async () => {
		const loadAccess = vi.fn(async () => ({
			...BASE_SNAPSHOT,
			spendableCredits: 3n,
			needsLoginBonus: false,
		}));
		const ensureFreeCredits = vi.fn();
		await expect(
			assertGenerationAllowed(
				{
					userId: "user-1",
					productKey: FREE_IMAGE_PRODUCT,
					credits: 5n,
					costMicros: 20_000n,
					input: IMAGE_EDIT_INPUT,
				},
				{
					enforceRateLimit: vi.fn(),
					isEnvironmentGenerationEnabled: () => true,
					ensureFreeCredits,
					loadAccess,
				},
			),
		).rejects.toThrow("INSUFFICIENT_CREDITS");
		expect(loadAccess).toHaveBeenCalledOnce();
		expect(ensureFreeCredits).not.toHaveBeenCalled();
	});

	it("recovers a missing Free grant only when the current balance is insufficient", async () => {
		const callOrder: string[] = [];
		const ensureFreeCredits = vi.fn(async () => {
			callOrder.push("grant");
		});
		const loadAccess = vi.fn(async () => {
			callOrder.push("access");
			return {
				...BASE_SNAPSHOT,
				needsLoginBonus: !callOrder.includes("grant"),
				spendableCredits: callOrder.includes("grant") ? 8n : 0n,
			};
		});

		await assertGenerationAllowed(
			{
				userId: "user-1",
				productKey: FREE_IMAGE_PRODUCT,
				credits: 5n,
				costMicros: 20_000n,
				input: IMAGE_EDIT_INPUT,
			},
			{
				enforceRateLimit: vi.fn(),
				isEnvironmentGenerationEnabled: () => true,
				ensureFreeCredits,
				loadAccess,
			},
		);

		expect(ensureFreeCredits).toHaveBeenCalledWith("user-1");
		expect(callOrder).toEqual(["access", "grant", "access"]);
	});

	it("requires an owned READY image asset for image-to-image input", () => {
		expect(isUsableGenerationSourceAsset(IMAGE_EDIT_INPUT, { mimeType: "image/png" })).toBe(true);
		expect(isUsableGenerationSourceAsset(IMAGE_EDIT_INPUT, { mimeType: "video/mp4" })).toBe(false);
		expect(isUsableGenerationSourceAsset(IMAGE_EDIT_INPUT, null)).toBe(false);
	});
	it.each(["image/gif", "image/svg+xml"])(
		"rejects %s outputs as provider reference input before quoting",
		(mimeType) => {
			expect(isUsableGenerationSourceAsset(IMAGE_EDIT_INPUT, { mimeType })).toBe(false);
		},
	);

	it.each([
		["free", 10 * 1024 * 1024, true],
		["free", 10 * 1024 * 1024 + 1, false],
		["creator", 20 * 1024 * 1024, true],
		["creator", 20 * 1024 * 1024 + 1, false],
		["studio", 20 * 1024 * 1024, true],
		["studio", 20 * 1024 * 1024 + 1, false],
	] as const)(
		"enforces the %s image input boundary at %s bytes",
		async (planId, sourceAssetBytes, allowed) => {
			const assertion = assertGenerationAllowed(
				{
					userId: "user-1",
					productKey: FREE_IMAGE_PRODUCT,
					credits: 5n,
					costMicros: 20_000n,
					input: IMAGE_EDIT_INPUT,
				},
				{
					enforceRateLimit: vi.fn(),
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: vi.fn(async () => ({
						...BASE_SNAPSHOT,
						planId,
						sourceAssetBytes: BigInt(sourceAssetBytes),
					})),
				},
			);

			if (allowed) await expect(assertion).resolves.toBeUndefined();
			else await expect(assertion).rejects.toThrow("INPUT_TOO_LARGE");
		},
	);

	it("authorizes the implemented Kie quality-video product when no runtime override disables it", () => {
		expect(isCatalogModelEnabled("video-quality", false)).toBe(true);
		expect(isCatalogModelEnabled("video-quality", true)).toBe(false);
	});

	it.each([
		["kill switch", { generationEnabled: false }, "MODEL_DISABLED"],
		["disabled model", { modelDisabled: true }, "MODEL_DISABLED"],
		["daily budget", { dailyCostMicros: 25_000_000n }, "BUDGET_EXCEEDED"],
		[
			"storage quota",
			{ storageUsageBytes: 100n, maximumStorageBytes: 100n },
			"STORAGE_QUOTA_EXCEEDED",
		],
		["source asset", { sourceAssetReady: false }, "ASSET_NOT_READY"],
		["credits", { spendableCredits: 1n }, "INSUFFICIENT_CREDITS"],
	] as const)("rejects %s before a generation write", async (_case, override, code) => {
		await expect(
			assertGenerationAllowed(
				{
					userId: "user-1",
					productKey: PAID_IMAGE_PRODUCT,
					credits: 9n,
					costMicros: 40_000n,
					input: IMAGE_EDIT_INPUT,
				},
				{
					enforceRateLimit: vi.fn(),
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: vi.fn(async () => ({ ...BASE_SNAPSHOT, ...override })),
				},
			),
		).rejects.toThrow(code);
	});

	it("uses the route graph supplied by quote/create admission instead of recomputing local process routing", async () => {
		const input = {
			userId: "user-1",
			productKey: FREE_IMAGE_PRODUCT,
			credits: 5n,
			costMicros: 20_000n,
			input: IMAGE_EDIT_INPUT,
		};
		const dependencies = {
			enforceRateLimit: vi.fn(),
			isEnvironmentGenerationEnabled: () => true,
			loadAccess: vi.fn(async () => BASE_SNAPSHOT),
		};

		await expect(
			assertGenerationAllowed(
				{
					...input,
					routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
				},
				dependencies,
			),
		).resolves.toBeUndefined();
		await expect(
			assertGenerationAllowed(
				{
					...input,
					routeGraphOptions: { enabledProviders: new Set(), generationEnabled: true },
				},
				dependencies,
			),
		).rejects.toThrow("MODEL_DISABLED");
	});

	it("preserves a stable rate-limit code", async () => {
		await expect(
			assertGenerationAllowed(
				{
					userId: "user-1",
					productKey: FREE_IMAGE_PRODUCT,
					credits: 5n,
					costMicros: 20_000n,
					input: IMAGE_EDIT_INPUT,
				},
				{
					enforceRateLimit: vi.fn(async () => {
						throw new Error("RATE_LIMITED");
					}),
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: vi.fn(),
				},
			),
		).rejects.toThrow("RATE_LIMITED");
	});

	it("rejects a positive credit debt before a generation write", async () => {
		await expect(
			assertGenerationAllowed(
				{
					userId: "user-1",
					productKey: FREE_IMAGE_PRODUCT,
					credits: 5n,
					costMicros: 20_000n,
					input: IMAGE_EDIT_INPUT,
				},
				{
					enforceRateLimit: vi.fn(),
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: vi.fn(async () => ({ ...BASE_SNAPSHOT, creditDebt: 1n })),
				},
			),
		).rejects.toThrow("CREDIT_DEBT_OUTSTANDING");
	});

	it("rejects quote and job authorization when the environment generation gate is disabled", async () => {
		const loadAccess = vi.fn(async () => BASE_SNAPSHOT);
		await expect(
			assertGenerationAllowed(
				{
					userId: "user-1",
					productKey: FREE_IMAGE_PRODUCT,
					credits: 5n,
					costMicros: 20_000n,
					input: IMAGE_EDIT_INPUT,
				},
				{
					enforceRateLimit: vi.fn(),
					isEnvironmentGenerationEnabled: () => false,
					loadAccess,
				},
			),
		).rejects.toThrow("MODEL_DISABLED");
		expect(loadAccess).not.toHaveBeenCalled();
	});

	it("rejects stale catalog and pricing versions", async () => {
		await expect(
			assertGenerationAllowed(
				{
					userId: "user-1",
					productKey: FREE_IMAGE_PRODUCT,
					credits: 5n,
					costMicros: 20_000n,
					input: IMAGE_EDIT_INPUT,
					catalogVersion: "2025-01-01.1",
					pricingVersion: "2025-01-01.1",
				},
				{
					enforceRateLimit: vi.fn(),
					isEnvironmentGenerationEnabled: () => true,
					loadAccess: vi.fn(async () => BASE_SNAPSHOT),
				},
			),
		).rejects.toThrow("PRICE_CHANGED");
	});

	it("keeps quote checks prospective but leaves create daily-budget admission to its transaction", async () => {
		const input = {
			userId: "user-1",
			productKey: FREE_IMAGE_PRODUCT,
			credits: 5n,
			costMicros: 20_000n,
			input: IMAGE_EDIT_INPUT,
		};
		const dependencies = {
			enforceRateLimit: vi.fn(),
			isEnvironmentGenerationEnabled: () => true,
			loadAccess: vi.fn(async () => ({ ...BASE_SNAPSHOT, dailyCostMicros: 25_000_000n })),
		};
		await expect(assertGenerationAllowed(input, dependencies)).rejects.toThrow("BUDGET_EXCEEDED");
		await expect(
			assertGenerationAllowed({ ...input, enforceProspectiveDailyBudget: false }, dependencies),
		).resolves.toBeUndefined();
	});
});

describe("server generation flood receipt", () => {
	const input = {
		userId: "owner",
		productKey: FREE_IMAGE_PRODUCT,
		credits: 5n,
		costMicros: 20_000n,
		input: IMAGE_EDIT_INPUT,
		routeGraphOptions: KIE_IMAGE_ROUTE_GRAPH,
	};
	function dependencies(snapshot: Partial<GenerationAccessSnapshot> = {}) {
		return {
			enforceRateLimit: vi.fn(async () => undefined),
			isEnvironmentGenerationEnabled: () => true,
			loadAccess: vi.fn(async () => ({ ...BASE_SNAPSHOT, ...snapshot })),
		};
	}
	it("issues only after the guard succeeds and rechecks mutable eligibility on every use", async () => {
		const deps = dependencies();
		const { receipt } = await guardGenerationRequest("owner", deps.enforceRateLimit);
		expect(Object.isFrozen(receipt)).toBe(true);
		await assertGenerationAllowed({ ...input, rateLimitReceipt: receipt }, deps);
		await assertGenerationAllowed({ ...input, rateLimitReceipt: receipt }, deps);
		expect(deps.enforceRateLimit).toHaveBeenCalledExactlyOnceWith("owner", "media:generation");
		expect(deps.loadAccess).toHaveBeenCalledTimes(2);
	});
	it("keeps a pass independent of credits while rechecking its balance and debt after a valid flood receipt", async () => {
		const snapshot = {
			...BASE_SNAPSHOT,
			planId: "creator" as const,
			spendableCredits: 0n,
			imagePassAvailable: true,
			storageUsageBytes: 100_000_000_000n,
			maximumStorageBytes: null,
		};
		const deps = dependencies(snapshot);
		const { receipt } = await guardGenerationRequest("owner", deps.enforceRateLimit);
		const request = {
			...input,
			productKey: "image-nano-banana-pro" as const,
			credits: 25n,
			fundingSource: "IMAGE_PASS" as const,
			input: {
				kind: "text-to-image" as const,
				prompt: "A vase",
				skuKey: "nano-banana-pro-4k" as const,
			},
			rateLimitReceipt: receipt,
		};
		await expect(assertGenerationAllowed(request, deps)).resolves.toBeUndefined();
		deps.loadAccess.mockResolvedValueOnce({
			...snapshot,
			imagePassAvailable: false,
			spendableCredits: 1000n,
		});
		await expect(assertGenerationAllowed(request, deps)).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
		deps.loadAccess.mockResolvedValueOnce({ ...snapshot, creditDebt: 1n });
		await expect(assertGenerationAllowed(request, deps)).rejects.toThrow("CREDIT_DEBT_OUTSTANDING");
		expect(deps.enforceRateLimit).toHaveBeenCalledExactlyOnceWith("owner", "media:generation");
		expect(deps.loadAccess).toHaveBeenCalledTimes(3);
	});
	it("never issues a receipt when the real flood guard denies the request", async () => {
		const enforce = vi.fn(async () => {
			throw new Error("RATE_LIMITED");
		});
		await expect(guardGenerationRequest("owner", enforce)).rejects.toThrow("RATE_LIMITED");
		expect(enforce).toHaveBeenCalledExactlyOnceWith("owner", "media:generation");
	});
	it("rejects JSON copies, symbol copies and another owner's receipt before loading eligibility", async () => {
		const deps = dependencies();
		const { receipt } = await guardGenerationRequest("other-owner", deps.enforceRateLimit);
		const { receipt: ownerReceipt } = await guardGenerationRequest("owner", deps.enforceRateLimit);
		for (const invalid of [
			receipt,
			JSON.parse(JSON.stringify(ownerReceipt)),
			{ ...ownerReceipt },
		]) {
			await expect(
				assertGenerationAllowed({ ...input, rateLimitReceipt: invalid }, deps),
			).rejects.toThrow("NOT_FOUND");
		}
		expect(deps.loadAccess).not.toHaveBeenCalled();
		expect(deps.enforceRateLimit).toHaveBeenCalledTimes(2);
	});
	it("does not reuse a generation receipt to bypass the independent quote flood guard", async () => {
		const deps = dependencies();
		const { receipt } = await guardGenerationRequest("owner", deps.enforceRateLimit);
		await expect(
			assertGenerationAllowed(
				{ ...input, rateLimitAction: "media:quote", rateLimitReceipt: receipt },
				deps,
			),
		).rejects.toThrow("NOT_FOUND");
		expect(deps.loadAccess).not.toHaveBeenCalled();
	});
	it.each([
		[{ creditDebt: 1n }, "CREDIT_DEBT_OUTSTANDING"],
		[{ spendableCredits: 4n }, "INSUFFICIENT_CREDITS"],
		[{ sourceAssetReady: false }, "ASSET_NOT_READY"],
		[{ modelDisabled: true }, "MODEL_DISABLED"],
		[{ storageUsageBytes: BASE_SNAPSHOT.maximumStorageBytes }, "STORAGE_QUOTA_EXCEEDED"],
	] as const)("keeps the %s eligibility check after a valid receipt", async (snapshot, code) => {
		const deps = dependencies(snapshot);
		const { receipt } = await guardGenerationRequest("owner", deps.enforceRateLimit);
		await expect(
			assertGenerationAllowed({ ...input, rateLimitReceipt: receipt }, deps),
		).rejects.toThrow(code);
		expect(deps.loadAccess).toHaveBeenCalledOnce();
		expect(deps.enforceRateLimit).toHaveBeenCalledOnce();
	});
	it("keeps the normal generation and retry guard when no server receipt is present", async () => {
		const deps = dependencies();
		await assertGenerationAllowed(input, deps);
		expect(deps.enforceRateLimit).toHaveBeenCalledExactlyOnceWith("owner", "media:generation");
	});
});
