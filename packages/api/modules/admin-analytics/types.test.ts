import {
	collectFirstTouchAttribution,
	parseCheckoutAttribution,
} from "@repo/utils/lib/acquisition-attribution";
import { describe, expect, it } from "vitest";

import { conversionOutputSchema } from "./conversion-types";
import { adminAnalyticsFunnelInputSchema, adminAnalyticsReportInputSchema } from "./types";

describe("admin analytics operation contracts", () => {
	it("accepts only known pricing actions and aggregate counts", () => {
		const schema = conversionOutputSchema.shape.pricingActivity;
		const row = { action: "pricing_credit_packs_selected", events: 4, browsers: 2 };
		expect(schema.parse([{ ...row, sessionHash: "private" }])).toEqual([row]);
		expect(schema.safeParse([{ ...row, action: "arbitrary" }]).success).toBe(false);
		expect(schema.parse(undefined)).toEqual([]);
	});
	it("keeps only aggregate review counts for a headline variant", () => {
		const schema =
			conversionOutputSchema.shape.experiments.element.shape.variants.element.shape.nsfw;
		const browsers = { triggered: 1, clear: 2, unknown: 3 };
		const counts = { browsers, attempts: { triggered: 2, clear: 4, unknown: 3 } };
		expect(schema.parse({ ...counts, actionRef: "private" })).toEqual(counts);
		expect(schema.parse(undefined)).toBeUndefined();
		expect(schema.safeParse({ ...counts, browsers: { ...browsers, clear: -1 } }).success).toBe(
			false,
		);
	});
	it("preserves portrait pack CTA observations through the response schema", () => {
		const row = { placement: "public-page", cta: "draw", exposed: 3, clicked: 2 };
		expect(conversionOutputSchema.shape.portraitPacks.parse([row])).toEqual([row]);
	});

	it("preserves birthday artwork counts through the response schema", () => {
		const row = {
			idea: "birthday-card",
			placement: "quick-start",
			previewClicks: 0,
			previewVisitors: 0,
			createClicks: 3,
			createVisitors: 2,
			variants: [
				{ variant: "birthday-portrait", createClicks: 2, createVisitors: 1 },
				{ variant: "birthday-dog", createClicks: 1, createVisitors: 1 },
			],
		};
		expect(conversionOutputSchema.shape.homepageIdeas.parse([row])).toEqual([row]);
	});
	it("accepts detected acquisition-source grouping and exact ChatGPT filters", () => {
		expect(
			adminAnalyticsFunnelInputSchema.parse({
				groupBy: "source",
				filters: { source: "chatgpt.com" },
			}),
		).toMatchObject({ groupBy: "source", filters: { source: "chatgpt.com" } });
	});

	it("rejects tenant override input and retains empty/unknown filters", () => {
		expect(
			adminAnalyticsFunnelInputSchema.parse({ filters: { utm_source: "", country: null } }),
		).toMatchObject({
			range: "7d",
			groupBy: "utm_source",
			environment: "production",
			filters: { utm_source: "", country: null },
		});
		expect(adminAnalyticsFunnelInputSchema.safeParse({ scope: { kind: "platform" } }).success).toBe(
			false,
		);
	});
	it("requires timezone-qualified timestamps and bounds the report period", () => {
		expect(
			adminAnalyticsReportInputSchema.safeParse({
				from: "2026-10-01T00:00:00",
				to: "2026-10-02T00:00:00",
			}).success,
		).toBe(false);
		expect(
			adminAnalyticsReportInputSchema.safeParse({
				from: "2026-10-01T08:00:00+08:00",
				to: "2026-10-02T00:00:00Z",
			}).success,
		).toBe(true);
		expect(
			adminAnalyticsReportInputSchema.safeParse({
				from: "2026-01-01T00:00:00Z",
				to: "2026-10-02T00:00:00Z",
			}).success,
		).toBe(false);
		expect(
			adminAnalyticsReportInputSchema.safeParse({
				from: "2026-10-02T00:00:00Z",
				to: "2026-10-01T00:00:00Z",
			}).success,
		).toBe(false);
	});
	it("captures bounded first-touch term/content without allowing private token values", () => {
		const first = collectFirstTouchAttribution(
			"https://ezimageai.com/?utm_term=portrait&utm_content=hero",
			"",
			new Date("2026-10-20T00:00:00Z"),
		);
		expect(first).toMatchObject({ utmTerm: "portrait", utmContent: "hero", source: "campaign" });
		expect(
			collectFirstTouchAttribution(
				"https://ezimageai.com/?utm_term=email%40example.com&utm_content=token_secret",
				"",
			),
		).toMatchObject({ utmTerm: null, utmContent: null });
		const registration = {
			...first,
			registeredAt: first.capturedAt,
			country: "GB",
			countrySource: "registration_proxy",
		};
		expect(
			parseCheckoutAttribution({
				version: 1,
				registration,
				triggerPath: "/pricing",
				triggeredAt: first.capturedAt,
			})?.registration,
		).toMatchObject({
			utmTerm: "portrait",
			utmContent: "hero",
			country: "GB",
			countrySource: "registration_proxy",
		});
	});
});
