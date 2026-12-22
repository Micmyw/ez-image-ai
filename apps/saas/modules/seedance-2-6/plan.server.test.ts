import { SEEDANCE_26_VIDEO_KEY, VIDEO_MODEL_CATALOG_VERSION } from "@repo/config/video-models";
import {
	SEEDANCE_26_SUPPLIER_PRICE_VERSION,
	resolveVideoModelPrice,
} from "@repo/config/video-pricing.server";
import { createVideoVisualSafetyProfile } from "@repo/config/video-safety";
import { createVideoTextSafetyProfile } from "@repo/config/video-text-safety";
import { expect, it } from "vitest";

import { seedancePlan } from "./plan.server";
import { estimate, SETTINGS } from "./studio";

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
	SEEDANCE_26_PRICE_ACCEPTED_VERSION: SEEDANCE_26_SUPPLIER_PRICE_VERSION,
	VIDEO_PRICE_BASIS: "fixture-only",
	VIDEO_COST_MODERATION_BASE_MICROS: "10000",
	VIDEO_COST_MODERATION_PER_SECOND_MICROS: "5000",
	VIDEO_COST_RUNTIME_MICROS: "5000",
	VIDEO_COST_STORAGE_MICROS: "5000",
	VIDEO_COST_PAYMENT_FIXED_MICROS: "2000",
	VIDEO_COST_PAYMENT_FEE_BPS: "500",
	VIDEO_COST_NONBILLABLE_FAILURE_BPS: "1000",
};

it("matches all public estimates to account pricing and withholds generation without a ready tariff", () => {
	const plan = seedancePlan(enabled, bindings);
	expect(plan.ready).toBe(true);
	expect(JSON.stringify(plan)).not.toMatch(
		/fixture|micros|example\.test|kie|version|pricingBasis/i,
	);
	for (const patch of [
		{ KIE_API_KEY: "" },
		{ VIDEO_V1_ACCESS: "internal" },
		{ SEEDANCE_26_PRICE_ACCEPTED_VERSION: "" },
		{ VIDEO_COST_RUNTIME_MICROS: "" },
	])
		expect(seedancePlan({ ...enabled, ...patch }, bindings)).toEqual({ ...plan, ready: false });
	expect(seedancePlan(enabled, {}).ready).toBe(false);
	for (const resolution of SETTINGS.resolutions)
		for (const duration of SETTINGS.durations)
			for (const audience of ["standard", "annual"] as const) {
				const selection = {
					productKey: SEEDANCE_26_VIDEO_KEY,
					mode: "text-to-video" as const,
					resolution,
					duration,
					sound: true,
				};
				expect(estimate(plan.rates[resolution]!, duration, audience === "annual")).toBe(
					Number(resolveVideoModelPrice(selection, enabled, { audience }).credits),
				);
			}
});
