import { HAPPYWAN_VIDEO_KEYS, VIDEO_MODEL_CATALOG_VERSION } from "@repo/config/video-models";
import {
	HAPPYWAN_SUPPLIER_PRICE_VERSION,
	resolveHappyWanRetailCredits,
	resolveVideoModelPrice,
} from "@repo/config/video-pricing.server";
import { createVideoVisualSafetyProfile } from "@repo/config/video-safety";
import { createVideoTextSafetyProfile } from "@repo/config/video-text-safety";
import { describe, expect, it } from "vitest";

import { happyWanPlan } from "./plan.server";
import { estimate, PRIME, SETTINGS, STANDARD, studioTool } from "./studio";

const bindings = { workflow: true, hyperdrive: true, uploadCors: true, r2: true };
const enabled = {
	VIDEO_V1_ACCESS: "authenticated",
	MEDIA_GENERATION_ENABLED: "true",
	VIDEO_V1_ENABLED: "true",
	VIDEO_MODEL_CONTRACT_VERSION: VIDEO_MODEL_CATALOG_VERSION,
	KIE_API_KEY: "fixture-only",
	KIE_WEBHOOK_SECRET: "fixture-only",
	VIDEO_V1_OUTPUT_ALLOWED_HOSTS: "output.example.test",
	NEXT_PUBLIC_SAAS_URL: "https://video.example.test",
	VIDEO_V1_TEXT_SAFETY_ADAPTER: "waffo",
	VIDEO_V1_VIDEO_SAFETY_ADAPTER: "seeapi",
	VIDEO_V1_IMAGE_SAFETY_ADAPTER: "seeapi",
	WAFFO_MERCHANT_ID: "fixture-only",
	WAFFO_PRIVATE_KEY: "fixture-only",
	SEEAPI_API_KEY: "fixture-only",
	VIDEO_SEEAPI_CALLBACK_SECRET: "local-video-seeapi-callback-secret-20261004",
	SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({
		whkey_test: "whsec_local_test_signing_secret_20261004",
	}),
	VIDEO_COST_VISUAL_POLICY_VERSION: createVideoVisualSafetyProfile("seeapi", 5).policyVersion,
	VIDEO_COST_TEXT_RULE_VERSION: createVideoTextSafetyProfile().ruleVersion,
	HAPPYWAN_PRICE_ACCEPTED_VERSION: HAPPYWAN_SUPPLIER_PRICE_VERSION,
	VIDEO_PRICE_BASIS: "fixture-only",
	VIDEO_COST_MODERATION_BASE_MICROS: "10000",
	VIDEO_COST_MODERATION_PER_SECOND_MICROS: "5000",
	VIDEO_COST_RUNTIME_MICROS: "5000",
	VIDEO_COST_STORAGE_MICROS: "5000",
	VIDEO_COST_PAYMENT_FIXED_MICROS: "2000",
	VIDEO_COST_PAYMENT_FEE_BPS: "500",
	VIDEO_COST_NONBILLABLE_FAILURE_BPS: "1000",
};

describe("HappyWan studio", () => {
	it("offers the same public estimates with or without access, never an unapproved generation", () => {
		const plan = happyWanPlan(enabled, bindings);
		expect(JSON.stringify(plan)).not.toMatch(
			/fixture|micros|example\.test|kie|version|pricingBasis/i,
		);
		for (const key of HAPPYWAN_VIDEO_KEYS) {
			expect(plan[key].ready).toBe(true);
			for (const env of [
				{},
				{ ...enabled, HAPPYWAN_PRICE_ACCEPTED_VERSION: "" },
				{ ...enabled, VIDEO_V1_ACCESS: "internal" },
				{ ...enabled, KIE_API_KEY: "" },
				{ ...enabled, VIDEO_COST_STORAGE_MICROS: "" },
			])
				expect(happyWanPlan(env, bindings)[key]).toEqual({ ...plan[key], ready: false });
			expect(happyWanPlan(enabled, {})[key].ready).toBe(false);
			for (const resolution of SETTINGS.resolutions)
				for (const duration of SETTINGS.durations) {
					const rate = plan[key].rates[resolution]!;
					const request = {
						productKey: key,
						resolution,
						duration,
						mode: "text-to-video",
						sound: true,
					} as const;
					const prices = resolveHappyWanRetailCredits(request);
					expect(estimate(rate, duration)).toBe(Number(prices.standardCredits));
					expect(estimate(rate, duration, true)).toBe(Number(prices.annualCredits));
					expect(resolveVideoModelPrice(request, enabled).credits).toBe(prices.standardCredits);
				}
		}
		expect(estimate(plan[STANDARD].rates["720p"]!, 5)).toBe(82);
		expect(estimate(plan[PRIME].rates["720p"]!, 5)).toBe(110);
	});
	it("restores only supported HappyWan drafts, including an unbound opening image", () => {
		const { initialDraft, accepts } = studioTool;
		expect(accepts(initialDraft)).toBe(true);
		expect(
			accepts({
				...initialDraft,
				productKey: PRIME,
				mode: "image-to-video",
				aspectRatio: "adaptive",
			}),
		).toBe(true);
		expect(accepts({ ...initialDraft, productKey: "video-magi-2", resolution: "1080p" })).toBe(
			false,
		);
		expect(accepts({ ...initialDraft, duration: 31 })).toBe(false);
	});
});
