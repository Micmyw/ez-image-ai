import { z } from "zod";

import {
	parseMediaEnabledProviders,
	usesHyperdriveDatabase,
	validateServerEnvironment,
} from "./env";
import type { EzPicProductKey } from "./image-product-contract";
import { EZPIC_PRODUCT_KEYS } from "./product";
import { assertWorkflowsConfiguration } from "./workflows";

const environmentNameSchema = z.enum(["development", "test", "staging", "production"]);
const resourceIdSchema = z
	.string()
	.trim()
	.min(3)
	.max(160)
	.regex(/^[A-Za-z0-9][A-Za-z0-9:._/-]*$/, "Invalid non-secret resource identifier");

const environmentManifestSchema = z
	.object({
		environment: environmentNameSchema,
		environmentId: resourceIdSchema,
		resources: z
			.object({
				database: resourceIdSchema,
				mediaBucket: resourceIdSchema,
				stripeWebhookScope: resourceIdSchema.optional(),
				workflowEnvironment: resourceIdSchema,
				posthogProject: resourceIdSchema.optional(),
				sentryEnvironment: resourceIdSchema,
				mailProvider: resourceIdSchema,
			})
			.strict(),
	})
	.strict();

const environmentMatrixSchema = z
	.object({
		version: z.literal(1),
		environments: z.array(environmentManifestSchema).length(4),
	})
	.strict()
	.superRefine((matrix, context) => {
		const required = environmentNameSchema.options;
		for (const environment of required) {
			const count = matrix.environments.filter((item) => item.environment === environment).length;
			if (count !== 1) {
				context.addIssue({
					code: "custom",
					path: ["environments"],
					message: `${environment} must appear exactly once`,
				});
			}
		}

		assertUniqueMatrixValues(
			matrix.environments.map((item) => item.environmentId),
			"environmentId",
			context,
		);
		for (const resource of [
			"database",
			"mediaBucket",
			"workflowEnvironment",
			"sentryEnvironment",
			"mailProvider",
		] as const) {
			assertUniqueMatrixValues(
				matrix.environments.map((item) => item.resources[resource]),
				resource,
				context,
			);
		}
		assertUniqueMatrixValues(
			matrix.environments.flatMap((item) =>
				item.resources.stripeWebhookScope ? [item.resources.stripeWebhookScope] : [],
			),
			"stripeWebhookScope",
			context,
		);
	});

export type EzPicEnvironmentMatrix = z.infer<typeof environmentMatrixSchema>;

export interface EzPicLaunchEnvironment {
	environment: "staging" | "production";
	environmentId: string;
	deploymentVersion: string;
	origins: { saas: string };
	resources: {
		database: string;
		mediaBucket: string;
		stripeWebhookScope?: string;
		workflowEnvironment: string;
		posthogProject?: string;
		sentryEnvironment: string;
		mailProvider: string;
	};
	controls: {
		generationEnabled: boolean;
		minimaxH3ImageEnabled: boolean;
		seedream55ImageEnabled: boolean;
		nanoBanana2LiteEnabled: boolean;
		nanoBananaEnabled: boolean;
		nanoBanana2Enabled: boolean;
		nanoBanana3Enabled: boolean;
		nanoBananaProEnabled: boolean;
		gptImage15Enabled: boolean;
		gptImage2Enabled: boolean;
		gptImage25FlareEnabled: boolean;
		gptImage25SunburstEnabled: boolean;
		gptImage26FlareEnabled: boolean;
		gptImage26SunburstEnabled: boolean;
		seedream4Enabled: boolean;
		seedream45Enabled: boolean;
		seedream5LiteEnabled: boolean;
		seedream5ProEnabled: boolean;
		alerts: {
			errorRateBasisPoints: number;
			p95LatencyMs: number;
			moderationRejectionRateBasisPoints: number;
			channelId: string;
		};
	};
}

export interface ValidateEzPicLaunchEnvironmentOptions {
	requireProviderCredentials?: boolean;
}

export function validateEzPicEnvironmentMatrix(input: unknown): EzPicEnvironmentMatrix {
	return environmentMatrixSchema.parse(input);
}

