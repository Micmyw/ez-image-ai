import { call } from "@orpc/server";
import type { Session } from "@repo/auth";
import { BILLING_PRICING_VERSION, DEFAULT_PRODUCT_CONFIG, getPlanEntitlement } from "@repo/config";
import { ANALYTICS_CONSENT_VERSION } from "@repo/utils/lib/analytics-policy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllEnvs());

const {
	bindCheckoutIntent,
	bindCheckoutIntentOrder,
	createCheckoutIntent,
	findBillingPlan,
	findAttributionUser,
	getPaymentCheckoutIntentForOwner,
	getPaymentCheckoutIntentForOwnerByIdempotencyKey,
	getPaymentCustomer,
	markCheckoutIntentProviderCreating,
	paymentsConfig,
	providerCheckout,
	providerRecoverCheckout,
	resetCheckoutIntentProviderCreating,
	transitionCheckoutIntentToReview,
	verifyOrganizationBillingManagement,
} = vi.hoisted(() => ({
	bindCheckoutIntent: vi.fn(),
	bindCheckoutIntentOrder: vi.fn(),
	createCheckoutIntent: vi.fn(),
	findBillingPlan: vi.fn(),
	findAttributionUser: vi.fn(),
	getPaymentCheckoutIntentForOwner: vi.fn(),
	getPaymentCheckoutIntentForOwnerByIdempotencyKey: vi.fn(),
	getPaymentCustomer: vi.fn(),
	markCheckoutIntentProviderCreating: vi.fn(),
	paymentsConfig: { billingAttachedTo: "user" as "user" | "organization" },
	providerCheckout: vi.fn(),
	providerRecoverCheckout: vi.fn(),
	resetCheckoutIntentProviderCreating: vi.fn(),
	transitionCheckoutIntentToReview: vi.fn(),
	verifyOrganizationBillingManagement: vi.fn(),
}));

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database", async () => ({
	...(await import("../../../../database/shared/checkout-recovery")),
	requestCheckoutRecovery: vi.fn().mockResolvedValue({ checkoutRecovery: null }),
	assertPaymentSubscriptionCheckoutAllowed: vi.fn(),
	bindPaymentCheckoutIntentOrder: bindCheckoutIntentOrder,
	bindPaymentCheckoutIntentSession: bindCheckoutIntent,
	createPaymentCheckoutIntent: createCheckoutIntent,
	getPaymentCheckoutIntentForOwner,
	getPaymentCheckoutIntentForOwnerByIdempotencyKey,
	getPaymentCustomer,
	markPaymentCheckoutIntentProviderCreating: markCheckoutIntentProviderCreating,
	resetPaymentCheckoutIntentProviderCreating: resetCheckoutIntentProviderCreating,
	transitionPaymentCheckoutIntentToReview: transitionCheckoutIntentToReview,
}));
vi.mock("@repo/database/client", () => ({
	db: { billingPlan: { findUnique: findBillingPlan }, user: { findUnique: findAttributionUser } },
}));
vi.mock("@repo/logs", () => ({ logger: { error: vi.fn() } }));
vi.mock("@repo/payments/config", () => ({ config: paymentsConfig }));
vi.mock("@repo/payments/catalog", async () => ({
	findPriceByPlanId: (await import("@repo/payments")).findPriceByPlanId,
}));
vi.mock("@repo/payments", () => ({
	assertCheckoutRecoveryScope: vi.fn(),
	newSubscriptionCheckoutRecovery: vi.fn(() => ({
		version: 1,
		mode: "MERCHANT",
		sequence: 0,
		status: "PENDING",
		failures: 0,
		checks: 0,
	})),
	findPriceByPlanId: vi.fn(),
	getPaymentProvider: vi.fn(),
	getProviderPriceIdByPlanId: vi.fn(),
	isPaymentProviderConfigured: vi.fn(),
	isPaymentProviderCheckoutAvailable: vi.fn(),
	paymentProviderNames: ["stripe", "paypal", "waffo"],
}));
vi.mock("../../organizations/lib/membership", () => ({
	verifyOrganizationBillingManagement,
}));

