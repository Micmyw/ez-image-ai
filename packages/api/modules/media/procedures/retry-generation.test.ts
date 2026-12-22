/* oxlint-disable typescript/unbound-method -- assertions target dependency-injected Vitest mocks */
import { MEDIA_VERIFICATION_POLICY_VERSION, MEDIA_VERIFICATION_RULE_VERSION } from "@repo/ai";
import {
	IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
	IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
} from "@repo/config/image-pass";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@repo/auth", () => ({
	auth: { api: { getSession: vi.fn() } },
}));
vi.mock("@repo/database/media-editor", () => ({
	claimGenerationRetryRequest: vi.fn(),
	completeGenerationRetryRequest: vi.fn(),
	createGenerationRetryQuoteCheckpoint: vi.fn(),
	createGenerationJobTransaction: vi.fn(),
	failGenerationRetryRequest: vi.fn(),
	resumeGenerationRetryRequest: vi.fn(),
}));
vi.mock("@repo/database/client", () => ({
	db: {
		auditLog: { create: vi.fn() },
		generationJob: { findFirst: vi.fn() },
		generationQuote: { findUnique: vi.fn() },
	},
}));
vi.mock("@repo/logs", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: vi.fn() }));

import { maximumMediaStorageBytes } from "../lib/storage-limits";
import { TEXT_MODERATION_RULE_VERSION } from "../lib/text-moderation";
import { retryGenerationForUser, type RetryGenerationDependencies } from "./retry-generation";

const SOURCE_ASSET_ID = "asset_01J5ABCD1234EFGH5678JKLMNP";
const EDIT_SESSION_ID = "edit-session-1";
const PARENT_JOB_ID = "parent-job-1";

afterEach(() => vi.unstubAllEnvs());

const source = {
	id: "source-job-1",
	productKey: "image-nano-banana-2-lite",
	serviceClass: "STANDARD" as const,
	editSessionId: null,
	parentJobId: null,
	editSession: null,
	quote: {
		credits: 5n,
		pricingSnapshot: {},
		inputSnapshot: {
			kind: "image-to-image",
			prompt: "  A current prompt  ",
			skuKey: "nano-banana-2-lite-1k",
			aspectRatio: "auto",
			sourceAssetId: SOURCE_ASSET_ID,
		},
		moderationDecision: "ALLOW",
		moderationProvider: "legacy-provider",
		moderationRuleVersion: "stale-rule",
		moderationReasonCode: "STALE_ALLOW",
	},
	assets: [{ assetId: SOURCE_ASSET_ID, assetChecksum: "1".repeat(64) }],
};

const checkpointQuote = {
	id: "quote-1",
	ownerType: "USER" as const,
	ownerId: "user-1",
	submittedByUserId: "user-1",
	productKey: "image-nano-banana-2-lite",
	catalogVersion: "2026-09-07.2",
	pricingVersion: "2026-09-07.2",
	credits: 5n,
	costMicros: 20_000n,
	inputSnapshot: {
		kind: "image-to-image",
		prompt: "A current prompt",
		sourceAssetId: SOURCE_ASSET_ID,
		skuKey: "nano-banana-2-lite-1k",
		aspectRatio: "auto",
	},
	pricingSnapshot: {
		credits: 5,
		maximumJobCostMicros: 5_000_000,
		skuKey: "nano-banana-2-lite-1k",
	},
	expiresAt: new Date("2026-08-23T00:10:00.000Z"),
	moderationDecision: "ALLOW",
	moderationProvider: "test",
	moderationRuleVersion: TEXT_MODERATION_RULE_VERSION,
	moderationReasonCode: "TEST_ALLOW",
	inputFingerprint: "f".repeat(64),
};

const retryOperation = {
	sourceJobId: "source-job-1",
	productKey: "image-nano-banana-2-lite",
	normalizedInput: {
		kind: "image-to-image" as const,
		prompt: "A current prompt",
		sourceAssetId: SOURCE_ASSET_ID,
		skuKey: "nano-banana-2-lite-1k" as const,
		aspectRatio: "auto" as const,
	},
	inputAssets: [{ assetId: SOURCE_ASSET_ID, assetChecksum: "1".repeat(64) }],
	catalogVersion: "2026-09-07.2",
	pricingVersion: "2026-09-07.2",
	credits: "5",
	costMicros: "20000",
	pricingSnapshot: {
		credits: 5,
		maximumJobCostMicros: 5_000_000,
		skuKey: "nano-banana-2-lite-1k",
	},
	moderationProvider: "test",
	moderationRuleVersion: TEXT_MODERATION_RULE_VERSION,
	assetModerationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
	assetModerationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
};

