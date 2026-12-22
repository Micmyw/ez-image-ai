import { generationJourneyReportSchema } from "@repo/config/generation-journey";
import { GROWTH_EXPERIMENT_IDS } from "@repo/config/growth-experiments";
import {
	HOMEPAGE_BIRTHDAY_VARIANTS,
	HOMEPAGE_IDEA_KEYS,
	HOMEPAGE_IDEA_PLACEMENTS,
} from "@repo/config/homepage-ideas";
import { PORTRAIT_PACK_CTAS, PORTRAIT_PACK_PLACEMENTS } from "@repo/config/portrait-packs";
import { PRICING_EVENT_NAMES } from "@repo/config/pricing-events";
import { z } from "zod";

export const conversionInputSchema = z
	.object({
		range: z.enum(["24h", "7d", "30d"]).default("30d"),
		source: z.string().max(256).optional(),
		device: z.enum(["mobile", "desktop", "tablet", "unknown"]).optional(),
	})
	.strict();
const count = z.number().int().nonnegative();
const reviewCounts = z.object({ triggered: count, clear: count, unknown: count });
const steps = z.object({
	signups: count,
	generated: count,
	succeeded: count,
	purchaseClicked: count,
	checkouts: count,
	paid: count,
});
export const conversionOutputSchema = z.object({
	generationJourney: generationJourneyReportSchema.optional(),
	since: z.string(),
	asOf: z.string(),
	homepageIdeas: z
		.array(
			z.object({
				idea: z.enum(HOMEPAGE_IDEA_KEYS),
				placement: z.enum(HOMEPAGE_IDEA_PLACEMENTS),
				previewClicks: count,
				previewVisitors: count,
				createClicks: count,
				createVisitors: count,
				variants: z
					.array(
						z.object({
							variant: z.enum(HOMEPAGE_BIRTHDAY_VARIANTS),
							createClicks: count,
							createVisitors: count,
						}),
					)
					.optional(),
			}),
		)
		.default([]),
	portraitPacks: z
		.array(
			z.object({
				placement: z.enum(PORTRAIT_PACK_PLACEMENTS),
				cta: z.enum(PORTRAIT_PACK_CTAS),
				exposed: count,
				clicked: count,
			}),
		)
		.default([]),
	experiments: z.array(
		z.object({
			experimentId: z.enum(GROWTH_EXPERIMENT_IDS),
			windowDays: count,
			variants: z.array(
				z.object({
					variant: z.string(),
					exposed: count,
					clicked: count,
					purchaseClicked: count,
					imageSubmitters: count,
					imageCreators: count,
					linked: count,
					ambiguous: count,
					checkouts: count,
					paid: count,
					mature: count,
					maturePaid: count,
					matureNewAccounts: count.optional(),
					matureNewPayers: count.optional(),
					nsfw: z.object({ browsers: reviewCounts, attempts: reviewCounts }).optional(),
				}),
			),
		}),
	),
	activity: z.array(
		z.object({
			cohort: z.enum(["new", "existing"]),
			attemptedUsers: count,
			jobs: count,
			succeeded: count,
			failed: count,
			resultViewers: count,
			downloaders: count,
			purchaseClicked: count,
			latencySamples: count,
			checkouts: count,
			paid: count,
			p50Ms: z.number().nonnegative().nullable(),
			p90Ms: z.number().nonnegative().nullable(),
		}),
	),
	aggregateTraffic: z.object({
		since: z.string(),
		views: count,
		sources: z.array(z.object({ source: z.string(), views: count })),
	}),
	generationObservations: z.array(
		z.object({
			mediaKind: z.string(),
			phase: z.string(),
			publicModel: z.string().nullable(),
			textLength: z.string().nullable(),
			inputCount: count.nullable(),
			reason: z.string().nullable(),
			observations: count,
		}),
	),
	totals: steps.extend({
		checkoutRequested: count,
		checkoutRedirected: count,
		checkoutFailed: count,
	}),
	rows: z.array(steps.extend({ source: z.string(), browsers: count })),
	sources: z.array(z.string()),
	traffic: z.object({ browsers: count, pageViews: count }),
	visitorCohort: z.object({
		registeredBrowsers: count,
		successfulBrowsers: count,
		paidBrowsers: count,
		registrationRate: z.number().min(0).max(1).nullable(),
	}),
	coverage: z.object({
		unknownSourceUsers: count,
		usersWithBrowserEvents: count,
		internalBrowsersExcluded: count,
		firstObservedAt: z.string().nullable(),
	}),
	firstAttempt: z.object({ attempted: count, succeeded: count, failed: count }),
	checkoutFailures: z.array(z.object({ category: z.string(), events: count })),
	failures: z.array(z.object({ reason: z.string(), jobs: count })),
	pricingActivity: z
		.array(z.object({ action: z.enum(PRICING_EVENT_NAMES), events: count, browsers: count }))
		.default([]),
	checkoutProducts: z.array(
		z.object({
			productKind: z.string(),
			clicked: count,
			requested: count,
			redirected: count,
			failed: count,
		}),
	),
});
export type ConversionFunnel = z.infer<typeof conversionOutputSchema>;
