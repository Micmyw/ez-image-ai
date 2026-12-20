import { parseEnv } from "node:util";

import { describe, expect, it } from "vitest";

import { readCloudflareBuildEnvironment, withoutCloudflareBuildSecrets } from "./build-secrets";
import { publicBuildVariables } from "./deployment";

const paypal = { PAYPAL_PLAN_ID_STARTER_MONTHLY: "P-STARTERFIXTURE" };
const waffo = { WAFFO_PRODUCT_ID_STARTER_MONTHLY: `PROD_${"s".repeat(22)}` };
const bindings = { ...paypal, ...waffo };
const source = [
	"PAYPAL_ENVIRONMENT=live",
	"WAFFO_ENVIRONMENT=prod",
	"PAYPAL_PLAN_ID_CREATOR_MONTHLY=P-EXISTINGMONTHLY",
	`WAFFO_PRODUCT_ID_STUDIO_YEARLY=waffo:PROD_${"a".repeat(22)}:version-2`,
	"PRIVATE_VALUE='fixture # 中文'",
].join("\n");

function read(override: unknown, base = source) {
	return readCloudflareBuildEnvironment({
		CLOUDFLARE_PRODUCTION_ENV: base,
		STARTER_PLAN_BINDINGS: JSON.stringify(override),
	});
}

describe("Starter monthly plan bindings", () => {
	it.each([paypal, waffo, bindings])("adds only the selected monthly providers", (selected) => {
		const result = read(selected);
		expect(result.startsWith(source)).toBe(true);
		expect(parseEnv(result)).toEqual({ ...parseEnv(source), ...selected });
		expect(parseEnv(read(selected, result))).toEqual(parseEnv(result));
	});

	it("does not require the other channel for a single provider", () => {
		expect(parseEnv(read(paypal, "PAYPAL_ENVIRONMENT=live"))).toMatchObject(paypal);
		expect(parseEnv(read(waffo, "WAFFO_ENVIRONMENT=prod"))).toMatchObject(waffo);
	});

	it("ignores ambient mappings and keeps private values out of child builds", () => {
		const input = { CLOUDFLARE_PRODUCTION_ENV: source, ...bindings };
		expect(readCloudflareBuildEnvironment(input)).toBe(source);
		expect(
			withoutCloudflareBuildSecrets({
				...input,
				STARTER_PLAN_BINDINGS: JSON.stringify(bindings),
			}),
		).toEqual({});
		expect(publicBuildVariables(bindings)).toEqual({});
	});

	it.each([
		{},
		null,
		[],
		{ ...bindings, BILLING_ENABLED: "false" },
		{ ...bindings, PAYPAL_PLAN_ID_STARTER_YEARLY: "P-UNSUPPORTED" },
		{ PAYPAL_PLAN_ID_STARTER_MONTHLY: 123 },
		{ PAYPAL_PLAN_ID_STARTER_MONTHLY: "P-EXISTINGMONTHLY" },
		{ PAYPAL_PLAN_ID_STARTER_MONTHLY: "P-TEST\nBILLING_ENABLED=false" },
		{ WAFFO_PRODUCT_ID_STARTER_MONTHLY: `PROD_${"a".repeat(22)}` },
		{ WAFFO_PRODUCT_ID_STARTER_MONTHLY: "PROD_invalid" },
	])("rejects invalid, duplicate and out-of-scope identifiers", (input) => {
		expect(() => read(input)).toThrow(/^CLOUDFLARE_STARTER_PLAN_BINDINGS_INVALID$/);
	});

	it.each([
		"PAYPAL_ENVIRONMENT=sandbox",
		"WAFFO_ENVIRONMENT=test",
		"PAYPAL_PLAN_ID_STARTER_MONTHLY=P-CONFLICT",
	])("rejects conflicting existing configuration", (entry) => {
		expect(() => read(bindings, `${source}\n${entry}`)).toThrow(
			/^CLOUDFLARE_STARTER_PLAN_BINDINGS_INVALID$/,
		);
	});

	it("redacts invalid JSON", () => {
		expect(() =>
			readCloudflareBuildEnvironment({
				CLOUDFLARE_PRODUCTION_ENV: source,
				STARTER_PLAN_BINDINGS: "{invalid-sensitive-value",
			}),
		).toThrow(/^CLOUDFLARE_STARTER_PLAN_BINDINGS_INVALID$/);
	});
});