export function assertEzPicEnvironmentMatrixConfigured(matrix: EzPicEnvironmentMatrix): void {
	for (const manifest of matrix.environments) {
		for (const [resource, value] of Object.entries({
			environmentId: manifest.environmentId,
			...manifest.resources,
		})) {
			if (
				value !== undefined &&
				/placeholder|replace|example|not[-_./]?completed|not[-_./]?configured/i.test(value)
			) {
				throw new Error(`NOT_COMPLETED: ${manifest.environment} ${resource} is a placeholder`);
			}
		}
	}
}

/**
 * Validates the deploy-time production contract. Secret-bearing values are checked only for
 * presence and are never included in the returned report.
 */
export function validateEzPicLaunchEnvironment(
	input: Record<string, unknown>,
	options: ValidateEzPicLaunchEnvironmentOptions = {},
): EzPicLaunchEnvironment {
	input = resolveEzPicImageModelFlags(expandWorkerLaunchControls(input));
	const environment = requiredString(input, "EZPIC_DEPLOYMENT_ENVIRONMENT");
	if (environment !== "staging" && environment !== "production") {
		throw new Error("EZPIC_DEPLOYMENT_ENVIRONMENT must be staging or production");
	}
	if (input.NODE_ENV !== "production") {
		throw new Error("NODE_ENV must be production for staging and production launch validation");
	}

	// Reuse the existing server/worker contract before applying EzPic release-specific gates.
	const requireProviderCredentials = options.requireProviderCredentials ?? true;
	const serverEnvironment = validateServerEnvironment(input, { requireProviderCredentials });
	if (
		environment === "production" &&
		serverEnvironment.checkoutPaymentProviders.includes("paypal") &&
		input.PAYPAL_ENVIRONMENT !== "live"
	) {
		throw new Error("PAYPAL_ENVIRONMENT must be live in production");
	}
	if (
		environment === "production" &&
		serverEnvironment.checkoutPaymentProviders.includes("waffo") &&
		input.WAFFO_ENVIRONMENT !== "prod"
	) {
		throw new Error("WAFFO_ENVIRONMENT must be prod in production");
	}
	const openRouterEnabled = serverEnvironment.mediaEnabledProviders.includes("openrouter");
	const openRouterRecoveryEnabled = serverEnvironment.mediaRecoveryProviders.includes("openrouter");
	if (openRouterEnabled) {
		throw new Error("OpenRouter is recovery-only and cannot appear in MEDIA_ENABLED_PROVIDERS");
	}
	const openRouterConfigured = openRouterRecoveryEnabled;
	const openRouterCertified = optionalBoolean(input, "MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED");
	if (openRouterConfigured && openRouterCertified !== true) {
		throw new Error(
			"MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED=true is required when OpenRouter recovery is enabled",
		);
	}
	if (!openRouterConfigured && openRouterCertified === true) {
		throw new Error(
			"MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED requires openrouter in MEDIA_RECOVERY_PROVIDERS",
		);
	}
	if (
		openRouterRecoveryEnabled &&
		requireProviderCredentials &&
		!(typeof input.OPENROUTER_API_KEY === "string" && input.OPENROUTER_API_KEY.trim())
	) {
		throw new Error("OpenRouter recovery requires OPENROUTER_API_KEY");
	}

	const generationEnabled = requiredBoolean(input, "MEDIA_GENERATION_ENABLED");
	const nanoBanana2LiteEnabled = requiredBoolean(input, "MEDIA_NANO_BANANA_2_LITE_ENABLED");
	const nanoBananaEnabled = requiredBoolean(input, "MEDIA_NANO_BANANA_ENABLED");
	const nanoBanana2Enabled = requiredBoolean(input, "MEDIA_NANO_BANANA_2_ENABLED");
	const nanoBanana3Enabled = optionalBoolean(input, "MEDIA_NANO_BANANA_3_ENABLED") ?? false;
	const nanoBananaProEnabled = requiredBoolean(input, "MEDIA_NANO_BANANA_PRO_ENABLED");
	const gptImage15Enabled = requiredBoolean(input, "MEDIA_GPT_IMAGE_1_5_ENABLED");
	const gptImage2Enabled = requiredBoolean(input, "MEDIA_GPT_IMAGE_2_ENABLED");
	const gptImage25FlareEnabled =
		optionalBoolean(input, "MEDIA_GPT_IMAGE_2_5_FLARE_ENABLED") ?? false;
	const gptImage25SunburstEnabled =
		optionalBoolean(input, "MEDIA_GPT_IMAGE_2_5_SUNBURST_ENABLED") ?? false;
	const seedream4Enabled = optionalBoolean(input, "MEDIA_SEEDREAM_4_ENABLED") ?? false;
	const minimaxH3ImageEnabled = optionalBoolean(input, "MEDIA_MINIMAX_H3_IMAGE_ENABLED") ?? false;
	const seedream55ImageEnabled =
		optionalBoolean(input, "MEDIA_SEEDREAM_5_5_IMAGE_ENABLED") ?? false;
	const gptImage26FlareEnabled =
		optionalBoolean(input, "MEDIA_GPT_IMAGE_2_6_FLARE_ENABLED") ?? false;
	const gptImage26SunburstEnabled =
		optionalBoolean(input, "MEDIA_GPT_IMAGE_2_6_SUNBURST_ENABLED") ?? false;
	const seedream45Enabled = requiredBoolean(input, "MEDIA_SEEDREAM_4_5_ENABLED");
	const seedream5LiteEnabled = requiredBoolean(input, "MEDIA_SEEDREAM_5_LITE_ENABLED");
	const seedream5ProEnabled = requiredBoolean(input, "MEDIA_SEEDREAM_5_PRO_ENABLED");
	for (const key of [
		"MEDIA_MODERATION_ENABLED",
		"BILLING_ENABLED",
		"ERROR_MONITORING_ENABLED",
	] as const) {
		requireTrue(input, key);
	}

	for (const key of localTestSwitches) requireFalse(input, key);
	requireFalse(input, "MEDIA_ALLOW_TEST_SAFETY_ADAPTER");
	if (input.MEDIA_SAFETY_ADAPTER !== "configured") {
		throw new Error(
			"MEDIA_SAFETY_ADAPTER must select real configured moderation; test moderation is forbidden",
		);
	}
	if (serverEnvironment.mediaProviderAdapter === "mock") {
		throw new Error("Production cannot use the mock Provider adapter");
	}
	const enabledKieImageControls = [
		["MEDIA_NANO_BANANA_2_LITE_ENABLED", nanoBanana2LiteEnabled],
		["MEDIA_NANO_BANANA_ENABLED", nanoBananaEnabled],
		["MEDIA_NANO_BANANA_2_ENABLED", nanoBanana2Enabled],
		["MEDIA_NANO_BANANA_3_ENABLED", nanoBanana3Enabled],
		["MEDIA_NANO_BANANA_PRO_ENABLED", nanoBananaProEnabled],
		["MEDIA_GPT_IMAGE_1_5_ENABLED", gptImage15Enabled],
		["MEDIA_GPT_IMAGE_2_ENABLED", gptImage2Enabled],
		["MEDIA_GPT_IMAGE_2_5_FLARE_ENABLED", gptImage25FlareEnabled],
		["MEDIA_GPT_IMAGE_2_5_SUNBURST_ENABLED", gptImage25SunburstEnabled],
		["MEDIA_GPT_IMAGE_2_6_FLARE_ENABLED", gptImage26FlareEnabled],
		["MEDIA_GPT_IMAGE_2_6_SUNBURST_ENABLED", gptImage26SunburstEnabled],
		["MEDIA_MINIMAX_H3_IMAGE_ENABLED", minimaxH3ImageEnabled],
		["MEDIA_SEEDREAM_5_5_IMAGE_ENABLED", seedream55ImageEnabled],
		["MEDIA_SEEDREAM_4_ENABLED", seedream4Enabled],
		["MEDIA_SEEDREAM_4_5_ENABLED", seedream45Enabled],
		["MEDIA_SEEDREAM_5_LITE_ENABLED", seedream5LiteEnabled],
		["MEDIA_SEEDREAM_5_PRO_ENABLED", seedream5ProEnabled],
	] as const;
	for (const [control, enabled] of enabledKieImageControls) {
		if (!enabled) continue;
		requireProductProvider(
			input,
			serverEnvironment.mediaEnabledProviders,
			control,
			[["kie", "KIE_API_KEY"]],
			requireProviderCredentials,
		);
	}

	const saas = realHttpsOrigin(input, "NEXT_PUBLIC_SAAS_URL");
	realHttpsOrigin(input, "S3_ENDPOINT");
	assertWorkflowsConfiguration({ ...input, NODE_ENV: "production" });

	for (const key of [
		"BETTER_AUTH_SECRET",
		"S3_REGION",
		"MEDIA_BUCKET_NAME",
		"S3_ACCESS_KEY_ID",
		"S3_SECRET_ACCESS_KEY",
		"SENTRY_DSN",
		"RESEND_API_KEY",
	] as const) {
		requiredString(input, key);
	}
	if (!usesHyperdriveDatabase(input)) requiredString(input, "DATABASE_URL");

	// Search Console may be verified through DNS; its optional HTML token is not a readiness gate.
	assertNonPlaceholderToken(requiredString(input, "EZPIC_GSC_PROPERTY"), "EZPIC_GSC_PROPERTY");
	assertProductionSupportEmail(requiredString(input, "NEXT_PUBLIC_SUPPORT_EMAIL"));
	assertProductionMailFrom(requiredString(input, "MAIL_FROM"));

	const deploymentVersion = requiredString(input, "DEPLOYMENT_VERSION");
	assertNonPlaceholderToken(deploymentVersion, "DEPLOYMENT_VERSION");

	return {
		environment,
		environmentId: requiredResourceId(input, "EZPIC_ENVIRONMENT_ID"),
		deploymentVersion,
		origins: { saas },
		resources: {
			database: requiredResourceId(input, "EZPIC_DATABASE_RESOURCE_ID"),
			mediaBucket: requiredResourceId(input, "EZPIC_MEDIA_BUCKET_RESOURCE_ID"),
			...(serverEnvironment.stripeLegacyLifecycleEnabled
				? {
						stripeWebhookScope: requiredResourceId(input, "EZPIC_STRIPE_WEBHOOK_SCOPE_ID"),
					}
				: {}),
			workflowEnvironment: requiredResourceId(input, "EZPIC_WORKFLOWS_ENVIRONMENT_ID"),
			sentryEnvironment: requiredResourceId(input, "EZPIC_SENTRY_ENVIRONMENT"),
			mailProvider: requiredResourceId(input, "EZPIC_MAIL_PROVIDER_ID"),
		},
		controls: {
			generationEnabled,
			nanoBanana2LiteEnabled,
			nanoBananaEnabled,
			nanoBanana2Enabled,
			nanoBanana3Enabled,
			nanoBananaProEnabled,
			gptImage15Enabled,
			gptImage2Enabled,
			gptImage25FlareEnabled,
			gptImage25SunburstEnabled,
			gptImage26FlareEnabled,
			gptImage26SunburstEnabled,
			minimaxH3ImageEnabled,
			seedream55ImageEnabled,
			seedream4Enabled,
			seedream45Enabled,
			seedream5LiteEnabled,
			seedream5ProEnabled,
			alerts: {
				errorRateBasisPoints: requiredInteger(input, "MEDIA_ALERT_ERROR_RATE_BPS", 1, 10_000),
				p95LatencyMs: requiredInteger(input, "MEDIA_ALERT_P95_LATENCY_MS", 1, 900_000),
				moderationRejectionRateBasisPoints: requiredInteger(
					input,
					"MEDIA_ALERT_MODERATION_REJECTION_RATE_BPS",
					1,
					10_000,
				),
				channelId: requiredResourceId(input, "MEDIA_ALERT_CHANNEL_ID"),
			},
		},
	};
}

