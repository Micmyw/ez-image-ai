import {
	VIDEO_MODEL_CATALOG_VERSION,
	HAPPYWAN_VIDEO_KEYS,
	MAGI_VIDEO_KEY,
	MAGI_MODEL_CONTRACT_VERSION,
} from "@repo/config/video-models";
import {
	VIDEO_SUPPLIER_PRICE_VERSION,
	HAPPYWAN_SUPPLIER_PRICE_VERSION,
	SEEDANCE_26_SUPPLIER_PRICE_VERSION,
	MAGI_RETAIL_PRICE_VERSION,
	MAGI_SUPPLIER_PRICE_VERSION,
} from "@repo/config/video-pricing.server";
import { createVideoVisualSafetyProfile } from "@repo/config/video-safety";
import { createVideoTextSafetyProfile } from "@repo/config/video-text-safety";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildVideoCatalogModels, hasAvailableVideoModel } from "./catalog";

// Placeholder configuration tests gate behavior and arithmetic only. No provider is contacted.
const environment = {
	VIDEO_V1_ENABLED: "true",
	MEDIA_GENERATION_ENABLED: "true",
	KIE_API_KEY: "fixture-only",
	KIE_WEBHOOK_SECRET: "fixture-only",
	NEXT_PUBLIC_SAAS_URL: "https://video.example.test",
	VIDEO_V1_CALLBACK_BASE_URL: "https://video.example.test",
	VIDEO_V1_MODERATION_CALLBACK_CONFIGURED: "true",
	VIDEO_V1_MODERATION_WEBHOOK_SECRET: "casec_fixture-only",
	VIDEO_MODEL_CONTRACT_VERSION: VIDEO_MODEL_CATALOG_VERSION,
	VIDEO_V1_TEXT_SAFETY_ADAPTER: "waffo",
	VIDEO_V1_VIDEO_SAFETY_ADAPTER: "seeapi",
	VIDEO_COST_VISUAL_POLICY_VERSION: createVideoVisualSafetyProfile("seeapi", 5).policyVersion,
	VIDEO_COST_TEXT_RULE_VERSION: createVideoTextSafetyProfile().ruleVersion,
	VIDEO_V1_IMAGE_SAFETY_ADAPTER: "seeapi",
	SEEAPI_API_KEY: "fixture-only",
	SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({
		whkey_test: "whsec_local_test_signing_secret_20261004",
	}),
	VIDEO_SEEAPI_CALLBACK_SECRET: "local-video-seeapi-callback-secret-20261004",
	WAFFO_MERCHANT_ID: "fixture-only",
	WAFFO_PRIVATE_KEY: "fixture-only",
	VIDEO_V1_PROVIDER_CONCURRENCY: "5",
	VIDEO_V1_OUTPUT_ALLOWED_HOSTS: "cdn.example.test",
	VIDEO_PRICE_ACCEPTED_VERSION: VIDEO_SUPPLIER_PRICE_VERSION,
	VIDEO_PRICE_BASIS: "HYPOTHETICAL_TEST_ONLY_COSTS",
	VIDEO_PRICE_VALID_UNTIL: "none",
	VIDEO_COST_MODERATION_BASE_MICROS: "10000",
	VIDEO_COST_MODERATION_PER_SECOND_MICROS: "5000",
	VIDEO_COST_RUNTIME_MICROS: "5000",
	VIDEO_COST_STORAGE_MICROS: "5000",
	VIDEO_COST_PAYMENT_FIXED_MICROS: "2000",
	VIDEO_COST_PAYMENT_FEE_BPS: "500",
	VIDEO_COST_NONBILLABLE_FAILURE_BPS: "1000",
};
const bindings = { workflow: true, r2: true, hyperdrive: true, uploadCors: true };

