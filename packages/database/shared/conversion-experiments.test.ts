import { growthExperimentVariant } from "@repo/config/growth-experiments";
import { describe, expect, it } from "vitest";

import type { AdminAnalyticsFacts, AdminAnalyticsPayment } from "./admin-analytics";
import { buildConversionExperiments } from "./conversion-experiments";
import type { ConversionEvent, ConversionJob } from "./conversion-funnel";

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
describe("homepage image review comparison", () => {
	const experimentId = "homepage-headline-v2";
	const model = "image-gpt-image-2";
	const action = (n: number) => `6d4d1ea9-00c7-41e9-891b-${String(n).padStart(12, "0")}`;
	const exposure = (browser = hash) => ({
		...event("experiment_exposed", 2, browser, null),
		path: "/",
		diagnostics: { experimentId, variant: growthExperimentVariant(experimentId, browser) },
	});
	const observed = (n: number, rejected = false, day = 3): ConversionEvent => ({
		...event("generation_journey_observed_v1", day, hash, null),
		id: `click-${n}-${rejected}`,
		diagnostics: {
			version: 1,
			stage: rejected ? "generation_failed_observed" : "generate_clicked",
			...(rejected ? { reason: "nsfw_rejected" } : {}),
			actionRef: action(n),
			publicModel: model,
		},
	});
	function admitted(n: number, id = n): ConversionEvent {
		const entityHash = "sha256:" + String(id).padStart(64, "0");
		return {
			...event("generation_journey_confirmed_v1", 4, hash, null),
			id: "journey:v1:job_admitted:" + entityHash,
			diagnostics: {
				version: 1,
				stage: "job_admitted",
				actionRef: action(n),
				entityHash,
				jobHash: hash,
			},
		};
	}
	const job = (n: number, fields: Partial<ConversionJob> = {}): ConversionJob => ({
		id: String(n),
		admissionEventId: admitted(n).id,
		productKey: model,
		userId: "guest",
		createdAt: date(4),
		terminalAt: date(5),
		status: "SUCCEEDED",
		nsfwRejected: false,
		failureCode: null,
		inputRejected: false,
		...fields,
	});
	function rows(events: ConversionEvent[], jobs: ConversionJob[] = [], source?: string) {
		return buildConversionExperiments(facts(), events, from, to, { source }, jobs).find(
			(row) => row.experimentId === experimentId,
		)!.variants;
	}
	const report = (events: ConversionEvent[], jobs: ConversionJob[] = [], source?: string) =>
		rows([exposure(), ...events], jobs, source).find(
			(row) => row.variant === exposure().diagnostics.variant,
		)!.nsfw;
	const zero = { triggered: 0, clear: 0, unknown: 0 };

	it("separates the two arms and counts a repeated click, refusal or admission only once", () => {
		const other = Array.from("bcdef0123456789", (c) => "sha256:" + c.repeat(64)).find(
			(id) => exposure(id).diagnostics.variant !== exposure().diagnostics.variant,
		)!;
		expect(other).toBeDefined();
		const results = rows(
			[
				exposure(),
				exposure(),
				observed(1, true),
				observed(1),
				observed(1),
				observed(1, true),
				observed(2),
				admitted(2),
				admitted(2),
				exposure(other),
				...[observed(1), admitted(3)].map((entry, i) => ({
					...entry,
					sessionHash: other,
					userId: "u",
					diagnostics: { ...entry.diagnostics, actionRef: action(3) },
					id: i ? entry.id : "other-click",
				})),
			],
			[job(2), job(3, { userId: "u" })],
		);
		expect(results.find((r) => r.variant === exposure().diagnostics.variant)).toMatchObject({
			linked: 0,
			nsfw: { browsers: { ...zero, triggered: 1 }, attempts: { ...zero, triggered: 1, clear: 1 } },
		});
		expect(results.find((r) => r.variant === exposure(other).diagnostics.variant)).toMatchObject({
			linked: 1,
			nsfw: { browsers: { ...zero, clear: 1 }, attempts: { ...zero, clear: 1 } },
		});
	});
	it("requires explicit image evidence, not a generic failure or content-policy code", () => {
		const events = [1, 2, 3, 4, 5].flatMap((n) => [observed(n), admitted(n)]);
		expect(
			report(events, [
				job(1, { status: "FAILED", nsfwRejected: true }),
				job(2, { status: "FAILED", failureCode: "PROVIDER_POLICY_REJECTED_CHARGED" }),
				job(3, { status: "FAILED", failureCode: "CONTENT_NOT_ALLOWED", inputRejected: true }),
				job(4, { status: "RUNNING", terminalAt: null }),
				job(5, { status: "FAILED", failureCode: "GENERATION_TIMEOUT" }),
			]),
		).toEqual({
			browsers: { ...zero, triggered: 1 },
			attempts: { ...zero, triggered: 1, unknown: 4 },
		});
	});
	it("keeps incomplete, ambiguous and out-of-window results out of the clear denominator", () => {
		expect(
			report(
				[
					observed(1),
					admitted(1),
					observed(2),
					admitted(2),
					observed(3),
					admitted(3),
					admitted(3, 4),
					observed(5),
					observed(6),
					admitted(6),
					observed(7),
					admitted(7),
				],
				[
					job(1),
					job(2, { terminalAt: date(9), nsfwRejected: true }),
					job(3),
					job(4),
					job(6, { productKey: "video-fast" }),
					job(7, { admissionEventId: null }),
				],
			),
		).toEqual({
			browsers: { ...zero, unknown: 1 },
			attempts: { ...zero, clear: 1, unknown: 5 },
		});
	});
	it("ignores non-users, unmatched blocks, internal or ambiguous browsers and filtered exposures", () => {
		const none = { browsers: zero, attempts: zero };
		expect(report([observed(1, true), observed(2, false, 1), observed(3, false, 9)])).toEqual(none);
		expect(report([observed(1), observed(1, true)], [], "bing")).toEqual(none);
		expect(
			report([observed(1), observed(1, true), event("identity_observed", 4, hash, "admin")]),
		).toEqual(none);
		expect(
			report([observed(1), observed(1, true), event(), event("identity_observed", 4, hash, "v")]),
		).toEqual(none);
		expect(
			buildConversionExperiments(facts(), [event()], from, to, {})[0]!.variants[0],
		).not.toHaveProperty("nsfw");
	});
});

