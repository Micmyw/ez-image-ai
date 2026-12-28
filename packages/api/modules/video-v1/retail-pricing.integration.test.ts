import { call } from "@orpc/server";
import { PrismaPg } from "@prisma/adapter-pg";
import {
	FRONT_ROW_CONTRACT_VERSION,
	FRONT_ROW_SELECTION,
	frontRowPrompt,
} from "@repo/config/front-row";
import { HUNGRY_CAT_SELECTION, HUNGRY_CAT_TITLE } from "@repo/config/hungry-cat";
import { HUNGRY_CAT_CONTRACT, HUNGRY_CAT_PROMPT } from "@repo/config/hungry-cat.server";
import {
	VIDEO_EFFECT_RETAIL_PRICE_VERSION,
	HOTEL_LOBBY_LONG_TEMPLATE_VERSION,
	RAINDANCE_LONG_TEMPLATE_VERSION,
} from "@repo/config/video-effects";
import {
	HOTEL_LOBBY_PRICE_VERSION,
	HOTEL_LOBBY_TEMPLATE_VERSION,
	RAINDANCE_TEMPLATE_VERSION,
	HOTEL_LOBBY_SAFETY_POLICY_VERSION,
} from "@repo/config/video-effects.server";
import {
	HAPPYWAN_MODEL_CONTRACT_VERSION,
	SEEDANCE_26_VIDEO_KEY,
	SEEDANCE_26_MODEL_CONTRACT_VERSION,
	HAPPYWAN_VIDEO_KEYS,
	MAGI_MODEL_CONTRACT_VERSION,
	MAGI_VIDEO_KEY,
	VIDEO_MODEL_CATALOG_VERSION,
} from "@repo/config/video-models";
import {
	HAPPYWAN_SUPPLIER_PRICE_VERSION,
	SEEDANCE_26_SUPPLIER_PRICE_VERSION,
	MAGI_RETAIL_PRICE_VERSION,
	MAGI_SUPPLIER_PRICE_VERSION,
	VIDEO_RETAIL_PRICE_VERSION,
	VIDEO_SUPPLIER_PRICE_VERSION,
} from "@repo/config/video-pricing.server";
import {
	createCreditGrant,
	releaseCredits,
	fingerprintGenerationQuoteSecurityPayload,
} from "@repo/database";
import { runWithDatabaseClient } from "@repo/database/client";
import { PrismaClient } from "@repo/database/generated-client";
import { resolveVideoRetailEligibility } from "@repo/database/video-retail-eligibility";
import { createVideoTemplateJobRecord } from "@repo/database/video-template";
import { createVideoJobRecord } from "@repo/database/video-v1";
import { requireVideoAdmission } from "@repo/jobs/video-v1/admission";
import { requireVideoTemplateAdmission } from "@repo/jobs/video-v1/template-admission";
import { applyStripeBillingFact } from "@repo/payments";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isExplicitVideoVerificationTarget } from "../../../../tests/load/video-verification-target";

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/jobs/video-v1/workflow-binding", () => ({
	getVideoWorkflowBinding: () => undefined,
	getVideoWorkflowReadinessBindings: () => ({
		workflow: true,
		r2: true,
		hyperdrive: true,
		uploadCors: true,
	}),
}));
import { auth } from "@repo/auth";

import { adminMediaHealth } from "../media/procedures/admin-diagnostics";
import {
	setMediaRuntimeOverride,
	rollbackMediaRuntimeOverride,
} from "../media/procedures/admin-operations";
import { videoEffectsRouter } from "../video-effects/router";
import { videoV1Router } from "./router";