describe("lightweight video navigation availability", () => {
	it("isolates native MAGI availability, pricing and server-only configuration from Kie", () => {
		const native = {
			...environment,
			KIE_API_KEY: undefined,
			KIE_WEBHOOK_SECRET: undefined,
			VIDEO_V1_OUTPUT_ALLOWED_HOSTS: undefined,
			VIDEO_PRICE_ACCEPTED_VERSION: undefined,
			SAND_API_KEY: "private-test-only",
			SAND_OUTPUT_ALLOWED_HOSTS: "output.example.test",
			SAND_MODEL_CONTRACT_VERSION: MAGI_MODEL_CONTRACT_VERSION,
			SAND_PRICE_ACCEPTED_VERSION: MAGI_SUPPLIER_PRICE_VERSION,
			SAND_PRICE_BASIS: "private-test-price",
		};
		const available = buildVideoCatalogModels(native, bindings, true, new Set());
		expect(available.filter((model) => model.available).map((model) => model.productKey)).toEqual([
			MAGI_VIDEO_KEY,
		]);
		expect(JSON.stringify(available)).not.toMatch(/private-test|output.example|sand-realtime/);
		const annual = buildVideoCatalogModels(native, bindings, true, new Set(), {
			audience: "annual",
		});
		for (const [models, audience, credits] of [
			[available, "standard", "340"],
			[annual, "annual", "314"],
		] as const) {
			const magi = models.find((model) => model.productKey === MAGI_VIDEO_KEY)!;
			const options = magi.options.filter((option) => option.duration === 30);
			expect(options).toHaveLength(4);
			for (const option of options) {
				expect(option).toMatchObject({
					available: true,
					credits,
					pricing: {
						policyVersion: MAGI_RETAIL_PRICE_VERSION,
						audience,
						credits,
						standardCredits: "340",
						annualCredits: "314",
						annualSavingsCredits: "26",
					},
				});
			}
		}
		expect(hasAvailableVideoModel(native, bindings, true, new Set())).toBe(true);
		for (const key of [
			"SAND_API_KEY",
			"SAND_OUTPUT_ALLOWED_HOSTS",
			"SAND_MODEL_CONTRACT_VERSION",
			"SAND_PRICE_ACCEPTED_VERSION",
			"SAND_PRICE_BASIS",
			"SEEAPI_API_KEY",
			"WAFFO_PRIVATE_KEY",
		])
			expect(
				hasAvailableVideoModel({ ...native, [key]: undefined }, bindings, true, new Set()),
				key,
			).toBe(false);
		expect(
			hasAvailableVideoModel(native, bindings, true, new Set(["media.model.video-magi-2.enabled"])),
		).toBe(false);
		expect(
			buildVideoCatalogModels(environment, bindings, true, new Set()).find(
				(model) => model.productKey === MAGI_VIDEO_KEY,
			)?.available,
		).toBe(false);
	});
	it("excludes retired Seedance 1.5 Pro from new catalog availability and navigation", () => {
		const models = buildVideoCatalogModels(environment, bindings, true, new Set());
		const retired = models.find((entry) => entry.productKey === "video-seedance-1-5-pro")!;
		expect(retired).toMatchObject({
			available: false,
			options: [],
			reasons: ["VIDEO_MODEL_RETIRED"],
		});
		const onlyRetiredEnabled = new Set(
			models
				.filter((entry) => entry.productKey !== retired.productKey)
				.map((entry) => `media.model.${entry.productKey}.enabled`),
		);
		expect(hasAvailableVideoModel(environment, bindings, true, onlyRetiredEnabled)).toBe(false);
	});
	it.each([
		{ name: "approved", overrides: {}, access: true, disabled: [] },
		{ name: "denied", overrides: {}, access: false, disabled: [] },
		{
			name: "disabled globally",
			overrides: {},
			access: true,
			disabled: ["media.generation.enabled"],
		},
		{
			name: "first model disabled",
			overrides: {},
			access: true,
			disabled: ["media.model.video-kling-2-6-v1.enabled"],
		},
		{
			name: "unapproved price",
			overrides: { VIDEO_PRICE_ACCEPTED_VERSION: "unapproved" },
			access: true,
			disabled: [],
		},
		{
			name: "retired price deadline",
			overrides: { VIDEO_PRICE_VALID_UNTIL: "2020-01-01T00:00:00Z" },
			access: true,
			disabled: [],
		},
		{ name: "missing provider", overrides: { KIE_API_KEY: undefined }, access: true, disabled: [] },
		{
			name: "unconfirmed review policy",
			overrides: { VIDEO_COST_VISUAL_POLICY_VERSION: "unconfirmed" },
			access: true,
			disabled: [],
		},
	])("matches the full catalog for $name", ({ overrides, access, disabled }) => {
		const env = { ...environment, ...overrides };
		const disabledKeys = new Set(disabled);
		const full = buildVideoCatalogModels(env, bindings, access, disabledKeys);
		expect(hasAvailableVideoModel(env, bindings, access, disabledKeys)).toBe(
			full.some((model) => model.available),
		);
	});
	it("does not expose an available model when all implemented models are disabled", () => {
		const disabled = new Set(
			buildVideoCatalogModels(environment, bindings, true, new Set()).map(
				(model) => `media.model.${model.productKey}.enabled`,
			),
		);
		expect(hasAvailableVideoModel(environment, bindings, true, disabled)).toBe(false);
	});
	it("retains the annual audience and eligibility validation", () => {
		const env = {
			...environment,
			VIDEO_RETAIL_PRICE_ACCEPTED_VERSION: "video-retail-2026-10-08.1",
		};
		for (const audience of ["standard", "annual"] as const) {
			const context = { audience };
			expect(hasAvailableVideoModel(env, bindings, true, new Set(), context)).toBe(
				buildVideoCatalogModels(env, bindings, true, new Set(), context).some(
					(model) => model.available,
				),
			);
		}
	});
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-10-07T13:50:00.000Z"));
});
afterEach(() => vi.useRealTimers());

