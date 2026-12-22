import { EZPIC_PRODUCT_KEYS } from "@repo/config";
import {
	getImagePassOfferSnapshot,
	IMAGE_PASS_THREE_OFFER,
	IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
	IMAGE_PASS_LEGACY_OFFER,
	IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
} from "@repo/config/image-pass";
import { describe, expect, it, vi } from "vitest";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("./generation-preflight", () => ({ readCurrentGenerationPolicy: lookup }));

vi.mock("../../client", () => ({
	getDatabaseClient: () => {
		throw new Error("Unexpected implicit database connection");
	},
}));

import { loadCurrentGenerationAdmission } from "./generation-admission";

function transaction(overrides: string[] = [], planId = "free") {
	lookup.mockReset().mockImplementation(async ({ checkProduct }) => ({
		paidPlan: planId === "free" ? null : { metadata: { planId }, name: planId },
		disabled:
			overrides.includes("media.generation.enabled") ||
			overrides.includes(`media.model.${checkProduct}.enabled`),
		storageUsageBytes: 0n,
		dailyCostMicros: 0n,
	}));
	return {
		$queryRaw: vi.fn(
			async (_query: TemplateStringsArray, ..._values: unknown[]) =>
				[] as Array<{ id: string; offerSnapshot: unknown }>,
		),
	};
}