// Entirely synthetic billing, provider and safety evidence; no external requests.
const environment = {
	VIDEO_V1_ENABLED: "true",
	VIDEO_V1_ACCESS: "authenticated",
	MEDIA_GENERATION_ENABLED: "true",
	KIE_API_KEY: "fixture-only",
	KIE_WEBHOOK_SECRET: "fixture-only",
	NEXT_PUBLIC_SAAS_URL: "https://video.example.test",
	VIDEO_V1_CALLBACK_BASE_URL: "https://video.example.test",
	VIDEO_V1_MODERATION_CALLBACK_CONFIGURED: "true",
	VIDEO_V1_MODERATION_WEBHOOK_SECRET: "casec_fixture-only",
	VIDEO_MODEL_CONTRACT_VERSION: VIDEO_MODEL_CATALOG_VERSION,
	VIDEO_V1_TEXT_SAFETY_ADAPTER: "waffo",
	VIDEO_V1_VIDEO_SAFETY_ADAPTER: "seeapi",
	VIDEO_V1_IMAGE_SAFETY_ADAPTER: "seeapi",
	VIDEO_COST_VISUAL_POLICY_VERSION: "seeapi-video-policy-2026-10-04.1",
	VIDEO_COST_TEXT_RULE_VERSION: "waffo-prompt-safety-2026-10-04.1",
	SEEAPI_API_KEY: "fixture-only",
	SEEAPI_WEBHOOK_SIGNING_KEYS: JSON.stringify({
		whkey_test: "whsec_local_test_signing_secret_20261004",
	}),
	VIDEO_SEEAPI_CALLBACK_SECRET: "local-video-seeapi-callback-secret-20261004",
	WAFFO_MERCHANT_ID: "fixture-only",
	WAFFO_PRIVATE_KEY: "fixture-only",
	VIDEO_V1_PROVIDER_CONCURRENCY: "5",
	VIDEO_V1_OUTPUT_ALLOWED_HOSTS: "cdn.example.test",
	VIDEO_PRICE_ACCEPTED_VERSION: VIDEO_SUPPLIER_PRICE_VERSION,
	VIDEO_RETAIL_PRICE_ACCEPTED_VERSION: VIDEO_RETAIL_PRICE_VERSION,
	VIDEO_PRICE_BASIS: "HISTORICAL_RETAIL_TEST_BUDGET_ONLY",
	VIDEO_PRICE_VALID_UNTIL: "none",
	VIDEO_COST_MODERATION_BASE_MICROS: "5100",
	VIDEO_COST_MODERATION_PER_SECOND_MICROS: "200",
	VIDEO_COST_RUNTIME_MICROS: "100000",
	VIDEO_COST_STORAGE_MICROS: "10000",
	VIDEO_COST_PAYMENT_FIXED_MICROS: "0",
	VIDEO_COST_PAYMENT_FEE_BPS: "654",
	VIDEO_COST_NONBILLABLE_FAILURE_BPS: "1000",
};
const request = {
	productKey: "video-seedance-2-mini",
	mode: "text-to-video" as const,
	prompt: "A sailboat crosses a calm lake",
	duration: 5,
	resolution: "720p",
	aspectRatio: "16:9",
	sound: false,
};
const ctx = { context: { headers: new Headers() } };
const bindings = { workflow: true, r2: true, hyperdrive: true, uploadCors: true };
let client: PrismaClient;
let ownerId: string;
let accountId: string;
let subscriptionId: string;
let planId: string;
let periodId: string;
const periodEnd = () => new Date(Date.now() + 86_400_000);
function signIn(id: string, role = "user") {
	vi.mocked(auth.api.getSession).mockResolvedValue({
		user: { id, role, isAnonymous: false },
		session: { id: "test-session" },
	} as never);
}
beforeAll(async () => {
	const url = process.env.TEST_DATABASE_URL;
	if (!url || !isExplicitVideoVerificationTarget(new URL(url)))
		throw new Error("ISOLATED_VIDEO_TEST_DATABASE_REQUIRED");
	client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
});
beforeEach(async () => {
	for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
	ownerId = `retail-pricing-test-${crypto.randomUUID()}`;
	signIn(ownerId);
	const account = await client.creditAccount.create({ data: { ownerType: "USER", ownerId } });
	accountId = account.id;
	const id = crypto.randomUUID();
	const plan = await client.billingPlan.create({
		data: {
			provider: "paypal",
			providerPriceId: id,
			name: "Creator annual fixture",
			creditsPerPeriod: 1000n,
			priceMicros: 300_000_000n,
			currency: "USD",
			metadata: { planId: "creator", interval: "year" },
		},
	});
	planId = plan.id;
	const subscription = await client.subscription.create({
		data: {
			ownerType: "USER",
			ownerId,
			provider: "paypal",
			providerSubscriptionId: id,
			planId,
			status: "ACTIVE",
			currentPeriodStart: new Date(Date.now() - 1000),
			currentPeriodEnd: periodEnd(),
		},
	});
	subscriptionId = subscription.id;
	const referenceKey = `paypal-payment:${id}:period:0:grant`;
	const period = await client.billingPeriod.create({
		data: {
			subscriptionId,
			startsAt: new Date(Date.now() - 1000),
			endsAt: periodEnd(),
			status: "ACTIVE",
			creditAmount: 1000n,
			grantReferenceKey: referenceKey,
			providerInvoiceId: id,
			providerInvoicePaymentId: `paypal:${id}`,
			paidAmount: 300_000_000n,
			refundedAmount: 0n,
		},
	});
	periodId = period.id;
	await createCreditGrant({ accountId, amount: 1000n, referenceKey }, client);
});
afterEach(async () => {
	for (const reservation of await client.creditReservation.findMany({
		where: { accountId, status: "ACTIVE" },
	}))
		await releaseCredits(
			{
				reservationId: reservation.id,
				amount: reservation.amount,
				referenceKey: `cleanup:${reservation.id}`,
			},
			client,
		);
	await client.videoExecution.updateMany({
		where: { job: { ownerId } },
		data: { stage: "FAILED" },
	});
	await client.generationJob.updateMany({
		where: { ownerId },
		data: { status: "FAILED", terminalAt: new Date() },
	});
	vi.unstubAllEnvs();
});
afterAll(async () => {
	await client?.$disconnect();
});
const scoped = <T>(action: () => Promise<T>) => runWithDatabaseClient(client, action);
function magiRequest() {
	vi.stubEnv("SAND_PRICE_ACCEPTED_VERSION", MAGI_SUPPLIER_PRICE_VERSION);
	vi.stubEnv("SAND_PRICE_BASIS", "TEST_ONLY");
	vi.stubEnv("SAND_API_KEY", "fixture-only");
	vi.stubEnv("SAND_MODEL_CONTRACT_VERSION", MAGI_MODEL_CONTRACT_VERSION);
	vi.stubEnv("SAND_OUTPUT_ALLOWED_HOSTS", "output.example.test");
	vi.stubEnv("VIDEO_RETAIL_PRICE_ACCEPTED_VERSION", undefined);
	return { ...request, productKey: MAGI_VIDEO_KEY, duration: 30, resolution: "1080p", sound: true };
}
const quote = () => scoped(() => call(videoV1Router.quote, request, ctx));
async function create(quoteId: string, idempotencyKey = crypto.randomUUID()) {
	return scoped(() => call(videoV1Router.jobs.create, { request, quoteId, idempotencyKey }, ctx));
}

async function addPaidPackBalance() {
	const id = crypto.randomUUID();
	const grantReferenceKey = `credit-pack:${id}:grant:v1`;
	const plan = await client.billingPlan.create({
		data: {
			provider: "paypal",
			providerPriceId: id,
			name: "ISOLATED_PAID_PACK_FIXTURE",
			productKind: "CREDIT_PACK",
			creditsPerPeriod: 1000n,
			priceMicros: 100_000_000n,
			currency: "USD",
			metadata: {},
		},
	});
	const intent = await client.paymentCheckoutIntent.create({
		data: {
			provider: "paypal",
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			productKind: "CREDIT_PACK",
			billingPlanId: plan.id,
			planKey: id,
			interval: "one-time",
			idempotencyKey: id,
			status: "COMPLETED",
			creditPackCatalogVersion: "isolated-fixture",
			creditPackPricingVersion: "isolated-fixture",
			creditPackSubscriberEligibilityVersion: "isolated-fixture",
			creditPackBaseCredits: 1000n,
			creditPackBonusCredits: 0n,
			creditPackTotalCredits: 1000n,
			creditPackExpiryMonths: 6,
			creditPackSubscriberBonusEligible: false,
			creditPackEligibilityEvaluatedAt: new Date(),
		},
	});
	await client.creditPackFulfillment.create({
		data: {
			id,
			checkoutIntentId: intent.id,
			billingPlanId: plan.id,
			ownerType: "USER",
			ownerId,
			provider: "paypal",
			providerOrderId: id,
			providerPaymentId: id,
			paidAmountMicros: 100_000_000n,
			currency: "USD",
			baseCredits: 1000n,
			bonusCredits: 0n,
			grantedCredits: 1000n,
			grantReferenceKey,
			paidAt: new Date(),
			expiresAt: periodEnd(),
		},
	});
	await createCreditGrant(
		{ accountId, amount: 1000n, referenceKey: grantReferenceKey, expiresAt: periodEnd() },
		client,
	);
	return grantReferenceKey;
}

async function pauseGeneration(
	scope: "GLOBAL" | "VIDEO" | "VIDEO_ACCESS" | "MODEL",
	productKey?: string,
) {
	signIn(ownerId, "admin");
	const stop = await scoped(() =>
		call(
			setMediaRuntimeOverride,
			{
				scope,
				productKey,
				enabled: false,
				reason: "Pause for isolated admission check",
				idempotencyKey: crypto.randomUUID(),
			},
			ctx,
		),
	);
	signIn(ownerId);
	return async () => {
		signIn(ownerId, "admin");
		await scoped(() =>
			call(
				rollbackMediaRuntimeOverride,
				{
					overrideId: stop.id,
					reason: "Restore isolated admission settings",
					idempotencyKey: crypto.randomUUID(),
				},
				ctx,
			),
		);
		signIn(ownerId);
	};
}

