import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { CreateCheckoutLinkOptions } from "../../types";
import { createConfiguredWaffoWebhookVerifier, createWaffoClient } from "./index";
import {
	cancelWaffoSubscription,
	createWaffoCheckoutLink,
	createWaffoWebhookVerifier,
	recoverWaffoCheckout,
	type WaffoSdkBoundary,
} from "./waffo";

const checkoutOptions: CreateCheckoutLinkOptions = {
	type: "subscription",
	priceId: "PROD_0123456789AbCdEfGhIjKl",
	currency: "USD",
	amountMicros: 19_000_000n,
	billingPlanId: "billing-plan-1",
	checkoutIntentId: "checkout-intent-1",
	idempotencyKey: "checkout-attempt-1",
	planKey: "creator",
	ownerType: "USER",
	ownerId: "user-1",
	submittedByUserId: "user-1",
	email: "owner@example.com",
	redirectUrl: "https://app.ezpic.test/checkout-return",
};

const creditPackCheckoutOptions: CreateCheckoutLinkOptions = {
	...checkoutOptions,
	type: "one-time",
	priceId: "PROD_0123456789QrStUvWxYzAb",
	billingPlanId: "billing-plan-pack-1",
	checkoutIntentId: "checkout-intent-pack-1",
	idempotencyKey: "checkout-pack-attempt-1",
	planKey: "credits-1500",
	amountMicros: 59_000_000n,
	description: "EzPic 1,500 Credits",
	redirectUrl: "https://app.ezpic.test/credit-pack-checkout-return?intentId=checkout-intent-pack-1",
};