function assertProductionSupportEmail(value: string): void {
	const parsed = z.email().safeParse(value);
	const domain = value.slice(value.lastIndexOf("@") + 1).toLowerCase();
	if (
		!parsed.success ||
		/placeholder|replace[-_]?me/i.test(value) ||
		domain === "localhost" ||
		domain.endsWith(".invalid") ||
		["example.com", "example.net", "example.org"].includes(domain)
	) {
		throw new Error("NEXT_PUBLIC_SUPPORT_EMAIL must be a real public support address");
	}
}

export function isEzPicProductEnvironmentEnabled(
	productKey: string,
	input: Record<string, unknown> = process.env,
): boolean {
	if (!EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS[productKey]) return true;
	return imageModelAvailability(input)(productKey);
}

/** Each route graph uses one independently validated snapshot of its current switches. */
export function disabledEzPicProductKeysFromEnvironment(
	input: Record<string, unknown> = process.env,
): ReadonlySet<string> {
	const enabled = imageModelAvailability(input);
	return new Set(EZPIC_PRODUCT_KEYS.filter((key) => !enabled(key)));
}

const generationSwitch = "media.generation.enabled";
const modelSwitch = (key: EzPicProductKey) => `media.model.${key}.enabled`;
export const IMAGE_CATALOG_SWITCH_KEYS = Object.freeze([
	generationSwitch,
	...EZPIC_PRODUCT_KEYS.map(modelSwitch),
]);

