import { sqltag } from "@prisma/client/runtime/client";
import { IMAGE_SKU_KEYS, IMAGE_SKU_KEYS_BY_PRODUCT } from "@repo/config";
import {
	getImagePassOfferSnapshot,
	IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
	IMAGE_PASS_LEGACY_OFFER,
	IMAGE_PASS_THREE_OFFER,
	IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
	IMAGE_PASS_STANDARD_OFFER,
} from "@repo/config/image-pass";
import {
	imagePassOfferMerchantSku,
	imagePassOfferAmountMicros,
} from "@repo/config/image-pass.server";
import { Pool, types } from "pg";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";

import {
	fulfillImagePassPurchaseInTransaction,
	getImagePassBalance,
	getImageFundingBalance,
	reserveImagePassForJobInTransaction,
	finalizeImagePassReservationInTransaction,
	revokeImagePassPurchaseInTransaction,
} from "./image-passes";
vi.mock("../../client", () => ({
	getRequestSqlDatabase: (client: unknown) => client,
	getDatabaseClient: () => {
		throw new Error("explicit test transport required");
	},
}));
vi.mock("./credits", () => ({
	reserveCreditsInTransaction: async () => {
		throw new Error("ordinary credits must not fund image-pass admission");
	},
}));
import { createGenerationJobTransaction } from "./jobs";
import { fingerprintGenerationQuoteSecurityPayload } from "./quotes";

types.setTypeParser(20, BigInt);
const url = process.env.IMAGE_PASS_TEST_DATABASE_URL;
const target = url ? new URL(url) : null;
const enabled =
	!!target &&
	target.hostname === "127.0.0.1" &&
	["55439", "55441"].includes(target.port) &&
	target.pathname === "/image_pass_test" &&
	target.username === "ai_media_test";
if (url && !enabled) throw new Error("ISOLATED_IMAGE_PASS_DATABASE_REQUIRED");
const pool = enabled ? new Pool({ connectionString: url, max: 8 }) : null;

/** Only the Prisma transport is adapted; these tests execute the production SQL against PostgreSQL. */
export async function sqlTransaction<T>(
	operation: (tx: any) => Promise<T>,
	options?: { isolationLevel?: string },
): Promise<T> {
	if (!pool) throw new Error("ISOLATED_IMAGE_PASS_DATABASE_REQUIRED");
	const c = await pool.connect();
	const query = (parts: TemplateStringsArray, ...values: unknown[]) => {
		const statement = sqltag(parts, ...values);
		return c.query(statement.text, statement.values);
	};
	const tx = {
		$queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) =>
			(await query(parts, ...values)).rows,
		$executeRaw: async (parts: TemplateStringsArray, ...values: unknown[]) =>
			(await query(parts, ...values)).rowCount,
	};
	if (
		options?.isolationLevel &&
		!["ReadCommitted", "Serializable"].includes(options.isolationLevel)
	)
		throw new Error("UNSUPPORTED_TEST_TRANSACTION_ISOLATION");
	await c.query(
		options?.isolationLevel === "Serializable"
			? "BEGIN ISOLATION LEVEL SERIALIZABLE"
			: "BEGIN ISOLATION LEVEL READ COMMITTED",
	);
	try {
		const value = await operation(tx);
		await c.query("COMMIT");
		return value;
	} catch (error) {
		await c.query("ROLLBACK");
		throw error;
	} finally {
		c.release();
	}
}

function legacyOfferSnapshot() {
	return {
		...IMAGE_PASS_LEGACY_OFFER,
		allowedSkuKeys: [...IMAGE_PASS_LEGACY_OFFER.allowedSkuKeys],
	};
}

/** Frozen historical offers keep their original money and model-access terms. */
async function paymentFixture(
	existingOwnerId?: string,
	offer: "legacy" | "standard" | "three" | "five" = "three",
) {
	const suffix = crypto.randomUUID();
	const ownerId = existingOwnerId ?? `image-pass-owner-${suffix}`;
	let billingPlanId = `image-pass-plan-${suffix}`;
	const checkoutIntentId = `image-pass-checkout-${suffix}`;
	const providerOrderId = `order-${suffix}`;
	const providerPaymentId = `capture-${suffix}`;
	const snapshot =
		offer === "legacy"
			? legacyOfferSnapshot()
			: offer === "standard"
				? {
						...IMAGE_PASS_STANDARD_OFFER,
						allowedSkuKeys: [...IMAGE_PASS_STANDARD_OFFER.allowedSkuKeys],
					}
				: offer === "three"
					? IMAGE_PASS_THREE_OFFER
					: getImagePassOfferSnapshot();
	const amountMicros = imagePassOfferAmountMicros(snapshot)!;
	const providerPriceId = imagePassOfferMerchantSku(snapshot);
	if (!existingOwnerId)
		await pool!.query(
			`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,'pass fixture',$2,true,NOW(),NOW())`,
			[ownerId, `${suffix}@test.invalid`],
		);
	const plan = await pool!.query(
		`INSERT INTO billing_plan (id,provider,"providerPriceId","productKind",name,"creditsPerPeriod","priceMicros",currency,metadata,"updatedAt") VALUES ($1,'paypal',$2,'IMAGE_PASS',$5,0,$4,'USD',$3,NOW()) ON CONFLICT (provider,"providerPriceId") DO UPDATE SET metadata=EXCLUDED.metadata RETURNING id`,
		[
			billingPlanId,
			providerPriceId,
			JSON.stringify({ imagePassOfferSnapshot: snapshot }),
			amountMicros,
			snapshot.offerKey,
		],
	);
	billingPlanId = plan.rows[0].id;
	await pool!.query(
		`INSERT INTO payment_checkout_intent (id,provider,"ownerType","ownerId","submittedByUserId","productKind","billingPlanId","planKey",interval,"idempotencyKey","providerOrderId",status,"imagePassOfferSnapshot","updatedAt") VALUES ($1,'paypal','USER',$2,$2,'IMAGE_PASS',$3,$6,'one-time',$1,$4,'PROVIDER_PENDING',$5,NOW())`,
		[
			checkoutIntentId,
			ownerId,
			billingPlanId,
			providerOrderId,
			JSON.stringify(snapshot),
			snapshot.offerKey,
		],
	);
	return {
		ownerId,
		billingPlanId,
		checkoutIntentId,
		provider: "paypal" as const,
		providerOrderId,
		providerPaymentId,
		amountMicros,
		currency: "USD",
		occurredAt: new Date(),
	};
}