describe("video public catalogue pricing and readiness", () => {
	it("requires separate 2.6 approval and only exposes priced, enabled combinations", () => {
		const productKey = "video-seedance-2-6";
		const approved = {
			...environment,
			SEEDANCE_26_PRICE_ACCEPTED_VERSION: SEEDANCE_26_SUPPLIER_PRICE_VERSION,
		};
		const model = (env: Record<string, string>, disabled = new Set<string>()) =>
			buildVideoCatalogModels(env, bindings, true, disabled).find(
				(entry) => entry.productKey === productKey,
			)!;
		expect(model(environment).available).toBe(false);
		expect(model(approved, new Set(["media.model.video-seedance-2-6.enabled"])).available).toBe(
			false,
		);
		const current = model(approved);
		expect(current.available).toBe(true);
		expect(current.options).toHaveLength(324);
		expect(current.options.every((option) => option.available && option.credits)).toBe(true);
		expect(JSON.stringify(current)).not.toMatch(
			/bytedance|fixture-only|pricingBasis|providerCost|HYPOTHETICAL/,
		);
	});
	it("keeps both HappyWan tariffs distinct with no provider identifiers or input controls in the price list", () => {
		const enabled = {
			...environment,
			HAPPYWAN_PRICE_ACCEPTED_VERSION: HAPPYWAN_SUPPLIER_PRICE_VERSION,
		};
		const catalog = buildVideoCatalogModels(enabled, bindings, true, new Set());
		const initial = buildVideoCatalogModels(environment, bindings, true, new Set());
		const disabled = buildVideoCatalogModels(
			enabled,
			bindings,
			true,
			new Set(["media.model.video-happywan-prime.enabled"]),
		);
		for (const key of HAPPYWAN_VIDEO_KEYS) {
			const model = catalog.find((entry) => entry.productKey === key)!;
			expect(model.available).toBe(true);
			expect(model.options).toHaveLength(29 * 3 * 2 * 2);
			expect(
				model.options.every((item) => item.available && item.credits && item.reasons.length === 0),
			).toBe(true);
			expect(initial.find((entry) => entry.productKey === key)?.available).toBe(false);
			expect(disabled.find((entry) => entry.productKey === key)?.available).toBe(
				key === "video-happywan",
			);
			expect(JSON.stringify(model)).not.toMatch(
				/fixture-only|happywan\/video|pricingBasis|providerCost|HYPOTHETICAL/,
			);
		}
	});
	it("prices official Mini/Fast options after the old cutoff with unchanged reference credits", () => {
		expect(VIDEO_MODEL_CATALOG_VERSION).toBe("video-models-2026-10-08.1");
		const approved = {
			...environment,
			VIDEO_PRICE_ACCEPTED_VERSION: VIDEO_SUPPLIER_PRICE_VERSION,
			VIDEO_PRICE_VALID_UNTIL: "2026-10-12T00:00:00.000Z",
		};
		const before = buildVideoCatalogModels(environment, bindings, true, new Set());
		const models = buildVideoCatalogModels(approved, bindings, true, new Set());
		for (const productKey of ["video-seedance-2-mini", "video-seedance-2-fast"]) {
			const model = models.find((item) => item.productKey === productKey)!;
			expect(model.available).toBe(true);
			expect(model.options).toHaveLength(96);
			expect(
				model.options.every((option) => option.available && /^\d+$/.test(option.credits!)),
			).toBe(true);
		}
		for (const productKey of ["video-kling-2-6-v1", "video-minimax-h3", "video-seedance-1-5-pro"])
			expect(models.find((model) => model.productKey === productKey)).toEqual(
				before.find((model) => model.productKey === productKey),
			);
	});
	it.each([undefined, "kie-public-2026-10-04.3", "kie-public-2026-10-07.1"])(
		"closes shared pricing without the new version approval %s",
		(version) => {
			const models = buildVideoCatalogModels(
				{ ...environment, VIDEO_PRICE_ACCEPTED_VERSION: version },
				bindings,
				true,
				new Set(),
			);
			expect(models.every((model) => !model.available)).toBe(true);
			for (const productKey of ["video-seedance-2-mini", "video-seedance-2-fast"]) {
				const model = models.find((item) => item.productKey === productKey)!;
				expect(model.reasons).toContain("VIDEO_PRICE_NOT_APPROVED");
				expect(model.options.every((option) => option.credits === null && !option.available)).toBe(
					true,
				);
			}
		},
	);
	it.each([undefined, "invalid-date", "2026-10-12T00:00:00.000Z"])(
		"keeps current prices and capabilities unchanged at retired deadline %s",
		(deadline) => {
			vi.setSystemTime(new Date("2026-10-12T00:00:00.000Z"));
			const baseline = buildVideoCatalogModels(environment, bindings, true, new Set());
			const models = buildVideoCatalogModels(
				{ ...environment, VIDEO_PRICE_VALID_UNTIL: deadline },
				bindings,
				true,
				new Set(),
			);
			expect(models).toEqual(baseline);
			expect(models.find((model) => model.productKey === "video-seedance-2-mini")!.available).toBe(
				true,
			);
		},
	);
	it("keeps explicitly unbounded approved prices available after the former deadline", () => {
		vi.setSystemTime(new Date("2026-10-12T00:00:00.000Z"));
		const models = buildVideoCatalogModels(environment, bindings, true, new Set());
		const mini = models.find((model) => model.productKey === "video-seedance-2-mini")!;
		expect(mini.available).toBe(true);
		expect(mini.options.every((option) => option.available && option.credits !== null)).toBe(true);
	});
	it.each([undefined, "", "[]", "not-json"])(
		"quotes official Seedance 2 Mini options regardless of stale model scope %s",
		(scope) => {
			const models = buildVideoCatalogModels(
				{
					...environment,
					VIDEO_MODEL_ALLOWED_OPTIONS: scope,
				},
				bindings,
				true,
				new Set(),
			);
			const seedance = models.find((model) => model.productKey === "video-seedance-2-mini")!;
			expect(seedance.available).toBe(true);
			expect(seedance.options).toContainEqual({
				mode: "text-to-video",
				duration: 5,
				resolution: "720p",
				sound: false,
				available: true,
				reasons: [],
				credits: expect.stringMatching(/^\d+$/),
			});
			expect(seedance.options.every((option) => option.available)).toBe(true);
		},
	);
	it("keeps closed access small and does not publish provider/cost configuration", () => {
		const models = buildVideoCatalogModels(environment, bindings, false, new Set());
		expect(models.every((model) => !model.available && model.options.length === 0)).toBe(true);
		const json = JSON.stringify(models);
		expect(Buffer.byteLength(json)).toBeLessThan(10 * 1024);
		expect(json).not.toMatch(/fixture-only|providerCostMicros|pricingDetails|HYPOTHETICAL/);
	});
	it("quotes each price tuple once including every explicit Veo tier", () => {
		const models = buildVideoCatalogModels(environment, bindings, true, new Set());
		const kling = models.find((model) => model.productKey === "video-kling-2-6-v1")!;
		expect(kling.available).toBe(true);
		expect(kling.options.every((option) => option.available && /^\d+$/.test(option.credits!))).toBe(
			true,
		);
		const veo = models.find((model) => model.productKey === "video-veo-3-1")!;
		expect(veo.available).toBe(true);
		expect(veo.options).toHaveLength(54);
		expect(new Set(veo.options.map((option) => option.veoTier))).toEqual(
			new Set(["lite", "fast", "quality"]),
		);
		for (const model of models) {
			const keys = model.options.map(
				(option) =>
					`${option.mode}:${option.duration}:${option.resolution}:${option.sound}:${option.veoTier ?? ""}`,
			);
			expect(new Set(keys).size).toBe(keys.length);
		}
		expect(JSON.stringify(models)).not.toMatch(
			/aspectRatio|providerCostMicros|pricingDetails|fixture-only/,
		);
	});
	it("retains native-sound options without requiring audio review configuration", () => {
		const models = buildVideoCatalogModels(environment, bindings, true, new Set());
		const kling = models.find((model) => model.productKey === "video-kling-2-6-v1")!;
		expect(
			kling.options.filter((option) => !option.sound).every((option) => option.available),
		).toBe(true);
		expect(kling.options.filter((option) => option.sound).every((option) => option.available)).toBe(
			true,
		);
	});
	it("does not advertise a new visual provider with the old provider's moderation budget", () => {
		const models = buildVideoCatalogModels(
			{
				...environment,
				VIDEO_COST_VISUAL_POLICY_VERSION: createVideoVisualSafetyProfile("sightengine", 5)
					.policyVersion,
			},
			bindings,
			true,
			new Set(),
		);
		const kling = models.find((model) => model.productKey === "video-kling-2-6-v1")!;
		expect(kling.available).toBe(false);
		expect(kling.reasons).toContain("VIDEO_VISUAL_COST_POLICY_NOT_CONFIRMED");
		expect(kling.options.every((option) => !option.available && option.credits === null)).toBe(
			true,
		);
	});
	it("applies selected-model overrides without closing other priced models", () => {
		const models = buildVideoCatalogModels(
			environment,
			bindings,
			true,
			new Set(["media.model.video-kling-2-6-v1.enabled"]),
		);
		const kling = models.find((model) => model.productKey === "video-kling-2-6-v1")!;
		expect(kling.options.every((option) => !option.available)).toBe(true);
		expect(kling.commonReasons).toContain("VIDEO_DISABLED");
		expect(models.find((model) => model.productKey === "video-minimax-h3")!.available).toBe(true);
	});
	it("does not reuse a retired text provider's cost confirmation for Waffo pricing", () => {
		const models = buildVideoCatalogModels(
			{ ...environment, VIDEO_COST_TEXT_RULE_VERSION: "retired-text-policy" },
			bindings,
			true,
			new Set(),
		);
		const kling = models.find((model) => model.productKey === "video-kling-2-6-v1")!;
		expect(kling.available).toBe(false);
		expect(kling.reasons).toContain("VIDEO_TEXT_COST_POLICY_NOT_CONFIRMED");
		expect(kling.options.every((option) => !option.available && option.credits === null)).toBe(
			true,
		);
	});
	it("does not repeat shared missing gates across thousands of aspect variants", () => {
		const models = buildVideoCatalogModels({}, {}, true, new Set());
		expect(models.flatMap((model) => model.options).every((option) => !option.available)).toBe(
			true,
		);
		expect(Buffer.byteLength(JSON.stringify(models))).toBeLessThan(500 * 1024);
	});
});
