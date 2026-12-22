import {
	getImagePassOfferSnapshot,
	IMAGE_PASS_THREE_OFFER,
	IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
	IMAGE_PASS_LEGACY_OFFER,
	IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
} from "@repo/config/image-pass";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	db: {
		$queryRaw: vi.fn(),
		preflight: vi.fn(),
		auxiliary: vi.fn(),
	},
}));
vi.mock("@repo/database/client", () => ({
	getSnapshotReader: () => fixture.db,
	db: fixture.db,
	getDatabaseClient: () => {
		throw new Error("Unexpected implicit database connection");
	},
}));
vi.mock("@repo/config/server", async (original) => ({
	...(await original<typeof import("@repo/config/server")>()),
	maximumMediaStorageBytes: () => 100n,
}));
vi.mock("./free-plan-credits", () => ({ grantMissingLoginBonus: vi.fn() }));
vi.mock("./rate-limit", () => ({ enforceMediaRateLimit: vi.fn() }));

import { assertGenerationAllowed } from "./generation-authorization";

const NOW = new Date("2026-10-22T08:09:10.000Z");
const request = {
	userId: "owner",
	productKey: "image-nano-banana-2-lite" as const,
	credits: 5n,
	costMicros: 20_000n,
	input: {
		kind: "text-to-image" as const,
		prompt: "A ceramic vase",
		skuKey: "nano-banana-2-lite-1k" as const,
		aspectRatio: "1:1" as const,
	},
	routeGraphOptions: {
		enabledProviders: new Set(["kie" as const]),
		generationEnabled: true,
	},
};
const paidPlan = { metadata: { planId: "creator" }, name: "creator" };
const baseAccess = {
	creditDebt: 0n,
	spendableCredits: 100n,
	hasPaidCredits: false,
	dailyCostMicros: 0n,
	storageUsageBytes: 0n,
	paidPlan: null,
	disabled: false,
	mimeType: "image/png",
	byteSize: 1n,
};
describe("generation subscription preflight", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		fixture.db.preflight.mockResolvedValue([baseAccess]);
		fixture.db.$queryRaw.mockImplementation((sql, ...values) =>
			sql.sql?.includes('"paidPlan"')
				? fixture.db.preflight(sql)
				: fixture.db.auxiliary(sql, ...values),
		);
		fixture.db.auxiliary.mockResolvedValue([]);
	});
	afterEach(() => vi.useRealTimers());
	it.each(["flare", "sunburst"] as const)(
		"lets a $2.99 pass fund %s GIF without subscription or credits",
		async (model) => {
			fixture.db.preflight.mockResolvedValue([{ ...baseAccess, spendableCredits: 0n }]);
			fixture.db.auxiliary.mockResolvedValue([
				{ id: "pass-unit", offerSnapshot: IMAGE_PASS_THREE_OFFER },
			]);
			await expect(
				assertGenerationAllowed({
					...request,
					productKey: `image-gpt-image-2-6-${model}`,
					fundingSource: "IMAGE_PASS",
					imagePassBenefitPolicy: IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
					input: {
						...request.input,
						skuKey: `gpt-image-2-6-${model}-1k`,
						outputFormat: "gif",
						frameCount: 9,
						frameDurationMs: 200,
					},
				}),
			).resolves.toBeUndefined();
		},
	);
	it.each([IMAGE_PASS_THREE_OFFER, getImagePassOfferSnapshot()])(
		"authorizes a two-image H3 edit from a current quote for $offerVersion only with both inputs",
		async (offerSnapshot) => {
			vi.stubEnv("MEDIA_SAFETY_ADAPTER", "test");
			vi.stubEnv("MEDIA_ALLOW_TEST_SAFETY_ADAPTER", "true");
			try {
				const pair = {
					...request,
					productKey: "image-minimax-h3" as const,
					fundingSource: "IMAGE_PASS" as const,
					imagePassBenefitPolicy: IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
					input: {
						...request.input,
						kind: "image-to-image" as const,
						skuKey: "minimax-h3-1k" as const,
						sourceAssetId: crypto.randomUUID(),
						referenceAssetId: crypto.randomUUID(),
					},
				};
				const access = {
					...baseAccess,
					spendableCredits: 0n,
					width: 64,
					height: 64,
					referenceWidth: 64,
					referenceHeight: 64,
					referenceMimeType: "image/jpeg",
					referenceByteSize: 128n,
				};
				fixture.db.auxiliary.mockResolvedValue([{ id: "available-unit", offerSnapshot }]);
				fixture.db.preflight.mockResolvedValueOnce([access]);
				await expect(assertGenerationAllowed(pair)).resolves.toBeUndefined();
				fixture.db.preflight.mockResolvedValueOnce([{ ...access, referenceMimeType: null }]);
				await expect(assertGenerationAllowed(pair)).rejects.toThrow("ASSET_NOT_READY");
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("allows the administrator's granted SKU on credits and still enforces the balance", async () => {
		fixture.db.auxiliary.mockResolvedValue([
			{
				now: NOW,
				value: {
					version: 1,
					expiresAt: "2026-11-14T00:00:00Z",
					skuKeys: ["gpt-image-2-6-sunburst-1k"],
				},
			},
		]);
		const input = {
			...request,
			productKey: "image-gpt-image-2-6-sunburst" as const,
			credits: 57n,
			input: {
				...request.input,
				skuKey: "gpt-image-2-6-sunburst-1k" as const,
				outputFormat: "gif" as const,
				frameCount: 9,
				frameDurationMs: 200,
			},
		};
		await expect(assertGenerationAllowed(input)).resolves.toBeUndefined();
		fixture.db.preflight.mockResolvedValue([{ ...baseAccess, spendableCredits: 56n }]);
		await expect(assertGenerationAllowed(input)).rejects.toThrow("INSUFFICIENT_CREDITS");
		fixture.db.auxiliary.mockResolvedValue([]);
		await expect(assertGenerationAllowed(input)).rejects.toThrow("ENTITLEMENT_REQUIRED");
	});

	it("reads the effective subscription once for both plan and storage eligibility", async () => {
		fixture.db.preflight.mockResolvedValueOnce([{ ...baseAccess, paidPlan }]);
		await expect(assertGenerationAllowed(request)).resolves.toBeUndefined();
		expect(fixture.db.$queryRaw).toHaveBeenCalledTimes(1);
	});
	it("authorizes the exact premium selection from a new pass through real preflight", async () => {
		fixture.db.preflight.mockResolvedValue([{ ...baseAccess, spendableCredits: 0n }]);
		fixture.db.auxiliary.mockResolvedValue([
			{ id: "pass-unit", offerSnapshot: getImagePassOfferSnapshot() },
		]);
		const premium = {
			...request,
			productKey: "image-nano-banana-pro" as const,
			fundingSource: "IMAGE_PASS" as const,
			credits: 25n,
			costMicros: 120_000n,
			input: { ...request.input, skuKey: "nano-banana-pro-4k" as const },
		};
		await expect(assertGenerationAllowed(premium)).resolves.toBeUndefined();
		expect(fixture.db.preflight.mock.calls[0][0].sql).not.toContain("credit_lot");
		const eligibility = fixture.db.auxiliary.mock.calls[0][2];
		expect(eligibility.values).toContain("nano-banana-pro-4k");
		fixture.db.preflight.mockResolvedValueOnce([{ ...baseAccess, creditDebt: 1n }]);
		await expect(assertGenerationAllowed(premium)).rejects.toThrow("CREDIT_DEBT_OUTSTANDING");
		fixture.db.auxiliary.mockResolvedValue([
			{ id: "legacy-unit", offerSnapshot: IMAGE_PASS_LEGACY_OFFER },
		]);
		await expect(assertGenerationAllowed(premium)).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
	});

	it("uses the same request time for subscription, credits, storage and source expiry", async () => {
		fixture.db.preflight.mockImplementationOnce(async () => {
			vi.setSystemTime(new Date(NOW.getTime() + 60_000));
			return [baseAccess];
		});
		await assertGenerationAllowed({
			...request,
			input: {
				...request.input,
				kind: "image-to-image",
				sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
			},
		});
		const query = fixture.db.preflight.mock.calls[0][0];
		expect(query.sql).toContain('s."currentPeriodEnd"');
		expect(query.sql).toContain('s."graceEndsAt"');
		const values = query.values as unknown[];
		expect(values).toContain("owner");
		const times = values.filter(
			(value) => value instanceof Date && value.getTime() !== Date.UTC(2026, 9, 22),
		);
		expect(times.length).toBeGreaterThan(3);
		expect(times.every((time) => time === times[0])).toBe(true);
		expect(times[0]).toEqual(NOW);
		expect(values).toContainEqual(new Date("2026-10-22T00:00:00.000Z"));
	});

	it("uses the effective paid plan for both input entitlement and unlimited storage", async () => {
		fixture.db.preflight.mockResolvedValue([
			{ ...baseAccess, paidPlan, storageUsageBytes: 100n, byteSize: 15n * 1024n * 1024n },
		]);
		await expect(
			assertGenerationAllowed({
				...request,
				input: {
					...request.input,
					kind: "image-to-image",
					sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
				},
			}),
		).resolves.toBeUndefined();
		expect(fixture.db.$queryRaw).toHaveBeenCalledOnce();
	});

	it("does not infer the storage policy from an unrecognized paid plan name", async () => {
		fixture.db.preflight.mockResolvedValue([
			{ ...baseAccess, paidPlan: { metadata: {}, name: "unrecognized" }, storageUsageBytes: 100n },
		]);
		await expect(assertGenerationAllowed(request)).resolves.toBeUndefined();
	});

	it("keeps the finite quota when the effective query excludes expired or refunded subscriptions", async () => {
		fixture.db.preflight.mockResolvedValue([{ ...baseAccess, storageUsageBytes: 100n }]);
		await expect(assertGenerationAllowed(request)).rejects.toThrow("STORAGE_QUOTA_EXCEEDED");
		expect(fixture.db.$queryRaw).toHaveBeenCalledTimes(1);
	});

	it("reads again on the next request after subscription eligibility changes", async () => {
		fixture.db.preflight.mockResolvedValueOnce([
			{ ...baseAccess, paidPlan, storageUsageBytes: 100n },
		]);
		fixture.db.preflight.mockResolvedValue([{ ...baseAccess, storageUsageBytes: 100n }]);
		await expect(assertGenerationAllowed(request)).resolves.toBeUndefined();
		await expect(assertGenerationAllowed(request)).rejects.toThrow("STORAGE_QUOTA_EXCEEDED");
		expect(fixture.db.$queryRaw).toHaveBeenCalledTimes(2);
	});
});