describe("ordinary and annual video pricing through protected RPC and PostgreSQL", () => {
	it.each([
		["768p", "181", "132"],
		["2k", "511", "293"],
	] as const)(
		"hungry cat %s freezes the preset server-side and reserves the confirmed rate once",
		async (resolution, standard, annual) => {
			const photo = await client.mediaAsset.create({
				data: {
					ownerId,
					ownerType: "USER",
					kind: "INPUT",
					status: "VERIFYING",
					verificationEngine: "video-workflow-v1",
					objectKey: "test/cat/" + crypto.randomUUID() + ".png",
					mimeType: "image/png",
					width: 1024,
					height: 768,
					byteSize: 125000n,
					checksum: "a".repeat(64),
					storageEtag: "cat-photo",
					finalizedAt: new Date(),
				},
			});
			const selection = {
				...HUNGRY_CAT_SELECTION,
				resolution,
				inputAssetId: photo.id,
				prompt: HUNGRY_CAT_TITLE,
			};
			const input = {
				request: selection,
				idempotencyKey: crypto.randomUUID(),
				expectedCredits: standard,
				expectedPricing: null,
			};
			const submit = () => scoped(() => call(videoV1Router.jobs.submit, input, ctx));
			await expect(
				scoped(() =>
					call(
						videoV1Router.jobs.submit,
						{ ...input, request: { ...selection, prompt: "replace the script" } },
						ctx,
					),
				),
			).rejects.toThrow("VIDEO_MODEL_SELECTION_UNSUPPORTED");
			await expect(
				scoped(() => call(videoV1Router.quote, { ...selection, inputAssetId: "other-photo" }, ctx)),
			).rejects.toThrow("VIDEO_INPUT_NOT_AVAILABLE");
			const current = await scoped(() => call(videoV1Router.quote, selection, ctx));
			expect(current).toMatchObject({
				credits: annual,
				pricing: { audience: "annual", standardCredits: standard, annualCredits: annual },
			});
			const changed = await submit();
			expect(changed).toMatchObject({ kind: "quote_only", quote: { credits: annual } });
			if (changed.kind !== "quote_only") throw new Error("Expected price confirmation");
			const confirm = {
				request: selection,
				quoteId: changed.quote.quoteId,
				idempotencyKey: crypto.randomUUID(),
			};
			await expect(
				scoped(() =>
					call(
						videoV1Router.jobs.create,
						{
							...confirm,
							request: { ...selection, resolution: resolution === "2k" ? "768p" : "2k" },
						},
						ctx,
					),
				),
			).rejects.toThrow();
			expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
			const fresh = {
				...input,
				idempotencyKey: crypto.randomUUID(),
				expectedCredits: annual,
				expectedPricing: current.pricing!,
			};
			const create = async () => {
				if (resolution === "2k") return scoped(() => call(videoV1Router.jobs.create, confirm, ctx));
				const result = await scoped(() => call(videoV1Router.jobs.submit, fresh, ctx));
				if (result.kind !== "created") throw new Error("Expected atomic job");
				return result.state;
			};
			const job = await create();
			expect(await create()).toMatchObject({ jobId: job.jobId, credits: annual });
			const row = await client.generationJob.findUniqueOrThrow({
				where: { id: job.jobId },
				include: { videoExecution: true },
			});
			expect(row).toMatchObject({
				productKey: selection.productKey,
				creditsReserved: BigInt(annual),
				executionEngine: "video-workflow-v1",
				inputSnapshot: {
					...selection,
					prompt: HUNGRY_CAT_PROMPT,
					modelContractVersion: HUNGRY_CAT_CONTRACT,
					inputIdentity: {
						assetId: photo.id,
						objectKey: photo.objectKey,
						checksum: photo.checksum,
					},
					audioSafetyPolicy: { mode: "not_requested" },
				},
				pricingSnapshot: { pricingDetails: { funding: { mode: "shared-media-credits-v1" } } },
			});
			expect(row.videoExecution).not.toBeNull();
			expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(
				1,
			);
		},
	);
	it.each(["original-v1", "couture-v1"] as const)(
		"front row %s binds a single sealed portrait and freezes one shared-credit reservation",
		async (frontRow) => {
			vi.stubEnv("HAPPYWAN_PRICE_ACCEPTED_VERSION", HAPPYWAN_SUPPLIER_PRICE_VERSION);
			const portrait = await client.mediaAsset.create({
				data: {
					ownerId,
					ownerType: "USER",
					kind: "INPUT",
					status: "VERIFYING",
					verificationEngine: "video-workflow-v1",
					// Upload completion normalizes any WebP into this private PNG first.
					objectKey: "test/front-row/" + crypto.randomUUID() + ".video-input.png",
					mimeType: "image/png",
					width: 648,
					height: 1152,
					byteSize: 150000n,
					checksum: "a".repeat(64),
					storageEtag: "front-row-etag",
					finalizedAt: new Date(),
				},
			});
			const sound = frontRow === "original-v1";
			const ordinary = {
				...FRONT_ROW_SELECTION,
				sound,
				prompt: frontRowPrompt(frontRow, sound),
				inputAssetId: portrait.id,
			};
			const selection = { ...ordinary, frontRow };
			const input = {
				request: selection,
				expectedCredits: "1",
				expectedPricing: null,
				idempotencyKey: crypto.randomUUID(),
			};
			const result = await scoped(() => call(videoV1Router.jobs.submit, input, ctx));
			if (result.kind !== "quote_only") throw new Error("Expected new price review");
			const quote = result.quote;
			const normal = await scoped(() => call(videoV1Router.quote, ordinary, ctx));
			expect(quote.credits).toBe(normal.credits);
			const confirm = {
				request: selection,
				quoteId: quote.quoteId,
				idempotencyKey: crypto.randomUUID(),
			};
			await expect(
				scoped(() => call(videoV1Router.jobs.create, { ...confirm, request: ordinary }, ctx)),
			).rejects.toThrow();
			expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
			const createJob = () => scoped(() => call(videoV1Router.jobs.create, confirm, ctx));
			const job = await createJob();
			expect(await createJob()).toMatchObject({ jobId: job.jobId, credits: quote.credits });
			await expect(
				scoped(() => call(videoV1Router.jobs.create, { ...confirm, request: ordinary }, ctx)),
			).rejects.toThrow();
			const saved = await client.generationJob.findUniqueOrThrow({
				where: { id: job.jobId },
				include: { videoExecution: true },
			});
			expect(saved).toMatchObject({
				productKey: "video-happywan",
				creditsReserved: BigInt(quote.credits),
				executionEngine: "video-workflow-v1",
				inputSnapshot: {
					...selection,
					modelContractVersion: FRONT_ROW_CONTRACT_VERSION,
					inputIdentity: {
						assetId: portrait.id,
						objectKey: portrait.objectKey,
						checksum: portrait.checksum,
					},
					audioSafetyPolicy: { mode: "not_requested" },
				},
				pricingSnapshot: { pricingDetails: { funding: { mode: "shared-media-credits-v1" } } },
			});
			expect(saved.videoExecution).not.toBeNull();
			expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(
				1,
			);
		},
	);
	it.each(["GLOBAL", "VIDEO", "VIDEO_ACCESS"] as const)(
		"enforces %s for new requests and rechecks a quote without holding credits",
		async (scope) => {
			const quoted = await quote();
			const resume = await pauseGeneration(scope);
			try {
				const catalog = await scoped(() => call(videoV1Router.catalog, undefined, ctx));
				expect(catalog.available).toBe(false);
				await expect(quote()).rejects.toThrow("VIDEO_DISABLED");
				await expect(create(quoted.quoteId)).rejects.toThrow("VIDEO_DISABLED");
				signIn(ownerId, "admin");
				const health = await scoped(() => call(adminMediaHealth, undefined, ctx));
				expect(health.switchLimits).toMatchObject({
					generation: true,
					video: true,
					customers: true,
				});
				expect(health.overrides).toContainEqual(
					expect.objectContaining({
						scope: scope === "GLOBAL" ? "GENERATION" : scope,
						enabled: false,
						productKey: null,
					}),
				);
				if (scope === "VIDEO_ACCESS") {
					await expect(quote()).resolves.toHaveProperty("quoteId");
				} else {
					await expect(quote()).rejects.toThrow("VIDEO_DISABLED");
				}
				expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
			} finally {
				await resume();
			}
			await expect(quote()).resolves.toHaveProperty("quoteId");
		},
	);
	it("honors a Seedance 2.6 model stop after quoting without reserving credits or hiding 2.5", async () => {
		vi.stubEnv("SEEDANCE_26_PRICE_ACCEPTED_VERSION", SEEDANCE_26_SUPPLIER_PRICE_VERSION);
		const selection = { ...request, productKey: SEEDANCE_26_VIDEO_KEY };
		const quoted = await scoped(() => call(videoV1Router.quote, selection, ctx));
		const resume = await pauseGeneration("MODEL", SEEDANCE_26_VIDEO_KEY);
		try {
			const catalog = await scoped(() => call(videoV1Router.catalog, undefined, ctx));
			expect(
				catalog.models.find((item) => item.productKey === SEEDANCE_26_VIDEO_KEY)?.available,
			).toBe(false);
			expect(
				catalog.models.find((item) => item.productKey === "video-seedance-2-5")?.available,
			).toBe(true);
			await expect(
				scoped(() =>
					call(
						videoV1Router.jobs.create,
						{
							request: selection,
							quoteId: quoted.quoteId,
							idempotencyKey: crypto.randomUUID(),
						},
						ctx,
					),
				),
			).rejects.toThrow("VIDEO_DISABLED");
			expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
		} finally {
			await resume();
		}
	});
	it.each([...HAPPYWAN_VIDEO_KEYS, SEEDANCE_26_VIDEO_KEY])(
		"quotes and reserves %s once, retaining its receipt after closing the tariff",
		async (productKey) => {
			const seedance = productKey === SEEDANCE_26_VIDEO_KEY;
			const tariff = seedance
				? "SEEDANCE_26_PRICE_ACCEPTED_VERSION"
				: "HAPPYWAN_PRICE_ACCEPTED_VERSION";
			vi.stubEnv(
				tariff,
				seedance ? SEEDANCE_26_SUPPLIER_PRICE_VERSION : HAPPYWAN_SUPPLIER_PRICE_VERSION,
			);
			vi.stubEnv("VIDEO_RETAIL_PRICE_ACCEPTED_VERSION", undefined);
			const selection = { ...request, productKey, sound: true };
			const catalog = await scoped(() => call(videoV1Router.catalog, undefined, ctx));
			const item = catalog.models
				.find((model) => model.productKey === productKey)!
				.options.find(
					(option) =>
						option.mode === selection.mode &&
						option.resolution === selection.resolution &&
						option.duration === selection.duration &&
						option.sound,
				)!;
			expect(item.available).toBe(true);
			expect(item.credits).toBe(seedance ? "221" : productKey === "video-happywan" ? "79" : "104");
			const input = {
				idempotencyKey: crypto.randomUUID(),
				request: selection,
				expectedCredits: "1",
				expectedPricing: null,
			};
			const submit = () => scoped(() => call(videoV1Router.jobs.submit, input, ctx));
			const result = await submit();
			if (result.kind !== "quote_only") throw new Error("Expected an updated quote");
			expect(result.quote).toMatchObject({ credits: item.credits, pricing: item.pricing });
			expect(await submit()).toEqual(result);
			expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
			const confirmation = {
				request: selection,
				quoteId: result.quote.quoteId,
				idempotencyKey: crypto.randomUUID(),
			};
			const confirm = () => scoped(() => call(videoV1Router.jobs.create, confirmation, ctx));
			const job = await confirm();
			const saved = await client.generationJob.findUniqueOrThrow({ where: { id: job.jobId } });
			expect(saved).toMatchObject({
				productKey,
				creditsReserved: BigInt(item.credits!),
				inputSnapshot: {
					productKey,
					modelContractVersion: seedance
						? SEEDANCE_26_MODEL_CONTRACT_VERSION
						: HAPPYWAN_MODEL_CONTRACT_VERSION,
					resolution: "720p",
					duration: 5,
					sound: true,
				},
				pricingSnapshot: {
					providerCostMicros: seedance
						? "1662500"
						: productKey === "video-happywan"
							? "500000"
							: "700000",
					pricingDetails: {
						funding: { mode: "shared-media-credits-v1" },
						paidRevenueQualified: false,
					},
				},
			});
			vi.stubEnv(tariff, undefined);
			expect(await confirm()).toMatchObject({ jobId: job.jobId, credits: item.credits });
			expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(
				1,
			);
		},
	);
	it("requotes an old MAGI-2 annual price without a hold, then reserves 314 once on confirmation", async () => {
		const selection = magiRequest();
		const catalog = await scoped(() => call(videoV1Router.catalog, undefined, ctx));
		const option = catalog.models
			.find((model) => model.productKey === MAGI_VIDEO_KEY)!
			.options.find((item) => item.mode === selection.mode && item.duration === 30 && item.sound)!;
		expect(option).toMatchObject({
			available: true,
			credits: "314",
			pricing: {
				policyVersion: MAGI_RETAIL_PRICE_VERSION,
				audience: "annual",
				standardCredits: "340",
				annualCredits: "314",
				savedCredits: "26",
			},
		});
		const stale = {
			idempotencyKey: crypto.randomUUID(),
			request: selection,
			expectedCredits: "704",
			expectedPricing: {
				policyVersion: VIDEO_RETAIL_PRICE_VERSION,
				audience: "annual" as const,
				standardCredits: "1261",
				annualCredits: "704",
				credits: "704",
				savedCredits: "557",
				annualSavingsCredits: "557",
			},
		};
		const submitStale = () => scoped(() => call(videoV1Router.jobs.submit, stale, ctx));
		const result = await submitStale();
		if (result.kind !== "quote_only") throw new Error("Expected a changed price");
		expect(result.quote.pricing).toEqual(option.pricing);
		expect(result.quote.credits).toBe("314");
		expect(await submitStale()).toEqual(result);
		expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
		expect(await client.generationJob.count({ where: { ownerId } })).toBe(0);
		const confirmation = {
			request: selection,
			quoteId: result.quote.quoteId,
			idempotencyKey: crypto.randomUUID(),
		};
		const confirm = () => scoped(() => call(videoV1Router.jobs.create, confirmation, ctx));
		const job = await confirm();
		expect(job).toMatchObject({ credits: "314", pricing: option.pricing, creditState: "RESERVED" });
		const saved = await client.generationJob.findUniqueOrThrow({ where: { id: job.jobId } });
		expect(saved.creditsReserved).toBe(314n);
		expect(saved.pricingSnapshot).toMatchObject({
			pricingDetails: {
				funding: { mode: "shared-media-credits-v1" },
				paidRevenueQualified: false,
				retail: {
					version: MAGI_RETAIL_PRICE_VERSION,
					eligibility: { ownerId, subscriptionId, audience: "annual" },
					display: option.pricing,
				},
			},
		});
		await client.subscription.update({
			where: { id: subscriptionId },
			data: { status: "EXPIRED" },
		});
		vi.stubEnv("SAND_PRICE_ACCEPTED_VERSION", undefined);
		expect(await confirm()).toMatchObject({
			jobId: job.jobId,
			credits: "314",
			pricing: option.pricing,
		});
		expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(1);
	});
	it("rejects expired MAGI-2 annual eligibility and accepts a fresh 340-credit standard submission only once", async () => {
		const selection = magiRequest();
		const getQuote = () => scoped(() => call(videoV1Router.quote, selection, ctx));
		const annual = await getQuote();
		expect(annual.credits).toBe("314");
		await client.subscription.update({
			where: { id: subscriptionId },
			data: { status: "EXPIRED" },
		});
		await expect(
			scoped(() =>
				call(
					videoV1Router.jobs.create,
					{
						quoteId: annual.quoteId,
						request: selection,
						idempotencyKey: crypto.randomUUID(),
					},
					ctx,
				),
			),
		).rejects.toThrow("PRICE_CHANGED");
		expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
		const standard = await getQuote();
		expect(standard).toMatchObject({
			credits: "340",
			pricing: { audience: "standard", savedCredits: "0" },
		});
		const input = {
			request: selection,
			idempotencyKey: crypto.randomUUID(),
			expectedCredits: standard.credits,
			expectedPricing: standard.pricing!,
		};
		const submit = () => scoped(() => call(videoV1Router.jobs.submit, input, ctx));
		const result = await submit();
		if (result.kind !== "created") throw new Error("Expected a reserved job");
		expect(result.state).toMatchObject({
			credits: "340",
			pricing: standard.pricing,
			creditState: "RESERVED",
		});
		expect(await submit()).toMatchObject({ kind: "created", state: { jobId: result.state.jobId } });
		expect(
			await client.creditAccount.findUniqueOrThrow({ where: { id: accountId } }),
		).toMatchObject({
			spendableCredits: 660n,
			reservedCredits: 340n,
		});
		expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(1);
	});
	it("quotes and creates ordinary video from the same valid gift balance used by images", async () => {
		await client.subscription.update({
			where: { id: subscriptionId },
			data: { status: "EXPIRED" },
		});
		await client.creditLot.updateMany({
			where: { accountId },
			data: { expiresAt: new Date(0) },
		});
		const giftReference = `shared-media-gift:${crypto.randomUUID()}`;
		const gift = await createCreditGrant(
			{ accountId, amount: 200n, referenceKey: giftReference },
			client,
		);
		const quoted = await quote();
		expect(quoted.credits).toBe("96");
		const key = crypto.randomUUID();
		const created = await create(quoted.quoteId, key);
		expect(created.credits).toBe("96");
		const job = await client.generationJob.findUniqueOrThrow({
			where: { id: created.jobId },
			include: { reservation: { include: { allocations: true } } },
		});
		expect(job.pricingSnapshot).toMatchObject({
			credits: "96",
			pricingDetails: {
				funding: { mode: "shared-media-credits-v1" },
				paidRevenueQualified: false,
				retailReference: { basis: "qualified-paid-retail-calculation-only" },
			},
		});
		expect(job.pricingSnapshot).not.toHaveProperty("paidFundingPolicy");
		expect(job.reservation?.allocations).toEqual([
			expect.objectContaining({ lotId: gift.lotId, amount: 96n }),
		]);
		expect(
			await client.creditAccount.findUniqueOrThrow({ where: { id: accountId } }),
		).toMatchObject({
			spendableCredits: 104n,
			reservedCredits: 96n,
		});
		expect((await create(quoted.quoteId, key)).jobId).toBe(job.id);
		expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(1);
	});
	it("uses one owner-scoped qualification for catalog and quote; exposes only public prices", async () => {
		const catalog = await scoped(() => call(videoV1Router.catalog, undefined, ctx));
		const option = catalog.models
			.find((model) => model.productKey === request.productKey)!
			.options.find(
				(option) =>
					option.mode === request.mode &&
					option.duration === 5 &&
					option.resolution === "720p" &&
					!option.sound,
			)!;
		const quoted = await quote();
		expect(option.credits).toBe("66");
		expect(quoted.credits).toBe("66");
		expect(quoted.pricing).toEqual(option.pricing);
		expect(catalog.pricingValidUntil).toBe(
			(
				await client.subscription.findUniqueOrThrow({ where: { id: subscriptionId } })
			).currentPeriodEnd!.toISOString(),
		);
		expect(quoted.pricing).toMatchObject({
			audience: "annual",
			standardCredits: "96",
			annualCredits: "66",
			savedCredits: "30",
		});
		expect(JSON.stringify(catalog)).not.toMatch(/subscriptionId|providerCost|MarkupBps|costPolicy/);
		signIn(`other-${ownerId}`);
		const other = await quote();
		expect(other.credits).toBe("96");
		expect(other.pricing?.audience).toBe("standard");
		await expect(create(quoted.quoteId)).rejects.toThrow("INVALID_VIDEO_QUOTE");
	});
	it.each([
		"month",
		"missing",
		"unknown-plan",
		"pack",
		"unpaid",
		"pending",
		"expired",
		"refunded",
		"refund-pending",
		"other-owner",
	])("does not infer annual access from %s", async (kind) => {
		if (kind === "month" || kind === "missing" || kind === "unknown-plan")
			await client.billingPlan.update({
				where: { id: planId },
				data: {
					metadata:
						kind === "missing"
							? { planId: "creator" }
							: {
									planId: kind === "unknown-plan" ? "free" : "creator",
									interval: kind === "month" ? "month" : "year",
								},
				},
			});
		if (kind === "pack")
			await client.billingPlan.update({
				where: { id: planId },
				data: { productKind: "CREDIT_PACK" },
			});
		if (kind === "unpaid")
			await client.billingPeriod.update({ where: { id: periodId }, data: { paidAmount: 0n } });
		if (kind === "pending")
			await client.subscription.update({
				where: { id: subscriptionId },
				data: { status: "PENDING" },
			});
		if (kind === "expired")
			await client.subscription.update({
				where: { id: subscriptionId },
				data: { currentPeriodEnd: new Date(0) },
			});
		if (kind === "refunded")
			await client.billingPeriod.update({
				where: { id: periodId },
				data: { refundedAmount: 300_000_000n },
			});
		if (kind === "refund-pending")
			await client.subscription.update({
				where: { id: subscriptionId },
				data: { refundTerminationRequestedAt: new Date() },
			});
		if (kind === "other-owner")
			await client.subscription.update({
				where: { id: subscriptionId },
				data: { ownerType: "ORGANIZATION" },
			});
		expect((await quote()).credits).toBe("96");
	});
	it("retains paid canceled and valid grace terms, then expires at the exact server boundary", async () => {
		await client.subscription.update({
			where: { id: subscriptionId },
			data: { status: "CANCELED" },
		});
		expect((await quote()).credits).toBe("66");
		const end = periodEnd();
		await client.subscription.update({
			where: { id: subscriptionId },
			data: { status: "PAST_DUE", graceEndsAt: end },
		});
		expect((await quote()).credits).toBe("66");
		expect(
			(await resolveVideoRetailEligibility(ownerId, client, new Date(end.getTime() - 1))).audience,
		).toBe("annual");
		expect((await resolveVideoRetailEligibility(ownerId, client, end)).audience).toBe("standard");
	});
	it.each([
		{ fullRefund: true, status: "ACTIVE" as const },
		{ fullRefund: false, status: "ACTIVE" as const },
		{ fullRefund: true, status: "PAST_DUE" as const },
		{ fullRefund: false, status: "PAST_DUE" as const },
	])(
		"uses the real Stripe annual payment/refund in month two with paid-pack funding ($status, full: $fullRefund)",
		async ({ fullRefund, status }) => {
			const now = new Date();
			const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
			const month = (offset: number) =>
				new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + offset, 1));
			const invoiceId = `stripe_annual_${crypto.randomUUID()}`;
			const chargeId = `ch_${crypto.randomUUID()}`;
			const customerId = `cus_${crypto.randomUUID()}`;
			const providerSubscriptionId = `sub_${crypto.randomUUID()}`;
			await client.user.create({
				data: {
					id: ownerId,
					name: "Annual refund video fixture",
					email: `${ownerId}@example.test`,
					emailVerified: true,
					paymentsCustomerId: customerId,
					createdAt: now,
					updatedAt: now,
				},
			});
			const plan = await client.billingPlan.update({
				where: { id: planId },
				data: { provider: "stripe" },
			});
			const purchase = await client.purchase.create({
				data: {
					userId: ownerId,
					type: "SUBSCRIPTION",
					customerId,
					subscriptionId: providerSubscriptionId,
					priceId: plan.providerPriceId,
					status: "active",
				},
			});
			await client.billingPeriod.delete({ where: { id: periodId } });
			await client.subscription.update({
				where: { id: subscriptionId },
				data: {
					provider: "stripe",
					providerSubscriptionId,
					purchaseId: purchase.id,
					currentPeriodStart: null,
					currentPeriodEnd: null,
				},
			});
			const paidInvoice = {
				kind: "PAID_INVOICE",
				billingReason: "SUBSCRIPTION_CYCLE",
				providerInvoiceId: invoiceId,
				providerSubscriptionId,
				customerId,
				providerInvoicePaymentId: `ip_${invoiceId}`,
				providerChargeId: chargeId,
				providerPaymentIntentId: null,
				priceId: plan.providerPriceId,
				amountPaid: 30_000n,
				currency: "USD",
				periodStart: start,
				periodEnd: month(12),
				context: { origin: "WEBHOOK", changeAt: start, changeId: `evt_${crypto.randomUUID()}` },
			} as const;
			// The actual reducer creates 12 projections and grants the relevant month.
			// Replay in month two is the supported reconciliation path as time advances.
			for (const operationNow of [new Date(start.getTime() + 1000), now]) {
				await client.$transaction((tx) =>
					applyStripeBillingFact(paidInvoice, tx, { now: operationNow }),
				);
			}
			expect(await client.billingPeriod.count({ where: { subscriptionId } })).toBe(12);
			const packReference = await addPaidPackBalance();
			const quotedBeforeRefund = await quote();
			expect(quotedBeforeRefund.credits).toBe("66");
			const acceptedQuote = await quote();
			const acceptedKey = crypto.randomUUID();
			const accepted = await create(acceptedQuote.quoteId, acceptedKey);
			await client.$transaction((tx) =>
				applyStripeBillingFact(
					{
						kind: "REFUND",
						providerRefundId: `re_${crypto.randomUUID()}`,
						providerChargeId: chargeId,
						providerPaymentIntentId: null,
						amount: fullRefund ? 30_000n : 15_000n,
						currency: "USD",
						status: "SUCCEEDED",
						providerCreatedAt: now,
						context: { origin: "WEBHOOK", changeAt: now, changeId: `evt_${crypto.randomUUID()}` },
					},
					tx,
					{ now },
				),
			);
			const currentPeriod = await client.billingPeriod.findUniqueOrThrow({
				where: { subscriptionId_startsAt: { subscriptionId, startsAt: month(1) } },
			});
			expect(currentPeriod).toMatchObject({
				status: "REFUNDED",
				refundedAmount: 0n,
				paidAmount: 30_000n,
			});
			if (status === "PAST_DUE")
				await client.subscription.update({
					where: { id: subscriptionId },
					data: { status, graceEndsAt: periodEnd() },
				});
			const refreshedCatalog = await scoped(() => call(videoV1Router.catalog, undefined, ctx));
			const option = refreshedCatalog.models
				.find((model) => model.productKey === request.productKey)!
				.options.find(
					(option) =>
						option.mode === request.mode &&
						option.duration === request.duration &&
						option.resolution === request.resolution &&
						!option.sound,
				)!;
			const repriced = await quote();
			expect(repriced.credits).toBe(fullRefund ? "96" : "66");
			expect(repriced.pricing?.audience).toBe(fullRefund ? "standard" : "annual");
			expect(option.pricing).toEqual(repriced.pricing);
			if (fullRefund) {
				await expect(create(quotedBeforeRefund.quoteId)).rejects.toThrow("PRICE_CHANGED");
			}
			const replayed = await create(acceptedQuote.quoteId, acceptedKey);
			expect(replayed.jobId).toBe(accepted.jobId);
			expect(replayed.pricing).toEqual(acceptedQuote.pricing);
			expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(
				1,
			);
			await client.generationJob.update({
				where: { id: accepted.jobId },
				data: { status: "FAILED", terminalAt: now },
			});
			await client.videoExecution.updateMany({
				where: { jobId: accepted.jobId },
				data: { stage: "FAILED" },
			});
			const next = await create(repriced.quoteId);
			expect(next.credits).toBe(fullRefund ? "96" : "66");
			const pack = await client.creditLot.findFirstOrThrow({
				where: { accountId, grantReferenceKey: packReference },
			});
			expect(pack.remainingAmount).toBeLessThan(1000n);
			expect(pack.remainingAmount).toBeGreaterThan(0n);
		},
	);
	it("requotes an unaccepted price after qualification changes without reserving credits", async () => {
		const quoted = await quote();
		await client.subscription.update({
			where: { id: subscriptionId },
			data: { status: "EXPIRED" },
		});
		await expect(create(quoted.quoteId)).rejects.toThrow("PRICE_CHANGED");
		expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
		expect((await quote()).credits).toBe("96");
	});
	it("freezes annual evidence and saved credits; parallel duplicate clicks and later expiry retain one charge", async () => {
		const quoted = await quote();
		const key = crypto.randomUUID();
		const replies = await Promise.all(Array.from({ length: 8 }, () => create(quoted.quoteId, key)));
		expect(new Set(replies.map((item) => item.jobId)).size).toBe(1);
		expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(1);
		const job = await client.generationJob.findUniqueOrThrow({ where: { id: replies[0]!.jobId } });
		expect(job.creditsReserved).toBe(66n);
		expect(job.pricingSnapshot).toMatchObject({
			pricingDetails: {
				retail: {
					eligibility: { ownerId, subscriptionId, audience: "annual" },
					baselineProductKey: "video-seedance-2-mini",
					standardMarkupBps: "32500",
					annualMarkupBps: "21750",
					display: { standardCredits: "96", annualCredits: "66", savedCredits: "30" },
				},
			},
		});
		await client.subscription.update({
			where: { id: subscriptionId },
			data: { status: "EXPIRED" },
		});
		vi.stubEnv("VIDEO_V1_ENABLED", "false");
		const replay = await create(quoted.quoteId, key);
		expect(replay.jobId).toBe(job.id);
		expect(replay.pricing).toEqual(quoted.pricing);
		expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(1);
		expect(
			(await client.generationJob.findUniqueOrThrow({ where: { id: job.id } })).pricingSnapshot,
		).toEqual(job.pricingSnapshot);
	});
	it("rejects an expired frozen quote and client-supplied discount claims", async () => {
		const quoted = await quote();
		const stored = await client.generationQuote.findUniqueOrThrow({
			where: { id: quoted.quoteId },
		});
		const { id: _id, createdAt: _createdAt, ...fields } = stored;
		const expired = { ...fields, expiresAt: new Date(0) };
		const copied = await client.generationQuote.create({
			data: {
				...expired,
				inputSnapshot: fields.inputSnapshot as never,
				pricingSnapshot: fields.pricingSnapshot as never,
				inputFingerprint: fingerprintGenerationQuoteSecurityPayload(expired),
			},
		});
		await expect(create(copied.id)).rejects.toThrow("QUOTE_EXPIRED");
		await expect(
			scoped(() =>
				call(videoV1Router.quote, { ...request, annual: true, credits: "1" } as never, ctx),
			),
		).rejects.toThrow();
		expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
	});
	it("rechecks annual eligibility after a concurrent refund holds the account lock", async () => {
		const quoted = await quote();
		const eligibility = await resolveVideoRetailEligibility(ownerId, client);
		const admitted = requireVideoAdmission({ userId: ownerId }, environment, bindings, request, {
			audience: eligibility.audience,
			eligibility,
		});
		let unlock!: () => void;
		let locked!: () => void;
		const gate = new Promise<void>((resolve) => {
			unlock = resolve;
		});
		const acquired = new Promise<void>((resolve) => {
			locked = resolve;
		});
		const refund = client.$transaction(async (tx) => {
			await tx.$queryRaw`SELECT "id" FROM "credit_account" WHERE "id" = ${accountId} FOR UPDATE`;
			locked();
			await gate;
			await tx.subscription.update({
				where: { id: subscriptionId },
				data: { refundTerminationRequestedAt: new Date() },
			});
		});
		await acquired;
		const admission = createVideoJobRecord(
			{
				ownerId,
				request,
				quoteId: quoted.quoteId,
				idempotencyKey: crypto.randomUUID(),
				...admitted,
				paidFundingPolicy: admitted.price.paidFundingPolicy,
				limits: {
					ownerConcurrency: 1,
					globalConcurrency: 5,
					providerConcurrency: 5,
					maximumStorageBytes: 1_000_000_000n,
					maximumInputBytes: 10_000_000,
				},
			},
			client,
		);
		const outcome = admission.then(
			() => "accepted",
			(error) => error.message,
		);
		try {
			let waiting = false;
			for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
				const rows = await client.$queryRaw<
					Array<{ waiting: boolean }>
				>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%credit_account%FOR UPDATE%') AS "waiting"`;
				waiting = rows[0]?.waiting === true;
				if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(waiting).toBe(true);
		} finally {
			unlock();
			await refund;
		}
		expect(await outcome).toBe("PRICE_CHANGED");
		expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
	});
});