function dependencies(
	overrides: Partial<RetryGenerationDependencies> = {},
): RetryGenerationDependencies {
	return {
		now: () => new Date("2026-08-23T00:00:00.000Z"),
		resumeRequest: vi.fn(async () => null),
		findSource: vi.fn(async () => source),
		assertAllowed: vi.fn(async () => undefined),
		claimRequest: vi.fn(async () => ({
			outcome: "CLAIMED" as const,
			requestId: "request-1",
			leaseToken: "lease-1",
			operation: retryOperation,
		})),
		createAdapter: vi.fn(() => ({
			provider: "test" as const,
			adapter: {
				moderateText: vi.fn(async ({ ruleVersion }: { text: string; ruleVersion: string }) => ({
					decision: "ALLOW" as const,
					reasonCode: "TEST_ALLOW",
					ruleVersion,
				})),
			},
		})),
		persistApproved: vi.fn(async () => ({ id: "quote-1" })),
		findCheckpointQuote: vi.fn(async () => checkpointQuote),
		createJob: vi.fn(async () => ({
			job: {
				id: "result-job-1",
				status: "RESERVED" as const,
				version: 0,
				createdAt: new Date("2026-12-12T01:00:00Z"),
				creditsReserved: 4n,
			},
			reservation: { id: "reservation-1", amount: 4n, status: "ACTIVE" as const },
			replayed: false,
			continuationEventIds: ["retry-event"],
		})),
		completeRequest: vi.fn(async () => true),
		failRequest: vi.fn(async () => true),
		getJob: vi.fn(async () => ({ id: "result-job-1", status: "PROVIDER_RUNNING" })),
		dispatch: vi.fn(async () => undefined),
		...overrides,
	};
}

