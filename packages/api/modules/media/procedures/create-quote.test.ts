import { IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY } from "@repo/config/image-pass";
import { findGenerationSubmissionQuote } from "@repo/database/media-editor";
import { fingerprintGenerationQuoteSecurityPayload } from "@repo/database/media-quotes";
import { afterEach, describe, expect, it, vi } from "vitest";

const timingLog = vi.hoisted(() => vi.fn());
vi.mock("@repo/logs", () => ({ logger: { info: timingLog } }));

vi.mock("@repo/database/client", () => ({
	getRequestSqlDatabase: () => ({}),
	getSnapshotReader: () => ({}),
	db: {},
}));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/media-editor", () => ({
	findGenerationSubmissionQuote: vi.fn(),
	recordTextModerationOutcome: vi.fn(),
	findEligibleImageEditParentForOwner: vi.fn(),
	createGenerationJobTransaction: vi.fn(),
	unexpiredStorageReservations: () => ({}),
}));

import { toMediaOrpcError } from "../lib/errors";
import { createFlowTiming } from "../lib/flow-timing";
import { guardGenerationRequest } from "../lib/generation-authorization";
import { readSubmissionQuote } from "../lib/generation-submission-identity";
import { signTemporaryReference } from "../lib/temporary-reference-token";
import { TEXT_MODERATION_RULE_VERSION } from "../lib/text-moderation";
import { createQuoteInputSchema } from "../types";
import { createQuoteForUser, prepareGenerationQuoteForUser } from "./create-quote";
import { submitGenerationForUser } from "./submit-generation";

async function guardedQuote(
	userId: string,
	input: Parameters<typeof createQuoteForUser>[1],
	dependencies: NonNullable<Parameters<typeof createQuoteForUser>[2]>,
	options: Partial<Parameters<typeof createQuoteForUser>[3]> = {},
) {
	const mode = options.mode ?? "prepare";
	return createQuoteForUser(userId, input, dependencies, {
		quoteId: "quote-fixture",
		fingerprint: "a".repeat(64),
		expectedCredits: "5",
		rateLimitReceipt:
			options.rateLimitReceipt ??
			(
				await guardGenerationRequest(
					userId,
					async () => undefined,
					mode === "prepare" ? "media:quote" : "media:generation",
				)
			).receipt,
		mode,
		...options,
	});
}

const SOURCE_ASSET_ID = "asset_01J5ABCD1234EFGH5678JKLMNP";

const INPUT = {
	productKey: "image-nano-banana-2-lite" as const,
	input: {
		kind: "image-to-image" as const,
		prompt: "private prompt",
		sourceAssetId: SOURCE_ASSET_ID,
		skuKey: "nano-banana-2-lite-1k" as const,
		aspectRatio: "auto" as const,
	},
};

