import { ORPCError } from "@orpc/server";
import type { ImageAspectRatio, MediaModelInput } from "@repo/ai/media/catalog/schemas";
import {
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
} from "@repo/ai/media/moderation/types";
import {
	IMAGE_CATALOG_SWITCH_KEYS,
	imageModerationProviderForEnvironment,
	type ImageBackground,
} from "@repo/config";
import {
	isGuestTrialModel,
	type GuestTrialProductKey,
	type GuestTrialSkuKey,
} from "@repo/config/guest-trial";
import { GUEST_MEDIA_SPONSOR_CREDITS } from "@repo/config/server";
import { db, getRequestSqlDatabase } from "@repo/database/client";
import {
	type ReviewedGuestClaimSource,
	createGuestGenerationTransaction,
	claimGuestSubmission,
	findGuestSubmission,
	releaseGuestSubmission,
	fingerprintGenerationQuoteSecurityPayload,
	type CreateGuestGenerationTransactionInput,
	type CreateGuestGenerationTransactionResult,
	type GuestAdmissionDenialReason,
	type BlockedPromptContext,
	recordGuestAdmissionDenial,
	recordBlockedPromptAttempt,
} from "@repo/database/media-editor";
import { getRequestGuestTrialEligibility } from "@repo/utils/free-eligibility";

import { trustedGuestClientIdentity } from "./draft-client-identity";
import { assertExactOrigin } from "./draft-security";
import { readGuestBrowserSubject } from "./guest-browser";
import {
	assertGuestCapabilityVersion,
	assertGuestProductAvailable,
	type GuestCapabilitySnapshot,
	hashGuestAbuseBinding,
	hashGuestSecret,
	resolveGuestCapability,
	requireGuestAbuseHmac,
} from "./guest-capability";
import { TextModerationError } from "./public-moderation-reason";
import { publicToolPrompt } from "./public-tool-prompt";
import { buildMediaQuote } from "./quote";
import {
	createTextModerationAdapter,
	imagePromptProvider,
	moderateTextWithRetry,
	TEXT_MODERATION_RULE_VERSION,
	type TextModerationEvidence,
} from "./text-moderation";
import {
	cloudflareTurnstileVerifier,
	verifyGuestTurnstileEvidence,
	type VerifiedGuestTurnstileToken,
} from "./turnstile";

const GUEST_ESTIMATED_SERVICE_TIME_MS = 60_000;
const GUEST_QUEUE_CAPACITY = 1;
const GUEST_QUOTE_TTL_MS = 10 * 60_000;

export interface GuestAdmissionBoundary {
	ownerId: string;
	sessionId: string;
	origin: string | null;
	headers: Headers;
}

export interface SubmitGuestGenerationInput {
	capabilityVersion: string;
	productKey: GuestTrialProductKey;
	skuKey: GuestTrialSkuKey;
	sourceAssetId: string;
	prompt: string;
	aspectRatio?: ImageAspectRatio;
	background?: ImageBackground;
	idempotencyKey: string;
	deviceId: string;
	turnstileToken: string;
}

interface GuestQuote {
	productKey: string;
	catalogVersion: string;
	pricingVersion: string;
	credits: bigint;
	costMicros: bigint;
	pricingSnapshot: unknown;
}

interface GuestAdmissionConfig {
	enabled: boolean;
	promotionPeriod: string | null;
	productKey: string;
	skuKey: string;
	sponsorCredits: bigint;
	maximumBytes: number;
	mimeTypes: readonly string[];
	retentionMs: number;
	abuseEvidenceTtlMs: number;
	limits: Pick<
		CreateGuestGenerationTransactionInput,
		"maximumGlobalRequestsPerMinute" | "maximumGlobalRequestsPerHour"
	>;
	riskBudgetMicros: bigint | null;
	abuseHmac: {
		keyVersion: string | null;
		secretKey: string | null;
	};
	turnstile: { required: boolean; secretKey: string | null };
}