async function jobFixture(
	ownerId: string,
	status = "RESERVED",
	skuKey = "nano-banana-pro-4k",
	benefits?: { policy: unknown; outputFormat?: string },
) {
	const id = `pass-job-${crypto.randomUUID()}`;
	const productKey = Object.entries(IMAGE_SKU_KEYS_BY_PRODUCT).find(([, skus]) =>
		(skus as readonly string[]).includes(skuKey),
	)?.[0];
	if (!productKey) throw new Error("INVALID_TEST_SKU");
	const snapshot = {
		fundingSource: "IMAGE_PASS",
		skuKey,
		...(benefits?.policy === undefined ? {} : { imagePassBenefitPolicy: benefits.policy }),
		settlementPolicy: { unitCredits: "25", requestedOutputCount: 1, maxCharge: "25" },
	};
	await pool!.query(
		`INSERT INTO generation_quote (id,"ownerType","ownerId","submittedByUserId","productKey","catalogVersion","pricingVersion",credits,"costMicros","inputSnapshot","pricingSnapshot","expiresAt") VALUES ($1,'USER',$2,$2,$4,'2026-09-14.1','2026-09-13.2',25,120000,$5,$3,NOW()+INTERVAL '1 hour')`,
		[
			`${id}-quote`,
			ownerId,
			JSON.stringify(snapshot),
			productKey,
			JSON.stringify(benefits?.outputFormat ? { outputFormat: benefits.outputFormat } : {}),
		],
	);
	await pool!.query(
		`INSERT INTO generation_job (id,"ownerType","ownerId","submittedByUserId","quoteId","idempotencyKey","productKey","catalogVersion","pricingVersion","creditsReserved","fundingSource","inputSnapshot","pricingSnapshot",status,"updatedAt") VALUES ($1,'USER',$2,$2,$3,$1,$6,'2026-09-14.1','2026-09-13.2',0,'IMAGE_PASS',$7,$4,$5,NOW())`,
		[
			id,
			ownerId,
			`${id}-quote`,
			JSON.stringify(snapshot),
			status,
			productKey,
			JSON.stringify(benefits?.outputFormat ? { outputFormat: benefits.outputFormat } : {}),
		],
	);
	return id;
}

async function paidSubscriptionFixture(ownerId: string) {
	const planId = "paid-plan-" + crypto.randomUUID();
	const subscriptionId = "paid-sub-" + crypto.randomUUID();
	await pool!.query(
		`INSERT INTO billing_plan (id,provider,"providerPriceId","productKind",name,"creditsPerPeriod","priceMicros",currency,metadata,"updatedAt") VALUES ($1,'paypal',$1,'PLAN','creator',1,1000000,'USD','{}',now())`,
		[planId],
	);
	await pool!.query(
		`INSERT INTO subscription (id,"ownerType","ownerId",provider,"providerSubscriptionId","planId",status,"currentPeriodStart","currentPeriodEnd","updatedAt") VALUES ($1,'USER',$2,'paypal',$1,$3,'ACTIVE',now()-interval '1 day',now()+interval '1 day',now())`,
		[subscriptionId, ownerId, planId],
	);
	await pool!.query(
		`INSERT INTO billing_period (id,"subscriptionId","startsAt","endsAt",status,"creditAmount","paidAmount","updatedAt") VALUES ($1,$2,now()-interval '1 day',now()+interval '1 day','ACTIVE',0,1000000,now())`,
		["period-" + crypto.randomUUID(), subscriptionId],
	);
	return subscriptionId;
}

async function readyOutput(
	jobId: string,
	ownerId: string,
	validUntil = new Date(Date.now() + 3_600_000),
	mimeType = "image/png",
) {
	const id = `pass-output-${crypto.randomUUID()}`;
	const checksum = "a".repeat(64);
	await pool!.query(
		`INSERT INTO media_asset (id,"ownerType","ownerId",kind,status,"objectKey","mimeType","byteSize",checksum,"finalizedAt","verificationGeneration","verificationAttemptCount","verificationProvider","verificationRuleVersion","verificationPolicyVersion","verificationProviderTaskId","verificationValidUntil","updatedAt") VALUES ($1,'USER',$2,'OUTPUT','VERIFYING',$1,$5,100,$3,NOW(),1,1,'seeapi','image-pass-test-rule','image-pass-test-policy',$1,$4,NOW())`,
		[id, ownerId, checksum, validUntil, mimeType],
	);
	await pool!.query(
		`INSERT INTO asset_moderation_result (id,"assetId","assetChecksum","verificationGeneration","attemptNumber","evidenceKind",provider,"providerTaskId","ruleVersion","policyVersion",status,"reasonCode",categories,"rawEnvelope","validUntil") VALUES ($1,$1,$2,1,1,'OUTPUT','seeapi',$1,'image-pass-test-rule','image-pass-test-policy','APPROVED','NO_POLICY_MATCH','{}','{}',$3)`,
		[id, checksum, validUntil],
	);
	await pool!.query(`UPDATE media_asset SET status='READY' WHERE id=$1`, [id]);
	await pool!.query(
		`INSERT INTO generation_job_asset (id,"jobId","assetId","assetChecksum",role) VALUES ($1,$2,$1,$3,'OUTPUT')`,
		[id, jobId, checksum],
	);
	return id;
}

