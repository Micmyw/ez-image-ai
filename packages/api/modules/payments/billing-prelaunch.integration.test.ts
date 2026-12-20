import { PrismaPg } from "@prisma/adapter-pg";
import {
	bindPaymentCheckoutIntentSession,
	createPaymentCheckoutIntent,
	findEffectivePaidSubscription,
	ingestPaymentEvent,
	markPaymentCheckoutIntentProviderCreating,
	runSerializable,
	reserveCredits,
	settleCredits,
	releaseCredits,
} from "@repo/database";
import { PrismaClient } from "@repo/database/generated-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isExplicitVideoVerificationTarget } from "../../../../tests/load/video-verification-target";
import { reconcileSubscriptionsWithClient } from "../../../jobs/src/handlers/reconcile-subscriptions-core";
import { reconcileProviderPaymentEvents } from "../../../payments/provider/event-reconciliation";
import { normalizeProviderBillingEvent } from "../../../payments/provider/lifecycle-normalization";
import { applyProviderBillingFact } from "../../../payments/provider/lifecycle-reducer";
import { processProviderPaymentEvent } from "../../../payments/provider/processor";
import { requeuePreviouslyUnsupportedRefunds } from "../../../payments/provider/refund-repair";
import {
	recoverRefundTerminations,
	terminateRefundedSubscription,
} from "../../../payments/provider/refund-termination";
import { grantDueBillingPeriods } from "../../../payments/provider/stripe/reducer";
import {
	confirmSubscriptionCancellation,
	recoverSubscriptionCancellations,
	requestSubscriptionCancellation,
} from "../../../payments/provider/subscription-cancellation";
import type { PaymentProvider } from "../../../payments/types";
import { loadUserPlanEntitlement } from "../media/lib/plan-entitlement";

const prefix = `billing-prelaunch-${crypto.randomUUID()}`;
const now = new Date();
let client: PrismaClient;

