import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

import { moderationConfiguration } from "@repo/config";
import {
	EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS,
	parseEzPicImageModelFlags,
} from "@repo/config/server";
import {
	HOTEL_LOBBY_TEMPLATE_VERSION,
	HOTEL_LOBBY_PRICE_VERSION,
	HOTEL_LOBBY_SAFETY_POLICY_VERSION,
	RAINDANCE_TEMPLATE_VERSION,
} from "@repo/config/video-effects.server";
import {
	MAGI_MODEL_CONTRACT_VERSION,
	VIDEO_MODEL_CATALOG_VERSION,
} from "@repo/config/video-models";
import {
	MAGI_SUPPLIER_PRICE_VERSION,
	VIDEO_SUPPLIER_PRICE_VERSION,
} from "@repo/config/video-pricing.server";
import {
	expandVideoRuntimeEnvironment,
	packVideoRuntimeEnvironment,
	parseVideoRuntimeConfig,
	VIDEO_RUNTIME_ENVIRONMENT_KEYS,
	VIDEO_PRIVATE_REFERENCE_ENVIRONMENT_KEYS,
} from "@repo/config/video-runtime-environment";
import { createVideoVisualSafetyProfile } from "@repo/config/video-safety";
import { createVideoTextSafetyProfile } from "@repo/config/video-text-safety";
import { describe, expect, it } from "vitest";

import { rumpelstiltskinEnvironmentFixture } from "../test-support/rumpelstiltskin-fixture";
import { readCloudflareBuildEnvironment, withoutCloudflareBuildSecrets } from "./build-secrets";
import { deploymentEnvironment, publicBuildVariables } from "./deployment";
import { assessOptionalVideoEffectOptions } from "./optional-video-effect-readiness";
import {
	createProfileArtifacts,
	deploymentProfile,
	profileSettings,
	workersRuntimeEnvironment,
} from "./profiles";