describe("createQuoteForUser", () => {
	it("verifies the second receipt against its slot and binds both photos to approval", async () => {
		vi.stubEnv("BETTER_AUTH_SECRET", "local-temporary-reference-test-key");
		const now = new Date("2026-12-18T00:00:00Z");
		const first = {
			v: 1 as const,
			ownerId: "owner",
			assetId: crypto.randomUUID(),
			contentType: "image/png" as const,
			bytes: 120,
			checksum: "a".repeat(64),
			createdAt: now.toISOString(),
			expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
		};
		const second = { ...first, assetId: crypto.randomUUID(), checksum: "b".repeat(64) };
		const request = {
			...INPUT,
			input: { ...INPUT.input, sourceAssetId: first.assetId, referenceAssetId: second.assetId },
			temporaryReferenceToken: signTemporaryReference(first),
			referenceTemporaryToken: signTemporaryReference(second),
		};
		const moderateText = vi.fn(async ({ ruleVersion }) => ({
			decision: "ALLOW" as const,
			reasonCode: "NO_POLICY_MATCH",
			ruleVersion,
		}));
		const deps = {
			now: () => now,
			assertAllowed: vi.fn(async () => undefined),
			persistApproved: vi.fn(async (quote) => ({ id: "quote", ...quote })),
			recordDenied: vi.fn(),
			createAdapter: () => ({ provider: "waffo" as const, adapter: { moderateText } }),
		};
		for (const wrong of [first, { ...second, ownerId: "foreign" }]) {
			await expect(
				guardedQuote(
					"owner",
					{ ...request, referenceTemporaryToken: signTemporaryReference(wrong) },
					deps,
				),
			).rejects.toThrow("TEMPORARY_REFERENCE_INVALID");
		}
		expect(moderateText).not.toHaveBeenCalled();
		expect(deps.assertAllowed).not.toHaveBeenCalled();
		await guardedQuote("owner", request, deps);
		expect(deps.assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({
				input: request.input,
				temporaryReference: first,
				referenceTemporary: second,
			}),
		);
		const frozen = deps.persistApproved.mock.calls[0]![0];
		expect(frozen.inputSnapshot).toMatchObject({
			...request.input,
			temporaryReference: first,
			referenceTemporary: second,
			editContext: { kind: "ROOT", rootAssetId: first.assetId },
		});
		expect(frozen.inputSnapshot).not.toHaveProperty("referenceTemporaryToken");
		expect(frozen.moderation.inputFingerprint).toBe(
			fingerprintGenerationQuoteSecurityPayload(frozen),
		);
		expect(frozen.moderation.inputFingerprint).not.toBe(
			fingerprintGenerationQuoteSecurityPayload({
				...frozen,
				inputSnapshot: { ...frozen.inputSnapshot, referenceTemporary: first },
			}),
		);
	});
	it("reuses the same rejection for preparation, Generate and a replacement reference", async () => {
		vi.stubEnv("MEDIA_SAFETY_ADAPTER", "seeapi");
		vi.stubEnv("MEDIA_MINIMAX_H3_IMAGE_ENABLED", "true");
		const verdict = {
			decision: "REJECT" as const,
			ruleVersion: TEXT_MODERATION_RULE_VERSION,
			reasonCode: "SEEAPI_TEXT_CONTENT_NOT_ALLOWED",
			evidence: {
				requestId: "detector-1",
				models: ["text-nsfw-filter"],
				operations: 1,
				scores: {},
				seeapiText: {
					taskId: "detector-1",
					model: "text-nsfw-filter" as const,
					flagged: true,
					threshold: 0.3 as const,
					categories: { violence: { score: 0.9, flagged: true } },
				},
			},
		};
		const moderateText = vi.fn(async () => verdict);
		const recordDenied = vi.fn();
		const lookup = vi.mocked(findGenerationSubmissionQuote).mockImplementation(async () => ({
			quote: null,
			busy: false,
			recentRejection: recordDenied.mock.calls[0]?.[0] ?? null,
		}));
		const dependencies = {
			now: () => new Date(),
			assertAllowed: vi.fn(async () => undefined),
			createAdapter: () => ({ provider: "seeapi" as const, adapter: { moderateText } }),
			persistApproved: vi.fn(),
			recordDenied,
		};
		const createQuote: typeof createQuoteForUser = (user, input, _deps, submission, timing) =>
			createQuoteForUser(user, input, dependencies, submission, timing);
		const admission = {
			findQuote: readSubmissionQuote,
			createQuote,
			createJob: vi.fn(),
			dispatch: vi.fn(),
		};
		const original = { ...INPUT.input, skuKey: "minimax-h3-1k" as const };
		const textOnly = {
			kind: "text-to-image" as const,
			prompt: original.prompt,
			skuKey: original.skuKey,
			aspectRatio: original.aspectRatio,
		};
		for (const [index, input] of [
			original,
			original,
			textOnly,
			{ ...original, sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNQ" },
		].entries()) {
			const request = { productKey: "image-minimax-h3" as const, input };
			const preparation = {
				idempotencyKey: index < 2 ? "original-draft" : `changed-draft-${index}`,
				expectedCredits: "5",
			};
			const requestId = `policy-${index}`;
			const timing = createFlowTiming({ requestId });
			const attempt =
				index === 1
					? submitGenerationForUser("owner", { ...request, ...preparation }, admission, timing)
					: prepareGenerationQuoteForUser("owner", { ...request, preparation }, admission, timing);
			const error = await attempt.catch((cause: unknown) => cause);
			expect(toMediaOrpcError(error).data).toEqual({
				code: "CONTENT_NOT_ALLOWED",
				moderationReason: "violence",
			});
			const spans = timingLog.mock.calls.filter(
				([, row]) => row.requestId === requestId && row.stage === "admission.text-policy-result",
			);
			expect(spans).toEqual([
				[
					"media.flow.timing",
					expect.objectContaining({ outcome: "error", textPolicyReason: "CONTENT_NOT_ALLOWED" }),
				],
			]);
			expect(JSON.stringify(spans)).not.toMatch(/violence|private prompt|detector-1|SEEAPI_TEXT/);
		}
		expect(moderateText).toHaveBeenCalledOnce();
		expect(lookup).toHaveBeenCalledWith(
			"owner",
			expect.any(String),
			expect.anything(),
			"image-minimax-h3",
			expect.objectContaining({
				prompt: INPUT.input.prompt,
				provider: "seeapi",
				ruleVersion: TEXT_MODERATION_RULE_VERSION,
			}),
		);
		expect(recordDenied).toHaveBeenCalledOnce();
		expect(dependencies.persistApproved).not.toHaveBeenCalled();
		expect(dependencies.assertAllowed).toHaveBeenCalledOnce();
		expect(lookup).toHaveBeenCalledTimes(4);
		expect(admission.createJob).not.toHaveBeenCalled();
	});
	it("freezes and authorizes a paid template with an editable prompt and basic model", async () => {
		const assertAllowed = vi.fn(async () => undefined);
		const persistApproved = vi.fn(async (quote) => ({ id: "paid-template-quote", ...quote }));
		await guardedQuote(
			"owner",
			createQuoteInputSchema.parse({ ...INPUT, generationAccess: "paid" }),
			{
				now: () => new Date(),
				assertAllowed,
				persistApproved,
				recordDenied: vi.fn(),
				createAdapter: () => ({
					provider: "waffo",
					adapter: {
						moderateText: async ({ ruleVersion }) => ({
							decision: "ALLOW",
							ruleVersion,
							reasonCode: "NO_POLICY_MATCH",
						}),
					},
				}),
			},
		);
		expect(assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({ requiresPaidImageAccess: true }),
		);
		expect(persistApproved).toHaveBeenCalledWith(
			expect.objectContaining({
				pricingSnapshot: expect.objectContaining({ requiresPaidImageAccess: true }),
			}),
		);
	});
	afterEach(() => vi.unstubAllEnvs());
	it.each([true, false])(
		"runs review and eligibility together, persisting only after both allow (%s)",
		async (allowed) => {
			let finishEligibility!: () => void;
			let failEligibility!: (error: Error) => void;
			const eligibility = new Promise<void>((resolve, reject) => {
				finishEligibility = resolve;
				failEligibility = reject;
			});
			const assertAllowed = vi.fn(() => eligibility);
			const moderateText = vi.fn(async ({ ruleVersion }) => ({
				decision: "ALLOW" as const,
				reasonCode: "NO_POLICY_MATCH",
				ruleVersion,
			}));
			const persistApproved = vi.fn(async (quote) => ({ ...quote, id: quote.quoteId }));
			const { receipt } = await guardGenerationRequest(
				"user_1",
				async () => undefined,
				"media:quote",
			);
			const pending = guardedQuote(
				"user_1",
				INPUT,
				{
					now: () => new Date(),
					assertAllowed,
					persistApproved,
					recordDenied: vi.fn(),
					createAdapter: () => ({ provider: "waffo", adapter: { moderateText } }),
				},
				{
					quoteId: "submit_parallel",
					fingerprint: "a".repeat(64),
					expectedCredits: "5",
					rateLimitReceipt: receipt,
				},
			);
			for (let n = 0; n < 12; n++) await Promise.resolve();
			expect(assertAllowed).toHaveBeenCalledOnce();
			expect(moderateText).toHaveBeenCalledOnce();
			expect(moderateText.mock.calls[0]![0]).toMatchObject({
				idempotencyKey: expect.stringContaining("submit_parallel"),
			});
			expect(persistApproved).not.toHaveBeenCalled();
			if (allowed) {
				finishEligibility();
				await expect(pending).resolves.toMatchObject({ id: "submit_parallel" });
				expect(persistApproved).toHaveBeenCalledOnce();
			} else {
				failEligibility(new Error("INSUFFICIENT_CREDITS"));
				await expect(pending).rejects.toThrow("INSUFFICIENT_CREDITS");
				expect(persistApproved).not.toHaveBeenCalled();
			}
		},
	);
	it("keeps an approved merged quote in memory for the atomic job transaction", async () => {
		const persistApproved = vi.fn();
		const moderateText = vi.fn(async ({ ruleVersion }) => ({
			decision: "ALLOW" as const,
			reasonCode: "NO_POLICY_MATCH",
			ruleVersion,
		}));
		const routeGraphOptions = {
			enabledProviders: new Set(["kie" as const]),
			generationEnabled: true,
		};
		const created = await guardedQuote(
			"user_1",
			INPUT,
			{
				now: () => new Date(),
				assertAllowed: vi.fn(async () => undefined),
				getRouteGraphOptions: async () => routeGraphOptions,
				createAdapter: () => ({ provider: "waffo", adapter: { moderateText } }),
				persistApproved,
				recordDenied: vi.fn(),
			},
			{
				quoteId: "submit_approved",
				fingerprint: "a".repeat(64),
				expectedCredits: "5",
				mode: "submit",
			},
		);
		expect(created.id).toBe("submit_approved");
		expect(moderateText).toHaveBeenCalledOnce();
		expect(persistApproved).not.toHaveBeenCalled();
		const prepared = created.admission?.preparedQuote;
		expect(prepared).toMatchObject({
			quoteId: created.id,
			ownerId: "user_1",
			inputSnapshot: { submissionFingerprint: "a".repeat(64) },
			moderation: { decision: "ALLOW" },
		});
		expect(prepared!.moderation.inputFingerprint).toBe(
			fingerprintGenerationQuoteSecurityPayload(prepared!),
		);
	});
	it("freezes server-selected pass expansion in moderation and sends the same policy to authorization", async () => {
		const assertAllowed = vi.fn(async () => undefined);
		const persistApproved = vi.fn(async (quote) => ({ id: "pass-quote", ...quote }));
		const input = createQuoteInputSchema.parse({
			productKey: "image-gpt-image-2-6-flare",
			fundingSource: "IMAGE_PASS",
			input: {
				kind: "text-to-image",
				prompt: "A looping paper boat",
				skuKey: "gpt-image-2-6-flare-1k",
				aspectRatio: "1:1",
				outputFormat: "gif",
				frameCount: 16,
			},
		});
		expect(
			createQuoteInputSchema.safeParse({
				...input,
				imagePassBenefitPolicy: { version: "client-forged" },
			}).success,
		).toBe(false);
		await guardedQuote(
			"user_1",
			input,
			{
				now: () => new Date(),
				assertAllowed,
				persistApproved,
				recordDenied: vi.fn(),
				getRouteGraphOptions: async () => ({
					enabledProviders: new Set(["kie" as const]),
					generationEnabled: true,
				}),
				createAdapter: () => ({
					provider: "waffo",
					adapter: {
						moderateText: async ({ ruleVersion }) => ({
							decision: "ALLOW",
							reasonCode: "NO_POLICY_MATCH",
							ruleVersion,
						}),
					},
				}),
			},
			{ expectedCredits: "80" },
		);
		expect(assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({
				fundingSource: "IMAGE_PASS",
				imagePassBenefitPolicy: IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
			}),
		);
		const frozen = persistApproved.mock.calls[0]![0];
		expect(frozen.pricingSnapshot).toMatchObject({
			imagePassBenefitPolicy: IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
			imagePassUnits: 1,
		});
		expect(frozen.moderation.inputFingerprint).toBe(
			fingerprintGenerationQuoteSecurityPayload(frozen),
		);
		expect(frozen.moderation.inputFingerprint).not.toBe(
			fingerprintGenerationQuoteSecurityPayload({
				...frozen,
				pricingSnapshot: {
					...frozen.pricingSnapshot,
					imagePassBenefitPolicy: { ...IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY, version: "forged" },
				},
			}),
		);
	});
	it("rejects a changed displayed price before moderation or persistence", async () => {
		const createAdapter = vi.fn();
		const persistApproved = vi.fn();
		const assertAllowed = vi.fn();
		await expect(
			guardedQuote(
				"user_1",
				INPUT,
				{
					now: () => new Date(),
					assertAllowed,
					createAdapter,
					persistApproved,
					recordDenied: vi.fn(),
				},
				{ quoteId: "submission-quote", fingerprint: "frozen-input", expectedCredits: "999" },
			),
		).rejects.toThrow("PRICE_CHANGED");
		expect(createAdapter).not.toHaveBeenCalled();
		expect(persistApproved).not.toHaveBeenCalled();
	});
	it("freezes a signed reference into the text-approved quote fingerprint", async () => {
		vi.stubEnv("BETTER_AUTH_SECRET", "local-temporary-reference-test-key");
		const now = new Date("2026-09-22T12:00:00Z");
		const reference = {
			v: 1 as const,
			ownerId: "user_1",
			assetId: crypto.randomUUID(),
			contentType: "image/png" as const,
			bytes: 100,
			checksum: "a".repeat(64),
			createdAt: now.toISOString(),
			expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
		};
		const assertAllowed = vi.fn(async () => undefined);
		const persistApproved = vi.fn(async (quote) => ({ id: "temporary-quote", ...quote }));
		await guardedQuote(
			"user_1",
			{
				...INPUT,
				input: { ...INPUT.input, sourceAssetId: reference.assetId },
				temporaryReferenceToken: signTemporaryReference(reference),
			},
			{
				now: () => now,
				assertAllowed,
				persistApproved,
				recordDenied: vi.fn(),
				createAdapter: () => ({
					provider: "waffo",
					adapter: {
						moderateText: async ({ ruleVersion }) => ({
							decision: "ALLOW",
							reasonCode: "NO_POLICY_MATCH",
							ruleVersion,
						}),
					},
				}),
			},
		);
		expect(assertAllowed).toHaveBeenCalledWith(
			expect.objectContaining({ temporaryReference: reference }),
		);
		const frozen = persistApproved.mock.calls[0]![0];
		expect(frozen.inputSnapshot.temporaryReference).toEqual(reference);
		expect(frozen.moderation.inputFingerprint).toBe(
			fingerprintGenerationQuoteSecurityPayload(frozen),
		);
		expect(frozen.moderation.inputFingerprint).not.toBe(
			fingerprintGenerationQuoteSecurityPayload({
				...frozen,
				inputSnapshot: {
					...frozen.inputSnapshot,
					temporaryReference: { ...reference, checksum: "b".repeat(64) },
				},
			}),
		);
	});
	it("rejects a forged temporary reference before authorization or paid moderation", async () => {
		const assertAllowed = vi.fn(async () => undefined);
		const moderateText = vi.fn(async ({ ruleVersion }) => ({
			decision: "ALLOW" as const,
			reasonCode: "NO_POLICY_MATCH",
			ruleVersion,
		}));
		const persistApproved = vi.fn(async (quote) => ({ id: "forged-quote", ...quote }));
		await expect(
			guardedQuote(
				"user_1",
				{
					...INPUT,
					temporaryReferenceToken: "forged.receipt",
				} as never,
				{
					now: () => new Date(),
					assertAllowed,
					createAdapter: () => ({ provider: "waffo", adapter: { moderateText } }),
					persistApproved,
					recordDenied: vi.fn(),
				} as never,
			),
		).rejects.toThrow("TEMPORARY_REFERENCE_INVALID");
		expect(assertAllowed).not.toHaveBeenCalled();
		expect(moderateText).not.toHaveBeenCalled();
		expect(persistApproved).not.toHaveBeenCalled();
	});
	it.each([
		["image-nano-banana-2-lite", "nano-banana-2-lite-1k", "auto"],
		["image-gpt-image-2", "gpt-image-2-1k", "1:1"],
		["image-gpt-image-2", "gpt-image-2-2k", "1:1"],
		["image-gpt-image-2", "gpt-image-2-4k", "4:5"],
		["image-seedream-5-pro", "seedream-5-pro-basic-1k", "16:9"],
		["image-seedream-5-pro", "seedream-5-pro-high-2k", "16:9"],
	] as const)("accepts the legal %s / %s selection", (productKey, skuKey, aspectRatio) => {
		expect(
			createQuoteInputSchema.safeParse({
				productKey,
				input: {
					kind: "image-to-image",
					prompt: "private prompt",
					sourceAssetId: SOURCE_ASSET_ID,
					skuKey,
					aspectRatio,
				},
			}).success,
		).toBe(true);
	});

	it("rejects retired OpenRouter products at the public quote boundary", () => {
		expect(
			createQuoteInputSchema.safeParse({
				productKey: "image-fast",
				input: {
					kind: "image-to-image",
					prompt: "private prompt",
					sourceAssetId: SOURCE_ASSET_ID,
				},
			}).success,
		).toBe(false);
	});

	it.each([
		["a SKU owned by another product", "image-nano-banana-2-lite", "gpt-image-2-4k", "1:1"],
		["a missing SKU", "image-gpt-image-2", undefined, "1:1"],
		["an unsupported aspect ratio", "image-gpt-image-2", "gpt-image-2-4k", "1:1"],
	] as const)(
		"rejects %s at the public quote boundary",
		(_label, productKey, skuKey, aspectRatio) => {
			expect(
				createQuoteInputSchema.safeParse({
					productKey,
					input: {
						kind: "image-to-image",
						prompt: "private prompt",
						sourceAssetId: SOURCE_ASSET_ID,
						...(skuKey ? { skuKey } : {}),
						aspectRatio,
					},
				}).success,
			).toBe(false);
		},
	);

	it("validates the selected parent output and runs fresh text moderation for Edit Again", async () => {
		const persistApproved = vi.fn(async (quote) => ({ id: "quote_child", ...quote }));
		const moderateText = vi.fn(async ({ ruleVersion }) => ({
			decision: "ALLOW" as const,
			reasonCode: "NO_POLICY_MATCH",
			ruleVersion,
		}));
		const findEligibleEditParent = vi.fn(async () => ({
			editSessionId: "session-1",
			parentJobId: "job-parent",
			sourceAssetId: SOURCE_ASSET_ID,
		}));

		await expect(
			guardedQuote(
				"user_1",
				{ ...INPUT, parentJobId: "job-parent" } as never,
				{
					now: () => new Date("2026-08-25T00:00:00.000Z"),
					assertAllowed: vi.fn(async () => undefined),
					findEligibleEditParent,
					createAdapter: () => ({ provider: "waffo", adapter: { moderateText } }),
					persistApproved,
					recordDenied: vi.fn(),
				} as never,
			),
		).resolves.toMatchObject({ id: "quote_child" });

		expect(findEligibleEditParent).toHaveBeenCalledWith("user_1", "job-parent", SOURCE_ASSET_ID);
		expect(moderateText).toHaveBeenCalledOnce();
		expect(persistApproved).toHaveBeenCalledWith(
			expect.objectContaining({
				inputSnapshot: {
					...INPUT.input,
					submissionFingerprint: "a".repeat(64),
					editContext: {
						kind: "CHILD",
						parentJobId: "job-parent",
						editSessionId: "session-1",
						sourceAssetId: SOURCE_ASSET_ID,
					},
				},
			}),
		);
	});

	it("creates no quote or moderation decision for an ineligible Edit Again parent", async () => {
		const createAdapter = vi.fn();
		const persistApproved = vi.fn();
		const assertAllowed = vi.fn();

		await expect(
			guardedQuote(
				"user_1",
				{ ...INPUT, parentJobId: "job-hidden" } as never,
				{
					now: () => new Date("2026-08-25T00:00:00.000Z"),
					assertAllowed,
					findEligibleEditParent: vi.fn(async () => null),
					createAdapter,
					persistApproved,
					recordDenied: vi.fn(),
				} as never,
			),
		).rejects.toThrow("NOT_FOUND");

		expect(assertAllowed).not.toHaveBeenCalled();
		expect(createAdapter).not.toHaveBeenCalled();
		expect(persistApproved).not.toHaveBeenCalled();
	});

	it.each(["image-to-image", "text-to-image"] as const)(
		"persists a %s quote only after one ALLOW decision",
		async (kind) => {
			const request =
				kind === "image-to-image"
					? INPUT
					: {
							...INPUT,
							input: {
								kind,
								prompt: INPUT.input.prompt,
								skuKey: INPUT.input.skuKey,
								aspectRatio: INPUT.input.aspectRatio,
							},
						};
			const persistApproved = vi.fn(async (quote) => ({ id: "quote_1", ...quote }));
			const moderateText = vi.fn(async ({ ruleVersion }) => ({
				decision: "ALLOW" as const,
				reasonCode: "NO_POLICY_MATCH",
				ruleVersion,
			}));
			const assertAllowed = vi.fn(async () => undefined);
			await expect(
				guardedQuote("user_1", request, {
					now: () => new Date("2026-08-14T00:00:00.000Z"),
					assertAllowed,
					createAdapter: () => ({ provider: "waffo", adapter: { moderateText } }),
					persistApproved,
					recordDenied: vi.fn(),
				}),
			).resolves.toMatchObject({ id: "quote_1" });
			expect(assertAllowed).toHaveBeenCalledOnce();
			expect(moderateText).toHaveBeenCalledOnce();
			expect(persistApproved).toHaveBeenCalledWith(
				expect.objectContaining({
					ownerId: "user_1",
					inputSnapshot:
						kind === "image-to-image"
							? {
									...INPUT.input,
									submissionFingerprint: "a".repeat(64),
									editContext: { kind: "ROOT", rootAssetId: SOURCE_ASSET_ID },
								}
							: { ...request.input, submissionFingerprint: "a".repeat(64) },
					moderation: expect.objectContaining({
						decision: "ALLOW",
						inputFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
					}),
				}),
			);
		},
	);

	it("rejects a text-to-image request without a model-owned SKU before moderation or persistence", async () => {
		const createAdapter = vi.fn();
		const persistApproved = vi.fn();
		const assertAllowed = vi.fn();

		await expect(
			guardedQuote(
				"user_1",
				{
					productKey: "image-gpt-image-2",
					input: {
						kind: "text-to-image",
						prompt: "Create a studio product photo",
					},
				},
				{
					now: () => new Date("2026-08-24T00:00:00.000Z"),
					assertAllowed,
					createAdapter,
					persistApproved,
					recordDenied: vi.fn(),
				},
			),
		).rejects.toThrow("Invalid SKU for image-gpt-image-2");

		expect(assertAllowed).not.toHaveBeenCalled();
		expect(createAdapter).not.toHaveBeenCalled();
		expect(persistApproved).not.toHaveBeenCalled();
	});

	it.each(
		(["REJECT", "REVIEW", "ERROR"] as const).flatMap((decision) =>
			(["image-to-image", "text-to-image"] as const).map((kind) => ({ decision, kind })),
		),
	)(
		"keeps $decision evidence separate from private $kind prompt context and creates no quote",
		async ({ decision, kind }) => {
			const request =
				kind === "image-to-image"
					? INPUT
					: {
							...INPUT,
							input: {
								kind,
								prompt: INPUT.input.prompt,
								skuKey: INPUT.input.skuKey,
								aspectRatio: INPUT.input.aspectRatio,
							},
						};
			const persistApproved = vi.fn();
			const recordDenied = vi.fn(async () => undefined);
			await expect(
				guardedQuote("user_1", request, {
					now: () => new Date("2026-08-14T00:00:00.000Z"),
					assertAllowed: vi.fn(async () => undefined),
					createAdapter: () => ({
						provider: "waffo",
						adapter: {
							moderateText: vi.fn(async ({ ruleVersion }) => ({
								decision,
								reasonCode: `TEST_${decision}`,
								ruleVersion,
							})),
						},
					}),
					persistApproved,
					recordDenied,
				}),
			).rejects.toThrow(`TEXT_MODERATION_${decision}`);
			expect(persistApproved).not.toHaveBeenCalled();
			expect(recordDenied).toHaveBeenCalledOnce();
			expect(recordDenied).toHaveBeenCalledWith(
				expect.not.objectContaining({ prompt: expect.anything() }),
				{
					userId: "user_1",
					prompt: INPUT.input.prompt,
					productKey: INPUT.productKey,
					sourceAssetId: kind === "image-to-image" ? SOURCE_ASSET_ID : null,
				},
			);
		},
	);
});
