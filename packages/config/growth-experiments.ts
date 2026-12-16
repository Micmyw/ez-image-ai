// Only the current version enrolls browsers. Keep the original assignments readable in reports.
export const HOMEPAGE_HEADLINE_EXPERIMENT = "homepage-headline-v2";
export const HOMEPAGE_HEADLINE_EXPERIMENTS = {
	"homepage-headline-v1": ["control", "prompt"],
	[HOMEPAGE_HEADLINE_EXPERIMENT]: ["control", "prompt"],
} as const;

/** Public, versioned presentation experiments. Never changes prices or entitlements. */
export const GROWTH_EXPERIMENTS = {
	"pricing-default-v1": ["annual", "monthly"],
	"result-purchase-v1": ["control", "guide"],
	"editor-outfit-v1": ["edit", "outfit"],
	...HOMEPAGE_HEADLINE_EXPERIMENTS,
} as const;
export type GrowthExperimentId = keyof typeof GROWTH_EXPERIMENTS;
export const GROWTH_EXPERIMENT_IDS = Object.keys(GROWTH_EXPERIMENTS) as GrowthExperimentId[];
export type GrowthExperimentVariant = (typeof GROWTH_EXPERIMENTS)[GrowthExperimentId][number];
export const EXPERIMENT_CONVERSION_WINDOW_MS = 7 * 86_400_000;
export const EXPERIMENT_RETENTION_MS = 90 * 86_400_000;

export function isHomepageHeadlineExperiment(id: GrowthExperimentId) {
	return Object.hasOwn(HOMEPAGE_HEADLINE_EXPERIMENTS, id);
}

/** Independent salted buckets from an existing consented random browser identity. */
export function growthExperimentVariant(
	id: GrowthExperimentId,
	sessionHash: string,
): GrowthExperimentVariant {
	let hash = 2166136261;
	for (const char of `${id}:${sessionHash}`) {
		hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
	}
	hash ^= hash >>> 16;
	return GROWTH_EXPERIMENTS[id][hash & 1]!;
}
