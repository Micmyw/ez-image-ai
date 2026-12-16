import { parseMediaEnabledProviders } from "@repo/config";
import { getSnapshotReader } from "@repo/database/client";
import {
	generationDurationInputSchema,
	generationDurationOutputSchema,
	type GenerationDurationEstimate,
	GENERATION_DURATION_FRESHNESS_MS,
} from "@repo/database/generation-duration-contract";
import { getGenerationDurationEstimate } from "@repo/database/media-generation-duration";

import { publicProcedure } from "../../../orpc/procedures";

// Finite public product/SKU/service-class set. Only completed aggregate values
// survive the request. No promises or database handles are shared across scopes.
const estimates = new Map<string, { value: GenerationDurationEstimate; expires: number }>();
const ttlMs = 120_000;
export const getGenerationDuration = publicProcedure
	.route({
		method: "GET",
		path: "/media/generation-duration",
		tags: ["Media"],
		summary: "Read recent completed image task durations",
		description:
			"Aggregated job creation-to-success p50–p90 observations for one public product and SKU. Excludes marked internal tasks; not a remaining-time guarantee.",
	})
	.input(generationDurationInputSchema)
	.output(generationDurationOutputSchema)
	.handler(async ({ input, context }) => {
		try {
			if (
				process.env.NODE_ENV !== "production" ||
				!parseMediaEnabledProviders({
					MEDIA_ENABLED_PROVIDERS: process.env.MEDIA_ENABLED_PROVIDERS,
				}).length
			)
				return { kind: "processing" as const };
			const key = `${input.productKey}:${input.skuKey}:${input.serviceClass}`;
			const started = Date.now();
			let current = estimates.get(key);
			if (!current || current.expires <= started) {
				const value = await getGenerationDurationEstimate(input, getSnapshotReader());
				const expires = Math.min(
					started + ttlMs,
					value.kind === "range"
						? Date.parse(value.latestSampleAt) + GENERATION_DURATION_FRESHNESS_MS
						: Infinity,
				);
				// Time spent in the query counts against both deadlines.
				if (expires <= Date.now()) {
					context.responseHeaders?.set("Cache-Control", "no-store");
					return { kind: "processing" as const };
				}
				current = { value, expires };
				estimates.set(key, current);
			}
			const remaining = Math.max(0, Math.floor((current.expires - Date.now()) / 1000));
			context.responseHeaders?.set("Cache-Control", `public, max-age=${remaining}`);
			return current.value;
		} catch {
			context.responseHeaders?.set("Cache-Control", "no-store");
			return { kind: "processing" as const };
		}
	});
