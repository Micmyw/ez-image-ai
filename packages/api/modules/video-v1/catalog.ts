import {
	VIDEO_MODEL_CATALOG,
	VIDEO_GENERATION_KEY,
	getVideoModelOptions,
	isVideoModelRetired,
} from "@repo/config/video-models";
import {
	readVideoRetailDisplay,
	resolveVideoModelPrice,
	type VideoRetailDisplay,
	type VideoRetailPricingContext,
} from "@repo/config/video-pricing.server";
import { videoV1Readiness, type VideoV1Bindings } from "@repo/config/video-v1";

// Aspect ratio has no separate retail rate/readiness. Keep legal ratio tuples in
// the public static catalogue; send each priced combination only once over HTTP.
type CatalogModel = (typeof VIDEO_MODEL_CATALOG)[number];
const options = new Map<CatalogModel["productKey"], ReturnType<typeof distinctOptions>>();
function distinctOptions(model: CatalogModel) {
	return [
		...new Map(
			model.modes.flatMap((mode) =>
				getVideoModelOptions(model.productKey, mode).map(({ aspectRatio: _ratio, ...option }) => {
					const value = { mode, ...option };
					return [JSON.stringify(value), value] as const;
				}),
			),
		).values(),
	];
}
// A navigation check normally stops at the first usable model.
function publicOptions(model: CatalogModel) {
	let result = options.get(model.productKey);
	if (!result) {
		result = distinctOptions(model);
		options.set(model.productKey, result);
	}
	return result;
}

/** Navigation needs one usable option, not the complete personalized price table. */
export function hasAvailableVideoModel(
	environment: Record<string, string | undefined>,
	bindings: VideoV1Bindings,
	accessAllowed: boolean,
	disabledKeys: ReadonlySet<string>,
	pricingContext?: VideoRetailPricingContext,
): boolean {
	if (
		!accessAllowed ||
		disabledKeys.has("media.generation.enabled") ||
		disabledKeys.has(VIDEO_GENERATION_KEY)
	)
		return false;
	for (const model of VIDEO_MODEL_CATALOG) {
		if (
			model.status !== "implemented" ||
			isVideoModelRetired(model.productKey) ||
			disabledKeys.has(`media.model.${model.productKey}.enabled`)
		)
			continue;
		const ready = modelReadiness(environment, bindings, model.productKey);
		if (!ready(false).ready) continue;
		for (const option of publicOptions(model)) {
			if (!ready(option.sound).ready) continue;
			try {
				// Reuse every existing approval, expiry, audience and cost guard.
				resolveVideoModelPrice(
					{ productKey: model.productKey, ...option },
					environment,
					pricingContext,
				);
				return true;
			} catch {
				// Another model/option can remain usable when this price is unavailable.
			}
		}
	}
	return false;
}

function modelReadiness(
	environment: Record<string, string | undefined>,
	bindings: VideoV1Bindings,
	productKey: string,
) {
	const readiness = new Map<boolean, ReturnType<typeof videoV1Readiness>>();
	return (sound: boolean) => {
		let ready = readiness.get(sound);
		if (!ready) {
			ready = videoV1Readiness(environment, bindings, { multiModel: true, productKey, sound });
			readiness.set(sound, ready);
		}
		return ready;
	};
}

export function buildVideoCatalogModels(
	environment: Record<string, string | undefined>,
	bindings: VideoV1Bindings,
	accessAllowed: boolean,
	disabledKeys: ReadonlySet<string>,
	pricingContext?: VideoRetailPricingContext,
) {
	return VIDEO_MODEL_CATALOG.map((model) => {
		const readReady = modelReadiness(environment, bindings, model.productKey);
		const commonReasons = accessAllowed ? [...readReady(false).reasons] : ["VIDEO_ACCESS_DENIED"];
		const retired = isVideoModelRetired(model.productKey);
		if (accessAllowed && retired) commonReasons.push("VIDEO_MODEL_RETIRED");
		if (
			disabledKeys.has("media.generation.enabled") ||
			disabledKeys.has(VIDEO_GENERATION_KEY) ||
			disabledKeys.has(`media.model.${model.productKey}.enabled`)
		)
			commonReasons.push("VIDEO_DISABLED");
		const options =
			!accessAllowed || retired
				? []
				: publicOptions(model).map((option) => {
						// Model-wide gate reasons travel once; options carry only additional
						// sound/price reasons. `available` always reflects BOTH sets.
						const reasons = readReady(option.sound).reasons.filter(
							(reason) => !commonReasons.includes(reason),
						);
						let credits: string | null = null;
						let pricing: VideoRetailDisplay | null = null;
						try {
							const price = resolveVideoModelPrice(
								{ productKey: model.productKey, ...option },
								environment,
								pricingContext,
							);
							credits = price.credits.toString();
							pricing = readVideoRetailDisplay(price.pricingDetails);
						} catch (error) {
							const reason = error instanceof Error ? error.message : "VIDEO_PRICE_NOT_CONFIGURED";
							reasons.push(
								/^[A-Z][A-Z0-9_]{2,80}$/.test(reason) ? reason : "VIDEO_PRICE_NOT_CONFIGURED",
							);
						}
						return {
							...option,
							available: commonReasons.length === 0 && reasons.length === 0,
							reasons: [...new Set(reasons)],
							credits,
							...(pricing ? { pricing } : {}),
						};
					});
		return {
			productKey: model.productKey,
			available: model.status === "implemented" && options.some((option) => option.available),
			commonReasons: [...new Set(commonReasons)],
			reasons: !accessAllowed
				? ["VIDEO_ACCESS_DENIED"]
				: model.status === "blocked"
					? [model.blockedReason ?? "VIDEO_MODEL_OPTION_UNAVAILABLE"]
					: [...new Set([...commonReasons, ...options.flatMap((option) => option.reasons)])],
			options,
		};
	});
}