interface GuestAdmissionCheck {
	recentRejection?: unknown;
	source?: ReviewedGuestClaimSource;
	denial?: "TURNSTILE_REPLAY" | "TRIAL_UNAVAILABLE";
	leaseId: string | null;
	capability(): {
		snapshot: Pick<GuestCapabilitySnapshot, "version" | "disabledProducts">;
		config: GuestAdmissionConfig;
	};
}

interface GuestAdmissionDependencies {
	now(): Date;
	saasOrigin: string;
	loadAdmission(
		boundary: GuestAdmissionBoundary,
		input: SubmitGuestGenerationInput,
		browserSubjectHash: string | null,
		mayStart: boolean,
	): Promise<CreateGuestGenerationTransactionResult | GuestAdmissionCheck | null>;
	resolveIdentity(headers: Headers): { ip: string; subnet: string } | null;
	verifyTurnstile(input: {
		token: string;
		hostname: string;
		clientIp: string;
		now: Date;
		config: GuestAdmissionConfig;
	}): Promise<VerifiedGuestTurnstileToken>;
	buildQuote(input: {
		productKey: GuestTrialProductKey;
		input: {
			kind: "image-to-image";
			prompt: string;
			sourceAssetId: string;
			skuKey: GuestTrialSkuKey;
			aspectRatio: ImageAspectRatio;
			background?: ImageBackground;
		};
	}): GuestQuote;
	createAdapter(): ReturnType<typeof createTextModerationAdapter>;
	recordModerationDenial?(
		moderation: TextModerationEvidence,
		context: BlockedPromptContext,
	): Promise<void>;
	recordDenial(input: Parameters<typeof recordGuestAdmissionDenial>[0]): Promise<void>;
	createTransaction(
		input: CreateGuestGenerationTransactionInput,
	): Promise<CreateGuestGenerationTransactionResult>;
}

export const guestAdmissionDependencies: GuestAdmissionDependencies = {
	loadAdmission: async (boundary, input, browserSubjectHash, mayStart) => {
		const submission = {
			...input,
			ownerId: boundary.ownerId,
			browserSubjectHash: browserSubjectHash ?? undefined,
			turnstileTokenHash: hashGuestSecret(input.turnstileToken),
			now: new Date(),
			verification: {
				provider: imageModerationProviderForEnvironment(process.env),
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			},
		};
		const client = getRequestSqlDatabase();
		if (!mayStart) return findGuestSubmission(submission, client);
		const result = await claimGuestSubmission(
			{
				...submission,
				subjectHash: hashGuestSecret(`guest-submission:${boundary.ownerId}`),
				promptPolicy: {
					provider: imagePromptProvider(process.env),
					ruleVersion: TEXT_MODERATION_RULE_VERSION,
				},
			},
			IMAGE_CATALOG_SWITCH_KEYS,
			client,
		);
		if ("jobId" in result) return result;
		if ("busy" in result) {
			// No open transaction or provider retry. Read this exact submission once.
			await new Promise((resolve) => setTimeout(resolve, 750));
			const replay = await findGuestSubmission({ ...submission, now: new Date() }, client);
			if (replay) return replay;
			throw new ORPCError("TOO_MANY_REQUESTS", { message: "GUEST_SUBMISSION_IN_PROGRESS" });
		}
		const { switches, ...check } = result;
		return {
			...check,
			capability: () => resolveGuestCapability(process.env, switches),
		};
	},
	now: () => new Date(),
	saasOrigin: process.env.NEXT_PUBLIC_SAAS_URL ?? "",
	resolveIdentity: (headers) => trustedGuestClientIdentity(headers, process.env),
	verifyTurnstile: async ({ token, hostname, clientIp, now, config }) => {
		const verify = config.turnstile.required
			? cloudflareTurnstileVerifier(requiredSecret(config.turnstile.secretKey))
			: async () => ({
					success: true,
					hostname,
					action: "guest_generate" as const,
					challengeTimestamp: now.toISOString(),
				});
		return verifyGuestTurnstileEvidence(
			{ token, action: "guest_generate", hostname, clientIp, now },
			{ verify },
		);
	},
	buildQuote: (input) => buildMediaQuote(input),
	createAdapter: () => createTextModerationAdapter(process.env),
	recordModerationDenial: (moderation, context) =>
		recordBlockedPromptAttempt(moderation, context, db),
	recordDenial: (input) => recordGuestAdmissionDenial(input, db),
	createTransaction: (input) =>
		createGuestGenerationTransaction(input, db, ({ productKey, inputSnapshot }) =>
			buildMediaQuote({ productKey, input: inputSnapshot as MediaModelInput }),
		),
};