describe("experiment conversion evidence", () => {
	it("starts a separate window for the same browser when the homepage headline changes", () => {
		const data = facts();
		data.users[0]!.createdAt = date(11);
		data.checkouts[0]!.createdAt = date(12);
		data.payments[0]!.paidAt = date(13);
		const exposure = (
			experimentId: "homepage-headline-v1" | "homepage-headline-v2",
			day: number,
		) => ({
			...event("experiment_exposed", day, hash, null),
			path: "/",
			diagnostics: { experimentId, variant: growthExperimentVariant(experimentId, hash) },
		});
		const old = exposure("homepage-headline-v1", 1);
		const current = exposure("homepage-headline-v2", 10);
		const registered = { ...event("identity_observed", 11), diagnostics: null };
		const reports = buildConversionExperiments(data, [old, current, registered], from, to, {});
		const exposed = (id: string) =>
			reports.find((report) => report.experimentId === id)?.variants.filter((row) => row.exposed);
		expect(exposed("homepage-headline-v1")).toMatchObject([
			{ exposed: 1, matureNewAccounts: 0, matureNewPayers: 0, paid: 0 },
		]);
		expect(exposed("homepage-headline-v2")).toMatchObject([
			{ exposed: 1, matureNewAccounts: 1, matureNewPayers: 1, paid: 1 },
		]);
	});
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
