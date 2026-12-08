import { createHmac } from "node:crypto";

import { EZPIC_PRODUCT_KEYS } from "@repo/config";
import { afterEach, describe, expect, it, vi } from "vitest";

// These cases inject the transaction boundary; never initialize a real database client.
vi.mock("@repo/database/client", () => ({ db: {} }));
vi.mock("@repo/database", async () => {
	const quotes = await vi.importActual<typeof import("@repo/database/media-quotes")>(
		"@repo/database/media-quotes",
	);
	return {
		createGuestGenerationTransaction: vi.fn(),
		fingerprintGenerationQuoteSecurityPayload: quotes.fingerprintGenerationQuoteSecurityPayload,
		recordGuestAdmissionDenial: vi.fn(),
		recordBlockedPromptAttempt: vi.fn(),
		resolveGuestRuntimeConfigOverride: vi.fn(),
		consumeGuestTurnstileTokenHash: vi.fn(),
	};
});

import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";

import {
	submitGuestGenerationForGuest as submitActual,
	type guestAdmissionDependencies,
} from "./guest-admission";
vi.mock("./guest-browser", () => ({ readGuestBrowserSubject: () => "b".repeat(64) }));
function submitGuestGenerationForGuest(...args: Parameters<typeof submitActual>) {
	return runWithCloudflareFreeEligibility("US", () => submitActual(...args));
}

afterEach(() => vi.unstubAllEnvs());

function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((release) => {
		resolve = release;
	});
	return { resolve, promise };
}

