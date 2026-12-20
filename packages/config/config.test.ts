import { describe, expect, it } from "vitest";

import {
	DEFAULT_PRODUCT_CONFIG,
	FREE_ACCOUNT_SIGN_IN_CREDITS,
	getPlanUsageEstimate,
	getPublicConfig,
	parseProductConfig,
	PLAN_ENTITLEMENTS,
} from "./index";
import {
	getStripeLegacyLifecycleStatus,
	getConfigurationFingerprint,
	maximumMediaStorageBytes,
	serverEnvironmentFailureField,
	validateServerEnvironment,
} from "./server";

const productionBase = {
	NODE_ENV: "production",
	MEDIA_GENERATION_ENABLED: "true",
	MEDIA_MODERATION_ENABLED: "true",
	BILLING_ENABLED: "true",
	ERROR_MONITORING_ENABLED: "true",
	DATABASE_URL: "postgresql://user:password@localhost:5432/app",
	S3_ENDPOINT: "https://storage.example.com",
	S3_REGION: "auto",
	MEDIA_BUCKET_NAME: "media-private",
	S3_ACCESS_KEY_ID: "access",
	S3_SECRET_ACCESS_KEY: "secret",
	WORKFLOWS_DISPATCH_URL: "https://jobs.ezpic.ai/internal/dispatch",
	WORKFLOWS_DISPATCH_SECRET: "workflows-dispatch-test-secret-32-characters",
	STRIPE_SECRET_KEY: "sk_live_secret",
	STRIPE_WEBHOOK_SECRET: "whsec_secret",
	PAYPAL_ENVIRONMENT: "live",
	PAYPAL_CLIENT_ID: "paypal-client",
	PAYPAL_CLIENT_SECRET: "paypal-secret",
	PAYPAL_WEBHOOK_ID: "WH-paypal-webhook",
	SENTRY_DSN: "https://public@example.ingest.sentry.io/1",
	WAFFO_MERCHANT_ID: "fixture-merchant",
	WAFFO_PRIVATE_KEY: "fixture-private",
	MEDIA_PROVIDER_ADAPTER: "replicate",
	MEDIA_SAFETY_ADAPTER: "configured",
	MODERATION_TEXT_WAFFO_ENABLED: "true",
	MODERATION_IMAGE_SEEAPI_ENABLED: "true",
	SEEAPI_API_KEY: "fixture-seeapi",
	REPLICATE_API_TOKEN: "replicate-secret",
} as const;