describe("deployment profiles", () => {
	it.each(["workers", "hybrid"] as const)(
		"uploads the checked website artifact unchanged in %s",
		(profile) => {
			const { website } = artifacts(profile);
			expect(website.main).toBe(path.join(root, "apps/saas/dist/worker/cloudflare-worker.js"));
			expect(website.no_bundle).toBe(true);
			expect(website.minify).toBe(false);
			expect(website.find_additional_modules).toBe(true);
			expect(website.rules).toEqual([
				{ type: "CompiledWasm", globs: ["**/*.wasm"], fallthrough: true },
				{ type: "Data", globs: ["**/*.bin"], fallthrough: true },
			]);
			expect(website.assets).toEqual({
				directory: path.join(root, "apps/saas/.open-next/assets"),
				binding: "ASSETS",
				run_worker_first: [
					"/sitemap.xml",
					"/sitemap-images.xml",
					"/robots.txt",
					"/icon.png",
					"/opengraph-image",
					"/favicon.ico",
					"/apple-touch-icon.png",
					"/apple-touch-icon-precomposed.png",
					"/manifest.json",
					"/manifest.webmanifest",
					"/site.webmanifest",
					"/_editor-documents/*",
					"/videos/happywan/fireline.mp4",
					"/videos/happywan/first-light.mp4",
					"/videos/happywan/orbit.mp4",
					"/videos/happywan/red-canyon.mp4",
					"/videos/seedance-2-6/eye.mp4",
					"/videos/seedance-2-6/orbit.mp4",
					"/videos/seedance-2-6/runway.mp4",
				],
			});
			expect(website.version_metadata).toEqual({ binding: "WEBSITE_VERSION" });
		},
	);
	it("defaults to Workers and rejects unknown profiles", () => {
		expect(deploymentProfile({})).toBe("workers");
		expect(deploymentProfile({ EZPIC_DEPLOYMENT_PROFILE: "hybrid" })).toBe("hybrid");
		expect(() => deploymentProfile({ EZPIC_DEPLOYMENT_PROFILE: "typo" })).toThrow(
			"INVALID_DEPLOYMENT_PROFILE",
		);
	});
	it("keeps website identity stable and job identities separate for drain/rollback", () => {
		const workers = profileSettings("workers", "production");
		const hybrid = profileSettings("hybrid", "production");
		expect(workers.websiteName).toBe(hybrid.websiteName);
		expect(workers.jobsName).not.toBe(hybrid.jobsName);
		expect(workers.jobsConfig).toBe("wrangler.workers.jsonc");
		expect(hybrid.jobsConfig).toBe("wrangler.jsonc");
	});
	it.each(["workers", "hybrid"] as const)(
		"keeps MAGI-2 credentials apart from the policy and browser build in %s",
		(profile) => {
			const policy = {
				SAND_MODEL_CONTRACT_VERSION: MAGI_MODEL_CONTRACT_VERSION,
				SAND_PRICE_ACCEPTED_VERSION: MAGI_SUPPLIER_PRICE_VERSION,
				SAND_PRICE_BASIS: "local-test-only",
				SAND_OUTPUT_ALLOWED_HOSTS: "media.example.test",
			};
			const input = { ...policy, SAND_API_KEY: "private-sand-test-only" };
			const result = artifacts(profile, input);
			for (const target of ["website", "workflows"] as const) {
				const bindings = result[`${target}.secrets`];
				expect(bindings.SAND_API_KEY).toBe(input.SAND_API_KEY);
				const packed = JSON.parse(bindings.VIDEO_RUNTIME_CONFIG ?? "{}");
				expect(packed).toMatchObject(policy);
				expect(packed).not.toHaveProperty("SAND_API_KEY");
				expect(JSON.stringify(result[target])).not.toContain("SAND_");
			}
			expect(withoutCloudflareBuildSecrets(input)).toEqual({});
			expect(publicBuildVariables(input)).toEqual({});
			expect(() => publicBuildVariables({ NEXT_PUBLIC_SAND_API_KEY: "unsafe" })).toThrow(
				"UNRECOGNIZED_PUBLIC_VARIABLE",
			);
		},
	);
	it("uses Hyperdrive instead of embedding database origin credentials in Workers", () => {
		expect(
			workersRuntimeEnvironment({
				DATABASE_URL: "private-origin",
				DIRECT_URL: "private-migration",
				NODE_EXTRA_CA_CERTS: "/app/ca.crt",
				JOBS_RUNTIME_ENV: "private",
				CLOUDFLARE_API_TOKEN: "private-api-token",
				MEDIA_GENERATION_ENABLED: "false",
				KIE_API_KEY: "runtime-secret",
			}),
		).toEqual({
			NODE_ENV: "production",
			EZPIC_RUNTIME: "workers",
			EZPIC_DATABASE_BINDING: "hyperdrive",
			MEDIA_GENERATION_ENABLED: "false",
			KIE_API_KEY: "runtime-secret",
		});
	});
	it.each(["workers", "hybrid"] as const)(
		"keeps bot credentials private and synchronized across the %s profile",
		(profile) => {
			const privateBot = {
				ADMIN_BOT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
				ADMIN_BOT_ALLOWED_HOSTS: "notify.example.test",
			};
			const result = artifacts(profile, privateBot);
			for (const target of ["website", "workflows"] as const) {
				expect(result[`${target}.secrets`]).toMatchObject(privateBot);
				expect(JSON.stringify(result[target])).not.toContain("ADMIN_BOT_");
				const videoPolicy = JSON.parse(result[`${target}.secrets`].VIDEO_RUNTIME_CONFIG ?? "{}");
				for (const key of Object.keys(privateBot)) expect(videoPolicy).not.toHaveProperty(key);
			}
			if (profile === "hybrid")
				expect(JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV)).toMatchObject(privateBot);
			expect(
				publicBuildVariables({
					...privateBot,
					NEXT_PUBLIC_SAAS_URL: "https://ezimageai.com",
				}),
			).toEqual({ NEXT_PUBLIC_SAAS_URL: "https://ezimageai.com" });
			expect(() =>
				publicBuildVariables({
					NEXT_PUBLIC_ADMIN_BOT_ENCRYPTION_KEY: privateBot.ADMIN_BOT_ENCRYPTION_KEY,
				}),
			).toThrow("UNRECOGNIZED_PUBLIC_VARIABLE");
		},
	);
	it("packs image model switches without packing global, moderation, or billing controls", () => {
		const environment = workersRuntimeEnvironment({
			MEDIA_NANO_BANANA_2_LITE_ENABLED: "true",
			MEDIA_GPT_IMAGE_2_ENABLED: "false",
			MEDIA_GENERATION_ENABLED: "false",
			MEDIA_MODERATION_ENABLED: "true",
			BILLING_ENABLED: "false",
			UNCHANGED_ZERO: "0",
		});
		expect(environment).toMatchObject({
			MEDIA_IMAGE_MODEL_FLAGS: JSON.stringify({
				MEDIA_NANO_BANANA_2_LITE_ENABLED: "true",
				MEDIA_GPT_IMAGE_2_ENABLED: "false",
			}),
			MEDIA_GENERATION_ENABLED: "false",
			MEDIA_MODERATION_ENABLED: "true",
			BILLING_ENABLED: "false",
			UNCHANGED_ZERO: "0",
		});
		expect(environment).not.toHaveProperty("MEDIA_NANO_BANANA_2_LITE_ENABLED");
		expect(environment).not.toHaveProperty("MEDIA_GPT_IMAGE_2_ENABLED");
	});
	it("keeps build, offline evidence, and local test settings out of limited Worker bindings", () => {
		const environment = workersRuntimeEnvironment({
			NEXT_PUBLIC_GOOGLE_ANALYTICS_ID: "G-BUILD-ONLY",
			NEXT_PUBLIC_CLARITY_PROJECT_ID: "build-only",
			NEXT_PUBLIC_SITE_NAME: "compiled-app-name",
			NEXT_PUBLIC_SITE_DESCRIPTION: "compiled-description",
			NEXT_PUBLIC_AVATARS_BUCKET_NAME: "compiled-avatar-bucket",
			EZPIC_ENVIRONMENT_MATRIX_PATH: "offline-matrix.json",
			EZPIC_LAUNCH_EVIDENCE_PATH: "offline-evidence.json",
			MEDIA_KIE_IMAGE_CERTIFIED_CATALOG_VERSIONS: "obsolete-certificate",
			E2E_TEST_MEDIA_ADAPTERS: "false",
			E2E_DRAFT_HANDOFF: "false",
			LOAD_TESTING_ENABLED: "false",
			NEXT_PUBLIC_SAAS_URL: "https://ezimageai.com",
			NEXT_PUBLIC_GUEST_TURNSTILE_SITE_KEY: "public-turnstile-key",
			GUEST_TURNSTILE_SECRET_KEY: "private-turnstile-key",
			PAYPAL_ENVIRONMENT: "sandbox",
			WAFFO_ENVIRONMENT: "test",
			EZPIC_DEPLOYMENT_ENVIRONMENT: "production",
			MEDIA_SAFETY_ADAPTER: "configured",
			MODERATION_TEXT_WAFFO_ENABLED: "true",
			MODERATION_TEXT_SIGHTENGINE_ENABLED: "false",
			MODERATION_IMAGE_SEEAPI_ENABLED: "true",
			MODERATION_IMAGE_SIGHTENGINE_ENABLED: "false",
			SEEAPI_API_KEY: "x".repeat(16),
			SIGHTENGINE_API_USER: "disabled-scanner-user",
			SIGHTENGINE_API_SECRET: "disabled-scanner-secret",
		});
		expect(environment).toEqual({
			NODE_ENV: "production",
			EZPIC_RUNTIME: "workers",
			EZPIC_DATABASE_BINDING: "hyperdrive",
			EZPIC_LAUNCH_CONTROLS: JSON.stringify({
				E2E_TEST_MEDIA_ADAPTERS: "false",
				E2E_DRAFT_HANDOFF: "false",
				LOAD_TESTING_ENABLED: "false",
			}),
			NEXT_PUBLIC_SAAS_URL: "https://ezimageai.com",
			NEXT_PUBLIC_GUEST_TURNSTILE_SITE_KEY: "public-turnstile-key",
			GUEST_TURNSTILE_SECRET_KEY: "private-turnstile-key",
			PAYPAL_ENVIRONMENT: "sandbox",
			WAFFO_ENVIRONMENT: "test",
			EZPIC_DEPLOYMENT_ENVIRONMENT: "production",
			MEDIA_SAFETY_ADAPTER: "configured",
			MODERATION_TEXT_WAFFO_ENABLED: "true",
			MODERATION_IMAGE_SEEAPI_ENABLED: "true",
			SEEAPI_API_KEY: "x".repeat(16),
		});
		expect(moderationConfiguration(environment)).toEqual({
			textWaffo: true,
			imageSeeapi: true,
		});
	});
	it("excludes retired guest network and lifetime limits while preserving daily account boundaries", () => {
		const environment = workersRuntimeEnvironment({
			GUEST_SESSION_MAX_ACCEPTED_TRIALS: "1",
			GUEST_DEVICE_MAX_ACCEPTED_PER_PROMOTION: "1",
			GUEST_SESSION_MAX_ACCEPTED_PER_DAY: "2",
			GUEST_DEVICE_MAX_ACCEPTED_PER_DAY: "2",
			GUEST_IP_MAX_PER_10_MINUTES: "2",
			GUEST_IP_MAX_ACTIVE_JOBS: "2",
			GUEST_IP_MAX_PER_24_HOURS: "3",
			GUEST_SUBNET_MAX_PER_24_HOURS: "20",
			MEDIA_MAX_ACTIVE_ANONYMOUS_DRAFTS: "3",
			MEDIA_MAX_ANONYMOUS_DRAFT_BYTES: "20971520",
			GUEST_GLOBAL_MAX_PER_24_HOURS: "5",
			GUEST_GLOBAL_MAX_PER_MINUTE: "3",
			GUEST_GLOBAL_MAX_PER_HOUR: "30",
			GUEST_IP_MAX_ACTIVE_JOBS_OTHER: "unrelated-setting",
		});
		expect(environment).toEqual({
			NODE_ENV: "production",
			EZPIC_RUNTIME: "workers",
			EZPIC_DATABASE_BINDING: "hyperdrive",
			GUEST_SESSION_MAX_ACCEPTED_PER_DAY: "2",
			GUEST_DEVICE_MAX_ACCEPTED_PER_DAY: "2",
			GUEST_GLOBAL_MAX_PER_MINUTE: "3",
			GUEST_GLOBAL_MAX_PER_HOUR: "30",
			GUEST_IP_MAX_ACTIVE_JOBS_OTHER: "unrelated-setting",
		});
	});
	it.each<Record<string, string>>([
		{},
		{ MEDIA_SAFETY_ADAPTER: "sightengine" },
		{ MEDIA_SAFETY_ADAPTER: "configured", MODERATION_TEXT_SIGHTENGINE_ENABLED: "true" },
		{ MEDIA_SAFETY_ADAPTER: "configured", MODERATION_IMAGE_SIGHTENGINE_ENABLED: "true" },
		{ MEDIA_SAFETY_ADAPTER: "configured", VIDEO_V1_VIDEO_SAFETY_ADAPTER: "sightengine" },
	])("excludes retired moderation credentials despite stale switches: %j", (switches) => {
		const environment = workersRuntimeEnvironment({
			...retiredModerationEnvironment,
			...switches,
		});
		for (const key of Object.keys(retiredModerationEnvironment))
			expect(environment).not.toHaveProperty(key);
		// Invalid selectors remain visible to configuration validation; never translate
		// a stale provider choice into an enabled replacement provider.
		if (switches.MEDIA_SAFETY_ADAPTER)
			expect(environment).toHaveProperty("MEDIA_SAFETY_ADAPTER", switches.MEDIA_SAFETY_ADAPTER);
	});
});

const retiredModerationEnvironment = {
	SIGHTENGINE_API_USER: "retired-scanner-user",
	SIGHTENGINE_API_SECRET: "retired-scanner-secret",
	MODERATION_TEXT_SIGHTENGINE_ENABLED: "true",
	MODERATION_IMAGE_SIGHTENGINE_ENABLED: "true",
	VIDEO_V1_MODERATION_WEBHOOK_SECRET: "retired-callback-secret",
	VIDEO_V1_MODERATION_CALLBACK_CONFIGURED: "true",
	VIDEO_AUDIO_SAFETY_ADAPTER: "openai-transcript",
	OPENAI_AUDIO_MODERATION_API_KEY: "retired-audio-secret",
	OPENAI_AUDIO_TRANSCRIPTION_MODEL: "retired-audio-model",
};

