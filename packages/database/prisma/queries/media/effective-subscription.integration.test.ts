import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isExplicitVideoVerificationTarget } from "../../../../../tests/load/video-verification-target";
import { createSnapshotReader } from "../../client";
import { PrismaClient, type Prisma } from "../../generated/client";
import { findEffectivePaidSubscription } from "./effective-subscription";
import { readGenerationPreflight } from "./generation-preflight";
import { getImageFundingBalance } from "./image-passes";
import {
	readVideoCatalogEligibility,
	resolveVideoRetailEligibility,
	videoEligibility,
} from "./video-retail-eligibility";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const DATABASE_URL = process.env.DATABASE_URL;
const RUN_ID = crypto.randomUUID();
const OWNER_PREFIX = `pr6-effective-subscription-${RUN_ID}`;
const PLAN_PROVIDER = `pr6-effective-subscription-${RUN_ID}`;
const NOW = new Date("2026-08-25T06:00:00.000Z");

let client: PrismaClient;
let planId: string | undefined;
const subscriptionIds: string[] = [];

describe("effective paid subscription", () => {
	beforeAll(async () => {
		client = new PrismaClient({
			adapter: new PrismaPg({ connectionString: safeTestDatabaseUrl() }),
		});
		const plan = await client.billingPlan.create({
			data: {
				provider: PLAN_PROVIDER,
				providerPriceId: `price_${crypto.randomUUID()}`,
				name: "creator",
				creditsPerPeriod: 1_000n,
				priceMicros: 19_000_000n,
				currency: "USD",
				metadata: { planId: "creator" },
			},
		});
		planId = plan.id;
	});

	afterAll(async () => {
		if (!client) return;
		const fixturePlanIds = planId ? [planId] : [];
		const [deletedSubscriptions, deletedPlans] = await client.$transaction([
			client.subscription.deleteMany({ where: { id: { in: subscriptionIds } } }),
			client.billingPlan.deleteMany({ where: { id: { in: fixturePlanIds } } }),
		]);
		const [remainingSubscriptions, remainingPlans] = await Promise.all([
			client.subscription.count({ where: { id: { in: subscriptionIds } } }),
			client.billingPlan.count({ where: { id: { in: fixturePlanIds } } }),
		]);
		if (
			deletedSubscriptions.count !== subscriptionIds.length ||
			deletedPlans.count !== fixturePlanIds.length ||
			remainingSubscriptions !== 0 ||
			remainingPlans !== 0
		) {
			throw new Error("PR6_EFFECTIVE_SUBSCRIPTION_FIXTURE_CLEANUP_FAILED");
		}
		await client.$disconnect();
	});

	it("reads current model switches and the same owner’s yearly qualification together", async () => {
		const plan = await client.billingPlan.create({
			data: {
				provider: PLAN_PROVIDER,
				providerPriceId: crypto.randomUUID(),
				name: "creator",
				creditsPerPeriod: 1000n,
				priceMicros: 190_000_000n,
				currency: "USD",
				metadata: { planId: "creator", interval: "year" },
			},
		});
		const reader = createSnapshotReader(safeTestDatabaseUrl());
		const ownerId = `${OWNER_PREFIX}-annual`;
		const end = new Date("2027-01-01T00:00:00Z");
		const startsAt = new Date("2026-01-01T00:00:00Z");
		try {
			const subscription = await client.subscription.create({
				data: {
					ownerType: "USER",
					ownerId,
					planId: plan.id,
					provider: "paypal",
					providerSubscriptionId: crypto.randomUUID(),
					status: "ACTIVE",
					currentPeriodStart: startsAt,
					currentPeriodEnd: end,
					periods: {
						create: {
							startsAt,
							endsAt: end,
							status: "ACTIVE",
							paidAmount: 190_000_000n,
							creditAmount: 1000n,
						},
					},
				},
			});
			const model = "media.model.video-test.enabled";
			const input = {
				ownerId,
				checkEligibility: true,
				catalogKeys: [model, "media.generation.enabled"],
			};
			try {
				const expected = await resolveVideoRetailEligibility(ownerId, client, NOW);
				// Desktop display must see the same current switches and effective
				// payment as the standalone catalog. No additional subscription read.
				const opts = { editor: true, videoKeys: input.catalogKeys, checkLoginBonus: true };
				for (const [id, at] of [
					[ownerId, NOW],
					["missing", NOW],
					[ownerId, end],
				] as const) {
					const account = await getImageFundingBalance(id, reader, opts, at);
					const current = await readVideoCatalogEligibility({ ...input, ownerId: id }, reader, at);
					const snapshot = account.video!;
					expect(snapshot.ownerId).toBe(id);
					expect(snapshot.disabledKeys).toEqual(current.disabledKeys);
					expect(videoEligibility(id, snapshot.subscription, snapshot.now)).toEqual(
						current.eligibility,
					);
					expect(account.paidPlan).toEqual(snapshot.subscription?.plan ?? null);
					expect(account.needsLoginBonus).toBe(true);
				}
				expect(
					(await getImageFundingBalance(ownerId, reader, { editor: true }, NOW)).video,
				).toBeUndefined();
				expect(
					(await getImageFundingBalance(ownerId, reader, { videoKeys: input.catalogKeys }, NOW))
						.video,
				).toBeUndefined();
				expect(expected).toMatchObject({ audience: "annual", validUntil: end.toISOString() });
				expect((await readVideoCatalogEligibility(input, reader, NOW)).eligibility).toEqual(
					expected,
				);
				expect(
					(await readVideoCatalogEligibility({ ...input, ownerId: "missing" }, reader, NOW))
						.eligibility?.audience,
				).toBe("standard");
				expect(
					(await readVideoCatalogEligibility({ ...input, catalogKeys: [] }, reader, end))
						.eligibility?.audience,
				).toBe("standard");
				await client.$transaction(async (tx) => {
					await tx.$executeRaw`CREATE TEMP TABLE runtime_config_override("configKey" text, active boolean, value jsonb) ON COMMIT DROP`;
					await tx.$executeRaw`INSERT INTO runtime_config_override VALUES
						(${model},true,'false'), ('media.generation.enabled',false,'false'),
						('media.generation.enabled',true,'"false"'), ('unrelated',true,'false')`;
					expect(await readVideoCatalogEligibility(input, tx, NOW)).toEqual({
						disabledKeys: new Set([model]),
						eligibility: expected,
					});
					expect(
						(await getImageFundingBalance(ownerId, tx, opts, NOW)).video?.disabledKeys,
					).toEqual(new Set([model]));
					await tx.$executeRaw`UPDATE runtime_config_override SET active=false`;
					expect(
						(await getImageFundingBalance(ownerId, tx, opts, NOW)).video?.disabledKeys,
					).toEqual(new Set());
					expect(
						await readVideoCatalogEligibility({ ...input, checkEligibility: false }, tx, NOW),
					).toEqual({ disabledKeys: new Set(), eligibility: undefined });
				});
			} finally {
				await client.billingPeriod.deleteMany({ where: { subscriptionId: subscription.id } });
				await client.subscription.delete({ where: { id: subscription.id } });
			}
		} finally {
			await reader.$disconnect();
			await client.billingPlan.delete({ where: { id: plan.id } });
		}
	});

	it.each([
		{
			label: "ACTIVE",
			status: "ACTIVE" as const,
			graceEndsAt: null,
			effective: true,
		},
		{
			label: "PAST_DUE before the grace boundary",
			status: "PAST_DUE" as const,
			graceEndsAt: new Date("2026-08-25T06:00:00.001Z"),
			effective: true,
		},
		{
			label: "PAST_DUE at the grace boundary",
			status: "PAST_DUE" as const,
			graceEndsAt: NOW,
			effective: false,
		},
		{
			label: "PAST_DUE after the grace boundary",
			status: "PAST_DUE" as const,
			graceEndsAt: new Date("2026-08-25T05:59:59.999Z"),
			effective: false,
		},
		{
			label: "CANCELED",
			status: "CANCELED" as const,
			graceEndsAt: new Date("2026-09-01T00:00:00.000Z"),
			effective: false,
		},
		{
			label: "EXPIRED",
			status: "EXPIRED" as const,
			graceEndsAt: new Date("2026-09-01T00:00:00.000Z"),
			effective: false,
		},
	])("treats $label according to the server grace clock", async (scenario) => {
		if (!planId) throw new Error("PR6 effective subscription plan fixture is missing");
		const ownerId = `${OWNER_PREFIX}-${scenario.status.toLowerCase()}-${crypto.randomUUID()}`;
		const createdSubscription = await client.subscription.create({
			data: {
				ownerType: "USER",
				ownerId,
				provider: "stripe",
				providerSubscriptionId: `sub_${crypto.randomUUID()}`,
				planId,
				status: scenario.status,
				graceEndsAt: scenario.graceEndsAt,
				currentPeriodStart: new Date("2026-08-01T00:00:00Z"),
				currentPeriodEnd: new Date("2026-09-01T00:00:00Z"),
				...(scenario.status !== "CANCELED"
					? {
							periods: {
								create: {
									startsAt: new Date("2026-08-01T00:00:00Z"),
									endsAt: new Date("2026-09-01T00:00:00Z"),
									status: "ACTIVE" as const,
									paidAmount: 19_000_000n,
									creditAmount: 1_000n,
								},
							},
						}
					: {}),
			},
		});
		subscriptionIds.push(createdSubscription.id);

		const effectiveSubscription = await findEffectivePaidSubscription(
			{ ownerType: "USER", ownerId, now: NOW },
			client,
		);

		const preflight = await readGenerationPreflight(
			{ ownerId, now: NOW, checkDailyCost: false, imagePass: false },
			client,
		);
		expect(preflight.paidPlan).toEqual(effectiveSubscription?.plan ?? null);

		if (!scenario.effective) {
			expect(effectiveSubscription).toBeNull();
			return;
		}
		expect(effectiveSubscription).toMatchObject({
			ownerType: "USER",
			ownerId,
			status: scenario.status,
			plan: { name: "creator", metadata: { planId: "creator" } },
		});
	});

	it("does not use an older payment for grace after the latest paid period is fully refunded", async () => {
		if (!planId) throw new Error("Effective subscription plan fixture is missing");
		const ownerId = `${OWNER_PREFIX}-refunded-grace`;
		const subscription = await client.subscription.create({
			data: {
				ownerType: "USER",
				ownerId,
				provider: "paypal",
				providerSubscriptionId: `sub_${crypto.randomUUID()}`,
				planId,
				status: "PAST_DUE",
				graceEndsAt: new Date("2026-09-01T00:00:00Z"),
				currentPeriodStart: new Date("2026-08-01T00:00:00Z"),
				currentPeriodEnd: new Date("2026-09-01T00:00:00Z"),
				periods: {
					create: [
						{
							startsAt: new Date("2026-07-01T00:00:00Z"),
							endsAt: new Date("2026-08-01T00:00:00Z"),
							status: "CLOSED",
							paidAmount: 19_000_000n,
							creditAmount: 1_000n,
						},
						{
							startsAt: new Date("2026-08-01T00:00:00Z"),
							endsAt: new Date("2026-09-01T00:00:00Z"),
							status: "REFUNDED",
							paidAmount: 19_000_000n,
							refundedAmount: 19_000_000n,
							creditAmount: 1_000n,
							refundedCredits: 1_000n,
						},
					],
				},
			},
		});
		subscriptionIds.push(subscription.id);

		await expect(
			findEffectivePaidSubscription({ ownerType: "USER", ownerId, now: NOW }, client),
		).resolves.toBeNull();
	});

	it.each([
		{
			label: "an unpaid renewal after a paid period",
			previousRefund: 0n,
			latestPaid: 0n,
			latestRefund: 0n,
			latestStatus: "PENDING" as const,
		},
		{
			label: "a partial annual refund that reclaimed this month's credits",
			previousRefund: 95_000_000n,
			latestPaid: 190_000_000n,
			latestRefund: 95_000_000n,
			latestStatus: "REFUNDED" as const,
		},
		{
			label: "a new paid period after an older refunded payment",
			previousRefund: 190_000_000n,
			latestPaid: 19_000_000n,
			latestRefund: 0n,
			latestStatus: "ACTIVE" as const,
		},
	])("preserves legitimate grace for $label", async (scenario) => {
		const subscription = await createGraceSubscription([
			{
				startsAt: new Date("2026-07-01T00:00:00Z"),
				endsAt: new Date("2026-08-01T00:00:00Z"),
				status: "CLOSED",
				paidAmount: 190_000_000n,
				refundedAmount: scenario.previousRefund,
				creditAmount: 1_000n,
			},
			{
				startsAt: new Date("2026-08-01T00:00:00Z"),
				endsAt: new Date("2026-09-01T00:00:00Z"),
				status: scenario.latestStatus,
				paidAmount: scenario.latestPaid,
				refundedAmount: scenario.latestRefund,
				creditAmount: 1_000n,
				refundedCredits: scenario.latestStatus === "REFUNDED" ? 1_000n : 0n,
			},
		]);
		await expect(
			findEffectivePaidSubscription(
				{ ownerType: "USER", ownerId: subscription.ownerId, now: NOW },
				client,
			),
		).resolves.toMatchObject({ id: subscription.id, status: "PAST_DUE" });
	});

	it("does not use a future paid period as grace evidence before it starts", async () => {
		const subscription = await createGraceSubscription([
			{
				startsAt: new Date("2026-09-01T00:00:00Z"),
				endsAt: new Date("2026-10-01T00:00:00Z"),
				status: "PENDING",
				paidAmount: 19_000_000n,
				creditAmount: 1_000n,
			},
		]);
		await expect(
			findEffectivePaidSubscription(
				{ ownerType: "USER", ownerId: subscription.ownerId, now: NOW },
				client,
			),
		).resolves.toBeNull();
	});

	it.each(
		(["ACTIVE", "CANCELED", "PAST_DUE"] as const).flatMap((status) =>
			[true, false].map((fullRefund) => ({ status, fullRefund })),
		),
	)("uses the original Stripe invoice for $status (full refund: $fullRefund)", async (scenario) => {
		const invoiceId = `annual_${crypto.randomUUID()}`;
		const subscription = await createGraceSubscription(
			Array.from({ length: 12 }, (_, index) => ({
				startsAt: new Date(Date.UTC(2026, index, 1)),
				endsAt: new Date(Date.UTC(2026, index + 1, 1)),
				providerInvoiceId: invoiceId,
				paidAmount: 120_000_000n,
				refundedAmount: index === 0 ? (scenario.fullRefund ? 120_000_000n : 60_000_000n) : 0n,
				creditAmount: 1_000n,
				refundedCredits: scenario.fullRefund || index < 6 ? 1_000n : 0n,
				status: scenario.fullRefund || index < 6 ? ("REFUNDED" as const) : ("ACTIVE" as const),
			})),
		);
		await client.subscription.update({
			where: { id: subscription.id },
			data: {
				provider: "stripe",
				status: scenario.status,
				currentPeriodStart: new Date("2026-01-01T00:00:00Z"),
				currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
				graceEndsAt: new Date("2027-01-08T00:00:00Z"),
			},
		});
		const now = new Date(
			scenario.status === "PAST_DUE" ? "2027-01-02T00:00:00Z" : "2026-02-15T00:00:00Z",
		);
		const ownerId = subscription.ownerId;
		const result = await findEffectivePaidSubscription({ ownerType: "USER", ownerId, now }, client);
		for (const imagePass of [true, false]) {
			const snapshot = await readGenerationPreflight(
				{ ownerId, now, checkDailyCost: false, imagePass },
				client,
			);
			expect(snapshot.paidPlan).toEqual(result?.plan ?? null);
		}
		if (scenario.fullRefund) expect(result).toBeNull();
		else expect(result).toMatchObject({ id: subscription.id });
	});

	it("isolates the user funding projection, retaining paid-through access until refund termination", async () => {
		const now = Date.now();
		const subscription = await createGraceSubscription([
			{
				startsAt: new Date(now - 60_000),
				endsAt: new Date(now + 60_000),
				status: "ACTIVE",
				paidAmount: 100n,
				creditAmount: 1n,
			},
		]);
		const { ownerId, id } = subscription;
		const balance = async () => (await getImageFundingBalance(ownerId, client)).paidPlan;
		await client.subscription.update({
			where: { id },
			data: {
				ownerType: "ORGANIZATION",
				status: "CANCELED",
				currentPeriodStart: new Date(now - 60_000),
				currentPeriodEnd: new Date(now + 60_000),
			},
		});
		expect(await balance()).toBeNull();
		const organization = await findEffectivePaidSubscription(
			{ ownerType: "ORGANIZATION", ownerId },
			client,
		);
		expect(organization?.plan).toMatchObject({ productKind: "PLAN", name: "creator" });
		await client.subscription.update({ where: { id }, data: { ownerType: "USER" } });
		expect(await balance()).toEqual(organization?.plan);
		await client.subscription.update({
			where: { id },
			data: { refundTerminationRequestedAt: new Date() },
		});
		expect(await balance()).toBeNull();
	});

	it("uses a new Stripe payment after an older annual invoice was fully refunded", async () => {
		const oldInvoiceId = `old_annual_${crypto.randomUUID()}`;
		const newInvoiceId = `new_annual_${crypto.randomUUID()}`;
		const subscription = await createGraceSubscription(
			Array.from({ length: 24 }, (_, index) => ({
				startsAt: new Date(Date.UTC(2025, index, 1)),
				endsAt: new Date(Date.UTC(2025, index + 1, 1)),
				providerInvoiceId: index < 12 ? oldInvoiceId : newInvoiceId,
				paidAmount: 120_000_000n,
				refundedAmount: index === 0 ? 120_000_000n : 0n,
				creditAmount: 1_000n,
				status: index < 12 ? ("REFUNDED" as const) : ("ACTIVE" as const),
			})),
		);
		await client.subscription.update({
			where: { id: subscription.id },
			data: {
				provider: "stripe",
				status: "ACTIVE",
				currentPeriodStart: new Date("2026-01-01T00:00:00Z"),
				currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
			},
		});
		await expect(
			findEffectivePaidSubscription(
				{ ownerType: "USER", ownerId: subscription.ownerId, now: NOW },
				client,
			),
		).resolves.toMatchObject({ id: subscription.id });
	});

	it("keeps a valid replacement selected when an old refunded subscription gets a later update", async () => {
		const old = await createGraceSubscription([
			{
				startsAt: new Date("2026-07-01T00:00:00Z"),
				endsAt: new Date("2026-08-01T00:00:00Z"),
				paidAmount: 19_000_000n,
				creditAmount: 1_000n,
			},
			{
				startsAt: new Date("2026-08-01T00:00:00Z"),
				endsAt: new Date("2026-09-01T00:00:00Z"),
				paidAmount: 19_000_000n,
				refundedAmount: 19_000_000n,
				creditAmount: 1_000n,
				status: "REFUNDED",
			},
		]);
		const replacement = await client.subscription.create({
			data: {
				ownerType: "USER",
				ownerId: old.ownerId,
				provider: "waffo",
				providerSubscriptionId: `sub_${crypto.randomUUID()}`,
				planId: old.planId,
				status: "ACTIVE",
				currentPeriodStart: new Date("2026-08-01T00:00:00Z"),
				currentPeriodEnd: new Date("2026-09-01T00:00:00Z"),
				updatedAt: NOW,
				periods: {
					create: {
						startsAt: new Date("2026-08-01T00:00:00Z"),
						endsAt: new Date("2026-09-01T00:00:00Z"),
						paidAmount: 19_000_000n,
						creditAmount: 1_000n,
						status: "ACTIVE",
					},
				},
			},
		});
		subscriptionIds.push(replacement.id);
		await client.subscription.update({
			where: { id: old.id },
			data: { updatedAt: new Date(NOW.getTime() + 1) },
		});
		await expect(
			findEffectivePaidSubscription({ ownerType: "USER", ownerId: old.ownerId, now: NOW }, client),
		).resolves.toMatchObject({ id: replacement.id, status: "ACTIVE" });
	});
});