// Every current public image SKU executes on Kie. A contract test compares all
// providers and SKU matrices with the dispatch graph. Quotes resolve the real route.
export function configuredImageProductKeys(
	input: Record<string, unknown> = process.env,
): readonly EzPicProductKey[] {
	if (
		input.MEDIA_GENERATION_ENABLED !== "true" ||
		!parseMediaEnabledProviders(input).includes("kie")
	)
		return [];
	const enabled = imageModelAvailability(input);
	return EZPIC_PRODUCT_KEYS.filter(enabled);
}

export function applyImageProductSwitches(
	configured: readonly EzPicProductKey[],
	disabledKeys: readonly string[],
): readonly EzPicProductKey[] {
	if (!disabledKeys.length) return configured;
	if (disabledKeys.includes(generationSwitch)) return [];
	return configured.filter((key) => !disabledKeys.includes(modelSwitch(key)));
}

const explicitImageModelSwitches = new Set([
	"image-minimax-h3",
	"image-nano-banana-3",
	"image-seedream-5-5",
	"image-gpt-image-2-5-flare",
	"image-gpt-image-2-5-sunburst",
	"image-gpt-image-2-6-flare",
	"image-gpt-image-2-6-sunburst",
	"image-seedream-4",
]);

function imageModelAvailability(input: Record<string, unknown>) {
	const failClosed =
		input.NODE_ENV === "production" ||
		input.EZPIC_DEPLOYMENT_ENVIRONMENT === "staging" ||
		input.EZPIC_DEPLOYMENT_ENVIRONMENT === "production";
	let flags: Record<string, unknown>;
	try {
		flags = readPackedImageModelFlags(input) ?? input;
	} catch {
		return () => false;
	}
	return (productKey: string) => {
		const value = flags[EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS[productKey]];
		return failClosed || explicitImageModelSwitches.has(productKey)
			? value === "true"
			: value !== "false";
	};
}