import { auth } from "@repo/auth";
import { assertPaymentSubscriptionCheckoutAllowed } from "@repo/database";
import {
	findPriceByPlanId,
	getPaymentProvider,
	getProviderPriceIdByPlanId,
	isPaymentProviderConfigured,
	isPaymentProviderCheckoutAvailable,
} from "@repo/payments";

import { checkoutInputSchema, createCheckoutLink } from "./create-checkout-link";

const authenticatedSession = {
	session: {
		id: "session-1",
		createdAt: new Date(),
		updatedAt: new Date(),
		userId: "user-1",
		expiresAt: new Date(Date.now() + 60_000),
		token: "session-token",
		ipAddress: null,
		userAgent: null,
		impersonatedBy: null,
		activeOrganizationId: null,
	},
	user: {
		id: "user-1",
		name: "Test User",
		email: "test@example.com",
		emailVerified: true,
		image: null,
		createdAt: new Date(),
		updatedAt: new Date(),
		role: "user",
		banned: null,
		banReason: null,
		banExpires: null,
		onboardingComplete: true,
		locale: null,
		twoFactorEnabled: false,
		lastActiveOrganizationId: null,
		isAnonymous: false,
	},
} satisfies Session;

const monthlyPrice = {
	type: "subscription" as const,
	interval: "month" as const,
	amount: 19,
	currency: "USD",
	monthlyCredits: 700,
};

const billingPlan = {
	id: "billing-plan-paypal-creator-month",
	provider: "paypal",
	providerPriceId: "P-CREATOR-MONTHLY",
	productKind: "PLAN" as const,
	active: true,
	version: 1,
	name: "creator",
	creditsPerPeriod: 700n,
	priceMicros: 19_000_000n,
	currency: "USD",
	metadata: {
		planId: "creator",
		interval: "month",
		version: 1,
		pricingVersion: DEFAULT_PRODUCT_CONFIG.pricingVersion,
	},
};