describe("retryGenerationForUser", () => {
	it("preserves both approved receipts, asset order, and checksums through a durable retry", async () => {
		const first = {
			v: 1 as const,
			ownerId: "user-1",
			assetId: crypto.randomUUID(),
			contentType: "image/png" as const,
			bytes: 100,
			checksum: "a".repeat(64),
			createdAt: "2026-08-22T23:00:00.000Z",
			expiresAt: "2026-08-23T23:00:00.000Z",
		};
		const second = { ...first, assetId: crypto.randomUUID(), checksum: "b".repeat(64) };
		const inputAssets = [first, second].map((ref) => ({
			assetId: ref.assetId,
			assetChecksum: ref.checksum,
		}));
		const pairSource = {
			...source,
			editSessionId: EDIT_SESSION_ID,
			editSession: { ownerType: "USER", ownerId: "user-1", rootAssetId: first.assetId },
			quote: {
				...source.quote,
				inputSnapshot: {
					...source.quote.inputSnapshot,
					sourceAssetId: first.assetId,
					referenceAssetId: second.assetId,
					temporaryReference: first,
					referenceTemporary: second,
					editContext: { kind: "ROOT", rootAssetId: first.assetId },
				},
			},
			assets: inputAssets,
		};
		const claimRequest = vi.fn<RetryGenerationDependencies["claimRequest"]>(
			async ({ operation }) => ({
				outcome: "CLAIMED" as const,
				requestId: "request",
				leaseToken: "lease",
				operation,
			}),
		);
		const deps = dependencies({ findSource: vi.fn(async () => pairSource), claimRequest });
		const request = { jobId: source.id, idempotencyKey: "retry-pair" };
		await retryGenerationForUser("user-1", request, deps);
		const operation = claimRequest.mock.calls[0]![0].operation;
		const edit = { kind: "ROOT_RETRY", editSessionId: EDIT_SESSION_ID, rootAssetId: first.assetId };
		expect(operation).toMatchObject({
			temporaryReference: first,
			referenceTemporary: second,
			inputAssets,
			editContext: edit,
		});
		expect(operation.normalizedInput).not.toHaveProperty("referenceTemporary");
		expect(deps.assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({ temporaryReference: first, referenceTemporary: second }),
		);
		expect(vi.mocked(deps.persistApproved).mock.calls[0]![0].quote.inputSnapshot).toMatchObject({
			sourceAssetId: first.assetId,
			referenceAssetId: second.assetId,
			temporaryReference: first,
			referenceTemporary: second,
			editContext: edit,
		});
		expect(deps.createJob).toHaveBeenCalledWith(
			expect.objectContaining({
				inputAssetIds: [first.assetId, second.assetId],
				expectedInputAssets: inputAssets,
				edit,
			}),
		);
		for (const change of [
			{ inputAssets: [...inputAssets].reverse() },
			{ inputAssets: inputAssets.slice(0, 1) },
			{ referenceTemporary: { ...second, checksum: first.checksum } },
			{ referenceTemporary: { ...second, ownerId: "foreign" } },
		]) {
			const resumed = dependencies({
				resumeRequest: vi.fn(async () => ({
					outcome: "CLAIMED" as const,
					requestId: "request",
					leaseToken: "lease",
					quoteId: "old-quote",
					operation: { ...operation, ...change },
				})),
			});
			await expect(retryGenerationForUser("user-1", request, resumed)).rejects.toThrow(
				/NOT_FOUND|ASSET_NOT_READY|TEMPORARY_REFERENCE_INVALID/,
			);
			expect(resumed.assertAllowed).not.toHaveBeenCalled();
			expect(resumed.createJob).not.toHaveBeenCalled();
		}
	});
	it.each([4n, 6n])(
		"rejects an outdated credit price of %s before claiming or moderating",
		async (credits) => {
			const deps = dependencies({
				findSource: vi.fn(async () => ({
					...source,
					productKey: "image-nano-banana-2-lite",
					quote: {
						...source.quote,
						credits,
						inputSnapshot: {
							...source.quote.inputSnapshot,
							skuKey: "nano-banana-2-lite-1k",
							aspectRatio: "auto",
						},
					},
				})),
			});
			await expect(
				retryGenerationForUser(
					"user-1",
					{ jobId: source.id, idempotencyKey: "retry-repriced" },
					deps,
				),
			).rejects.toThrow("PRICE_CHANGED");
			expect(deps.claimRequest).not.toHaveBeenCalled();
			expect(deps.createAdapter).not.toHaveBeenCalled();
			expect(deps.persistApproved).not.toHaveBeenCalled();
			expect(deps.createJob).not.toHaveBeenCalled();
			expect(deps.dispatch).not.toHaveBeenCalled();
		},
	);
	it("keeps an explicitly selected pass through retry authorization and the frozen quote", async () => {
		vi.stubEnv("MEDIA_ENABLED_PROVIDERS", "kie");
		vi.stubEnv("MEDIA_GENERATION_ENABLED", "true");
		const deps = dependencies({
			findSource: vi.fn(async () => ({
				...source,
				fundingSource: "IMAGE_PASS",
				imagePassReservation: { status: "RELEASED" },
				quote: { ...source.quote, credits: 4n },
			})),
			claimRequest: vi.fn(async ({ operation }) => ({
				outcome: "CLAIMED" as const,
				requestId: "pass-retry",
				leaseToken: "pass-lease",
				operation,
			})),
		});
		await retryGenerationForUser(
			"user-1",
			{ jobId: source.id, idempotencyKey: "pass-retry", fundingSource: "IMAGE_PASS" },
			deps,
		);
		expect(deps.resumeRequest).toHaveBeenCalledWith(
			expect.objectContaining({ expectedFundingSource: "IMAGE_PASS" }),
		);
		expect(deps.assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({ fundingSource: "IMAGE_PASS" }),
		);
		expect(deps.createJob).toHaveBeenCalledWith(
			expect.objectContaining({ validateCurrentEligibility: true }),
		);
		expect(deps.persistApproved).toHaveBeenCalledWith(
			expect.objectContaining({
				quote: expect.objectContaining({
					pricingSnapshot: expect.objectContaining({
						fundingSource: "IMAGE_PASS",
						imagePassUnits: 1,
					}),
				}),
			}),
		);
	});
	it("keeps the paid-template requirement when rebuilding a basic-model retry", async () => {
		const deps = dependencies({
			findSource: vi.fn(async () => ({
				...source,
				quote: { ...source.quote, pricingSnapshot: { requiresPaidImageAccess: true } },
			})),
			claimRequest: vi.fn(async ({ operation }) => ({
				outcome: "CLAIMED" as const,
				requestId: "paid-retry",
				leaseToken: "lease",
				operation,
			})),
			assertAllowed: vi.fn(async () => {
				throw new Error("ENTITLEMENT_REQUIRED");
			}),
		});
		await expect(
			retryGenerationForUser("user-1", { jobId: source.id, idempotencyKey: "paid-retry" }, deps),
		).rejects.toThrow("ENTITLEMENT_REQUIRED");
		expect(deps.claimRequest).toHaveBeenCalledWith(
			expect.objectContaining({
				operation: expect.objectContaining({
					pricingSnapshot: expect.objectContaining({ requiresPaidImageAccess: true }),
				}),
			}),
		);
		expect(deps.assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({ requiresPaidImageAccess: true }),
		);
		expect(deps.persistApproved).not.toHaveBeenCalled();
		expect(deps.createJob).not.toHaveBeenCalled();
	});
	it.each([
		undefined,
		IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
		IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
	])(
		"preserves the source pass benefit policy when rebuilding a retry %j",
		async (imagePassBenefitPolicy) => {
			vi.stubEnv("MEDIA_ENABLED_PROVIDERS", "kie");
			vi.stubEnv("MEDIA_GENERATION_ENABLED", "true");
			const deps = dependencies({
				findSource: vi.fn(async () => ({
					...source,
					fundingSource: "IMAGE_PASS",
					imagePassReservation: { status: "RELEASED" },
					quote: {
						...source.quote,
						pricingSnapshot: {
							fundingSource: "IMAGE_PASS",
							...(imagePassBenefitPolicy === undefined ? {} : { imagePassBenefitPolicy }),
						},
					},
				})),
				claimRequest: vi.fn(async ({ operation }) => ({
					outcome: "CLAIMED" as const,
					requestId: "pass-retry",
					leaseToken: "pass-lease",
					operation,
				})),
			});
			await retryGenerationForUser(
				"user-1",
				{ jobId: source.id, idempotencyKey: "pass-retry", fundingSource: "IMAGE_PASS" },
				deps,
			);
			const operation = vi.mocked(deps.claimRequest).mock.calls[0]![0].operation;
			if (imagePassBenefitPolicy === undefined)
				expect(operation.pricingSnapshot).not.toHaveProperty("imagePassBenefitPolicy");
			else
				expect(operation.pricingSnapshot).toHaveProperty(
					"imagePassBenefitPolicy",
					imagePassBenefitPolicy,
				);
			expect(deps.assertAllowed).toHaveBeenCalledWith(
				expect.objectContaining({ imagePassBenefitPolicy }),
			);
		},
	);
	it("does not retry a pass job whose previous unit is still held", async () => {
		const deps = dependencies({
			findSource: vi.fn(async () => ({
				...source,
				fundingSource: "IMAGE_PASS",
				imagePassReservation: { status: "ACTIVE" },
			})),
		});
		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: source.id, idempotencyKey: "held-pass", fundingSource: "IMAGE_PASS" },
				deps,
			),
		).rejects.toThrow("IMAGE_PASS_UNAVAILABLE");
		expect(deps.claimRequest).not.toHaveBeenCalled();
		expect(deps.createJob).not.toHaveBeenCalled();
	});
	it("refuses a resumed retry that changes the selected funding source", async () => {
		const deps = dependencies({
			resumeRequest: vi.fn(async () => ({
				outcome: "CLAIMED" as const,
				requestId: "retry",
				leaseToken: "lease",
				operation: retryOperation,
			})),
		});
		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: source.id, idempotencyKey: "changed-funding", fundingSource: "IMAGE_PASS" },
				deps,
			),
		).rejects.toThrow("GENERATION_FUNDING_CONFLICT");
		expect(deps.assertAllowed).not.toHaveBeenCalled();
		expect(deps.createJob).not.toHaveBeenCalled();
	});
	it.each(["image-fast", "image-quality"])(
		"does not substitute a new SKU for a retired %s job",
		async (productKey) => {
			const deps = dependencies({ findSource: vi.fn(async () => ({ ...source, productKey })) });
			await expect(
				retryGenerationForUser(
					"user-1",
					{ jobId: source.id, idempotencyKey: `retry-${productKey}` },
					deps,
				),
			).rejects.toThrow("MODEL_DISABLED");
			expect(deps.claimRequest).not.toHaveBeenCalled();
			expect(deps.createJob).not.toHaveBeenCalled();
		},
	);

	it.each(["image-to-image", "text-to-image"] as const)(
		"preserves the exact legal SKU and aspect ratio for a current Kie %s retry",
		async (kind) => {
			vi.stubEnv("MEDIA_ENABLED_PROVIDERS", "kie");
			vi.stubEnv("MEDIA_GENERATION_ENABLED", "true");
			const claimRequest = vi.fn(
				async (claimInput: Parameters<RetryGenerationDependencies["claimRequest"]>[0]) => ({
					outcome: "CLAIMED" as const,
					requestId: "request-current-gpt-4k",
					leaseToken: "lease-current-gpt-4k",
					operation: claimInput.operation,
				}),
			);
			const deps = dependencies({
				findSource: vi.fn(async () => ({
					...source,
					productKey: "image-gpt-image-2",
					assets: kind === "image-to-image" ? source.assets : [],
					quote: {
						...source.quote,
						credits: 17n,
						inputSnapshot: {
							kind,
							submissionFingerprint: "a".repeat(64),
							prompt: source.quote.inputSnapshot.prompt,
							...(kind === "image-to-image" ? { sourceAssetId: SOURCE_ASSET_ID } : {}),
							skuKey: "gpt-image-2-4k",
							aspectRatio: "16:9",
						},
					},
				})),
				claimRequest,
			});

			await retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-current-gpt-4k" },
				deps,
			);

			expect(claimRequest.mock.calls[0]?.[0].operation).toMatchObject({
				productKey: "image-gpt-image-2",
				credits: "17",
				costMicros: "80000",
				normalizedInput: expect.objectContaining({
					skuKey: "gpt-image-2-4k",
					aspectRatio: "16:9",
				}),
				pricingSnapshot: expect.objectContaining({ skuKey: "gpt-image-2-4k" }),
			});
			expect(claimRequest.mock.calls[0]?.[0].operation.normalizedInput).not.toHaveProperty(
				"submissionFingerprint",
			);
			if (kind === "text-to-image") {
				expect(deps.createJob).toHaveBeenCalledWith(
					expect.objectContaining({ inputAssetIds: [], expectedInputAssets: [] }),
				);
				expect(claimRequest.mock.calls[0]?.[0].operation.pricingSnapshot).toMatchObject({
					routeGraph: { allowedRoutes: [{ providerModelId: "gpt-image-2-text-to-image" }] },
				});
			}
		},
	);

	it.each([
		{ providerModelId: "must-not-be-trusted" },
		{ temporaryReference: { assetId: SOURCE_ASSET_ID } },
		{ submissionFingerprint: "not-a-valid-digest" },
	])("keeps strict validation of unrelated private input fields %j", async (extra) => {
		const claimRequest = vi.fn();
		const deps = dependencies({
			findSource: vi.fn(async () => ({
				...source,
				quote: {
					...source.quote,
					inputSnapshot: {
						...source.quote.inputSnapshot,
						editContext: { kind: "ROOT", rootAssetId: SOURCE_ASSET_ID },
						submissionFingerprint: "a".repeat(64),
						...extra,
					},
				},
			})),
			claimRequest,
		});

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-forged-input-field" },
				deps,
			),
		).rejects.toThrow(/unrecognized key/i);
		expect(claimRequest).not.toHaveBeenCalled();
	});

	it("rejects a guest-service source before creating retry state or dispatching work", async () => {
		const deps = dependencies({
			findSource: vi.fn(async () => ({ ...source, serviceClass: "GUEST_SLOW" as const })),
		});

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-guest-operation" },
				deps,
			),
		).rejects.toThrow("NOT_FOUND");
		expect(deps.claimRequest).not.toHaveBeenCalled();
		expect(deps.createAdapter).not.toHaveBeenCalled();
		expect(deps.assertAllowed).not.toHaveBeenCalled();
		expect(deps.createJob).not.toHaveBeenCalled();
		expect(deps.dispatch).not.toHaveBeenCalled();
	});

	it("replays a completed retry before resolving a retired product or current policy", async () => {
		const moderateText = vi.fn();
		const deps = dependencies({
			findSource: vi.fn(async () => {
				throw new Error("current product lookup must not run for a terminal replay");
			}),
			resumeRequest: vi.fn(async () => ({
				outcome: "SUCCEEDED" as const,
				requestId: "request-1",
				resultJobId: "result-job-1",
			})),
			createAdapter: () => ({
				provider: "test",
				adapter: { moderateText },
			}),
		} as never);

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-operation-1" },
				deps,
			),
		).resolves.toEqual({ jobId: "result-job-1", status: "PROVIDER_RUNNING", replayed: true });
		expect(deps.findSource).not.toHaveBeenCalled();
		expect(deps.claimRequest).not.toHaveBeenCalled();
		expect(moderateText).not.toHaveBeenCalled();
		expect(deps.createJob).not.toHaveBeenCalled();
	});

	it("ignores stale source evidence and moderates the current prompt and policy once", async () => {
		vi.stubEnv("MEDIA_DAILY_PROVIDER_COST_BUDGET_MICROS", "250000000");
		const moderateText = vi.fn(async ({ ruleVersion }: { text: string; ruleVersion: string }) => ({
			decision: "ALLOW" as const,
			reasonCode: "TEST_ALLOW",
			ruleVersion,
		}));
		const deps = dependencies({
			createAdapter: () => ({ provider: "test", adapter: { moderateText } }),
		});

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-operation-1" },
				deps,
			),
		).resolves.toEqual({ jobId: "result-job-1", status: "RESERVED", replayed: false });
		expect(deps.dispatch).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				continuationEventIds: ["retry-event"],
				job: expect.objectContaining({ id: "result-job-1" }),
			}),
		);
		expect(vi.mocked(deps.completeRequest).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(deps.dispatch).mock.invocationCallOrder[0]!,
		);
		expect(moderateText).toHaveBeenCalledTimes(1);
		expect(moderateText).toHaveBeenCalledWith(
			expect.objectContaining({
				text: "A current prompt",
				ruleVersion: TEXT_MODERATION_RULE_VERSION,
			}),
		);
		expect(deps.claimRequest).toHaveBeenCalledWith(
			expect.objectContaining({
				operation: expect.objectContaining({
					assetModerationPolicyVersion: expect.any(String),
					assetModerationRuleVersion: expect.any(String),
					catalogVersion: "2026-12-11.1",
					costMicros: "20000",
					credits: "5",
					inputAssets: [{ assetChecksum: "1".repeat(64), assetId: SOURCE_ASSET_ID }],
					moderationProvider: "test",
					moderationRuleVersion: TEXT_MODERATION_RULE_VERSION,
					normalizedInput: {
						aspectRatio: "auto",
						kind: "image-to-image",
						prompt: "A current prompt",
						skuKey: "nano-banana-2-lite-1k",
						sourceAssetId: SOURCE_ASSET_ID,
					},
					pricingSnapshot: expect.objectContaining({
						credits: 5,
						maximumJobCostMicros: 5_000_000,
						routeGraph: expect.objectContaining({
							allowedRoutes: [expect.objectContaining({ provider: "kie" })],
							maximumRouteCostMicros: 20_000,
						}),
						settlementPolicy: {
							unitCredits: "5",
							requestedOutputCount: 1,
							maxCharge: "5",
						},
						skuKey: "nano-banana-2-lite-1k",
					}),
					pricingVersion: "2026-12-11.1",
					productKey: "image-nano-banana-2-lite",
					sourceJobId: "source-job-1",
				}),
			}),
		);
		expect(deps.persistApproved).toHaveBeenCalledWith(
			expect.objectContaining({
				requestId: "request-1",
				leaseToken: "lease-1",
			}),
		);
		expect(deps.createJob).toHaveBeenCalledWith(
			expect.objectContaining({
				expectedInputAssets: [{ assetId: SOURCE_ASSET_ID, assetChecksum: "1".repeat(64) }],
				maximumStorageBytes: maximumMediaStorageBytes(),
				validateCurrentEligibility: true,
			}),
		);
		expect(vi.mocked(deps.createJob).mock.calls[0]?.[0]).not.toHaveProperty(
			"maximumConcurrentJobs",
		);
		expect(deps.completeRequest).toHaveBeenCalledWith(
			expect.objectContaining({
				requestId: "request-1",
				leaseToken: "lease-1",
				quoteId: "quote-1",
				resultJobId: "result-job-1",
			}),
		);
	});

	it("retries a failed root edit inside its existing session with private quote-only context", async () => {
		const claimRequest = vi.fn(
			async (claimInput: Parameters<RetryGenerationDependencies["claimRequest"]>[0]) => ({
				outcome: "CLAIMED" as const,
				requestId: "request-root",
				leaseToken: "lease-root",
				operation: claimInput.operation,
			}),
		);
		const deps = dependencies({
			findSource: vi.fn(async () => ({
				...source,
				editSessionId: EDIT_SESSION_ID,
				parentJobId: null,
				editSession: {
					ownerType: "USER",
					ownerId: "user-1",
					rootAssetId: SOURCE_ASSET_ID,
				},
				quote: {
					...source.quote,
					inputSnapshot: {
						...source.quote.inputSnapshot,
						submissionFingerprint: "b".repeat(64),
						editContext: { kind: "ROOT", rootAssetId: SOURCE_ASSET_ID },
					},
				},
			})),
			claimRequest,
		});

		await retryGenerationForUser(
			"user-1",
			{ jobId: "source-job-1", idempotencyKey: "retry-root-operation" },
			deps,
		);

		const operation = claimRequest.mock.calls[0]![0].operation;
		expect(operation).toMatchObject({
			editContext: {
				kind: "ROOT_RETRY",
				editSessionId: EDIT_SESSION_ID,
				rootAssetId: SOURCE_ASSET_ID,
			},
		});
		expect(operation.normalizedInput).not.toHaveProperty("editContext");
		expect(operation.normalizedInput).not.toHaveProperty("submissionFingerprint");
		expect(deps.persistApproved).toHaveBeenCalledWith(
			expect.objectContaining({
				quote: expect.objectContaining({
					inputSnapshot: expect.objectContaining({
						editContext: {
							kind: "ROOT_RETRY",
							editSessionId: EDIT_SESSION_ID,
							rootAssetId: SOURCE_ASSET_ID,
						},
					}),
				}),
			}),
		);
		expect(deps.createJob).toHaveBeenCalledWith(
			expect.objectContaining({
				edit: {
					kind: "ROOT_RETRY",
					editSessionId: EDIT_SESSION_ID,
					rootAssetId: SOURCE_ASSET_ID,
				},
			}),
		);
	});

	it("retries a failed child as a sibling on its frozen parent branch", async () => {
		const claimRequest = vi.fn(
			async (claimInput: Parameters<RetryGenerationDependencies["claimRequest"]>[0]) => ({
				outcome: "CLAIMED" as const,
				requestId: "request-child",
				leaseToken: "lease-child",
				operation: claimInput.operation,
			}),
		);
		const deps = dependencies({
			findSource: vi.fn(async () => ({
				...source,
				editSessionId: EDIT_SESSION_ID,
				parentJobId: PARENT_JOB_ID,
				editSession: {
					ownerType: "USER",
					ownerId: "user-1",
					rootAssetId: "root-asset-1",
				},
				quote: {
					...source.quote,
					inputSnapshot: {
						...source.quote.inputSnapshot,
						editContext: {
							kind: "CHILD",
							parentJobId: PARENT_JOB_ID,
							editSessionId: EDIT_SESSION_ID,
							sourceAssetId: SOURCE_ASSET_ID,
						},
					},
				},
			})),
			claimRequest,
		});

		await retryGenerationForUser(
			"user-1",
			{ jobId: "source-job-1", idempotencyKey: "retry-child-operation" },
			deps,
		);

		const editContext = {
			kind: "CHILD",
			parentJobId: PARENT_JOB_ID,
			editSessionId: EDIT_SESSION_ID,
			sourceAssetId: SOURCE_ASSET_ID,
		};
		expect(claimRequest.mock.calls[0]![0].operation).toMatchObject({ editContext });
		expect(deps.persistApproved).toHaveBeenCalledWith(
			expect.objectContaining({
				quote: expect.objectContaining({
					inputSnapshot: expect.objectContaining({ editContext }),
				}),
			}),
		);
		expect(deps.createJob).toHaveBeenCalledWith(expect.objectContaining({ edit: editContext }));
	});

	it.each(["image-fast", "image-quality"] as const)(
		"fails a durable legacy %s checkpoint before authorization or job creation",
		async (legacyProductKey) => {
			const deps = dependencies({
				findSource: vi.fn(async () => {
					throw new Error("current source must not run for a durable resume");
				}),
				resumeRequest: vi.fn(async () => ({
					outcome: "CLAIMED" as const,
					requestId: `request-${legacyProductKey}`,
					leaseToken: `lease-${legacyProductKey}`,
					operation: {
						...retryOperation,
						productKey: legacyProductKey,
						catalogVersion: "2026-08-25.1",
						pricingVersion: "2026-08-25.1",
						credits: legacyProductKey === "image-fast" ? "4" : "10",
						costMicros: legacyProductKey === "image-fast" ? "3000" : "8000",
						normalizedInput: {
							kind: "image-to-image" as const,
							prompt: "A current prompt",
							sourceAssetId: SOURCE_ASSET_ID,
						},
					},
					quoteId: "quote-legacy",
				})),
			});

			await expect(
				retryGenerationForUser(
					"user-1",
					{ jobId: "source-job-1", idempotencyKey: `retry-${legacyProductKey}` },
					deps,
				),
			).rejects.toThrow("PRICE_CHANGED");
			expect(deps.findSource).not.toHaveBeenCalled();
			expect(deps.assertAllowed).not.toHaveBeenCalled();
			expect(deps.findCheckpointQuote).not.toHaveBeenCalled();
			expect(deps.createJob).not.toHaveBeenCalled();
			expect(deps.dispatch).not.toHaveBeenCalled();
			expect(deps.failRequest).toHaveBeenCalledWith(
				expect.objectContaining({
					requestId: `request-${legacyProductKey}`,
					errorCode: "PRICE_CHANGED",
				}),
			);
		},
	);

	it("resumes a current EzPic durable approved quote checkpoint without moderation", async () => {
		const deps = dependencies({
			findSource: vi.fn(async () => {
				throw new Error("current source and catalog must not run for a durable resume");
			}),
			resumeRequest: vi.fn(async () => ({
				outcome: "CLAIMED" as const,
				requestId: "request-1",
				leaseToken: "lease-2",
				operation: retryOperation,
				quoteId: "quote-1",
			})),
			findCheckpointQuote: vi.fn(async () => checkpointQuote),
			createAdapter: vi.fn(() => {
				throw new Error("current moderation provider must not run for a durable checkpoint");
			}),
		} as never);

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-operation-1" },
				deps,
			),
		).resolves.toEqual({ jobId: "result-job-1", status: "RESERVED", replayed: false });
		expect(deps.findSource).not.toHaveBeenCalled();
		expect(deps.claimRequest).not.toHaveBeenCalled();
		expect(deps.persistApproved).not.toHaveBeenCalled();
		expect(deps.createJob).toHaveBeenCalledWith(
			expect.objectContaining({ quoteId: "quote-1", validateCurrentEligibility: true }),
		);
	});

	it("restores frozen child edit context when resuming a durable quote checkpoint", async () => {
		const editContext = {
			kind: "CHILD" as const,
			parentJobId: PARENT_JOB_ID,
			editSessionId: EDIT_SESSION_ID,
			sourceAssetId: SOURCE_ASSET_ID,
		};
		const operation = { ...retryOperation, editContext };
		const deps = dependencies({
			resumeRequest: vi.fn(async () => ({
				outcome: "CLAIMED" as const,
				requestId: "request-child-resume",
				leaseToken: "lease-child-resume",
				operation,
				quoteId: "quote-child-resume",
			})),
			findCheckpointQuote: vi.fn(async () => ({ id: "quote-child-resume" })),
			createAdapter: vi.fn(() => {
				throw new Error("durable retry resume must not remoderate");
			}),
		} as never);

		await retryGenerationForUser(
			"user-1",
			{ jobId: "source-job-1", idempotencyKey: "retry-child-resume" },
			deps,
		);

		expect(deps.findSource).not.toHaveBeenCalled();
		expect(deps.persistApproved).not.toHaveBeenCalled();
		expect(deps.createJob).toHaveBeenCalledWith(
			expect.objectContaining({ quoteId: "quote-child-resume", edit: editContext }),
		);
	});

	it("does not call moderation when the same request is already in progress", async () => {
		const deps = dependencies({
			claimRequest: vi.fn(async () => ({
				outcome: "IN_PROGRESS" as const,
				requestId: "request-1",
			})),
		});

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-operation-1" },
				deps,
			),
		).rejects.toThrow("GENERATION_RETRY_IN_PROGRESS");
		expect(deps.createJob).not.toHaveBeenCalled();
	});

	it("replays the stored terminal error code without changing its HTTP semantics", async () => {
		const deps = dependencies({
			resumeRequest: vi.fn(async () => ({
				outcome: "FAILED" as const,
				requestId: "request-1",
				errorCode: "CONTENT_NOT_ALLOWED",
			})),
		} as never);

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-operation-1" },
				deps,
			),
		).rejects.toThrow("CONTENT_NOT_ALLOWED");
		expect(deps.findSource).not.toHaveBeenCalled();
		expect(deps.createAdapter).not.toHaveBeenCalled();
		expect(deps.createJob).not.toHaveBeenCalled();
	});

	it("records a safe terminal failure when current moderation rejects the prompt", async () => {
		const deps = dependencies({
			createAdapter: vi.fn(() => ({
				provider: "test" as const,
				adapter: {
					moderateText: vi.fn(async ({ ruleVersion }: { text: string; ruleVersion: string }) => ({
						decision: "REJECT" as const,
						reasonCode: "TEST_REJECT",
						ruleVersion,
					})),
				},
			})),
		});

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-operation-1" },
				deps,
			),
		).rejects.toThrow("TEXT_MODERATION_REJECT");
		expect(deps.failRequest).toHaveBeenCalledWith({
			requestId: "request-1",
			leaseToken: "lease-1",
			errorCode: "CONTENT_NOT_ALLOWED",
		});
		expect(deps.createJob).not.toHaveBeenCalled();
	});

	it("leaves a post-job claim recoverable when request completion loses its lease", async () => {
		const deps = dependencies({
			completeRequest: vi.fn(async () => {
				throw new Error("GENERATION_RETRY_CLAIM_LOST");
			}),
		});

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-operation-1" },
				deps,
			),
		).rejects.toThrow("GENERATION_RETRY_CLAIM_LOST");
		expect(deps.createJob).toHaveBeenCalledOnce();
		expect(deps.failRequest).not.toHaveBeenCalled();
	});

	it("keeps an idempotency race recoverable for the durable job lookup", async () => {
		const deps = dependencies({
			createJob: vi.fn(async () => {
				throw new Error("IDEMPOTENCY_CONFLICT");
			}),
		});

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-operation-1" },
				deps,
			),
		).rejects.toThrow("IDEMPOTENCY_CONFLICT");
		expect(deps.failRequest).not.toHaveBeenCalled();
	});

	it("returns a durably recovered job when create-job commit acknowledgement is lost", async () => {
		const resumeRequest = vi
			.fn()
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({
				outcome: "SUCCEEDED" as const,
				requestId: "request-1",
				resultJobId: "result-job-1",
			});
		const deps = dependencies({
			resumeRequest,
			createJob: vi.fn(async () => {
				throw new Error("connection terminated after COMMIT");
			}),
		});

		await expect(
			retryGenerationForUser(
				"user-1",
				{ jobId: "source-job-1", idempotencyKey: "retry-operation-1" },
				deps,
			),
		).resolves.toEqual({
			jobId: "result-job-1",
			status: "PROVIDER_RUNNING",
			replayed: true,
		});
		expect(resumeRequest).toHaveBeenCalledTimes(2);
		expect(deps.failRequest).not.toHaveBeenCalled();
	});
});
