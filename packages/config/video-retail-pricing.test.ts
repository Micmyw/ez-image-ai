import { describe, expect, it } from "vitest";

import approved from "./fixtures/video-retail-approved-2026-10-08.json";
import {
	getVideoModelOptions,
	isHappyWanVideo,
	MAGI_VIDEO_KEY,
	SEEDANCE_26_VIDEO_KEY,
	VIDEO_MODEL_CATALOG,
} from "./video-models";
import {
	calculateVideoRetailPrice,
	HAPPYWAN_RETAIL_PRICE_VERSION,
	SEEDANCE_26_RETAIL_PRICE_VERSION,
	SEEDANCE_26_SUPPLIER_PRICE_VERSION,
	resolveSeedance26RetailCredits,
	HAPPYWAN_SUPPLIER_PRICE_VERSION,
	needsVideoRetailEligibility,
	resolveHappyWanRetailCredits,
	MAGI_RETAIL_PRICE_VERSION,
	MAGI_SUPPLIER_PRICE_VERSION,
	readVideoRetailDisplay,
	resolveVideoModelPrice,
	resolveVideoRetailTarget,
	videoPaidCreditFloorMicros,
	VIDEO_RETAIL_PRICE_VERSION,
	VIDEO_SUPPLIER_PRICE_VERSION,
} from "./video-pricing.server";
import { createVideoVisualSafetyProfile } from "./video-safety";
import { applyVideoSharedFunding } from "./video-shared-funding";
import { createVideoTextSafetyProfile } from "./video-text-safety";

const environment = {
	VIDEO_PRICE_ACCEPTED_VERSION: VIDEO_SUPPLIER_PRICE_VERSION,
	VIDEO_RETAIL_PRICE_ACCEPTED_VERSION: "video-retail-2026-10-08.1",
	VIDEO_PRICE_BASIS: "APPROVED_RETAIL_MATRIX_HISTORICAL_COST_FIXTURE",
	VIDEO_PRICE_VALID_UNTIL: "none",
	VIDEO_COST_VISUAL_POLICY_VERSION: createVideoVisualSafetyProfile("seeapi", 5).policyVersion,
	VIDEO_COST_TEXT_RULE_VERSION: createVideoTextSafetyProfile().ruleVersion,
	VIDEO_V1_VIDEO_SAFETY_ADAPTER: "seeapi",
	VIDEO_COST_MODERATION_BASE_MICROS: "5100",
	VIDEO_COST_MODERATION_PER_SECOND_MICROS: "200",
	VIDEO_COST_RUNTIME_MICROS: "100000",
	VIDEO_COST_STORAGE_MICROS: "10000",
	VIDEO_COST_PAYMENT_FIXED_MICROS: "0",
	VIDEO_COST_PAYMENT_FEE_BPS: "654",
	VIDEO_COST_NONBILLABLE_FAILURE_BPS: "1000",
};