export async function submitGuestGenerationForGuest(
	boundary: GuestAdmissionBoundary,
	input: SubmitGuestGenerationInput,
	dependencies: GuestAdmissionDependencies = guestAdmissionDependencies,
): Promise<CreateGuestGenerationTransactionResult> {
	const startedAt = dependencies.now();
	assertExactOrigin(boundary.origin, dependencies.saasOrigin);
	const browserSubjectHash = readGuestBrowserSubject(boundary.headers);
	const freeEligibility = getRequestGuestTrialEligibility().status;
	const identity = dependencies.resolveIdentity(boundary.headers);
	const eligibleDevice = isRandomDeviceId(input.deviceId);
	const paidPreset = publicToolPrompt(input.prompt);
	const loaded = await dependencies.loadAdmission(
		boundary,
		input,
		browserSubjectHash,
		Boolean(
			freeEligibility === "eligible" &&
			identity &&
			eligibleDevice &&
			browserSubjectHash &&
			!paidPreset,
		),
	);
	if (loaded && "jobId" in loaded) return loaded;
	if (freeEligibility !== "eligible")
		throw new Error(
			freeEligibility === "excluded" ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED",
		);
	if (paidPreset) throw new Error("GUEST_PRODUCT_UNAVAILABLE");
	if (!identity) throw new Error("GUEST_TRUSTED_CLIENT_REQUIRED");
	if (!eligibleDevice) throw new Error("GUEST_DEVICE_INVALID");
	if (!browserSubjectHash) throw new Error("GUEST_BROWSER_COOKIE_REQUIRED");
	if (!loaded) throw new Error("GUEST_RUNTIME_UNAVAILABLE");

	try {
		return await admitGuestGeneration(
			boundary,
			input,
			dependencies,
			startedAt,
			browserSubjectHash,
			identity,
			loaded,
		);
	} catch (error) {
		// Only the holder can release an unsuccessful attempt. A lost request expires by itself.
		if (loaded.leaseId)
			await releaseGuestSubmission(loaded.leaseId, getRequestSqlDatabase()).catch(() => undefined);
		throw error;
	}
}