const root = path.resolve(import.meta.dirname, "../../..");
// Fixture-only costs and credentials; artifact preparation performs no provider calls.
const multiModelVideoEnvironment = {
	VIDEO_V1_ENABLED: "true",
	MEDIA_GENERATION_ENABLED: "true",
	VIDEO_V1_ACCESS: "internal",
	VIDEO_MODEL_CONTRACT_VERSION: VIDEO_MODEL_CATALOG_VERSION,
	KIE_API_KEY: "fixture-only",
	KIE_WEBHOOK_SECRET: "fixture-only",
	NEXT_PUBLIC_SAAS_URL: "https://ezimageai.com",
	VIDEO_V1_TEXT_SAFETY_ADAPTER: "waffo",
	VIDEO_V1_IMAGE_SAFETY_ADAPTER: "seeapi",
	VIDEO_V1_VIDEO_SAFETY_ADAPTER: "seeapi",
	WAFFO_MERCHANT_ID: "fixture-only",
	WAFFO_PRIVATE_KEY: "fixture-only",
	SEEAPI_API_KEY: "fixture-only",
	VIDEO_SEEAPI_CALLBACK_SECRET: "local-video-seeapi-callback-secret-20261004",
	SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({
		whkey_test: "whsec_local_test_signing_secret_20261004",
	}),
	VIDEO_V1_PROVIDER_CONCURRENCY: "5",
	VIDEO_V1_OUTPUT_ALLOWED_HOSTS: "cdn.example.test",
	VIDEO_V1_UPLOAD_CORS_READY: "true",
	VIDEO_PRICE_ACCEPTED_VERSION: VIDEO_SUPPLIER_PRICE_VERSION,
	VIDEO_PRICE_BASIS: "HYPOTHETICAL_TEST_ONLY_COSTS",
	VIDEO_PRICE_VALID_UNTIL: "2100-01-01T00:00:00.000Z",
	VIDEO_COST_VISUAL_POLICY_VERSION: createVideoVisualSafetyProfile("seeapi", 5).policyVersion,
	VIDEO_COST_TEXT_RULE_VERSION: createVideoTextSafetyProfile().ruleVersion,
	VIDEO_COST_MODERATION_BASE_MICROS: "10000",
	VIDEO_COST_MODERATION_PER_SECOND_MICROS: "5000",
	VIDEO_COST_RUNTIME_MICROS: "5000",
	VIDEO_COST_STORAGE_MICROS: "5000",
	VIDEO_COST_PAYMENT_FIXED_MICROS: "2000",
	VIDEO_COST_PAYMENT_FEE_BPS: "500",
	VIDEO_COST_NONBILLABLE_FAILURE_BPS: "1000",
};
function artifacts(
	profile: "workers" | "hybrid",
	overrides: Record<string, string> = {},
	templateVars?: Record<string, string>,
) {
	const config = (file: string) =>
		JSON.parse(readFileSync(path.join(root, file), "utf8")) as Record<string, unknown>;
	const jobsTemplate = config(
		`apps/workflows/${profileSettings(profile, "production").jobsConfig}`,
	);
	if (templateVars) {
		delete jobsTemplate.env;
		jobsTemplate.vars = templateVars;
	}
	return createProfileArtifacts({
		root,
		target: "production",
		profile,
		canonicalOrigin: "https://ezimageai.com",
		websiteTemplate: config("apps/saas/wrangler.jsonc"),
		jobsTemplate,
		environment: {
			DATABASE_URL: "postgresql://private:private@origin.example/db",
			BETTER_AUTH_SECRET: "private-auth-secret-at-least-32-characters",
			WORKFLOWS_DISPATCH_SECRET: "private-dispatch-secret-at-least-32-characters",
			WORKFLOWS_DISPATCH_URL: `https://${profileSettings(profile, "production").jobsName}.account.workers.dev/internal/dispatch`,
			CLOUDFLARE_HYPERDRIVE_ID: "a".repeat(32),
			CLOUDFLARE_WEB_CACHE_BUCKET: "website-cache",
			MEDIA_BUCKET_NAME: "private-media",
			MEDIA_ALLOW_TEST_SAFETY_ADAPTER: "false",
			...overrides,
		},
	});
}

