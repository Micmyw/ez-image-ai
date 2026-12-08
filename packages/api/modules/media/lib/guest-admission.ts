import { ORPCError } from "@orpc/server";
import {
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
	type ImageAspectRatio,
	type MediaModelInput,
	type ModerationDecision,
} from "@repo/ai";
import {
	imageModerationProviderForEnvironment,
	type EzPicProductKey,
	type ImageBackground,
	type ImageOutputFormat,
} from "@repo/config";
import {
	isGuestTrialModel,
	type GuestTrialProductKey,
	type GuestTrialSkuKey,
} from "@repo/config/guest-trial";
import { GUEST_MEDIA_SPONSOR_CREDITS } from "@repo/config/server";
import {
	claimGuestGenerationDraftTransaction,
	type ReviewedGuestClaimSource,
	createGuestGenerationTransaction,
	getGuestSubmissionReplay,
	fingerprintGenerationQuoteSecurityPayload,
	type CreateGuestGenerationTransactionInput,
	type CreateGuestGenerationTransactionResult,
	type GuestAdmissionDenialReason,
	type BlockedPromptContext,
	recordGuestAdmissionDenial,
	recordBlockedPromptAttempt,
} from "@repo/database";
import { db } from "@repo/database/client";
import { getRequestGuestTrialEligibility } from "@repo/utils/free-eligibility";