async function admitGuestGeneration(
	boundary: GuestAdmissionBoundary,
	input: SubmitGuestGenerationInput,
	dependencies: GuestAdmissionDependencies,
	startedAt: Date,
	browserSubjectHash: string,
	identity: { ip: string; subnet: string },
	loaded: GuestAdmissionCheck,
): Promise<CreateGuestGenerationTransactionResult> {
	const { config, snapshot } = loaded.capability();
	const { secretKey, keyVersion } = requireGuestAbuseHmac(config);
	const hash = (purpose: string, value: string) =>
		hashGuestAbuseBinding(secretKey, keyVersion, purpose, value);
	const denialSubjectHash = hash("guest-denial-owner", boundary.ownerId);
	const { promotionPeriod, abuseEvidenceTtlMs } = config;
	// Only preflight denials are recorded here. The transaction owns its own denial record.
	const reject = async (
		reason: GuestAdmissionDenialReason,
		error: unknown,
		now: Date,
	): Promise<never> => {
		if (promotionPeriod) {
			try {
				await dependencies.recordDenial({
					promotionPeriod,
					reason,
					subjectHash: denialSubjectHash,
					now,
					evidenceTtlMs: abuseEvidenceTtlMs,
					leaseId: loaded.leaseId,
				});
				loaded.leaseId = null;
			} catch {
				// If the combined write failed, the outer catch still releases this exact claim.
			}
		}
		throw error instanceof Error ? error : new Error("GUEST_ADMISSION_REJECTED");
	};
	if (!config.enabled || !promotionPeriod) {
		return reject("CAPABILITY", new Error("GUEST_CAPABILITY_DISABLED"), startedAt);
	}
	try {
		assertGuestCapabilityVersion(input.capabilityVersion, snapshot.version);
	} catch (error) {
		return reject("CAPABILITY", error, startedAt);
	}
	if (!isGuestTrialModel(input.productKey, input.skuKey)) {
		throw new Error("GUEST_PRODUCT_UNAVAILABLE");
	}
	assertGuestProductAvailable(snapshot, input.productKey);
	// A snapshot can rule out a request. Only the locked transaction can admit one.
	if (loaded.denial === "TURNSTILE_REPLAY")
		return reject(
			loaded.denial,
			new ORPCError("FORBIDDEN", { message: "TURNSTILE_REPLAYED" }),
			startedAt,
		);
	if (loaded.denial === "TRIAL_UNAVAILABLE")
		return reject(loaded.denial, new Error("GUEST_TRIAL_UNAVAILABLE"), startedAt);
	const { source } = loaded;
	if (
		!source ||
		source.assetId !== input.sourceAssetId ||
		source.ownerId !== boundary.ownerId ||
		source.promotionPeriod !== promotionPeriod ||
		!source.bootstrapId ||
		!source.draftId ||
		!source.checksum ||
		!/^[a-f0-9]{64}$/.test(source.checksum) ||
		!Number.isSafeInteger(source.byteSize) ||
		source.byteSize <= 0 ||
		source.byteSize > config.maximumBytes ||
		!config.mimeTypes.includes(source.mimeType) ||
		!Number.isSafeInteger(source.validUntilMs) ||
		source.validUntilMs <= startedAt.getTime()
	)
		return reject("INPUT", new Error("GUEST_INPUT_UNAVAILABLE"), startedAt);

	let verifiedTurnstile: VerifiedGuestTurnstileToken;
	let now: Date;
	try {
		verifiedTurnstile = await dependencies.verifyTurnstile({
			token: input.turnstileToken,
			hostname: new URL(dependencies.saasOrigin).hostname,
			clientIp: identity.ip,
			now: startedAt,
			config,
		});
		now = dependencies.now();
		if (verifiedTurnstile.expiresAt <= now)
			throw new ORPCError("FORBIDDEN", { message: "TURNSTILE_EXPIRED" });
	} catch (error) {
		return reject("TURNSTILE", error, dependencies.now());
	}
	if (source.validUntilMs <= now.getTime()) {
		return reject("INPUT", new Error("GUEST_INPUT_UNAVAILABLE"), now);
	}

	const modelInput = {
		kind: "image-to-image" as const,
		prompt: input.prompt.trim(),
		sourceAssetId: source.assetId,
		skuKey: input.skuKey,
		aspectRatio: input.aspectRatio ?? "auto",
		...(input.background === undefined ? {} : { background: input.background }),
	};
	const quote = dependencies.buildQuote({
		productKey: input.productKey,
		input: modelInput,
	});
	if (
		quote.productKey !== input.productKey ||
		quote.credits !== config.sponsorCredits ||
		quote.credits !== GUEST_MEDIA_SPONSOR_CREDITS ||
		quote.costMicros <= 0n
	) {
		return reject("QUOTE", new Error("GUEST_PRICE_CHANGED"), now);
	}
	// A prior refusal can only deny. Keep the challenge and current input checks above it.
	if (loaded.recentRejection) {
		const refusal = TextModerationError.fromRecordedRejection(loaded.recentRejection);
		if (refusal) return reject("CONTENT", refusal, now);
	}
	const quoteBase = {
		ownerType: "USER" as const,
		ownerId: boundary.ownerId,
		submittedByUserId: boundary.ownerId,
		productKey: input.productKey,
		catalogVersion: quote.catalogVersion,
		pricingVersion: quote.pricingVersion,
		credits: quote.credits,
		costMicros: quote.costMicros,
		inputSnapshot: modelInput,
		pricingSnapshot:
			quote.pricingSnapshot as CreateGuestGenerationTransactionInput["quote"]["pricingSnapshot"],
		expiresAt: new Date(now.getTime() + GUEST_QUOTE_TTL_MS),
	};
	// A lost response must not mint a second review identity for the same submission.
	const { adapter, provider } = dependencies.createAdapter();
	const reviewKey = hash(
		"guest-text",
		JSON.stringify([
			boundary.ownerId,
			input.idempotencyKey,
			TEXT_MODERATION_RULE_VERSION,
			input.productKey,
			source.checksum,
			modelInput,
		]),
	);
	const moderation = {
		...(await moderateTextWithRetry(
			{
				text: modelInput.prompt,
				ruleVersion: TEXT_MODERATION_RULE_VERSION,
				idempotencyKey: "guest-text:" + reviewKey,
			},
			(value) => adapter.moderateText(value),
		)),
		provider,
		inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quoteBase),
	};
	if (moderation.decision !== "ALLOW") {
		try {
			await dependencies.recordModerationDenial?.(moderation, {
				userId: boundary.ownerId,
				audience: "GUEST",
				browserSubjectHash,
				prompt: modelInput.prompt,
				productKey: input.productKey,
				sourceAssetId: source.assetId,
			});
		} catch {
			// Optional administrator diagnostics cannot replace the safe content decision.
		}
		return reject(
			"CONTENT",
			new TextModerationError({ ...moderation, decision: moderation.decision }),
			now,
		);
	}
	const sourceSessionHash = hash("guest-source-session", boundary.sessionId);
	const deviceHash = hash("guest-device", input.deviceId);
	const idempotencyFingerprint = hash(
		"guest-admission-idempotency",
		[
			boundary.ownerId,
			input.idempotencyKey,
			source.assetId,
			source.checksum,
			modelInput.prompt,
			modelInput.skuKey,
			modelInput.aspectRatio,
			quote.catalogVersion,
			quote.pricingVersion,
			...(modelInput.background === undefined ? [] : [modelInput.background]),
		].join("\n"),
	);
	const transactionInput = {
		browserSubjectHash,
		freeEligibility: "eligible",
		ownerId: boundary.ownerId,
		promotionPeriod,
		capabilityVersion: snapshot.version,
		sourceSessionHash,
		deviceHash,
		ipHash: hash("guest-ip", identity.ip),
		subnetHash: hash("guest-subnet", identity.subnet),
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint,
		denialSubjectHash,
		turnstile: verifiedTurnstile,
		sourceDraftId: source.draftId,
		sourceBootstrapId: source.bootstrapId,
		sourceAssetId: source.assetId,
		sourceAssetChecksum: source.checksum,
		now: dependencies.now(),
		retentionMs: config.retentionMs,
		serviceTimeMs: GUEST_ESTIMATED_SERVICE_TIME_MS,
		queueCapacity: GUEST_QUEUE_CAPACITY,
		maximumBytes: config.maximumBytes,
		maximumGlobalRequestsPerMinute: config.limits.maximumGlobalRequestsPerMinute,
		maximumGlobalRequestsPerHour: config.limits.maximumGlobalRequestsPerHour,
		abuseEvidenceTtlMs,
		riskBudgetMicros: config.riskBudgetMicros,
		sponsorCredits: config.sponsorCredits,
		assetModeration: {
			provider: imageModerationProviderForEnvironment(process.env),
			ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
		},
		quote: { ...quoteBase, moderation },
	} satisfies CreateGuestGenerationTransactionInput;
	try {
		return await dependencies.createTransaction(transactionInput);
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message === "TURNSTILE_EXPIRED" || error.message === "TURNSTILE_REPLAYED")
		)
			throw new ORPCError("FORBIDDEN", { message: error.message });
		throw error;
	}
}

function isRandomDeviceId(value: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function requiredSecret(value: string | null): string {
	if (!value) throw new Error("GUEST_CONFIGURATION_ERROR");
	return value;
}
