import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	createStripeBillingSource,
	db,
	getStripeLegacyLifecycleStatus,
	getStripeClient,
	reconcileStripeBilling,
	reconcileSubscriptionsWithClient,
	recoverPendingCheckouts,
	source,
	stripe,
} = vi.hoisted(() => ({
	createStripeBillingSource: vi.fn(),
	db: { id: "database" },
	getStripeLegacyLifecycleStatus: vi.fn(),
	getStripeClient: vi.fn(),
	reconcileStripeBilling: vi.fn(),
	reconcileSubscriptionsWithClient: vi.fn(),
	recoverPendingCheckouts: vi.fn(),
	source: { id: "billing-source" },
	stripe: { id: "stripe-client" },
}));

vi.mock("@repo/database/client", () => ({ db }));
vi.mock("@repo/database", () => ({ recoverPendingCheckouts }));
vi.mock("@repo/config/server", () => ({ getStripeLegacyLifecycleStatus }));
vi.mock("@repo/payments", () => ({
	requeuePreviouslyUnsupportedRefunds: vi.fn().mockResolvedValue({ requeued: 0 }),
	recoverRefundTerminations: vi.fn().mockResolvedValue({ inspectedRefunds: 0, requeued: 0 }),
	recoverSubscriptionCancellations: vi.fn().mockResolvedValue({ requeued: 0 }),
	isPaymentProviderConfigured: vi.fn(() => false),
	getPaymentProvider: vi.fn(),
	paymentReconciliationScope: vi.fn(),
	reconcileProviderPaymentEvents: vi.fn(),
	createStripeBillingSource,
	getStripeClient,
	reconcileStripeBilling,
}));
vi.mock("./reconcile-subscriptions-core", () => ({ reconcileSubscriptionsWithClient }));

import {
	isPaymentProviderConfigured,
	getPaymentProvider,
	reconcileProviderPaymentEvents,
} from "@repo/payments";

import { executeForWorkflow } from "../orchestration/execution-envelope";
import { reconcileSubscriptions } from "./reconcile-subscriptions";

async function runScheduledReconciliation(input: Parameters<typeof reconcileSubscriptions>[0]) {
	const result = await reconcileSubscriptions(input);
	const response = await executeForWorkflow(
		{ execute: async () => result, poll: vi.fn() },
		{ taskId: "media-reconcile-subscriptions", payload: {} },
		{ runId: "hourly", attempt: 1, maxAttempts: 5 },
	);
	expect(response).toEqual({ status: "ok" });
	return result;
}