import { readDraftClaimHash } from "./draft-claim-recovery";
import { trustedGuestClientIdentity } from "./draft-client-identity";
import { readGuestBrowserSubject } from "./guest-browser";
import {
	assertGuestCapabilityVersion,
	hashGuestAbuseBinding,
	loadGuestCapability,
	requireGuestAbuseHmac,
} from "./guest-capability";
import { withGuestDraftClaimTiming } from "./guest-draft-claim-timing";
import { TextModerationError } from "./public-moderation-reason";
import { publicToolPrompt } from "./public-tool-prompt";
import { buildMediaQuote } from "./quote";
import {
	createTextModerationAdapter,
	moderateTextWithRetry,
	TEXT_MODERATION_RULE_VERSION,
	textModerationProviderForEnvironment,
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
	claimDraft?: { outputFormat?: ImageOutputFormat };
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

interface GuestSourceAsset {
	id: string;
	ownerType: string;
	ownerId: string;
	kind: string;
	status: string;
	retentionClass: string;
	deleteAfter: Date | null;
	mimeType: string;
	byteSize: bigint;
	checksum: string | null;
	verificationValidUntil: Date | null;
}

interface GuestSourceBootstrap {
	id: string;
	claimedDraftId: string | null;
	sourceAssetId: string | null;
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
	limits: {
		maximumAcceptedTrialsPerSessionPerDay?: number;
		maximumAcceptedTrialsPerDevicePerDay?: number;
		maximumRequestsPerIpPerTenMinutes?: number;
		maximumRequestsPerIpPerDay?: number;
		maximumRequestsPerSubnetPerDay?: number;
		maximumGlobalRequestsPerMinute?: number;
		maximumGlobalRequestsPerHour?: number;
		maximumRequestsPerMinute: number;
		maximumRequestsPerIpPerHour?: number;
	};
	riskBudgetMicros: bigint | null;
	abuseHmac: {
		keyVersion: string | null;
		secretKey: string | null;
	};
	turnstile: { required: boolean; secretKey: string | null };
}

interface GuestAdmissionDependencies {
	findReplay?(
		boundary: GuestAdmissionBoundary,
		input: SubmitGuestGenerationInput,
	): Promise<CreateGuestGenerationTransactionResult | null>;
	now(): Date;
	saasOrigin: string;
	loadCapability(): Promise<{
		snapshot: { version: string; products?: readonly { key: EzPicProductKey }[] };
		config: GuestAdmissionConfig;
	}>;
	resolveIdentity(headers: Headers): { ip: string; subnet: string } | null;
	verifyTurnstile(input: {
		token: string;
		hostname: string;
		clientIp: string;
		now: Date;
		config: GuestAdmissionConfig;
	}): Promise<VerifiedGuestTurnstileToken>;
	claimSource?(
		boundary: GuestAdmissionBoundary,
		input: SubmitGuestGenerationInput,
		products: readonly EzPicProductKey[],
	): Promise<ReviewedGuestClaimSource | undefined>;
	loadSourceAsset(assetId: string, ownerId: string): Promise<GuestSourceAsset | null>;
	loadSourceBootstrap(input: {
		ownerId: string;
		promotionPeriod: string;
		sourceAssetId: string;
		now: Date;
	}): Promise<GuestSourceBootstrap | null>;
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
	moderatePrompt(input: { text: string; ruleVersion: string }): Promise<ModerationDecision>;
	moderationProvider?: TextModerationEvidence["provider"];
	recordModerationDenial?(
		moderation: TextModerationEvidence,
		context: BlockedPromptContext,
	): Promise<void>;
	transactionRecordsDenials?: boolean;
	recordDenial(input: {
		promotionPeriod: string;
		reason: GuestAdmissionDenialReason;
		subjectHash: string;
		now: Date;
		evidenceTtlMs: number;
	}): Promise<void>;
	createTransaction(
		input: CreateGuestGenerationTransactionInput,
	): Promise<CreateGuestGenerationTransactionResult>;
}

export const guestAdmissionDependencies: GuestAdmissionDependencies = {
	claimSource: async (boundary, input, allowedProductKeys) => {
		const claimTokenHash = readDraftClaimHash(boundary.headers);
		// A previous GET may already have consumed the cookie. Its owner-bound
		// asset/bootstrap must then pass the ordinary admission reads below.
		if (!claimTokenHash) return undefined;
		let source: ReviewedGuestClaimSource | undefined;
		await withGuestDraftClaimTiming((mark, record) =>
			claimGuestGenerationDraftTransaction(
				{
					claimTokenHash,
					userId: boundary.ownerId,
					expectedAssetId: input.sourceAssetId,
					allowedProductKeys,
					selection: {
						productKey: input.productKey,
						input: {
							kind: "image-to-image",
							prompt: input.prompt,
							skuKey: input.skuKey,
							aspectRatio: input.aspectRatio ?? "auto",
							...(input.background && { background: input.background }),
							...(input.claimDraft?.outputFormat && {
								outputFormat: input.claimDraft.outputFormat,
							}),
						},
					},
					onReviewedSource: (value) => {
						source = value;
					},
				},
				db,
				mark,
				record,
			),
		);
		return source;
	},
	findReplay: (boundary, input) =>
		getGuestSubmissionReplay(
			{
				...input,
				ownerId: boundary.ownerId,
				now: new Date(),
				verification: {
					provider: imageModerationProviderForEnvironment(process.env),
					ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
					policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				},
			},
			db,
		),
	now: () => new Date(),
	saasOrigin: process.env.NEXT_PUBLIC_SAAS_URL ?? "",
	loadCapability: () => loadGuestCapability(),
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
	loadSourceAsset: (assetId, ownerId) =>
		db.mediaAsset.findFirst({
			where: { id: assetId, ownerType: "USER", ownerId },
			select: {
				id: true,
				ownerType: true,
				ownerId: true,
				kind: true,
				status: true,
				retentionClass: true,
				deleteAfter: true,
				mimeType: true,
				byteSize: true,
				checksum: true,
				verificationValidUntil: true,
			},
		}),
	loadSourceBootstrap: ({ ownerId, promotionPeriod, sourceAssetId, now }) =>
		db.guestSessionBootstrap.findFirst({
			where: {
				ownerId,
				promotionPeriod,
				sourceAssetId,
				completedAt: { not: null },
				expiresAt: { gt: now },
			},
			select: { id: true, claimedDraftId: true, sourceAssetId: true },
		}),
	buildQuote: (input) => buildMediaQuote(input),
	moderatePrompt: async (input) => {
		const selection = createTextModerationAdapter(process.env);
		return selection.adapter.moderateText(input);
	},
	moderationProvider: undefined,
	recordModerationDenial: (moderation, context) =>
		recordBlockedPromptAttempt(moderation, context, db),
	transactionRecordsDenials: true,
	recordDenial: (input) => recordGuestAdmissionDenial(input, db),
	createTransaction: (input) =>
		createGuestGenerationTransaction(input, db, ({ productKey, inputSnapshot }) =>
			buildMediaQuote({ productKey, input: inputSnapshot as MediaModelInput }),
		),
};

export async function submitGuestGenerationForGuest(
	boundary: GuestAdmissionBoundary,
	input: SubmitGuestGenerationInput,
	dependencySelection: GuestAdmissionDependencies | "default" = "default",
): Promise<CreateGuestGenerationTransactionResult> {
	const dependencies =
		dependencySelection === "default" ? guestAdmissionDependencies : dependencySelection;
	const startedAt = dependencies.now();
	assertExactOrigin(boundary.origin, dependencies.saasOrigin);
	const replay = await dependencies.findReplay?.(boundary, input);
	if (replay) return replay;
	const freeEligibility = getRequestGuestTrialEligibility().status;
	if (input.claimDraft && freeEligibility !== "eligible")
		throw new Error(
			freeEligibility === "excluded" ? "FREE_REGION_EXCLUDED" : "FREE_REGION_UNVERIFIED",
		);
	// New GTA presets require paid account funding. Accepted historical trials still replay above.
	if (publicToolPrompt(input.prompt)) throw new Error("GUEST_PRODUCT_UNAVAILABLE");
	const identity = dependencies.resolveIdentity(boundary.headers);
	if (!identity) throw new Error("GUEST_TRUSTED_CLIENT_REQUIRED");
	if (!isRandomDeviceId(input.deviceId)) throw new Error("GUEST_DEVICE_INVALID");

	const loaded = await dependencies.loadCapability();
	const abuseHmac = requireGuestAbuseHmac(loaded.config);
	if (!loaded.config.enabled || !loaded.config.promotionPeriod) {
		return rejectGuestAdmission(
			dependencies,
			boundary,
			input,
			abuseHmac,
			loaded.config.promotionPeriod,
			loaded.config.abuseEvidenceTtlMs,
			startedAt,
			"CAPABILITY",
			new Error("GUEST_CAPABILITY_DISABLED"),
		);
	}
	try {
		assertGuestCapabilityVersion(input.capabilityVersion, loaded.snapshot.version);
	} catch (error) {
		return rejectGuestAdmission(
			dependencies,
			boundary,
			input,
			abuseHmac,
			loaded.config.promotionPeriod,
			loaded.config.abuseEvidenceTtlMs,
			startedAt,
			"CAPABILITY",
			error,
		);
	}
	if (!isGuestTrialModel(input.productKey, input.skuKey)) {
		throw new Error("GUEST_PRODUCT_UNAVAILABLE");
	}
	const browserSubjectHash = readGuestBrowserSubject(boundary.headers);
	if (!browserSubjectHash) throw new Error("GUEST_BROWSER_COOKIE_REQUIRED");
	// The original Generate request starts both operations. Drain them before
	// releasing this request's DB client; a failed challenge never admits work.
	const [challenge, claim] = await Promise.allSettled([
		dependencies.verifyTurnstile({
			token: input.turnstileToken,
			hostname: new URL(dependencies.saasOrigin).hostname,
			clientIp: identity.ip,
			now: startedAt,
			config: loaded.config,
		}),
		input.claimDraft
			? dependencies.claimSource?.(
					boundary,
					input,
					loaded.snapshot.products?.map((p) => p.key) ?? [],
				)
			: undefined,
	]);
	const now = dependencies.now();
	if (challenge.status === "rejected" || challenge.value.expiresAt <= now) {
		return rejectGuestAdmission(
			dependencies,
			boundary,
			input,
			abuseHmac,
			loaded.config.promotionPeriod,
			loaded.config.abuseEvidenceTtlMs,
			now,
			"TURNSTILE",
			challenge.status === "rejected"
				? challenge.reason
				: new ORPCError("FORBIDDEN", { message: "TURNSTILE_EXPIRED" }),
		);
	}
	if (claim.status === "rejected") throw claim.reason;
	const verifiedTurnstile = challenge.value;
	const reviewed = claim.value;
	const source: GuestSourceAsset | null = reviewed
		? {
				id: reviewed.assetId,
				ownerType: "USER",
				ownerId: reviewed.ownerId,
				kind: "INPUT",
				status: "READY",
				retentionClass: "GUEST_TRIAL",
				byteSize: BigInt(reviewed.byteSize),
				mimeType: reviewed.mimeType,
				checksum: reviewed.checksum,
				deleteAfter: reviewed.deleteAfter ? new Date(reviewed.deleteAfter) : null,
				verificationValidUntil: reviewed.verificationValidUntil
					? new Date(reviewed.verificationValidUntil)
					: null,
			}
		: await dependencies.loadSourceAsset(input.sourceAssetId, boundary.ownerId);
	if (
		(reviewed && !(new Date(reviewed.claimExpiresAt) > now)) ||
		source?.id !== input.sourceAssetId ||
		!isEligibleGuestSource(source, boundary.ownerId, loaded.config, now)
	) {
		return rejectGuestAdmission(
			dependencies,
			boundary,
			input,
			abuseHmac,
			loaded.config.promotionPeriod,
			loaded.config.abuseEvidenceTtlMs,
			now,
			"INPUT",
			new Error("GUEST_INPUT_UNAVAILABLE"),
		);
	}
	const bootstrap =
		reviewed && reviewed.promotionPeriod === loaded.config.promotionPeriod
			? {
					id: reviewed.bootstrapId,
					claimedDraftId: reviewed.draftId,
					sourceAssetId: reviewed.assetId,
				}
			: await dependencies.loadSourceBootstrap({
					ownerId: boundary.ownerId,
					promotionPeriod: loaded.config.promotionPeriod,
					sourceAssetId: source.id,
					now,
				});
	if (!bootstrap?.claimedDraftId || bootstrap.sourceAssetId !== source.id) {
		return rejectGuestAdmission(
			dependencies,
			boundary,
			input,
			abuseHmac,
			loaded.config.promotionPeriod,
			loaded.config.abuseEvidenceTtlMs,
			now,
			"INPUT",
			new Error("GUEST_INPUT_UNAVAILABLE"),
		);
	}

	const modelInput = {
		kind: "image-to-image" as const,
		prompt: input.prompt.trim(),
		sourceAssetId: source.id,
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
		quote.credits !== loaded.config.sponsorCredits ||
		quote.credits !== GUEST_MEDIA_SPONSOR_CREDITS ||
		quote.costMicros <= 0n
	) {
		return rejectGuestAdmission(
			dependencies,
			boundary,
			input,
			abuseHmac,
			loaded.config.promotionPeriod,
			loaded.config.abuseEvidenceTtlMs,
			now,
			"QUOTE",
			new Error("GUEST_PRICE_CHANGED"),
		);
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
	// Keep one scanner per admission so retries query the same accepted SeeAPI task.
	const promptSelection =
		dependencySelection === "default" ? createTextModerationAdapter(process.env) : undefined;
	const moderation = await moderateTextWithRetry(
		{
			text: modelInput.prompt,
			ruleVersion: TEXT_MODERATION_RULE_VERSION,
		},
		(value) =>
			promptSelection
				? promptSelection.adapter.moderateText(value)
				: dependencies.moderatePrompt(value),
	);
	const moderationProvider =
		promptSelection?.provider ??
		dependencies.moderationProvider ??
		textModerationProviderForEnvironment(process.env);
	if (moderation.decision !== "ALLOW") {
		try {
			await dependencies.recordModerationDenial?.(
				{
					...moderation,
					provider: moderationProvider,
					inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quoteBase),
				},
				{
					userId: boundary.ownerId,
					audience: "GUEST",
					browserSubjectHash,
					prompt: modelInput.prompt,
					productKey: input.productKey,
					sourceAssetId: source.id,
				},
			);
		} catch {
			// Optional administrator diagnostics cannot replace the safe content decision.
		}
		return rejectGuestAdmission(
			dependencies,
			boundary,
			input,
			abuseHmac,
			loaded.config.promotionPeriod,
			loaded.config.abuseEvidenceTtlMs,
			now,
			"CONTENT",
			new TextModerationError({ ...moderation, decision: moderation.decision }),
		);
	}
	const sourceSessionHash = hashGuestAbuseBinding(
		abuseHmac.secretKey,
		abuseHmac.keyVersion,
		"guest-source-session",
		boundary.sessionId,
	);
	const deviceHash = hashGuestAbuseBinding(
		abuseHmac.secretKey,
		abuseHmac.keyVersion,
		"guest-device",
		input.deviceId,
	);
	const idempotencyFingerprint = hashGuestAbuseBinding(
		abuseHmac.secretKey,
		abuseHmac.keyVersion,
		"guest-admission-idempotency",
		[
			boundary.ownerId,
			input.idempotencyKey,
			source.id,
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
		freeEligibility,
		ownerId: boundary.ownerId,
		promotionPeriod: loaded.config.promotionPeriod,
		capabilityVersion: loaded.snapshot.version,
		sourceSessionHash,
		deviceHash,
		ipHash: hashGuestAbuseBinding(
			abuseHmac.secretKey,
			abuseHmac.keyVersion,
			"guest-ip",
			identity.ip,
		),
		subnetHash: hashGuestAbuseBinding(
			abuseHmac.secretKey,
			abuseHmac.keyVersion,
			"guest-subnet",
			identity.subnet,
		),
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint,
		denialSubjectHash: guestDenialSubjectHash(boundary.ownerId, abuseHmac),
		turnstile: verifiedTurnstile,
		sourceDraftId: bootstrap.claimedDraftId,
		sourceBootstrapId: bootstrap.id,
		sourceAssetId: source.id,
		sourceAssetChecksum: source.checksum,
		now: dependencies.now(),
		retentionMs: loaded.config.retentionMs,
		serviceTimeMs: GUEST_ESTIMATED_SERVICE_TIME_MS,
		queueCapacity: GUEST_QUEUE_CAPACITY,
		maximumBytes: loaded.config.maximumBytes,
		maximumRequestsPerMinute: loaded.config.limits.maximumRequestsPerMinute,
		maximumAcceptedTrialsPerSessionPerDay:
			loaded.config.limits.maximumAcceptedTrialsPerSessionPerDay,
		maximumAcceptedTrialsPerDevicePerDay: loaded.config.limits.maximumAcceptedTrialsPerDevicePerDay,
		maximumGlobalRequestsPerMinute: loaded.config.limits.maximumGlobalRequestsPerMinute,
		maximumGlobalRequestsPerHour: loaded.config.limits.maximumGlobalRequestsPerHour,
		abuseEvidenceTtlMs: loaded.config.abuseEvidenceTtlMs,
		riskBudgetMicros: loaded.config.riskBudgetMicros,
		sponsorCredits: loaded.config.sponsorCredits,
		assetModeration: {
			provider: imageModerationProviderForEnvironment(process.env),
			ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
		},
		quote: {
			...quoteBase,
			moderation: {
				...moderation,
				provider: moderationProvider,
				inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quoteBase),
			},
		},
	} satisfies CreateGuestGenerationTransactionInput;
	try {
		return await dependencies.createTransaction(transactionInput);
	} catch (error) {
		const reason = transactionDenialReason(error);
		if (!reason) throw error;
		if (dependencies.transactionRecordsDenials === true) throw error;
		return rejectGuestAdmission(
			dependencies,
			boundary,
			input,
			abuseHmac,
			loaded.config.promotionPeriod,
			loaded.config.abuseEvidenceTtlMs,
			now,
			reason,
			error,
		);
	}
}

async function rejectGuestAdmission(
	dependencies: GuestAdmissionDependencies,
	boundary: GuestAdmissionBoundary,
	_input: SubmitGuestGenerationInput,
	abuseHmac: { secretKey: string; keyVersion: string },
	promotionPeriod: string | null,
	evidenceTtlMs: number,
	now: Date,
	reason: GuestAdmissionDenialReason,
	error: unknown,
): Promise<never> {
	if (promotionPeriod) {
		const subjectHash = guestDenialSubjectHash(boundary.ownerId, abuseHmac);
		await dependencies
			.recordDenial({ promotionPeriod, reason, subjectHash, now, evidenceTtlMs })
			.catch(() => undefined);
	}
	throw error instanceof Error ? error : new Error("GUEST_ADMISSION_REJECTED");
}

function guestDenialSubjectHash(
	ownerId: string,
	abuseHmac: { secretKey: string; keyVersion: string },
): string {
	return hashGuestAbuseBinding(
		abuseHmac.secretKey,
		abuseHmac.keyVersion,
		"guest-denial-owner",
		ownerId,
	);
}

function transactionDenialReason(error: unknown): GuestAdmissionDenialReason | null {
	if (!(error instanceof Error)) return null;
	const reasonByCode: Partial<Record<string, GuestAdmissionDenialReason>> = {
		GUEST_DEVICE_LIMIT: "DEVICE_LIMIT",
		GUEST_GLOBAL_RATE_LIMIT: "GLOBAL_RATE_LIMIT",
		GUEST_INPUT_UNAVAILABLE: "INPUT",
		GUEST_IP_RATE_LIMIT: "IP_RATE_LIMIT",
		GUEST_LINK_IN_PROGRESS: "TRIAL_UNAVAILABLE",
		GUEST_OWNER_CAPACITY: "OWNER_CAPACITY",
		GUEST_PRICE_CHANGED: "QUOTE",
		GUEST_QUEUE_CAPACITY: "QUEUE_CAPACITY",
		GUEST_RISK_CAPACITY: "RISK_CAPACITY",
		GUEST_SUBNET_RATE_LIMIT: "SUBNET_RATE_LIMIT",
		GUEST_TRIAL_UNAVAILABLE: "TRIAL_UNAVAILABLE",
		TURNSTILE_REPLAYED: "TURNSTILE_REPLAY",
	};
	return reasonByCode[error.message] ?? null;
}

function isEligibleGuestSource(
	source: GuestSourceAsset | null,
	ownerId: string,
	config: GuestAdmissionConfig,
	now: Date,
): source is GuestSourceAsset & { checksum: string } {
	return Boolean(
		source &&
		source.ownerType === "USER" &&
		source.ownerId === ownerId &&
		source.kind === "INPUT" &&
		source.status === "READY" &&
		source.retentionClass === "GUEST_TRIAL" &&
		source.deleteAfter &&
		source.deleteAfter > now &&
		source.verificationValidUntil &&
		source.verificationValidUntil > now &&
		source.byteSize <= BigInt(config.maximumBytes) &&
		config.mimeTypes.includes(source.mimeType as (typeof config.mimeTypes)[number]) &&
		source.checksum &&
		/^[a-f0-9]{64}$/.test(source.checksum),
	);
}

function assertExactOrigin(actualValue: string | null, expectedValue: string): void {
	let actual: URL;
	let expected: URL;
	try {
		if (!actualValue || !expectedValue) throw new Error("missing");
		actual = new URL(actualValue);
		expected = new URL(expectedValue);
	} catch {
		throw new Error("FORBIDDEN_ORIGIN");
	}
	if (actualValue !== actual.origin || actual.origin !== expected.origin) {
		throw new Error("FORBIDDEN_ORIGIN");
	}
}

function isRandomDeviceId(value: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function requiredSecret(value: string | null): string {
	if (!value) throw new Error("GUEST_CONFIGURATION_ERROR");
	return value;
}
