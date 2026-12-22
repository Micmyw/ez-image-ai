import { PrismaPg } from "@prisma/adapter-pg";
import { getImagePassOfferSnapshot } from "@repo/config/image-pass";
import {
	IMAGE_PASS_PAYPAL_SKU,
	imagePassBillingPlanMatchesOffer,
} from "@repo/config/image-pass.server";
import { afterAll, beforeAll, expect, it } from "vitest";

import { isExplicitVideoVerificationTarget } from "../../../../../tests/load/video-verification-target";
import { PrismaClient } from "../../generated/client";
import { readPurchasesForOwner } from "../purchases";
import {
	assertLiveBillingDataIsolation,
	readCheckoutPlans,
	readImagePassOfferPlan,
} from "./payment-environment";

let client: PrismaClient;
const id = `billing-environment-${crypto.randomUUID()}`;
beforeAll(() => {
	const url = process.env.TEST_DATABASE_URL;
	if (!url || url === process.env.DATABASE_URL) throw new Error("UNSAFE_TEST_DATABASE");
	const target = new URL(url);
	if (
		!["localhost", "127.0.0.1"].includes(target.hostname) ||
		(target.port !== "55432" && !isExplicitVideoVerificationTarget(target)) ||
		(target.pathname !== "/ai_media_foundation_test" && !isExplicitVideoVerificationTarget(target))
	)
		throw new Error("UNSAFE_TEST_DATABASE");
	client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
});
afterAll(async () => {
	if (client) {
		await client.$disconnect();
	}
});
it("reads only active exact provider and price pairs without crossing merchants", async () => {
	await client.$transaction(async (tx) => {
		await tx.$executeRaw`CREATE TEMP TABLE "billing_plan" (LIKE public."billing_plan" INCLUDING DEFAULTS) ON COMMIT DROP`;
		await tx.$executeRaw`INSERT INTO billing_plan (id,provider,"providerPriceId",active,name,"creditsPerPeriod","priceMicros",currency,metadata,"updatedAt")
			SELECT provider||price,provider,price,price<>'closed',price,1500,59000000,'USD','{}',now()
			FROM unnest(ARRAY['paypal','waffo']) provider CROSS JOIN unnest(ARRAY['one','two','closed']) price`;
		const pairs = [
			{ provider: "paypal", priceId: "one" },
			{ provider: "waffo", priceId: "two" },
			{ provider: "paypal", priceId: "closed" },
		];
		expect(await readCheckoutPlans(tx, [])).toEqual([]);
		const plans = await readCheckoutPlans(tx, pairs);
		expect(plans.map((row) => row.id).sort()).toEqual(["paypalone", "waffotwo"]);
		expect(plans[0]).toMatchObject({
			creditsPerPeriod: 1500n,
			priceMicros: 59000000n,
			active: true,
			metadata: {},
		});
	});
});
it("rejects unknown and sandbox payment provenance before live checkout", async () => {
	await client.$transaction(async (tx) => {
		// The gate is intentionally database-wide. Transaction-local tables copied
		// from the real schema keep unrelated integration fixtures out of this case.
		await tx.$executeRaw`CREATE TEMP TABLE "payment_event" (LIKE public."payment_event" INCLUDING DEFAULTS INCLUDING INDEXES) ON COMMIT DROP`;
		await tx.$executeRaw`CREATE TEMP TABLE "billing_plan" (LIKE public."billing_plan" INCLUDING DEFAULTS) ON COMMIT DROP`;
		await tx.$executeRaw`CREATE TEMP TABLE "subscription" (LIKE public."subscription" INCLUDING DEFAULTS) ON COMMIT DROP`;
		await tx.$executeRaw`CREATE TEMP TABLE "payment_checkout_intent" (LIKE public."payment_checkout_intent" INCLUDING DEFAULTS) ON COMMIT DROP`;
		const offer = getImagePassOfferSnapshot();
		const readOffer = () => readImagePassOfferPlan(tx, true);
		const metadata = {
			imagePassOfferSnapshot: offer,
			providerEnvironment: "live",
			privateField: "internal",
		};
		await tx.$executeRaw`INSERT INTO "billing_plan" (id, provider, "providerPriceId", "productKind", name,
			"creditsPerPeriod", "priceMicros", currency, active, metadata,"updatedAt")
			VALUES (${id}, 'paypal', ${IMAGE_PASS_PAYPAL_SKU},'IMAGE_PASS',${offer.offerKey},0,2990000,'USD',false,${JSON.stringify(metadata)}::jsonb,now())`;
		await expect(readOffer()).resolves.toBeNull();
		await tx.$executeRaw`UPDATE billing_plan SET active=true WHERE id=${id}`;
		await tx.$executeRaw`INSERT INTO "payment_event" ("id", "provider", "providerEventId", "verifiedAt", "envelope") VALUES (${id}, 'paypal', ${id}, now(), '{}'::jsonb)`;
		await expect(assertLiveBillingDataIsolation(tx)).rejects.toThrow(
			"BILLING_TEST_DATA_ISOLATION_REQUIRED",
		);
		await expect(readOffer()).resolves.toBeNull();
		await tx.$executeRaw`UPDATE "payment_event" SET "providerEnvironment" = 'sandbox' WHERE "id" = ${id}`;
		await expect(assertLiveBillingDataIsolation(tx)).rejects.toThrow(
			"BILLING_TEST_DATA_ISOLATION_REQUIRED",
		);
		await expect(readOffer()).resolves.toBeNull();
		expect(await readImagePassOfferPlan(tx, false)).toMatchObject({ priceMicros: 2990000n });
		await tx.$executeRaw`UPDATE "payment_event" SET "providerEnvironment" = 'live' WHERE "id" = ${id}`;
		await expect(assertLiveBillingDataIsolation(tx)).resolves.toBeUndefined();
		const plan = await readOffer();
		expect(imagePassBillingPlanMatchesOffer(plan, offer)).toBe(true);
		expect(plan?.metadata).toEqual({ imagePassOfferSnapshot: offer, providerEnvironment: "live" });
		await tx.$executeRaw`UPDATE payment_event SET provider='waffo', "providerEnvironment"='test' WHERE id=${id}`;
		await expect(readOffer()).resolves.toBeNull();
		await tx.$executeRaw`UPDATE payment_event SET "providerEnvironment"=NULL WHERE id=${id}`;
		await expect(readOffer()).resolves.toBeNull();
		await tx.$executeRaw`UPDATE payment_event SET "providerEnvironment"='prod' WHERE id=${id}`;
		expect(await readOffer()).not.toBeNull();
	});
});