describe("production payment business regressions", () => {
	beforeAll(() => {
		const connectionString = process.env.TEST_DATABASE_URL;
		if (!connectionString || connectionString === process.env.DATABASE_URL) {
			throw new Error("UNSAFE_TEST_DATABASE");
		}
		const target = new URL(connectionString);
		if (
			!["127.0.0.1", "localhost"].includes(target.hostname) ||
			(target.port !== "55432" && !isExplicitVideoVerificationTarget(target)) ||
			(target.pathname !== "/ai_media_foundation_test" &&
				!isExplicitVideoVerificationTarget(target))
		)
			throw new Error("UNSAFE_TEST_DATABASE");
		client = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
	});

	afterAll(async () => {
		if (!client) return;
		await client.$transaction(async (tx) => {
			const accounts = await tx.creditAccount.findMany({
				where: { ownerId: { startsWith: prefix } },
			});
			const accountIds = accounts.map(({ id }) => id);
			await tx.$executeRaw`ALTER TABLE "credit_ledger_entry" DISABLE TRIGGER "credit_ledger_entry_immutable"`;
			try {
				await tx.creditLedgerEntry.deleteMany({ where: { accountId: { in: accountIds } } });
			} finally {
				await tx.$executeRaw`ALTER TABLE "credit_ledger_entry" ENABLE TRIGGER "credit_ledger_entry_immutable"`;
			}
			await tx.creditReservationAllocation.deleteMany({
				where: { reservation: { accountId: { in: accountIds } } },
			});
			await tx.creditReservation.deleteMany({ where: { accountId: { in: accountIds } } });
			await tx.generationJob.deleteMany({ where: { ownerId: { startsWith: prefix } } });
			await tx.generationQuote.deleteMany({ where: { ownerId: { startsWith: prefix } } });
			await tx.creditLot.deleteMany({ where: { accountId: { in: accountIds } } });
			await tx.creditAccount.deleteMany({ where: { id: { in: accountIds } } });
			await tx.subscriptionPaymentAdjustment.deleteMany({
				where: { subscription: { ownerId: { startsWith: prefix } } },
			});
			const subscriptions = await tx.subscription.findMany({
				where: { ownerId: { startsWith: prefix } },
				select: { id: true },
			});
			const subscriptionIds = subscriptions.map((s) => s.id);
			await tx.outboxEvent.deleteMany({ where: { aggregateId: { in: subscriptionIds } } });
			await tx.auditLog.deleteMany({ where: { targetId: { in: subscriptionIds } } });
			await tx.subscription.deleteMany({ where: { ownerId: { startsWith: prefix } } });
			await tx.purchase.deleteMany({ where: { userId: { startsWith: prefix } } });
			await tx.paymentCheckoutIntent.deleteMany({ where: { ownerId: { startsWith: prefix } } });
			await tx.paymentCustomer.deleteMany({ where: { ownerId: { startsWith: prefix } } });
			await tx.billingPlan.deleteMany({ where: { providerPriceId: { contains: prefix } } });
			const events = await tx.paymentEvent.findMany({
				where: { providerEventId: { startsWith: prefix } },
			});
			await tx.auditLog.deleteMany({ where: { targetId: { in: events.map(({ id }) => id) } } });
			await tx.outboxEvent.deleteMany({
				where: { aggregateId: { in: events.map(({ id }) => id) } },
			});
			await tx.paymentEvent.deleteMany({ where: { id: { in: events.map(({ id }) => id) } } });
			await tx.paymentReconciliationCheckpoint.deleteMany({
				where: { id: { startsWith: prefix } },
			});
			await tx.user.deleteMany({ where: { id: { startsWith: prefix } } });
		});
		await client.$disconnect();
	});

	it("keeps a canceled prepaid year usable and grants its next paid month exactly once", async () => {
		const fixture = await prepare("paypal", "year");
		const cancel = normalizeProviderBillingEvent("paypal", {
			id: `${prefix}-cancel`,
			event_type: "BILLING.SUBSCRIPTION.CANCELLED",
			create_time: now.toISOString(),
			resource: { id: fixture.fact.providerSubscriptionId, custom_id: fixture.checkout.intent.id },
		});
		await runSerializable(client, (tx) => applyProviderBillingFact(cancel, tx));
		expect(await effective(fixture.ownerId)).not.toBeNull();
		const nextMonth = new Date(addMonths(fixture.startsAt, 1).getTime() + 1000);
		await grantDueBillingPeriods({ now: nextMonth, limit: 10000 }, client);
		await grantDueBillingPeriods({ now: nextMonth, limit: 10000 }, client);
		const periods = await periodsFor(fixture.fact.providerSubscriptionId);
		expect(periods[1]?.status).toBe("ACTIVE");
		expect(
			await client.creditLedgerEntry.count({
				where: { referenceKey: periods[1]!.grantReferenceKey! },
			}),
		).toBe(1);
		expect(await effective(fixture.ownerId, fixture.endsAt)).toBeNull();
		expect(await purchaseAttributionFor("paypal", fixture.fact.providerSubscriptionId)).toEqual(
			fixture.checkout.intent.attribution,
		);
	});

	it.each([
		["waffo", "paypal", "month", "month"],
		["paypal", "waffo", "month", "month"],
		["waffo", "paypal", "year", "year"],
		["paypal", "waffo", "year", "year"],
		["waffo", "paypal", "month", "year"],
		["paypal", "waffo", "month", "year"],
		["waffo", "paypal", "year", "month"],
		["paypal", "waffo", "year", "month"],
	] as const)(
		"requires confirmed cancellation and paid expiry for %s to %s (%s to %s)",
		async (provider, nextProvider, interval, nextInterval) => {
			const original = await prepare(provider, interval);
			const driver = await ordinaryCancellationDriver(original);
			await Promise.all([driver.request(), driver.request()]);
			expect(
				await client.outboxEvent.count({
					where: { dedupeKey: `subscription-cancellation:${driver.subscriptionId}` },
				}),
			).toBe(1);
			expect(await effective(original.ownerId)).not.toBeNull();
			if (provider === "waffo") {
				await runSerializable(client, (tx) =>
					applyProviderBillingFact(
						normalizeProviderBillingEvent("waffo", {
							eventId: `${prefix}-canceling-${driver.subscriptionId}`,
							eventType: "subscription.canceling",
							timestamp: now.toISOString(),
							data: { orderId: original.fact.providerSubscriptionId },
						}),
						tx,
					),
				);
			}
			driver.inspect.mockResolvedValue("PENDING");
			await expect(driver.run()).rejects.toThrow("SUBSCRIPTION_CANCELLATION_CONFIRMATION_PENDING");
			await reconcileSubscriptionsWithClient(
				{ now: original.endsAt, providerNames: [provider] },
				client,
			);
			expect(await effective(original.ownerId, original.endsAt)).toBeNull();
			await expect(
				prepare(nextProvider, nextInterval, {
					ownerId: original.ownerId,
					checkoutAt: original.endsAt,
					pay: false,
				}),
			).rejects.toThrow("PAYMENT_SUBSCRIPTION_ALREADY_EXISTS");
			driver.inspect.mockResolvedValue("DISABLED");
			await driver.run();
			await driver.run();
			await expect(
				prepare(nextProvider, nextInterval, {
					ownerId: original.ownerId,
					checkoutAt: new Date(original.endsAt.getTime() - 1),
					pay: false,
				}),
			).rejects.toThrow("PAYMENT_SUBSCRIPTION_ALREADY_EXISTS");
			const replacement = await prepare(nextProvider, nextInterval, {
				ownerId: original.ownerId,
				startsAt: original.endsAt,
				checkoutAt: original.endsAt,
			});
			const before = await client.creditLedgerEntry.count({
				where: { account: { ownerId: original.ownerId } },
			});
			await runSerializable(client, (tx) => applyProviderBillingFact(original.fact, tx));
			await runSerializable(client, (tx) =>
				applyProviderBillingFact(
					{
						...original.fact,
						payment: null,
						occurredAt: addMonths(original.endsAt, 1),
						providerEventId: `${prefix}-late-active-${driver.subscriptionId}`,
					},
					tx,
				),
			);
			const replacementSubscription = await client.subscription.findUniqueOrThrow({
				where: {
					provider_providerSubscriptionId: {
						provider: nextProvider,
						providerSubscriptionId: replacement.fact.providerSubscriptionId,
					},
				},
			});
			expect(
				await effective(original.ownerId, new Date(original.endsAt.getTime() + 1000)),
			).toMatchObject({
				id: replacementSubscription.id,
			});
			expect(
				await client.creditLedgerEntry.count({
					where: { account: { ownerId: original.ownerId } },
				}),
			).toBe(before);
			await expect(
				runSerializable(client, (tx) =>
					applyProviderBillingFact(
						{
							...original.fact,
							payment: {
								...original.fact.payment,
								providerPaymentId: `${prefix}-unseen-${driver.subscriptionId}`,
							},
						},
						tx,
					),
				),
			).rejects.toThrow("PAYMENT_PROVIDER_TERMINATED_SUBSCRIPTION_PAYMENT_REVIEW_REQUIRED");
			expect(
				await client.subscription.findUniqueOrThrow({ where: { id: driver.subscriptionId } }),
			).toMatchObject({
				renewalDisabledAt: now,
				status: "CANCELED",
				currentPeriodEnd: original.endsAt,
			});
		},
	);

	it.each(["paypal", "waffo"] as const)(
		"retains the second paid month on %s before switching providers",
		async (provider) => {
			const fixture = await prepare(provider, "month", {
				startsAt: addMonths(new Date(now.getTime() - 86400000), -1),
			});
			const nextEnd = addMonths(fixture.endsAt, 1);
			await runSerializable(client, (tx) =>
				applyProviderBillingFact(
					{
						...fixture.fact,
						occurredAt: fixture.endsAt,
						providerEventId: `${prefix}-second-${fixture.checkout.intent.id}`,
						currentPeriod: { periodStart: fixture.endsAt, periodEnd: nextEnd },
						payment: {
							...fixture.fact.payment,
							providerPaymentId: `${prefix}-second-payment-${fixture.checkout.intent.id}`,
							periodStart: fixture.endsAt,
							periodEnd: nextEnd,
						},
					},
					tx,
				),
			);
			await runSerializable(client, (tx) =>
				applyProviderBillingFact(
					{
						...fixture.fact,
						status: "CANCELED",
						cancelAtPeriodEnd: true,
						occurredAt: now,
						providerEventId: `${prefix}-closed-${fixture.checkout.intent.id}`,
						currentPeriod: fixture.fact.currentPeriod,
						payment: null,
					},
					tx,
				),
			);
			expect(await effective(fixture.ownerId)).not.toBeNull();
			expect(
				await client.subscription.findUniqueOrThrow({
					where: {
						provider_providerSubscriptionId: {
							provider,
							providerSubscriptionId: fixture.fact.providerSubscriptionId,
						},
					},
				}),
			).toMatchObject({ currentPeriodEnd: nextEnd, renewalDisabledAt: now });
			const nextProvider = provider === "paypal" ? "waffo" : "paypal";
			await expect(
				prepare(nextProvider, "month", { ownerId: fixture.ownerId, pay: false }),
			).rejects.toThrow("PAYMENT_SUBSCRIPTION_ALREADY_EXISTS");
			await expect(
				prepare(nextProvider, "year", {
					ownerId: fixture.ownerId,
					checkoutAt: nextEnd,
					pay: false,
				}),
			).resolves.toBeDefined();
		},
	);

	it.each(["PENDING", "UNKNOWN", "RENEWING"] as const)(
		"recovers ordinary cancellation retries from %s without releasing checkout",
		async (state) => {
			const fixture = await prepare("waffo", "month");
			const driver = await ordinaryCancellationDriver(fixture);
			await driver.request();
			driver.inspect.mockResolvedValue(state);
			driver.cancel.mockRejectedValue(new Error("sensitive timeout"));
			await expect(driver.run()).rejects.toThrow("SUBSCRIPTION_CANCELLATION_CONFIRMATION_PENDING");
			expect(await effective(fixture.ownerId)).not.toBeNull();
			expect(
				await client.subscription.findUniqueOrThrow({ where: { id: driver.subscriptionId } }),
			).toMatchObject({
				renewalDisabledAt: null,
				cancellationError: "SUBSCRIPTION_CANCELLATION_CONFIRMATION_PENDING",
			});
			await client.outboxEvent.update({
				where: { dedupeKey: `subscription-cancellation:${driver.subscriptionId}` },
				data: { status: "DEAD_LETTER", attempts: 10 },
			});
			await recoverSubscriptionCancellations(client);
			await recoverSubscriptionCancellations(client);
			expect(
				await client.outboxEvent.findUniqueOrThrow({
					where: { dedupeKey: `subscription-cancellation:${driver.subscriptionId}` },
				}),
			).toMatchObject({ status: "PENDING", attempts: 0 });
			driver.inspect.mockResolvedValue("DISABLED");
			await driver.run();
			expect(await effective(fixture.ownerId)).not.toBeNull();
		},
	);

	it("confirms a cancellation accepted before a network timeout without sending it twice", async () => {
		const fixture = await prepare("paypal", "month");
		const driver = await ordinaryCancellationDriver(fixture);
		await driver.request();
		driver.inspect.mockResolvedValueOnce("RENEWING").mockResolvedValue("DISABLED");
		driver.cancel.mockRejectedValue(new Error("response timeout"));
		await driver.run();
		await driver.run();
		expect(driver.cancel).toHaveBeenCalledTimes(1);
		expect(await effective(fixture.ownerId)).not.toBeNull();
	});

	it("does not infer closure or send a cancellation while inspecting an ambiguous historical row", async () => {
		const fixture = await prepare("waffo", "month");
		const driver = await ordinaryCancellationDriver(fixture);
		await client.subscription.update({
			where: { id: driver.subscriptionId },
			data: { status: "EXPIRED", cancelAtPeriodEnd: true },
		});
		await recoverSubscriptionCancellations(client);
		driver.inspect.mockResolvedValue("RENEWING");
		await expect(driver.run()).rejects.toThrow("SUBSCRIPTION_CANCELLATION_CONFIRMATION_PENDING");
		expect(driver.cancel).not.toHaveBeenCalled();
		driver.inspect.mockResolvedValue("DISABLED");
		await driver.run();
		expect(
			await client.subscription.findUniqueOrThrow({ where: { id: driver.subscriptionId } }),
		).toMatchObject({ renewalDisabledAt: now });
	});

	it("keeps mismatched merchant environments and missing bindings away from cancellation APIs", async () => {
		const fixture = await prepare("paypal", "month");
		const driver = await ordinaryCancellationDriver(fixture);
		await driver.request();
		await client.paymentEvent.update({
			where: { id: driver.receiptId },
			data: { providerEnvironment: "live" },
		});
		await expect(driver.run()).rejects.toThrow("SUBSCRIPTION_CANCELLATION_ENVIRONMENT_MISMATCH");
		expect(driver.inspect).not.toHaveBeenCalled();
		await client.paymentEvent.update({
			where: { id: driver.receiptId },
			data: { providerEnvironment: "sandbox" },
		});
		await client.paymentCheckoutIntent.update({
			where: { id: fixture.checkout.intent.id },
			data: { providerSessionId: null },
		});
		await expect(driver.run()).rejects.toThrow("SUBSCRIPTION_CANCELLATION_BINDING_INVALID");
		expect(driver.inspect).not.toHaveBeenCalled();
	});

	it("rejects cancellation against another billing owner without creating delivery work", async () => {
		const fixture = await prepare("paypal", "month");
		const driver = await ordinaryCancellationDriver(fixture);
		await expect(
			requestSubscriptionCancellation(
				{
					purchaseId: driver.purchaseId,
					ownerType: "USER",
					ownerId: `${prefix}-wrong-owner`,
				},
				client,
			),
		).rejects.toThrow("SUBSCRIPTION_CANCELLATION_BINDING_INVALID");
		expect(
			await client.outboxEvent.count({
				where: { dedupeKey: `subscription-cancellation:${driver.subscriptionId}` },
			}),
		).toBe(0);
	});

	it("does not give expired ACTIVE subscriptions paid-model or pack-bonus eligibility", async () => {
		const fixture = await prepare("paypal", "month", {
			startsAt: addMonths(new Date(now.getTime() - 86400000), -1),
		});
		expect(await effective(fixture.ownerId)).toBeNull();
	});
	it.each(["month", "year"] as const)(
		"queues renewal cancellation after the current %s payment is fully refunded",
		async (interval) => {
			const fixture = await prepare("paypal", interval);
			await refund(fixture, "termination-request", interval === "year" ? "190.00" : "19.00");
			const subscription = await client.subscription.findUniqueOrThrow({
				where: {
					provider_providerSubscriptionId: {
						provider: "paypal",
						providerSubscriptionId: fixture.fact.providerSubscriptionId,
					},
				},
			});
			expect(await effective(fixture.ownerId)).toBeNull();
			expect(
				await client.outboxEvent.count({
					where: {
						aggregateId: subscription.id,
						eventType: "SUBSCRIPTION_REFUND_TERMINATION",
					},
				}),
			).toBe(1);
		},
	);
	it.each(["month", "year"] as const)(
		"admits only one channel for concurrent purchases of the same %s plan",
		async (interval) => {
			const ownerId = `${prefix}-same-plan-${interval}`;
			await client.user.create({
				data: {
					id: ownerId,
					email: `${ownerId}@example.test`,
					name: "Concurrent checkout regression",
					emailVerified: true,
					createdAt: now,
					updatedAt: now,
				},
			});
			const results = await Promise.allSettled(
				(["paypal", "waffo"] as const).map((provider) =>
					prepare(provider, interval, { ownerId, pay: false }),
				),
			);
			expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
			const rejected = results.find((result) => result.status === "rejected");
			expect(rejected?.reason).toMatchObject({ message: "PAYMENT_CHECKOUT_INTENT_CONFLICT" });
			expect(await client.paymentCheckoutIntent.count({ where: { ownerId } })).toBe(1);
		},
	);

	it.each([
		["paypal", "waffo", "month", "month"],
		["paypal", "waffo", "year", "year"],
		["waffo", "paypal", "month", "month"],
		["waffo", "paypal", "year", "year"],
		["paypal", "waffo", "month", "year"],
		["paypal", "waffo", "year", "month"],
		["waffo", "paypal", "month", "year"],
		["waffo", "paypal", "year", "month"],
	] as const)(
		"terminates %s after refund, then grants %s immediately (%s to %s) once",
		async (originalProvider, nextProvider, interval, nextInterval) => {
			const original = await prepare(originalProvider, interval);
			const attemptNext = () => prepare(nextProvider, interval, { ownerId: original.ownerId });
			await expect(attemptNext()).rejects.toThrow("PAYMENT_SUBSCRIPTION_ALREADY_EXISTS");

			const refundReceipt = await refund(
				original,
				"switch-full-refund",
				interval === "year" ? "190.00" : "19.00",
			);
			expect(await effective(original.ownerId)).toBeNull();
			await expect(attemptNext()).rejects.toThrow("PAYMENT_SUBSCRIPTION_ALREADY_EXISTS");
			await runSerializable(client, (tx) =>
				applyProviderBillingFact(
					{
						...original.fact,
						providerEventId: `${prefix}-${original.checkout.intent.id}-canceled`,
						status: "CANCELED",
						cancelAtPeriodEnd: true,
						occurredAt: now,
						payment: null,
					},
					tx,
				),
			);
			await expect(attemptNext()).rejects.toThrow("PAYMENT_SUBSCRIPTION_ALREADY_EXISTS");
			expect(
				await client.paymentCheckoutIntent.count({ where: { ownerId: original.ownerId } }),
			).toBe(1);

			const cancellation = await terminationDriver(original);
			await cancellation.run();
			expect(cancellation.cancel).toHaveBeenCalledExactlyOnceWith(
				original.fact.providerSubscriptionId,
			);
			await cancellation.run();
			expect(cancellation.cancel).toHaveBeenCalledTimes(1);
			const replacement = await prepare(nextProvider, nextInterval, {
				ownerId: original.ownerId,
				startsAt: now,
			});
			await runSerializable(client, (tx) => applyProviderBillingFact(original.fact, tx));
			await processProviderPaymentEvent({ paymentEventId: refundReceipt.id }, client);
			await runSerializable(client, (tx) => applyProviderBillingFact(replacement.fact, tx));
			const replacementSubscription = await client.subscription.findUniqueOrThrow({
				where: {
					provider_providerSubscriptionId: {
						provider: nextProvider,
						providerSubscriptionId: replacement.fact.providerSubscriptionId,
					},
				},
			});
			expect(await effective(original.ownerId)).toMatchObject({
				id: replacementSubscription.id,
				status: "ACTIVE",
			});
			expect(
				await client.creditAccount.findUniqueOrThrow({
					where: { ownerType_ownerId: { ownerType: "USER", ownerId: original.ownerId } },
				}),
			).toMatchObject({ spendableCredits: 700n, reservedCredits: 0n, creditDebt: 0n });
			expect(
				await client.creditLedgerEntry.count({
					where: {
						referenceKey: `${nextProvider}-payment:${replacement.fact.payment.providerPaymentId}:period:0:grant`,
					},
				}),
			).toBe(1);
			expect(
				(await periodsFor(original.fact.providerSubscriptionId)).every(
					(period) =>
						period.status === "REFUNDED" && period.refundedCredits === period.creditAmount,
				),
			).toBe(true);
		},
	);

	it.each(["PENDING", "UNKNOWN", "RENEWING"] as const)(
		"keeps admission closed while cancellation is %s, then recovers",
		async (state) => {
			const fixture = await prepare("waffo", "month");
			await refund(fixture, "full", "19.00");
			const driver = await terminationDriver(fixture);
			driver.inspect.mockReset().mockResolvedValue(state);
			driver.cancel.mockRejectedValue(new Error("network failure with sensitive response"));
			await expect(driver.run()).rejects.toThrow("REFUND_TERMINATION_CONFIRMATION_PENDING");
			expect(
				await client.subscription.findUniqueOrThrow({ where: { id: driver.subscriptionId } }),
			).toMatchObject({
				refundTerminatedAt: null,
				refundTerminationError: "REFUND_TERMINATION_CONFIRMATION_PENDING",
			});
			await expect(
				prepare("paypal", "year", { ownerId: fixture.ownerId, checkoutAt: fixture.endsAt }),
			).rejects.toThrow("PAYMENT_SUBSCRIPTION_ALREADY_EXISTS");
			await client.outboxEvent.update({
				where: { dedupeKey: `refund-termination:${driver.subscriptionId}` },
				data: { status: "DEAD_LETTER", attempts: 10 },
			});
			await recoverRefundTerminations(client);
			await recoverRefundTerminations(client);
			expect(
				await client.outboxEvent.findUniqueOrThrow({
					where: { dedupeKey: `refund-termination:${driver.subscriptionId}` },
				}),
			).toMatchObject({ status: "PENDING", attempts: 0 });
			driver.inspect.mockResolvedValue("DISABLED");
			await driver.run();
			const replacement = await prepare("paypal", "year", { ownerId: fixture.ownerId });
			expect(await effective(replacement.ownerId)).not.toBeNull();
		},
	);

	it("upgrades a previously processed full refund without repeating ledger mutations", async () => {
		const fixture = await prepare("paypal", "month");
		await refund(fixture, "pre-upgrade-full", "19.00");
		const driver = await terminationDriver(fixture);
		await client.subscription.update({
			where: { id: driver.subscriptionId },
			data: {
				refundTerminationRequestedAt: null,
				refundTerminationPaymentId: null,
				refundTerminationEnvironment: null,
			},
		});
		await client.outboxEvent.delete({
			where: { dedupeKey: `refund-termination:${driver.subscriptionId}` },
		});
		const account = await client.creditAccount.findUniqueOrThrow({
			where: { ownerType_ownerId: { ownerType: "USER", ownerId: fixture.ownerId } },
		});
		const entriesBefore = await client.creditLedgerEntry.count({
			where: { accountId: account.id },
		});
		await recoverRefundTerminations(client);
		await recoverRefundTerminations(client);
		expect(
			await client.subscription.findUniqueOrThrow({ where: { id: driver.subscriptionId } }),
		).toMatchObject({ refundTerminationEnvironment: "sandbox" });
		expect(await client.outboxEvent.count({ where: { aggregateId: driver.subscriptionId } })).toBe(
			1,
		);
		expect(await client.creditLedgerEntry.count({ where: { accountId: account.id } })).toBe(
			entriesBefore,
		);
		await driver.run();
		await prepare("waffo", "month", { ownerId: fixture.ownerId });
	});

	it("wakes cancellation inspection on a verified closure callback without prematurely opening checkout", async () => {
		const fixture = await prepare("paypal", "month");
		await refund(fixture, "full", "19.00");
		const driver = await terminationDriver(fixture);
		await client.outboxEvent.update({
			where: { dedupeKey: `refund-termination:${driver.subscriptionId}` },
			data: { status: "DEAD_LETTER", attempts: 10, availableAt: fixture.endsAt },
		});
		await runSerializable(client, (tx) =>
			applyProviderBillingFact(
				{
					...fixture.fact,
					payment: null,
					status: "CANCELED",
					cancelAtPeriodEnd: true,
					occurredAt: now,
					providerEventId: `${fixture.fact.providerEventId}-closure`,
				},
				tx,
			),
		);
		expect(
			await client.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `refund-termination:${driver.subscriptionId}` },
			}),
		).toMatchObject({ status: "PENDING", attempts: 0 });
		await expect(prepare("waffo", "month", { ownerId: fixture.ownerId })).rejects.toThrow(
			"PAYMENT_SUBSCRIPTION_ALREADY_EXISTS",
		);
		driver.inspect.mockReset().mockResolvedValue("DISABLED");
		await driver.run();
		await prepare("waffo", "month", { ownerId: fixture.ownerId });
	});

	it("settles a cancellation accepted before the HTTP response was lost", async () => {
		const fixture = await prepare("paypal", "month");
		await refund(fixture, "full", "19.00");
		const driver = await terminationDriver(fixture);
		driver.cancel.mockRejectedValue(new Error("timeout"));
		await driver.run();
		expect(
			await client.subscription.findUniqueOrThrow({ where: { id: driver.subscriptionId } }),
		).toMatchObject({ refundTerminatedAt: now });
	});

	it.each(["live", undefined])(
		"does not call a provider in an unproven/mismatched environment (%s)",
		async (environment) => {
			const fixture = await prepare("paypal", "month");
			await refund(fixture, "full", "19.00");
			const driver = await terminationDriver(fixture, { PAYPAL_ENVIRONMENT: environment });
			await expect(driver.run()).rejects.toThrow("REFUND_TERMINATION_ENVIRONMENT_MISMATCH");
			expect(driver.inspect).not.toHaveBeenCalled();
			expect(driver.cancel).not.toHaveBeenCalled();
			await expect(prepare("waffo", "month", { ownerId: fixture.ownerId })).rejects.toThrow(
				"PAYMENT_SUBSCRIPTION_ALREADY_EXISTS",
			);
		},
	);

	it("only admits one replacement across channels after confirmed termination", async () => {
		const fixture = await prepare("paypal", "month");
		await refund(fixture, "full", "19.00");
		await (await terminationDriver(fixture)).run();
		const results = await Promise.allSettled(
			(["paypal", "waffo"] as const).map((provider) =>
				prepare(provider, "year", { ownerId: fixture.ownerId, pay: false }),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
	});

	it.each(["paypal", "waffo"] as const)(
		"%s only terminates for the latest fully refunded payment",
		async (provider) => {
			const first = await prepare(provider, "month", {
				startsAt: addMonths(new Date(now.getTime() - 86400000), -1),
			});
			const renewed = {
				...first,
				fact: {
					...first.fact,
					providerEventId: `${first.fact.providerEventId}-renew`,
					occurredAt: first.endsAt,
					currentPeriod: { periodStart: first.endsAt, periodEnd: addMonths(first.endsAt, 1) },
					payment: {
						...first.fact.payment,
						providerPaymentId: `${first.fact.payment.providerPaymentId}-renew`,
						periodStart: first.endsAt,
						periodEnd: addMonths(first.endsAt, 1),
					},
				},
			};
			await runSerializable(client, (tx) => applyProviderBillingFact(renewed.fact, tx));
			expect(await purchaseAttributionFor(provider, first.fact.providerSubscriptionId)).toEqual(
				first.checkout.intent.attribution,
			);
			await refund(first, "historical-full", "19.00");
			await refund(renewed, "current-partial", "9.50");
			const driver = await terminationDriver(first);
			await driver.run();
			expect(driver.inspect).not.toHaveBeenCalled();
			expect(await effective(first.ownerId)).not.toBeNull();
			expect(
				await client.outboxEvent.count({ where: { aggregateId: driver.subscriptionId } }),
			).toBe(0);
			await refund(renewed, "current-remainder", "9.50");
			await driver.run();
			expect(await purchaseAttributionFor(provider, first.fact.providerSubscriptionId)).toEqual(
				first.checkout.intent.attribution,
			);
			expect(await effective(first.ownerId)).toBeNull();
			expect(
				await client.outboxEvent.count({ where: { aggregateId: driver.subscriptionId } }),
			).toBe(1);
		},
	);

	it("confirms already canceled renewal after refund without sending another cancellation", async () => {
		const fixture = await prepare("paypal", "month");
		await runSerializable(client, (tx) =>
			applyProviderBillingFact(
				{
					...fixture.fact,
					payment: null,
					providerEventId: `${fixture.fact.providerEventId}-cancel`,
					occurredAt: now,
					status: "CANCELED",
					cancelAtPeriodEnd: true,
				},
				tx,
			),
		);
		await expect(prepare("waffo", "month", { ownerId: fixture.ownerId })).rejects.toThrow(
			"PAYMENT_SUBSCRIPTION_ALREADY_EXISTS",
		);
		await refund(fixture, "full", "19.00");
		const driver = await terminationDriver(fixture);
		driver.inspect.mockReset().mockResolvedValue("DISABLED");
		await driver.run();
		expect(driver.cancel).not.toHaveBeenCalled();
		await prepare("waffo", "month", { ownerId: fixture.ownerId });
	});

	it("repays refunded consumption from the new subscription before making credits spendable", async () => {
		const fixture = await prepare("paypal", "month");
		const account = await client.creditAccount.findUniqueOrThrow({
			where: { ownerType_ownerId: { ownerType: "USER", ownerId: fixture.ownerId } },
		});
		const spent = await reserve(fixture.ownerId, account.id, 500n);
		await settleCredits(
			{ reservationId: spent.id, amount: 500n, referenceKey: `${spent.id}:settle` },
			client,
		);
		await refund(fixture, "full", "19.00");
		expect(
			await client.creditAccount.findUniqueOrThrow({ where: { id: account.id } }),
		).toMatchObject({ creditDebt: 500n, spendableCredits: 0n });
		await (await terminationDriver(fixture)).run();
		await prepare("waffo", "month", { ownerId: fixture.ownerId });
		expect(
			await client.creditAccount.findUniqueOrThrow({ where: { id: account.id } }),
		).toMatchObject({ creditDebt: 0n, spendableCredits: 200n });
	});

	it("retains unexpected money on a terminated subscription for review without reviving rights", async () => {
		const fixture = await prepare("paypal", "month");
		await refund(fixture, "full", "19.00");
		const driver = await terminationDriver(fixture);
		await driver.run();
		await prepare("waffo", "year", { ownerId: fixture.ownerId });
		const replacement = await effective(fixture.ownerId);
		const eventId = `${prefix}-unexpected-payment`;
		const { event } = await ingestPaymentEvent(
			{
				provider: "paypal",
				providerEnvironment: "sandbox",
				providerEventId: eventId,
				verifiedAt: now,
				envelope: {
					id: eventId,
					event_type: "PAYMENT.SALE.COMPLETED",
					create_time: now.toISOString(),
					resource: {
						id: `${eventId}-sale`,
						billing_agreement_id: fixture.fact.providerSubscriptionId,
						state: "completed",
						amount: { total: "19.00", currency: "USD" },
					},
				},
			},
			client,
		);
		expect(await processProviderPaymentEvent({ paymentEventId: event.id }, client)).toMatchObject({
			outcome: "DEAD_LETTER",
			grantsCreated: 0,
		});
		expect(await client.paymentEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({
			failureReason: "PAYMENT_PROVIDER_TERMINATED_SUBSCRIPTION_PAYMENT_REVIEW_REQUIRED",
			envelope: { resource: { id: `${eventId}-sale` } },
		});
		await runSerializable(client, (tx) =>
			applyProviderBillingFact(
				{
					...fixture.fact,
					payment: null,
					providerEventId: `${fixture.fact.providerEventId}-reactivate`,
					occurredAt: new Date(now.getTime() + 1000),
				},
				tx,
			),
		);
		expect(
			await client.subscription.findUniqueOrThrow({ where: { id: driver.subscriptionId } }),
		).toMatchObject({ status: "CANCELED", refundTerminatedAt: now });
		expect(replacement).not.toBeNull();
		expect(replacement?.id).not.toBe(driver.subscriptionId);
		expect(await effective(fixture.ownerId)).toEqual(replacement);
	});

	it.each([
		["paypal", "creator", 700n, 19_000_000n, "19.00"],
		["waffo", "creator", 700n, 19_000_000n, "19.00"],
		["paypal", "starter", 250n, 9_900_000n, "9.90"],
		["waffo", "starter", 250n, 9_900_000n, "9.90"],
	] as const)(
		"%s %s grants each paid month once and never restores access after refund and a past-due callback",
		async (provider, planId, credits, priceMicros, refundAmount) => {
			const first = await prepare(provider, "month", {
				planId,
				startsAt: addMonths(new Date(now.getTime() - 86400000), -1),
			});
			const renewal = {
				...first,
				startsAt: first.endsAt,
				endsAt: addMonths(first.endsAt, 1),
				fact: {
					...first.fact,
					providerEventId: `${first.fact.providerEventId}-renewal`,
					occurredAt: first.endsAt,
					currentPeriod: { periodStart: first.endsAt, periodEnd: addMonths(first.endsAt, 1) },
					payment: {
						...first.fact.payment,
						providerPaymentId: `${first.fact.payment.providerPaymentId}-renewal`,
						periodStart: first.endsAt,
						periodEnd: addMonths(first.endsAt, 1),
					},
				},
			};
			await runSerializable(client, (tx) => applyProviderBillingFact(renewal.fact, tx));
			expect(await loadUserPlanEntitlement(first.ownerId, { client, now })).toMatchObject({
				id: planId,
				monthlyCredits: Number(credits),
			});
			expect(
				await client.creditLot.findMany({
					where: { account: { ownerId: first.ownerId } },
					orderBy: { expiresAt: "asc" },
					select: { grantedAmount: true, expiresAt: true },
				}),
			).toEqual([
				{ grantedAmount: credits, expiresAt: first.endsAt },
				{ grantedAmount: credits, expiresAt: renewal.endsAt },
			]);
			const receipt = await refund(renewal, "latest-payment-full-refund", refundAmount);
			expect(await effective(first.ownerId)).toBeNull();
			await runSerializable(client, (tx) =>
				applyProviderBillingFact(
					{
						...renewal.fact,
						providerEventId: `${first.fact.providerEventId}-past-due`,
						status: "PAST_DUE",
						occurredAt: now,
						payment: null,
					},
					tx,
				),
			);
			expect(await loadUserPlanEntitlement(first.ownerId, { client, now })).toMatchObject({
				id: "free",
			});
			await runSerializable(client, (tx) => applyProviderBillingFact(first.fact, tx));
			await runSerializable(client, (tx) => applyProviderBillingFact(renewal.fact, tx));
			await processProviderPaymentEvent({ paymentEventId: receipt.id }, client);
			expect(await effective(first.ownerId)).toBeNull();
			const periods = await periodsFor(first.fact.providerSubscriptionId);
			expect(periods).toHaveLength(2);
			expect(periods[0]).toMatchObject({ paidAmount: priceMicros, refundedAmount: 0n });
			expect(periods[1]).toMatchObject({
				status: "REFUNDED",
				paidAmount: priceMicros,
				refundedAmount: priceMicros,
				refundedCredits: credits,
			});
			const grants = await client.creditLedgerEntry.findMany({
				where: { account: { ownerId: first.ownerId }, type: "GRANT" },
				select: { amount: true, referenceKey: true },
			});
			expect(grants).toHaveLength(2);
			for (const period of periods) {
				expect(grants).toContainEqual({ amount: credits, referenceKey: period.grantReferenceKey });
			}
		},
	);

	it("fulfills a newly owned checkout with a different payer without rewriting historical ownership", async () => {
		const original = await prepare("paypal", "month", {
			startsAt: addMonths(new Date(now.getTime() - 86400000), -1),
		});
		await client.subscription.update({
			where: {
				provider_providerSubscriptionId: {
					provider: "paypal",
					providerSubscriptionId: original.fact.providerSubscriptionId,
				},
			},
			data: { status: "EXPIRED", cancelAtPeriodEnd: true, renewalDisabledAt: now },
		});
		const replacement = await prepare("paypal", "month", {
			ownerId: original.ownerId,
			payerId: "NEW-PAYER",
		});
		expect(
			await client.purchase.findUniqueOrThrow({
				where: {
					provider_subscriptionId: {
						provider: "paypal",
						subscriptionId: replacement.fact.providerSubscriptionId,
					},
				},
			}),
		).toMatchObject({ customerId: "NEW-PAYER" });
		await runSerializable(client, (tx) =>
			applyProviderBillingFact(
				{
					...original.fact,
					payment: null,
					status: "EXPIRED",
					providerEventId: `${prefix}-old-callback`,
					occurredAt: new Date(now.getTime() + 1000),
				},
				tx,
			),
		);
		expect(
			await client.paymentCustomer.findUniqueOrThrow({
				where: {
					provider_ownerType_ownerId: {
						provider: "paypal",
						ownerType: "USER",
						ownerId: original.ownerId,
					},
				},
			}),
		).toMatchObject({ providerCustomerId: "NEW-PAYER" });
		expect(
			await client.purchase.findUniqueOrThrow({
				where: {
					provider_subscriptionId: {
						provider: "paypal",
						subscriptionId: original.fact.providerSubscriptionId,
					},
				},
			}),
		).toMatchObject({ customerId: original.fact.providerCustomerId });
	});

	it.each(["paypal", "waffo"] as const)(
		"%s full annual refund revokes current and future credits and survives payment replay",
		async (provider) => {
			const fixture = await prepare(provider, "year");
			const eventId = `${prefix}-refund-${provider}`;
			const envelope =
				provider === "paypal"
					? {
							id: eventId,
							event_type: "PAYMENT.SALE.REFUNDED",
							create_time: now.toISOString(),
							resource: {
								id: `${eventId}-refund`,
								state: "completed",
								sale_id: fixture.fact.payment.providerPaymentId,
								amount: { total: "190.00", currency: "USD" },
							},
						}
					: {
							id: eventId,
							eventType: "refund.succeeded",
							eventId: `${eventId}-refund`,
							timestamp: now.toISOString(),
							data: {
								orderId: fixture.fact.providerSubscriptionId,
								paymentId: fixture.fact.payment.providerPaymentId,
								refundStatus: "succeeded",
								amount: "190.00",
								currency: "USD",
							},
						};
			const { event } = await ingestPaymentEvent(
				{ provider, providerEventId: eventId, verifiedAt: now, envelope },
				client,
			);
			expect(await processProviderPaymentEvent({ paymentEventId: event.id }, client)).toMatchObject(
				{ outcome: "PROCESSED" },
			);
			expect(await effective(fixture.ownerId)).toBeNull();
			expect(
				await client.creditAccount.findUniqueOrThrow({
					where: { ownerType_ownerId: { ownerType: "USER", ownerId: fixture.ownerId } },
				}),
			).toMatchObject({ spendableCredits: 0n, creditDebt: 0n });
			await runSerializable(client, (tx) => applyProviderBillingFact(fixture.fact, tx));
			await processProviderPaymentEvent({ paymentEventId: event.id }, client);
			await grantDueBillingPeriods(
				{ now: new Date(addMonths(fixture.startsAt, 1).getTime() + 1000), limit: 10000 },
				client,
			);
			const periods = await periodsFor(fixture.fact.providerSubscriptionId);
			expect(periods).toHaveLength(12);
			expect(
				periods.every((period) => period.status === "REFUNDED" && period.refundedCredits === 700n),
			).toBe(true);
			expect(
				await client.creditLedgerEntry.count({
					where: { referenceKey: periods[1]!.grantReferenceKey! },
				}),
			).toBe(0);
			expect(await effective(fixture.ownerId)).toBeNull();
		},
	);

	it.each(["paypal", "waffo"] as const)(
		"%s cumulative partial refunds cannot overgrant a later annual month",
		async (provider) => {
			const fixture = await prepare(provider, "year");
			await refund(fixture, "half", "95.00");
			expect(await effective(fixture.ownerId)).not.toBeNull();
			let periods = await periodsFor(fixture.fact.providerSubscriptionId);
			expect(periods.reduce((sum, period) => sum + period.refundedCredits, 0n)).toBe(4200n);
			const seventhMonth = new Date(periods[6]!.startsAt.getTime() + 1000);
			await grantDueBillingPeriods({ now: seventhMonth, limit: 10000 }, client);
			await refund(fixture, "remainder", "95.00");
			periods = await periodsFor(fixture.fact.providerSubscriptionId);
			expect(periods.every((period) => period.status === "REFUNDED")).toBe(true);
			expect(
				await client.creditAccount.findUniqueOrThrow({
					where: { ownerType_ownerId: { ownerType: "USER", ownerId: fixture.ownerId } },
				}),
			).toMatchObject({ spendableCredits: 0n, creditDebt: 0n });
		},
	);

	it.each(["paypal", "waffo"] as const)(
		"%s refund delivered before the payment is requeued when its transaction is bound",
		async (provider) => {
			const fixture = await prepare(provider, "month", { pay: false });
			const event = await refundEvent(fixture, "early", "19.00");
			await expect(
				processProviderPaymentEvent({ paymentEventId: event.id }, client),
			).rejects.toThrow("PAYMENT_PROVIDER_CHECKOUT_CORRELATION_MISSING");
			await runSerializable(client, (tx) => applyProviderBillingFact(fixture.fact, tx));
			expect(
				await client.paymentEvent.findUniqueOrThrow({ where: { id: event.id } }),
			).toMatchObject({ status: "FAILED" });
			expect(await processProviderPaymentEvent({ paymentEventId: event.id }, client)).toMatchObject(
				{ outcome: "PROCESSED" },
			);
			expect(await effective(fixture.ownerId)).toBeNull();
		},
	);

	it.each([
		{ provider: "paypal", finish: "release" },
		{ provider: "waffo", finish: "release" },
		{ provider: "paypal", finish: "settle" },
		{ provider: "waffo", finish: "settle" },
	] as const)(
		"$provider accounts for spent credits and a simultaneous refund before reservation $finish",
		async ({ provider, finish }) => {
			const fixture = await prepare(provider, "month");
			const account = await client.creditAccount.findUniqueOrThrow({
				where: { ownerType_ownerId: { ownerType: "USER", ownerId: fixture.ownerId } },
			});
			const spent = await reserve(fixture.ownerId, account.id, 100n);
			await settleCredits(
				{ reservationId: spent.id, amount: 100n, referenceKey: `${spent.id}:settle` },
				client,
			);
			const pending = await reserve(fixture.ownerId, account.id, 200n);
			const first = await refundEvent(fixture, "concurrent-a", "9.50");
			const second = await refundEvent(fixture, "concurrent-b", "9.50");
			await Promise.all(
				[first, second].map((event) =>
					processProviderPaymentEvent({ paymentEventId: event.id }, client),
				),
			);
			expect(
				await client.creditAccount.findUniqueOrThrow({ where: { id: account.id } }),
			).toMatchObject({ spendableCredits: 0n, reservedCredits: 200n, creditDebt: 100n });
			if (finish === "release")
				await releaseCredits(
					{ reservationId: pending.id, referenceKey: `${pending.id}:release` },
					client,
				);
			else
				await settleCredits(
					{ reservationId: pending.id, amount: 200n, referenceKey: `${pending.id}:settle` },
					client,
				);
			await processProviderPaymentEvent({ paymentEventId: first.id }, client);
			expect(
				await client.creditAccount.findUniqueOrThrow({ where: { id: account.id } }),
			).toMatchObject({
				spendableCredits: 0n,
				reservedCredits: 0n,
				creditDebt: finish === "release" ? 100n : 300n,
			});
			expect(
				await client.subscriptionPaymentAdjustment.count({
					where: { provider, providerPaymentId: fixture.fact.payment.providerPaymentId },
				}),
			).toBe(2);
		},
	);

	it("requeues a previously unsupported verified refund through Outbox exactly once", async () => {
		const fixture = await prepare("waffo", "month");
		const event = await refundEvent(fixture, "legacy-unsupported", "19.00");
		await client.paymentEvent.update({
			where: { id: event.id },
			data: {
				status: "DEAD_LETTER",
				failureReason: "PAYMENT_PROVIDER_REFUND_REVIEW_REQUIRED",
				lastErrorClass: "TERMINAL",
			},
		});
		await requeuePreviouslyUnsupportedRefunds(client);
		await requeuePreviouslyUnsupportedRefunds(client);
		expect(
			await client.outboxEvent.count({ where: { dedupeKey: `refund-support-v1:${event.id}` } }),
		).toBe(1);
		expect(await processProviderPaymentEvent({ paymentEventId: event.id }, client)).toMatchObject({
			outcome: "PROCESSED",
		});
		expect(await effective(fixture.ownerId)).toBeNull();
	});

	it("a PayPal reversal after a partial refund withdraws at most the original payment", async () => {
		const fixture = await prepare("paypal", "month");
		await refund(fixture, "partial-before-reversal", "9.50");
		const providerEventId = `${prefix}-reversal`;
		const { event } = await ingestPaymentEvent(
			{
				provider: "paypal",
				providerEventId,
				verifiedAt: now,
				envelope: {
					id: providerEventId,
					event_type: "PAYMENT.SALE.REVERSED",
					create_time: now.toISOString(),
					resource: {
						id: fixture.fact.payment.providerPaymentId,
						billing_agreement_id: fixture.fact.providerSubscriptionId,
						state: "reversed",
						amount: { total: "19.00", currency: "USD" },
					},
				},
			},
			client,
		);
		await processProviderPaymentEvent({ paymentEventId: event.id }, client);
		await processProviderPaymentEvent({ paymentEventId: event.id }, client);
		expect((await periodsFor(fixture.fact.providerSubscriptionId))[0]).toMatchObject({
			refundedCredits: 700n,
			refundedAmount: 19000000n,
		});
		expect(await effective(fixture.ownerId)).toBeNull();
	});

	it("durably resumes a paginated provider backfill without duplicating events or skipping a failed page", async () => {
		const scope = `${prefix}-reconciliation`;
		const providerEventId = `${prefix}-recovered-event`;
		const event = {
			providerEventId,
			envelope: { id: providerEventId, event_type: "PAYMENT.SALE.COMPLETED" },
		};
		const first = await reconcileProviderPaymentEvents(
			{ provider: "paypal", scope, now, maxPages: 1 },
			client,
			async () => ({ events: [event], nextCursor: "second-page" }),
		);
		expect(first).toMatchObject({ recovered: 1, completed: false });
		expect(first.continuationKey).toEqual(expect.stringContaining(`payment-backfill:${scope}:`));
		const fixedWindow = await client.paymentReconciliationCheckpoint.findUniqueOrThrow({
			where: { id: scope },
		});
		await expect(
			reconcileProviderPaymentEvents({ provider: "paypal", scope, now }, client, async (window) => {
				expect(window.cursor).toBe("second-page");
				throw new Error("NETWORK_FAILURE");
			}),
		).rejects.toThrow("NETWORK_FAILURE");
		expect(
			await client.paymentReconciliationCheckpoint.findUniqueOrThrow({ where: { id: scope } }),
		).toMatchObject({ cursor: "second-page", leaseToken: null });
		const resumed = await reconcileProviderPaymentEvents(
			{ provider: "paypal", scope, now: new Date(now.getTime() + 300_000) },
			client,
			async (window) => {
				expect(window.cursor).toBe("second-page");
				expect(window.since).toEqual(fixedWindow.windowStart);
				expect(window.until).toEqual(fixedWindow.windowEnd);
				return { events: [event], nextCursor: null };
			},
		);
		expect(resumed).toMatchObject({ recovered: 0, completed: true });
		expect(resumed.continuationKey).toBeUndefined();
		expect(await client.paymentEvent.count({ where: { providerEventId } })).toBe(1);
		expect(
			await client.outboxEvent.count({
				where: { dedupeKey: `payment-event:paypal:${providerEventId}` },
			}),
		).toBe(1);
	});
});

async function terminationDriver(
	fixture: Awaited<ReturnType<typeof prepare>>,
	environment: Record<string, string | undefined> = {
		PAYPAL_ENVIRONMENT: "sandbox",
		WAFFO_ENVIRONMENT: "test",
	},
) {
	const subscription = await client.subscription.findUniqueOrThrow({
		where: {
			provider_providerSubscriptionId: {
				provider: fixture.fact.provider,
				providerSubscriptionId: fixture.fact.providerSubscriptionId,
			},
		},
	});
	const inspect = vi
		.fn<NonNullable<PaymentProvider["inspectSubscriptionCancellation"]>>()
		.mockResolvedValueOnce("RENEWING")
		.mockResolvedValue("DISABLED");
	const cancel = vi.fn<NonNullable<PaymentProvider["cancelSubscription"]>>().mockResolvedValue();
	const adapter: PaymentProvider = {
		name: fixture.fact.provider,
		capabilities: {
			checkout: true,
			cancellation: true,
			portal: false,
			seatUpdates: false,
			webhooks: true,
		},
		createCheckout: vi.fn(),
		cancelSubscription: cancel,
		inspectSubscriptionCancellation: inspect,
	};
	return {
		subscriptionId: subscription.id,
		inspect,
		cancel,
		run: () =>
			terminateRefundedSubscription({ subscriptionId: subscription.id }, client, {
				getProvider: () => adapter,
				environment,
				now: () => now,
			}),
	};
}

async function ordinaryCancellationDriver(fixture: Awaited<ReturnType<typeof prepare>>) {
	const { provider, providerSubscriptionId } = fixture.fact;
	const providerEventId = `${prefix}-proof-${fixture.checkout.intent.id}`;
	const occurredAt = new Date(fixture.startsAt.getTime() + 1000).toISOString();
	const envelope =
		provider === "paypal"
			? {
					id: providerEventId,
					event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
					create_time: occurredAt,
					resource: { id: providerSubscriptionId, custom_id: fixture.checkout.intent.id },
				}
			: {
					eventId: providerEventId,
					eventType: "subscription.activated",
					timestamp: occurredAt,
					data: {
						orderId: providerSubscriptionId,
						orderMerchantExternalId: fixture.checkout.intent.id,
					},
				};
	const { event } = await ingestPaymentEvent(
		{
			provider,
			providerSubscriptionId,
			providerEventId,
			verifiedAt: now,
			providerEnvironment: provider === "paypal" ? "sandbox" : "test",
			envelope,
		},
		client,
	);
	expect(await processProviderPaymentEvent({ paymentEventId: event.id }, client)).toMatchObject({
		outcome: "PROCESSED",
	});
	const subscription = await client.subscription.findUniqueOrThrow({
		where: { provider_providerSubscriptionId: { provider, providerSubscriptionId } },
	});
	const inspect = vi
		.fn<NonNullable<PaymentProvider["inspectSubscriptionCancellation"]>>()
		.mockResolvedValue("DISABLED");
	const cancel = vi.fn<NonNullable<PaymentProvider["cancelSubscription"]>>().mockResolvedValue();
	const adapter = {
		name: provider,
		inspectSubscriptionCancellation: inspect,
		cancelSubscription: cancel,
	} as unknown as PaymentProvider;
	return {
		subscriptionId: subscription.id,
		purchaseId: subscription.purchaseId!,
		receiptId: event.id,
		inspect,
		cancel,
		request: () =>
			requestSubscriptionCancellation(
				{ purchaseId: subscription.purchaseId!, ownerType: "USER", ownerId: fixture.ownerId },
				client,
			),
		run: () =>
			confirmSubscriptionCancellation({ subscriptionId: subscription.id }, client, {
				getProvider: () => adapter,
				environment: { PAYPAL_ENVIRONMENT: "sandbox", WAFFO_ENVIRONMENT: "test" },
				now: () => now,
			}),
	};
}

async function reserve(ownerId: string, accountId: string, amount: bigint) {
	const quote = await client.generationQuote.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			productKey: "billing-refund-test",
			catalogVersion: "test",
			pricingVersion: "test",
			credits: amount,
			costMicros: 0n,
			inputSnapshot: {},
			pricingSnapshot: {},
			expiresAt: new Date(now.getTime() + 3600000),
		},
	});
	const job = await client.generationJob.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			quoteId: quote.id,
			idempotencyKey: crypto.randomUUID(),
			productKey: quote.productKey,
			catalogVersion: "test",
			pricingVersion: "test",
			creditsReserved: amount,
			inputSnapshot: {},
			pricingSnapshot: {},
		},
	});
	return reserveCredits(
		{ accountId, jobId: job.id, amount, referenceKey: `${job.id}:reserve` },
		client,
	);
}