describe("createCheckoutLink", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("BILLING_ENABLED", "true");
		vi.mocked(assertPaymentSubscriptionCheckoutAllowed).mockResolvedValue(undefined);
		paymentsConfig.billingAttachedTo = "user";
		process.env.NEXT_PUBLIC_SAAS_URL = "https://app.ezpic.test";
		vi.mocked(auth.api.getSession).mockResolvedValue(authenticatedSession);
		vi.mocked(isPaymentProviderConfigured).mockReturnValue(true);
		vi.mocked(isPaymentProviderCheckoutAvailable).mockResolvedValue(true);
		vi.mocked(findPriceByPlanId).mockReturnValue(monthlyPrice);
		vi.mocked(getProviderPriceIdByPlanId).mockReturnValue("P-CREATOR-MONTHLY");
		findBillingPlan.mockResolvedValue(billingPlan);
		getPaymentCustomer.mockResolvedValue(null);
		getPaymentCheckoutIntentForOwnerByIdempotencyKey.mockResolvedValue(null);
		createCheckoutIntent.mockResolvedValue({
			intent: {
				id: "checkout-intent-1",
				idempotencyKey: "checkout-operation-0001",
				status: "CREATED",
				providerSessionId: null,
				providerCheckoutUrl: null,
			},
			replayed: false,
		});
		markCheckoutIntentProviderCreating.mockResolvedValue({
			id: "checkout-intent-1",
			status: "PROVIDER_CREATING",
		});
		providerCheckout.mockResolvedValue({
			checkoutUrl: "https://www.sandbox.paypal.com/approve",
			providerSessionId: "I-SUBSCRIPTION",
			expiresAt: null,
		});
		providerRecoverCheckout.mockResolvedValue({ status: "UNKNOWN" });
		resetCheckoutIntentProviderCreating.mockResolvedValue({ count: 1 });
		transitionCheckoutIntentToReview.mockResolvedValue({ count: 1 });
		vi.mocked(getPaymentProvider).mockReturnValue({
			name: "paypal",
			capabilities: {
				checkout: true,
				portal: false,
				cancellation: true,
				seatUpdates: false,
				webhooks: true,
			},
			createCheckout: providerCheckout,
			recoverCheckout: providerRecoverCheckout,
		});
	});

	it.each(["paypal", "waffo"] as const)(
		"marks only the %s approval callback as approved",
		async (provider) => {
			findBillingPlan.mockResolvedValue({ ...billingPlan, provider });
			await call(
				createCheckoutLink,
				{
					provider,
					planId: "creator",
					interval: "month",
					idempotencyKey: "subscription-safe-callback-0001",
				},
				{ context: { headers: new Headers() } },
			);
			const options = providerCheckout.mock.calls[0]![0];
			const approved = new URL(options.redirectUrl);
			const canceled = new URL(options.cancelUrl);
			expect(approved.origin).toBe("https://app.ezpic.test");
			expect(approved.pathname).toBe("/checkout-return");
			expect(approved.searchParams.get("approved")).toBe("1");
			expect(approved.searchParams.has("canceled")).toBe(false);
			expect(canceled.searchParams.get("canceled")).toBe("1");
			expect(canceled.searchParams.has("approved")).toBe(false);
			for (const url of [approved, canceled]) {
				expect(url.searchParams.get("checkoutIntentId")).toBe("checkout-intent-1");
				expect(url.searchParams.get("expectedPlanId")).toBe("creator");
			}
		},
	);

	it.each(["approved", "canceled", "redirectUrl", "cancelUrl", "returnUrl"])(
		"rejects a browser-provided %s subscription callback override",
		(field) => {
			expect(
				checkoutInputSchema.safeParse({
					provider: "paypal",
					planId: "creator",
					interval: "month",
					idempotencyKey: "subscription-safe-callback-0001",
					[field]: "https://attacker.invalid",
				}).success,
			).toBe(false);
		},
	);

	it.each([true, false])(
		"freezes the actual product page only with consent (%s)",
		async (consented) => {
			findAttributionUser.mockResolvedValue({ registrationAttribution: null });
			await call(
				createCheckoutLink,
				{
					provider: "paypal",
					planId: "creator",
					interval: "month",
					idempotencyKey: "checkout-attribution-0001",
					attribution: { triggerPath: "/video?code=secret#private" },
				},
				{
					context: {
						headers: new Headers({
							cookie: `consent=${consented}; consent_version=${ANALYTICS_CONSENT_VERSION}`,
						}),
					},
				},
			);
			const data = createCheckoutIntent.mock.calls[0]?.[0];
			if (consented) {
				expect(data.attribution).toMatchObject({
					version: 1,
					registration: null,
					triggerPath: "/video",
				});
				expect(findAttributionUser).toHaveBeenCalledWith({
					where: { id: "user-1" },
					select: { registrationAttribution: true },
				});
			} else {
				expect(data.attribution).toBeUndefined();
				expect(findAttributionUser).not.toHaveBeenCalled();
			}
			expect(providerCheckout.mock.calls[0]?.[0]).not.toHaveProperty("attribution");
		},
	);

	it("blocks an unapproved merchant before creating a subscription intent", async () => {
		vi.mocked(isPaymentProviderCheckoutAvailable).mockResolvedValue(false);
		findBillingPlan.mockResolvedValue({ ...billingPlan, provider: "waffo" });
		await expect(
			call(
				createCheckoutLink,
				{
					provider: "waffo",
					planId: "creator",
					interval: "month",
					idempotencyKey: "merchant-approval-required",
				},
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "PAYMENT_PROVIDER_UNAVAILABLE",
		});
		expect(createCheckoutIntent).not.toHaveBeenCalled();
		expect(providerCheckout).not.toHaveBeenCalled();
		expect(isPaymentProviderCheckoutAvailable).toHaveBeenCalledWith("waffo", { fresh: true });
	});

	it("accepts only provider, planId, interval, and idempotencyKey", () => {
		expect(
			checkoutInputSchema.safeParse({
				provider: "paypal",
				planId: "creator",
				interval: "month",
				idempotencyKey: "checkout-operation-0001",
				providerPriceId: "P-ATTACKER-CONTROLLED",
			}),
		).toMatchObject({ success: false });
	});

	it("stops new checkouts before touching providers or the ledger when billing is disabled", async () => {
		vi.stubEnv("BILLING_ENABLED", "false");
		await expect(
			call(
				createCheckoutLink,
				{
					provider: "paypal",
					planId: "creator",
					interval: "month",
					idempotencyKey: "disabled-checkout-0001",
				},
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(createCheckoutIntent).not.toHaveBeenCalled();
		expect(providerCheckout).not.toHaveBeenCalled();
	});

	it.each(["PROVIDER_PENDING", "PROVIDER_CREATING"])(
		"checks subscription admission before replaying %s",
		async (status) => {
			getPaymentCheckoutIntentForOwnerByIdempotencyKey.mockResolvedValue({
				id: "old-intent",
				provider: "paypal",
				submittedByUserId: "user-1",
				productKind: "PLAN",
				planKey: "creator",
				interval: "month",
				billingPlanId: billingPlan.id,
				billingPlan,
				status,
				providerSessionId: "I-OLD",
				providerCheckoutUrl: "https://www.sandbox.paypal.com/old",
			});
			vi.mocked(assertPaymentSubscriptionCheckoutAllowed).mockRejectedValue(
				new Error("PAYMENT_SUBSCRIPTION_ALREADY_EXISTS"),
			);
			await expect(
				call(
					createCheckoutLink,
					{
						provider: "paypal",
						planId: "creator",
						interval: "month",
						idempotencyKey: "retry-existing-123",
					},
					{ context: { headers: new Headers() } },
				),
			).rejects.toMatchObject({ code: "CONFLICT", message: "PAYMENT_SUBSCRIPTION_ALREADY_EXISTS" });
			expect(providerCheckout).not.toHaveBeenCalled();
			expect(providerRecoverCheckout).not.toHaveBeenCalled();
		},
	);

	it("rejects Stripe while preserving PayPal and Waffo subscription checkout", async () => {
		expect(
			checkoutInputSchema.safeParse({
				provider: "stripe",
				planId: "creator",
				interval: "month",
				idempotencyKey: "checkout-operation-stripe-0001",
			}),
		).toMatchObject({ success: false });
		expect(
			checkoutInputSchema.safeParse({
				provider: "waffo",
				planId: "ultimate",
				interval: "year",
				idempotencyKey: "checkout-operation-waffo-0001",
			}),
		).toMatchObject({ success: true });

		await expect(
			call(
				createCheckoutLink,
				{
					provider: "stripe",
					planId: "creator",
					interval: "month",
					idempotencyKey: "checkout-operation-stripe-0001",
				} as never,
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(findBillingPlan).not.toHaveBeenCalled();
		expect(providerCheckout).not.toHaveBeenCalled();
	});

	it("rejects Starter annual checkout before provider or database calls", async () => {
		await expect(
			call(
				createCheckoutLink,
				{
					provider: "paypal",
					planId: "starter",
					interval: "year",
					idempotencyKey: "starter-annual",
				},
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(isPaymentProviderCheckoutAvailable).not.toHaveBeenCalled();
		expect(findBillingPlan).not.toHaveBeenCalled();
		expect(createCheckoutIntent).not.toHaveBeenCalled();
		expect(providerCheckout).not.toHaveBeenCalled();
	});

	it.each(["paypal", "waffo"] as const)(
		"binds Starter checkout to the %s monthly price and the owner's return",
		async (provider) => {
			const priceId = provider === "paypal" ? "P-STARTER-MONTHLY" : "PROD_STARTERMONTHLY12345678";
			const { currency } = getPlanEntitlement("starter").prices[0]!;
			vi.mocked(findPriceByPlanId).mockReturnValue({
				type: "subscription",
				interval: "month",
				amount: 9.9,
				currency,
			});
			vi.mocked(getProviderPriceIdByPlanId).mockReturnValue(priceId);
			const plan = {
				...billingPlan,
				id: `billing-${provider}-starter`,
				provider,
				providerPriceId: priceId,
				name: "starter",
				creditsPerPeriod: 250n,
				priceMicros: 9_900_000n,
				currency,
				metadata: {
					planId: "starter",
					interval: "month",
					version: 1,
					billingPricingVersion: BILLING_PRICING_VERSION,
				},
			};
			findBillingPlan.mockResolvedValue(plan);
			createCheckoutIntent.mockImplementationOnce(async (input) => ({
				intent: { ...input, id: "starter-checkout", status: "CREATED" },
				replayed: false,
			}));
			await call(
				createCheckoutLink,
				{ provider, planId: "starter", interval: "month", idempotencyKey: "starter-monthly" },
				{ context: { headers: new Headers() } },
			);
			expect(createCheckoutIntent).toHaveBeenCalledWith(
				expect.objectContaining({
					billingPlanId: plan.id,
					provider,
					planKey: "starter",
					interval: "month",
					ownerId: "user-1",
				}),
				expect.anything(),
			);
			expect(providerCheckout).toHaveBeenCalledWith(
				expect.objectContaining({
					priceId,
					currency,
					amountMicros: 9_900_000n,
					planKey: "starter",
					redirectUrl: expect.stringContaining(
						"expectedPlanId=starter&checkoutIntentId=starter-checkout",
					),
				}),
			);
		},
	);

	it("accepts the Ultimate subscription tier", () => {
		expect(
			checkoutInputSchema.safeParse({
				provider: "paypal",
				planId: "ultimate",
				interval: "year",
				idempotencyKey: "checkout-operation-ultimate-0001",
			}),
		).toMatchObject({ success: true });
	});

	it("fails closed before persistence or provider access when configuration is incomplete", async () => {
		vi.mocked(isPaymentProviderConfigured).mockReturnValue(false);

		await expect(
			call(
				createCheckoutLink,
				{
					provider: "paypal",
					planId: "creator",
					interval: "month",
					idempotencyKey: "checkout-operation-0001",
				},
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(createCheckoutIntent).not.toHaveBeenCalled();
		expect(providerCheckout).not.toHaveBeenCalled();
	});

	it("fails closed before persistence or provider access for a stale pricing snapshot", async () => {
		findBillingPlan.mockResolvedValue({
			...billingPlan,
			metadata: { ...billingPlan.metadata, billingPricingVersion: "2026-08-25.1" },
		});

		await expect(
			call(
				createCheckoutLink,
				{
					provider: "paypal",
					planId: "creator",
					interval: "month",
					idempotencyKey: "checkout-operation-0001",
				},
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(createCheckoutIntent).not.toHaveBeenCalled();
		expect(providerCheckout).not.toHaveBeenCalled();
	});

	it("creates and binds an internal checkout intent before returning the provider URL", async () => {
		createCheckoutIntent.mockResolvedValue({
			intent: {
				id: "checkout-intent-1",
				idempotencyKey: "checkout-operation-canonical-0001",
				status: "CREATED",
				providerSessionId: null,
				providerCheckoutUrl: null,
			},
			replayed: true,
		});
		const result = await call(
			createCheckoutLink,
			{
				provider: "paypal",
				planId: "creator",
				interval: "month",
				idempotencyKey: "checkout-operation-alias-0002",
			},
			{ context: { headers: new Headers() } },
		);

		expect(result).toEqual({
			checkoutLink: "https://www.sandbox.paypal.com/approve",
			checkoutIntentId: "checkout-intent-1",
		});
		expect(createCheckoutIntent).toHaveBeenCalledWith(
			{
				provider: "paypal",
				ownerType: "USER",
				ownerId: "user-1",
				submittedByUserId: "user-1",
				billingPlanId: billingPlan.id,
				planKey: "creator",
				interval: "month",
				idempotencyKey: "checkout-operation-alias-0002",
				checkoutRecovery: expect.objectContaining({ mode: "MERCHANT" }),
			},
			expect.anything(),
		);
		expect(providerCheckout).toHaveBeenCalledWith(
			expect.objectContaining({
				priceId: "P-CREATOR-MONTHLY",
				currency: "USD",
				checkoutIntentId: "checkout-intent-1",
				idempotencyKey: "checkout-operation-canonical-0001",
				ownerType: "USER",
				ownerId: "user-1",
				redirectUrl:
					"https://app.ezpic.test/checkout-return?expectedPlanId=creator&checkoutIntentId=checkout-intent-1&approved=1&returnTo=%2Fcreate%3Fupgrade%3Dcomplete",
				cancelUrl:
					"https://app.ezpic.test/checkout-return?expectedPlanId=creator&checkoutIntentId=checkout-intent-1&canceled=1&returnTo=%2Fcreate%3Fupgrade%3Dcomplete",
			}),
		);
		expect(markCheckoutIntentProviderCreating).toHaveBeenCalledWith(
			{ intentId: "checkout-intent-1", provider: "paypal" },
			expect.anything(),
		);
		expect(markCheckoutIntentProviderCreating.mock.invocationCallOrder[0]).toBeLessThan(
			providerCheckout.mock.invocationCallOrder[0]!,
		);
		expect(bindCheckoutIntent).toHaveBeenCalledWith(
			{
				intentId: "checkout-intent-1",
				provider: "paypal",
				providerSessionId: "I-SUBSCRIPTION",
				providerCheckoutUrl: "https://www.sandbox.paypal.com/approve",
				expiresAt: null,
			},
			expect.anything(),
		);
	});

	it("returns a persisted provider-bound checkout without invoking the provider again", async () => {
		createCheckoutIntent.mockResolvedValue({
			intent: {
				id: "checkout-intent-1",
				status: "PROVIDER_PENDING",
				providerSessionId: "I-SUBSCRIPTION",
				providerCheckoutUrl: "https://www.sandbox.paypal.com/persisted-approval",
			},
			replayed: true,
		});

		await expect(
			call(
				createCheckoutLink,
				{
					provider: "paypal",
					planId: "creator",
					interval: "month",
					idempotencyKey: "checkout-operation-0001",
				},
				{ context: { headers: new Headers() } },
			),
		).resolves.toEqual({
			checkoutLink: "https://www.sandbox.paypal.com/persisted-approval",
			checkoutIntentId: "checkout-intent-1",
		});
		expect(markCheckoutIntentProviderCreating).not.toHaveBeenCalled();
		expect(providerCheckout).not.toHaveBeenCalled();
		expect(bindCheckoutIntent).not.toHaveBeenCalled();
	});

	it.each([
		{ historical: false, expectedMicros: 114_000_000n },
		{ historical: true, expectedMicros: 190_000_000n },
	])(
		"uses the immutable Waffo plan amount for annual checkout (historical CREATED intent: $historical)",
		async ({ historical, expectedMicros }) => {
			const productId = "PROD_0123456789AbCdEfGhIjKl";
			const versionKey = `waffo:${productId}:fixture-version-2`;
			const currentPlan = {
				...billingPlan,
				id: "waffo-annual-current",
				provider: "waffo",
				providerPriceId: versionKey,
				priceMicros: 114_000_000n,
				metadata: {
					...billingPlan.metadata,
					interval: "year",
					waffoProductId: productId,
					waffoProductVersionId: "fixture-version-2",
					waffoProductVersionNumber: 2,
					waffoTaxCategory: "saas",
				},
			};
			vi.mocked(findPriceByPlanId).mockReturnValue({
				...monthlyPrice,
				interval: "year",
				amount: 114,
			});
			vi.mocked(getProviderPriceIdByPlanId).mockReturnValue(versionKey);
			findBillingPlan.mockResolvedValue(currentPlan);
			if (historical) {
				const oldPlan = {
					...currentPlan,
					id: "waffo-annual-historical",
					providerPriceId: productId,
					priceMicros: 190_000_000n,
					metadata: { ...billingPlan.metadata, interval: "year" },
				};
				getPaymentCheckoutIntentForOwnerByIdempotencyKey.mockResolvedValue({
					id: "historical-intent",
					idempotencyKey: "test-old-0000",
					provider: "waffo",
					ownerType: "USER",
					ownerId: "user-1",
					submittedByUserId: "user-1",
					productKind: "PLAN",
					billingPlanId: oldPlan.id,
					billingPlan: oldPlan,
					planKey: "creator",
					interval: "year",
					status: "CREATED",
					providerSessionId: null,
					providerCheckoutUrl: null,
				});
			}
			await call(
				createCheckoutLink,
				{
					provider: "waffo",
					planId: "creator",
					interval: "year",
					idempotencyKey: historical ? "test-old-0000" : "new-annual-0001",
				},
				{ context: { headers: new Headers() } },
			);
			expect(providerCheckout).toHaveBeenCalledWith(
				expect.objectContaining({
					priceId: historical ? productId : versionKey,
					amountMicros: expectedMicros,
					currency: "USD",
				}),
			);
			if (historical) expect(createCheckoutIntent).not.toHaveBeenCalled();
		},
	);

	it("recovers a subscription checkout left in PROVIDER_CREATING without creating a duplicate", async () => {
		const historicalBillingPlan = {
			...billingPlan,
			id: "billing-plan-historical",
			providerPriceId: "P-CREATOR-HISTORICAL",
		};
		getPaymentCheckoutIntentForOwnerByIdempotencyKey.mockResolvedValue({
			id: "checkout-intent-1",
			idempotencyKey: "checkout-operation-canonical-0001",
			provider: "paypal",
			ownerType: "USER",
			ownerId: "user-1",
			submittedByUserId: "user-1",
			productKind: "PLAN",
			billingPlanId: historicalBillingPlan.id,
			planKey: "creator",
			interval: "month",
			status: "PROVIDER_CREATING",
			providerSessionId: null,
			providerCheckoutUrl: null,
			updatedAt: new Date("2026-09-06T08:29:00.000Z"),
			billingPlan: historicalBillingPlan,
		});
		providerRecoverCheckout.mockResolvedValue({
			status: "FOUND",
			checkout: {
				checkoutUrl: "https://www.sandbox.paypal.com/recovered-subscription",
				providerSessionId: "I-RECOVERED-SUBSCRIPTION",
				expiresAt: null,
			},
		});

		await expect(
			call(
				createCheckoutLink,
				{
					provider: "paypal",
					planId: "creator",
					interval: "month",
					idempotencyKey: "checkout-operation-alias-0002",
				},
				{ context: { headers: new Headers() } },
			),
		).resolves.toEqual({
			checkoutLink: "https://www.sandbox.paypal.com/recovered-subscription",
			checkoutIntentId: "checkout-intent-1",
		});
		expect(providerRecoverCheckout).toHaveBeenCalledWith(
			expect.objectContaining({
				checkoutIntentId: "checkout-intent-1",
				idempotencyKey: "checkout-operation-canonical-0001",
				priceId: "P-CREATOR-HISTORICAL",
				redirectUrl:
					"https://app.ezpic.test/checkout-return?expectedPlanId=creator&checkoutIntentId=checkout-intent-1&approved=1&returnTo=%2Fcreate%3Fupgrade%3Dcomplete",
				cancelUrl:
					"https://app.ezpic.test/checkout-return?expectedPlanId=creator&checkoutIntentId=checkout-intent-1&canceled=1&returnTo=%2Fcreate%3Fupgrade%3Dcomplete",
				providerCreatingAt: new Date("2026-09-06T08:29:00.000Z"),
			}),
		);
		expect(providerCheckout).not.toHaveBeenCalled();
		expect(markCheckoutIntentProviderCreating).not.toHaveBeenCalled();
	});

	it.each(["PROVIDER_CREATING", "COMPLETED", "CANCELED", "EXPIRED", "REVIEW"])(
		"rejects an exact %s replay before provider access",
		async (status) => {
			createCheckoutIntent.mockResolvedValue({
				intent: {
					id: "checkout-intent-1",
					status,
					providerSessionId: null,
					providerCheckoutUrl: null,
				},
				replayed: true,
			});

			await expect(
				call(
					createCheckoutLink,
					{
						provider: "paypal",
						planId: "creator",
						interval: "month",
						idempotencyKey: "checkout-operation-0001",
					},
					{ context: { headers: new Headers() } },
				),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(markCheckoutIntentProviderCreating).not.toHaveBeenCalled();
			expect(providerCheckout).not.toHaveBeenCalled();
		},
	);

	it("derives organization ownership from the trusted active session", async () => {
		paymentsConfig.billingAttachedTo = "organization";
		vi.mocked(auth.api.getSession).mockResolvedValue({
			...authenticatedSession,
			session: {
				...authenticatedSession.session,
				activeOrganizationId: "organization-1",
			},
		});
		verifyOrganizationBillingManagement.mockResolvedValue({
			organization: { id: "organization-1" },
			role: "owner",
		});

		await call(
			createCheckoutLink,
			{
				provider: "paypal",
				planId: "creator",
				interval: "month",
				idempotencyKey: "checkout-operation-0001",
			},
			{ context: { headers: new Headers() } },
		);

		expect(verifyOrganizationBillingManagement).toHaveBeenCalledWith("organization-1", "user-1");
		expect(createCheckoutIntent).toHaveBeenCalledWith(
			expect.objectContaining({ ownerType: "ORGANIZATION", ownerId: "organization-1" }),
			expect.anything(),
		);
		expect(providerCheckout).toHaveBeenCalledWith(
			expect.objectContaining({
				ownerType: "ORGANIZATION",
				ownerId: "organization-1",
				organizationId: "organization-1",
			}),
		);
		expect(getPaymentCustomer).toHaveBeenCalledWith(
			"paypal",
			{ ownerType: "ORGANIZATION", ownerId: "organization-1" },
			expect.anything(),
		);
	});

	it.each([
		[
			"without an active organization",
			null,
			{ organization: { id: "organization-1" }, role: "owner" },
		],
		["without billing-owner permission", "organization-1", null],
	] as const)("fails closed %s", async (_label, activeOrganizationId, membership) => {
		paymentsConfig.billingAttachedTo = "organization";
		vi.mocked(auth.api.getSession).mockResolvedValue({
			...authenticatedSession,
			session: { ...authenticatedSession.session, activeOrganizationId },
		});
		verifyOrganizationBillingManagement.mockResolvedValue(membership);

		await expect(
			call(
				createCheckoutLink,
				{
					provider: "paypal",
					planId: "creator",
					interval: "month",
					idempotencyKey: "checkout-operation-0001",
				},
				{ context: { headers: new Headers() } },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(createCheckoutIntent).not.toHaveBeenCalled();
		expect(providerCheckout).not.toHaveBeenCalled();
	});
});