export const EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS: Readonly<Record<string, string>> = Object.freeze(
	{
		"image-minimax-h3": "MEDIA_MINIMAX_H3_IMAGE_ENABLED",
		"image-seedream-5-5": "MEDIA_SEEDREAM_5_5_IMAGE_ENABLED",
		"image-nano-banana-2-lite": "MEDIA_NANO_BANANA_2_LITE_ENABLED",
		"image-nano-banana": "MEDIA_NANO_BANANA_ENABLED",
		"image-nano-banana-2": "MEDIA_NANO_BANANA_2_ENABLED",
		"image-nano-banana-3": "MEDIA_NANO_BANANA_3_ENABLED",
		"image-nano-banana-pro": "MEDIA_NANO_BANANA_PRO_ENABLED",
		"image-gpt-image-1-5": "MEDIA_GPT_IMAGE_1_5_ENABLED",
		"image-gpt-image-2": "MEDIA_GPT_IMAGE_2_ENABLED",
		"image-gpt-image-2-5-flare": "MEDIA_GPT_IMAGE_2_5_FLARE_ENABLED",
		"image-gpt-image-2-5-sunburst": "MEDIA_GPT_IMAGE_2_5_SUNBURST_ENABLED",
		"image-gpt-image-2-6-flare": "MEDIA_GPT_IMAGE_2_6_FLARE_ENABLED",
		"image-gpt-image-2-6-sunburst": "MEDIA_GPT_IMAGE_2_6_SUNBURST_ENABLED",
		"image-seedream-4": "MEDIA_SEEDREAM_4_ENABLED",
		"image-seedream-4-5": "MEDIA_SEEDREAM_4_5_ENABLED",
		"image-seedream-5-lite": "MEDIA_SEEDREAM_5_LITE_ENABLED",
		"image-seedream-5-pro": "MEDIA_SEEDREAM_5_PRO_ENABLED",
	} satisfies Record<(typeof EZPIC_PRODUCT_KEYS)[number], string>,
);

const imageModelFlagNames = new Set(Object.values(EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS));