describe("validateServerEnvironment", () => {
	it("restricts readiness diagnostics to schema fields or fixed categories", () => {
		expect.assertions(4);
		for (const value of ["private-value", undefined]) {
			try {
				validateServerEnvironment({ ...productionBase, SENTRY_DSN: value });
			} catch (error) {
				expect(serverEnvironmentFailureField(error)).toBe("SENTRY_DSN");
			}
		}
		expect(
			serverEnvironmentFailureField(new Error("Invalid server environment: PRIVATE_TOKEN")),
		).toBe("configuration");
		expect(
			serverEnvironmentFailureField(
				new Error("Enabled moderation provider requires PRIVATE_TOKEN"),
			),
		).toBe("moderation");
	});
	it.each([undefined, "sightengine", "unknown"])(
		"rejects implicit or retired safety selector %s",
		(selector) => {
			expect(() =>
				validateServerEnvironment({ ...productionBase, MEDIA_SAFETY_ADAPTER: selector }),
			).toThrow();
		},
	);
	it("rejects the local test adapter without an explicit local NODE_ENV", () => {
		expect(() =>
			validateServerEnvironment({
				MEDIA_SAFETY_ADAPTER: "test",
				MEDIA_ALLOW_TEST_SAFETY_ADAPTER: "true",
			}),
		).toThrow(/NODE_ENV/);
	});
	it("accepts a paired unlimited guest budget at the runtime environment boundary", () => {
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				GUEST_RISK_BUDGET_MICROS: "unlimited",
				GUEST_HARD_BUDGET_MICROS: "unlimited",
			}),
		).not.toThrow();
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				GUEST_RISK_BUDGET_MICROS: "unlimited",
				GUEST_HARD_BUDGET_MICROS: "200000",
			}),
		).toThrow();
	});
	it("accepts explicit Hyperdrive runtime configuration without an origin credential", () => {
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				DATABASE_URL: undefined,
				EZPIC_RUNTIME: "workers",
				EZPIC_DATABASE_BINDING: "hyperdrive",
			}),
		).not.toThrow();
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				DATABASE_URL: undefined,
				EZPIC_RUNTIME: "workers",
			}),
		).toThrow(/DATABASE_URL/);
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				DATABASE_URL: undefined,
				EZPIC_RUNTIME: "node",
				EZPIC_DATABASE_BINDING: "hyperdrive",
			}),
		).toThrow(/DATABASE_URL/);
	});
	it("accepts authenticated Workflows dispatch without legacy Trigger credentials", () => {
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				TRIGGER_SECRET_KEY: undefined,
				WORKFLOWS_DISPATCH_URL: "https://jobs.ezpic.ai/internal/dispatch",
				WORKFLOWS_DISPATCH_SECRET: "workflows-dispatch-test-secret-32-characters",
			}),
		).not.toThrow();
	});

	it.each([
		["WORKFLOWS_DISPATCH_URL", undefined],
		["WORKFLOWS_DISPATCH_URL", "http://jobs.ezpic.ai/internal/dispatch"],
		["WORKFLOWS_DISPATCH_URL", "https://jobs.ezpic.ai/"],
		["WORKFLOWS_DISPATCH_URL", "https://user:private@jobs.ezpic.ai/internal/dispatch"],
		["WORKFLOWS_DISPATCH_URL", "https://jobs.ezpic.ai/internal/dispatch?secret=private"],
		["WORKFLOWS_DISPATCH_SECRET", undefined],
		["WORKFLOWS_DISPATCH_SECRET", "too-short"],
	] as const)(
		"fails closed for invalid Workflows configuration %s=%s even with legacy credentials",
		(key, value) => {
			expect(() =>
				validateServerEnvironment({
					...productionBase,
					WORKFLOWS_DISPATCH_URL: "https://jobs.ezpic.ai/internal/dispatch",
					WORKFLOWS_DISPATCH_SECRET: "workflows-dispatch-test-secret-32-characters",
					TRIGGER_SECRET_KEY: "legacy-credentials-must-not-bypass-validation",
					[key]: value,
				}),
			).toThrow(new RegExp(key));
		},
	);

	it("enables billing with complete PayPal checkout configuration and no Stripe secrets", () => {
		const input: Record<string, string | undefined> = {
			...productionBase,
			PAYPAL_ENVIRONMENT: "live",
			PAYPAL_CLIENT_ID: "paypal-client",
			PAYPAL_CLIENT_SECRET: "paypal-secret",
			PAYPAL_WEBHOOK_ID: "WH-paypal-webhook",
		};
		delete input.STRIPE_SECRET_KEY;
		delete input.STRIPE_WEBHOOK_SECRET;

		expect(validateServerEnvironment(input)).toMatchObject({
			billingEnabled: true,
			checkoutPaymentProviders: ["paypal"],
			stripeLegacyLifecycleEnabled: false,
		});
	});

	it("enables billing with complete Waffo checkout configuration and no Stripe secrets", () => {
		const input: Record<string, string | undefined> = {
			...productionBase,
			WAFFO_ENVIRONMENT: "prod",
			WAFFO_STORE_ID: "STO_0123456789AbCdEfGhIjKl",
			WAFFO_MERCHANT_ID: "waffo-merchant",
			WAFFO_PRIVATE_KEY: "waffo-private-key",
			WAFFO_WEBHOOK_PUBLIC_KEY: "waffo-webhook-public-key",
		};
		delete input.STRIPE_SECRET_KEY;
		delete input.STRIPE_WEBHOOK_SECRET;
		delete input.PAYPAL_ENVIRONMENT;
		delete input.PAYPAL_CLIENT_ID;
		delete input.PAYPAL_CLIENT_SECRET;
		delete input.PAYPAL_WEBHOOK_ID;

		expect(validateServerEnvironment(input)).toMatchObject({
			billingEnabled: true,
			checkoutPaymentProviders: ["waffo"],
			stripeLegacyLifecycleEnabled: false,
		});
	});

	it("accepts fixed Waffo price versions only for annual bindings", () => {
		const product = `PROD_${"a".repeat(22)}`;
		const reference = `waffo:${product}:version-2`;
		const base = {
			...productionBase,
			WAFFO_ENVIRONMENT: "prod",
			WAFFO_STORE_ID: "STO_0123456789AbCdEfGhIjKl",
			WAFFO_WEBHOOK_PUBLIC_KEY: "waffo-webhook-public-key",
		};
		for (const plan of ["CREATOR", "ULTIMATE", "STUDIO"]) {
			const key = `WAFFO_PRODUCT_ID_${plan}_YEARLY`;
			for (const value of [product, reference])
				expect(validateServerEnvironment({ ...base, [key]: value }).billingEnabled).toBe(true);
			for (const value of [`waffo:${product}:latest`, `waffo:${product}:current`, "waffo:bad:v1"])
				expect(() => validateServerEnvironment({ ...base, [key]: value })).toThrow();
		}
		for (const key of ["WAFFO_PRODUCT_ID_CREATOR_MONTHLY", "WAFFO_PRODUCT_ID_CREDITS_1500"])
			expect(() => validateServerEnvironment({ ...base, [key]: reference })).toThrow();
	});

	it("requires at least one complete PayPal or Waffo checkout configuration when billing is enabled", () => {
		const input: Record<string, string | undefined> = { ...productionBase };
		delete input.STRIPE_SECRET_KEY;
		delete input.STRIPE_WEBHOOK_SECRET;
		delete input.PAYPAL_ENVIRONMENT;
		delete input.PAYPAL_CLIENT_ID;
		delete input.PAYPAL_CLIENT_SECRET;
		delete input.PAYPAL_WEBHOOK_ID;

		expect(() => validateServerEnvironment(input)).toThrow(/PAYPAL_OR_WAFFO_PAYMENT_CONFIGURATION/);
	});

	it("enables legacy Stripe lifecycle only for a complete secret pair", () => {
		expect(getStripeLegacyLifecycleStatus({})).toBe("DISABLED");
		expect(getStripeLegacyLifecycleStatus({ STRIPE_SECRET_KEY: "stripe-secret" })).toBe(
			"INCOMPLETE",
		);
		expect(
			getStripeLegacyLifecycleStatus({
				STRIPE_SECRET_KEY: "stripe-secret",
				STRIPE_WEBHOOK_SECRET: "stripe-webhook-secret",
			}),
		).toBe("CONFIGURED");
	});

	it.each([
		["DATABASE_URL", ["DATABASE_URL"]],
		["S3/R2", ["S3_ENDPOINT"]],
		["Cloudflare Workflows", ["WORKFLOWS_DISPATCH_URL", "WORKFLOWS_DISPATCH_SECRET"]],
		["Sentry", ["SENTRY_DSN"]],
		["SeeAPI", ["SEEAPI_API_KEY"]],
		["Waffo moderation", ["WAFFO_MERCHANT_ID", "WAFFO_PRIVATE_KEY"]],
	])("requires %s credentials for enabled production features", (label, keys) => {
		const input: Record<string, string | undefined> = { ...productionBase };
		for (const key of keys) {
			delete input[key];
		}

		expect(() => validateServerEnvironment(input), label).toThrow(new RegExp(keys.join("|")));
	});

	it.each(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"])(
		"rejects incomplete legacy Stripe lifecycle configuration missing %s",
		(key) => {
			const input: Record<string, string | undefined> = { ...productionBase };
			delete input[key];

			expect(() => validateServerEnvironment(input)).toThrow(new RegExp(key));
		},
	);

	it("allows explicit mock adapters in test mode", () => {
		expect(
			validateServerEnvironment({
				NODE_ENV: "test",
				MEDIA_GENERATION_ENABLED: "true",
				MEDIA_MODERATION_ENABLED: "true",
				MEDIA_PROVIDER_ADAPTER: "mock",
				MEDIA_SAFETY_ADAPTER: "test",
				MEDIA_ALLOW_TEST_SAFETY_ADAPTER: "true",
			}),
		).toMatchObject({
			mediaProviderAdapter: "mock",
			mediaSafetyAdapter: "test",
		});
	});

	it("requires the explicit safety switch for the test adapter", () => {
		expect(() =>
			validateServerEnvironment({
				NODE_ENV: "test",
				MEDIA_SAFETY_ADAPTER: "test",
			}),
		).toThrow(/MEDIA_ALLOW_TEST_SAFETY_ADAPTER/);
	});

	it("rejects test adapters in production", () => {
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				MEDIA_PROVIDER_ADAPTER: "mock",
				MEDIA_SAFETY_ADAPTER: "test",
			}),
		).toThrow(/test|mock/i);
	});

	it("requires every production submission provider to hold its worker credential", () => {
		const input: Record<string, string | undefined> = {
			...productionBase,
			MEDIA_ENABLED_PROVIDERS: "replicate,fal",
		};
		delete input.REPLICATE_API_TOKEN;

		expect(() => validateServerEnvironment(input)).toThrow(/REPLICATE_API_TOKEN|FAL_API_KEY/);
	});

	it("parses OpenRouter as a server-only provider and requires its worker credential", () => {
		const configured = {
			...productionBase,
			MEDIA_PROVIDER_ADAPTER: "openrouter",
			MEDIA_ENABLED_PROVIDERS: "openrouter",
			OPENROUTER_API_KEY: "openrouter-worker-secret",
		};
		expect(validateServerEnvironment(configured)).toMatchObject({
			mediaProviderAdapter: "openrouter",
			mediaEnabledProviders: ["openrouter"],
		});
		expect(() =>
			validateServerEnvironment({ ...configured, OPENROUTER_API_KEY: undefined }),
		).toThrow(/OPENROUTER_API_KEY/);
	});

	it("allows an API-only process to validate configured routes without worker provider credentials", () => {
		const input: Record<string, string | undefined> = {
			...productionBase,
			MEDIA_ENABLED_PROVIDERS: "replicate",
		};
		delete input.REPLICATE_API_TOKEN;

		expect(validateServerEnvironment(input, { requireProviderCredentials: false })).toMatchObject({
			mediaEnabledProviders: ["replicate"],
		});
		expect(() => validateServerEnvironment(input)).toThrow(/REPLICATE_API_TOKEN/);
	});

	it("rejects an explicit empty provider list when generation is enabled", () => {
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				MEDIA_PROVIDER_ADAPTER: "mock",
				MEDIA_ENABLED_PROVIDERS: "",
			}),
		).toThrow(/MEDIA_ENABLED_PROVIDERS/);
	});

	it("allows shared real routes in production when the ignored legacy adapter remains mock", () => {
		expect(
			validateServerEnvironment({
				...productionBase,
				MEDIA_PROVIDER_ADAPTER: "mock",
				MEDIA_ENABLED_PROVIDERS: "replicate,fal",
				FAL_API_KEY: "fal-secret",
			}),
		).toMatchObject({ mediaEnabledProviders: ["replicate", "fal"] });
	});

	it("keeps explicit recovery providers server-side and independent from new submission routes", () => {
		expect(
			validateServerEnvironment({
				...productionBase,
				MEDIA_ENABLED_PROVIDERS: "fal",
				MEDIA_RECOVERY_PROVIDERS: "replicate,fal",
				FAL_API_KEY: "fal-secret",
			}),
		).toMatchObject({
			mediaEnabledProviders: ["fal"],
			mediaRecoveryProviders: ["replicate", "fal"],
		});
	});

	it("requires the legacy selected provider credential when the shared list is absent", () => {
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				MEDIA_PROVIDER_ADAPTER: "kie",
				KIE_API_KEY: undefined,
			}),
		).toThrow(/KIE_API_KEY/);
	});

	it("rejects unknown and duplicate shared provider keys", () => {
		for (const mediaEnabledProviders of ["replicate,unknown", "replicate,replicate"]) {
			expect(() =>
				validateServerEnvironment({
					...productionBase,
					MEDIA_ENABLED_PROVIDERS: mediaEnabledProviders,
				}),
			).toThrow(/MEDIA_ENABLED_PROVIDERS/);
		}
		for (const mediaRecoveryProviders of ["replicate,unknown", "replicate,replicate"]) {
			expect(() =>
				validateServerEnvironment({
					...productionBase,
					MEDIA_RECOVERY_PROVIDERS: mediaRecoveryProviders,
				}),
			).toThrow(/MEDIA_RECOVERY_PROVIDERS/);
		}
	});

	it("returns typed server-only storage and selected provider secrets", () => {
		const result = validateServerEnvironment({
			...productionBase,
			REPLICATE_API_TOKEN: "replicate-secret",
		});
		expect(result.secrets.storage).toEqual({
			endpoint: "https://storage.example.com",
			region: "auto",
			bucket: "media-private",
			accessKeyId: "access",
			secretAccessKey: "secret",
		});
		expect(result.secrets.provider).toEqual({
			provider: "replicate",
			apiToken: "replicate-secret",
		});
		expect(JSON.stringify(getPublicConfig())).not.toContain("replicate-secret");
	});

	it("requires the same MEDIA_BUCKET_NAME consumed by private media storage", () => {
		const input: Record<string, string | undefined> = { ...productionBase };
		delete input.MEDIA_BUCKET_NAME;
		input.S3_BUCKET = "legacy-wrong-bucket";
		expect(() => validateServerEnvironment(input)).toThrow(/MEDIA_BUCKET_NAME/);
	});

	it.each([
		[
			"PayPal",
			{
				PAYPAL_ENVIRONMENT: "live",
				PAYPAL_CLIENT_ID: "paypal-client",
				PAYPAL_CLIENT_SECRET: undefined,
				PAYPAL_WEBHOOK_ID: undefined,
			},
			/PAYPAL_CLIENT_SECRET|PAYPAL_WEBHOOK_ID/,
		],
		[
			"Waffo",
			{ WAFFO_ENVIRONMENT: "prod", WAFFO_MERCHANT_ID: "waffo-merchant" },
			/WAFFO_PRIVATE_KEY|WAFFO_WEBHOOK_PUBLIC_KEY/,
		],
	] as const)("rejects partially configured production %s payments", (_provider, values, error) => {
		expect(() => validateServerEnvironment({ ...productionBase, ...values })).toThrow(error);
	});

	it("accepts complete optional PayPal and Waffo payment credentials", () => {
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				PAYPAL_ENVIRONMENT: "live",
				PAYPAL_CLIENT_ID: "paypal-client",
				PAYPAL_CLIENT_SECRET: "paypal-secret",
				PAYPAL_WEBHOOK_ID: "WH-paypal-webhook",
				PAYPAL_PLAN_ID_CREATOR_MONTHLY: "P-CREATOR-MONTHLY",
				WAFFO_ENVIRONMENT: "prod",
				WAFFO_MERCHANT_ID: "waffo-merchant",
				WAFFO_PRIVATE_KEY: "waffo-private-key",
				WAFFO_WEBHOOK_PUBLIC_KEY: "waffo-webhook-public-key",
				WAFFO_STORE_ID: "STO_0123456789AbCdEfGhIjKl",
				WAFFO_PRODUCT_ID_CREATOR_MONTHLY: "PROD_0123456789AbCdEfGhIjKl",
			}),
		).not.toThrow();
	});

	it("requires a server-owned store id whenever Waffo payments are configured", () => {
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				WAFFO_ENVIRONMENT: "prod",
				WAFFO_MERCHANT_ID: "waffo-merchant",
				WAFFO_PRIVATE_KEY: "waffo-private-key",
				WAFFO_WEBHOOK_PUBLIC_KEY: "waffo-webhook-public-key",
				WAFFO_PRODUCT_ID_CREATOR_MONTHLY: "PROD_0123456789AbCdEfGhIjKl",
			}),
		).toThrow(/WAFFO_STORE_ID/);
	});

	it("rejects a Waffo product ID that fails the SDK Short ID contract", () => {
		expect(() =>
			validateServerEnvironment({
				...productionBase,
				WAFFO_ENVIRONMENT: "prod",
				WAFFO_MERCHANT_ID: "waffo-merchant",
				WAFFO_PRIVATE_KEY: "waffo-private-key",
				WAFFO_WEBHOOK_PUBLIC_KEY: "waffo-webhook-public-key",
				WAFFO_PRODUCT_ID_CREATOR_MONTHLY: "PROD_CreatorMonthly",
			}),
		).toThrow(/WAFFO_PRODUCT_ID_CREATOR_MONTHLY/);
	});
});

