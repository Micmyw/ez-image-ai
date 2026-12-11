import { growthExperimentVariant } from "@repo/config/growth-experiments";
import { describe, expect, it } from "vitest";

import type { AdminAnalyticsFacts, AdminAnalyticsPayment } from "./admin-analytics";
import { buildConversionExperiments } from "./conversion-experiments";
import type { ConversionEvent } from "./conversion-funnel";

const from = new Date("2026-10-01Z");
const to = new Date("2026-10-23Z");
const date = (day: number) => new Date(Date.UTC(2026, 9, day));
const hash = `sha256:${"a".repeat(64)}`;
const variant = growthExperimentVariant("pricing-default-v1", hash);
function event(
	name = "experiment_exposed",
	day = 2,
	browser = hash,
	userId: string | null = "u",
): ConversionEvent {
	return {
		id: `${name}:${day}:${browser}`,
		sessionHash: browser,
		userId,
		internal: false,
		name,
		path: "/pricing",
		source: "google",
		medium: null,
		campaign: null,
		device: "desktop",
		productKind: null,
		errorCategory: null,
		createdAt: date(day),
		diagnostics: {
			experimentId: "pricing-default-v1",
			variant: growthExperimentVariant("pricing-default-v1", browser),
		},
	};
}
function facts(): AdminAnalyticsFacts {
	return {
		users: ["u", "v", "admin"].map((id) => ({
			id,
			role: id === "admin" ? "admin" : "user",
			createdAt: from,
			isAnonymous: false,
			legacyGuest: false,
			organizationIds: [],
			registrationAttribution: null,
		})),
		checkouts: [{ id: "c", userId: "u", ownerType: "USER", ownerId: "u", createdAt: date(3) }],
		payments: [
			{
				id: "p",
				userId: "u",
				ownerType: "USER",
				ownerId: "u",
				checkoutIntentId: "c",
				subscriptionId: null,
				paidAt: date(4),
				amountMicros: 1_000_000n,
				currency: "USD",
				renewal: false,
				evidence: "verified",
				environment: "production",
			},
		],
		refunds: [],
		subscriptions: [],
		openTickets: 0,
	};
}
function row(data = facts(), events = [event()], start = from) {
	return buildConversionExperiments(data, events, start, to, {})[0]!.variants.find(
		(r) => r.variant === variant,
	)!;
}
describe("experiment conversion evidence", () => {
	it("counts first-week new payers after seven complete days from registration, including a purchase after the exposure window", () => {
		const data = facts();
		data.users[0]!.createdAt = date(3);
		data.payments[0]!.paidAt = date(9);
		const headline = "homepage-headline-v1";
		const see = {
			...event(),
			createdAt: date(1),
			diagnostics: { experimentId: headline, variant: growthExperimentVariant(headline, hash) },
		};
		const registered = { ...event("identity_observed", 3), diagnostics: null };
		const report = (end: Date) =>
			buildConversionExperiments(data, [see, registered], from, end, {})
				.find((row) => row.experimentId === headline)!
				.variants.find((row) => row.variant === see.diagnostics.variant);
		expect(report(date(9))).toMatchObject({ matureNewAccounts: 0, matureNewPayers: 0 });
		expect(report(date(11))).toMatchObject({ matureNewAccounts: 1, matureNewPayers: 1, paid: 0 });
		data.payments[0]!.renewal = true;
		expect(report(date(11))).toMatchObject({ matureNewAccounts: 1, matureNewPayers: 0 });
	});
	it("counts linked outfit participants with a new image job, completed image and verified payment once each", () => {
		const see = {
			...event(),
			diagnostics: {
				experimentId: "editor-outfit-v1",
				variant: growthExperimentVariant("editor-outfit-v1", hash),
			},
		};
		const newJob = {
			id: "first",
			userId: "u",
			productKey: "image-gpt-image-2",
			status: "SUCCEEDED",
			createdAt: date(3),
			terminalAt: date(4),
			failureCode: null,
			inputRejected: false,
		};
		const read = (jobs: (typeof newJob)[]) =>
			buildConversionExperiments(facts(), [see], from, to, {}, jobs)
				.find((e) => e.experimentId === "editor-outfit-v1")!
				.variants.find((r) => r.variant === see.diagnostics.variant);
		expect(read([newJob, { ...newJob, id: "second" }])).toMatchObject({
			exposed: 1,
			imageSubmitters: 1,
			imageCreators: 1,
			checkouts: 1,
			paid: 1,
		});
		expect(read([{ ...newJob, terminalAt: date(10) }])).toMatchObject({
			imageSubmitters: 1,
			imageCreators: 0,
		});
		expect(
			read([
				{ ...newJob, userId: "v" },
				{ ...newJob, createdAt: date(1) },
				{ ...newJob, productKey: "video-model" },
			]),
		).toMatchObject({ imageSubmitters: 0, imageCreators: 0 });
	});
	it("deduplicates repeated exposures/clicks and counts a verified exact checkout only once", () => {
		expect(
			row(facts(), [
				event(),
				event("experiment_exposed", 5),
				event("experiment_clicked", 3),
				event("experiment_clicked", 4),
				event("purchase_clicked", 3),
			]),
		).toMatchObject({
			exposed: 1,
			clicked: 1,
			purchaseClicked: 1,
			checkouts: 1,
			paid: 1,
			mature: 1,
			maturePaid: 1,
		});
	});
	it.each<Partial<AdminAnalyticsPayment>>([
		{ environment: "test" },
		{ evidence: "unknown" },
		{ renewal: true },
		{ amountMicros: 0n },
		{ paidAt: null },
		{ paidAt: date(1) },
		{ paidAt: date(9) },
		{ checkoutIntentId: "unrelated" },
		{ ownerId: "v" },
	])("rejects nonqualifying payment %s", (patch) => {
		const data = facts();
		Object.assign(data.payments[0]!, patch);
		expect(row(data).paid).toBe(0);
	});
	it("does not attribute pre-exposure checkouts even if paid afterwards", () => {
		const data = facts();
		data.checkouts[0]!.createdAt = date(1);
		expect(row(data)).toMatchObject({ checkouts: 0, paid: 0 });
	});
	it("uses a click as direct exposure evidence and excludes administrators and forged variants", () => {
		expect(row(facts(), [event("experiment_clicked")])).toMatchObject({ exposed: 1, clicked: 1 });
		expect(
			row(facts(), [event(), { ...event("identity_observed", 5), internal: true }]).exposed,
		).toBe(0);
		expect(row(facts(), [event("experiment_exposed", 2, hash, "admin")]).exposed).toBe(0);
		expect(
			row(facts(), [
				{
					...event(),
					diagnostics: {
						experimentId: "pricing-default-v1",
						variant: variant === "annual" ? "monthly" : "annual",
					},
				},
			]).exposed,
		).toBe(0);
	});
	it("retains earliest exposure outside the selected range instead of re-enrolling returning browsers", () => {
		expect(row(facts(), [event(), event("experiment_exposed", 5)], date(4)).exposed).toBe(0);
	});
	it("keeps immature cohorts separate and never fabricates an account for an anonymous browser", () => {
		expect(row(facts(), [event("experiment_exposed", 22)])).toMatchObject({
			exposed: 1,
			mature: 0,
			maturePaid: 0,
		});
		expect(row(facts(), [event("experiment_exposed", 2, hash, null)])).toMatchObject({
			exposed: 1,
			linked: 0,
			paid: 0,
		});
	});
	it("reports shared-browser and multi-browser account ambiguity without double crediting money", () => {
		expect(row(facts(), [event(), event("identity_observed", 3, hash, "v")])).toMatchObject({
			exposed: 1,
			ambiguous: 1,
			paid: 0,
		});
		const result = buildConversionExperiments(
			facts(),
			[event(), event("experiment_exposed", 3, `sha256:${"b".repeat(64)}`)],
			from,
			to,
			{},
		)[0]!;
		expect(result.variants.reduce((n, r) => n + r.ambiguous, 0)).toBe(2);
		expect(result.variants.reduce((n, r) => n + r.paid, 0)).toBe(0);
	});
	it("filters cohorts by the exposure source and device", () => {
		const result = buildConversionExperiments(
			facts(),
			[event(), { ...event("experiment_clicked", 3), source: "direct" }],
			from,
			to,
			{ source: "google", device: "desktop" },
		);
		expect(result[0]!.variants.find((r) => r.variant === variant)?.clicked).toBe(1);
		expect(
			buildConversionExperiments(facts(), [event()], from, to, {
				source: "bing",
			})[0]!.variants.every((r) => r.exposed === 0),
		).toBe(true);
	});
});