const effectPolicy = {
	...environment,
	MEDIA_ENABLED_PROVIDERS: "kie",
	MEDIA_NANO_BANANA_2_LITE_ENABLED: "true",
	VIDEO_EFFECT_RETAIL_PRICE_ACCEPTED_VERSION: VIDEO_EFFECT_RETAIL_PRICE_VERSION,
	HOTEL_LOBBY_DUO_ENABLED: "true",
	HOTEL_LOBBY_DUO_ACCESS: "authenticated",
	HOTEL_LOBBY_DUO_ACCEPTED_TEMPLATE_VERSION: HOTEL_LOBBY_TEMPLATE_VERSION,
	HOTEL_LOBBY_DUO_ACCEPTED_LONG_TEMPLATE_VERSION: HOTEL_LOBBY_LONG_TEMPLATE_VERSION,
	RAINDANCE_ENABLED: "true",
	RAINDANCE_ACCESS: "authenticated",
	RAINDANCE_ACCEPTED_TEMPLATE_VERSION: RAINDANCE_TEMPLATE_VERSION,
	RAINDANCE_ACCEPTED_LONG_TEMPLATE_VERSION: RAINDANCE_LONG_TEMPLATE_VERSION,
	HOTEL_LOBBY_DUO_PRICE_VERSION: HOTEL_LOBBY_PRICE_VERSION,
	HOTEL_LOBBY_DUO_PRICE_BASIS: "SYNTHETIC_TEST_BUDGET_ONLY",
	HOTEL_LOBBY_DUO_PRICE_VALID_UNTIL: "2099-01-01T00:00:00Z",
	HOTEL_LOBBY_DUO_COST_POLICY_VERSION: HOTEL_LOBBY_SAFETY_POLICY_VERSION,
	HOTEL_LOBBY_DUO_PAYMENT_COST_BASIS: "SYNTHETIC_TEST_BUDGET_ONLY",
	HOTEL_LOBBY_DUO_TEXT_COST_RULE_VERSION: "waffo-prompt-safety-2026-10-04.1",
	HOTEL_LOBBY_DUO_TEXT_COST_BASIS: "SYNTHETIC_TEST_BUDGET_ONLY",
	HOTEL_LOBBY_DUO_TEXT_REVIEW_COST_MICROS: "0",
	HOTEL_LOBBY_DUO_SCENE_PROVIDER_COST_MICROS: "20000",
	HOTEL_LOBBY_DUO_INPUT_REVIEW_COST_MICROS: "5100",
	HOTEL_LOBBY_DUO_SCENE_REVIEW_COST_MICROS: "5100",
	HOTEL_LOBBY_DUO_ADDITIONAL_RUNTIME_COST_MICROS: "100000",
	HOTEL_LOBBY_DUO_ADDITIONAL_STORAGE_COST_MICROS: "10000",
};
async function effectFixture(
	effectId: "hotel-lobby-duo" | "raindance-solo" | "raindance-duo" = "hotel-lobby-duo",
) {
	for (const [key, value] of Object.entries(effectPolicy)) vi.stubEnv(key, value);
	const asset = await client.mediaAsset.create({
		data: {
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			status: "VERIFYING",
			verificationEngine: "video-workflow-v1",
			objectKey: `users/${ownerId}/fixture.template-source.template-input.png`,
			mimeType: "image/png",
			byteSize: 1000n,
			width: 720,
			height: 1280,
			checksum: "a".repeat(64),
			storageEtag: "fixture",
			finalizedAt: new Date(),
		},
	});
	return {
		effectId,
		presetKey: "standard" as const,
		duration: 10 as const,
		inputs: { leftAssetId: asset.id, rightAssetId: asset.id },
	};
}
describe("effect duration and annual qualification through protected RPC and PostgreSQL", () => {
	it.each(["hotel-lobby-duo", "raindance-solo", "raindance-duo"] as const)(
		"%s shows both prices before uploads and freezes one ten-second annual order",
		async (effectId) => {
			const input = await effectFixture(effectId);
			const access = await scoped(() => call(videoEffectsRouter.access, { effectId }, ctx));
			expect(access.available).toBe(true);
			expect(
				access.durationOptions?.map((item) => [
					item.duration,
					item.credits,
					item.pricing?.standardCredits,
					item.pricing?.annualCredits,
				]),
			).toEqual([
				[5, "92", "92", "92"],
				[10, "154", "178", "154"],
			]);
			expect(JSON.stringify(access)).not.toMatch(
				/subscriptionId|providerCost|MarkupBps|costPolicy/,
			);
			const q = await scoped(() => call(videoEffectsRouter.quote, input, ctx));
			expect(q.credits).toBe("154");
			expect(q.pricing).toMatchObject({
				audience: "annual",
				savedCredits: "24",
				standardCredits: "178",
			});
			const key = crypto.randomUUID();
			const accept = () =>
				scoped(() =>
					call(
						videoEffectsRouter.jobs.create,
						{ request: input, quoteId: q.quoteId, idempotencyKey: key },
						ctx,
					),
				);
			const replies = await Promise.all(Array.from({ length: 4 }, accept));
			expect(new Set(replies.map((item) => item.jobId)).size).toBe(1);
			expect(replies[0]).toMatchObject({ duration: 10, credits: "154" });
			await client.subscription.update({
				where: { id: subscriptionId },
				data: { status: "EXPIRED" },
			});
			vi.stubEnv("HOTEL_LOBBY_DUO_ENABLED", "false");
			vi.stubEnv("RAINDANCE_ENABLED", "false");
			expect((await accept()).jobId).toBe(replies[0]!.jobId);
			expect(await client.creditLedgerEntry.count({ where: { accountId, type: "RESERVE" } })).toBe(
				1,
			);
		},
	);
	it("rejects a stale annual effect quote after refund even when a separate paid pack can fund it", async () => {
		const input = await effectFixture();
		await addPaidPackBalance();
		const q = await scoped(() => call(videoEffectsRouter.quote, input, ctx));
		await client.subscription.update({
			where: { id: subscriptionId },
			data: { refundTerminationRequestedAt: new Date() },
		});
		await expect(
			scoped(() =>
				call(
					videoEffectsRouter.jobs.create,
					{ request: input, quoteId: q.quoteId, idempotencyKey: crypto.randomUUID() },
					ctx,
				),
			),
		).rejects.toThrow("QUOTE_EXPIRED_OR_CHANGED");
		expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
		const refreshed = await scoped(() => call(videoEffectsRouter.quote, input, ctx));
		expect(refreshed).toMatchObject({
			credits: "178",
			pricing: { audience: "standard", savedCredits: "0", annualCredits: "154" },
		});
	});
	it("rechecks the effect annual proof inside the refund account lock", async () => {
		const input = await effectFixture();
		const q = await scoped(() => call(videoEffectsRouter.quote, input, ctx));
		const eligibility = await resolveVideoRetailEligibility(ownerId, client);
		const admitted = requireVideoTemplateAdmission(
			{ userId: ownerId },
			effectPolicy,
			bindings,
			input,
			{ audience: eligibility.audience, eligibility },
		);
		let unlock!: () => void;
		let locked!: () => void;
		const gate = new Promise<void>((resolve) => {
			unlock = resolve;
		});
		const acquired = new Promise<void>((resolve) => {
			locked = resolve;
		});
		const refund = client.$transaction(async (tx) => {
			await tx.$queryRaw`SELECT "id" FROM "credit_account" WHERE "id" = ${accountId} FOR UPDATE`;
			locked();
			await gate;
			await tx.subscription.update({
				where: { id: subscriptionId },
				data: { refundTerminationRequestedAt: new Date() },
			});
		});
		await acquired;
		const outcome = createVideoTemplateJobRecord(
			{
				ownerId,
				request: input,
				quoteId: q.quoteId,
				idempotencyKey: crypto.randomUUID(),
				...admitted,
				paidFundingPolicy: admitted.price.paidFundingPolicy,
				limits: {
					ownerConcurrency: 1,
					globalConcurrency: 5,
					providerConcurrency: 5,
					maximumStorageBytes: 1_000_000_000n,
					maximumInputBytes: 10_000_000,
				},
			},
			client,
		).then(
			() => "accepted",
			(error) => error.message,
		);
		try {
			let waiting = false;
			for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
				const rows = await client.$queryRaw<
					Array<{ waiting: boolean }>
				>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%credit_account%FOR UPDATE%') AS "waiting"`;
				waiting = rows[0]?.waiting === true;
				if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(waiting).toBe(true);
		} finally {
			unlock();
			await refund;
		}
		expect(await outcome).toBe("PRICE_CHANGED");
		expect(await client.creditReservation.count({ where: { accountId } })).toBe(0);
	});
});