describe("Stripe subscription reconciliation handler", () => {
	it("dispatches provider sweeps independently so pagination does not block the scheduled Stripe job", async () => {
		vi.mocked(isPaymentProviderConfigured).mockImplementation((provider) => provider === "paypal");
		vi.mocked(getPaymentProvider).mockReturnValue({ listPaymentEvents: vi.fn() } as never);
		vi.mocked(reconcileProviderPaymentEvents).mockResolvedValue({
			skipped: false,
			completed: true,
			recovered: 0,
		});
		reconcileStripeBilling.mockResolvedValue({
			skipped: false,
			completed: true,
			sweepId: "scheduled",
		});
		const scheduleProviderReconciliation = vi.fn();
		await reconcileSubscriptions({ scheduleProviderReconciliation } as never);
		expect(scheduleProviderReconciliation).toHaveBeenCalledWith("paypal", expect.any(String));
		expect(reconcileProviderPaymentEvents).not.toHaveBeenCalled();
		expect(reconcileStripeBilling).toHaveBeenCalledOnce();
	});
	beforeEach(() => {
		vi.clearAllMocks();
		recoverPendingCheckouts.mockReset().mockResolvedValue(0);
		vi.mocked(isPaymentProviderConfigured).mockReturnValue(false);
		getStripeLegacyLifecycleStatus.mockReturnValue("CONFIGURED");
		getStripeClient.mockReturnValue(stripe);
		createStripeBillingSource.mockReturnValue(source);
		reconcileSubscriptionsWithClient.mockResolvedValue({ expired: 2 });
	});
	it("continues Stripe reconciliation after an independent PayPal read failure", async () => {
		vi.mocked(isPaymentProviderConfigured).mockImplementation((provider) => provider === "paypal");
		vi.mocked(getPaymentProvider).mockReturnValue({ listPaymentEvents: vi.fn() } as never);
		vi.mocked(reconcileProviderPaymentEvents).mockRejectedValueOnce(
			new Error("PAYPAL_UNAVAILABLE"),
		);
		reconcileStripeBilling.mockResolvedValue({
			skipped: false,
			completed: true,
			sweepId: "still-runs",
		});
		await expect(reconcileSubscriptions()).rejects.toThrow("PAYMENT_RECONCILIATION_FAILED");
		expect(reconcileStripeBilling).toHaveBeenCalledOnce();
	});

	it("skips Stripe calls only when legacy lifecycle is disabled while reconciling PayPal/Waffo deadlines", async () => {
		getStripeLegacyLifecycleStatus.mockReturnValue("DISABLED");
		const now = new Date("2026-09-19T00:00:00Z");

		await expect(runScheduledReconciliation({ limit: 25, now })).resolves.toMatchObject({
			reconciliation: {
				skipped: true,
				reason: "STRIPE_LEGACY_LIFECYCLE_DISABLED",
			},
			deadlines: { expired: 2 },
		});
		expect(getStripeClient).not.toHaveBeenCalled();
		expect(createStripeBillingSource).not.toHaveBeenCalled();
		expect(reconcileStripeBilling).not.toHaveBeenCalled();
		expect(recoverPendingCheckouts).toHaveBeenCalledExactlyOnceWith(db, 25, now);
		expect(reconcileSubscriptionsWithClient).toHaveBeenCalledWith(
			{ limit: 25, now, providerNames: ["paypal", "waffo"] },
			db,
		);
	});

	it("propagates checkout recovery persistence failure so the scheduled job retries", async () => {
		const failure = new Error("CHECKOUT_RECOVERY_PERSISTENCE_UNAVAILABLE");
		recoverPendingCheckouts.mockRejectedValueOnce(failure);

		await expect(reconcileSubscriptions()).rejects.toBe(failure);
		expect(reconcileStripeBilling).not.toHaveBeenCalled();
		expect(reconcileSubscriptionsWithClient).not.toHaveBeenCalled();
	});

	it("fails closed without touching provider or deadline state when Stripe lifecycle is incomplete", async () => {
		getStripeLegacyLifecycleStatus.mockReturnValue("INCOMPLETE");

		await expect(reconcileSubscriptions({ limit: 25 })).rejects.toThrow(
			"STRIPE_LEGACY_LIFECYCLE_INCOMPLETE",
		);
		expect(getStripeClient).not.toHaveBeenCalled();
		expect(createStripeBillingSource).not.toHaveBeenCalled();
		expect(reconcileStripeBilling).not.toHaveBeenCalled();
		expect(
			reconcileSubscriptionsWithClient.mock.calls.every(
				([input]) => input.providerNames?.join(",") === "paypal,waffo",
			),
		).toBe(true);
	});

	it("calls the real billing source and closes local deadlines only after a complete sweep", async () => {
		reconcileStripeBilling.mockResolvedValue({
			skipped: false,
			completed: true,
			pagesProcessed: 3,
			issues: 0,
			sweepId: "sweep-1",
		});

		await expect(runScheduledReconciliation({ limit: 25 })).resolves.toMatchObject({
			reconciliation: { completed: true },
			deadlines: { expired: 2 },
		});
		expect(getStripeClient).toHaveBeenCalledOnce();
		expect(createStripeBillingSource).toHaveBeenCalledWith(stripe);
		expect(reconcileStripeBilling).toHaveBeenCalledWith(
			{
				now: undefined,
				pageSize: 50,
				maxPages: 10,
				maxInvoicePaymentLookups: 25,
				leaseSeconds: 120,
				runDeadlineMs: 75_000,
			},
			db,
			source,
		);
		expect(reconcileSubscriptionsWithClient).toHaveBeenCalledWith(
			{ limit: 25, reconciliationSweepId: "sweep-1" },
			db,
		);
	});

	it("does not expire entitlements when the external source fails or the sweep is incomplete", async () => {
		reconcileStripeBilling.mockRejectedValueOnce(new Error("STRIPE_RECONCILIATION_SOURCE_FAILURE"));
		await expect(reconcileSubscriptions({ limit: 25 })).rejects.toThrow(
			"STRIPE_RECONCILIATION_SOURCE_FAILURE",
		);
		expect(
			reconcileSubscriptionsWithClient.mock.calls.every(
				([input]) => input.providerNames?.join(",") === "paypal,waffo",
			),
		).toBe(true);

		reconcileStripeBilling.mockResolvedValueOnce({
			skipped: false,
			completed: false,
			pagesProcessed: 1,
			issues: 0,
			sweepId: "sweep-2",
			continuationKey: "stripe-reconciliation:sweep-2:continuation:4",
			continuationSequence: 4,
		});
		const scheduleContinuation = vi.fn().mockResolvedValue(undefined);
		await expect(
			runScheduledReconciliation({
				limit: 25,
				expectedSweepId: "sweep-2",
				continuationSequence: 3,
				scheduleContinuation,
			}),
		).resolves.toMatchObject({
			reconciliation: { completed: false },
			deadlines: null,
		});
		expect(
			reconcileSubscriptionsWithClient.mock.calls.every(
				([input]) => input.providerNames?.join(",") === "paypal,waffo",
			),
		).toBe(true);
		expect(scheduleContinuation).toHaveBeenCalledExactlyOnceWith({
			sweepId: "sweep-2",
			continuationKey: "stripe-reconciliation:sweep-2:continuation:4",
			sequence: 4,
		});
		expect(reconcileStripeBilling).toHaveBeenLastCalledWith(
			expect.objectContaining({
				expectedSweepId: "sweep-2",
				continuationSequence: 3,
			}),
			db,
			source,
		);
	});

	it("propagates continuation enqueue failure so Trigger retries the same checkpoint", async () => {
		reconcileStripeBilling.mockResolvedValue({
			skipped: false,
			completed: false,
			pagesProcessed: 10,
			issues: 0,
			sweepId: "sweep-enqueue-failure",
			continuationKey: "stripe-reconciliation:sweep-enqueue-failure:continuation:8",
			continuationSequence: 8,
		});
		const enqueueFailure = new Error("TRIGGER_CONTINUATION_UNAVAILABLE");
		await expect(
			reconcileSubscriptions({
				scheduleContinuation: vi.fn().mockRejectedValue(enqueueFailure),
			}),
		).rejects.toBe(enqueueFailure);
		expect(
			reconcileSubscriptionsWithClient.mock.calls.every(
				([input]) => input.providerNames?.join(",") === "paypal,waffo",
			),
		).toBe(true);
	});

	it("does not enqueue when another reconciliation lease is active", async () => {
		reconcileStripeBilling.mockResolvedValue({
			skipped: true,
			reason: "LEASE_ACTIVE",
			completed: false,
			pagesProcessed: 0,
			issues: 0,
		});
		const scheduleContinuation = vi.fn();
		await expect(runScheduledReconciliation({ scheduleContinuation })).resolves.toMatchObject({
			deadlines: null,
		});
		expect(scheduleContinuation).not.toHaveBeenCalled();
	});
});