const localTestSwitches = [
	"E2E_TEST_MEDIA_ADAPTERS",
	"E2E_DRAFT_HANDOFF",
	"LOAD_TESTING_ENABLED",
] as const;
const launchControls = new Set([
	...localTestSwitches,
	"MEDIA_ALERT_ERROR_RATE_BPS",
	"MEDIA_ALERT_P95_LATENCY_MS",
	"MEDIA_ALERT_MODERATION_REJECTION_RATE_BPS",
	"MEDIA_ALERT_CHANNEL_ID",
]);

// Never log a validation error or a user-provided field name.
export function launchControlFailureField(error: unknown): string {
	if (!(error instanceof Error)) return "launch";
	const [key] = error.message.split(" ", 1);
	return key && launchControls.has(key) ? key : "launch";
}

// These checks are only read by readiness. Preserve explicit false and missing
// values in one Worker binding without making local test endpoints configurable.
export function packWorkerLaunchControls(input: Record<string, string>) {
	if (input.EZPIC_LAUNCH_CONTROLS !== undefined)
		throw new Error("DUPLICATE_WORKER_LAUNCH_CONTROLS");
	for (const key of localTestSwitches) if (input[key] !== undefined) requireFalse(input, key);
	const environment = { ...input };
	const controls: Record<string, string> = {};
	for (const key of launchControls) {
		const value = environment[key];
		if (value === undefined) continue;
		controls[key] = value;
		delete environment[key];
	}
	if (Object.keys(controls).length) environment.EZPIC_LAUNCH_CONTROLS = JSON.stringify(controls);
	return environment;
}

function expandWorkerLaunchControls(input: Record<string, unknown>) {
	const packed = input.EZPIC_LAUNCH_CONTROLS;
	if (packed === undefined) return input;
	try {
		if (input.EZPIC_RUNTIME !== "workers" || typeof packed !== "string") throw new Error();
		for (const key of launchControls) if (input[key] !== undefined) throw new Error();
		const values: unknown = JSON.parse(packed);
		if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error();
		for (const [key, value] of Object.entries(values)) {
			if (!launchControls.has(key) || typeof value !== "string") throw new Error();
		}
		return { ...input, ...values };
	} catch {
		throw new Error("INVALID_WORKER_LAUNCH_CONTROLS");
	}
}

/** Server-only binding: keep the original string values and absent-key semantics. */
export function parseEzPicImageModelFlags(value: unknown): Record<string, "true" | "false"> {
	let parsed: unknown;
	try {
		if (typeof value !== "string") throw new Error();
		parsed = JSON.parse(value);
	} catch {
		throw new Error("MEDIA_IMAGE_MODEL_FLAGS must be a valid image-model flag object");
	}
	if (
		!parsed ||
		typeof parsed !== "object" ||
		Array.isArray(parsed) ||
		Object.entries(parsed).some(
			([key, flag]) => !imageModelFlagNames.has(key) || (flag !== "true" && flag !== "false"),
		)
	)
		throw new Error(
			"MEDIA_IMAGE_MODEL_FLAGS must contain only known image flags as true/false strings",
		);
	return parsed as Record<string, "true" | "false">;
}

function readPackedImageModelFlags(input: Record<string, unknown>) {
	const packed = input.MEDIA_IMAGE_MODEL_FLAGS;
	if (packed === undefined) return undefined;
	const flags = parseEzPicImageModelFlags(packed);
	for (const key of imageModelFlagNames) {
		const flat = input[key];
		if (flat !== undefined && flat !== flags[key])
			throw new Error(`MEDIA_IMAGE_MODEL_FLAGS conflicts with ${key}`);
	}
	return flags;
}

function resolveEzPicImageModelFlags(input: Record<string, unknown>): Record<string, unknown> {
	const flags = readPackedImageModelFlags(input);
	return flags ? { ...input, ...flags } : input;
}

/** Deployment compaction changes representation, never defaults or other controls. */
export function packEzPicImageModelFlags(
	environment: Record<string, string>,
): Record<string, string> {
	const resolved = resolveEzPicImageModelFlags(environment);
	const flags: Record<string, "true" | "false"> = {};
	for (const key of imageModelFlagNames) {
		const value = resolved[key];
		if (value === undefined) continue;
		if (value !== "true" && value !== "false") throw new Error(`${key} must be true or false`);
		flags[key] = value;
	}
	if (!Object.keys(flags).length && environment.MEDIA_IMAGE_MODEL_FLAGS === undefined)
		return { ...environment };
	return {
		...Object.fromEntries(
			Object.entries(environment).filter(([key]) => !imageModelFlagNames.has(key)),
		),
		MEDIA_IMAGE_MODEL_FLAGS: JSON.stringify(flags),
	};
}