describe("prepared deployment artifacts", () => {
	it.each(["workers", "hybrid"] as const)(
		"privately transports the image retention opt-in through %s",
		(profile) => {
			const key = "MEDIA_IMAGE_AUTO_DELETE_ENABLED";
			for (const value of [undefined, "true", "false"]) {
				const environment = deploymentEnvironment(
					{
						NEXT_PUBLIC_SAAS_URL: "https://ezimageai.com",
						...(value === undefined ? {} : { [key]: value }),
					},
					"https://ezimageai.com",
				);
				const result = artifacts(profile, environment);
				const scopes = [result["website.secrets"], result["workflows.secrets"]];
				if (profile === "hybrid")
					scopes.push(JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV!));
				for (const scope of scopes) {
					if (value === undefined) expect(scope).not.toHaveProperty(key);
					else expect(scope[key]).toBe(value);
					expect(scope).not.toHaveProperty(`NEXT_PUBLIC_${key}`);
				}
				expect(publicBuildVariables(environment)).not.toHaveProperty(key);
			}
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"keeps CREDITS settlement fresh reads opt-in and privately transports the switch in %s",
		(profile) => {
			const key = "MEDIA_SETTLEMENT_FRESH_READ_ENABLED";
			for (const value of [undefined, "true", "false"]) {
				const environment = deploymentEnvironment(
					{
						NEXT_PUBLIC_SAAS_URL: "https://ezimageai.com",
						...(value === undefined ? {} : { [key]: value }),
					},
					"https://ezimageai.com",
				);
				const result = artifacts(profile, environment);
				const privateEnvironments = [result["website.secrets"], result["workflows.secrets"]];
				if (profile === "hybrid")
					privateEnvironments.push(JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV!));
				for (const privateEnvironment of privateEnvironments) {
					if (value === undefined) expect(privateEnvironment).not.toHaveProperty(key);
					else expect(privateEnvironment[key]).toBe(value);
					expect(privateEnvironment).not.toHaveProperty(`NEXT_PUBLIC_${key}`);
					for (const pack of ["VIDEO_RUNTIME_CONFIG", "MEDIA_IMAGE_MODEL_FLAGS"])
						expect(JSON.parse(privateEnvironment[pack] ?? "{}")).not.toHaveProperty(key);
				}
				for (const name of ["website", "workflows"] as const)
					expect(result[name].vars).not.toHaveProperty(key);
				expect(publicBuildVariables(environment)).not.toHaveProperty(key);
			}
			expect(() => publicBuildVariables({ [`NEXT_PUBLIC_${key}`]: "true" })).toThrow(
				"UNRECOGNIZED_PUBLIC_VARIABLE",
			);
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"keeps login, moderation recovery and compensation switches private and opt-in in %s",
		(profile) => {
			for (const key of [
				"MEDIA_LOGIN_BONUS_READ_COMMITTED_ENABLED",
				"MEDIA_TECHNICAL_FAILURE_SUBSCRIPTION_BONUS_ENABLED",
			]) {
				const disabled = artifacts(profile);
				for (const name of ["website", "workflows"] as const)
					expect(disabled[`${name}.secrets`]).not.toHaveProperty(key);
				for (const value of ["true", "false"]) {
					const result = artifacts(profile, { [key]: value });
					for (const name of ["website", "workflows"] as const) {
						expect(result[`${name}.secrets`][key]).toBe(value);
						expect(result[name].vars).not.toHaveProperty(key);
						expect(result[`${name}.secrets`]).not.toHaveProperty(`NEXT_PUBLIC_${key}`);
						expect(result[`${name}.secrets`].VIDEO_RUNTIME_CONFIG ?? "").not.toContain(key);
					}
					if (profile === "hybrid")
						expect(JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV!)[key]).toBe(value);
				}
			}
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"keeps fenced storage transactions opt-in across every writer in %s",
		(profile) => {
			const disabled = artifacts(profile);
			expect(disabled["website.secrets"]).not.toHaveProperty("MEDIA_STORAGE_FRESH_READ_ENABLED");
			expect(disabled["workflows.secrets"]).not.toHaveProperty("MEDIA_STORAGE_FRESH_READ_ENABLED");
			for (const value of ["true", "false"]) {
				const result = artifacts(profile, { MEDIA_STORAGE_FRESH_READ_ENABLED: value });
				for (const name of ["website", "workflows"] as const) {
					expect(result[`${name}.secrets`].MEDIA_STORAGE_FRESH_READ_ENABLED).toBe(value);
					expect(result[name].vars).not.toHaveProperty("MEDIA_STORAGE_FRESH_READ_ENABLED");
					expect(result[`${name}.secrets`]).not.toHaveProperty(
						"NEXT_PUBLIC_MEDIA_STORAGE_FRESH_READ_ENABLED",
					);
					expect(result[`${name}.secrets`].VIDEO_RUNTIME_CONFIG ?? "").not.toContain(
						"MEDIA_STORAGE_FRESH_READ_ENABLED",
					);
				}
				if (profile === "hybrid")
					expect(
						JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV!)
							.MEDIA_STORAGE_FRESH_READ_ENABLED,
					).toBe(value);
			}
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"keeps notification producers opt-in and transports their private switch in %s",
		(profile) => {
			const disabled = artifacts(profile);
			expect(disabled["website.secrets"]).not.toHaveProperty("MEDIA_JOB_EVENTS_ENABLED");
			expect(disabled["workflows.secrets"]).not.toHaveProperty("MEDIA_JOB_EVENTS_ENABLED");
			for (const value of ["true", "false"]) {
				const result = artifacts(profile, { MEDIA_JOB_EVENTS_ENABLED: value });
				for (const name of ["website", "workflows"] as const) {
					expect(result[`${name}.secrets`].MEDIA_JOB_EVENTS_ENABLED).toBe(value);
					expect(result[name].vars).not.toHaveProperty("MEDIA_JOB_EVENTS_ENABLED");
					expect(result[`${name}.secrets`].VIDEO_RUNTIME_CONFIG ?? "").not.toContain(
						"MEDIA_JOB_EVENTS_ENABLED",
					);
				}
				if (profile === "hybrid")
					expect(
						JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV!).MEDIA_JOB_EVENTS_ENABLED,
					).toBe(value);
			}
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"keeps fresh account copying disabled by default in %s",
		(profile) => {
			const result = artifacts(profile);
			expect(result["website.secrets"]).not.toHaveProperty("ACCOUNT_INPUT_COPY_ENABLED");
			expect(result["workflows.secrets"]).not.toHaveProperty("ACCOUNT_INPUT_COPY_ENABLED");
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"transports the explicit private account-copy switch without packing it in %s",
		(profile) => {
			for (const value of ["true", "false"]) {
				const result = artifacts(profile, { ACCOUNT_INPUT_COPY_ENABLED: value });
				expect(result["website.secrets"].ACCOUNT_INPUT_COPY_ENABLED).toBe(value);
				expect(result["workflows.secrets"].ACCOUNT_INPUT_COPY_ENABLED).toBe(value);
				expect(result.website.vars).not.toHaveProperty("ACCOUNT_INPUT_COPY_ENABLED");
				expect(result.workflows.vars).not.toHaveProperty("ACCOUNT_INPUT_COPY_ENABLED");
				if (profile === "hybrid")
					expect(
						JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV!).ACCOUNT_INPUT_COPY_ENABLED,
					).toBe(value);
				for (const secrets of [result["website.secrets"], result["workflows.secrets"]]) {
					expect(secrets).not.toHaveProperty("NEXT_PUBLIC_ACCOUNT_INPUT_COPY_ENABLED");
					expect(secrets.VIDEO_RUNTIME_CONFIG ?? "").not.toContain("ACCOUNT_INPUT_COPY_ENABLED");
				}
			}
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"publishes the authenticated customer entry by default without inventing approvals in %s",
		(profile) => {
			const result = artifacts(profile);
			for (const name of ["website", "workflows"] as const) {
				expect(result[name].vars).toMatchObject({ RUMPELSTILTSKIN_ENABLED: "true" });
				const policy = parseVideoRuntimeConfig(result[`${name}.secrets`].VIDEO_RUNTIME_CONFIG);
				expect(policy.RUMPELSTILTSKIN_ACCESS).toBe("authenticated");
				for (const key of VIDEO_PRIVATE_REFERENCE_ENVIRONMENT_KEYS) {
					expect(result[`${name}.secrets`]).not.toHaveProperty(key);
					expect(result[name].vars).not.toHaveProperty(key);
				}
			}
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"keeps an explicit customer kill switch closed in %s",
		(profile) => {
			const result = artifacts(profile, { RUMPELSTILTSKIN_ENABLED: "false" });
			for (const name of ["website", "workflows"] as const)
				expect(result[name].vars).toMatchObject({ RUMPELSTILTSKIN_ENABLED: "false" });
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"mirrors private reference approvals without reviving ordinary retired access fields in %s",
		(profile) => {
			const input: Record<string, string> = {
				...multiModelVideoEnvironment,
				...rumpelstiltskinEnvironmentFixture(),
				VIDEO_V1_ACCESS: "authenticated",
				VIDEO_V1_ALLOWED_USER_IDS: "obsolete-ordinary-users",
				VIDEO_MODEL_ALLOWED_OPTIONS: "obsolete-ordinary-options",
			};
			const result = artifacts(profile, packVideoRuntimeEnvironment(input));
			for (const name of ["website", "workflows"] as const) {
				const secrets = result[`${name}.secrets`];
				expect(result[name].vars).toMatchObject({ RUMPELSTILTSKIN_ENABLED: "true" });
				expect(secrets).not.toHaveProperty("RUMPELSTILTSKIN_ENABLED");
				const policy = parseVideoRuntimeConfig(secrets.VIDEO_RUNTIME_CONFIG);
				expect(policy.RUMPELSTILTSKIN_ACCESS).toBe("authenticated");
				for (const key of VIDEO_PRIVATE_REFERENCE_ENVIRONMENT_KEYS) {
					expect(secrets[key]).toBe(input[key]);
					expect(result[name].vars).not.toHaveProperty(key);
					expect(policy).not.toHaveProperty(key);
				}
				for (const key of ["VIDEO_V1_ALLOWED_USER_IDS", "VIDEO_MODEL_ALLOWED_OPTIONS"])
					expect(policy).not.toHaveProperty(key);
			}
			if (profile === "hybrid") {
				const container = JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV);
				for (const key of VIDEO_PRIVATE_REFERENCE_ENVIRONMENT_KEYS)
					expect(container[key]).toBe(input[key]);
				for (const key of ["VIDEO_V1_ALLOWED_USER_IDS", "VIDEO_MODEL_ALLOWED_OPTIONS"])
					expect(container).not.toHaveProperty(key);
			}
		},
	);
	it("preserves an explicit packed internal rollback scope instead of replacing it with defaults", () => {
		const result = artifacts("workers", {
			VIDEO_RUNTIME_CONFIG: JSON.stringify({
				RUMPELSTILTSKIN_ACCESS: "internal",
				RUMPELSTILTSKIN_ALLOWED_USER_IDS: "synthetic-rollback-user",
			}),
		});
		expect(parseVideoRuntimeConfig(result["website.secrets"].VIDEO_RUNTIME_CONFIG)).toMatchObject({
			RUMPELSTILTSKIN_ACCESS: "internal",
			RUMPELSTILTSKIN_ALLOWED_USER_IDS: "synthetic-rollback-user",
		});
	});
	it("does not inherit an old private reference from the jobs template", () => {
		expect(() =>
			artifacts("workers", {}, { RUMPELSTILTSKIN_APPROVED_MOTION_REFERENCE: "stale-private" }),
		).toThrow(/^VIDEO_RUNTIME_TEMPLATE_CONFLICT$/);
	});
	it.each(["workers", "hybrid"] as const)(
		"drops obsolete private access fields from every newly prepared %s runtime",
		(profile) => {
			const legacy = {
				VIDEO_V1_ALLOWED_USER_IDS: "obsolete-user-fixture",
				VIDEO_MODEL_ALLOWED_OPTIONS: "obsolete-option-format",
			};
			const result = artifacts(
				profile,
				{
					...multiModelVideoEnvironment,
					VIDEO_RUNTIME_CONFIG: JSON.stringify(legacy),
				},
				{
					VIDEO_V1_ALLOWED_USER_IDS: "different-obsolete-template-user",
					VIDEO_MODEL_ALLOWED_OPTIONS: "different-obsolete-template-options",
				},
			);
			for (const name of ["website", "workflows"] as const) {
				const policy = parseVideoRuntimeConfig(result[`${name}.secrets`].VIDEO_RUNTIME_CONFIG);
				expect(policy.VIDEO_MODEL_CONTRACT_VERSION).toBe(VIDEO_MODEL_CATALOG_VERSION);
				for (const key of Object.keys(legacy)) {
					expect(policy).not.toHaveProperty(key);
					expect(result[name].vars).not.toHaveProperty(key);
					expect(result[`${name}.secrets`]).not.toHaveProperty(key);
				}
			}
			if (profile === "hybrid") {
				const container = JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV);
				for (const key of Object.keys(legacy)) expect(container).not.toHaveProperty(key);
			}
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"mirrors only the approved ordinary access change to both %s Workers",
		(profile) => {
			const input = packVideoRuntimeEnvironment({
				...multiModelVideoEnvironment,
				VIDEO_PRICE_ACCEPTED_VERSION: "kie-public-2026-10-04.3",
				HOTEL_LOBBY_DUO_ACCESS: "internal",
				HOTEL_LOBBY_DUO_PRICE_VALID_UNTIL: "2100-01-01T00:00:00.000Z",
				RAINDANCE_ACCESS: "internal",
			});
			const prepared = parseEnv(
				readCloudflareBuildEnvironment({
					CLOUDFLARE_PRODUCTION_ENV: "VIDEO_V1_ENABLED=true",
					VIDEO_RUNTIME_CONFIG: input.VIDEO_RUNTIME_CONFIG,
					VIDEO_V1_BUILD_ACCESS: "authenticated",
					VIDEO_V1_BUILD_PRICE_VERSION: VIDEO_SUPPLIER_PRICE_VERSION,
					VIDEO_V1_BUILD_PRICE_BASIS: "new-public-supplier-source",
					VIDEO_V1_BUILD_PRICE_EXPIRY: "none",
				}),
			);
			const result = artifacts(profile, {
				...input,
				VIDEO_RUNTIME_CONFIG: prepared.VIDEO_RUNTIME_CONFIG!,
				VIDEO_V1_BUILD_ACCESS: "authenticated",
				VIDEO_V1_BUILD_PRICE_VERSION: VIDEO_SUPPLIER_PRICE_VERSION,
				VIDEO_V1_BUILD_PRICE_BASIS: "new-public-supplier-source",
				VIDEO_V1_BUILD_PRICE_EXPIRY: "none",
			});
			const expectedPolicy = {
				...parseVideoRuntimeConfig(input.VIDEO_RUNTIME_CONFIG),
				RUMPELSTILTSKIN_ACCESS: "authenticated",
				VIDEO_V1_ACCESS: "authenticated",
				VIDEO_PRICE_ACCEPTED_VERSION: VIDEO_SUPPLIER_PRICE_VERSION,
				VIDEO_PRICE_BASIS: `${multiModelVideoEnvironment.VIDEO_PRICE_BASIS}; new-public-supplier-source`,
			};
			for (const name of ["website", "workflows"] as const) {
				expect(parseVideoRuntimeConfig(result[`${name}.secrets`].VIDEO_RUNTIME_CONFIG)).toEqual(
					expectedPolicy,
				);
				expect(result[name].vars).toMatchObject({ VIDEO_V1_ENABLED: "true" });
				expect(result[name].vars).not.toHaveProperty("VIDEO_V1_BUILD_ACCESS");
				expect(result[`${name}.secrets`]).not.toHaveProperty("VIDEO_V1_BUILD_ACCESS");
				for (const key of [
					"VIDEO_V1_BUILD_PRICE_VERSION",
					"VIDEO_V1_BUILD_PRICE_BASIS",
					"VIDEO_V1_BUILD_PRICE_EXPIRY",
				]) {
					expect(result[name].vars).not.toHaveProperty(key);
					expect(result[`${name}.secrets`]).not.toHaveProperty(key);
				}
			}
			if (profile === "hybrid") {
				const container = JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV);
				expect(container.VIDEO_V1_ACCESS).toBe("authenticated");
				expect(container).not.toHaveProperty("VIDEO_V1_BUILD_ACCESS");
				expect(container).not.toHaveProperty("VIDEO_V1_BUILD_PRICE_VERSION");
				expect(container).not.toHaveProperty("VIDEO_V1_BUILD_PRICE_BASIS");
				expect(container).not.toHaveProperty("VIDEO_V1_BUILD_PRICE_EXPIRY");
			}
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"keeps the template closed with ordinary video enabled in %s",
		(profile) => {
			const result = artifacts(profile, {
				...multiModelVideoEnvironment,
				HOTEL_LOBBY_DUO_BUILD_ENABLED: "true",
			});
			for (const name of ["website", "workflows"] as const) {
				expect(result[name].vars).toMatchObject({
					VIDEO_V1_ENABLED: "true",
					HOTEL_LOBBY_DUO_ENABLED: "false",
				});
				expect(result[`${name}.secrets`]).not.toHaveProperty("HOTEL_LOBBY_DUO_BUILD_ENABLED");
			}
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"mirrors an independently approved template switch and private cost policy in %s",
		(profile) => {
			const input = {
				...multiModelVideoEnvironment,
				HOTEL_LOBBY_DUO_ENABLED: "true",
				HOTEL_LOBBY_DUO_ACCESS: "authenticated",
				HOTEL_LOBBY_DUO_ACCEPTED_TEMPLATE_VERSION: HOTEL_LOBBY_TEMPLATE_VERSION,
				HOTEL_LOBBY_DUO_PRICE_VERSION: HOTEL_LOBBY_PRICE_VERSION,
				HOTEL_LOBBY_DUO_PRICE_BASIS: "HYPOTHETICAL_TEST_ONLY",
				HOTEL_LOBBY_DUO_PRICE_VALID_UNTIL: "2100-01-01T00:00:00Z",
				HOTEL_LOBBY_DUO_PRICE_MARKUP_BPS: "20000",
				HOTEL_LOBBY_DUO_PAYMENT_FEE_BPS: "750",
				HOTEL_LOBBY_DUO_PAYMENT_COST_BASIS: "HYPOTHETICAL_TEST_ONLY_PAYMENT_BUDGET",
				HOTEL_LOBBY_DUO_COST_POLICY_VERSION: HOTEL_LOBBY_SAFETY_POLICY_VERSION,
				HOTEL_LOBBY_DUO_TEXT_COST_RULE_VERSION: createVideoTextSafetyProfile().ruleVersion,
				HOTEL_LOBBY_DUO_TEXT_COST_BASIS: "HYPOTHETICAL_TEST_ONLY_FREE_REVIEW",
				HOTEL_LOBBY_DUO_TEXT_REVIEW_COST_MICROS: "0",
				HOTEL_LOBBY_DUO_SCENE_PROVIDER_COST_MICROS: "20000",
				HOTEL_LOBBY_DUO_INPUT_REVIEW_COST_MICROS: "1000",
				HOTEL_LOBBY_DUO_SCENE_REVIEW_COST_MICROS: "1000",
				HOTEL_LOBBY_DUO_ADDITIONAL_RUNTIME_COST_MICROS: "2000",
				HOTEL_LOBBY_DUO_ADDITIONAL_STORAGE_COST_MICROS: "3000",
			};
			const packedInput = packVideoRuntimeEnvironment(input);
			const overridden = parseEnv(
				readCloudflareBuildEnvironment({
					CLOUDFLARE_PRODUCTION_ENV: "VIDEO_V1_ENABLED=true\nHOTEL_LOBBY_DUO_ENABLED=false",
					VIDEO_RUNTIME_CONFIG: packedInput.VIDEO_RUNTIME_CONFIG,
					HOTEL_LOBBY_DUO_BUILD_ENABLED: "true",
				}),
			);
			expect(overridden.HOTEL_LOBBY_DUO_ENABLED).toBe("true");
			const result = artifacts(profile, packedInput);
			for (const name of ["website", "workflows"] as const) {
				expect(result[name].vars).toMatchObject({
					VIDEO_V1_ENABLED: "true",
					HOTEL_LOBBY_DUO_ENABLED: "true",
				});
				expect(result[`${name}.secrets`]).not.toHaveProperty("HOTEL_LOBBY_DUO_ENABLED");
				const policy = parseVideoRuntimeConfig(result[`${name}.secrets`].VIDEO_RUNTIME_CONFIG);
				expect(policy).toMatchObject({
					HOTEL_LOBBY_DUO_ACCESS: "authenticated",
					HOTEL_LOBBY_DUO_PRICE_VERSION: HOTEL_LOBBY_PRICE_VERSION,
					HOTEL_LOBBY_DUO_PRICE_MARKUP_BPS: "20000",
					HOTEL_LOBBY_DUO_PAYMENT_FEE_BPS: "750",
					HOTEL_LOBBY_DUO_PAYMENT_COST_BASIS: "HYPOTHETICAL_TEST_ONLY_PAYMENT_BUDGET",
				});
				expect(policy).not.toHaveProperty("HOTEL_LOBBY_DUO_ENABLED");
				expect(result[name].vars).not.toHaveProperty("HOTEL_LOBBY_DUO_ACCESS");
			}
			if (profile === "hybrid") {
				const {
					VIDEO_PRICE_VALID_UNTIL: _videoExpiry,
					HOTEL_LOBBY_DUO_PRICE_VALID_UNTIL: _effectExpiry,
					VIDEO_V1_PROVIDER_CONCURRENCY: _providerCapacity,
					...activeInput
				} = input;
				const runtime = JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV);
				expect(runtime).toMatchObject(activeInput);
				expect(runtime).not.toHaveProperty("VIDEO_V1_PROVIDER_CONCURRENCY");
			}
			const expiredInput = {
				...input,
				HOTEL_LOBBY_DUO_PRICE_VALID_UNTIL: "2000-01-01T00:00:00Z",
				RAINDANCE_ENABLED: "true",
				RAINDANCE_ACCEPTED_TEMPLATE_VERSION: RAINDANCE_TEMPLATE_VERSION,
			};
			const expiredArtifacts = artifacts(profile, packVideoRuntimeEnvironment(expiredInput));
			for (const name of ["website", "workflows"] as const) {
				expect(expiredArtifacts[name].vars).toMatchObject({ HOTEL_LOBBY_DUO_ENABLED: "true" });
				const runtime = expandVideoRuntimeEnvironment({
					...expiredArtifacts[`${name}.secrets`],
					...(expiredArtifacts[name].vars as Record<string, string>),
				});
				expect(runtime).not.toHaveProperty("HOTEL_LOBBY_DUO_PRICE_VALID_UNTIL");
				const options = assessOptionalVideoEffectOptions(runtime);
				for (const index of [0, 2, 4])
					expect(options[index]).toMatchObject({
						available: true,
						reasons: [],
					});
			}
		},
	);
	it("prepares unavailable templates without changing their flags and still rejects conflicting policy", () => {
		for (const overrides of [
			{ HOTEL_LOBBY_DUO_ENABLED: "true" },
			{ ...multiModelVideoEnvironment, HOTEL_LOBBY_DUO_ENABLED: "true" },
		]) {
			const result = artifacts("workers", overrides);
			for (const name of ["website", "workflows"] as const)
				expect(result[name].vars).toMatchObject({ HOTEL_LOBBY_DUO_ENABLED: "true" });
		}
		expect(() =>
			artifacts("workers", {
				HOTEL_LOBBY_DUO_PRICE_BASIS: "flat",
				VIDEO_RUNTIME_CONFIG: JSON.stringify({ HOTEL_LOBBY_DUO_PRICE_BASIS: "packed" }),
			}),
		).toThrow("VIDEO_RUNTIME_CONFIG_CONFLICT");
	});
	it.each(["workers", "hybrid"] as const)(
		"keeps the build-only video flag out of %s runtime artifacts",
		(profile) => {
			const result = artifacts(profile, {
				VIDEO_V1_BUILD_ENABLED: "true",
				VIDEO_V1_BUILD_ACCESS: "authenticated",
				HOTEL_LOBBY_DUO_RUNTIME_CONFIG: '{"HOTEL_LOBBY_DUO_ACCESS":"authenticated"}',
			});
			for (const name of ["website", "workflows"] as const) {
				expect(result[name].vars).toMatchObject({ VIDEO_V1_ENABLED: "false" });
				expect(result[name].vars).not.toHaveProperty("VIDEO_V1_BUILD_ENABLED");
				expect(result[name].vars).not.toHaveProperty("VIDEO_V1_BUILD_ACCESS");
				expect(result[`${name}.secrets`]).not.toHaveProperty("VIDEO_V1_BUILD_ENABLED");
				expect(result[`${name}.secrets`]).not.toHaveProperty("VIDEO_V1_BUILD_ACCESS");
				expect(result[name].vars).not.toHaveProperty("HOTEL_LOBBY_DUO_RUNTIME_CONFIG");
				expect(result[`${name}.secrets`]).not.toHaveProperty("HOTEL_LOBBY_DUO_RUNTIME_CONFIG");
			}
			if (profile === "hybrid")
				expect(JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV)).not.toHaveProperty(
					"VIDEO_V1_BUILD_ENABLED",
				);
			if (profile === "hybrid")
				expect(JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV)).not.toHaveProperty(
					"VIDEO_V1_BUILD_ACCESS",
				);
			if (profile === "hybrid")
				expect(JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV)).not.toHaveProperty(
					"HOTEL_LOBBY_DUO_RUNTIME_CONFIG",
				);
		},
	);
	it("rejects conflicting template video policies while removing identical legacy vars", () => {
		expect(() => artifacts("workers", {}, { VIDEO_V1_ACCESS: "public" })).toThrow(
			"VIDEO_RUNTIME_TEMPLATE_CONFLICT",
		);
		expect(() => artifacts("workers", {}, { VIDEO_RUNTIME_CONFIG: "{}" })).toThrow(
			"VIDEO_RUNTIME_TEMPLATE_CONFLICT",
		);
		const result = artifacts(
			"workers",
			{},
			{
				VIDEO_V1_ACCESS: "internal",
				VIDEO_V1_BUILD_ENABLED: "true",
				VIDEO_V1_BUILD_ACCESS: "authenticated",
			},
		);
		expect(result.workflows.vars).not.toHaveProperty("VIDEO_V1_ACCESS");
		expect(result.workflows.vars).not.toHaveProperty("VIDEO_V1_BUILD_ENABLED");
		expect(result.workflows.vars).not.toHaveProperty("VIDEO_V1_BUILD_ACCESS");
		expect(result.workflows.vars).toMatchObject({ VIDEO_V1_ENABLED: "false" });
		expect(parseVideoRuntimeConfig(result["workflows.secrets"].VIDEO_RUNTIME_CONFIG)).toEqual({
			RUMPELSTILTSKIN_ACCESS: "authenticated",
			VIDEO_V1_ACCESS: "internal",
		});
	});
	it.each(["workers", "hybrid"] as const)(
		"packs all video policy privately and accepts packed-only input for %s",
		(profile) => {
			const input = {
				...multiModelVideoEnvironment,
			};
			const flat = artifacts(profile, input);
			const packed = artifacts(profile, packVideoRuntimeEnvironment(input));
			const normalize = (value: typeof packed) => {
				const runtime =
					profile === "hybrid" ? JSON.parse(value["workflows.secrets"].JOBS_RUNTIME_ENV) : {};
				delete runtime.VIDEO_V1_PROVIDER_CONCURRENCY;
				return {
					...value,
					"workflows.secrets": {
						...value["workflows.secrets"],
						...(profile === "hybrid" ? { JOBS_RUNTIME_ENV: runtime } : {}),
					},
				};
			};
			expect(normalize(packed)).toEqual(normalize(flat));
			if (profile === "hybrid")
				expect(JSON.parse(packed["workflows.secrets"].JOBS_RUNTIME_ENV)).not.toHaveProperty(
					"VIDEO_V1_PROVIDER_CONCURRENCY",
				);
			for (const name of ["website", "workflows"] as const) {
				const secrets = packed[`${name}.secrets`];
				const policy = parseVideoRuntimeConfig(secrets.VIDEO_RUNTIME_CONFIG);
				expect(policy).toMatchObject({
					VIDEO_V1_ACCESS: "internal",
					VIDEO_V1_UPLOAD_CORS_READY: "true",
				});
				for (const key of VIDEO_RUNTIME_ENVIRONMENT_KEYS) {
					expect(secrets).not.toHaveProperty(key);
					expect(packed[name].vars).not.toHaveProperty(key);
				}
				expect(policy).not.toHaveProperty("VIDEO_V1_ENABLED");
				expect(policy).not.toHaveProperty("SEEAPI_API_KEY");
				expect(packed[name].vars).toMatchObject({ VIDEO_V1_ENABLED: "true" });
				expect(packed[name].vars).not.toHaveProperty("VIDEO_RUNTIME_CONFIG");
			}
			if (profile === "hybrid") {
				const {
					VIDEO_PRICE_VALID_UNTIL: _expiry,
					VIDEO_V1_PROVIDER_CONCURRENCY: _providerCapacity,
					...activeInput
				} = input;
				expect(JSON.parse(packed["workflows.secrets"].JOBS_RUNTIME_ENV)).toMatchObject(activeInput);
			}
		},
	);
	it("refuses conflicting packed policy before preparing artifacts", () => {
		expect(() =>
			artifacts("workers", {
				VIDEO_RUNTIME_CONFIG: '{"VIDEO_V1_ACCESS":"internal"}',
				VIDEO_V1_ACCESS: "public",
			}),
		).toThrow("VIDEO_RUNTIME_CONFIG_CONFLICT");
	});
	it("fits nineteen video policy fields into one binding without opening video", () => {
		const policy = Object.fromEntries(
			VIDEO_RUNTIME_ENVIRONMENT_KEYS.slice(0, 19).map((key) => [key, "fixture"]),
		);
		policy.VIDEO_V1_ACCESS = "internal";
		policy.RUMPELSTILTSKIN_ACCESS = "authenticated";
		const base = artifacts("workers");
		const next = artifacts("workers", policy);
		for (const name of ["website", "workflows"] as const) {
			expect(Object.keys(next[`${name}.secrets`]).length).toBe(
				Object.keys(base[`${name}.secrets`]).length,
			);
			expect(next[name].vars).toMatchObject({ VIDEO_V1_ENABLED: "false" });
		}
	});
	it.each(["workers", "hybrid"] as const)(
		"replaces twelve model bindings with one for %s",
		(profile) => {
			const flags = Object.fromEntries(
				Object.values(EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS).map((key, index) => [
					key,
					index % 2 ? "false" : "true",
				]),
			);
			const baseline = artifacts(profile);
			const packed = artifacts(profile, flags);
			for (const name of ["website.secrets", "workflows.secrets"] as const) {
				expect(parseEzPicImageModelFlags(packed[name].MEDIA_IMAGE_MODEL_FLAGS)).toEqual(flags);
				for (const key of Object.keys(flags)) expect(packed[name]).not.toHaveProperty(key);
				expect(Object.keys(packed[name]).length).toBe(Object.keys(baseline[name]).length + 1);
			}
		},
	);
	it("counts the packed binding toward the unchanged 128 limit", () => {
		const flags = Object.fromEntries(
			Object.values(EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS).map((key) => [key, "false"]),
		);
		const baseline = artifacts("workers", flags);
		const count =
			Object.keys(baseline.website.vars as object).length +
			Object.keys(baseline["website.secrets"]).length;
		const extras = Object.fromEntries(
			Array.from({ length: 128 - count }, (_, index) => [`EXTRA_${index}`, "value"]),
		);
		expect(() => artifacts("workers", { ...flags, ...extras })).not.toThrow();
		expect(() => artifacts("workers", { ...flags, ...extras, ONE_TOO_MANY: "value" })).toThrow(
			"WORKER_TEXT_BINDING_LIMIT",
		);
	});
	it.each(["workers", "hybrid"] as const)(
		"binds direct private video runtime in actual %s artifacts with admission closed",
		(profile) => {
			const result = artifacts(profile);
			const name = `ezpic-video-v1-${profile}-production`;
			expect(result.website.workflows).toEqual([
				{
					name,
					binding: "VIDEO_WORKFLOW",
					class_name: "VideoGenerationWorkflowV1",
					script_name: profileSettings(profile, "production").jobsName,
				},
			]);
			expect(result.workflows.workflows).toContainEqual({
				name,
				binding: "VIDEO_WORKFLOW",
				class_name: "VideoGenerationWorkflowV1",
			});
			for (const config of [result.website, result.workflows]) {
				expect(config.vars).toMatchObject({
					VIDEO_V1_ENABLED: "false",
				});
				expect(config.vars).not.toHaveProperty("VIDEO_V1_ACCESS");
				expect(config.hyperdrive).toEqual([{ binding: "HYPERDRIVE", id: "a".repeat(32) }]);
				expect(config.r2_buckets).toContainEqual({
					binding: "VIDEO_MEDIA_BUCKET",
					bucket_name: "private-media",
				});
				expect(config.compatibility_flags).toContain("global_fetch_strictly_public");
			}
		},
	);
	it("fails closed when enabling video without pricing and actual service configuration", () => {
		expect(() => artifacts("workers", { VIDEO_V1_ENABLED: "true" })).toThrow("VIDEO_V1_NOT_READY");
	});
	it.each(["workers", "hybrid"] as const)(
		"accepts current multi-model readiness without retired single-model fields for %s",
		(profile) => {
			const result = artifacts(profile, multiModelVideoEnvironment);
			for (const config of [result.website, result.workflows])
				expect(config.vars).toMatchObject({
					VIDEO_V1_ENABLED: "true",
				});
			expect(result["website.secrets"]).not.toHaveProperty("VIDEO_V1_CREDITS");
			expect(result["website.secrets"]).not.toHaveProperty("VIDEO_V1_MODEL_CONTRACT_VERSION");
		},
	);
	it.each([
		[{ VIDEO_MODEL_CONTRACT_VERSION: "" }, "VIDEO_MODEL_CONTRACT_NOT_CONFIRMED"],
		[{ VIDEO_SEEAPI_CALLBACK_SECRET: "" }, "VIDEO_SEEAPI_CALLBACK_NOT_CONFIGURED"],
		[{ VIDEO_V1_UPLOAD_CORS_READY: "false" }, "VIDEO_BINDING_UPLOADCORS_NOT_READY"],
	] as const)("keeps current video safety gates closed for %j", (overrides, reason) => {
		expect(() => artifacts("workers", { ...multiModelVideoEnvironment, ...overrides })).toThrow(
			reason,
		);
	});
	it.each(["workers", "hybrid"] as const)(
		"keeps %s intake ready while provider execution capacity awaits configuration",
		(profile) => {
			const result = artifacts(profile, {
				...multiModelVideoEnvironment,
				VIDEO_V1_PROVIDER_CONCURRENCY: "",
			});
			for (const config of [result.website, result.workflows])
				expect(config.vars).toMatchObject({ VIDEO_V1_ENABLED: "true" });
		},
	);
	it.each(["workers", "hybrid"] as const)(
		"excludes retired moderation from every %s runtime while preserving active provider secrets",
		(profile) => {
			const active = {
				MEDIA_SAFETY_ADAPTER: "configured",
				VIDEO_V1_TEXT_SAFETY_ADAPTER: "waffo",
				VIDEO_V1_IMAGE_SAFETY_ADAPTER: "seeapi",
				VIDEO_V1_VIDEO_SAFETY_ADAPTER: "seeapi",
				WAFFO_MERCHANT_ID: "active-merchant",
				WAFFO_PRIVATE_KEY: "active-waffo-secret",
				SEEAPI_API_KEY: "active-seeapi-secret",
				OPENAI_API_KEY: "unrelated-openai-secret",
			};
			const result = artifacts(profile, { ...retiredModerationEnvironment, ...active });
			const environments: Record<string, string>[] = [
				result["website.secrets"],
				result["workflows.secrets"],
			];
			if (profile === "hybrid")
				environments.push(JSON.parse(result["workflows.secrets"].JOBS_RUNTIME_ENV));
			for (const environment of environments) {
				expect(expandVideoRuntimeEnvironment(environment)).toMatchObject(active);
				for (const key of Object.keys(retiredModerationEnvironment))
					expect(environment).not.toHaveProperty(key);
			}
		},
	);
	it("fits both Starter payment identifiers in two remaining private bindings", () => {
		const source = "PAYPAL_ENVIRONMENT=live\nWAFFO_ENVIRONMENT=prod";
		const bindings = {
			PAYPAL_PLAN_ID_STARTER_MONTHLY: "P-STARTERFIXTURE",
			WAFFO_PRODUCT_ID_STARTER_MONTHLY: `PROD_${"s".repeat(22)}`,
		};
		const count = (result: ReturnType<typeof artifacts>, target: "website" | "workflows") =>
			Object.keys(result[target].vars ?? {}).length +
			Object.keys(result[`${target}.secrets`]).length;
		const before = artifacts("workers", { PAYPAL_ENVIRONMENT: "live", WAFFO_ENVIRONMENT: "prod" });
		const used = Math.max(count(before, "website"), count(before, "workflows"));
		const extras = Object.fromEntries(
			Array.from({ length: 126 - used }, (_, index) => [`EXTRA_${index}`, "value"]),
		);
		const merged = readCloudflareBuildEnvironment({
			CLOUDFLARE_PRODUCTION_ENV: source,
			STARTER_PLAN_BINDINGS: JSON.stringify(bindings),
		});
		const prepared = Object.fromEntries(
			Object.entries(parseEnv(merged)).filter(
				(entry): entry is [string, string] => typeof entry[1] === "string",
			),
		);
		const result = artifacts("workers", { ...extras, ...prepared });
		for (const target of ["website", "workflows"] as const) {
			expect(count(result, target)).toBe(count(before, target) + Object.keys(extras).length + 2);
			expect(result[`${target}.secrets`]).toMatchObject(bindings);
			expect(JSON.stringify(result[target])).not.toContain("STARTER");
		}
	});
	it("rejects more than 128 text bindings before uploading either Worker", () => {
		const extras = Object.fromEntries(
			Array.from({ length: 128 }, (_, index) => [`EXTRA_${index}`, "value"]),
		);
		expect(() => artifacts("workers", extras)).toThrow("WORKER_TEXT_BINDING_LIMIT");
	});
	it("enables the website workers.dev address only for an explicitly configured callback origin", () => {
		const webhookOrigin = "https://ezimageai-site-production.account.workers.dev";
		expect(artifacts("workers").website.workers_dev).toBe(false);
		const value = artifacts("workers", { PAYMENT_WEBHOOK_INGRESS_ORIGIN: webhookOrigin });
		expect(value.website.workers_dev).toBe(true);
		expect(value.website.vars).toMatchObject({ PAYMENT_WEBHOOK_INGRESS_ORIGIN: webhookOrigin });
		expect(value["website.secrets"]).not.toHaveProperty("PAYMENT_WEBHOOK_INGRESS_ORIGIN");
	});
	it.each([
		"http://ezimageai-site-production.account.workers.dev",
		"https://ezimageai-site-production.other-account.workers.dev",
		"https://another.account.workers.dev",
		"https://ezimageai-site-production.account.workers.dev/api/webhooks/payments",
		"https://ezimageai-site-production.account.workers.dev?unexpected=1",
	])("rejects a callback origin outside this website and Workers account: %s", (webhookOrigin) => {
		expect(() => artifacts("workers", { PAYMENT_WEBHOOK_INGRESS_ORIGIN: webhookOrigin })).toThrow(
			"INVALID_PAYMENT_WEBHOOK_INGRESS_ORIGIN",
		);
	});
	it.each(["workers", "hybrid"] as const)(
		"binds dispatch and job notifications to the selected %s runtime",
		(profile) => {
			const value = artifacts(profile);
			const { jobsName, websiteName } = profileSettings(profile, "production");
			expect(value.website.services).toEqual([
				{ binding: "WORKER_SELF_REFERENCE", service: websiteName },
				{ binding: "JOBS_DISPATCH", service: jobsName },
			]);
			expect(value.workflows.services).toEqual([
				{ binding: "JOBS_CONTROL", service: jobsName, entrypoint: "ControlExecutor" },
				{ binding: "JOBS_TRANSFER", service: jobsName, entrypoint: "TransferExecutor" },
			]);
			expect(value.website.durable_objects).toMatchObject({
				bindings: expect.arrayContaining([
					{ name: "NEXT_CACHE_DO_QUEUE", class_name: "DOQueueHandler" },
					{ name: "MEDIA_JOB_EVENTS", class_name: "MediaJobEvents", script_name: jobsName },
				]),
			});
			expect(value.workflows.durable_objects).toMatchObject({
				bindings: expect.arrayContaining([
					{ name: "MEDIA_JOB_EVENTS", class_name: "MediaJobEvents" },
					profile === "workers"
						? { name: "JOBS_EXECUTOR", class_name: "WorkerJobs" }
						: { name: "JOBS_RUNTIME", class_name: "JobsContainer" },
				]),
			});
			expect(value.workflows.migrations).toContainEqual({
				tag: "media-job-events-v1",
				new_sqlite_classes: ["MediaJobEvents"],
			});
		},
	);
	it("builds the default pair without Containers and without public secrets", () => {
		const value = artifacts("workers");
		for (const config of [value.website, value.workflows]) {
			expect(config.containers).toBeUndefined();
			expect(config.compatibility_flags).toContain("global_fetch_strictly_public");
			expect(JSON.stringify(config)).not.toContain("private-auth-secret");
			expect(JSON.stringify(config)).not.toContain("postgresql:");
		}
		expect(value["website.secrets"]).not.toHaveProperty("DATABASE_URL");
		expect(value["website.secrets"]).not.toHaveProperty("EZPIC_RUNTIME");
		expect(value["workflows.secrets"]).not.toHaveProperty("EZPIC_RUNTIME");
	});
	it("keeps the existing hybrid migration history and Node secret injection", () => {
		const value = artifacts("hybrid");
		expect(value.website.containers).toBeUndefined();
		expect(value.workflows.containers).toHaveLength(1);
		expect(value.workflows.migrations).toEqual([
			{ tag: "v1", new_sqlite_classes: ["JobsContainer"] },
			{ tag: "media-job-events-v1", new_sqlite_classes: ["MediaJobEvents"] },
		]);
		const secrets = value["workflows.secrets"];
		expect(secrets).toHaveProperty("JOBS_RUNTIME_ENV");
		expect(JSON.parse(secrets.JOBS_RUNTIME_ENV)).toMatchObject({ EZPIC_RUNTIME: "node" });
	});
	it("rejects mismatched task endpoints and shared media/cache buckets", () => {
		expect(() =>
			artifacts("workers", {
				WORKFLOWS_DISPATCH_URL:
					"https://ezpic-workflows-production.account.workers.dev/internal/dispatch",
			}),
		).toThrow("WORKFLOWS_DISPATCH_PROFILE_MISMATCH");
		expect(() => artifacts("workers", { CLOUDFLARE_WEB_CACHE_BUCKET: "private-media" })).toThrow(
			"WEBSITE_CACHE_MUST_USE_SEPARATE_BUCKET",
		);
		expect(() => artifacts("workers", { CLOUDFLARE_HYPERDRIVE_ID: "0".repeat(32) })).toThrow(
			"CLOUDFLARE_HYPERDRIVE_ID_REQUIRED",
		);
	});
});
