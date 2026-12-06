import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { getGuestMediaConfig, isLocalProductionBuildE2EEnvironment } from "./guest-media";
import { getPublicGuestMediaConfig } from "./public";

const developmentEnvironment = {
	NODE_ENV: "development",
	GUEST_MEDIA_ENABLED: "true",
	GUEST_PROMOTION_PERIOD: "2026-launch",
};
const localDatabase = "postgresql://postgres:postgres@127.0.0.1:55432/guest_media_testing";
const localProductionE2E = {
	...developmentEnvironment,
	NODE_ENV: "production",
	E2E_USE_PRODUCTION_BUILD: "true",
	E2E_TEST_MEDIA_ADAPTERS: "true",
	E2E_RUN_ID: "guest-e2e-123",
	MEDIA_PROVIDER_ADAPTER: "mock",
	MEDIA_SAFETY_ADAPTER: "test",
	MEDIA_ALLOW_TEST_SAFETY_ADAPTER: "true",
	DATABASE_URL: localDatabase,
	TEST_DATABASE_URL: localDatabase,
	NEXT_PUBLIC_SAAS_URL: "http://localhost:3000",
};

const productionEnvironment = {
	...developmentEnvironment,
	NODE_ENV: "production",
	GUEST_COST_EVIDENCE_ID: "benchmark-2026-08-27",
	GUEST_HARD_BUDGET_MICROS: "10000000",
	GUEST_RISK_BUDGET_MICROS: "350000",
	NEXT_PUBLIC_GUEST_TURNSTILE_SITE_KEY: "site-key",
	GUEST_TURNSTILE_SECRET_KEY: "secret-key",
	MEDIA_TRUSTED_PROXY_PROVIDER: "cloudflare",
	GUEST_QUEUE_TTL_SECONDS: "600",
	GUEST_QUEUE_MAX_DEPTH: "25",
	GUEST_BOOTSTRAP_MAX_OUTSTANDING: "25",
	GUEST_TEMPORARY_PRINCIPAL_MAX_TOTAL: "100",
	GUEST_SESSION_MAX_ACTIVE_JOBS: "1",
	GUEST_SESSION_MAX_ACCEPTED_PER_DAY: "2",
	GUEST_DEVICE_MAX_ACTIVE_JOBS: "1",
	GUEST_DEVICE_MAX_ACCEPTED_PER_DAY: "2",
	GUEST_IP_MAX_ACTIVE_JOBS: "2",
	GUEST_IP_MAX_PER_10_MINUTES: "2",
	GUEST_IP_MAX_PER_24_HOURS: "3",
	GUEST_SUBNET_MAX_PER_24_HOURS: "20",
	GUEST_GLOBAL_MAX_PER_MINUTE: "3",
	GUEST_GLOBAL_MAX_PER_HOUR: "30",
	GUEST_ABUSE_EVIDENCE_TTL_DAYS: "30",
	GUEST_ABUSE_HMAC_SECRET: "production-guest-abuse-secret-at-least-32-bytes",
	GUEST_ABUSE_HMAC_VERSION: "launch-key-v1",
} as const;

const productionNow = new Date("2026-08-29T00:00:00.000Z");
const productionRuntimeOverride = {
	enabled: true as const,
	version: 17,
	createdAt: new Date(productionNow.getTime() - 30 * 24 * 60 * 60 * 1_000),
	abuseHmacKeyVersion: productionEnvironment.GUEST_ABUSE_HMAC_VERSION,
	abuseHmacKeyIdentity: testGuestAbuseKeyIdentity(productionEnvironment.GUEST_ABUSE_HMAC_SECRET),
};

