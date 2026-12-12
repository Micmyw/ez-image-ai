import { PrismaPg } from "@prisma/adapter-pg";
import {
	KIE_LAYER_MODEL,
	KieProviderAdapter,
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
} from "@repo/ai";
import { MOTION_LAYERS } from "@repo/config";
import { createCreditGrant, reserveCredits } from "@repo/database";
import { PrismaClient } from "@repo/database/generated-client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
	createDatabaseFinalizationStore,
	createDatabaseReconciliationStore,
	createDatabaseSettlementStore,
} from "../runtime";
import { reconcileGenerations } from "./reconcile-generations";
import { settleGeneration } from "./settle-generation";

let client: PrismaClient;
beforeAll(() => {
	const connectionString = process.env.TEST_DATABASE_URL ?? "";
	const target = new URL(connectionString);
	if (
		target.protocol !== "postgresql:" ||
		target.hostname !== "127.0.0.1" ||
		!["15462", "55432"].includes(target.port) ||
		target.pathname !== "/ai_media_foundation_test" ||
		target.search ||
		target.hash
	)
		throw new Error("ISOLATED_SETTLEMENT_DATABASE_REQUIRED");
	client = new PrismaClient({ adapter: new PrismaPg({ connectionString, max: 3 }) });
});
afterAll(async () => {
	vi.unstubAllEnvs();
	await client?.$disconnect();
});