function addMonths(date: Date, offset: number) {
	const value = new Date(date);
	const day = value.getUTCDate();
	value.setUTCDate(1);
	value.setUTCMonth(value.getUTCMonth() + offset);
	const last = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0)).getUTCDate();
	value.setUTCDate(Math.min(day, last));
	return value;
}

function effective(ownerId: string, at = now) {
	return findEffectivePaidSubscription({ ownerType: "USER", ownerId, now: at }, client);
}

function periodsFor(providerSubscriptionId: string) {
	return client.billingPeriod.findMany({
		where: { subscription: { providerSubscriptionId } },
		orderBy: { startsAt: "asc" },
	});
}

async function purchaseAttributionFor(provider: string, subscriptionId: string) {
	return (
		await client.purchase.findUniqueOrThrow({
			where: { provider_subscriptionId: { provider, subscriptionId } },
		})
	).attribution;
}

async function prepare(
	provider: "paypal" | "waffo",
	interval: "month" | "year",
	options: {
		planId?: "creator" | "starter";
		ownerId?: string;
		payerId?: string;
		startsAt?: Date;
		checkoutAt?: Date;
		pay?: boolean;
	} = {},
) {
	const label = crypto.randomUUID();
	const planId = options.planId ?? "creator";
	const ownerId = options.ownerId ?? `${prefix}-${label}`;
	await client.user.upsert({
		where: { id: ownerId },
		update: {},
		create: {
			id: ownerId,
			email: `${ownerId}@example.test`,
			name: "Billing regression",
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		},
	});
	const plan = await client.billingPlan.create({
		data: {
			provider,
			providerPriceId: `${prefix}-${label}`,
			name: planId,
			priceMicros: planId === "starter" ? 9_900_000n : interval === "year" ? 190000000n : 19000000n,
			creditsPerPeriod: planId === "starter" ? 250n : 700n,
			currency: "USD",
			metadata: { planId, interval, version: 1 },
		},
	});
	const checkout = await createPaymentCheckoutIntent(
		{
			provider,
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			billingPlanId: plan.id,
			planKey: planId,
			interval,
			idempotencyKey: `${prefix}-${label}`,
			attribution: {
				version: 1,
				registration: null,
				triggerPath: "/blog/portrait-ideas",
				triggeredAt: (options.checkoutAt ?? now).toISOString(),
			},
			now: options.checkoutAt ?? now,
		},
		client,
	);
	const providerSubscriptionId = `${provider}-${prefix}-${label}`;
	await markPaymentCheckoutIntentProviderCreating(
		{ intentId: checkout.intent.id, provider },
		client,
	);
	await bindPaymentCheckoutIntentSession(
		{
			intentId: checkout.intent.id,
			provider,
			providerSessionId: providerSubscriptionId,
			providerCheckoutUrl: "https://example.test/checkout",
			expiresAt: null,
		},
		client,
	);
	const startsAt = options.startsAt ?? new Date(now.getTime() - 86400000);
	const endsAt = addMonths(startsAt, interval === "year" ? 12 : 1);
	const fact = {
		provider,
		providerEventId: `${prefix}-${label}-paid`,
		providerSubscriptionId,
		checkoutIntentId: checkout.intent.id,
		providerCustomerId:
			provider === "waffo" ? `USER:${ownerId}` : (options.payerId ?? `PAYER-${label}`),
		status: "ACTIVE" as const,
		cancelAtPeriodEnd: false,
		occurredAt: startsAt,
		currentPeriod: { periodStart: startsAt, periodEnd: endsAt },
		payment: {
			providerPaymentId: `${prefix}-${label}-payment`,
			amountMicros: plan.priceMicros,
			currency: "USD",
			periodStart: startsAt,
			periodEnd: endsAt,
		},
	};
	if (options.pay !== false)
		await runSerializable(client, (tx) => applyProviderBillingFact(fact, tx));
	return { ownerId, checkout, fact, startsAt, endsAt };
}