it("blocks live billing only for exact references to a non-live plan, including inactive plans", async () => {
	await client.$transaction(async (tx) => {
		await tx.$executeRaw`CREATE TEMP TABLE payment_event (LIKE public.payment_event) ON COMMIT DROP`;
		await tx.$executeRaw`CREATE TEMP TABLE billing_plan (id text PRIMARY KEY, provider text, metadata jsonb, active boolean) ON COMMIT DROP`;
		await tx.$executeRaw`CREATE TEMP TABLE subscription ("planId" text NOT NULL) ON COMMIT DROP`;
		await tx.$executeRaw`CREATE TEMP TABLE payment_checkout_intent ("billingPlanId" text NOT NULL) ON COMMIT DROP`;
		await tx.$executeRaw`INSERT INTO billing_plan VALUES
			('a','paypal','{"providerEnvironment":"live"}',true),
			('b','paypal','{"providerEnvironment":"sandbox"}',false),
			('c','waffo','{"providerEnvironment":"prod"}',true),
			('d','waffo','{}',false)`;
		const check = () => assertLiveBillingDataIsolation(tx);
		await expect(check()).resolves.toBeUndefined();
		// The lower bound of b is c, and d sorts after every reference.
		await tx.$executeRaw`INSERT INTO subscription VALUES ('a'),('c'),('c')`;
		await tx.$executeRaw`INSERT INTO payment_checkout_intent VALUES ('a'),('c')`;
		await expect(check()).resolves.toBeUndefined();
		await tx.$executeRaw`UPDATE subscription SET "planId"='b' WHERE "planId"='a'`;
		await expect(check()).rejects.toThrow("BILLING_TEST_DATA_ISOLATION_REQUIRED");
		await tx.$executeRaw`DELETE FROM subscription WHERE "planId"='b'`;
		await expect(check()).resolves.toBeUndefined();
		await tx.$executeRaw`INSERT INTO payment_checkout_intent VALUES ('d')`;
		await expect(check()).rejects.toThrow("BILLING_TEST_DATA_ISOLATION_REQUIRED");
	});
});