describe("approved family video retail and annual upgrade prices", () => {
	it("keeps approved shared-credit debits independent of lower annual receipts without claiming paid revenue", () => {
		expect(videoPaidCreditFloorMicros()).toBe(13_166n);
		const row = approved.rows[0]!;
		const price = resolveVideoModelPrice(
			row.selection as Parameters<typeof resolveVideoModelPrice>[0],
			environment,
		);
		expect(price.credits.toString()).toBe(row.standardCredits);
		expect(price.pricingDetails).toMatchObject({ creditFloorMicros: "21944" });
		const shared = applyVideoSharedFunding(price);
		expect(shared.credits).toBe(price.credits);
		expect(shared.pricingVersion).toBe(price.pricingVersion);
		expect(shared.paidFundingPolicy).toBeUndefined();
		expect(shared.pricingDetails.paidRevenueQualified).toBe(false);
		expect(shared.pricingDetails.retailReference).toMatchObject({ creditFloorMicros: "21944" });
		for (const key of [
			"creditFloorMicros",
			"minimumGrossRevenueMicros",
			"paymentFeeMicros",
			"completeCostMicros",
			"profitMicros",
			"markupBps",
		]) {
			expect(shared.pricingDetails).not.toHaveProperty(key);
		}
	});

	it("reproduces every approved price from actual supplier units and complete costs", () => {
		expect(approved.rows).toHaveLength(1188);
		expect(VIDEO_RETAIL_PRICE_VERSION).toBe(environment.VIDEO_RETAIL_PRICE_ACCEPTED_VERSION);
		for (const { selection, standardCredits, annualCredits } of approved.rows) {
			const request = selection as Parameters<typeof resolveVideoModelPrice>[0];
			const standard = resolveVideoModelPrice(request, environment);
			const annual = resolveVideoModelPrice(request, environment, { audience: "annual" });
			expect(standard.credits.toString(), JSON.stringify(request)).toBe(standardCredits);
			expect(annual.credits.toString(), JSON.stringify(request)).toBe(annualCredits);
			expect(annual.credits).toBeLessThanOrEqual(standard.credits);
			expect(annual.pricingVersion).not.toBe(standard.pricingVersion);
			expect(annual.pricingDetails.retail?.display).toMatchObject({
				standardCredits,
				annualCredits,
				credits: annualCredits,
				audience: "annual",
				savedCredits: (BigInt(standardCredits) - BigInt(annualCredits)).toString(),
			});
		}
	});
	it("prices every independently approved MAGI-2 duration, mode and sound choice", () => {
		const approvedSand = {
			...environment,
			SAND_PRICE_ACCEPTED_VERSION: MAGI_SUPPLIER_PRICE_VERSION,
			SAND_PRICE_BASIS: "LOCAL_TEST_ONLY",
		};
		for (const mode of ["text-to-video", "image-to-video"] as const) {
			const options = getVideoModelOptions(MAGI_VIDEO_KEY, mode).filter(
				(value) => value.aspectRatio === "16:9",
			);
			expect(options).toHaveLength(54);
			for (const option of options) {
				const selection = { ...option, mode, productKey: MAGI_VIDEO_KEY };
				expect(() => resolveVideoModelPrice(selection, environment)).toThrow(
					"VIDEO_PRICE_NOT_APPROVED",
				);
				const price = resolveVideoModelPrice(selection, approvedSand);
				const annual = resolveVideoModelPrice(selection, approvedSand, { audience: "annual" });
				expect(price.providerCostMicros).toBe(BigInt(option.duration) * 80_000n);
				const seconds = BigInt(option.duration - 4);
				expect(price.credits).toBe(54n + 11n * seconds);
				expect(annual.credits).toBe(54n + 10n * seconds);
				for (const [audience, quote] of [
					["standard", price],
					["annual", annual],
				] as const) {
					expect(quote.pricingVersion).toBe(
						[MAGI_SUPPLIER_PRICE_VERSION, MAGI_RETAIL_PRICE_VERSION, audience].join("/"),
					);
					expect(readVideoRetailDisplay(quote.pricingDetails)).toEqual({
						policyVersion: MAGI_RETAIL_PRICE_VERSION,
						audience,
						credits: quote.credits.toString(),
						standardCredits: price.credits.toString(),
						annualCredits: annual.credits.toString(),
						savedCredits: (price.credits - quote.credits).toString(),
						annualSavingsCredits: seconds.toString(),
					});
					expect(
						readVideoRetailDisplay(quote.pricingDetails, VIDEO_RETAIL_PRICE_VERSION),
					).toBeNull();
				}
			}
		}
	});
	it("keeps MAGI-2 rates fixed without a Kie retail approval and recalculates cost references", () => {
		const env = {
			...environment,
			VIDEO_RETAIL_PRICE_ACCEPTED_VERSION: undefined,
			VIDEO_PRICE_ACCEPTED_VERSION: undefined,
			SAND_PRICE_ACCEPTED_VERSION: MAGI_SUPPLIER_PRICE_VERSION,
			SAND_PRICE_BASIS: "LOCAL_TEST_ONLY",
			VIDEO_COST_PAYMENT_FIXED_MICROS: "2000",
		};
		const selection = {
			productKey: MAGI_VIDEO_KEY,
			mode: "text-to-video" as const,
			sound: true,
			resolution: "1080p",
			duration: 30,
		};
		const annual = applyVideoSharedFunding(
			resolveVideoModelPrice(selection, env, { audience: "annual" }),
		);
		expect(annual.credits).toBe(314n);
		expect(annual.providerCostMicros).toBe(2_400_000n);
		expect(annual.moderationCostMicros).toBe(11_100n);
		const gross = 314n * 21_944n;
		const fee = (gross * 654n + 9999n) / 10000n + 2000n;
		const cost = 2_801_223n + fee;
		expect(annual.pricingDetails).toMatchObject({
			paidRevenueQualified: false,
			funding: { mode: "shared-media-credits-v1" },
			retail: {
				version: MAGI_RETAIL_PRICE_VERSION,
				display: { standardCredits: "340", annualCredits: "314" },
			},
			retailReference: {
				minimumGrossRevenueMicros: gross.toString(),
				paymentFeeMicros: fee.toString(),
				completeCostMicros: cost.toString(),
				profitMicros: (gross - cost).toString(),
				markupBps: (((gross - cost) * 10_000n) / cost).toString(),
			},
		});
		expect(annual.pricingDetails.costPolicy).not.toHaveProperty("markupBps");
		expect(annual.pricingDetails.retail).not.toHaveProperty("standardMarkupBps");
		expect(() =>
			resolveVideoModelPrice(selection, { ...env, VIDEO_COST_PAYMENT_FEE_BPS: "10000" }),
		).toThrow("VIDEO_PRICE_INVALID");
		expect(() =>
			resolveVideoModelPrice(selection, { ...env, VIDEO_RETAIL_PRICE_ACCEPTED_VERSION: "unknown" }),
		).toThrow("VIDEO_RETAIL_PRICE_NOT_APPROVED");
		for (const invalid of [
			{ duration: 3 },
			{ duration: 31 },
			{ duration: 4.5 },
			{ resolution: "720p" },
			{ veoTier: "lite" as const },
		]) {
			expect(() => resolveVideoModelPrice({ ...selection, ...invalid }, env)).toThrow(
				"VIDEO_MODEL_PRICE_UNAVAILABLE",
			);
		}
	});
	it.each([
		[SEEDANCE_26_VIDEO_KEY, "720p", 332500n, 179, 47, 42],
		[SEEDANCE_26_VIDEO_KEY, "1080p", 837500n, 428, 115, 104],
		[SEEDANCE_26_VIDEO_KEY, "4k", 1335000n, 673, 182, 165],
		["video-happywan", "480p", 50000n, 27, 8, 7],
		["video-happywan", "720p", 100000n, 40, 14, 13],
		["video-happywan", "1080p", 200000n, 65, 28, 25],
		["video-happywan-prime", "480p", 68000n, 32, 10, 9],
		["video-happywan-prime", "720p", 140000n, 50, 20, 18],
		["video-happywan-prime", "1080p", 280000n, 84, 39, 35],
	] as const)(
		"prices %s at %s by the second across both modes and sound choices",
		(productKey, resolution, micros, base, standard, annual) => {
			const seedance = productKey === SEEDANCE_26_VIDEO_KEY;
			const seconds = seedance ? 4 : 2;
			const supplierVersion = seedance
				? SEEDANCE_26_SUPPLIER_PRICE_VERSION
				: HAPPYWAN_SUPPLIER_PRICE_VERSION;
			const retailVersion = seedance
				? SEEDANCE_26_RETAIL_PRICE_VERSION
				: HAPPYWAN_RETAIL_PRICE_VERSION;
			const env = {
				...environment,
				VIDEO_RETAIL_PRICE_ACCEPTED_VERSION: undefined,
				[seedance ? "SEEDANCE_26_PRICE_ACCEPTED_VERSION" : "HAPPYWAN_PRICE_ACCEPTED_VERSION"]:
					supplierVersion,
			};
			expect(needsVideoRetailEligibility(env)).toBe(true);
			expect(needsVideoRetailEligibility(env, productKey)).toBe(true);
			expect(needsVideoRetailEligibility(env, "video-seedance-2-mini")).toBe(false);
			const selection = {
				productKey,
				resolution,
				duration: 5,
				mode: "text-to-video" as const,
				sound: true,
			};
			expect(() => resolveVideoModelPrice(selection, environment)).toThrow(
				"VIDEO_PRICE_NOT_APPROVED",
			);
			expect(() =>
				resolveVideoModelPrice(selection, { ...env, VIDEO_COST_RUNTIME_MICROS: "100000000" }),
			).toThrow("VIDEO_PROFIT_FLOOR_NOT_MET");
			for (const mode of ["text-to-video", "image-to-video"] as const) {
				const options = getVideoModelOptions(productKey, mode).filter(
					(option) => option.resolution === resolution && option.aspectRatio === "16:9",
				);
				expect(options).toHaveLength(seedance ? 54 : 58);
				for (const option of options) {
					const request = { ...option, productKey, mode };
					const estimate = seedance
						? resolveSeedance26RetailCredits(request)
						: resolveHappyWanRetailCredits(request);
					const standardCredits = BigInt(base + (option.duration - seconds) * standard);
					const annualCredits = BigInt(base + (option.duration - seconds) * annual);
					expect(estimate).toMatchObject({ standardCredits, annualCredits });
					for (const audience of ["standard", "annual"] as const) {
						const price = resolveVideoModelPrice(request, env, { audience });
						expect(price.providerCostMicros).toBe(micros * BigInt(option.duration));
						expect(price.credits).toBe(audience === "annual" ? annualCredits : standardCredits);
						expect(price.pricingVersion).toBe([supplierVersion, retailVersion, audience].join("/"));
						expect(readVideoRetailDisplay(price.pricingDetails)).toMatchObject({
							standardCredits: standardCredits.toString(),
							annualCredits: annualCredits.toString(),
							audience,
						});
					}
				}
			}
		},
	);
	it("covers the October Kie price catalogue without aspect-ratio duplicates", () => {
		const actual = new Set(
			VIDEO_MODEL_CATALOG.filter(
				(model) =>
					model.productKey !== MAGI_VIDEO_KEY &&
					model.productKey !== SEEDANCE_26_VIDEO_KEY &&
					!isHappyWanVideo(model.productKey),
			).flatMap((model) =>
				model.modes.flatMap((mode) =>
					getVideoModelOptions(model.productKey, mode).map((option) =>
						JSON.stringify([
							model.productKey,
							mode,
							option.duration,
							option.resolution,
							option.sound,
							option.veoTier ?? "",
						]),
					),
				),
			),
		);
		const expected = new Set(
			approved.rows.map(({ selection: s }) =>
				JSON.stringify([
					s.productKey,
					s.mode,
					s.duration,
					s.resolution,
					s.sound,
					"veoTier" in s ? s.veoTier : "",
				]),
			),
		);
		expect(actual).toEqual(expected);
	});
	it("uses fixed family anchors, actual seconds, one mode upgrade, then cap-before-half", () => {
		const base = {
			productKey: "video-seedance-2",
			mode: "text-to-video" as const,
			duration: 15,
			resolution: "4k",
			sound: false,
		};
		expect(resolveVideoRetailTarget(base)).toMatchObject({
			baselineProductKey: "video-seedance-2-mini",
			extraSeconds: 11,
			resolutionSteps: 3,
			nonBaseMode: true,
			rawMarkupBps: 117500n,
			standardMarkupBps: 100000n,
			annualMarkupBps: 55500n,
		});
		for (const veoTier of ["fast", "quality"] as const)
			expect(
				resolveVideoRetailTarget({
					...base,
					productKey: "video-veo-3-1",
					duration: 8,
					resolution: "720p",
					sound: true,
					veoTier,
				}),
			).toMatchObject({
				extraSeconds: 4,
				nonBaseMode: true,
				standardMarkupBps: 47000n,
				annualMarkupBps: 29000n,
			});
		expect(
			resolveVideoRetailTarget({
				...base,
				productKey: "video-kling-3",
				duration: 5,
				resolution: "1080p",
			}),
		).toMatchObject({
			extraSeconds: 2,
			resolutionSteps: 1,
			nonBaseMode: false,
			standardMarkupBps: 34000n,
		});
	});
	it("keeps legacy approvals available and rejects unknown new approval versions", () => {
		const request = {
			productKey: "video-seedance-2-mini",
			mode: "text-to-video" as const,
			duration: 5,
			resolution: "720p",
			sound: false,
		};
		const old = resolveVideoModelPrice(request, {
			...environment,
			VIDEO_RETAIL_PRICE_ACCEPTED_VERSION: undefined,
		});
		expect(old.credits).toBe(40n);
		expect(old.pricingVersion).toBe(VIDEO_SUPPLIER_PRICE_VERSION);
		expect(old.pricingDetails.retail).toBeUndefined();
		expect(() =>
			resolveVideoModelPrice(request, {
				...environment,
				VIDEO_RETAIL_PRICE_ACCEPTED_VERSION: "unknown",
			}),
		).toThrow("VIDEO_RETAIL_PRICE_NOT_APPROVED");
	});
	it("retains the payment-dependent finite-solution guard at the ordinary cap", () => {
		const policy = {
			moderationBaseMicros: 5100n,
			moderationPerSecondMicros: 200n,
			audioModerationPerSecondMicros: 0n,
			runtimeMicros: 100000n,
			storageMicros: 10000n,
			paymentFixedAllocationMicros: 0n,
			paymentFeeBps: 910n,
			nonBillableFailureBps: 1000n,
			markupBps: 100000n,
		};
		expect(() =>
			calculateVideoRetailPrice({ providerCostMicros: 75000n, duration: 4, sound: true, policy }),
		).toThrow("VIDEO_PRICE_INVALID");
	});
});