async function refundEvent(
	fixture: Awaited<ReturnType<typeof prepare>>,
	suffix: string,
	amount: string,
) {
	const { provider } = fixture.fact;
	const eventId = `${prefix}-${fixture.checkout.intent.id}-${suffix}`;
	const envelope =
		provider === "paypal"
			? {
					id: eventId,
					event_type: "PAYMENT.SALE.REFUNDED",
					create_time: now.toISOString(),
					resource: {
						id: `${eventId}-refund`,
						state: "completed",
						sale_id: fixture.fact.payment.providerPaymentId,
						amount: { total: amount, currency: "USD" },
					},
				}
			: {
					id: eventId,
					eventId: `${eventId}-refund`,
					eventType: "refund.succeeded",
					timestamp: now.toISOString(),
					data: {
						orderId: fixture.fact.providerSubscriptionId,
						paymentId: fixture.fact.payment.providerPaymentId,
						refundStatus: "succeeded",
						amount,
						currency: "USD",
					},
				};
	return (
		await ingestPaymentEvent(
			{
				provider,
				providerEnvironment: provider === "paypal" ? "sandbox" : "test",
				providerEventId: eventId,
				verifiedAt: now,
				envelope,
			},
			client,
		)
	).event;
}

async function refund(
	fixture: Awaited<ReturnType<typeof prepare>>,
	suffix: string,
	amount: string,
) {
	const event = await refundEvent(fixture, suffix, amount);
	expect(await processProviderPaymentEvent({ paymentEventId: event.id }, client)).toMatchObject({
		outcome: "PROCESSED",
	});
	return event;
}