it("reads the owner's purchases and effective subscription in one private snapshot", async () => {
	await client.$transaction(async (tx) => {
		await tx.$executeRaw`CREATE TEMP TABLE purchase (LIKE public.purchase INCLUDING DEFAULTS) ON COMMIT DROP`;
		await tx.$executeRaw`CREATE TEMP TABLE billing_plan (LIKE public.billing_plan INCLUDING DEFAULTS) ON COMMIT DROP`;
		await tx.$executeRaw`CREATE TEMP TABLE subscription (LIKE public.subscription INCLUDING DEFAULTS) ON COMMIT DROP`;
		await tx.$executeRaw`CREATE TEMP TABLE billing_period (LIKE public.billing_period INCLUDING DEFAULTS) ON COMMIT DROP`;
		await tx.$executeRaw`INSERT INTO purchase (id,"userId","organizationId",type,"productKind",provider,"customerId","priceId",attribution,"updatedAt")
			VALUES ('p','editor',null,'SUBSCRIPTION','PLAN','paypal','a','old','{"private":"internal"}',now()),
				('pass','editor',null,'ONE_TIME','IMAGE_PASS','paypal','a','pass',null,now()),
				('other','user',null,'ONE_TIME','CREDIT_PACK','waffo','b','pack',null,now()),
				('org',null,'editor','SUBSCRIPTION','PLAN','paypal','c','old',null,now()),
				('bad','editor','someone','ONE_TIME','CREDIT_PACK','waffo','d','pack',null,now())`;
		await tx.$executeRaw`INSERT INTO billing_plan (id,provider,"providerPriceId",active,name,"creditsPerPeriod","priceMicros",currency,metadata,"updatedAt")
			VALUES ('plan','paypal','old',false,'Creator',100,17000000,'USD','{"interval":"month","planId":"creator","internal":"omit"}',now())`;
		await tx.$executeRaw`INSERT INTO subscription (id,"ownerType","ownerId",provider,"providerSubscriptionId","planId","purchaseId",status,"currentPeriodStart","currentPeriodEnd","updatedAt","cancellationRequestedAt","cancellationError")
			VALUES ('s','USER','editor','paypal','external','plan','p','ACTIVE',now()-interval '1 day',now()+interval '1 day',now(),now(),'private-message')`;
		await tx.$executeRaw`INSERT INTO billing_period (id,"subscriptionId","startsAt","endsAt",status,"creditAmount","paidAmount","updatedAt")
			VALUES ('paid','s',now()-interval '1 day',now()+interval '1 day','ACTIVE',100,17000000,now())`;
		const personal = () => readPurchasesForOwner({ ownerId: "editor", ownerType: "USER" }, tx);
		const rows = await personal();
		expect(rows.map((row) => row.id).sort()).toEqual(["p", "pass"]);
		expect(rows.find((row) => row.id === "pass")?.mediaSubscription).toBeNull();
		const purchase = rows.find((row) => row.id === "p")!;
		expect(purchase).not.toHaveProperty("attribution");
		expect(purchase.createdAt).toBeInstanceOf(Date);
		expect(purchase.mediaSubscription).toMatchObject({
			effective: true,
			ownerType: "USER",
			ownerId: "editor",
			status: "ACTIVE",
			cancellationRequested: true,
			cancellationFailed: true,
			currentPeriodEnd: expect.any(String),
			plan: {
				currency: "USD",
				priceMicros: "17000000",
				metadata: { interval: "month", planId: "creator" },
			},
		});
		expect(JSON.stringify(rows)).not.toMatch(/internal|private-message/);
		expect(
			await readPurchasesForOwner({ ownerId: "editor", ownerType: "ORGANIZATION" }, tx),
		).toMatchObject([{ id: "org", mediaSubscription: null }]);
		await tx.$executeRaw`UPDATE billing_period SET "refundedAmount"="paidAmount"`;
		expect((await personal()).find((row) => row.id === "p")?.mediaSubscription?.effective).toBe(
			false,
		);
		await tx.$executeRaw`UPDATE subscription SET "ownerId"='user'`;
		expect((await personal()).find((row) => row.id === "p")?.mediaSubscription).toBeNull();
	});
});
