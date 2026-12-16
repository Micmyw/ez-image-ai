import { PrismaPg } from "@prisma/adapter-pg";
import { createVideoAudioSafetyPolicy } from "@repo/config/video-output";
import { createVideoVisualSafetyProfile } from "@repo/config/video-safety";
import { createVideoTextSafetyProfile } from "@repo/config/video-text-safety";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildMediaQuote } from "../../../../api/modules/media/lib/quote";
import { runWithDatabaseClient } from "../../client";
import { PrismaClient } from "../../generated/client";
import {
	createCreditGrant,
	getCreditInvariantReport,
	refundCreditGrant,
	releaseCredits,
} from "./credits";
import { getOwnedGenerationJobStatus } from "./job-status";
import { createGenerationJobTransaction, transitionGenerationJob } from "./jobs";
import {
	createModeratedGenerationQuoteTransaction,
	fingerprintGenerationQuoteSecurityPayload,
} from "./quotes";
import { createVideoJobRecord, createVideoQuoteRecord } from "./video-v1";
import { claimVideoProviderSubmission } from "./video-v1-execution";

let client: PrismaClient;
let overrideVersion = Math.floor(Date.now() / 1000);
const prefix = `batch1-admission-${crypto.randomUUID()}`;
const sunburstSelection = {
	productKey: "image-gpt-image-2-5-sunburst",
	input: {
		kind: "text-to-image",
		prompt: "A sunlit mountain landscape",
		skuKey: "gpt-image-2-5-sunburst-1k",
		aspectRatio: "1:1",
	},
} as const;

function isolatedUrl() {
	const value = process.env.TEST_DATABASE_URL;
	if (!value) throw new Error("TEST_DATABASE_URL is required");
	const parsed = new URL(value);
	if (
		!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname) ||
		!/(^|[_-])test([_-]|$)/.test(parsed.pathname.slice(1)) ||
		value === process.env.DATABASE_URL
	)
		throw new Error("ISOLATED_LOCAL_TEST_DATABASE_REQUIRED");
	return value;
}

async function fixture(
	options: {
		productKey?: string;
		amount?: bigint;
		assetBytes?: bigint;
		catalogSelection?: Parameters<typeof buildMediaQuote>[0];
		grantExpiresAt?: Date;
		grantKey?: (ownerId: string) => string;
	} = {},
) {
	const catalogQuote = options.catalogSelection
		? buildMediaQuote(options.catalogSelection, {
				enabledProviders: new Set(["kie"]),
				generationEnabled: true,
			})
		: undefined;
	const ownerId = `${prefix}-${crypto.randomUUID()}`;
	const account = await client.creditAccount.create({ data: { ownerType: "USER", ownerId } });
	await createCreditGrant(
		{
			accountId: account.id,
			amount: options.amount ?? 100n,
			referenceKey: options.grantKey?.(ownerId) ?? `${ownerId}:grant`,
			expiresAt: options.grantExpiresAt,
		},
		client,
	);
	const validUntil = new Date(Date.now() + 60_000);
	const asset =
		options.assetBytes === undefined
			? undefined
			: await client.mediaAsset.create({
					data: {
						ownerType: "USER",
						ownerId,
						kind: "INPUT",
						status: "VERIFYING",
						objectKey: `${ownerId}/input.png`,
						mimeType: "image/png",
						byteSize: options.assetBytes,
						checksum: "a".repeat(64),
						verificationGeneration: 1,
						verificationAttemptCount: 1,
						verificationProvider: "test",
						verificationRuleVersion: "test-asset-rule",
						verificationPolicyVersion: "test-asset-policy",
						verificationValidUntil: validUntil,
					},
				});
	if (asset) {
		await client.assetModerationResult.create({
			data: {
				assetId: asset.id,
				assetChecksum: asset.checksum!,
				verificationGeneration: 1,
				attemptNumber: 1,
				evidenceKind: "INPUT",
				provider: "test",
				ruleVersion: "test-asset-rule",
				policyVersion: "test-asset-policy",
				status: "APPROVED",
				reasonCode: "TEST_ALLOW",
				categories: {},
				rawEnvelope: { decision: "ALLOW" },
				validUntil,
			},
		});
		await client.mediaAsset.update({ where: { id: asset.id }, data: { status: "READY" } });
	}
	async function makeInput() {
		const quoteInput = {
			ownerType: "USER" as const,
			ownerId,
			submittedByUserId: ownerId,
			productKey: catalogQuote?.productKey ?? options.productKey ?? "image-nano-banana-2-lite",
			catalogVersion: catalogQuote?.catalogVersion ?? "test",
			pricingVersion: catalogQuote?.pricingVersion ?? "test",
			credits: catalogQuote?.credits ?? 5n,
			costMicros: catalogQuote?.costMicros ?? 100n,
			inputSnapshot:
				options.catalogSelection?.input ??
				(asset
					? { kind: "image-to-image", sourceAssetId: asset.id, prompt: "fixed simulated prompt" }
					: { kind: "text-to-image", prompt: "fixed simulated prompt" }),
			pricingSnapshot: catalogQuote?.pricingSnapshot ?? {},
			expiresAt: new Date(Date.now() + 60_000),
		};
		const quote = await createModeratedGenerationQuoteTransaction(
			{
				...quoteInput,
				moderation: {
					decision: "ALLOW",
					provider: "waffo",
					ruleVersion: "test-rule",
					reasonCode: "NO_POLICY_MATCH",
					inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quoteInput),
				},
			},
			client,
		);
		return {
			ownerType: "USER" as const,
			ownerId,
			submittedByUserId: ownerId,
			quoteId: quote.id,
			idempotencyKey: `${ownerId}:${quote.id}`,
			inputAssetIds: asset ? [asset.id] : [],
			expectedModerationRuleVersion: "test-rule",
			expectedModerationProvider: "waffo",
			maximumDailyCostMicros: catalogQuote ? catalogQuote.costMicros * 3n : 1000n,
			maximumStorageBytes: 10_000_000_000n,
			validateCurrentEligibility: true,
		};
	}
	return { ownerId, account, catalogQuote, makeInput, input: await makeInput() };
}