describe("server media limits", () => {
	it("parses one deployment-wide media storage cap with a safe fallback", () => {
		expect(maximumMediaStorageBytes({ MEDIA_MAX_STORAGE_BYTES: "123" })).toBe(123n);
		expect(maximumMediaStorageBytes({ MEDIA_MAX_STORAGE_BYTES: "0" })).toBe(
			2n * 1024n * 1024n * 1024n,
		);
		expect(maximumMediaStorageBytes({ MEDIA_MAX_STORAGE_BYTES: "not-a-number" })).toBe(
			2n * 1024n * 1024n * 1024n,
		);
	});
});

describe("product configuration", () => {
	it("publishes the EzImageAI image-editing product contract without template branding", () => {
		const publicConfig = getPublicConfig();

		expect(DEFAULT_PRODUCT_CONFIG.productKeys).toEqual([
			"image-minimax-h3",
			"image-nano-banana-3",
			"image-nano-banana-2-lite",
			"image-nano-banana",
			"image-nano-banana-2",
			"image-nano-banana-pro",
			"image-gpt-image-1-5",
			"image-gpt-image-2",
			"image-gpt-image-2-5-flare",
			"image-gpt-image-2-5-sunburst",
			"image-gpt-image-2-6-flare",
			"image-gpt-image-2-6-sunburst",
			"image-seedream-4",
			"image-seedream-4-5",
			"image-seedream-5-lite",
			"image-seedream-5-pro",
			"image-seedream-5-5",
		]);
		expect(DEFAULT_PRODUCT_CONFIG.catalogVersion).toBe("2026-12-11.1");
		expect(DEFAULT_PRODUCT_CONFIG.pricingVersion).toBe("2026-12-11.1");
		expect(publicConfig.brand).toMatchObject({
			siteName: "EzImageAI",
			siteDescription: expect.stringMatching(/image edit/i),
			supportEmail: null,
		});
		expect(publicConfig).not.toHaveProperty("publicUrls");
	});

	it("publishes the complete EzImageAI plan contract from one server-owned catalog", () => {
		expect(
			PLAN_ENTITLEMENTS.map(
				({ id, monthlyCredits, maximumInputBytes, allowedProducts, prices }) => ({
					id,
					monthlyCredits,
					maximumInputBytes,
					allowedProducts,
					prices,
				}),
			),
		).toEqual([
			{
				id: "free",
				monthlyCredits: 0,
				maximumInputBytes: 10 * 1024 * 1024,
				allowedProducts: ["image-minimax-h3", "image-nano-banana-2-lite", "image-gpt-image-2"],
				prices: [],
			},
			{
				id: "starter",
				monthlyCredits: 250,
				maximumInputBytes: 20 * 1024 * 1024,
				allowedProducts: DEFAULT_PRODUCT_CONFIG.productKeys,
				prices: [{ interval: "month", amount: 9.9, currency: "USD" }],
			},
			{
				id: "creator",
				monthlyCredits: 700,
				maximumInputBytes: 20 * 1024 * 1024,
				allowedProducts: [
					"image-minimax-h3",
					"image-nano-banana-3",
					"image-nano-banana-2-lite",
					"image-nano-banana",
					"image-nano-banana-2",
					"image-nano-banana-pro",
					"image-gpt-image-1-5",
					"image-gpt-image-2",
					"image-gpt-image-2-5-flare",
					"image-gpt-image-2-5-sunburst",
					"image-gpt-image-2-6-flare",
					"image-gpt-image-2-6-sunburst",
					"image-seedream-4",
					"image-seedream-4-5",
					"image-seedream-5-lite",
					"image-seedream-5-pro",
					"image-seedream-5-5",
				],
				prices: [
					{ interval: "month", amount: 19, currency: "USD" },
					{ interval: "year", amount: 114, currency: "USD" },
				],
			},
			{
				id: "ultimate",
				monthlyCredits: 1_800,
				maximumInputBytes: 20 * 1024 * 1024,
				allowedProducts: [
					"image-minimax-h3",
					"image-nano-banana-3",
					"image-nano-banana-2-lite",
					"image-nano-banana",
					"image-nano-banana-2",
					"image-nano-banana-pro",
					"image-gpt-image-1-5",
					"image-gpt-image-2",
					"image-gpt-image-2-5-flare",
					"image-gpt-image-2-5-sunburst",
					"image-gpt-image-2-6-flare",
					"image-gpt-image-2-6-sunburst",
					"image-seedream-4",
					"image-seedream-4-5",
					"image-seedream-5-lite",
					"image-seedream-5-pro",
					"image-seedream-5-5",
				],
				prices: [
					{ interval: "month", amount: 49, currency: "USD" },
					{ interval: "year", amount: 294, currency: "USD" },
				],
			},
			{
				id: "studio",
				monthlyCredits: 3_000,
				maximumInputBytes: 20 * 1024 * 1024,
				allowedProducts: [
					"image-minimax-h3",
					"image-nano-banana-3",
					"image-nano-banana-2-lite",
					"image-nano-banana",
					"image-nano-banana-2",
					"image-nano-banana-pro",
					"image-gpt-image-1-5",
					"image-gpt-image-2",
					"image-gpt-image-2-5-flare",
					"image-gpt-image-2-5-sunburst",
					"image-gpt-image-2-6-flare",
					"image-gpt-image-2-6-sunburst",
					"image-seedream-4",
					"image-seedream-4-5",
					"image-seedream-5-lite",
					"image-seedream-5-pro",
					"image-seedream-5-5",
				],
				prices: [
					{ interval: "month", amount: 79, currency: "USD" },
					{ interval: "year", amount: 474, currency: "USD" },
				],
			},
		]);
	});

	it("publishes honest monthly edit estimates for each plan", () => {
		expect(FREE_ACCOUNT_SIGN_IN_CREDITS).toBe(8);
		expect(getPlanUsageEstimate("free")).toEqual({
			minimumImageEdits: 0,
			maximumImageEdits: 0,
			minimumCreditsPerImage: 5,
			maximumCreditsPerImage: 5,
		});
		expect(getPlanUsageEstimate("creator")).toEqual({
			minimumImageEdits: 7,
			maximumImageEdits: 140,
			minimumCreditsPerImage: 5,
			maximumCreditsPerImage: 100,
		});
		expect(getPlanUsageEstimate("ultimate")).toEqual({
			minimumImageEdits: 18,
			maximumImageEdits: 360,
			minimumCreditsPerImage: 5,
			maximumCreditsPerImage: 100,
		});
		expect(getPlanUsageEstimate("studio")).toEqual({
			minimumImageEdits: 30,
			maximumImageEdits: 600,
			minimumCreditsPerImage: 5,
			maximumCreditsPerImage: 100,
		});
	});

	it("schema-validates identifiers, versions, flags, and limits", () => {
		expect(() =>
			parseProductConfig({
				planIds: ["Not A Slug"],
				productKeys: ["bad key"],
				catalogVersion: "latest",
				pricingVersion: "v1",
				features: { mediaGeneration: "yes" },
				uploadLimits: { imageBytes: -1, videoBytes: 0 },
			}),
		).toThrow();
	});

	it("projects only browser-safe configuration", () => {
		const publicConfig = getPublicConfig();

		expect(publicConfig).not.toHaveProperty("stripeSecretKey");
		expect(publicConfig).not.toHaveProperty("providerRoutes");
		expect(JSON.stringify(publicConfig)).not.toContain("providerModelId");
	});

	it("creates a stable fingerprint from normalized non-secret configuration", () => {
		const first = getConfigurationFingerprint();
		const second = getConfigurationFingerprint();

		expect(first).toMatch(/^[a-f0-9]{64}$/);
		expect(second).toBe(first);
	});

	it("rejects secret-bearing arbitrary fingerprint input", () => {
		// @ts-expect-error fingerprint input is intentionally closed and non-secret
		expect(() => getConfigurationFingerprint({ stripeSecretKey: "sk_live_leak" })).toThrow();
	});
});