describe("transaction-current admission", () => {
	it.each(EZPIC_PRODUCT_KEYS)(
		"authorizes shared purchased credits for %s and rechecks revocation",
		async (productKey) => {
			const tx = transaction();
			tx.$queryRaw.mockImplementation(async (query) =>
				query.join("").includes('AS "hasPaidCredits"') ? ([{ hasPaidCredits: true }] as never) : [],
			);
			const input = {
				ownerId: "owner",
				productKey,
				requiresPaidImageAccess: true,
				costMicros: 1000n,
				now: new Date(),
			};
			await expect(loadCurrentGenerationAdmission(input, tx as never)).resolves.toMatchObject({
				paidPlan: null,
			});
			expect(tx.$queryRaw.mock.calls.some(([query]) => query.join("").includes("FOR UPDATE"))).toBe(
				true,
			);
			tx.$queryRaw.mockResolvedValue([]);
			await expect(loadCurrentGenerationAdmission(input, tx as never)).rejects.toThrow(
				"ENTITLEMENT_REQUIRED",
			);
		},
	);
	it("rechecks administrator test access at admission and rejects a revoked grant", async () => {
		const tx = transaction();
		const now = new Date("2026-11-13T15:00:00Z");
		const input = {
			ownerId: "owner",
			productKey: "image-gpt-image-2-6-sunburst",
			skuKey: "gpt-image-2-6-sunburst-1k",
			costMicros: 100_000n,
			now,
		};
		tx.$queryRaw.mockResolvedValue([
			{ now, value: { version: 1, expiresAt: "2026-11-14T15:00:00Z", skuKeys: [input.skuKey] } },
		] as never);
		await expect(loadCurrentGenerationAdmission(input, tx as never)).resolves.toBeDefined();
		await expect(
			loadCurrentGenerationAdmission(
				{ ...input, skuKey: "gpt-image-2-6-sunburst-4k" },
				tx as never,
			),
		).rejects.toThrow("ENTITLEMENT_REQUIRED");
		tx.$queryRaw.mockResolvedValue([]);
		await expect(loadCurrentGenerationAdmission(input, tx as never)).rejects.toThrow(
			"ENTITLEMENT_REQUIRED",
		);
	});
	it.each(["seedream-5-5-1k", "seedream-5-5-1-5k", "seedream-5-5-2k"])(
		"rechecks Seedream 5.5 subscription and its 10 MB input limit for %s",
		async (skuKey) => {
			const input = {
				ownerId: "owner",
				productKey: "image-seedream-5-5",
				skuKey,
				costMicros: 38_700n,
				now: new Date(),
			};
			await expect(loadCurrentGenerationAdmission(input, transaction() as never)).rejects.toThrow(
				"ENTITLEMENT_REQUIRED",
			);
			await expect(
				loadCurrentGenerationAdmission(input, transaction([], "creator") as never),
			).resolves.toMatchObject({ maximumInputBytes: 10_000_000 });
		},
	);
	it.each(["media.generation.enabled", "media.model.image-nano-banana-2-lite.enabled"])(
		"rejects the %s switch changed while Waffo was running",
		async (key) => {
			const tx = transaction([key]);
			await expect(
				loadCurrentGenerationAdmission(
					{
						ownerId: "owner",
						productKey: "image-nano-banana-2-lite",
						costMicros: 10n,
						now: new Date(),
					},
					tx as never,
				),
			).rejects.toThrow("MODEL_DISABLED");
		},
	);
	it.each(
		EZPIC_PRODUCT_KEYS.filter(
			(key) =>
				key !== "image-nano-banana-2-lite" &&
				key !== "image-minimax-h3" &&
				key !== "image-gpt-image-2",
		),
	)("rejects %s without an effective paid subscription", async (productKey) => {
		await expect(
			loadCurrentGenerationAdmission(
				{ ownerId: "owner", productKey, costMicros: 30_000n, now: new Date() },
				transaction() as never,
			),
		).rejects.toThrow("ENTITLEMENT_REQUIRED");
	});
	it.each(["gpt-image-2-1k", "gpt-image-2-2k", "gpt-image-2-4k"])(
		"rechecks GPT Image 2 %s at the credit reservation boundary",
		async (skuKey) => {
			const result = loadCurrentGenerationAdmission(
				{
					ownerId: "owner",
					productKey: "image-gpt-image-2",
					skuKey,
					costMicros: 30_000n,
					now: new Date(),
				},
				transaction() as never,
			);
			if (skuKey === "gpt-image-2-1k")
				await expect(result).resolves.toMatchObject({ maximumInputBytes: 10 * 1024 * 1024 });
			else await expect(result).rejects.toThrow("ENTITLEMENT_REQUIRED");
		},
	);
	it("retains Nano Banana 2 Lite 1K access without an effective paid subscription", async () => {
		await expect(
			loadCurrentGenerationAdmission(
				{
					ownerId: "owner",
					productKey: "image-nano-banana-2-lite",
					skuKey: "nano-banana-2-lite-1k",
					costMicros: 20_000n,
					now: new Date(),
				},
				transaction() as never,
			),
		).resolves.toMatchObject({ maximumInputBytes: expect.any(Number) });
	});
	it.each(["minimax-h3-1k", "minimax-h3-2k", "minimax-h3-4k"])(
		"rechecks H3 tier access for %s inside reservation",
		async (skuKey) => {
			const input = {
				ownerId: "owner",
				productKey: "image-minimax-h3",
				skuKey,
				costMicros: 30_000n,
				now: new Date(),
			};
			const free = loadCurrentGenerationAdmission(input, transaction() as never);
			if (skuKey === "minimax-h3-1k")
				await expect(free).resolves.toMatchObject({ maximumInputBytes: 10 * 1024 * 1024 });
			else await expect(free).rejects.toThrow("ENTITLEMENT_REQUIRED");
			await expect(
				loadCurrentGenerationAdmission(input, transaction([], "creator") as never),
			).resolves.toMatchObject({ maximumInputBytes: 20_000_000 });
		},
	);
	it("rejects a previously quoted H3 premium tier after subscription expiry", async () => {
		const input = {
			ownerId: "owner",
			productKey: "image-minimax-h3",
			skuKey: "minimax-h3-4k",
			costMicros: 30_000n,
			now: new Date(),
		};
		const tx = transaction([], "creator");
		await expect(loadCurrentGenerationAdmission(input, tx as never)).resolves.toBeDefined();
		lookup.mockResolvedValue({
			paidPlan: null,
			disabled: false,
			storageUsageBytes: 0n,
			dailyCostMicros: 0n,
		});
		await expect(loadCurrentGenerationAdmission(input, tx as never)).rejects.toThrow(
			"ENTITLEMENT_REQUIRED",
		);
	});
	it.each(EZPIC_PRODUCT_KEYS)(
		"admits %s with an effective paid subscription",
		async (productKey) => {
			await expect(
				loadCurrentGenerationAdmission(
					{ ownerId: "owner", productKey, costMicros: 30_000n, now: new Date() },
					transaction([], "creator") as never,
				),
			).resolves.toMatchObject({ maximumInputBytes: expect.any(Number) });
		},
	);
	it("does not let historical image passes unlock premium models without a subscription", async () => {
		const tx = transaction();
		tx.$queryRaw.mockResolvedValue([{ id: "legacy-unit", offerSnapshot: IMAGE_PASS_LEGACY_OFFER }]);
		await expect(
			loadCurrentGenerationAdmission(
				{
					ownerId: "owner",
					productKey: "image-nano-banana-pro",
					skuKey: "nano-banana-pro-4k",
					fundingSource: "IMAGE_PASS",
					costMicros: 120_000n,
					now: new Date(),
				},
				tx as never,
			),
		).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
	});
	it("admits a premium 4K product only with a validated subscription-free available pass", async () => {
		const tx = transaction();
		tx.$queryRaw.mockResolvedValue([
			{ id: "new-unit", offerSnapshot: getImagePassOfferSnapshot() },
		]);
		await expect(
			loadCurrentGenerationAdmission(
				{
					ownerId: "owner",
					productKey: "image-nano-banana-pro",
					skuKey: "nano-banana-pro-4k",
					fundingSource: "IMAGE_PASS",
					costMicros: 120_000n,
					now: new Date(),
				},
				tx as never,
			),
		).resolves.toMatchObject({ maximumInputBytes: expect.any(Number) });
		const [parts, ...parameters] = tx.$queryRaw.mock.calls[0] as unknown as [
			TemplateStringsArray,
			...unknown[],
		];
		expect(parts.join("?")).toContain("image_pass_grant");
		const eligibility = parameters[1] as { sql: string; values: unknown[] };
		expect(eligibility.sql).toContain("subscriptionPolicy");
		expect(eligibility.values).toContain("nano-banana-pro-4k");
		expect(eligibility.values.at(-3)).toBe(false);
	});
	it("keeps an allowed historical pass usable with a paid subscription", async () => {
		const tx = transaction([], "creator");
		tx.$queryRaw.mockResolvedValue([{ id: "legacy-unit", offerSnapshot: IMAGE_PASS_LEGACY_OFFER }]);
		await expect(
			loadCurrentGenerationAdmission(
				{
					ownerId: "owner",
					productKey: "image-nano-banana-pro",
					skuKey: "nano-banana-pro-4k",
					fundingSource: "IMAGE_PASS",
					costMicros: 120_000n,
					now: new Date(),
				},
				tx as never,
			),
		).resolves.toMatchObject({ maximumInputBytes: expect.any(Number) });
	});
	it.each(
		["png", "jpeg", "svg", "gif"].flatMap((outputFormat) => [
			{
				outputFormat,
				offerSnapshot: IMAGE_PASS_THREE_OFFER,
				imagePassBenefitPolicy: IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
			},
			{
				outputFormat,
				offerSnapshot: getImagePassOfferSnapshot(),
				imagePassBenefitPolicy: IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
			},
		]),
	)(
		"passes the frozen policy and $outputFormat format for $offerSnapshot.offerVersion to current admission",
		async ({ outputFormat, offerSnapshot, imagePassBenefitPolicy }) => {
			const tx = transaction();
			tx.$queryRaw.mockResolvedValue([{ id: "new-unit", offerSnapshot }]);
			const input = {
				ownerId: "owner",
				productKey: "image-gpt-image-2-6-sunburst",
				skuKey: "gpt-image-2-6-sunburst-1k",
				fundingSource: "IMAGE_PASS" as const,
				costMicros: 460_000n,
				now: new Date(),
				outputFormat,
			};
			await expect(loadCurrentGenerationAdmission(input, tx as never)).rejects.toThrow(
				"IMAGE_PASS_SELECTION_INVALID",
			);
			await expect(
				loadCurrentGenerationAdmission({ ...input, imagePassBenefitPolicy }, tx as never),
			).resolves.toMatchObject({ maximumInputBytes: expect.any(Number) });
		},
	);
	it("derives the tighter product size limit without limiting unfinished task counts", async () => {
		const tx = transaction([], "studio");
		const admission = await loadCurrentGenerationAdmission(
			{ ownerId: "owner", productKey: "image-nano-banana", costMicros: 10n, now: new Date() },
			tx as never,
		);
		expect(admission.maximumInputBytes).toBe(10_000_000);
		expect(admission).not.toHaveProperty("maximumConcurrentJobs");
		expect(lookup).toHaveBeenCalledTimes(1);
	});
});