async function createGraceSubscription(
	periods: Prisma.BillingPeriodCreateWithoutSubscriptionInput[],
) {
	if (!planId) throw new Error("Effective subscription plan fixture is missing");
	const subscription = await client.subscription.create({
		data: {
			ownerType: "USER",
			ownerId: `${OWNER_PREFIX}-${crypto.randomUUID()}`,
			provider: "paypal",
			providerSubscriptionId: `sub_${crypto.randomUUID()}`,
			planId,
			status: "PAST_DUE",
			graceEndsAt: new Date("2026-09-01T00:00:00Z"),
			currentPeriodStart: new Date("2026-08-01T00:00:00Z"),
			currentPeriodEnd: new Date("2026-09-01T00:00:00Z"),
			periods: { create: periods },
		},
	});
	subscriptionIds.push(subscription.id);
	return subscription;
}

function safeTestDatabaseUrl(): string {
	if (!TEST_DATABASE_URL) {
		throw new Error("BLOCKED_BY_ENVIRONMENT: TEST_DATABASE_URL is required");
	}
	if (DATABASE_URL && TEST_DATABASE_URL === DATABASE_URL) {
		throw new Error("UNSAFE_TEST_DATABASE: TEST_DATABASE_URL must not equal DATABASE_URL");
	}
	const parsed = new URL(TEST_DATABASE_URL);
	const allowedDatabases = new Set([
		"/ezpic_pr6_subscriptions_test",
		"/ezpic_pr7_growth_operations_test",
		"/ezpic_pr8_test",
		...(process.env.CI === "true" ? ["/ai_media_foundation_test"] : []),
	]);
	const safeNamedDatabase = /^\/ezpic_[a-z0-9_]+_test$/.test(parsed.pathname);
	if (
		(parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") ||
		(parsed.port !== "55432" && !isExplicitVideoVerificationTarget(parsed)) ||
		(!allowedDatabases.has(parsed.pathname) && !safeNamedDatabase)
	) {
		throw new Error("UNSAFE_TEST_DATABASE: expected an approved disposable EzPic database");
	}
	return TEST_DATABASE_URL;
}