function optionalBoolean(input: Record<string, unknown>, key: string): boolean | undefined {
	const value = input[key];
	if (value === undefined) return undefined;
	if (value === "true") return true;
	if (value === "false") return false;
	throw new Error(`${key} must be true or false`);
}

function assertUniqueMatrixValues(values: string[], label: string, context: z.RefinementCtx): void {
	if (new Set(values).size !== values.length) {
		context.addIssue({
			code: "custom",
			path: ["environments"],
			message: `${label} must be distinct across development, test, staging, and production`,
		});
	}
}

function requiredString(input: Record<string, unknown>, key: string): string {
	const value = input[key];
	if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
	return value.trim();
}

function requiredResourceId(input: Record<string, unknown>, key: string): string {
	const parsed = resourceIdSchema.safeParse(requiredString(input, key));
	if (!parsed.success) throw new Error(`${key} must be a non-secret resource identifier`);
	if (/placeholder|replace|example|not[-_./]?completed|not[-_./]?configured/i.test(parsed.data)) {
		throw new Error(`${key} must not be a placeholder`);
	}
	return parsed.data;
}

function requiredBoolean(input: Record<string, unknown>, key: string): boolean {
	const value = input[key];
	if (value !== "true" && value !== "false") throw new Error(`${key} must be true or false`);
	return value === "true";
}

function requireFalse(input: Record<string, unknown>, key: string): void {
	if (input[key] !== "false") throw new Error(`${key} must be false for staging/production`);
}

function requireTrue(input: Record<string, unknown>, key: string): void {
	if (input[key] !== "true") throw new Error(`${key} must be true for staging/production`);
}

function requireProductProvider(
	input: Record<string, unknown>,
	enabledProviders: readonly string[],
	productControl: string,
	routes: ReadonlyArray<readonly [provider: string, credentialKey: string]>,
	requireCredential: boolean,
): void {
	const configuredRoutes = routes.filter(([provider]) => enabledProviders.includes(provider));
	if (configuredRoutes.length === 0) {
		throw new Error(
			`${productControl} requires MEDIA_ENABLED_PROVIDERS to include ${routes
				.map(([provider]) => provider)
				.join(" or ")}`,
		);
	}
	if (
		requireCredential &&
		!configuredRoutes.some(([, key]) => typeof input[key] === "string" && input[key].trim())
	) {
		throw new Error(
			`${productControl} requires ${configuredRoutes.map(([, key]) => key).join(" or ")}`,
		);
	}
}

function requiredInteger(
	input: Record<string, unknown>,
	key: string,
	minimum: number,
	maximum: number,
): number {
	const value = requiredString(input, key);
	if (!/^\d+$/.test(value)) throw new Error(`${key} must be an integer`);
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
		throw new Error(`${key} must be between ${minimum} and ${maximum}`);
	}
	return parsed;
}

function realHttpsOrigin(input: Record<string, unknown>, key: string): string {
	const value = requiredString(input, key);
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`${key} must be a valid URL`);
	}
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.hostname.endsWith(".invalid") ||
		/(^|\.)(?:example\.com|example\.net|example\.org)$/.test(url.hostname) ||
		["localhost", "127.0.0.1", "::1"].includes(url.hostname) ||
		url.search ||
		url.hash
	) {
		throw new Error(`${key} must be a real credential-free HTTPS origin`);
	}
	return url.origin;
}

function assertNonPlaceholderToken(value: string, key: string): void {
	if (value.length < 8 || /placeholder|replace|example|local|not[_-]?completed/i.test(value)) {
		throw new Error(`${key} must not be a placeholder`);
	}
}

function assertProductionMailFrom(value: string): void {
	const match = /(?:^|<)([^<>\s]+@[^<>\s]+)(?:>|$)/.exec(value);
	if (!match?.[1] || /@(?:localhost|[^@]+\.invalid)$/i.test(match[1])) {
		throw new Error("MAIL_FROM must use a production sender domain");
	}
}