it.each([
	[4, 36, null],
	[3, 27, null],
	[3, 21, null, 7], // A prior quote must keep its own unit price.
	[3, 0, "missing-last"],
	[3, 0, "missing-last-serializable"],
	[3, 0, "OUTPUT_MEDIA_TYPE_MISMATCH"],
	[2, 0, null],
	[4, 0, "unverified"],
	[4, 0, "dimensions"],
	[0, 0, "busy"],
] as const)(
	"settles a set of %i layers exactly once at %i credits (failure %s)",
	async (count, charge, failure, unit: number = 9) => {
		const held = BigInt(unit * 4);
		vi.stubEnv(
			"MEDIA_SETTLEMENT_FRESH_READ_ENABLED",
			count === 3 && failure !== "missing-last-serializable" ? "true" : "false",
		);
		const ownerId = crypto.randomUUID();
		const account = await client.creditAccount.create({ data: { ownerType: "USER", ownerId } });
		await createCreditGrant(
			{ accountId: account.id, amount: 100n, referenceKey: ownerId + ":grant" },
			client,
		);
		const common = {
			ownerType: "USER" as const,
			ownerId,
			submittedByUserId: ownerId,
			productKey: MOTION_LAYERS.productKey,
			catalogVersion: "test",
			pricingVersion: "test",
			inputSnapshot: {
				kind: "image-to-image",
				skuKey: MOTION_LAYERS.skuKey,
				prompt: MOTION_LAYERS.prompt,
				aspectRatio: "auto",
				sourceAssetId: "input",
			},
			pricingSnapshot: {
				skuKey: MOTION_LAYERS.skuKey,
				settlementPolicy: {
					unitCredits: String(unit),
					requestedOutputCount: 4,
					maxCharge: String(held),
				},
			},
		};
		const validUntil = new Date(Date.now() + 3600000);
		const quote = await client.generationQuote.create({
			data: { ...common, credits: held, costMicros: 80000n, expiresAt: validUntil },
		});
		const job = await client.generationJob.create({
			data: {
				...common,
				quoteId: quote.id,
				idempotencyKey: ownerId,
				creditsReserved: held,
				status: "PROVIDER_PENDING",
			},
		});
		await reserveCredits(
			{ accountId: account.id, jobId: job.id, amount: held, referenceKey: ownerId + ":reserve" },
			client,
		);
		const lotForJob = () => client.creditLot.findFirstOrThrow({ where: { accountId: account.id } });
		expect(await lotForJob()).toMatchObject({ remainingAmount: 100n - held, reservedAmount: held });
		const providerTaskId = crypto.randomUUID();
		const attempt = await client.generationAttempt.create({
			data: {
				attemptNumber: 1,
				jobId: job.id,
				status: "SUBMITTED",
				provider: "kie",
				providerModelId: KIE_LAYER_MODEL,
				providerTaskId,
				providerStatusUrl: "https://api.kie.ai/api/v1/jobs/recordInfo?taskId=" + providerTaskId,
				submittedAt: new Date(),
				nextReconcileAt: new Date(0),
				requestSnapshot: {},
			},
		});
		const urls = Array.from(
			{ length: failure && count < 4 ? 4 : Math.max(3, count) },
			(_, i) => "https://cdn.test/layer-" + i + ".png",
		);
		const record =
			failure === "busy"
				? {
						state: "fail",
						failCode: "500",
						failMsg: "The service is busy. Please try again later.",
						creditsConsumed: 0,
						resultJson: null,
					}
				: {
						state: "success",
						resultJson: JSON.stringify({ resultUrls: urls }),
						creditsConsumed: urls.length * 4,
					};
		const adapter = new KieProviderAdapter({
			apiKey: "fixture",
			fetch: async () =>
				Response.json({
					code: 200,
					data: { taskId: providerTaskId, model: KIE_LAYER_MODEL, ...record },
				}),
		});
		const progress = await reconcileGenerations(
			{ attemptId: attempt.id },
			{ store: createDatabaseReconciliationStore(client), getProvider: () => adapter },
		);
		expect(progress).toMatchObject({ claimed: 1, reconciled: 1 });
		if (failure !== "busy") {
			const claim = await createDatabaseFinalizationStore(client).claimFinalization({
				jobId: job.id,
				version: 0,
			});
			expect(
				claim?.candidates.map(({ output }) => output.kind === "remote-url" && output.url),
			).toEqual(urls);
			if (failure === "OUTPUT_MEDIA_TYPE_MISMATCH")
				await client.generationJob.update({
					where: { id: job.id },
					data: { finalizationErrorCode: failure },
				});
		}
		for (let position = 0; position < count; position++) {
			const checksum = String(position).repeat(64);
			const asset = await client.mediaAsset.create({
				data: {
					ownerId,
					ownerType: "USER",
					kind: "OUTPUT",
					status: "VERIFYING",
					objectKey: `tests/${ownerId}/${position}.png`,
					mimeType: "image/png",
					byteSize: 1000n,
					width: failure === "dimensions" && position === 1 ? 256 : 512,
					height: 512,
					checksum,
					finalizedAt: new Date(),
					verificationGeneration: 1,
					verificationAttemptCount: 1,
					verificationProvider: "test",
					verificationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
					verificationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
					verificationValidUntil: validUntil,
					moderationResults: {
						create: {
							assetChecksum: checksum,
							verificationGeneration: 1,
							attemptNumber: 1,
							evidenceKind: "OUTPUT",
							provider: "test",
							ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
							policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
							status: "APPROVED",
							reasonCode: "TEST_ALLOW",
							categories: {},
							rawEnvelope: { decision: "ALLOW" },
							validUntil,
						},
					},
				},
			});
			await client.mediaAsset.update({
				where: { id: asset.id },
				data: {
					status: failure === "unverified" && position === 1 ? "VERIFICATION_FAILED" : "READY",
				},
			});
			await client.generationJobAsset.create({
				data: {
					jobId: job.id,
					assetId: asset.id,
					assetChecksum: checksum,
					role: "OUTPUT",
					position,
				},
			});
		}
		const store = createDatabaseSettlementStore(client);
		const settle = () => settleGeneration({ jobId: job.id, version: 0 }, { store });
		await Promise.all([settle(), settle()]);
		await settle();
		const current = await client.generationJob.findUniqueOrThrow({
			where: { id: job.id },
			include: { reservation: true },
		});
		expect(current.status).toBe(charge ? "SUCCEEDED" : "FAILED");
		if (failure === "busy") expect(current.failureCode).toBe("GENERATION_SERVICE_UNAVAILABLE");
		expect(current.reservation).toMatchObject({
			settledAmount: BigInt(charge),
			releasedAmount: held - BigInt(charge),
		});
		expect(
			await client.creditLedgerEntry.count({ where: { referenceKey: `settle:${job.id}` } }),
		).toBe(1);
		const lot = await lotForJob();
		expect(lot.remainingAmount).toBe(100n - BigInt(charge));
		expect(lot.reservedAmount).toBe(0n);
	},
);
