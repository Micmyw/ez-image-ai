import { describe, expect, it } from "vitest";

import type { AdminAnalyticsFacts } from "./admin-analytics";
import { buildAdminAnalyticsFunnel } from "./admin-analytics";
import {
	buildConversionFunnel,
	registrationSource,
	type ConversionEvent,
	type ConversionJob,
} from "./conversion-funnel";

const now = new Date("2026-10-21T12:00:00Z");
const createdAt = new Date("2026-10-20T12:00:00Z");
function facts(): AdminAnalyticsFacts {
	return {
		users: ["customer", "admin", "unknown"].map((id) => ({
			id,
			role: id === "admin" ? "admin" : "user",
			createdAt,
			isAnonymous: false,
			legacyGuest: false,
			organizationIds: [],
			registrationAttribution:
				id === "unknown"
					? null
					: {
							version: 1,
							registeredAt: createdAt.toISOString(),
							source: "campaign",
							utmSource: "chatgpt.com",
						},
		})),
		checkouts: [],
		payments: [],
		refunds: [],
		subscriptions: [],
		openTickets: 0,
	};
}
function event(
	name: string,
	userId: string | null = "customer",
	sessionHash = "browser",
): ConversionEvent {
	return {
		id: name,
		name,
		userId,
		sessionHash,
		internal: userId === "admin",
		path: "/",
		source: "chatgpt.com",
		medium: null,
		campaign: null,
		device: "mobile",
		productKind: "PLAN",
		errorCategory: null,
		createdAt,
	};
}
function job(id: string, status: string): ConversionJob {
	return {
		id,
		productKey: "image-gpt-image-2",
		userId: "customer",
		createdAt: new Date(createdAt.getTime() + Number(id) * 1000),
		terminalAt: new Date(createdAt.getTime() + Number(id) * 1000 + 500),
		status,
		failureCode: status === "FAILED" ? "NO_USABLE_OUTPUT" : null,
		inputRejected: status === "FAILED",
	};
}
describe("customer conversion cohort", () => {
	it("counts selected plans and pricing activity independently of checkout and excludes staff", () => {
		const result = buildConversionFunnel(
			facts(),
			{
				events: [
					event("pricing_navigation_clicked"),
					event("pricing_section_viewed", null),
					event("pricing_section_viewed", null, "guest"),
					event("pricing_credits_clicked"),
					event("pricing_credit_packs_selected", null),
					event("pricing_credit_packs_selected", null),
					event("pricing_plan_selected"),
					event("starter_plan_clicked"),
					event("pricing_plan_selected", "admin", "staff"),
					event("pricing_plan_selected", null, "staff"),
					{ ...event("pricing_plan_selected"), device: "desktop" },
					{ ...event("pricing_plan_selected"), source: "other" },
					event("image_pass_offer_clicked"),
					{ ...event("purchase_clicked", null, "guest"), productKind: "IMAGE_PASS" },
				],
				jobs: [],
			},
			{ range: "7d", now, source: "chatgpt.com", device: "mobile" },
		);
		expect(result.pricingActivity).toEqual(
			expect.arrayContaining([
				{ action: "pricing_section_viewed", events: 2, browsers: 2 },
				{ action: "pricing_plan_selected", events: 2, browsers: 1 },
				{ action: "pricing_credit_packs_selected", events: 2, browsers: 1 },
				{ action: "pricing_credits_clicked", events: 1, browsers: 1 },
				{ action: "image_pass_offer_clicked", events: 1, browsers: 1 },
			]),
		);
		expect(result.totals.purchaseClicked).toBe(0);
		expect(result.checkoutProducts.map((row) => row.clicked)).toEqual([0, 0, 1]);
	});
	it("counts only matching exposed browsers who click the same portrait pack CTA", () => {
		const observe = (
			session: string,
			placement: string,
			cta: string,
			stage: string,
			extra: Partial<ConversionEvent> = {},
		): ConversionEvent => ({
			...event("portrait_pack_observed", null, session),
			diagnostics: { placement, cta, stage },
			...extra,
		});
		const result = buildConversionFunnel(
			facts(),
			{
				events: [
					observe("one", "homepage", "invitation", "impression"),
					observe("one", "homepage", "invitation", "impression"),
					observe("one", "homepage", "invitation", "clicked"),
					observe("one", "homepage", "invitation", "clicked"),
					observe("two", "homepage", "invitation", "impression"),
					observe("two", "homepage", "draw", "clicked"),
					observe("three", "editor", "invitation", "clicked"),
					observe("three", "editor", "invitation", "impression", { source: "other" }),
					observe("four", "public-page", "draw", "impression"),
					observe("four", "public-page", "draw", "clicked"),
					observe("staff", "public-page", "draw", "impression", { userId: "admin" }),
					observe("staff", "public-page", "draw", "clicked"),
					observe("desktop", "public-page", "draw", "impression", { device: "desktop" }),
					observe("past", "public-page", "draw", "impression", {
						createdAt: new Date("2026-09-01T00:00:00Z"),
					}),
				],
				jobs: [],
			},
			{ range: "7d", now, source: "chatgpt.com", device: "mobile" },
		);
		expect(result.portraitPacks).toEqual([
			{ placement: "homepage", cta: "invitation", exposed: 2, clicked: 1 },
			{ placement: "homepage", cta: "draw", exposed: 0, clicked: 0 },
			{ placement: "editor", cta: "invitation", exposed: 0, clicked: 0 },
			{ placement: "editor", cta: "draw", exposed: 0, clicked: 0 },
			{ placement: "public-page", cta: "draw", exposed: 1, clicked: 1 },
		]);
	});

	it("breaks down birthday clicks by displayed artwork while retaining legacy clicks in the total", () => {
		const click = (session: string, variant?: string): ConversionEvent => ({
			...event("homepage_idea_selected", null, session),
			diagnostics: {
				homepageIdea: "birthday-card",
				homepagePlacement: "quick-start",
				...(variant ? { homepageVariant: variant } : {}),
			},
		});
		const result = buildConversionFunnel(
			facts(),
			{
				events: [
					click("one", "birthday-portrait"),
					click("one", "birthday-portrait"),
					click("two", "birthday-dog"),
					click("one", "birthday-dog"),
					click("legacy"),
					{ ...click("staff", "birthday-dog"), internal: true },
				],
				jobs: [],
			},
			{ range: "7d", now },
		).homepageIdeas.find((row) => row.idea === "birthday-card");
		expect(result).toMatchObject({
			createClicks: 5,
			createVisitors: 3,
			variants: [
				{ variant: "birthday-portrait", createClicks: 2, createVisitors: 1 },
				{ variant: "birthday-dog", createClicks: 2, createVisitors: 2 },
			],
		});
	});
	it("counts homepage clicks and distinct browsers by idea and placement with report filters", () => {
		const create = (session = "one", extra: Partial<ConversionEvent> = {}): ConversionEvent => ({
			...event("homepage_idea_selected", null, session),
			diagnostics: { homepageIdea: "watercolor", homepagePlacement: "showcase" },
			...extra,
		});
		const events = [
			create(),
			create(),
			create("two"),
			create("one", { name: "homepage_idea_preview_selected" }),
			create("one", { name: "homepage_idea_preview_selected" }),
			create("internal", { internal: true }),
			create("staff", { userId: "admin" }),
			create("old", { createdAt: new Date("2026-09-01Z") }),
			create("other-source", { source: "google" }),
			create("other-device", { device: "desktop" }),
			create("legacy", { diagnostics: { homepageIdea: "christmas" } }),
			create("sheru-visitor", {
				diagnostics: { homepageIdea: "sheru-bhai", homepagePlacement: "quick-start" },
			}),
			create("gta-visitor", {
				diagnostics: { homepageIdea: "gta-6-wallpaper", homepagePlacement: "quick-start" },
			}),
			create("popup", {
				diagnostics: { homepageIdea: "christmas", homepagePlacement: "showcase" },
			}),
			create("animal", {
				diagnostics: { homepageIdea: "animal-twin", homepagePlacement: "showcase" },
			}),
			create("animal", {
				diagnostics: { homepageIdea: "animal-twin", homepagePlacement: "showcase" },
			}),
			create("card", {
				diagnostics: { homepageIdea: "animal-twin", homepagePlacement: "quick-start" },
			}),
			create("fashion", {
				name: "homepage_idea_preview_selected",
				diagnostics: { homepageIdea: "front-row", homepagePlacement: "showcase" },
			}),
			create("invalid", {
				diagnostics: { homepageIdea: "unknown", homepagePlacement: "showcase" },
			}),
		];
		const report = buildConversionFunnel(
			facts(),
			{ events, jobs: [] },
			{
				range: "7d",
				now,
				source: "chatgpt.com",
				device: "mobile",
			},
		).homepageIdeas;
		expect(report).toHaveLength(13);
		expect(report.filter((row) => row.idea === "animal-twin")).toMatchObject([
			{ placement: "showcase", createClicks: 2, createVisitors: 1 },
			{ placement: "quick-start", createClicks: 1, createVisitors: 1 },
		]);
		expect(report.find((row) => row.idea === "front-row")).toMatchObject({
			previewVisitors: 1,
			createClicks: 0,
		});
		expect(report.find((row) => row.idea === "gta-6-wallpaper")).toMatchObject({
			placement: "quick-start",
			createClicks: 1,
			createVisitors: 1,
			previewClicks: 0,
		});
		expect(report.find((row) => row.idea === "birthday-card")?.createClicks).toBe(0);
		expect(report.find((row) => row.idea === "sheru-bhai")).toMatchObject({
			placement: "quick-start",
			createClicks: 1,
			createVisitors: 1,
			previewClicks: 0,
		});
		expect(report.find((row) => row.idea === "watercolor")).toEqual({
			idea: "watercolor",
			placement: "showcase",
			previewClicks: 2,
			previewVisitors: 1,
			createClicks: 3,
			createVisitors: 2,
		});
		expect(
			report.filter((row) => row.idea === "christmas").map((row) => row.createVisitors),
		).toEqual([1, 1]);
		expect(report.find((row) => row.idea === "vintage-photo")?.createVisitors).toBe(0);
	});
	it("separates existing customer activity and completed-job latency from browser observations", () => {
		const data = facts();
		data.users.push({ ...data.users[0]!, id: "returning", createdAt: new Date("2026-08-01Z") });
		const result = buildConversionFunnel(
			data,
			{
				events: [
					event("result_viewed"),
					event("result_viewed"),
					event("result_downloaded"),
					event("editor_generation_succeeded", "returning", "returning-browser"),
					event("result_viewed", "admin", "admin-browser"),
				],
				jobs: [
					job("1", "FAILED"),
					job("2", "SUCCEEDED"),
					{
						...job("3", "SUCCEEDED"),
						userId: "returning",
						terminalAt: new Date(createdAt.getTime() + 13000),
					},
					{ ...job("4", "RUNNING"), userId: "returning", terminalAt: null },
					{ ...job("5", "SUCCEEDED"), userId: "admin" },
				],
			},
			{ range: "7d", now },
		);
		expect(result.activity[0]).toMatchObject({
			cohort: "new",
			attemptedUsers: 1,
			jobs: 2,
			succeeded: 1,
			failed: 1,
			resultViewers: 1,
			downloaders: 1,
			latencySamples: 1,
			p50Ms: 500,
			p90Ms: 500,
		});
		expect(result.activity[1]).toMatchObject({
			cohort: "existing",
			attemptedUsers: 1,
			jobs: 2,
			succeeded: 1,
			resultViewers: 0,
			latencySamples: 1,
			p50Ms: 10000,
		});
		expect(result.totals.signups).toBe(2);
	});
	it("links visits to real registrations without treating ordinary login as signup", () => {
		const observations = {
			events: [
				{ ...event("page_viewed", null), createdAt: new Date(createdAt.getTime() - 1000) },
				event("identity_observed"),
			],
			jobs: [job("1", "SUCCEEDED")],
		};
		expect(
			buildConversionFunnel(facts(), observations, { range: "7d", now }).visitorCohort
				.registeredBrowsers,
		).toBe(0);
		observations.events.push({ ...event("registration_confirmed"), id: "registration:customer" });
		expect(
			buildConversionFunnel(facts(), observations, { range: "7d", now }).visitorCohort,
		).toEqual({
			registeredBrowsers: 1,
			successfulBrowsers: 1,
			paidBrowsers: 0,
			registrationRate: 1,
		});
		observations.events[0]!.createdAt = new Date(createdAt.getTime() + 1000);
		expect(
			buildConversionFunnel(facts(), observations, { range: "7d", now }).visitorCohort
				.registeredBrowsers,
		).toBe(0);
	});
	it("also excludes administrators in the existing source-dimension funnel", () => {
		expect(
			buildAdminAnalyticsFunnel(facts(), {
				scope: { kind: "platform" },
				range: "30d",
				groupBy: "utm_source",
				now,
			}).totals.signups,
		).toBe(2);
	});
	it("excludes internal browser history, deduplicates customers and retains unknown source", () => {
		const result = buildConversionFunnel(
			facts(),
			{
				events: [
					event("page_viewed", null, "admin-browser"),
					event("identity_observed", "admin", "admin-browser"),
					event("page_viewed"),
					event("purchase_clicked"),
					{ ...event("purchase_clicked"), id: "second-click" },
				],
				jobs: [job("1", "FAILED"), job("2", "SUCCEEDED")],
			},
			{ range: "30d", now },
		);
		expect(result.totals).toMatchObject({
			signups: 2,
			generated: 1,
			succeeded: 1,
			purchaseClicked: 1,
			checkouts: 0,
			paid: 0,
		});
		expect(result.traffic.browsers).toBe(1);
		expect(result.firstAttempt).toEqual({ attempted: 1, succeeded: 0, failed: 1 });
		expect(result.failures).toEqual([{ reason: "INPUT_CONTENT_REJECTED", jobs: 1 }]);
		expect(result.coverage.unknownSourceUsers).toBe(1);
	});
	it("never treats browser activation, unverified, test, renewal or undated payments as paid", () => {
		const data = facts();
		const payment = {
			id: "p",
			ownerType: "USER",
			ownerId: "customer",
			userId: "customer",
			checkoutIntentId: null,
			subscriptionId: null,
			paidAt: createdAt,
			amountMicros: 1000000n,
			currency: "USD",
			renewal: false,
			evidence: "verified" as const,
			environment: "production" as const,
		};
		data.payments = [
			{ ...payment, evidence: "unknown" },
			{ ...payment, environment: "test" },
			{ ...payment, renewal: true },
			{ ...payment, paidAt: null },
		];
		const observations = { events: [event("subscription_activated")], jobs: [] };
		expect(buildConversionFunnel(data, observations, { range: "7d", now }).totals.paid).toBe(0);
		data.payments.push(payment);
		expect(buildConversionFunnel(data, observations, { range: "7d", now }).totals.paid).toBe(1);
	});
	it("uses the same registration cohort for source/device filtering, with missing devices unknown", () => {
		const result = buildConversionFunnel(
			facts(),
			{ events: [event("page_viewed")], jobs: [job("1", "SUCCEEDED")] },
			{ range: "7d", now, source: "chatgpt.com", device: "mobile" },
		);
		expect(result.totals).toMatchObject({ signups: 1, generated: 1, succeeded: 1 });
		expect(result.rows).toHaveLength(1);
		expect(
			registrationSource({
				version: 1,
				registeredAt: "date",
				source: "referral",
				referrerOrigin: "https://chatgpt.com",
			}),
		).toBe("chatgpt.com");
		expect(registrationSource(null)).toBe("unknown");
		expect(registrationSource({ version: 1, registeredAt: "date", source: "direct" })).toBe(
			"direct",
		);
	});
});