describe("Waffo Pancake SDK boundary", () => {
	it("keeps signed activation and cancellation for the same order distinct while replay stays stable", () => {
		const { privateKey, publicKey } = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		});
		const verifier = createConfiguredWaffoWebhookVerifier({
			WAFFO_ENVIRONMENT: "test",
			WAFFO_STORE_ID: "STO_0123456789AbCdEfGhIjKl",
			WAFFO_MERCHANT_ID: "MER_0123456789AbCdEfGhIjKl",
			WAFFO_PRIVATE_KEY: privateKey,
			WAFFO_WEBHOOK_PUBLIC_KEY: publicKey,
		});
		const timestamp = Date.now();
		const verifyEvent = (eventType: string) => {
			const body = JSON.stringify({
				id: "ORD_0123456789AbCdEfGhIjKl",
				eventId: "ORD_0123456789AbCdEfGhIjKl",
				eventType,
				timestamp: new Date(timestamp).toISOString(),
				mode: "test",
				storeId: "STO_0123456789AbCdEfGhIjKl",
				storeName: "EzPic Test",
				data: { orderId: "ORD_0123456789AbCdEfGhIjKl" },
			});
			const signature = sign("sha256", Buffer.from(`${timestamp}.${body}`), privateKey).toString(
				"base64",
			);
			return verifier(body, new Headers({ "x-waffo-signature": `t=${timestamp},v1=${signature}` }));
		};

		const activation = verifyEvent("subscription.activated");
		const cancellation = verifyEvent("subscription.canceled");
		expect(activation.providerEventId).not.toBe(cancellation.providerEventId);
		expect(verifyEvent("subscription.activated").providerEventId).toBe(activation.providerEventId);
	});

	it("routes cancellation through the merchant order boundary", async () => {
		const cancelSubscription = vi.fn().mockResolvedValue({
			orderId: "ORD_subscription",
			status: "canceling",
		});
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create: vi.fn() } },
			orders: { cancelSubscription },
			webhooks: { verify: vi.fn() },
		};

		await expect(cancelWaffoSubscription(client, "ORD_subscription")).resolves.toBeUndefined();
		expect(cancelSubscription).toHaveBeenCalledWith({ orderId: "ORD_subscription" });
	});

	it("keeps the checkout session expiry when the authentication token expires earlier", async () => {
		const create = vi.fn().mockResolvedValue({
			sessionId: "session-1",
			checkoutUrl: "https://pancake.waffo.ai/checkout/session-1#token=jwt",
			expiresAt: "2026-08-31T01:00:00Z",
			token: "jwt",
			tokenExpiresAt: "2026-08-31T00:05:00Z",
		});
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create } },
			orders: { cancelSubscription: vi.fn() },
			webhooks: { verify: vi.fn() },
		};

		await expect(createWaffoCheckoutLink(client, checkoutOptions)).resolves.toEqual({
			checkoutUrl: "https://pancake.waffo.ai/checkout/session-1#token=jwt",
			providerSessionId: "session-1",
			expiresAt: new Date("2026-08-31T01:00:00Z"),
		});
		expect(create).toHaveBeenCalledWith({
			productId: "PROD_0123456789AbCdEfGhIjKl",
			priceSnapshot: { amount: "19.00", taxCategory: "saas" },
			expiresInSeconds: 900,
			currency: "USD",
			buyerIdentity: "USER:user-1",
			buyerEmail: "owner@example.com",
			successUrl: "https://app.ezpic.test/checkout-return",
			orderMerchantExternalId: "checkout-intent-1",
			metadata: {
				billingPlanId: "billing-plan-1",
				planKey: "creator",
				ownerType: "USER",
				ownerId: "user-1",
			},
		});
	});

	it.each([
		{ priceId: checkoutOptions.priceId, amountMicros: 9_900_000n, expected: "9.90" },
		{ priceId: checkoutOptions.priceId, amountMicros: 190_000_000n, expected: "190.00" },
		{ priceId: checkoutOptions.priceId, amountMicros: 490_000_000n, expected: "490.00" },
		{ priceId: checkoutOptions.priceId, amountMicros: 790_000_000n, expected: "790.00" },
		{
			priceId: `waffo:${checkoutOptions.priceId}:fixture-version-2`,
			amountMicros: 114_000_000n,
			expected: "114.00",
		},
		{
			priceId: `waffo:${checkoutOptions.priceId}:fixture-version-2`,
			amountMicros: 294_000_000n,
			expected: "294.00",
		},
		{
			priceId: `waffo:${checkoutOptions.priceId}:fixture-version-2`,
			amountMicros: 474_000_000n,
			expected: "474.00",
		},
	])(
		"freezes the bound subscription amount $expected on native product checkout",
		async ({ priceId, amountMicros, expected }) => {
			const create = vi.fn().mockResolvedValue({
				sessionId: "versioned-session",
				checkoutUrl: "https://pancake.waffo.ai/checkout/versioned-session",
				expiresAt: "2026-10-20T12:15:00Z",
			});
			const client: WaffoSdkBoundary = {
				checkout: { authenticated: { create } },
				orders: { cancelSubscription: vi.fn() },
				webhooks: { verify: vi.fn() },
			};
			await createWaffoCheckoutLink(client, { ...checkoutOptions, priceId, amountMicros });
			expect(create).toHaveBeenCalledWith(
				expect.objectContaining({
					productId: checkoutOptions.priceId,
					priceSnapshot: { amount: expected, taxCategory: "saas" },
					metadata: expect.objectContaining({ billingPlanId: checkoutOptions.billingPlanId }),
				}),
			);
		},
	);
	it.each([undefined, 0n, -1n, 114_000_001n])(
		"refuses invalid immutable subscription amount %s before sending",
		async (amountMicros) => {
			const create = vi.fn();
			const client: WaffoSdkBoundary = {
				checkout: { authenticated: { create } },
				orders: { cancelSubscription: vi.fn() },
				webhooks: { verify: vi.fn() },
			};
			await expect(
				createWaffoCheckoutLink(client, { ...checkoutOptions, amountMicros }),
			).rejects.toThrow("WAFFO_CHECKOUT_AMOUNT_INVALID");
			expect(create).not.toHaveBeenCalled();
		},
	);

	it.each([
		{
			priceId: checkoutOptions.priceId,
			amountMicros: 190_000_000n,
			amount: "190.00",
			billingPlanId: "historical-plan",
		},
		{
			priceId: `waffo:${checkoutOptions.priceId}:fixture-version-2`,
			amountMicros: 114_000_000n,
			amount: "114.00",
			billingPlanId: "new-version-plan",
		},
	])(
		"serializes the immutable $amount recurring price through the installed SDK and merchant signature",
		async ({ priceId, amountMicros, amount, billingPlanId }) => {
			const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
			const requests = new Map<string, Record<string, unknown>>();
			const fetcher = vi.fn<typeof fetch>(async (input, init) => {
				const path = new URL(input instanceof Request ? input.url : input).pathname;
				if (typeof init?.body !== "string") throw new Error("Expected signed JSON body");
				const headers = new Headers(init.headers);
				const canonical = `POST\n${path}\n${headers.get("x-timestamp")}\n${createHash("sha256").update(init.body).digest("base64")}`;
				expect(
					verify(
						"RSA-SHA256",
						Buffer.from(canonical),
						publicKey,
						Buffer.from(headers.get("x-signature") ?? "", "base64"),
					),
				).toBe(true);
				requests.set(path, JSON.parse(init.body));
				if (path === "/v1/actions/auth/issue-session-token")
					return Response.json({
						data: { token: "fixture-token", expiresAt: "2030-10-20T12:05:00Z" },
					});
				if (path === "/v1/actions/checkout/create-session")
					return Response.json({
						data: {
							sessionId: "same-product-session",
							checkoutUrl: "https://pancake.waffo.ai/checkout/same-product-session",
							expiresAt: "2030-10-20T12:15:00Z",
						},
					});
				throw new Error("Unexpected SDK operation");
			});
			const client = createWaffoClient(
				{
					WAFFO_ENVIRONMENT: "test",
					WAFFO_MERCHANT_ID: "MER_0123456789AbCdEfGhIjKl",
					WAFFO_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
					WAFFO_WEBHOOK_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
				},
				{ fetch: fetcher },
			);
			await expect(
				createWaffoCheckoutLink(client, {
					...checkoutOptions,
					priceId,
					amountMicros,
					billingPlanId,
				}),
			).resolves.toMatchObject({ providerSessionId: "same-product-session" });
			expect(requests.get("/v1/actions/checkout/create-session")).toMatchObject({
				productId: checkoutOptions.priceId,
				priceSnapshot: { amount, taxCategory: "saas" },
				metadata: { billingPlanId },
				orderMerchantExternalId: checkoutOptions.checkoutIntentId,
			});
			expect(requests.get("/v1/actions/auth/issue-session-token")).toEqual({
				productId: checkoutOptions.priceId,
				buyerIdentity: "USER:user-1",
			});
			expect(fetcher).toHaveBeenCalledTimes(2);
		},
	);

	it("uses the same authenticated checkout boundary for a server-owned one-time product", async () => {
		const create = vi.fn().mockResolvedValue({
			sessionId: "session-pack-1",
			checkoutUrl: "https://pancake.waffo.ai/checkout/session-pack-1#token=jwt",
			expiresAt: "2026-09-06T02:00:00Z",
		});
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create } },
			orders: { cancelSubscription: vi.fn() },
			webhooks: { verify: vi.fn() },
		};

		await expect(createWaffoCheckoutLink(client, creditPackCheckoutOptions)).resolves.toEqual({
			checkoutUrl: "https://pancake.waffo.ai/checkout/session-pack-1#token=jwt",
			providerSessionId: "session-pack-1",
			expiresAt: new Date("2026-09-06T02:00:00Z"),
		});
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({
				productId: "PROD_0123456789QrStUvWxYzAb",
				orderMerchantExternalId: "checkout-intent-pack-1",
				metadata: expect.objectContaining({
					checkoutKind: "CREDIT_PACK",
					packKey: "credits-1500",
				}),
			}),
		);
	});

	it("finds the unique Waffo order by the checkout intent external id", async () => {
		const query = vi.fn().mockResolvedValue({
			data: {
				onetimeOrders: [
					{
						id: "ORD_pack_1",
						status: "completed",
						orderMerchantExternalId: "checkout-intent-pack-1",
					},
				],
			},
		});
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create: vi.fn() } },
			orders: { cancelSubscription: vi.fn() },
			graphql: { query },
			webhooks: { verify: vi.fn() },
		};

		await expect(
			recoverWaffoCheckout(client, "STO_ezpic", {
				...creditPackCheckoutOptions,
				providerCreatingAt: new Date("2026-09-06T01:00:00.000Z"),
				now: new Date("2026-09-06T02:00:00.000Z"),
			}),
		).resolves.toEqual({ status: "FOUND_UNRESUMABLE", providerOrderId: "ORD_pack_1" });
		expect(query).toHaveBeenCalledWith({
			query: expect.stringContaining("onetimeOrders"),
			variables: {
				storeId: "STO_ezpic",
				externalId: "checkout-intent-pack-1",
			},
		});
	});

	it("keeps a lost subscription create unknown even after 24 hours without a verified session deadline", async () => {
		const query = vi.fn().mockResolvedValue({ data: { subscriptionOrders: [] } });
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create: vi.fn() } },
			orders: { cancelSubscription: vi.fn() },
			graphql: { query },
			webhooks: { verify: vi.fn() },
		};

		await expect(
			recoverWaffoCheckout(client, "STO_ezpic", {
				...checkoutOptions,
				providerCreatingAt: new Date("2026-09-06T01:00:00.000Z"),
				now: new Date("2026-09-07T01:00:00.000Z"),
			}),
		).resolves.toEqual({ status: "UNKNOWN" });
	});

	it("keeps an empty Waffo result unknown while the lost checkout session may remain active", async () => {
		const query = vi.fn().mockResolvedValue({ data: { onetimeOrders: [] } });
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create: vi.fn() } },
			orders: { cancelSubscription: vi.fn() },
			graphql: { query },
			webhooks: { verify: vi.fn() },
		};

		await expect(
			recoverWaffoCheckout(client, "STO_ezpic", {
				...creditPackCheckoutOptions,
				providerCreatingAt: new Date("2026-09-06T01:00:00.000Z"),
				now: new Date("2026-09-06T01:44:59.999Z"),
			}),
		).resolves.toEqual({ status: "UNKNOWN" });
	});

	it.each([
		["GraphQL errors", { data: { onetimeOrders: [] }, errors: [{ message: "unavailable" }] }],
		[
			"ambiguous matches",
			{
				data: {
					onetimeOrders: [
						{
							id: "ORD_1",
							status: "pending",
							orderMerchantExternalId: "checkout-intent-pack-1",
						},
						{
							id: "ORD_2",
							status: "completed",
							orderMerchantExternalId: "checkout-intent-pack-1",
						},
					],
				},
			},
		],
	] as const)("fails closed for %s during Waffo recovery", async (_label, result) => {
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create: vi.fn() } },
			orders: { cancelSubscription: vi.fn() },
			graphql: { query: vi.fn().mockResolvedValue(result) },
			webhooks: { verify: vi.fn() },
		};

		await expect(
			recoverWaffoCheckout(client, "STO_ezpic", {
				...creditPackCheckoutOptions,
				providerCreatingAt: new Date("2026-09-06T01:00:00.000Z"),
				now: new Date("2026-09-06T02:00:00.000Z"),
			}),
		).resolves.toEqual({ status: "UNKNOWN" });
	});

	it("passes the untouched body and Waffo signature to SDK verification", () => {
		const rawBody = '{"id":"delivery-1","eventType":"subscription.activated"}';
		const verify = vi.fn().mockReturnValue({
			id: "delivery-1",
			eventId: "event-1",
			eventType: "subscription.activated",
			timestamp: "2026-08-31T00:00:00Z",
			mode: "test",
			storeId: "store-1",
			storeName: "EzPic",
			data: { orderId: "order-1" },
		});
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create: vi.fn() } },
			orders: { cancelSubscription: vi.fn() },
			webhooks: { verify },
		};
		const verifier = createWaffoWebhookVerifier(client, "test", "store-1");

		expect(verifier(rawBody, new Headers({ "x-waffo-signature": "signature-1" }))).toEqual({
			providerEventId: "subscription.activated:event-1",
			normalizedTransactionId: "event-1",
			providerSubscriptionId: "order-1",
			envelope: {
				id: "delivery-1",
				eventId: "event-1",
				eventType: "subscription.activated",
				timestamp: "2026-08-31T00:00:00Z",
				mode: "test",
				storeId: "store-1",
				storeName: "EzPic",
				data: { orderId: "order-1" },
			},
		});
		expect(verify).toHaveBeenCalledWith(rawBody, "signature-1", { environment: "test" });
	});

	it.each([
		["mode", { mode: "prod", storeId: "store-1" }, "WAFFO_WEBHOOK_MODE_MISMATCH"],
		["store", { mode: "test", storeId: "store-2" }, "WAFFO_WEBHOOK_STORE_MISMATCH"],
		["padded mode", { mode: " test ", storeId: "store-1" }, "WAFFO_WEBHOOK_MODE_MISMATCH"],
		["padded store", { mode: "test", storeId: " store-1 " }, "WAFFO_WEBHOOK_STORE_MISMATCH"],
		["missing mode", { storeId: "store-1" }, "WAFFO_WEBHOOK_MODE_MISMATCH"],
		["missing store", { mode: "test" }, "WAFFO_WEBHOOK_STORE_MISMATCH"],
	] as const)("rejects a signed event with a mismatched %s binding", (_case, scope, error) => {
		const verify = vi.fn().mockReturnValue({
			id: "delivery-foreign",
			eventId: "event-foreign",
			eventType: "subscription.activated",
			timestamp: "2026-08-31T00:00:00Z",
			...scope,
			data: { orderId: "order-foreign" },
		});
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create: vi.fn() } },
			orders: { cancelSubscription: vi.fn() },
			webhooks: { verify },
		};
		const verifier = createWaffoWebhookVerifier(client, "test", "store-1");

		expect(() =>
			verifier('{"id":"delivery-foreign"}', new Headers({ "x-waffo-signature": "signed" })),
		).toThrow(error);
	});

	it("binds the configured webhook verifier to the server-owned store", () => {
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create: vi.fn() } },
			orders: { cancelSubscription: vi.fn() },
			webhooks: {
				verify: vi.fn().mockReturnValue({
					id: "delivery-foreign-store",
					eventType: "order.completed",
					mode: "test",
					storeId: "store-2",
					data: { orderId: "order-foreign" },
				}),
			},
		};
		const verifier = createConfiguredWaffoWebhookVerifier(
			{ WAFFO_ENVIRONMENT: "test", WAFFO_STORE_ID: "store-1" },
			client,
		);

		expect(() =>
			verifier('{"id":"delivery-foreign-store"}', new Headers({ "x-waffo-signature": "signed" })),
		).toThrow("WAFFO_WEBHOOK_STORE_MISMATCH");
	});

	it("fails configured webhook verification closed without a store id", () => {
		const client: WaffoSdkBoundary = {
			checkout: { authenticated: { create: vi.fn() } },
			orders: { cancelSubscription: vi.fn() },
			webhooks: { verify: vi.fn() },
		};

		expect(() =>
			createConfiguredWaffoWebhookVerifier({ WAFFO_ENVIRONMENT: "test" }, client),
		).toThrow("WAFFO_CONFIGURATION_INCOMPLETE");
	});
});
