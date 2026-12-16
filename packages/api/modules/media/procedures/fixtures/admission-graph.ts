import { configuredRouteGraphOptionsFromEnvironment } from "@repo/ai";
import { EZPIC_PRODUCT_KEYS, IMAGE_CATALOG_SWITCH_KEYS } from "@repo/config";
import { db } from "@repo/database/client";

// Only the archived timing fixture performs a separate catalog read.
export async function getCurrentExecutableRouteGraphOptions() {
	const overrides = await db.runtimeConfigOverride.findMany({
		where: {
			active: true,
			value: { equals: false },
			configKey: { in: [...IMAGE_CATALOG_SWITCH_KEYS] },
		},
		select: { configKey: true },
	});
	const disabled = new Set(overrides.map(({ configKey }) => configKey));
	const options = configuredRouteGraphOptionsFromEnvironment();
	return {
		...options,
		generationEnabled: options.generationEnabled && !disabled.has("media.generation.enabled"),
		disabledProductKeys: new Set([
			...(options.disabledProductKeys ?? []),
			...EZPIC_PRODUCT_KEYS.filter((key) => disabled.has(`media.model.${key}.enabled`)),
		]),
	};
}
