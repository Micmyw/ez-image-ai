import { MAGI_MODEL_CONTRACT_VERSION, MAGI_VIDEO_KEY } from "@repo/config/video-models";
import {
	MAGI_SUPPLIER_PRICE_VERSION,
	VIDEO_RETAIL_PRICE_VERSION,
	resolveVideoModelPrice,
} from "@repo/config/video-pricing.server";
import { createVideoVisualSafetyProfile } from "@repo/config/video-safety";
import { createVideoTextSafetyProfile } from "@repo/config/video-text-safety";
import { describe, expect, it } from "vitest";

import { magiStudioPlan } from "./plan.server";
import { DURATIONS, SEEDANCE_KEY, STUDIO_MODELS } from "./studio";

const bindings = { workflow: true, r2: true, hyperdrive: true, uploadCors: true };
const enabled = {
	MEDIA_GENERATION_ENABLED: "true",
	VIDEO_V1_ENABLED: "true",
	VIDEO_V1_ACCESS: "authenticated",
	SAND_API_KEY: "fixture-only",
	SAND_MODEL_CONTRACT_VERSION: MAGI_MODEL_CONTRACT_VERSION,
	SAND_OUTPUT_ALLOWED_HOSTS: "delivery.example.test",
	SAND_PRICE_ACCEPTED_VERSION: MAGI_SUPPLIER_PRICE_VERSION,
	SAND_PRICE_BASIS: "fixture-basis",
	NEXT_PUBLIC_SAAS_URL: "https://video.example.test",
	VIDEO_V1_CALLBACK_BASE_URL: "https://video.example.test",
	VIDEO_V1_TEXT_SAFETY_ADAPTER: "waffo",
	VIDEO_V1_VIDEO_SAFETY_ADAPTER: "seeapi",
	VIDEO_V1_IMAGE_SAFETY_ADAPTER: "seeapi",
	VIDEO_SEEAPI_CALLBACK_SECRET: "local-video-seeapi-callback-secret-20261004",
	SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({
		whkey_test: "whsec_local_test_signing_secret_20261004",
	}),
	WAFFO_MERCHANT_ID: "fixture-only",
	WAFFO_PRIVATE_KEY: "fixture-only",
	SEEAPI_API_KEY: "fixture-only",
	VIDEO_RETAIL_PRICE_ACCEPTED_VERSION: VIDEO_RETAIL_PRICE_VERSION,
	VIDEO_COST_VISUAL_POLICY_VERSION: createVideoVisualSafetyProfile("seeapi", 5).policyVersion,
	VIDEO_COST_TEXT_RULE_VERSION: createVideoTextSafetyProfile().ruleVersion,
	VIDEO_COST_MODERATION_BASE_MICROS: "10000",
	VIDEO_COST_MODERATION_PER_SECOND_MICROS: "5000",
	VIDEO_COST_RUNTIME_MICROS: "50000",
	VIDEO_COST_STORAGE_MICROS: "5000",
	VIDEO_COST_PAYMENT_FIXED_MICROS: "2000",
	VIDEO_COST_PAYMENT_FEE_BPS: "500",
	VIDEO_COST_NONBILLABLE_FAILURE_BPS: "1000",
};

describe("MAGI-2 public cost preview", () => {
	it("lets visitors compare all durations without enabling an unconfigured model", () => {
		const plan = magiStudioPlan({}, {});
		expect(Object.keys(plan)).toEqual(STUDIO_MODELS);
		for (const model of STUDIO_MODELS) {
			expect(plan[model].ready).toBe(false);
			expect(Object.keys(plan[model].estimates).map(Number)).toEqual(DURATIONS);
			for (const { standard, annual } of Object.values(plan[model].estimates)) {
				expect(standard).toMatch(/^[1-9]\d*$/);
				expect(annual).toMatch(/^[1-9]\d*$/);
				expect(BigInt(annual)).toBeLessThanOrEqual(BigInt(standard));
			}
		}
		expect(plan[MAGI_VIDEO_KEY].estimates).toMatchObject({
			4: { standard: "54", annual: "54" },
			5: { standard: "65", annual: "64" },
			8: { standard: "98", annual: "94" },
			15: { standard: "175", annual: "164" },
			30: { standard: "340", annual: "314" },
		});
		expect(plan[SEEDANCE_KEY].estimates[8]?.standard).toBe("3887");
	});

	it("uses configured standard credits without disclosing provider or pricing evidence", () => {
		const plan = magiStudioPlan(enabled, bindings);
		expect(plan[MAGI_VIDEO_KEY].ready).toBe(true);
		expect(plan[MAGI_VIDEO_KEY].estimates).toEqual(
			magiStudioPlan({}, {})[MAGI_VIDEO_KEY].estimates,
		);
		expect(plan[SEEDANCE_KEY].ready).toBe(false);
		expect(JSON.stringify(plan)).not.toMatch(/fixture|example\.test|sand-|priceBasis|micros/i);
		for (const duration of DURATIONS) {
			const price = resolveVideoModelPrice(
				{
					productKey: MAGI_VIDEO_KEY,
					mode: "image-to-video",
					resolution: "1080p",
					duration,
					sound: false,
				},
				enabled,
			);
			expect(plan[MAGI_VIDEO_KEY].estimates[duration]).toEqual({
				standard: price.credits.toString(),
				annual: price.pricingDetails.retail?.display.annualCredits,
			});
		}
	});

	it("never treats a display estimate as authority to open generation", () => {
		for (const change of [
			{ VIDEO_V1_ACCESS: "internal" },
			{ SAND_PRICE_BASIS: "" },
			{ SAND_API_KEY: "" },
			{ SAND_OUTPUT_ALLOWED_HOSTS: "*" },
			{ VIDEO_COST_STORAGE_MICROS: "" },
		]) {
			const model = magiStudioPlan({ ...enabled, ...change }, bindings)[MAGI_VIDEO_KEY];
			expect(model.ready).toBe(false);
			expect(model.estimates[8]).toBeTruthy();
		}
		expect(magiStudioPlan(enabled, {})[MAGI_VIDEO_KEY].ready).toBe(false);
	});
});