async function disable(configKey: string) {
	return client.runtimeConfigOverride.create({
		data: {
			configKey,
			value: false,
			version: ++overrideVersion,
			reason: prefix,
			createdByUserId: prefix,
		},
	});
}

async function subscribeOwner(ownerId: string) {
	const start = new Date(Date.now() - 60_000),
		end = new Date(Date.now() + 60_000);
	const plan = await client.billingPlan.create({
		data: {
			provider: prefix,
			providerPriceId: ownerId,
			name: "creator",
			creditsPerPeriod: 100n,
			priceMicros: 100n,
			currency: "USD",
			metadata: { planId: "creator" },
		},
	});
	return client.subscription.create({
		data: {
			ownerType: "USER",
			ownerId,
			provider: prefix,
			providerSubscriptionId: ownerId,
			planId: plan.id,
			status: "ACTIVE",
			currentPeriodStart: start,
			currentPeriodEnd: end,
			periods: {
				create: {
					startsAt: start,
					endsAt: end,
					paidAmount: 100n,
					creditAmount: 100n,
					status: "PENDING",
				},
			},
		},
	});
}

async function grantAdminImageTestAccess(ownerId: string) {
	await client.user.create({
		data: {
			id: ownerId,
			name: "Isolated image test administrator",
			email: `${ownerId}@example.test`,
			emailVerified: true,
			role: "admin",
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
	return client.runtimeConfigOverride.create({
		data: {
			configKey: `media.image-admin-test.${ownerId}`,
			version: ++overrideVersion,
			value: {
				version: 1,
				skuKeys: ["gpt-image-2-6-sunburst-1k"],
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			},
			reason: prefix,
			createdByUserId: ownerId,
		},
	});
}

const adminGifSelection = {
	productKey: "image-gpt-image-2-6-sunburst",
	input: {
		kind: "text-to-image",
		prompt: "An origami hummingbird hovering in place",
		skuKey: "gpt-image-2-6-sunburst-1k",
		aspectRatio: "1:1",
		outputFormat: "gif",
		frameCount: 9,
		frameDurationMs: 200,
	},
} as const;

describe("combined generation final atomic qualification", () => {
	beforeAll(() => {
		client = new PrismaClient({ adapter: new PrismaPg({ connectionString: isolatedUrl() }) });
	});
	afterAll(async () => {
		if (!client) return;
		await client.runtimeConfigOverride.deleteMany({ where: { reason: prefix } });
		await client.$disconnect();
	});

	it("returns the exact balance once and requires a fresh access check after spending purchased credits without a subscription", async () => {
		const f = await fixture({ amount: 5n });
		const bonus = await createGenerationJobTransaction(f.input, client);
		expect(bonus.creditUpdate).toMatchObject({ spendableCredits: 0n, reservedCredits: 5n });
		const replay = await createGenerationJobTransaction(f.input, client);
		expect(replay.creditUpdate).toBeUndefined();
		const subscription = await subscribeOwner(f.ownerId);
		const paidKey = `stripe-invoice:${f.ownerId}:period:0:grant`;
		await client.billingPeriod.updateMany({
			where: { subscriptionId: subscription.id },
			data: {
				status: "ACTIVE",
				grantReferenceKey: paidKey,
				providerInvoicePaymentId: f.ownerId,
				creditAmount: 5n,
			},
		});
		await createCreditGrant({ accountId: f.account.id, referenceKey: paidKey, amount: 5n }, client);
		await client.subscription.update({
			where: { id: subscription.id },
			data: { refundTerminationRequestedAt: new Date() },
		});
		const lastPaid = await createGenerationJobTransaction(await f.makeInput(), client);
		expect(lastPaid.creditUpdate).toBeUndefined();
		expect(await getCreditInvariantReport(f.account.id, client)).toMatchObject({
			valid: true,
			account: { spendable: 0n, reserved: 10n, debt: 0n },
		});
	});
	it("paces only the allocated free credits, sharing one sequence across images, videos and replays", async () => {
		const f = await fixture({ amount: 8n, grantKey: (owner) => `login-bonus:user:${owner}:v1` });
		const grant = (referenceKey: string, amount: bigint) =>
			createCreditGrant({ accountId: f.account.id, referenceKey, amount }, client);
		const subscription = await subscribeOwner(f.ownerId);
		const paidKey = `stripe-invoice:${f.ownerId}:period:0:grant`;
		await client.billingPeriod.updateMany({
			where: { subscriptionId: subscription.id },
			data: {
				status: "ACTIVE",
				grantReferenceKey: paidKey,
				providerInvoicePaymentId: f.ownerId,
				creditAmount: 7n,
			},
		});
		await grant(paidKey, 7n);
		const scheduled = new Map<string, number | undefined>();
		const image = async (input = f.input) => {
			const result = await createGenerationJobTransaction(input, client);
			if (!result.replayed) scheduled.set(result.job.id, result.notBefore);
			return result.job.id;
		};
		const read = (id: string) => getOwnedGenerationJobStatus(id, f.ownerId, client);
		const first = await image();
		const mixed = await image(await f.makeInput());
		const paid = await image(await f.makeInput());
		const allocations = await client.creditReservationAllocation.findMany({
			where: { reservation: { jobId: mixed } },
			select: { amount: true },
			orderBy: { amount: "asc" },
		});
		expect(allocations).toEqual([{ amount: 2n }, { amount: 3n }]);
		for (const id of [first, mixed, paid]) {
			expect((await read(id))?.dispatchEligibleAt).toBeNull();
			expect(scheduled.get(id)).toBeUndefined();
		}
		expect(
			await client.creditAccount.findUniqueOrThrow({ where: { id: f.account.id } }),
		).toMatchObject({ freeGenerationCount: 1 });
		await expect(image(await f.makeInput())).rejects.toThrow("INSUFFICIENT_CREDITS");
		await grant(`daily-check-in:user:${f.ownerId}:2026-11-29`, 4n);
		await grant(`free-plan:user:${f.ownerId}:2026-09`, 3n);
		await grant(`admin-credit:fixture:${f.ownerId}`, 10n);

		const input = {
			ownerId: f.ownerId,
			request: {
				mode: "text-to-video",
				prompt: "A boat on a lake",
				duration: 5,
				sound: false,
				aspectRatio: "16:9",
			} as const,
			price: {
				credits: 7n,
				pricingVersion: "test",
				providerCostMicros: 1n,
				moderationCostMicros: 0n,
				pricingBasis: "test",
			},
			visualSafetyProfile: createVideoVisualSafetyProfile("seeapi", 5),
			textSafetyProfile: createVideoTextSafetyProfile(),
			audioSafetyPolicy: createVideoAudioSafetyPolicy(),
			maximumInputBytes: 10_000_000,
		};
		const quote = await createVideoQuoteRecord(input, client);
		const videoInput = {
			...input,
			quoteId: quote.quoteId,
			idempotencyKey: crypto.randomUUID(),
			limits: {
				ownerConcurrency: 10,
				globalConcurrency: 10,
				providerConcurrency: 10,
				maximumStorageBytes: 4_000_000_000n,
				maximumInputBytes: input.maximumInputBytes,
			},
		};
		const clock = async () =>
			(
				await client.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`
			)[0]!.now.getTime();
		const before = await clock();
		const [video, videoReplay] = await Promise.all([
			createVideoJobRecord(videoInput, client),
			createVideoJobRecord(videoInput, client),
		]);
		expect(video.jobId).toBe(videoReplay.jobId);
		expect(video.replayed).not.toBe(videoReplay.replayed);
		const videoJob = await client.generationJob.findUniqueOrThrow({ where: { id: video.jobId } });
		const afterVideo = await clock();
		expect(videoJob.dispatchEligibleAt!.getTime()).toBeGreaterThanOrEqual(before + 9_999);
		expect(videoJob.dispatchEligibleAt!.getTime()).toBeLessThanOrEqual(afterVideo + 10_001);
		const claim = await runWithDatabaseClient(client, () =>
			claimVideoProviderSubmission({
				jobId: video.jobId,
				callbackTokenHash: "test",
				providerModelId: "test",
				ruleVersion: "test",
			}),
		);
		expect(claim).toMatchObject({ deferred: true, retryAfterMs: expect.any(Number) });
		expect(await client.generationAttempt.count({ where: { jobId: video.jobId } })).toBe(0);

		const [a, b] = await Promise.all([f.makeInput(), f.makeInput()]);
		const [jobA, jobB, replayA] = await Promise.all([image(a), image(b), image(a)]);
		expect(replayA).toBe(jobA);
		expect(jobA).not.toBe(jobB);
		const [third, fourth] = (await Promise.all([read(jobA), read(jobB)]))
			.map((job) => job!.dispatchEligibleAt!.getTime())
			.sort((x, y) => x - y);
		const afterImages = await clock();
		for (const [time, delay] of [
			[third!, 20_000],
			[fourth!, 30_000],
		] as const) {
			expect(time).toBeGreaterThanOrEqual(afterVideo + delay - 1);
			expect(time).toBeLessThanOrEqual(afterImages + delay + 1);
		}
		for (const id of [jobA, jobB]) {
			const event = await client.outboxEvent.findUniqueOrThrow({
				where: { dedupeKey: `generation-dispatch:${id}:0` },
			});
			expect(event).toMatchObject({
				availableAt: (await read(id))!.dispatchEligibleAt,
				status: "PENDING",
				attempts: 0,
				payload: { jobId: id, version: 0 },
			});
			expect(scheduled.get(id)).toBe(event.availableAt.getTime());
			expect(await client.outboxEvent.count({ where: { aggregateId: id } })).toBe(1);
		}
		const due = (await read(jobA))!.dispatchEligibleAt;
		expect((await read(await image(a)))!.dispatchEligibleAt).toEqual(due);
		expect(
			await client.creditAccount.findUniqueOrThrow({ where: { id: f.account.id } }),
		).toMatchObject({ freeGenerationCount: 4 });
		expect(await getCreditInvariantReport(f.account.id, client)).toMatchObject({ valid: true });
	});

	it("reserves normal GIF credits for a granted admin and preserves accepted replay after revocation", async () => {
		const f = await fixture({ amount: 100n, catalogSelection: adminGifSelection });
		const grant = await grantAdminImageTestAccess(f.ownerId);
		const created = await createGenerationJobTransaction(f.input, client);
		expect(created).toMatchObject({
			replayed: false,
			job: { creditsReserved: 57n },
			reservation: { amount: 57n, status: "ACTIVE" },
		});
		expect(await getCreditInvariantReport(f.account.id, client)).toMatchObject({
			valid: true,
			account: { spendable: 43n, reserved: 57n, debt: 0n },
		});
		await client.runtimeConfigOverride.update({ where: { id: grant.id }, data: { active: false } });
		await expect(createGenerationJobTransaction(f.input, client)).resolves.toMatchObject({
			replayed: true,
			job: { id: created.job.id },
			reservation: { id: created.reservation.id },
		});
		await expect(createGenerationJobTransaction(await f.makeInput(), client)).rejects.toThrow(
			"ENTITLEMENT_REQUIRED",
		);
	});
	it.each(["non-admin", "banned", "anonymous", "expired"] as const)(
		"rejects %s administrator test access without reserving credits",
		async (reason) => {
			const f = await fixture({ catalogSelection: adminGifSelection });
			const grant = await grantAdminImageTestAccess(f.ownerId);
			if (reason === "expired")
				await client.runtimeConfigOverride.update({
					where: { id: grant.id },
					data: {
						value: {
							version: 1,
							skuKeys: ["gpt-image-2-6-sunburst-1k"],
							expiresAt: new Date(Date.now() - 1_000).toISOString(),
						},
					},
				});
			else
				await client.user.update({
					where: { id: f.ownerId },
					data:
						reason === "non-admin"
							? { role: "user" }
							: reason === "banned"
								? { banned: true }
								: { isAnonymous: true },
				});
			await expect(createGenerationJobTransaction(f.input, client)).rejects.toThrow(
				"ENTITLEMENT_REQUIRED",
			);
			expect(await client.creditReservation.count({ where: { accountId: f.account.id } })).toBe(0);
		},
	);

	it.each(["media.generation.enabled", "media.model.image-nano-banana-2-lite.enabled"])(
		"rejects %s changed after the approved quote, without job/reservation/outbox",
		async (key) => {
			const f = await fixture();
			const flag = await disable(key);
			try {
				await expect(createGenerationJobTransaction(f.input, client)).rejects.toThrow(
					"MODEL_DISABLED",
				);
				expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(0);
				expect(await client.creditReservation.count({ where: { accountId: f.account.id } })).toBe(
					0,
				);
			} finally {
				await client.runtimeConfigOverride.delete({ where: { id: flag.id } });
			}
		},
	);
	it("rejects an unused premium quote after its subscription ended despite valid credits", async () => {
		const f = await fixture({ catalogSelection: sunburstSelection });
		const subscription = await subscribeOwner(f.ownerId);
		await client.subscription.update({
			where: { id: subscription.id },
			data: { refundTerminationRequestedAt: new Date() },
		});
		await expect(createGenerationJobTransaction(f.input, client)).rejects.toThrow(
			"ENTITLEMENT_REQUIRED",
		);
		expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(0);
		expect(await client.creditReservation.count({ where: { accountId: f.account.id } })).toBe(0);
		expect(await getCreditInvariantReport(f.account.id, client)).toMatchObject({
			valid: true,
			account: { spendable: 100n, reserved: 0n, debt: 0n },
		});
	});
	it.each(["ACTIVE", "CANCELED", "PAST_DUE"] as const)(
		"admits premium 4K with a paid %s subscription and valid grant credits",
		async (status) => {
			const f = await fixture({
				amount: 377n,
				catalogSelection: {
					...sunburstSelection,
					input: { ...sunburstSelection.input, skuKey: "gpt-image-2-5-sunburst-4k" },
				},
			});
			const subscription = await subscribeOwner(f.ownerId);
			await client.subscription.update({
				where: { id: subscription.id },
				data: {
					status,
					...(status === "PAST_DUE"
						? {
								currentPeriodEnd: new Date(Date.now() - 1_000),
								graceEndsAt: new Date(Date.now() + 60_000),
							}
						: {}),
				},
			});
			await expect(createGenerationJobTransaction(f.input, client)).resolves.toMatchObject({
				replayed: false,
				job: { creditsReserved: 17n },
				reservation: { amount: 17n, status: "ACTIVE" },
			});
			expect(await getCreditInvariantReport(f.account.id, client)).toMatchObject({
				valid: true,
				account: { spendable: 360n, reserved: 17n, debt: 0n },
			});
		},
	);
	it("rejects a premium image from a non-subscriber grant without reserving credits", async () => {
		const f = await fixture({ amount: 377n, catalogSelection: sunburstSelection });
		expect(
			await client.subscription.count({ where: { ownerType: "USER", ownerId: f.ownerId } }),
		).toBe(0);
		await expect(createGenerationJobTransaction(f.input, client)).rejects.toThrow(
			"ENTITLEMENT_REQUIRED",
		);
		expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(0);
		expect(await client.creditReservation.count({ where: { accountId: f.account.id } })).toBe(0);
		expect(await getCreditInvariantReport(f.account.id, client)).toMatchObject({
			valid: true,
			account: { spendable: 377n, reserved: 0n, debt: 0n },
		});
	});
	it("keeps accepted premium work and its ledger replay stable after subscription expiry", async () => {
		const f = await fixture({ amount: 377n, catalogSelection: sunburstSelection });
		const subscription = await subscribeOwner(f.ownerId);
		expect(f.catalogQuote).toMatchObject({ credits: 7n, costMicros: 30_000n });
		const created = await createGenerationJobTransaction(f.input, client);
		expect(created).toMatchObject({
			replayed: false,
			job: { status: "RESERVED", creditsReserved: 7n },
			reservation: { amount: 7n, status: "ACTIVE" },
		});
		expect(created.creditUpdate).toEqual(
			await client.creditAccount.findUniqueOrThrow({
				where: { id: f.account.id },
				select: { version: true, spendableCredits: true, reservedCredits: true },
			}),
		);
		await client.subscription.update({
			where: { id: subscription.id },
			data: { refundTerminationRequestedAt: new Date() },
		});
		await expect(createGenerationJobTransaction(f.input, client)).resolves.toMatchObject({
			replayed: true,
			job: { id: created.job.id },
			reservation: { id: created.reservation.id },
		});
		expect(await getCreditInvariantReport(f.account.id, client)).toMatchObject({
			valid: true,
			account: { spendable: 370n, reserved: 7n, debt: 0n },
		});

		// Exercise a definite failure before provider submission using the real job and ledger APIs.
		await expect(
			transitionGenerationJob(
				{
					jobId: created.job.id,
					expectedStatuses: ["RESERVED"],
					expectedVersion: created.job.version,
					nextStatus: "FAILED",
					failureCode: "TEST_BEFORE_PROVIDER_FAILURE",
				},
				client,
			),
		).resolves.toMatchObject({ applied: true, job: { status: "FAILED" } });
		const release = {
			reservationId: created.reservation.id,
			referenceKey: `job:${created.job.id}:test-failure-release`,
		};
		const released = await releaseCredits(release, client);
		expect(released).toMatchObject({ status: "RELEASED", releasedAmount: 7n });
		await expect(releaseCredits(release, client)).resolves.toEqual(released);
		await expect(createGenerationJobTransaction(f.input, client)).resolves.toMatchObject({
			replayed: true,
			job: { id: created.job.id, status: "FAILED" },
			reservation: { id: created.reservation.id, status: "RELEASED" },
		});
		expect(await getCreditInvariantReport(f.account.id, client)).toMatchObject({
			valid: true,
			account: { spendable: 377n, reserved: 0n, debt: 0n },
			ledger: { reserved: 7n, released: 7n, settled: 0n },
		});
		expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(1);
		expect(await client.generationAttempt.count({ where: { jobId: created.job.id } })).toBe(0);
		for (const type of ["RESERVE", "RELEASE"] as const)
			expect(
				await client.creditLedgerEntry.count({ where: { accountId: f.account.id, type } }),
			).toBe(1);
	});
	it.each(["expired", "refunded"] as const)(
		"rejects %s shared credits for a non-subscriber without creating image work",
		async (funding) => {
			const f = await fixture({
				amount: 377n,
				...(funding === "expired" ? { grantExpiresAt: new Date(Date.now() - 60_000) } : {}),
			});
			if (funding === "refunded")
				await refundCreditGrant(
					{
						accountId: f.account.id,
						grantReferenceKey: `${f.ownerId}:grant`,
						amount: 377n,
						referenceKey: `${f.ownerId}:refund`,
					},
					client,
				);
			await expect(createGenerationJobTransaction(f.input, client)).rejects.toThrow(
				"INSUFFICIENT_CREDITS",
			);
			expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(0);
			expect(await client.creditReservation.count({ where: { accountId: f.account.id } })).toBe(0);
		},
	);
	it("admits multiple funded requests for one account and keeps each replay stable", async () => {
		const f = await fixture();
		const inputs = [f.input, await f.makeInput()];
		const results = await Promise.all(
			inputs.map((input) => createGenerationJobTransaction(input, client)),
		);
		expect(results).toHaveLength(2);
		expect(results.every((result) => !result.replayed)).toBe(true);
		const flag = await disable("media.generation.enabled");
		try {
			for (const input of inputs) {
				await expect(createGenerationJobTransaction(input, client)).resolves.toMatchObject({
					replayed: true,
				});
			}
		} finally {
			await client.runtimeConfigOverride.delete({ where: { id: flag.id } });
		}
		expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(2);
		expect(
			await client.creditReservation.count({
				where: { accountId: f.account.id, status: "ACTIVE" },
			}),
		).toBe(2);
		expect(
			await client.creditLedgerEntry.count({ where: { accountId: f.account.id, type: "RESERVE" } }),
		).toBe(2);
		expect(
			await client.creditAccount.findUniqueOrThrow({ where: { id: f.account.id } }),
		).toMatchObject({ reservedCredits: 10n, spendableCredits: 90n });
	});
	it("admits 32 independently funded accounts without executing provider work", async () => {
		const fixtures: Awaited<ReturnType<typeof fixture>>[] = [];
		// Seed each ledger independently; the admission race below remains concurrent.
		for (let index = 0; index < 32; index += 1) fixtures.push(await fixture());
		const results = await Promise.all(
			fixtures.map((f) => createGenerationJobTransaction(f.input, client)),
		);
		expect(results.every((result) => !result.replayed)).toBe(true);
		const ownerIds = fixtures.map((f) => f.ownerId),
			accountIds = fixtures.map((f) => f.account.id);
		expect(await client.generationJob.count({ where: { ownerId: { in: ownerIds } } })).toBe(32);
		expect(
			await client.creditReservation.count({
				where: { accountId: { in: accountIds }, status: "ACTIVE" },
			}),
		).toBe(32);
		expect(
			await client.creditLedgerEntry.count({
				where: { accountId: { in: accountIds }, type: "RESERVE" },
			}),
		).toBe(32);
	}, 30_000);
	it.each([
		["balance", 4n, "INSUFFICIENT_CREDITS"],
		["debt", 100n, "CREDIT_DEBT_OUTSTANDING"],
	] as const)(
		"rechecks %s after approval and rolls the job back",
		async (kind, amount, message) => {
			const f = await fixture({ amount });
			if (kind === "debt")
				await client.creditAccount.update({
					where: { id: f.account.id },
					data: { creditDebt: 10n },
				});
			await expect(createGenerationJobTransaction(f.input, client)).rejects.toThrow(message);
			expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(0);
			expect(
				await client.creditLedgerEntry.count({
					where: { accountId: f.account.id, type: "RESERVE" },
				}),
			).toBe(0);
		},
	);
	it("rechecks input bytes against the current plan before reservation", async () => {
		const f = await fixture({ assetBytes: 20_000_000n });
		await expect(createGenerationJobTransaction(f.input, client)).rejects.toThrow(
			"INPUT_TOO_LARGE",
		);
		expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(0);
	});
});
