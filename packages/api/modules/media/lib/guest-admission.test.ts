import { createHmac } from "node:crypto";

import type { MediaSafetyAdapter } from "@repo/ai";
import { EZPIC_PRODUCT_KEYS, type EzPicProductKey } from "@repo/config";
import { afterEach, describe, expect, it, vi } from "vitest";

// These cases inject the transaction boundary; never initialize a real database client.
const releaseClaim = vi.hoisted(() => vi.fn().mockResolvedValue(1));
vi.mock("@repo/database/client", () => ({ db: {}, getRequestSqlDatabase: () => ({}) }));
vi.mock("@repo/database/media-editor", async () => {
	const quotes = await vi.importActual<typeof import("@repo/database/media-quotes")>(
		"@repo/database/media-quotes",
	);
	return {
		createGuestGenerationTransaction: vi.fn(),
		releaseGuestSubmission: releaseClaim,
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
	it.each(["TURNSTILE_EXPIRED", "TURNSTILE_REPLAYED"])(
		"rejects %s without repeating a transaction denial",
		async (createError) => {
			const dependencies = validDependencies({ createError });
			await expect(
				submitGuestGenerationForGuest(validBoundary(), validInput(), dependencies),
			).rejects.toMatchObject({ code: "FORBIDDEN", message: createError });
			expect(dependencies.recordDenial).not.toHaveBeenCalled();
		},
	);
	it.each([
		{ ownerId: "other-owner" },
		{ assetId: "other-asset" },
		{ promotionPeriod: "other-promotion" },
		{ validUntilMs: Date.parse("2026-08-28T00:00:00Z") },
		{ bootstrapId: null },
		{ draftId: null },
		{ byteSize: 0 },
		{ byteSize: 0.5 },
		{ validUntilMs: null },
	])(
		"rejects a stale or mismatched claimed input before prompt review %j",
		async (assetOverride) => {
			const deps = validDependencies({ assetOverride });
			await expect(
				submitGuestGenerationForGuest(validBoundary(), validInput(), deps),
			).rejects.toThrow("GUEST_INPUT_UNAVAILABLE");
			expect(deps.verifyTurnstile).not.toHaveBeenCalled();
			expect(deps.createAdapter).not.toHaveBeenCalled();
			expect(deps.createTransaction).not.toHaveBeenCalled();
		},
	);
	it("checks expiry again after the generation challenge without another input read", async () => {
		const deps = validDependencies({
			assetOverride: { validUntilMs: Date.parse("2026-08-28T00:01:00Z") },
		});
		const pending = gate();
		let now = deps.now();
		const verifyTurnstile = vi.fn(async () => {
			await pending.promise;
			return deps.verifyTurnstile();
		});
		const result = submitGuestGenerationForGuest(validBoundary(), validInput(), {
			...deps,
			now: () => now,
			verifyTurnstile,
		});
		await vi.waitFor(() => expect(verifyTurnstile).toHaveBeenCalledOnce());
		now = new Date("2026-08-28T00:02:00Z");
		pending.resolve();
		await expect(result).rejects.toThrow("GUEST_INPUT_UNAVAILABLE");
		expect(deps.loadAdmission).toHaveBeenCalledOnce();
		expect(deps.createTransaction).not.toHaveBeenCalled();
	});
	it.each(["CN", undefined])(
		"checks the inline guest region after replay and before external review (%s)",
		async (country) => {
			const dependencies = validDependencies();
			const input = validInput();
			const run = (
				loadAdmission: (typeof guestAdmissionDependencies)["loadAdmission"] = dependencies.loadAdmission,
			) =>
				runWithCloudflareFreeEligibility(country, () =>
					submitActual(validBoundary(), input, { ...dependencies, loadAdmission }),
				);
			await expect(run()).rejects.toThrow(
				country ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED",
			);
			const accepted = await validDependencies().createTransaction({});
			await expect(run(async () => accepted)).resolves.toBe(accepted);
			expect(dependencies.verifyTurnstile).not.toHaveBeenCalled();
			expect(dependencies.createAdapter).not.toHaveBeenCalled();
			expect(dependencies.createTransaction).not.toHaveBeenCalled();
		},
	);
	it("rejects a disabled trial model before external work even with a current version and still replays accepted work", async () => {
		const deps = validDependencies({ disabledProducts: [validInput().productKey] });
		await expect(
			submitGuestGenerationForGuest(validBoundary(), validInput(), deps),
		).rejects.toThrow("GUEST_PRODUCT_UNAVAILABLE");
		const accepted = await validDependencies().createTransaction({});
		await expect(
			submitGuestGenerationForGuest(validBoundary(), validInput(), {
				...deps,
				loadAdmission: async () => accepted,
			}),
		).resolves.toBe(accepted);
		expect(deps.verifyTurnstile).not.toHaveBeenCalled();
		expect(deps.buildQuote).not.toHaveBeenCalled();
		expect(deps.createAdapter).not.toHaveBeenCalled();
		expect(deps.createTransaction).not.toHaveBeenCalled();
	});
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
		expect(dependencies.createAdapter).not.toHaveBeenCalled();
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
				loadAdmission: vi.fn(async () => accepted),
			}),
		).resolves.toEqual(accepted);
		expect(dependencies.createTransaction).not.toHaveBeenCalled();
	});
	it.each(["IN", "CN", "BR", "MX", "JP", "AU", "TR", undefined])(
		"stops a new %s request before the challenge and external review",
		async (country) => {
			const dependencies = validDependencies({
				createError: country ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED",
			});
			await expect(
				runWithCloudflareFreeEligibility(country, () =>
					submitActual(validBoundary(), validInput(), dependencies),
				),
			).rejects.toThrow(country ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED");
			expect(dependencies.verifyTurnstile).not.toHaveBeenCalled();
			expect(dependencies.createAdapter).not.toHaveBeenCalled();
			expect(dependencies.createTransaction).not.toHaveBeenCalled();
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
			const loadAdmission = vi.fn(async () => accepted);
			await expect(
				runWithCloudflareFreeEligibility(country, () =>
					submitActual(validBoundary(), validInput(), { ...dependencies, loadAdmission }),
				),
			).resolves.toEqual(accepted);
			expect(dependencies.createAdapter).not.toHaveBeenCalled();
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
	it("reuses one scanner when a guest prompt query needs a retry", async () => {
		const dependencies = validDependencies();
		const scanner = dependencies.createAdapter();
		scanner.adapter.moderateText.mockResolvedValueOnce({
			decision: "ERROR",
			reasonCode: "MODERATION_TIMEOUT",
			ruleVersion: "temporary",
		});
		dependencies.createAdapter.mockClear().mockReturnValueOnce(scanner);
		await submitGuestGenerationForGuest(validBoundary(), validInput(), dependencies);
		expect(dependencies.createAdapter).toHaveBeenCalledOnce();
		expect(scanner.adapter.moderateText).toHaveBeenCalledTimes(2);
		expect(dependencies.createTransaction).toHaveBeenCalledOnce();
	});

	it("binds retries to the same private review key until the submission or input changes", async () => {
		const deps = validDependencies();
		const scanner = deps.createAdapter();
		deps.createAdapter.mockReturnValue(scanner);
		const input = validInput();
		for (const patch of [
			{},
			{},
			{ prompt: "A blue sky" },
			{ idempotencyKey: "guest-submit-2" },
			{ aspectRatio: "1:1" as const },
		]) {
			await submitGuestGenerationForGuest(validBoundary(), { ...input, ...patch }, deps);
		}
		const keys = scanner.adapter.moderateText.mock.calls.map(([request]) => request.idempotencyKey);
		expect(keys[0]).toMatch(/^guest-text:[a-f0-9]{64}$/);
		expect(keys[0]).toBe(keys[1]);
		expect(new Set(keys).size).toBe(4);
	});

	it("binds the guest quote to the provider that reviewed the prompt", async () => {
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
		const records =
			"createError" in options
				? dependencies.createTransaction.mock.calls.map(([record]) => ({
						subjectHash: (record as { denialSubjectHash: string }).denialSubjectHash,
					}))
				: dependencies.recordDenial.mock.calls.map(([record]) => record);
		expect(records[0]?.subjectHash).toMatch(/^[0-9a-f]{64}$/);
		expect(records).toHaveLength(12);
		expect(new Set(records.map((record) => record.subjectHash)).size).toBe(1);
	});

	it.each([
		["capability", { capabilityEnabled: false }, "GUEST_CAPABILITY_DISABLED", "CAPABILITY"],
		["Turnstile", { turnstileError: "TURNSTILE_INVALID" }, "TURNSTILE_INVALID", "TURNSTILE"],
		["input", { assetOverride: { byteSize: 10_485_761 } }, "GUEST_INPUT_UNAVAILABLE", "INPUT"],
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
		["oversized source", { byteSize: 10_485_761 }, "GUEST_INPUT_UNAVAILABLE", 5n, "INPUT"],
		[
			"stale source",
			{ validUntilMs: Date.parse("2026-08-27T23:59:59.999Z") },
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

	it("returns a confirmed guest refusal after Turnstile without another scan or admission", async () => {
		const recentRejection = {
			decision: "REJECT",
			ruleVersion: "test",
			reasonCode: "GRAPHIC_CONTENT",
		};
		const deps = validDependencies({ recentRejection });
		await expect(
			submitGuestGenerationForGuest(validBoundary(), validInput(), deps),
		).rejects.toMatchObject({
			publicCode: "CONTENT_NOT_ALLOWED",
			moderationReason: "violence",
		});
		expect(deps.verifyTurnstile).toHaveBeenCalledOnce();
		expect(deps.createAdapter).not.toHaveBeenCalled();
		expect(deps.recordModerationDenial).not.toHaveBeenCalled();
		expect(deps.recordDenial).toHaveBeenCalledWith(expect.objectContaining({ reason: "CONTENT" }));
		expect(deps.createTransaction).not.toHaveBeenCalled();
		const invalid = validDependencies({ recentRejection, turnstileError: "TURNSTILE_EXPIRED" });
		await expect(
			submitGuestGenerationForGuest(validBoundary(), validInput(), invalid),
		).rejects.toThrow("TURNSTILE_EXPIRED");
		expect(invalid.recordDenial).toHaveBeenCalledWith(
			expect.objectContaining({ reason: "TURNSTILE" }),
		);
	});

	it.each([
		{ decision: "REJECT" },
		{ decision: "ALLOW" },
		{ decision: "ERROR" },
		{ decision: "REVIEW" },
	])("requires a fresh review for unusable guest evidence %#", async (recentRejection) => {
		const deps = validDependencies({ recentRejection });
		await submitGuestGenerationForGuest(validBoundary(), validInput(), deps);
		expect(deps.createAdapter).toHaveBeenCalledOnce();
		expect(deps.createTransaction).toHaveBeenCalledOnce();
	});

	it("releases the guest claim separately only when the denial write fails", async () => {
		releaseClaim.mockClear();
		const deps = validDependencies({ leaseId: "claim-1", moderationDecision: "REJECT" });
		const submit = () => submitGuestGenerationForGuest(validBoundary(), validInput(), deps);
		await expect(submit()).rejects.toThrow("TEXT_MODERATION_REJECT");
		expect(deps.recordDenial).toHaveBeenCalledWith(expect.objectContaining({ leaseId: "claim-1" }));
		expect(releaseClaim).not.toHaveBeenCalled();
		deps.recordDenial.mockRejectedValueOnce(new Error("DENIAL_WRITE_FAILED"));
		await expect(submit()).rejects.toThrow("TEXT_MODERATION_REJECT");
		expect(releaseClaim).toHaveBeenCalledExactlyOnceWith("claim-1", expect.anything());
	});

	it("retains the safe content rejection when optional prompt diagnostics fail", async () => {
		const dependencies = validDependencies({ moderationDecision: "REJECT" });
		dependencies.recordModerationDenial.mockRejectedValue(new Error("DIAGNOSTICS_UNAVAILABLE"));
		await expect(
			submitGuestGenerationForGuest(validBoundary(), validInput(), dependencies),
		).rejects.toThrow("TEXT_MODERATION_REJECT");
		expect(dependencies.createTransaction).not.toHaveBeenCalled();
	});

	it("records preflight denials and leaves transaction denials to the database", async () => {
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
		expect(queueDenied.recordDenial).not.toHaveBeenCalled();
		expect(queueDenied.createTransaction).toHaveBeenCalledOnce();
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
			expect(dependencies.createAdapter).not.toHaveBeenCalled();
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
		expect(dependencies.createAdapter).not.toHaveBeenCalled();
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
	leaseId?: string;
	recentRejection?: unknown;
	assetOverride?: Record<string, unknown>;
	capabilityEnabled?: boolean;
	disabledProducts?: readonly EzPicProductKey[];
	createError?: string;
	moderationDecision?: "ALLOW" | "REJECT" | "REVIEW" | "ERROR";
	quoteCredits?: bigint;
	turnstileError?: string;
}) {
	const now = new Date("2026-08-28T00:00:00.000Z");
	return {
		now: () => now,
		saasOrigin: "https://app.ezpic.test",
		loadAdmission: vi.fn(async () => ({
			recentRejection: options?.recentRejection,
			source: {
				assetId: "asset-1",
				ownerId: "guest-1",
				bootstrapId: "bootstrap-1",
				draftId: "draft-1",
				promotionPeriod: "launch-2026-08",
				validUntilMs: Date.parse("2026-08-29T00:00:00Z"),
				mimeType: "image/png",
				byteSize: 1024,
				checksum: "a".repeat(64),
				...options?.assetOverride,
			},

			leaseId: options?.leaseId ?? null,
			capability: () => ({
				snapshot: { version: "guest-v7", disabledProducts: options?.disabledProducts ?? [] },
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
						maximumGlobalRequestsPerMinute: 3,
						maximumGlobalRequestsPerHour: 30,
					},
					riskBudgetMicros: 350_000n,
					abuseHmac: {
						secretKey: "independent-guest-abuse-secret",
						keyVersion: "launch-key-v1",
					},
					turnstile: { required: false, secretKey: null },
				},
			}),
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
		buildQuote: vi.fn(() => ({
			productKey: "image-nano-banana-2-lite",
			catalogVersion: "catalog-v1",
			pricingVersion: "pricing-v1",
			credits: options?.quoteCredits ?? 5n,
			costMicros: 23_000n,
			pricingSnapshot: {},
		})),
		createAdapter: vi.fn(() => ({
			provider: "waffo" as const,
			adapter: {
				moderateText: vi.fn<MediaSafetyAdapter["moderateText"]>(async ({ ruleVersion }) => ({
					decision: options?.moderationDecision ?? "ALLOW",
					ruleVersion,
					reasonCode: options?.moderationDecision ?? "ALLOW",
				})),
			},
		})),
		recordModerationDenial: vi
			.fn<NonNullable<(typeof guestAdmissionDependencies)["recordModerationDenial"]>>()
			.mockResolvedValue(undefined),
		createTransaction: vi.fn(async (_input: unknown) => {
			if (options?.createError) throw new Error(options.createError);
			return {
				jobId: "job-1",
				trialId: "trial-1",
				created: true as const,
				eventId: "event-1",
				stage: "WAITING" as const,
				projectedDispatchAt: new Date("2026-08-28T00:00:00.000Z"),
				estimateExpiresAt: new Date("2026-08-28T00:01:00.000Z"),
				resultExpiresAt: new Date("2026-08-29T00:00:00.000Z"),
				approvedResult: null,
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