describe("guest admission pre-transaction boundary", () => {
	it.each(["success", "claim", "challenge", "expired", "expiredChallenge"] as const)(
		"starts the claim and challenge concurrently, then gates admission (%s)",
		async (outcome) => {
			const valid = validDependencies();
			const claimGate = gate();
			const challengeGate = gate();
			const claimSource = vi.fn(async () => {
				await claimGate.promise;
				if (outcome === "claim") throw new Error("DRAFT_UNAVAILABLE");
				return {
					bootstrapId: "bootstrap-1",
					promotionPeriod: "launch-2026-08",
					draftId: "draft-1",
					assetId: "asset-1",
					ownerId: "guest-1",
					mimeType: "image/png",
					byteSize: "1024",
					checksum: "a".repeat(64),
					deleteAfter: "2026-08-29T00:00:00Z",
					claimExpiresAt: "2026-08-28T00:01:00Z",
					verificationValidUntil: "2026-08-29T00:00:00Z",
				};
			});
			const verifyTurnstile = vi.fn(async () => {
				await challengeGate.promise;
				if (outcome === "challenge") throw new Error("TURNSTILE_INVALID");
				return valid.verifyTurnstile();
			});
			let now = valid.now();
			const submit = submitGuestGenerationForGuest(
				validBoundary(),
				{ ...validInput(), claimDraft: {} },
				{ ...valid, now: () => now, claimSource, verifyTurnstile },
			);
			await vi.waitFor(() => {
				expect(claimSource).toHaveBeenCalledOnce();
				expect(verifyTurnstile).toHaveBeenCalledOnce();
			});
			challengeGate.resolve();
			await Promise.resolve();
			expect(valid.createTransaction).not.toHaveBeenCalled();
			if (outcome === "expired") now = new Date("2026-08-28T00:02:00Z");
			if (outcome === "expiredChallenge") now = new Date("2026-08-28T00:06:00Z");
			claimGate.resolve();
			if (outcome === "success") {
				await expect(submit).resolves.toMatchObject({ jobId: "job-1" });
				expect(valid.createTransaction).toHaveBeenCalledOnce();
			} else {
				const error = {
					claim: "DRAFT_UNAVAILABLE",
					challenge: "TURNSTILE_INVALID",
					expired: "GUEST_INPUT_UNAVAILABLE",
					expiredChallenge: "TURNSTILE_EXPIRED",
				}[outcome];
				await expect(submit).rejects.toThrow(error);
				expect(valid.moderatePrompt).not.toHaveBeenCalled();
				expect(valid.createTransaction).not.toHaveBeenCalled();
			}
			expect(valid.loadSourceAsset).not.toHaveBeenCalled();
			expect(valid.loadSourceBootstrap).not.toHaveBeenCalled();
		},
	);
	it.each(["CN", undefined])(
		"checks the inline guest region after replay and before external review (%s)",
		async (country) => {
			const dependencies = validDependencies();
			const input = { ...validInput(), claimDraft: {} };
			const claimSource = vi.fn();
			const run = (findReplay?: (typeof guestAdmissionDependencies)["findReplay"]) =>
				runWithCloudflareFreeEligibility(country, () =>
					submitActual(validBoundary(), input, { ...dependencies, claimSource, findReplay }),
				);
			await expect(run()).rejects.toThrow(
				country ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED",
			);
			const accepted = await validDependencies().createTransaction({});
			await expect(run(async () => accepted)).resolves.toBe(accepted);
			expect(claimSource).not.toHaveBeenCalled();
			expect(dependencies.verifyTurnstile).not.toHaveBeenCalled();
			expect(dependencies.moderatePrompt).not.toHaveBeenCalled();
			expect(dependencies.createTransaction).not.toHaveBeenCalled();
		},
	);
	it("denies new GTA trials while preserving accepted request replay", async () => {
		const dependencies = validDependencies();
		const input = {
			...validInput(),
			prompt:
				"Coastal artwork preset gta-coastal-v1. Task wallpaper. Scene beach-sunset. Input photo. Format phone. Portrait left.",
		};
		await expect(
			submitGuestGenerationForGuest(validBoundary(), input, dependencies),
		).rejects.toThrow("GUEST_PRODUCT_UNAVAILABLE");
		expect(dependencies.moderatePrompt).not.toHaveBeenCalled();
		expect(dependencies.createTransaction).not.toHaveBeenCalled();
		const accepted = await submitGuestGenerationForGuest(
			validBoundary(),
			validInput(),
			dependencies,
		);
		vi.clearAllMocks();
		await expect(
			submitGuestGenerationForGuest(validBoundary(), input, {
				...dependencies,
				findReplay: vi.fn(async () => accepted),
			}),
		).resolves.toEqual(accepted);
		expect(dependencies.createTransaction).not.toHaveBeenCalled();
	});
	it.each(["IN", "CN", "BR", "MX", "JP", "AU", "TR", undefined])(
		"passes %s to the single grant boundary without a second API country rejection",
		async (country) => {
			const dependencies = validDependencies({
				createError: country ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED",
			});
			await expect(
				runWithCloudflareFreeEligibility(country, () =>
					submitActual(validBoundary(), validInput(), dependencies),
				),
			).rejects.toThrow(country ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED");
			expect(dependencies.createTransaction).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ freeEligibility: country ? "excluded" : "unverified" }),
			);
		},
	);
	it.each(["US", "CA", "GB", "DE", "CH", "NO", "PL"])(
		"passes trusted %s guest eligibility to transactional admission",
		async (country) => {
			const dependencies = validDependencies();
			await runWithCloudflareFreeEligibility(country, () =>
				submitActual(validBoundary(), validInput(), dependencies),
			);
			expect(dependencies.createTransaction).toHaveBeenCalledWith(
				expect.objectContaining({ freeEligibility: "eligible" }),
			);
		},
	);
	it.each(["CN", undefined])(
		"recovers an already accepted request after moving to %s",
		async (country) => {
			const dependencies = validDependencies();
			const accepted = await submitGuestGenerationForGuest(
				validBoundary(),
				validInput(),
				dependencies,
			);
			vi.clearAllMocks();
			const findReplay = vi.fn(async () => accepted);
			await expect(
				runWithCloudflareFreeEligibility(country, () =>
					submitActual(validBoundary(), validInput(), { ...dependencies, findReplay }),
				),
			).resolves.toEqual(accepted);
			expect(dependencies.moderatePrompt).not.toHaveBeenCalled();
			expect(dependencies.createTransaction).not.toHaveBeenCalled();
		},
	);
	it("accepts exact H3 1K at five credits and freezes that selected model", async () => {
		const dependencies = validDependencies();
		dependencies.buildQuote.mockReturnValue({
			...dependencies.buildQuote(),
			productKey: "image-minimax-h3",
		});
		await submitGuestGenerationForGuest(
			validBoundary(),
			{ ...validInput(), productKey: "image-minimax-h3", skuKey: "minimax-h3-1k" },
			dependencies,
		);
		expect(dependencies.createTransaction).toHaveBeenCalledWith(
			expect.objectContaining({
				sponsorCredits: 5n,
				quote: expect.objectContaining({
					productKey: "image-minimax-h3",
					inputSnapshot: expect.objectContaining({ skuKey: "minimax-h3-1k" }),
				}),
			}),
		);
	});
	it("binds the approved GPT Image 2 guest background to its sponsored five-credit quote and request identity", async () => {
		const dependencies = validDependencies();
		dependencies.buildQuote.mockReturnValue({
			...dependencies.buildQuote(),
			productKey: "image-gpt-image-2",
			costMicros: 30_000n,
		});
		const input = {
			...validInput(),
			productKey: "image-gpt-image-2",
			skuKey: "gpt-image-2-1k",
		} as const;
		await submitGuestGenerationForGuest(validBoundary(), input, dependencies);
		await submitGuestGenerationForGuest(
			validBoundary(),
			{ ...input, background: "transparent" },
			dependencies,
		);
		expect(dependencies.createTransaction).toHaveBeenLastCalledWith(
			expect.objectContaining({
				sponsorCredits: 5n,
				quote: expect.objectContaining({
					productKey: input.productKey,
					credits: 5n,
					costMicros: 30_000n,
					inputSnapshot: expect.objectContaining({
						skuKey: input.skuKey,
						background: "transparent",
					}),
				}),
			}),
		);
		const calls = dependencies.createTransaction.mock.calls as Array<
			[{ idempotencyFingerprint: string }]
		>;
		expect(calls[0]?.[0].idempotencyFingerprint).not.toBe(calls[1]?.[0].idempotencyFingerprint);
	});
	it("identifies the configured Waffo prompt policy on the guest quote", async () => {
		vi.stubEnv("MEDIA_SAFETY_ADAPTER", "configured");
		vi.stubEnv("MODERATION_TEXT_WAFFO_ENABLED", "true");
		vi.stubEnv("MODERATION_IMAGE_SEEAPI_ENABLED", "true");
		vi.stubEnv("WAFFO_ENVIRONMENT", "prod");
		const dependencies = validDependencies();
		await submitGuestGenerationForGuest(validBoundary(), validInput(), dependencies);
		expect(dependencies.createTransaction).toHaveBeenCalledWith(
			expect.objectContaining({
				quote: expect.objectContaining({
					moderation: expect.objectContaining({ provider: "waffo" }),
				}),
			}),
		);
	});
	it.each([
		{ capabilityEnabled: false },
		{ turnstileError: "TURNSTILE_INVALID" },
		{ createError: "GUEST_QUEUE_CAPACITY" },
	])("cannot multiply denial subjects by changing request keys: %j", async (options) => {
		const dependencies = validDependencies(options);
		for (let index = 0; index < 12; index++) {
			await expect(
				submitGuestGenerationForGuest(
					validBoundary(),
					{
						...validInput(),
						idempotencyKey: `denied-random-key-${index}`,
					},
					dependencies,
				),
			).rejects.toThrow();
		}
		const records = dependencies.recordDenial.mock.calls.map(([record]) => record);
		expect(records).toHaveLength(12);
		expect(new Set(records.map((record) => record.subjectHash)).size).toBe(1);
	});

	it.each([
		["capability", { capabilityEnabled: false }, "GUEST_CAPABILITY_DISABLED", "CAPABILITY"],
		["Turnstile", { turnstileError: "TURNSTILE_INVALID" }, "TURNSTILE_INVALID", "TURNSTILE"],
		["input", { assetOverride: { byteSize: 10_485_761n } }, "GUEST_INPUT_UNAVAILABLE", "INPUT"],
		["quote", { quoteCredits: 4n }, "GUEST_PRICE_CHANGED", "QUOTE"],
		["content", { moderationDecision: "REJECT" }, "TEXT_MODERATION_REJECT", "CONTENT"],
	] as const)(
		"bounds %s denial evidence with the configured TTL",
		async (_label, options, expectedError, expectedReason) => {
			const dependencies = validDependencies(options);

			await expect(
				submitGuestGenerationForGuest(validBoundary(), validInput(), dependencies),
			).rejects.toThrow(expectedError);
			expect(dependencies.recordDenial).toHaveBeenCalledWith(
				expect.objectContaining({
					promotionPeriod: "launch-2026-08",
					reason: expectedReason,
					evidenceTtlMs: 30 * 24 * 60 * 60_000,
				}),
			);
		},
	);

	it.each([
		["oversized source", { byteSize: 10_485_761n }, "GUEST_INPUT_UNAVAILABLE", 5n, "INPUT"],
		[
			"stale source",
			{ verificationValidUntil: new Date("2026-08-27T23:59:59.999Z") },
			"GUEST_INPUT_UNAVAILABLE",
			5n,
			"INPUT",
		],
		["wrong product price", {}, "GUEST_PRICE_CHANGED", 4n, "QUOTE"],
	] as const)(
		"creates no business graph for %s",
		async (_label, assetOverride, errorCode, quoteCredits, denialReason) => {
			const dependencies = validDependencies({ assetOverride, quoteCredits });

			await expect(
				submitGuestGenerationForGuest(validBoundary(), validInput(), dependencies),
			).rejects.toThrow(errorCode);
			expect(dependencies.createTransaction).not.toHaveBeenCalled();
			expect(dependencies.recordDenial).toHaveBeenCalledWith(
				expect.objectContaining({
					promotionPeriod: "launch-2026-08",
					reason: denialReason,
				}),
			);
		},
	);

	it.each(["REJECT", "REVIEW", "ERROR"] as const)(
		"records guest prompt evidence without financial admission when moderation returns %s",
		async (decision) => {
			const dependencies = validDependencies({ moderationDecision: decision });

			await expect(
				submitGuestGenerationForGuest(validBoundary(), validInput(), dependencies),
			).rejects.toThrow(`TEXT_MODERATION_${decision}`);
			expect(dependencies.createTransaction).not.toHaveBeenCalled();
			expect(dependencies.recordModerationDenial).toHaveBeenCalledWith(
				expect.objectContaining({
					decision,
					provider: "waffo",
					inputFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
				}),
				{
					userId: "guest-1",
					audience: "GUEST",
					browserSubjectHash: "b".repeat(64),
					prompt: validInput().prompt,
					productKey: validInput().productKey,
					sourceAssetId: "asset-1",
				},
			);
			expect(dependencies.recordDenial).toHaveBeenCalledWith(
				expect.objectContaining({ reason: "CONTENT" }),
			);
		},
	);

	it("retains the safe content rejection when optional prompt diagnostics fail", async () => {
		const dependencies = validDependencies({ moderationDecision: "REJECT" });
		dependencies.recordModerationDenial.mockRejectedValue(new Error("DIAGNOSTICS_UNAVAILABLE"));
		await expect(
			submitGuestGenerationForGuest(validBoundary(), validInput(), dependencies),
		).rejects.toThrow("TEXT_MODERATION_REJECT");
		expect(dependencies.createTransaction).not.toHaveBeenCalled();
	});

	it("records bounded capability and durable transaction denial reasons", async () => {
		const disabled = validDependencies({ capabilityEnabled: false });
		await expect(
			submitGuestGenerationForGuest(validBoundary(), validInput(), disabled),
		).rejects.toThrow("GUEST_CAPABILITY_DISABLED");
		expect(disabled.recordDenial).toHaveBeenCalledWith(
			expect.objectContaining({ reason: "CAPABILITY" }),
		);

		const queueDenied = validDependencies({ createError: "GUEST_QUEUE_CAPACITY" });
		await expect(
			submitGuestGenerationForGuest(validBoundary(), validInput(), queueDenied),
		).rejects.toThrow("GUEST_QUEUE_CAPACITY");
		expect(queueDenied.recordDenial).toHaveBeenCalledWith(
			expect.objectContaining({ reason: "QUEUE_CAPACITY" }),
		);
	});

	it("requires an exact origin, attributed client, and bounded random device before Turnstile", async () => {
		const dependencies = validDependencies();

		await expect(
			submitGuestGenerationForGuest(
				{ ...validBoundary(), origin: "https://evil.test" },
				validInput(),
				dependencies,
			),
		).rejects.toThrow("FORBIDDEN_ORIGIN");
		await expect(
			submitGuestGenerationForGuest(
				validBoundary(),
				{ ...validInput(), deviceId: "predictable" },
				dependencies,
			),
		).rejects.toThrow("GUEST_DEVICE_INVALID");
		expect(dependencies.verifyTurnstile).not.toHaveBeenCalled();
		expect(dependencies.createTransaction).not.toHaveBeenCalled();
	});

	it("rejects all account-credit models and forged products from sponsored guest admission", async () => {
		for (const productKey of [
			...EZPIC_PRODUCT_KEYS.filter((key) => key !== "image-nano-banana-2-lite"),
			"image-fast",
			"video-fast",
		]) {
			const dependencies = validDependencies();
			await expect(
				submitGuestGenerationForGuest(
					validBoundary(),
					{ ...validInput(), productKey } as never,
					dependencies,
				),
			).rejects.toThrow("GUEST_PRODUCT_UNAVAILABLE");
			expect(dependencies.moderatePrompt).not.toHaveBeenCalled();
			expect(dependencies.createTransaction).not.toHaveBeenCalled();
		}
	});

	it("rejects a non-guest SKU before moderation and persistence", async () => {
		const dependencies = validDependencies();
		await expect(
			submitGuestGenerationForGuest(
				validBoundary(),
				{ ...validInput(), skuKey: "gpt-image-2-2k" } as never,
				dependencies,
			),
		).rejects.toThrow("GUEST_PRODUCT_UNAVAILABLE");
		expect(dependencies.moderatePrompt).not.toHaveBeenCalled();
		expect(dependencies.createTransaction).not.toHaveBeenCalled();
	});

	it("passes only the fixed Nano Banana 2 Lite 1K quote and verified source into the atomic transaction", async () => {
		const dependencies = validDependencies();

		await expect(
			submitGuestGenerationForGuest(validBoundary(), validInput(), dependencies),
		).resolves.toMatchObject({ jobId: "job-1", stage: "WAITING" });
		expect(dependencies.recordDenial).not.toHaveBeenCalled();
		expect(dependencies.createTransaction.mock.calls[0]?.[0]).not.toHaveProperty(
			"maximumGlobalRequestsPerDay",
		);
		for (const key of [
			"maximumActiveJobsPerGuest",
			"maximumActiveJobsPerDevice",
			"maximumActiveJobsPerIp",
			"maximumGlobalQueueDepth",
			"queueTtlMs",
		]) {
			expect(dependencies.createTransaction.mock.calls[0]?.[0]).not.toHaveProperty(key);
		}
		expect(dependencies.verifyTurnstile).toHaveBeenCalledOnce();
		expect(dependencies.createTransaction).toHaveBeenCalledWith(
			expect.objectContaining({
				ownerId: "guest-1",
				promotionPeriod: "launch-2026-08",
				capabilityVersion: "guest-v7",
				sourceSessionHash: testGuestAbuseBinding(
					"independent-guest-abuse-secret",
					"launch-key-v1",
					"guest-source-session",
					"anonymous-session-1",
				),
				deviceHash: testGuestAbuseBinding(
					"independent-guest-abuse-secret",
					"launch-key-v1",
					"guest-device",
					"d4fbf8d2-945a-4f2c-8359-f179f6c734de",
				),
				ipHash: testGuestAbuseBinding(
					"independent-guest-abuse-secret",
					"launch-key-v1",
					"guest-ip",
					"203.0.113.42",
				),
				subnetHash: testGuestAbuseBinding(
					"independent-guest-abuse-secret",
					"launch-key-v1",
					"guest-subnet",
					"203.0.113.0/24",
				),
				sourceAssetId: "asset-1",
				sourceAssetChecksum: "a".repeat(64),
				turnstile: expect.objectContaining({ tokenHash: "f".repeat(64) }),
				sponsorCredits: 5n,
				abuseEvidenceTtlMs: 30 * 24 * 60 * 60_000,
				maximumGlobalRequestsPerHour: 30,
				quote: expect.objectContaining({
					productKey: "image-nano-banana-2-lite",
					credits: 5n,
					inputSnapshot: expect.objectContaining({
						skuKey: "nano-banana-2-lite-1k",
						aspectRatio: "16:9",
					}),
					moderation: expect.objectContaining({ decision: "ALLOW" }),
				}),
			}),
		);
	});

	it("binds aspect ratio changes into the guest idempotency fingerprint", async () => {
		const wide = validDependencies();
		const portrait = validDependencies();

		await submitGuestGenerationForGuest(validBoundary(), validInput(), wide);
		await submitGuestGenerationForGuest(
			validBoundary(),
			{ ...validInput(), aspectRatio: "9:16" },
			portrait,
		);

		const wideInput = wide.createTransaction.mock.calls[0]?.[0] as
			| { idempotencyFingerprint: string }
			| undefined;
		const portraitInput = portrait.createTransaction.mock.calls[0]?.[0] as
			| { idempotencyFingerprint: string }
			| undefined;
		expect(wideInput?.idempotencyFingerprint).not.toBe(portraitInput?.idempotencyFingerprint);
	});
});

