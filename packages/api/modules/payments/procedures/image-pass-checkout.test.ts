import { call } from "@orpc/server";
import type { Session } from "@repo/auth";
import {
	getImagePassOfferSnapshot,
	IMAGE_PASS_LEGACY_OFFER,
	IMAGE_PASS_THREE_OFFER,
	IMAGE_PASS_STANDARD_OFFER,
} from "@repo/config/image-pass";
import {
	IMAGE_PASS_PAYPAL_SKU,
	IMAGE_PASS_AMOUNT_MICROS,
	LEGACY_IMAGE_PASS_PAYPAL_SKU,
	THREE_IMAGE_PASS_PAYPAL_SKU,
	LEGACY_IMAGE_PASS_AMOUNT_MICROS,
} from "@repo/config/image-pass.server";
import { recordCheckoutDiagnostic } from "@repo/database";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
const mocks = vi.hoisted(() => ({
	intent: vi.fn(),
	byKey: vi.fn(),
	createIntent: vi.fn(),
	plan: vi.fn(),
	bind: vi.fn(),
	mark: vi.fn(),
	customer: vi.fn(),
	provider: vi.fn(),
	checkout: vi.fn(),
	capture: vi.fn(),
	ingest: vi.fn(),
	grant: vi.fn(),
	recover: vi.fn(),
	dispatch: vi.fn(),
}));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: mocks.dispatch }));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database", () => ({
	recordCheckoutDiagnostic: vi.fn().mockResolvedValue(undefined),
	getPaymentCheckoutIntentForOwner: mocks.intent,
	getPaymentCheckoutIntentForOwnerByIdempotencyKey: mocks.byKey,
	createPaymentCheckoutIntent: mocks.createIntent,
	bindPaymentCheckoutIntentSession: mocks.bind,
	markPaymentCheckoutIntentProviderCreating: mocks.mark,
	getPaymentCustomer: mocks.customer,
	ingestPaymentEvent: mocks.ingest,
	getImagePassPurchaseForCheckoutIntent: mocks.grant,
}));
vi.mock("@repo/database/client", () => ({ db: { billingPlan: { findUnique: mocks.plan } } }));
vi.mock("@repo/logs", () => ({ logger: { error: vi.fn() } }));
vi.mock("@repo/payments", async () => ({
	getPaymentProvider: mocks.provider,
	isPaymentProviderConfigured: () => true,
	isPaymentProviderCheckoutAvailable: async () => true,
	normalizeProviderPaymentEvent: (
		await import("../../../../payments/provider/lifecycle-normalization")
	).normalizeProviderPaymentEvent,
}));
vi.mock("../billing-gate", () => ({
	assertNewBillingEnabled: vi.fn(),
	assertBillingEnvironmentReady: vi.fn(),
}));
vi.mock("../checkout-attribution", async () => ({
	...(await vi.importActual("../checkout-attribution")),
	captureCheckoutAttribution: async () => undefined,
}));
vi.mock("./checkout-recovery", () => ({ recoverProviderCreatingCheckout: mocks.recover }));
import { auth } from "@repo/auth";