describe("guest media configuration", () => {
	it.each([
		"GUEST_SESSION_MAX_ACTIVE_JOBS",
		"GUEST_DEVICE_MAX_ACTIVE_JOBS",
		"GUEST_IP_MAX_ACTIVE_JOBS",
		"GUEST_QUEUE_MAX_DEPTH",
		"GUEST_QUEUE_TTL_SECONDS",
		"GUEST_IP_MAX_PER_10_MINUTES",
		"GUEST_IP_MAX_PER_24_HOURS",
		"GUEST_SUBNET_MAX_PER_24_HOURS",
	])("ignores retired task and network policy %s and keeps the daily free allowance", (key) => {
		for (const value of [undefined, "0", "invalid", "100"]) {
			const config = getGuestMediaConfig(
				{ ...productionEnvironment, [key]: value },
				productionRuntimeOverride,
				productionNow,
			);
			expect(config.enabled).toBe(true);
			expect(config.limits).not.toHaveProperty("maximumActiveJobsPerGuest");
			expect(config.limits).not.toHaveProperty("maximumActiveJobsPerDevice");
			expect(config.limits).not.toHaveProperty("maximumGlobalQueueDepth");
			expect(config).not.toHaveProperty("queueTtlMs");
			expect(Object.keys(config.limits).some((name) => /PerIp|PerSubnet/.test(name))).toBe(false);
			expect(config.limits).toMatchObject({
				maximumAcceptedTrialsPerSessionPerDay: 1,
				maximumAcceptedTrialsPerDevicePerDay: 1,
				maximumGlobalRequestsPerMinute: 3,
				maximumGlobalRequestsPerHour: 30,
			});
		}
	});
	it.each([undefined, "5", "0", "unlimited", "invalid"])(
		"ignores the retired global daily request setting %s without changing remaining limits",
		(value) => {
			const config = getGuestMediaConfig(
				{ ...productionEnvironment, GUEST_GLOBAL_MAX_PER_24_HOURS: value },
				productionRuntimeOverride,
				productionNow,
			);
			expect(config.enabled).toBe(true);
			expect(config.limits).not.toHaveProperty("maximumGlobalRequestsPerDay");
			expect(config.limits).toMatchObject({
				maximumGlobalRequestsPerMinute: 3,
				maximumGlobalRequestsPerHour: 30,
				maximumAcceptedTrialsPerSessionPerDay: 1,
				maximumAcceptedTrialsPerDevicePerDay: 1,
			});
		},
	);
	it("supports explicitly unlimited guest budgets without removing daily quotas or security controls", () => {
		const environment = {
			...productionEnvironment,
			GUEST_RISK_BUDGET_MICROS: "unlimited",
			GUEST_HARD_BUDGET_MICROS: "unlimited",
		};
		expect(
			getGuestMediaConfig(environment, productionRuntimeOverride, productionNow),
		).toMatchObject({
			enabled: true,
			riskBudgetMicros: null,
			productionEvidence: { hardBudgetMicros: null },
			limits: { maximumAcceptedTrialsPerSessionPerDay: 1 },
			turnstile: { required: true },
		});
		expect(
			getGuestMediaConfig(
				{ ...environment, GUEST_TURNSTILE_SECRET_KEY: undefined },
				productionRuntimeOverride,
				productionNow,
			),
		).toMatchObject({ enabled: false, reason: "GUEST_PRODUCTION_TURNSTILE_REQUIRED" });
	});

	it.each([
		{ GUEST_RISK_BUDGET_MICROS: "unlimited" },
		{ GUEST_HARD_BUDGET_MICROS: "unlimited" },
		{ GUEST_RISK_BUDGET_MICROS: "0", GUEST_HARD_BUDGET_MICROS: "0" },
		{ GUEST_RISK_BUDGET_MICROS: "Infinity", GUEST_HARD_BUDGET_MICROS: "Infinity" },
	])("rejects partial or ambiguous unlimited configuration %j", (override) => {
		expect(
			getGuestMediaConfig(
				{ ...productionEnvironment, ...override },
				productionRuntimeOverride,
				productionNow,
			),
		).toMatchObject({ enabled: false, reason: "GUEST_CONFIGURATION_INVALID" });
	});

	it("uses one lifetime trial with five sponsor credits", () => {
		expect(getGuestMediaConfig(developmentEnvironment, true)).toMatchObject({
			sponsorCredits: 5n,
			limits: {
				maximumAcceptedTrialsPerSessionPerDay: 1,
				maximumAcceptedTrialsPerDevicePerDay: 1,
			},
		});
	});
	it("allows an audited initial key immediately but never a future-dated activation", () => {
		const initial = {
			...productionRuntimeOverride,
			createdAt: productionNow,
			abuseHmacInitialActivation: true,
		};
		expect(getGuestMediaConfig(productionEnvironment, initial, productionNow).enabled).toBe(true);
		expect(
			getGuestMediaConfig(
				productionEnvironment,
				{
					...initial,
					createdAt: new Date(productionNow.getTime() + 1),
				},
				productionNow,
			).enabled,
		).toBe(false);
		expect(
			getGuestMediaConfig(
				productionEnvironment,
				{
					...initial,
					abuseHmacKeyIdentity: "0".repeat(64),
				},
				productionNow,
			).enabled,
		).toBe(false);
	});
	it("exposes the default GPT Image 2 1K trial envelope in non-production", () => {
		expect(getGuestMediaConfig(developmentEnvironment, true)).toMatchObject({
			enabled: true,
			reason: null,
			promotionPeriod: "2026-launch",
			productKey: "image-gpt-image-2",
			skuKey: "gpt-image-2-1k",
			sponsorCredits: 5n,
			maximumBytes: 10 * 1024 * 1024,
			mimeTypes: ["image/jpeg", "image/png", "image/webp"],
			retentionMs: 24 * 60 * 60 * 1_000,
			riskBudgetMicros: 350_000n,
			limits: {
				maximumAcceptedTrialsPerSessionPerDay: 1,
				maximumAcceptedTrialsPerDevicePerDay: 1,
				maximumGlobalRequestsPerMinute: 3,
				maximumGlobalRequestsPerHour: 30,
				maximumOutstandingBootstraps: 25,
				maximumTemporaryPrincipals: 100,
			},
		});
	});

	it("fails production closed unless every abuse and capacity limit is explicit and positive", () => {
		const production = {
			...productionEnvironment,
			GUEST_QUEUE_TTL_SECONDS: undefined,
			GUEST_QUEUE_MAX_DEPTH: undefined,
			GUEST_BOOTSTRAP_MAX_OUTSTANDING: undefined,
			GUEST_TEMPORARY_PRINCIPAL_MAX_TOTAL: undefined,
			GUEST_SESSION_MAX_ACTIVE_JOBS: undefined,
			GUEST_SESSION_MAX_ACCEPTED_PER_DAY: undefined,
			GUEST_DEVICE_MAX_ACTIVE_JOBS: undefined,
			GUEST_DEVICE_MAX_ACCEPTED_PER_DAY: undefined,
			GUEST_IP_MAX_ACTIVE_JOBS: undefined,
			GUEST_IP_MAX_PER_10_MINUTES: undefined,
			GUEST_IP_MAX_PER_24_HOURS: undefined,
			GUEST_SUBNET_MAX_PER_24_HOURS: undefined,
			GUEST_GLOBAL_MAX_PER_MINUTE: undefined,
			GUEST_GLOBAL_MAX_PER_HOUR: undefined,
			GUEST_ABUSE_EVIDENCE_TTL_DAYS: undefined,
		};

		expect(getGuestMediaConfig(production, productionRuntimeOverride, productionNow)).toMatchObject(
			{
				enabled: false,
				reason: "GUEST_CONFIGURATION_INVALID",
			},
		);
		expect(
			getGuestMediaConfig(productionEnvironment, productionRuntimeOverride, productionNow),
		).toMatchObject({
			enabled: true,
			reason: null,
			limits: {
				maximumRequestsPerMinute: 3,
			},
		});
	});

	it.each([
		["GUEST_RISK_BUDGET_MICROS", undefined],
		["GUEST_RISK_BUDGET_MICROS", "350001"],
		["GUEST_ABUSE_EVIDENCE_TTL_DAYS", "29"],
		["GUEST_ABUSE_EVIDENCE_TTL_DAYS", "31"],
		["GUEST_GLOBAL_MAX_PER_MINUTE", "4"],
		["GUEST_GLOBAL_MAX_PER_HOUR", "31"],
		["GUEST_BOOTSTRAP_MAX_OUTSTANDING", "26"],
	] as const)("fails production closed when %s is outside the frozen envelope", (key, value) => {
		expect(
			getGuestMediaConfig(
				{ ...productionEnvironment, [key]: value },
				productionRuntimeOverride,
				productionNow,
			),
		).toMatchObject({
			enabled: false,
			reason: "GUEST_CONFIGURATION_INVALID",
		});
	});

	it.each([undefined, "100"])(
		"does not require or enforce a production identity total (%s)",
		(legacyLimit) => {
			expect(
				getGuestMediaConfig(
					{ ...productionEnvironment, GUEST_TEMPORARY_PRINCIPAL_MAX_TOTAL: legacyLimit },
					productionRuntimeOverride,
					productionNow,
				),
			).toMatchObject({
				enabled: true,
				limits: {
					maximumTemporaryPrincipals: null,
					maximumGlobalRequestsPerMinute: 3,
					maximumGlobalRequestsPerHour: 30,
				},
			});
		},
	);

	it("accepts stricter positive production limits while keeping evidence at exactly 30 days", () => {
		expect(
			getGuestMediaConfig(
				{
					...productionEnvironment,
					GUEST_RISK_BUDGET_MICROS: "1",
					GUEST_QUEUE_TTL_SECONDS: "1",
					GUEST_QUEUE_MAX_DEPTH: "1",
					GUEST_BOOTSTRAP_MAX_OUTSTANDING: "1",
					GUEST_TEMPORARY_PRINCIPAL_MAX_TOTAL: "1",
					GUEST_IP_MAX_ACTIVE_JOBS: "1",
					GUEST_IP_MAX_PER_24_HOURS: "1",
					GUEST_SUBNET_MAX_PER_24_HOURS: "1",
					GUEST_GLOBAL_MAX_PER_HOUR: "1",
				},
				productionRuntimeOverride,
				productionNow,
			),
		).toMatchObject({ enabled: true, reason: null, riskBudgetMicros: 1n });
	});

	it.each([
		["missing secret", { GUEST_ABUSE_HMAC_SECRET: undefined }],
		["short secret", { GUEST_ABUSE_HMAC_SECRET: "too-short" }],
		["missing version", { GUEST_ABUSE_HMAC_VERSION: undefined }],
		["invalid version", { GUEST_ABUSE_HMAC_VERSION: "invalid version" }],
	] as const)("fails production closed for %s", (_name, override) => {
		expect(
			getGuestMediaConfig(
				{ ...productionEnvironment, ...override },
				productionRuntimeOverride,
				productionNow,
			),
		).toMatchObject({ enabled: false, reason: "GUEST_CONFIGURATION_INVALID" });
	});

	it("requires a matching abuse-key identity and a completed 30-day no-live-rotation window", () => {
		const mismatched = {
			...productionRuntimeOverride,
			abuseHmacKeyIdentity: "0".repeat(64),
		};
		const stillDraining = {
			...productionRuntimeOverride,
			createdAt: new Date(productionNow.getTime() - 30 * 24 * 60 * 60 * 1_000 + 1),
		};

		expect(getGuestMediaConfig(productionEnvironment, true, productionNow)).toMatchObject({
			enabled: false,
			reason: "GUEST_CONFIGURATION_INVALID",
		});
		expect(getGuestMediaConfig(productionEnvironment, mismatched, productionNow)).toMatchObject({
			enabled: false,
			reason: "GUEST_CONFIGURATION_INVALID",
		});
		expect(getGuestMediaConfig(productionEnvironment, stillDraining, productionNow)).toMatchObject({
			enabled: false,
			reason: "GUEST_CONFIGURATION_INVALID",
		});
		expect(
			getGuestMediaConfig(productionEnvironment, productionRuntimeOverride, productionNow),
		).toMatchObject({ enabled: true, reason: null });
	});

	it.each([null, undefined, false, { enabled: true }, { enabled: false }])(
		"requires the exact literal runtime override for %j",
		(runtimeOverride) => {
			expect(getGuestMediaConfig(developmentEnvironment, runtimeOverride)).toMatchObject({
				enabled: false,
				reason: "GUEST_RUNTIME_DISABLED",
			});
		},
	);

	it("requires both the environment gate and the literal runtime override", () => {
		expect(
			getGuestMediaConfig({ ...developmentEnvironment, GUEST_MEDIA_ENABLED: "false" }, true),
		).toMatchObject({ enabled: false, reason: "GUEST_ENVIRONMENT_DISABLED" });
	});

	it.each([undefined, "", "staging", "preview", false])(
		"fails closed for missing or unknown NODE_ENV %j",
		(nodeEnvironment) => {
			expect(
				getGuestMediaConfig({ ...developmentEnvironment, NODE_ENV: nodeEnvironment }, true),
			).toMatchObject({ enabled: false, reason: "GUEST_ENVIRONMENT_INVALID" });
		},
	);

	it("fails closed when production guest cost evidence or hard-budget evidence is absent", () => {
		expect(
			getGuestMediaConfig(
				{
					...developmentEnvironment,
					NODE_ENV: "production",
					NEXT_PUBLIC_GUEST_TURNSTILE_SITE_KEY: "site-key",
					GUEST_TURNSTILE_SECRET_KEY: "secret-key",
					MEDIA_TRUSTED_PROXY_PROVIDER: "cloudflare",
				},
				true,
			),
		).toMatchObject({
			enabled: false,
			reason: "GUEST_PRODUCTION_EVIDENCE_REQUIRED",
		});
	});

	it("fails closed on incomplete production bot and proxy controls", () => {
		const production = {
			...developmentEnvironment,
			NODE_ENV: "production",
			GUEST_COST_EVIDENCE_ID: "benchmark-2026-08-27",
			GUEST_HARD_BUDGET_MICROS: "10000000",
		};
		expect(getGuestMediaConfig(production, productionRuntimeOverride, productionNow)).toMatchObject(
			{
				enabled: false,
				reason: "GUEST_PRODUCTION_TURNSTILE_REQUIRED",
			},
		);
		expect(
			getGuestMediaConfig(
				{
					...production,
					NEXT_PUBLIC_GUEST_TURNSTILE_SITE_KEY: "site-key",
					GUEST_TURNSTILE_SECRET_KEY: "secret-key",
				},
				productionRuntimeOverride,
				productionNow,
			),
		).toMatchObject({ enabled: false, reason: "GUEST_PRODUCTION_TRUSTED_PROXY_REQUIRED" });
	});

	it("permits the guest path only for a complete loopback production-build E2E identity", () => {
		expect(getGuestMediaConfig(localProductionE2E, true)).toMatchObject({
			enabled: true,
			reason: null,
			turnstile: { required: false, siteKey: null, secretKey: null },
			trustedProxyPolicy: { provider: "none", required: false },
		});
		expect(
			getGuestMediaConfig({ ...localProductionE2E, TEST_DATABASE_URL: "" }, true),
		).toMatchObject({
			enabled: false,
			reason: "GUEST_PRODUCTION_EVIDENCE_REQUIRED",
		});
		expect(
			getGuestMediaConfig(
				{ ...localProductionE2E, NEXT_PUBLIC_SAAS_URL: "https://saas.example" },
				true,
			),
		).toMatchObject({
			enabled: false,
			reason: "GUEST_PRODUCTION_EVIDENCE_REQUIRED",
		});
	});

	it.each([
		"postgres://postgres:postgres@localhost:55432/guest_media_testing",
		localDatabase,
		"postgresql://postgres:postgres@[::1]:55432/guest_media_testing",
	])("permits a plain local PostgreSQL E2E connection: %s", (databaseUrl) => {
		expect(
			isLocalProductionBuildE2EEnvironment({
				...localProductionE2E,
				DATABASE_URL: databaseUrl,
				TEST_DATABASE_URL: databaseUrl,
			}),
		).toBe(true);
	});

	it.each([
		`${localDatabase}?host=remote.example.test`,
		`${localDatabase}?service=remote`,
		`${localDatabase}?sslmode=require`,
		`${localDatabase}#remote`,
		"https://127.0.0.1:55432/guest_media_testing",
		"file://127.0.0.1/guest_media_testing",
	])("rejects PostgreSQL E2E URL overrides or invalid protocols: %s", (databaseUrl) => {
		const environment = {
			...localProductionE2E,
			DATABASE_URL: databaseUrl,
			TEST_DATABASE_URL: databaseUrl,
		};
		expect(isLocalProductionBuildE2EEnvironment(environment)).toBe(false);
		expect(getGuestMediaConfig(environment, true)).toMatchObject({
			enabled: false,
			reason: "GUEST_PRODUCTION_EVIDENCE_REQUIRED",
		});
	});

	it("keeps server evidence, budgets, and the Turnstile secret out of the public projection", () => {
		const serverConfig = getGuestMediaConfig(
			{
				...developmentEnvironment,
				GUEST_COST_EVIDENCE_ID: "private-evidence",
				GUEST_HARD_BUDGET_MICROS: "10000000",
				GUEST_RISK_BUDGET_MICROS: "250000",
				GUEST_TURNSTILE_SECRET_KEY: "private-turnstile-secret",
				NEXT_PUBLIC_GUEST_TURNSTILE_SITE_KEY: "public-site-key",
			},
			true,
		);
		const serialized = JSON.stringify(getPublicGuestMediaConfig(serverConfig));

		expect(serialized).toContain("public-site-key");
		expect(serialized).not.toContain("private-evidence");
		expect(serialized).not.toContain("private-turnstile-secret");
		expect(serialized).not.toContain("10000000");
		expect(serialized).not.toContain("250000");
	});
});

function testGuestAbuseKeyIdentity(secret: string): string {
	return createHash("sha256").update(`guest-abuse-hmac-key\0${secret}`, "utf8").digest("hex");
}