function validBoundary() {
	return {
		ownerId: "guest-1",
		sessionId: "anonymous-session-1",
		origin: "https://app.ezpic.test",
		headers: new Headers({ "x-vercel-forwarded-for": "203.0.113.42" }),
	};
}

function validInput() {
	return {
		capabilityVersion: "guest-v7",
		productKey: "image-nano-banana-2-lite" as const,
		skuKey: "nano-banana-2-lite-1k" as const,
		sourceAssetId: "asset-1",
		prompt: "Make the sky violet",
		aspectRatio: "16:9" as const,
		idempotencyKey: "guest-submit-0001",
		deviceId: "d4fbf8d2-945a-4f2c-8359-f179f6c734de",
		turnstileToken: "turnstile-token",
	};
}

function validDependencies(options?: {
	assetOverride?: Record<string, unknown>;
	capabilityEnabled?: boolean;
	createError?: string;
	moderationDecision?: "ALLOW" | "REJECT" | "REVIEW" | "ERROR";
	quoteCredits?: bigint;
	turnstileError?: string;
}) {
	const now = new Date("2026-08-28T00:00:00.000Z");
	return {
		now: () => now,
		saasOrigin: "https://app.ezpic.test",
		loadCapability: vi.fn(async () => ({
			snapshot: { version: "guest-v7" },
			config: {
				enabled: options?.capabilityEnabled ?? true,
				promotionPeriod: "launch-2026-08",
				productKey: "image-nano-banana-2-lite",
				skuKey: "nano-banana-2-lite-1k",
				sponsorCredits: 5n,
				maximumBytes: 10 * 1024 * 1024,
				mimeTypes: ["image/jpeg", "image/png", "image/webp"],
				retentionMs: 24 * 60 * 60_000,
				abuseEvidenceTtlMs: 30 * 24 * 60 * 60_000,
				limits: {
					maximumAcceptedTrialsPerSessionPerDay: 1,
					maximumAcceptedTrialsPerDevicePerDay: 1,
					maximumRequestsPerIpPerTenMinutes: 1,
					maximumGlobalRequestsPerMinute: 3,
					maximumGlobalRequestsPerHour: 30,
					maximumRequestsPerMinute: 3,
					maximumRequestsPerIpPerHour: 3,
				},
				riskBudgetMicros: 350_000n,
				abuseHmac: {
					secretKey: "independent-guest-abuse-secret",
					keyVersion: "launch-key-v1",
				},
				turnstile: { required: false, secretKey: null },
			},
		})),
		resolveIdentity: vi.fn(() => ({ ip: "203.0.113.42", subnet: "203.0.113.0/24" })),
		verifyTurnstile: vi.fn(async () => {
			if (options?.turnstileError) throw new Error(options.turnstileError);
			return {
				tokenHash: "f".repeat(64),
				challengeTimestamp: now,
				expiresAt: new Date(now.getTime() + 5 * 60_000),
			};
		}),
		loadSourceAsset: vi.fn(async () => ({
			id: "asset-1",
			ownerType: "USER",
			ownerId: "guest-1",
			kind: "INPUT",
			status: "READY",
			retentionClass: "GUEST_TRIAL",
			deleteAfter: new Date("2026-08-29T00:00:00.000Z"),
			mimeType: "image/png",
			byteSize: 1024n,
			checksum: "a".repeat(64),
			verificationValidUntil: new Date("2026-08-29T00:00:00.000Z"),
			...options?.assetOverride,
		})),
		loadSourceBootstrap: vi.fn(async () => ({
			id: "bootstrap-1",
			claimedDraftId: "draft-1",
			sourceAssetId: "asset-1",
		})),
		buildQuote: vi.fn(() => ({
			productKey: "image-nano-banana-2-lite",
			catalogVersion: "catalog-v1",
			pricingVersion: "pricing-v1",
			credits: options?.quoteCredits ?? 5n,
			costMicros: 23_000n,
			pricingSnapshot: {},
		})),
		moderatePrompt: vi.fn(async () => ({
			decision: options?.moderationDecision ?? "ALLOW",
			provider: "test" as const,
			ruleVersion: "text-safety-2026-08-14.1",
			reasonCode: options?.moderationDecision ?? "ALLOW",
		})),
		moderationProvider: "waffo" as const,
		recordModerationDenial: vi
			.fn<NonNullable<(typeof guestAdmissionDependencies)["recordModerationDenial"]>>()
			.mockResolvedValue(undefined),
		createTransaction: vi.fn(async (_input: unknown) => {
			if (options?.createError) throw new Error(options.createError);
			return {
				jobId: "job-1",
				trialId: "trial-1",
				stage: "WAITING" as const,
				projectedDispatchAt: new Date("2026-08-28T00:00:00.000Z"),
				estimateExpiresAt: new Date("2026-08-28T00:01:00.000Z"),
				resultExpiresAt: new Date("2026-08-29T00:00:00.000Z"),
				resultAssetId: null,
				watermarked: false,
				trialConsumed: false,
				linkReady: true,
			};
		}),
		recordDenial: vi
			.fn<(typeof guestAdmissionDependencies)["recordDenial"]>()
			.mockResolvedValue(undefined),
	};
}

function testGuestAbuseBinding(
	secret: string,
	keyVersion: string,
	purpose: string,
	value: string,
): string {
	return createHmac("sha256", secret)
		.update(`${keyVersion}:${purpose}:${value}`, "utf8")
		.digest("hex");
}