import { capturePayPalImagePassCheckout } from "./capture-paypal-image-pass-checkout";
import {
	createImagePassCheckout,
	imagePassCheckoutInputSchema,
} from "./create-image-pass-checkout";
import {
	getImagePassCheckoutState,
	resolveImagePassCheckoutState,
} from "./get-image-pass-checkout-state";
const authenticatedSession = {
	session: {
		id: "session-1",
		createdAt: new Date("2026-09-01T00:00:00.000Z"),
		updatedAt: new Date("2026-09-01T00:00:00.000Z"),
		userId: "user-1",
		expiresAt: new Date("2027-09-01T00:00:00.000Z"),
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
		createdAt: new Date("2026-09-01T00:00:00.000Z"),
		updatedAt: new Date("2026-09-01T00:00:00.000Z"),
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

const plan = {
	id: "plan-image-pass",
	provider: "paypal",
	providerPriceId: IMAGE_PASS_PAYPAL_SKU,
	productKind: "IMAGE_PASS",
	active: true,
	name: "image-pass-5",
	creditsPerPeriod: 0n,
	priceMicros: IMAGE_PASS_AMOUNT_MICROS,
	currency: "USD",
	metadata: { imagePassOfferSnapshot: getImagePassOfferSnapshot() },
};
const intent = {
	id: "intent-image-pass",
	provider: "paypal",
	ownerType: "USER",
	ownerId: "user-1",
	submittedByUserId: "user-1",
	productKind: "IMAGE_PASS",
	planKey: "image-pass-5",
	interval: "one-time",
	idempotencyKey: "image-pass-attempt-1",
	billingPlanId: plan.id,
	billingPlan: plan,
	imagePassOfferSnapshot: getImagePassOfferSnapshot(),
	status: "CREATED",
	providerOrderId: "ORDER-1",
	providerSessionId: "ORDER-1",
};
const input = { provider: "paypal" as const, idempotencyKey: "image-pass-attempt-1" };
const context = { context: { headers: new Headers() } };
const legacyPlan = {
	...plan,
	id: "legacy-image-pass-plan",
	name: "image-pass-3",
	providerPriceId: LEGACY_IMAGE_PASS_PAYPAL_SKU,
	priceMicros: LEGACY_IMAGE_PASS_AMOUNT_MICROS,
	metadata: { imagePassOfferSnapshot: IMAGE_PASS_LEGACY_OFFER },
};
function legacyIntent(snapshot: typeof IMAGE_PASS_LEGACY_OFFER | typeof IMAGE_PASS_STANDARD_OFFER) {
	return {
		...intent,
		planKey: snapshot.offerKey,
		billingPlanId: legacyPlan.id,
		billingPlan: legacyPlan,
		imagePassOfferSnapshot: snapshot,
	};
}
function captured(patch: Record<string, unknown> = {}) {
	return {
		providerEventId: "capture-response:CAPTURE-1",
		normalizedTransactionId: "CAPTURE-1",
		envelope: {
			id: "capture-response:CAPTURE-1",
			event_type: "PAYMENT.CAPTURE.COMPLETED",
			resource: {
				id: "CAPTURE-1",
				status: "COMPLETED",
				final_capture: true,
				custom_id: intent.id,
				amount: { value: "2.99", currency_code: "USD" },
				create_time: "2026-10-19T12:00:00.000Z",
				supplementary_data: { related_ids: { order_id: "ORDER-1" } },
				...patch,
			},
		},
	};
}
describe("PayPal image-pass checkout", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.ezpic.test");
		vi.mocked(auth.api.getSession).mockResolvedValue(authenticatedSession);
		mocks.intent.mockResolvedValue(intent);
		mocks.byKey.mockResolvedValue(null);
		mocks.plan.mockResolvedValue(plan);
		mocks.createIntent.mockResolvedValue({ intent, replayed: false });
		mocks.customer.mockResolvedValue(null);
		mocks.checkout.mockResolvedValue({
			checkoutUrl: "https://www.sandbox.paypal.com/approve",
			providerSessionId: "ORDER-1",
			expiresAt: null,
		});
		mocks.provider.mockReturnValue({
			capabilities: { checkout: true },
			createCheckout: mocks.checkout,
			captureCheckout: mocks.capture,
		});
		mocks.capture.mockResolvedValue(captured());
		mocks.ingest.mockResolvedValue({ event: { id: "payment-event-1" }, replayed: false });
		mocks.dispatch.mockResolvedValue({ id: "payment-event-wake" });
		mocks.grant.mockResolvedValue(null);
		mocks.recover.mockReset();
	});
	afterEach(() => vi.unstubAllEnvs());
	it.each([
		{ provider: "waffo" },
		{ amount: "0.01" },
		{ currency: "EUR" },
		{ units: 30 },
		{ packKey: "credits-1500" },
	])("rejects provider and client price overrides %j", (patch) =>
		expect(imagePassCheckoutInputSchema.safeParse({ ...input, ...patch }).success).toBe(false),
	);
	it("creates only the server priced $2.99 order and frozen five-image snapshot", async () => {
		await expect(call(createImagePassCheckout, input, context)).resolves.toEqual({
			checkoutLink: "https://www.sandbox.paypal.com/approve",
			intentId: intent.id,
		});
		expect(mocks.createIntent).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "paypal",
				ownerType: "USER",
				ownerId: "user-1",
				productKind: "IMAGE_PASS",
				imagePassOfferSnapshot: getImagePassOfferSnapshot(),
			}),
			expect.anything(),
		);
		expect(mocks.checkout).toHaveBeenCalledWith(
			expect.objectContaining({
				priceId: IMAGE_PASS_PAYPAL_SKU,
				description: "EzImageAI 5 successful images",
				planKey: "image-pass-5",
				currency: "USD",
				amountMicros: 2_990_000n,
				redirectUrl: `https://app.ezpic.test/image-pass-checkout-return?intentId=${intent.id}&approved=1`,
				cancelUrl: `https://app.ezpic.test/image-pass?canceled=1&intentId=${intent.id}`,
			}),
		);
	});
	it.each([
		{ cancelUrl: "https://attacker.invalid/collect" },
		{ redirectUrl: "//attacker.invalid/collect" },
		{ returnUrl: "javascript:alert(1)" },
		{ intentId: "attacker-intent" },
		{ approved: "1" },
	])(
		"rejects client-supplied checkout destinations, approval markers or intent IDs %j",
		async (patch) => {
			await expect(
				call(createImagePassCheckout, { ...input, ...patch }, context),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(mocks.createIntent).not.toHaveBeenCalled();
			expect(mocks.checkout).not.toHaveBeenCalled();
		},
	);
	it("keeps a trusted intent ID inside the server-generated URL query", async () => {
		const trustedId = "intent/?approved=0&canceled=0&next=https://attacker.invalid/#fragment";
		mocks.intent.mockResolvedValue({ ...intent, id: trustedId });
		await call(createImagePassCheckout, input, context);
		const options = mocks.checkout.mock.calls[0]![0];
		const returned = new URL(options.redirectUrl);
		expect(options.cancelUrl).toEqual(expect.any(String));
		const canceled = new URL(options.cancelUrl);
		expect([returned.origin, returned.pathname, returned.hash]).toEqual([
			"https://app.ezpic.test",
			"/image-pass-checkout-return",
			"",
		]);
		expect([...returned.searchParams]).toEqual([
			["intentId", trustedId],
			["approved", "1"],
		]);
		expect([canceled.origin, canceled.pathname, canceled.hash]).toEqual([
			"https://app.ezpic.test",
			"/image-pass",
			"",
		]);
		expect([...canceled.searchParams]).toEqual([
			["canceled", "1"],
			["intentId", trustedId],
		]);
	});
	it("replays both trusted return destinations when recovering provider creation", async () => {
		mocks.byKey.mockResolvedValue({ ...intent, status: "PROVIDER_CREATING" });
		mocks.recover.mockResolvedValue({
			kind: "RECOVERED",
			checkout: {
				checkoutUrl: "https://www.sandbox.paypal.com/recovered",
				providerSessionId: "ORDER-1",
				expiresAt: null,
			},
		});
		await expect(call(createImagePassCheckout, input, context)).resolves.toEqual({
			checkoutLink: "https://www.sandbox.paypal.com/recovered",
			intentId: intent.id,
		});
		expect(mocks.recover).toHaveBeenCalledWith(
			expect.objectContaining({
				checkoutOptions: expect.objectContaining({
					checkoutIntentId: intent.id,
					idempotencyKey: intent.idempotencyKey,
					redirectUrl: `https://app.ezpic.test/image-pass-checkout-return?intentId=${intent.id}&approved=1`,
					cancelUrl: `https://app.ezpic.test/image-pass?canceled=1&intentId=${intent.id}`,
				}),
			}),
			expect.anything(),
		);
		expect(mocks.mark).not.toHaveBeenCalled();
		expect(mocks.checkout).not.toHaveBeenCalled();
	});
	it.each([
		{ priceMicros: 1n },
		{ currency: "EUR" },
		{ providerPriceId: "another-sku" },
		{ creditsPerPeriod: 75n },
		{ metadata: {} },
	])("fails closed on mismatched server catalog %s", async (patch) => {
		mocks.plan.mockResolvedValue({ ...plan, ...patch });
		await expect(call(createImagePassCheckout, input, context)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.checkout).not.toHaveBeenCalled();
	});
	it("reuses the same pending intent without another provider order", async () => {
		mocks.byKey.mockResolvedValue({
			...intent,
			status: "PROVIDER_PENDING",
			providerCheckoutUrl: "https://www.sandbox.paypal.com/existing",
		});
		await expect(call(createImagePassCheckout, input, context)).resolves.toEqual({
			checkoutLink: "https://www.sandbox.paypal.com/existing",
			intentId: intent.id,
		});
		expect(mocks.createIntent).not.toHaveBeenCalled();
		expect(mocks.checkout).not.toHaveBeenCalled();
	});
	it.each([IMAGE_PASS_LEGACY_OFFER, IMAGE_PASS_STANDARD_OFFER])(
		"resumes a $offerVersion pending $1 order after the price changes",
		async (snapshot) => {
			mocks.byKey.mockResolvedValue({
				...legacyIntent(snapshot),
				status: "PROVIDER_PENDING",
				providerCheckoutUrl: "https://www.sandbox.paypal.com/legacy",
			});
			await expect(call(createImagePassCheckout, input, context)).resolves.toEqual({
				checkoutLink: "https://www.sandbox.paypal.com/legacy",
				intentId: intent.id,
			});
			expect(mocks.plan).not.toHaveBeenCalled();
			expect(mocks.createIntent).not.toHaveBeenCalled();
			expect(mocks.checkout).not.toHaveBeenCalled();
		},
	);
	it.each([IMAGE_PASS_LEGACY_OFFER, IMAGE_PASS_STANDARD_OFFER])(
		"recovers $offerVersion creation using its frozen $1 plan",
		async (snapshot) => {
			mocks.byKey.mockResolvedValue({ ...legacyIntent(snapshot), status: "PROVIDER_CREATING" });
			mocks.recover.mockResolvedValue({
				kind: "RECOVERED",
				checkout: {
					checkoutUrl: "https://www.sandbox.paypal.com/legacy",
					providerSessionId: "ORDER-1",
				},
			});
			await call(createImagePassCheckout, input, context);
			expect(mocks.recover).toHaveBeenCalledWith(
				expect.objectContaining({
					checkoutOptions: expect.objectContaining({
						priceId: LEGACY_IMAGE_PASS_PAYPAL_SKU,
						amountMicros: 1_000_000n,
						billingPlanId: legacyPlan.id,
						idempotencyKey: intent.idempotencyKey,
					}),
				}),
				expect.anything(),
			);
			expect(mocks.checkout).not.toHaveBeenCalled();
		},
	);
	it.each([IMAGE_PASS_LEGACY_OFFER, IMAGE_PASS_STANDARD_OFFER])(
		"captures $offerVersion at $1 and displays its frozen terms",
		async (snapshot) => {
			mocks.intent.mockResolvedValue({ ...legacyIntent(snapshot), status: "PROVIDER_PENDING" });
			mocks.capture.mockResolvedValue(
				captured({ amount: { value: "1.00", currency_code: "USD" } }),
			);
			await expect(
				call(
					capturePayPalImagePassCheckout,
					{ intentId: intent.id, providerOrderId: "ORDER-1" },
					context,
				),
			).resolves.toEqual({ accepted: true, replayed: false });
			await expect(
				call(getImagePassCheckoutState, { intentId: intent.id }, context),
			).resolves.toEqual({
				status: "PENDING",
				offer: { offerVersion: snapshot.offerVersion, amount: "1.00", currency: "USD", units: 3 },
			});
		},
	);
	it("replays a three-image USD 2.99 order with the original PayPal line and receipt", async () => {
		const old = IMAGE_PASS_THREE_OFFER;
		const prior = {
			...intent,
			planKey: old.offerKey,
			imagePassOfferSnapshot: old,
			billingPlan: {
				...plan,
				name: old.offerKey,
				providerPriceId: THREE_IMAGE_PASS_PAYPAL_SKU,
				metadata: { imagePassOfferSnapshot: old },
			},
		};
		mocks.byKey.mockResolvedValue(prior);
		mocks.intent.mockResolvedValue({ ...prior, status: "PROVIDER_PENDING" });
		await call(createImagePassCheckout, input, context);
		expect(mocks.createIntent).not.toHaveBeenCalled();
		expect(mocks.checkout).toHaveBeenCalledWith(
			expect.objectContaining({
				priceId: THREE_IMAGE_PASS_PAYPAL_SKU,
				planKey: "image-pass-3",
				amountMicros: 2_990_000n,
				description: "EzImageAI 3 successful images",
			}),
		);
		await expect(
			call(getImagePassCheckoutState, { intentId: prior.id }, context),
		).resolves.toMatchObject({
			offer: { offerVersion: old.offerVersion, amount: "2.99", currency: "USD", units: 3 },
		});
	});
	it("rejects a $2.99 capture for a historical $1 order", async () => {
		mocks.intent.mockResolvedValue({
			...legacyIntent(IMAGE_PASS_LEGACY_OFFER),
			status: "PROVIDER_PENDING",
		});
		await expect(
			call(
				capturePayPalImagePassCheckout,
				{ intentId: intent.id, providerOrderId: "ORDER-1" },
				context,
			),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
		expect(mocks.ingest).not.toHaveBeenCalled();
	});
	it.each([
		{ ...intent, imagePassOfferSnapshot: IMAGE_PASS_LEGACY_OFFER },
		{
			...legacyIntent(IMAGE_PASS_STANDARD_OFFER),
			imagePassOfferSnapshot: getImagePassOfferSnapshot(),
		},
	])("rejects mixing a trusted offer with another price cohort", async (mismatched) => {
		mocks.intent.mockResolvedValue({ ...mismatched, status: "PROVIDER_PENDING" });
		mocks.byKey.mockResolvedValue({
			...mismatched,
			status: "PROVIDER_PENDING",
			providerCheckoutUrl: "https://www.sandbox.paypal.com/legacy",
		});
		await expect(call(createImagePassCheckout, input, context)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(
			call(
				capturePayPalImagePassCheckout,
				{ intentId: intent.id, providerOrderId: "ORDER-1" },
				context,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			call(getImagePassCheckoutState, { intentId: intent.id }, context),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.capture).not.toHaveBeenCalled();
		expect(mocks.ingest).not.toHaveBeenCalled();
		expect(mocks.checkout).not.toHaveBeenCalled();
	});
	it("accepts a new purchase key after a prior checkout, without subscriber eligibility", async () => {
		await call(
			createImagePassCheckout,
			{ ...input, idempotencyKey: "image-pass-repeat-2" },
			context,
		);
		expect(mocks.createIntent).toHaveBeenCalledWith(
			expect.objectContaining({ idempotencyKey: "image-pass-repeat-2" }),
			expect.anything(),
		);
	});
	it("captures only the owner-bound trusted order and queues verified facts", async () => {
		mocks.intent.mockResolvedValue({ ...intent, status: "PROVIDER_PENDING" });
		await expect(
			call(
				capturePayPalImagePassCheckout,
				{ intentId: intent.id, providerOrderId: "ORDER-1" },
				context,
			),
		).resolves.toEqual({ accepted: true, replayed: false });
		expect(mocks.dispatch).toHaveBeenCalledWith(
			"media-process-payment-event",
			{ paymentEventId: "payment-event-1" },
			{ idempotencyKey: "payment-event:payment-event-1", timeoutMs: 1000 },
		);
		expect(recordCheckoutDiagnostic).toHaveBeenCalledWith(
			expect.objectContaining({
				intentId: intent.id,
				diagnostic: expect.objectContaining({ operation: "capture", phase: "succeeded" }),
			}),
		);
		expect(mocks.capture).toHaveBeenCalledWith({
			providerOrderId: "ORDER-1",
			idempotencyKey: expect.stringMatching(/^ip-[a-f0-9]{35}$/),
		});
		expect(mocks.ingest).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "paypal",
				verifiedAt: expect.any(Date),
				normalizedTransactionId: "CAPTURE-1",
			}),
			expect.anything(),
		);
	});
	it.each([
		{ amount: { value: "0.01", currency_code: "USD" } },
		{ amount: { value: "1.00", currency_code: "USD" } },
		{ amount: { value: "2.99", currency_code: "EUR" } },
		{ final_capture: false },
		{ custom_id: "somebody-else" },
		{ supplementary_data: { related_ids: { order_id: "another" } } },
	])("refuses mismatched or incomplete capture %j", async (patch) => {
		mocks.intent.mockResolvedValue({ ...intent, status: "PROVIDER_PENDING" });
		mocks.capture.mockResolvedValue(captured(patch));
		await expect(
			call(
				capturePayPalImagePassCheckout,
				{ intentId: intent.id, providerOrderId: "ORDER-1" },
				context,
			),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
		expect(mocks.ingest).not.toHaveBeenCalled();
		expect(recordCheckoutDiagnostic).not.toHaveBeenCalledWith(
			expect.objectContaining({
				diagnostic: expect.objectContaining({ operation: "capture", phase: "succeeded" }),
			}),
		);
	});
	it("cannot capture another owner's order", async () => {
		mocks.intent.mockResolvedValue(null);
		await expect(
			call(
				capturePayPalImagePassCheckout,
				{ intentId: intent.id, providerOrderId: "ORDER-1" },
				context,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.capture).not.toHaveBeenCalled();
	});
	it("repeated returns acknowledge an existing grant without a payment call", async () => {
		mocks.intent.mockResolvedValue({ ...intent, status: "COMPLETED" });
		mocks.grant.mockResolvedValue({ id: "grant-1", status: "ACTIVE" });
		await expect(
			call(
				capturePayPalImagePassCheckout,
				{ intentId: intent.id, providerOrderId: "ORDER-1" },
				context,
			),
		).resolves.toEqual({ accepted: true, replayed: true });
		expect(mocks.capture).not.toHaveBeenCalled();
	});
	it("state remains pending until the persisted grant exists", async () => {
		mocks.intent.mockResolvedValue({ ...intent, status: "COMPLETED" });
		await expect(
			call(getImagePassCheckoutState, { intentId: intent.id }, context),
		).resolves.toEqual({
			status: "PENDING",
			offer: { offerVersion: "2026-12-22.1", amount: "2.99", currency: "USD", units: 5 },
		});
		mocks.grant.mockResolvedValue({ id: "grant-1", status: "ACTIVE" });
		await expect(
			call(getImagePassCheckoutState, { intentId: intent.id }, context),
		).resolves.toEqual({
			status: "COMPLETED",
			offer: { offerVersion: "2026-12-22.1", amount: "2.99", currency: "USD", units: 5 },
		});
		expect(
			resolveImagePassCheckoutState({
				status: "COMPLETED",
				imagePassGrant: { id: "grant-1", status: "FROZEN" },
			}),
		).toEqual({ status: "REVIEW" });
	});
});