describe.skipIf(!enabled)("image-pass real PostgreSQL ledger", () => {
	beforeAll(async () => {
		await pool!.query("SELECT 1");
	});
	afterAll(async () => {
		await pool?.end();
	});
	it("reads multiple pass grants and credit lots in one owner snapshot without fan-out", async () => {
		const f = await paymentFixture(undefined, "three");
		const ownerId = f.ownerId;
		const balance = () => sqlTransaction((tx) => getImageFundingBalance(ownerId, tx));
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		expect(await balance()).toMatchObject({
			spendableCredits: 0n,
			hasPaidCredits: false,
			paidPlan: null,
			version: 0,
			imagePass: { available: 3, reserved: 0 },
		});
		const more = await paymentFixture(ownerId, "legacy");
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(more, tx));
		const accountId = crypto.randomUUID();
		await pool!.query(
			`INSERT INTO credit_account (id,"ownerType","ownerId","spendableCredits",version,"updatedAt")
    VALUES ($1,'USER',$2,13,4,now())`,
			[accountId, ownerId],
		);
		await pool!.query(
			`INSERT INTO credit_lot (id,"accountId","grantReferenceKey","grantedAmount","remainingAmount","expiresAt")
     VALUES ($1,$4,$1,5,5,null),($2,$4,$2,8,8,now()+interval '1 day'),($3,$4,$3,30,30,now()-interval '1 hour')`,
			[crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), accountId],
		);
		const result = await balance();
		expect(result).toMatchObject({
			spendableCredits: 13n,
			hasPaidCredits: false,
			version: 4,
			imagePass: { available: 6, reserved: 0 },
		});
		expect(result.imagePass).toEqual(
			await sqlTransaction((tx) => getImagePassBalance({ ownerId }, tx)),
		);
		expect(result.imagePass.subscriptionFreeSkuKeys).toEqual([...IMAGE_SKU_KEYS].sort());
		await paidSubscriptionFixture(ownerId);
		expect(await balance()).toMatchObject({
			paidPlan: { name: "creator", productKind: "PLAN", metadata: {} },
			spendableCredits: 13n,
		});
		expect(
			await sqlTransaction((tx) => getImageFundingBalance(crypto.randomUUID(), tx)),
		).toMatchObject({
			paidPlan: null,
			spendableCredits: 0n,
			imagePass: { available: 0, availableSkuKeys: [], subscriptionFreeSkuKeys: [] },
		});
	});
	it.each(["legacy", "standard", "three", "five"] as const)(
		"fulfills the frozen %s price as the exact number of independent units and no ordinary credits",
		async (offer) => {
			const f = await paymentFixture(undefined, offer);
			const result = await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
			expect(result.created).toBe(true);
			expect(
				await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
			).toMatchObject({
				available: offer === "five" ? 5 : 3,
				reserved: 0,
				consumed: 0,
				revoked: 0,
			});
			const credits = await pool!.query(
				`SELECT count(*) FROM credit_account WHERE "ownerType"='USER' AND "ownerId"=$1`,
				[f.ownerId],
			);
			expect(credits.rows[0].count).toBe(0n);
		},
	);
	it.each([
		...["flare", "sunburst"].flatMap((variant) =>
			["1k", "2k", "4k"].map((size) => [`gpt-image-2-6-${variant}-${size}`, "png"]),
		),
		["gpt-image-2-6-flare-1k", "jpeg"],
		["gpt-image-2-6-sunburst-1k", "svg"],
		["gpt-image-2-6-flare-1k", "gif"],
	])(
		"charges one old USD 2.99 grant unit for one successful %s %s and preserves purchase snapshots",
		async (skuKey, outputFormat) => {
			const f = {
				...(await paymentFixture()),
				occurredAt: new Date(Date.now() - 5 * 86_400_000),
			};
			const grant = await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
			const paidBefore = (
				await pool!.query(
					`SELECT "offerSnapshot","paidAmountMicros","paidAt" FROM image_pass_grant WHERE id=$1`,
					[grant.grantId],
				)
			).rows[0];
			// Fulfillment creates the historical grant with its immutable payment timestamp.
			expect(paidBefore.paidAt).toEqual(f.occurredAt);
			const balance = await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx));
			// Today's balance covers the live catalog; the accepted job below still
			// settles under its frozen GPT 2.6 benefit and original purchase terms.
			expect([...balance.availableSkuKeys].sort()).toEqual([...IMAGE_SKU_KEYS].sort());
			expect([...balance.subscriptionFreeSkuKeys].sort()).toEqual([...IMAGE_SKU_KEYS].sort());
			const jobId = await jobFixture(f.ownerId, "RESERVED", skuKey, {
				policy: IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
				outputFormat,
			});
			const reserved = await sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
			);
			await pool!.query(`UPDATE generation_job SET status='FINALIZING' WHERE id=$1`, [jobId]);
			await readyOutput(
				jobId,
				f.ownerId,
				undefined,
				outputFormat === "svg" ? "image/svg+xml" : `image/${outputFormat}`,
			);
			await expect(
				sqlTransaction((tx) =>
					finalizeImagePassReservationInTransaction(
						{ ownerId: f.ownerId, jobId, hasUsableOutput: true },
						tx,
					),
				),
			).resolves.toEqual({ status: "SETTLED", replayed: false });
			await expect(
				sqlTransaction((tx) =>
					finalizeImagePassReservationInTransaction(
						{ ownerId: f.ownerId, jobId, hasUsableOutput: true },
						tx,
					),
				),
			).resolves.toEqual({ status: "SETTLED", replayed: true });
			expect(reserved).toMatchObject({ amount: 1n, fundingSource: "IMAGE_PASS" });
			expect(
				await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
			).toMatchObject({ available: 2, consumed: 1, reserved: 0 });
			expect(
				(
					await pool!.query(
						`SELECT "offerSnapshot","paidAmountMicros","paidAt" FROM image_pass_grant WHERE id=$1`,
						[grant.grantId],
					)
				).rows[0],
			).toEqual(paidBefore);
			expect(paidBefore.offerSnapshot.allowedSkuKeys).toHaveLength(29);
			expect(
				(
					await pool!.query(
						`SELECT count(*) FROM image_pass_ledger_entry WHERE "jobId"=$1 AND operation='CONSUME'`,
						[jobId],
					)
				).rows[0].count,
			).toBe(1n);
		},
	);
	it.each([false, true])(
		"selects only USD 2.99 expansion from mixed wallets (paid subscription %s)",
		async (paid) => {
			const old = await paymentFixture(undefined, "legacy");
			const oldGrant = await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(old, tx));
			if (paid) await paidSubscriptionFixture(old.ownerId);
			const jobId = await jobFixture(old.ownerId, "RESERVED", "gpt-image-2-6-flare-1k", {
				policy: IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
				outputFormat: "gif",
			});
			await expect(
				sqlTransaction((tx) =>
					reserveImagePassForJobInTransaction({ ownerId: old.ownerId, jobId }, tx),
				),
			).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
			const current = await paymentFixture(old.ownerId);
			const currentGrant = await sqlTransaction((tx) =>
				fulfillImagePassPurchaseInTransaction(current, tx),
			);
			await sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: old.ownerId, jobId }, tx),
			);
			expect(
				(
					await pool!.query(
						`SELECT u."grantId" FROM image_pass_reservation r JOIN image_pass_unit u ON u.id=r."unitId" WHERE r."jobId"=$1`,
						[jobId],
					)
				).rows[0].grantId,
			).toBe(currentGrant.grantId);
			expect(
				(
					await pool!.query(
						`SELECT count(*) FROM image_pass_unit WHERE "grantId"=$1 AND status='AVAILABLE'`,
						[oldGrant.grantId],
					)
				).rows[0].count,
			).toBe(3n);
		},
	);
	it.each([undefined, null, { ...IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY, version: "unknown" }])(
		"does not apply today's benefit to a historical/forged quote %j",
		async (policy) => {
			const f = await paymentFixture();
			await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
			const jobId = await jobFixture(f.ownerId, "RESERVED", "gpt-image-2-6-flare-1k", {
				policy,
				outputFormat: "gif",
			});
			await expect(
				sqlTransaction((tx) =>
					reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
				),
			).rejects.toThrow("IMAGE_PASS_SELECTION_INVALID");
			expect(
				await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
			).toMatchObject({ available: 3, reserved: 0 });
		},
	);
	it("reserves the last remaining old USD 2.99 use once under concurrent new-format requests", async () => {
		const f = await paymentFixture();
		const grant = await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		// Consume two ordinary images through the real ledger, leaving an existing unused benefit.
		for (let index = 0; index < 2; index++) {
			const oldJob = await jobFixture(f.ownerId);
			await sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId: oldJob }, tx),
			);
			await pool!.query(`UPDATE generation_job SET status='FINALIZING' WHERE id=$1`, [oldJob]);
			await readyOutput(oldJob, f.ownerId);
			await sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId: oldJob, hasUsableOutput: true },
					tx,
				),
			);
		}
		const jobs = await Promise.all(
			["svg", "gif"].map((outputFormat) =>
				jobFixture(f.ownerId, "RESERVED", "gpt-image-2-6-sunburst-1k", {
					policy: IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
					outputFormat,
				}),
			),
		);
		const results = await Promise.allSettled(
			jobs.map((jobId) =>
				sqlTransaction((tx) =>
					reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
				),
			),
		);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const failure = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
		expect(failure.reason.message).toBe("IMAGE_PASS_INSUFFICIENT");
		expect(
			await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
		).toMatchObject({ available: 0, reserved: 1, consumed: 2 });
		const successfulIndex = results.findIndex((result) => result.status === "fulfilled");
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction(
					{ ownerId: f.ownerId, jobId: jobs[successfulIndex]! },
					tx,
				),
			),
		).resolves.toEqual((results[successfulIndex] as PromiseFulfilledResult<unknown>).value);
		expect(
			(
				await pool!.query(`SELECT "offerSnapshot" FROM image_pass_grant WHERE id=$1`, [
					grant.grantId,
				])
			).rows[0].offerSnapshot,
		).toEqual(IMAGE_PASS_THREE_OFFER);
	});
	it("releases a definitively failed GIF use and retains accepted reservation replay", async () => {
		const f = await paymentFixture();
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		const jobId = await jobFixture(f.ownerId, "RESERVED", "gpt-image-2-6-sunburst-1k", {
			policy: IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
			outputFormat: "gif",
		});
		const accepted = await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
		);
		await pool!.query(`UPDATE generation_job SET status='FINALIZING' WHERE id=$1`, [jobId]);
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
			),
		).resolves.toEqual(accepted);
		await expect(
			sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: false },
					tx,
				),
			),
		).resolves.toEqual({ status: "RELEASED", replayed: false });
		expect(
			await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
		).toMatchObject({ available: 3, reserved: 0, consumed: 0 });
	});
	it("keeps all new financial tables private even if an unrelated role receives DML grants", async () => {
		const tables = [
			"image_pass_grant",
			"image_pass_unit",
			"image_pass_reservation",
			"image_pass_ledger_entry",
			"image_pass_adjustment",
		];
		const protection = await pool!.query(
			`SELECT relname,relrowsecurity FROM pg_class WHERE relname=ANY($1::text[])`,
			[tables],
		);
		expect(protection.rows).toHaveLength(5);
		expect(protection.rows.every((row) => row.relrowsecurity)).toBe(true);
		const c = await pool!.connect();
		const role = `image_pass_rls_${crypto.randomUUID().replaceAll("-", "")}`;
		try {
			await c.query("BEGIN");
			await c.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
			await c.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
			await c.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${tables.join(",")} TO "${role}"`);
			await c.query(`SET LOCAL ROLE "${role}"`);
			for (const table of tables)
				expect((await c.query(`SELECT count(*) FROM ${table}`)).rows[0].count).toBe(0n);
			await expect(
				c.query(
					`INSERT INTO image_pass_unit (id,"grantId",ordinal) VALUES ('blocked','blocked',1)`,
				),
			).rejects.toThrow(/row-level security/);
		} finally {
			await c.query("ROLLBACK");
			c.release();
		}
	});
	it("never grants twice across duplicate captures", async () => {
		const f = await paymentFixture();
		const results = await Promise.all([
			sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx)),
			sqlTransaction((tx) =>
				fulfillImagePassPurchaseInTransaction({ ...f, paymentEventId: "duplicate-event" }, tx),
			),
		]);
		expect(results.filter((result) => result.created)).toHaveLength(1);
		expect(
			(await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx))).available,
		).toBe(3);
	});
	it("allows the same owner to buy again as a separate verified capture", async () => {
		const first = await paymentFixture();
		const second = await paymentFixture(first.ownerId, "five");
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(first, tx));
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(second, tx));
		expect(
			await sqlTransaction((tx) => getImagePassBalance({ ownerId: first.ownerId }, tx)),
		).toMatchObject({ available: 8, reserved: 0, consumed: 0, revoked: 0 });
	});
	it("preserves the paid ledger while allowing account and purchase deletion", async () => {
		const f = await paymentFixture();
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		await pool!.query(`DELETE FROM "user" WHERE id=$1`, [f.ownerId]);
		const grant = await pool!.query(
			`SELECT "purchaseId", "ownerId" FROM image_pass_grant WHERE "providerPaymentId"=$1`,
			[f.providerPaymentId],
		);
		expect(grant.rows).toEqual([{ purchaseId: null, ownerId: f.ownerId }]);
		const ledger = await pool!.query(
			`SELECT count(*) FROM image_pass_ledger_entry l JOIN image_pass_grant g ON g.id=l."grantId" WHERE g."providerPaymentId"=$1`,
			[f.providerPaymentId],
		);
		expect(ledger.rows[0].count).toBe(3n);
	});
	it.each([{ amountMicros: 999999n }, { currency: "EUR" }])(
		"rejects a capture whose paid amount or currency differs",
		async (change) => {
			const f = await paymentFixture();
			await expect(
				sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction({ ...f, ...change }, tx)),
			).rejects.toThrow("IMAGE_PASS_PAYMENT_INVALID");
			expect(
				(await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx))).available,
			).toBe(0);
		},
	);
	it("limits a 2026-11-04.1 pass to 1K/2K sizes while a legacy pass keeps 4K", async () => {
		const current = await paymentFixture(undefined, "standard");
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(current, tx));
		await paidSubscriptionFixture(current.ownerId);
		const fourK = await jobFixture(current.ownerId);
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: current.ownerId, jobId: fourK }, tx),
			),
		).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
		const proTwoK = await jobFixture(current.ownerId, "RESERVED", "nano-banana-pro-2k");
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: current.ownerId, jobId: proTwoK }, tx),
			),
		).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
		const twoK = await jobFixture(current.ownerId, "RESERVED", "nano-banana-2-2k");
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: current.ownerId, jobId: twoK }, tx),
			),
		).resolves.toMatchObject({ fundingSource: "IMAGE_PASS" });
		const balance = await sqlTransaction((tx) =>
			getImagePassBalance({ ownerId: current.ownerId }, tx),
		);
		expect(balance).toMatchObject({ available: 2, reserved: 1 });
		expect(balance.availableSkuKeys).not.toContain("nano-banana-pro-4k");
		expect(balance.availableSkuKeys).toContain("nano-banana-2-2k");

		const legacy = await paymentFixture(current.ownerId, "legacy");
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(legacy, tx));
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: current.ownerId, jobId: fourK }, tx),
			),
		).resolves.toMatchObject({ fundingSource: "IMAGE_PASS" });
		const after = await sqlTransaction((tx) =>
			getImagePassBalance({ ownerId: current.ownerId }, tx),
		);
		expect(after).toMatchObject({ available: 4, reserved: 2 });
		expect(after.availableSkuKeys).toContain("nano-banana-pro-4k");
		expect(after.subscriptionFreeSkuKeys).toEqual([]);
	});
	it("selects only new grants for a free owner's premium job even when older units are first", async () => {
		const legacy = await paymentFixture(undefined, "legacy");
		const oldGrant = await sqlTransaction((tx) =>
			fulfillImagePassPurchaseInTransaction(legacy, tx),
		);
		const jobId = await jobFixture(legacy.ownerId);
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: legacy.ownerId, jobId }, tx),
			),
		).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
		const current = await paymentFixture(legacy.ownerId, "three");
		const newGrant = await sqlTransaction((tx) =>
			fulfillImagePassPurchaseInTransaction(current, tx),
		);
		const jobs = [jobId, await jobFixture(legacy.ownerId), await jobFixture(legacy.ownerId)];
		for (const id of jobs)
			await sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: legacy.ownerId, jobId: id }, tx),
			);
		const reserved = await pool!.query(
			`SELECT u."grantId" FROM image_pass_reservation r JOIN image_pass_unit u ON u.id=r."unitId" WHERE r."jobId"=ANY($1::text[])`,
			[jobs],
		);
		expect(reserved.rows).toEqual(jobs.map(() => ({ grantId: newGrant.grantId })));
		const extraJob = await jobFixture(legacy.ownerId);
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: legacy.ownerId, jobId: extraJob }, tx),
			),
		).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
		const balance = await sqlTransaction((tx) =>
			getImagePassBalance({ ownerId: legacy.ownerId }, tx),
		);
		expect(balance).toMatchObject({ available: 3, reserved: 3, subscriptionFreeSkuKeys: [] });
		expect(
			(
				await pool!.query(
					`SELECT count(*) FROM image_pass_unit WHERE "grantId"=$1 AND status='AVAILABLE'`,
					[oldGrant.grantId],
				)
			).rows[0].count,
		).toBe(3n);
		await paidSubscriptionFixture(legacy.ownerId);
		await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: legacy.ownerId, jobId: extraJob }, tx),
		);
		expect(
			(
				await pool!.query(
					`SELECT u."grantId" FROM image_pass_reservation r JOIN image_pass_unit u ON u.id=r."unitId" WHERE r."jobId"=$1`,
					[extraJob],
				)
			).rows[0].grantId,
		).toBe(oldGrant.grantId);
	});
	it("rechecks a lost subscription before spending old units and preserves accepted replay", async () => {
		const legacy = await paymentFixture(undefined, "legacy");
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(legacy, tx));
		const subscriptionId = await paidSubscriptionFixture(legacy.ownerId);
		const acceptedJob = await jobFixture(legacy.ownerId);
		const first = await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: legacy.ownerId, jobId: acceptedJob }, tx),
		);
		await pool!.query(
			`UPDATE subscription SET status='EXPIRED',"currentPeriodEnd"=now()-interval '1 second' WHERE id=$1`,
			[subscriptionId],
		);
		const unusedJob = await jobFixture(legacy.ownerId);
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: legacy.ownerId, jobId: unusedJob }, tx),
			),
		).rejects.toThrow("IMAGE_PASS_INSUFFICIENT");
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: legacy.ownerId, jobId: acceptedJob }, tx),
			),
		).resolves.toEqual(first);
	});
	it.each(["legacy", "standard", "three", "five"] as const)(
		"caps refunds at the frozen %s purchase amount",
		async (offer) => {
			const f = await paymentFixture(undefined, offer);
			await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
			const refund = {
				provider: "paypal" as const,
				providerPaymentId: f.providerPaymentId,
				providerAdjustmentId: "refund-" + crypto.randomUUID(),
				amountMicros: f.amountMicros + 1n,
				currency: "USD",
				occurredAt: new Date(),
				kind: "REFUND" as const,
			};
			await expect(
				sqlTransaction((tx) => revokeImagePassPurchaseInTransaction(refund, tx)),
			).rejects.toThrow("IMAGE_PASS_ADJUSTMENT_INVALID");
			await sqlTransaction((tx) =>
				revokeImagePassPurchaseInTransaction({ ...refund, amountMicros: f.amountMicros }, tx),
			);
			expect(
				await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
			).toMatchObject({
				available: 0,
				revoked: offer === "five" ? 5 : 3,
				subscriptionFreeSkuKeys: [],
			});
		},
	);
	it.each(["legacy", "three"] as const)(
		"rejects a directly inserted %s grant with the other offer's amount",
		async (offer) => {
			const f = await paymentFixture(undefined, offer);
			const snapshot = offer === "legacy" ? legacyOfferSnapshot() : IMAGE_PASS_THREE_OFFER;
			const wrongAmount = offer === "legacy" ? 2_990_000n : 1_000_000n;
			await expect(
				pool!.query(
					`INSERT INTO image_pass_grant (id,"checkoutIntentId","ownerId",provider,"providerOrderId","providerPaymentId","paidAmountMicros",currency,"offerSnapshot","paidAt") VALUES ($1,$2,$3,'paypal',$4,$5,$6,'USD',$7,now())`,
					[
						"invalid-grant-" + crypto.randomUUID(),
						f.checkoutIntentId,
						f.ownerId,
						f.providerOrderId,
						f.providerPaymentId,
						wrongAmount,
						JSON.stringify(snapshot),
					],
				),
			).rejects.toThrow("image_pass_grant_paid_offer_check");
		},
	);
	it.each(["three", "five"] as const)(
		"rejects swapping a %s-image checkout for the other USD 2.99 grant",
		async (kind) => {
			const f = await paymentFixture(undefined, kind);
			const other = kind === "three" ? getImagePassOfferSnapshot() : IMAGE_PASS_THREE_OFFER;
			await expect(
				sqlTransaction(async (tx) => {
					const id = crypto.randomUUID();
					await tx.$executeRaw`INSERT INTO image_pass_grant (id,"checkoutIntentId","ownerId",provider,"providerOrderId","providerPaymentId","paidAmountMicros",currency,"offerSnapshot","paidAt")
				VALUES (${id},${f.checkoutIntentId},${f.ownerId},'paypal',${f.providerOrderId},${f.providerPaymentId},2990000,'USD',${JSON.stringify(other)}::jsonb,now())`;
					await tx.$executeRaw`INSERT INTO image_pass_unit (id,"grantId",ordinal)
				SELECT ${id} || i::text, ${id}, i FROM generate_series(1,${other.units}::int) i`;
				}),
			).rejects.toThrow("IMAGE_PASS_CHECKOUT_OFFER_MISMATCH");
		},
	);
	it.each(["three", "five"] as const)(
		"checks the exact unit count at commit for a %s pack",
		async (kind) => {
			const f = await paymentFixture(undefined, kind);
			const grant = await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
			const extraOrdinal = kind === "three" ? 4 : 6;
			await expect(
				pool!.query('INSERT INTO image_pass_unit (id, "grantId", ordinal) VALUES ($1, $2, $3)', [
					crypto.randomUUID(),
					grant.grantId,
					extraOrdinal,
				]),
			).rejects.toThrow(
				kind === "three" ? "IMAGE_PASS_UNIT_COUNT_INVALID" : "image_pass_unit_ordinal_check",
			);
			const incomplete = await paymentFixture(undefined, kind);
			await expect(
				sqlTransaction(async (tx) => {
					const id = crypto.randomUUID();
					const snapshot = kind === "three" ? IMAGE_PASS_THREE_OFFER : getImagePassOfferSnapshot();
					await tx.$executeRaw`INSERT INTO image_pass_grant (id,"checkoutIntentId","ownerId",provider,"providerOrderId","providerPaymentId","paidAmountMicros",currency,"offerSnapshot","paidAt")
				VALUES (${id},${incomplete.checkoutIntentId},${incomplete.ownerId},'paypal',${incomplete.providerOrderId},${incomplete.providerPaymentId},2990000,'USD',${JSON.stringify(snapshot)}::jsonb,now())`;
					await tx.$executeRaw`INSERT INTO image_pass_unit (id,"grantId",ordinal)
				SELECT ${id} || i::text, ${id}, i FROM generate_series(1,${snapshot.units - 1}::int) i`;
				}),
			).rejects.toThrow("IMAGE_PASS_UNIT_COUNT_INVALID");
		},
	);
	it("rejects a direct adjustment above the historical grant's paid amount", async () => {
		const f = await paymentFixture(undefined, "legacy");
		const grant = await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		await expect(
			pool!.query(
				`INSERT INTO image_pass_adjustment (id,"grantId",provider,"providerAdjustmentId",kind,"amountMicros",currency,"occurredAt") VALUES ($1,$2,'paypal',$1,'REFUND',1000001,'USD',now())`,
				["over-refund-" + crypto.randomUUID(), grant.grantId],
			),
		).rejects.toThrow("IMAGE_PASS_ADJUSTMENT_INVALID");
		expect(
			(
				await pool!.query(`SELECT count(*) FROM image_pass_adjustment WHERE "grantId"=$1`, [
					grant.grantId,
				])
			).rows[0].count,
		).toBe(0n);
	});
	it.each(["three", "five"] as const)(
		"limits concurrent jobs to the %s-unit entitlement, without a credit reservation",
		async (kind) => {
			const f = await paymentFixture(undefined, kind);
			const units = kind === "five" ? 5 : 3;
			await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
			const jobs = await Promise.all(
				Array.from({ length: units + 1 }, () =>
					jobFixture(f.ownerId, "RESERVED", "nano-banana-3-8k", {
						policy: IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
					}),
				),
			);
			const results = await Promise.allSettled(
				jobs.map((jobId) =>
					sqlTransaction((tx) =>
						reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
					),
				),
			);
			expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(units);
			expect(
				(results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason
					.message,
			).toBe("IMAGE_PASS_INSUFFICIENT");
			expect(
				await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
			).toMatchObject({
				available: 0,
				reserved: units,
				consumed: 0,
				revoked: 0,
			});
			const credits = await pool!.query(
				`SELECT count(*) FROM credit_reservation WHERE "jobId"=ANY($1::text[])`,
				[jobs],
			);
			expect(credits.rows[0].count).toBe(0n);
		},
	);
	it("returns the same reservation on job replay and releases a known failure once", async () => {
		const f = await paymentFixture();
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		const jobId = await jobFixture(f.ownerId);
		const first = await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
		);
		expect(
			(
				await sqlTransaction((tx) =>
					reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
				)
			).id,
		).toBe(first.id);
		await pool!.query(`UPDATE generation_job SET status='FINALIZING' WHERE id=$1`, [jobId]);
		expect(
			await sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: false },
					tx,
				),
			),
		).toEqual({ status: "RELEASED", replayed: false });
		expect(
			await sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: false },
					tx,
				),
			),
		).toEqual({ status: "RELEASED", replayed: true });
		expect(
			(await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx))).available,
		).toBe(3);
	});
	it("holds an uncertain outcome and cannot spend another owner's unit", async () => {
		const f = await paymentFixture();
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		const jobId = await jobFixture(f.ownerId);
		await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
		);
		await expect(
			sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: false },
					tx,
				),
			),
		).rejects.toThrow("IMAGE_PASS_OUTCOME_UNCERTAIN");
		await expect(
			sqlTransaction((tx) =>
				reserveImagePassForJobInTransaction({ ownerId: "foreign-owner", jobId }, tx),
			),
		).rejects.toThrow("IMAGE_PASS_OWNER_INVALID");
		expect(
			(await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx))).reserved,
		).toBe(1);
	});
	it("revokes available refunded units and never releases the in-flight unit back to spendable", async () => {
		const f = await paymentFixture();
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		const jobId = await jobFixture(f.ownerId);
		await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
		);
		const refund = {
			provider: "paypal" as const,
			providerPaymentId: f.providerPaymentId,
			providerAdjustmentId: "refund-" + crypto.randomUUID(),
			amountMicros: 1_000_000n,
			currency: "USD",
			occurredAt: new Date(),
			kind: "REFUND" as const,
		};
		expect(
			await sqlTransaction((tx) => revokeImagePassPurchaseInTransaction(refund, tx)),
		).toMatchObject({
			replayed: false,
		});
		expect(
			await sqlTransaction((tx) => revokeImagePassPurchaseInTransaction(refund, tx)),
		).toMatchObject({
			replayed: true,
		});
		expect(
			await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
		).toMatchObject({
			available: 0,
			reserved: 1,
			consumed: 0,
			revoked: 2,
		});
		await pool!.query(`UPDATE generation_job SET status='FINALIZING' WHERE id=$1`, [jobId]);
		await sqlTransaction((tx) =>
			finalizeImagePassReservationInTransaction(
				{ ownerId: f.ownerId, jobId, hasUsableOutput: false },
				tx,
			),
		);
		expect(
			await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
		).toMatchObject({
			available: 0,
			reserved: 0,
			consumed: 0,
			revoked: 3,
		});
	});
	it("consumes exactly one real READY owned output once, leaving ordinary credit tables untouched", async () => {
		const f = await paymentFixture(undefined, "five");
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		const jobId = await jobFixture(f.ownerId);
		await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
		);
		await readyOutput(jobId, f.ownerId);
		await pool!.query(`UPDATE generation_job SET status='FINALIZING' WHERE id=$1`, [jobId]);
		expect(
			await sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: true },
					tx,
				),
			),
		).toEqual({ status: "SETTLED", replayed: false });
		expect(
			await sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: true },
					tx,
				),
			),
		).toEqual({ status: "SETTLED", replayed: true });
		expect(
			await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
		).toMatchObject({
			available: 4,
			reserved: 0,
			consumed: 1,
			revoked: 0,
		});
		const ledger = await pool!.query(
			`SELECT count(*) FROM image_pass_ledger_entry WHERE "jobId"=$1 AND operation='CONSUME'`,
			[jobId],
		);
		expect(ledger.rows[0].count).toBe(1n);
		const credit = await pool!.query(`SELECT count(*) FROM credit_reservation WHERE "jobId"=$1`, [
			jobId,
		]);
		expect(credit.rows[0].count).toBe(0n);
	});
	it("consumes the held unit on a real late success after a refund freezes the grant", async () => {
		const f = await paymentFixture();
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		const jobId = await jobFixture(f.ownerId);
		await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
		);
		await sqlTransaction((tx) =>
			revokeImagePassPurchaseInTransaction(
				{
					provider: "paypal",
					providerPaymentId: f.providerPaymentId,
					providerAdjustmentId: "dispute-" + crypto.randomUUID(),
					amountMicros: 1_000_000n,
					currency: "USD",
					occurredAt: new Date(),
					kind: "DISPUTE",
				},
				tx,
			),
		);
		await readyOutput(jobId, f.ownerId);
		await pool!.query(`UPDATE generation_job SET status='FINALIZING' WHERE id=$1`, [jobId]);
		await sqlTransaction((tx) =>
			finalizeImagePassReservationInTransaction(
				{ ownerId: f.ownerId, jobId, hasUsableOutput: true },
				tx,
			),
		);
		expect(
			await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
		).toMatchObject({
			available: 0,
			reserved: 0,
			consumed: 1,
			revoked: 2,
		});
	});
	it("cannot consume a foreign owner's READY output or a multi-image result", async () => {
		const f = await paymentFixture();
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		const jobId = await jobFixture(f.ownerId);
		await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
		);
		await readyOutput(jobId, "foreign-owner");
		await pool!.query(`UPDATE generation_job SET status='FINALIZING' WHERE id=$1`, [jobId]);
		await expect(
			sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: true },
					tx,
				),
			),
		).rejects.toThrow("IMAGE_PASS_OUTPUT_NOT_USABLE");
		await expect(
			sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: false },
					tx,
				),
			),
		).rejects.toThrow("IMAGE_PASS_OUTCOME_UNCERTAIN");
		await readyOutput(jobId, f.ownerId);
		await expect(
			sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: true },
					tx,
				),
			),
		).rejects.toThrow("IMAGE_PASS_OUTPUT_COUNT_INVALID");
		expect(
			(await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx))).reserved,
		).toBe(1);
	});
	it("rejects expired approval and prevents mutation of the immutable pass ledger", async () => {
		const f = await paymentFixture();
		await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
		const jobId = await jobFixture(f.ownerId);
		await sqlTransaction((tx) =>
			reserveImagePassForJobInTransaction({ ownerId: f.ownerId, jobId }, tx),
		);
		// Create and expire this approval against the database clock, not a Windows/WSL offset.
		const expiry = (
			await pool!.query<{ validUntil: Date }>(
				`SELECT clock_timestamp() + interval '2 seconds' AS "validUntil"`,
			)
		).rows[0]!.validUntil;
		await readyOutput(jobId, f.ownerId, expiry);
		await pool!.query(`UPDATE generation_job SET status='FINALIZING' WHERE id=$1`, [jobId]);
		await vi.waitFor(
			async () => {
				const row = (await pool!.query(`SELECT clock_timestamp() > $1 AS expired`, [expiry]))
					.rows[0];
				expect(row.expired).toBe(true);
			},
			{ timeout: 5_000, interval: 50 },
		);
		await expect(
			sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: true },
					tx,
				),
			),
		).rejects.toThrow("IMAGE_PASS_OUTPUT_NOT_USABLE");
		await expect(
			sqlTransaction((tx) =>
				finalizeImagePassReservationInTransaction(
					{ ownerId: f.ownerId, jobId, hasUsableOutput: false },
					tx,
				),
			),
		).rejects.toThrow("IMAGE_PASS_OUTCOME_UNCERTAIN");
		await expect(
			pool!.query(`UPDATE image_pass_ledger_entry SET operation='RELEASE' WHERE "jobId"=$1`, [
				jobId,
			]),
		).rejects.toThrow("IMAGE_PASS_LEDGER_IMMUTABLE");
	});
	it.each([
		{ offer: "legacy" as const, paid: false, premium: false, usage: 0n, debt: 0n, admitted: true },
		{
			offer: "legacy" as const,
			paid: false,
			premium: false,
			usage: 3n * 1024n * 1024n * 1024n,
			debt: 0n,
			admitted: false,
		},
		{ offer: "legacy" as const, paid: false, premium: true, usage: 0n, debt: 0n, admitted: false },
		{
			offer: "legacy" as const,
			paid: false,
			premium: true,
			usage: 3n * 1024n * 1024n * 1024n,
			debt: 0n,
			admitted: false,
		},
		{
			offer: "legacy" as const,
			paid: true,
			premium: true,
			usage: 3n * 1024n * 1024n * 1024n,
			debt: 0n,
			admitted: true,
		},
		{ offer: "three" as const, paid: false, premium: true, usage: 0n, debt: 0n, admitted: true },
		{
			offer: "three" as const,
			paid: false,
			premium: true,
			usage: 3n * 1024n * 1024n * 1024n,
			debt: 0n,
			admitted: false,
		},
		{ offer: "three" as const, paid: false, premium: true, usage: 0n, debt: 1n, admitted: false },
	])(
		"retains funding, debt and storage policy for $offer passes: paid=$paid premium=$premium debt=$debt admitted=$admitted",
		async ({ offer, paid, premium, usage, debt, admitted }) => {
			const f = await paymentFixture(undefined, offer);
			await sqlTransaction((tx) => fulfillImagePassPurchaseInTransaction(f, tx));
			if (paid) await paidSubscriptionFixture(f.ownerId);
			if (debt)
				await pool!.query(
					`INSERT INTO credit_account (id,"ownerType","ownerId","creditDebt","updatedAt") VALUES ($1,'USER',$2,$3,now())`,
					["debt-account-" + crypto.randomUUID(), f.ownerId, debt],
				);
			if (usage)
				await pool!.query(
					`INSERT INTO storage_usage_reservation (id,"ownerType","ownerId",bytes,status,"referenceKey","expiresAt") VALUES ($1,'USER',$2,$3,'COMMITTED',$1,now()+interval '1 day')`,
					["storage-" + crypto.randomUUID(), f.ownerId, usage],
				);
			const productKey = premium ? "image-nano-banana-pro" : "image-nano-banana-2-lite";
			const skuKey = premium ? "nano-banana-pro-4k" : "nano-banana-2-lite-1k";
			const credits = premium ? 25 : 5;
			const pricingSnapshot = {
				fundingSource: "IMAGE_PASS",
				skuKey,
				credits,
				settlementPolicy: {
					unitCredits: String(credits),
					requestedOutputCount: 1,
					maxCharge: String(credits),
				},
			};
			const quote = {
				id: "admission-" + crypto.randomUUID(),
				ownerType: "USER" as const,
				ownerId: f.ownerId,
				submittedByUserId: f.ownerId,
				productKey,
				catalogVersion: "2026-09-14.1",
				pricingVersion: "2026-09-13.2",
				credits: BigInt(credits),
				costMicros: premium ? 120000n : 20000n,
				inputSnapshot: {
					kind: "text-to-image",
					prompt: "A vase",
					skuKey,
					aspectRatio: "1:1",
				},
				pricingSnapshot,
				expiresAt: new Date(Date.now() + 60_000),
			};
			await pool!.query(
				`INSERT INTO generation_quote (id,"ownerType","ownerId","submittedByUserId","productKey","catalogVersion","pricingVersion",credits,"costMicros","inputSnapshot","pricingSnapshot","expiresAt","moderationDecision","moderationProvider","moderationRuleVersion","moderationReasonCode","inputFingerprint") VALUES ($1,'USER',$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ALLOW','waffo','test-rule','NO_POLICY_MATCH',$11)`,
				[
					quote.id,
					quote.ownerId,
					quote.productKey,
					quote.catalogVersion,
					quote.pricingVersion,
					quote.credits,
					quote.costMicros,
					JSON.stringify(quote.inputSnapshot),
					JSON.stringify(quote.pricingSnapshot),
					quote.expiresAt,
					fingerprintGenerationQuoteSecurityPayload(quote),
				],
			);
			const isolation: string[] = [];
			const result = createGenerationJobTransaction(
				{
					ownerType: "USER",
					ownerId: f.ownerId,
					submittedByUserId: f.ownerId,
					quoteId: quote.id,
					idempotencyKey: "request-" + crypto.randomUUID(),
					inputAssetIds: [],
					expectedModerationRuleVersion: "test-rule",
					expectedModerationProvider: "waffo",
					maximumStorageBytes: 2n * 1024n * 1024n * 1024n,
					validateCurrentEligibility: true,
				},
				{
					$transaction: (
						operation: (tx: unknown) => Promise<unknown>,
						options?: { isolationLevel?: string },
					) =>
						sqlTransaction(async (tx) => {
							const [state] =
								await tx.$queryRaw`SELECT current_setting('transaction_isolation') AS level`;
							isolation.push(state.level);
							return operation(tx);
						}, options),
				} as never,
			);
			if (!admitted) {
				await expect(result).rejects.toThrow(
					premium && !paid && offer === "legacy"
						? "IMAGE_PASS_INSUFFICIENT"
						: debt
							? "CREDIT_DEBT_OUTSTANDING"
							: "STORAGE_QUOTA_EXCEEDED",
				);
				expect(
					await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
				).toMatchObject({ available: 3, reserved: 0, consumed: 0, revoked: 0 });
				return;
			}
			const created = await result;
			expect(created.job.creditsReserved).toBe(0n);
			expect(isolation).toEqual(["read committed", "serializable"]);
			const stored = (
				await pool!.query(`SELECT "pricingSnapshot" FROM generation_job WHERE id=$1`, [
					created.job.id,
				])
			).rows[0];
			expect(stored.pricingSnapshot).toEqual({
				...pricingSnapshot,
				aggregateStoragePolicy: {
					schemaVersion: 1,
					maximumBytes: paid ? null : (2n * 1024n * 1024n * 1024n).toString(),
				},
			});
			expect(
				(
					await pool!.query(`SELECT "pricingSnapshot" FROM generation_quote WHERE id=$1`, [
						quote.id,
					])
				).rows[0].pricingSnapshot,
			).toEqual(pricingSnapshot);
			expect(
				(
					await pool!.query(
						`SELECT count(*)::int AS n FROM credit_account WHERE "ownerType"='USER' AND "ownerId"=$1`,
						[f.ownerId],
					)
				).rows[0].n,
			).toBe(0);
			expect(
				await sqlTransaction((tx) => getImagePassBalance({ ownerId: f.ownerId }, tx)),
			).toMatchObject({
				available: 2,
				reserved: 1,
				consumed: 0,
				revoked: 0,
			});
		},
	);
});
