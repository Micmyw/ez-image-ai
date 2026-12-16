import {
	createExecutableRouteGraph,
	configuredRouteGraphOptionsFromEnvironment,
	getExecutableCatalogEntry,
	listCatalogEntries,
} from "@repo/ai";
import {
	applyImageProductSwitches,
	configuredImageProductKeys,
	EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS,
	EZPIC_PRODUCT_KEYS,
	getImageProductSelectionContract,
	IMAGE_CATALOG_SWITCH_KEYS,
	IMAGE_SKU_CREDIT_COSTS,
	mediaProviderKeySchema,
	PRODUCT_CREDIT_COSTS,
} from "@repo/config";
import { GUEST_TRIAL_MODELS } from "@repo/config/guest-trial";
import { describe, expect, it } from "vitest";

const providers = mediaProviderKeySchema.options;
const env = {
	NODE_ENV: "production",
	MEDIA_GENERATION_ENABLED: "true",
	MEDIA_ENABLED_PROVIDERS: "kie",
	...Object.fromEntries(
		Object.values(EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS).map((key) => [key, "true"]),
	),
};

describe("image availability without the provider graph", () => {
	it.each([...providers, providers.join(","), ""])(
		"matches the full catalog and all enabled tiers for %s",
		(enabled) => {
			for (const certified of ["true", "false"]) {
				const environment = {
					...env,
					MEDIA_ENABLED_PROVIDERS: enabled,
					MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED: certified,
				};
				const options = configuredRouteGraphOptionsFromEnvironment(environment);
				const graph = createExecutableRouteGraph(options);
				const keys = configuredImageProductKeys(environment);
				expect(keys).toEqual(
					EZPIC_PRODUCT_KEYS.filter((key) => graph.getEntry(key)?.imageSpecMatrix),
				);
				for (const key of keys) {
					const entry = graph.getEntry(key)!;
					const matrix = getImageProductSelectionContract(key)!;
					expect(entry.credits).toBe(PRODUCT_CREDIT_COSTS[key]);
					expect(entry.credits).toBe(IMAGE_SKU_CREDIT_COSTS[matrix.defaultSkuKey]);
					expect(entry.imageSpecMatrix?.defaultSkuKey).toBe(matrix.defaultSkuKey);
					expect(
						entry.imageSpecMatrix?.cells.map(({ skuKey, credits }) => ({ skuKey, credits })),
					).toEqual(
						matrix.cells.map(({ skuKey }) => ({ skuKey, credits: IMAGE_SKU_CREDIT_COSTS[skuKey] })),
					);
				}
			}
		},
	);

	it("pins each sponsored tier to its public default and configured cost", () => {
		const keys = configuredImageProductKeys(env);
		expect(keys).toEqual(EZPIC_PRODUCT_KEYS);
		for (const { productKey, skuKey } of GUEST_TRIAL_MODELS) {
			expect(getImageProductSelectionContract(productKey)?.defaultSkuKey).toBe(skuKey);
			expect(IMAGE_SKU_CREDIT_COSTS[skuKey]).toBe(PRODUCT_CREDIT_COSTS[productKey]);
		}
	});

	it("respects global, individual, packed and malformed switches without carrying previous access forward", () => {
		const all = configuredImageProductKeys(env);
		expect(IMAGE_CATALOG_SWITCH_KEYS).toHaveLength(EZPIC_PRODUCT_KEYS.length + 1);
		expect(applyImageProductSwitches(all, ["media.generation.enabled"])).toEqual([]);
		expect(configuredImageProductKeys({ ...env, MEDIA_GENERATION_ENABLED: "false" })).toEqual([]);
		expect(configuredImageProductKeys({ ...env, MEDIA_IMAGE_MODEL_FLAGS: "{" })).toEqual([]);
		const { MEDIA_GENERATION_ENABLED, MEDIA_ENABLED_PROVIDERS, NODE_ENV, ...flags } = env;
		for (const key of EZPIC_PRODUCT_KEYS) {
			const other = all.filter((value) => value !== key);
			const off = `media.model.${key}.enabled`;
			const flag = EZPIC_IMAGE_PRODUCT_ENVIRONMENT_KEYS[key]!;
			expect(IMAGE_CATALOG_SWITCH_KEYS).toContain(off);
			expect(applyImageProductSwitches(all, [off])).toEqual(other);
			expect(configuredImageProductKeys({ ...env, [flag]: "false" })).toEqual(other);
			expect(
				configuredImageProductKeys({
					MEDIA_GENERATION_ENABLED,
					MEDIA_ENABLED_PROVIDERS,
					NODE_ENV,
					MEDIA_IMAGE_MODEL_FLAGS: JSON.stringify({ ...flags, [flag]: "false" }),
				}),
			).toEqual(other);
		}
		expect(applyImageProductSwitches(all, [])).toEqual(EZPIC_PRODUCT_KEYS);
	});

	it.each(["kie", "fal", "kie,fal", ""])(
		"resolves single entries identically to the full graph with %s",
		(enabled) => {
			const options = {
				...configuredRouteGraphOptionsFromEnvironment({ ...env, MEDIA_ENABLED_PROVIDERS: enabled }),
				disabledProductKeys: new Set(["image-gpt-image-2"]),
			};
			const all = createExecutableRouteGraph(options);
			for (const { key } of listCatalogEntries()) {
				expect(getExecutableCatalogEntry(key, options), key).toEqual(all.getEntry(key));
				expect(
					getExecutableCatalogEntry(key, { ...options, generationEnabled: false }),
					key,
				).toBeUndefined();
			}
			expect(getExecutableCatalogEntry("toString" as never, options)).toBeUndefined();
		},
	);
});
