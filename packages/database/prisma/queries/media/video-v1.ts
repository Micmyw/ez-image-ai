import { createHash } from "node:crypto";

import { FRONT_ROW_CONTRACT_VERSION } from "@repo/config/front-row";
import { validHungryCatPhoto } from "@repo/config/hungry-cat";
import { HUNGRY_CAT_CONTRACT, HUNGRY_CAT_PROMPT } from "@repo/config/hungry-cat.server";
import { readVideoInternalFundingSnapshot } from "@repo/config/video-internal-funding";
import {
	HAPPYWAN_MODEL_CONTRACT_VERSION,
	SEEDANCE_26_MODEL_CONTRACT_VERSION,
	SEEDANCE_26_VIDEO_KEY,
	isHappyWanVideo,
	validHappyWanFrame,
	validSeedance26Frame,
	MAGI_VIDEO_KEY,
	MAGI_MODEL_CONTRACT_VERSION,
	VIDEO_MODEL_CATALOG_VERSION,
	videoGenerationKeys,
} from "@repo/config/video-models";
import {
	createVideoResolutionPolicy,
	readVideoAudioSafetyPolicy,
	videoOutputConstraints,
	type VideoAudioSafetyPolicy,
} from "@repo/config/video-output";
import { readVideoRetailDisplay } from "@repo/config/video-pricing.server";
import {
	readVideoVisualSafetyProfile,
	type VideoVisualSafetyProfile,
} from "@repo/config/video-safety";
import { readVideoSharedFundingSnapshot } from "@repo/config/video-shared-funding";
import {
	videoSubmissionInputSchema,
	type VideoSubmissionInput,
} from "@repo/config/video-submission";
import {
	isSourceTemplateRequest,
	readSourceTemplateInternalRequest,
	SOURCE_TEMPLATE_CONTRACT_VERSION,
	type SourceTemplateInternalRequest,
} from "@repo/config/video-template-execution.server";
import {
	readVideoTextSafetyProfile,
	type VideoTextSafetyProfile,
} from "@repo/config/video-text-safety";
import {
	VIDEO_V1_MODEL_CONTRACT_VERSION,
	VIDEO_V1_PRODUCT_KEY,
	videoV1InputSchema,
	videoV1ReceiptInputSchema,
} from "@repo/config/video-v1";

import type { Prisma } from "../../generated/client";
import { lockMediaAssetGenerationBindings } from "./asset-binding-locks";
import { reserveCreditsInTransaction } from "./credits";
import { fingerprintGenerationQuoteSecurityPayload } from "./quotes";
import { effectiveMediaStorageLimit, freezeAggregateStoragePolicy } from "./storage-quota";
import { lockOwnerStorageUsage } from "./storage-usage-locks";
import {
	runReadCommitted,
	runSerializable,
	type MediaDatabaseClient,
	type MediaTransactionClient,
	type PaidCreditFundingPolicy,
} from "./types";
import { assertVideoRetailEligibility } from "./video-retail-eligibility";
import {
	sourceTemplateAdmissionData,
	findSourceTemplateRoleInputs,
} from "./video-source-template-admission";
import {
	canonicalVideoTemplateJson,
	templateAdmissionData,
	assertTemplateAdmissionSnapshot,
	findTemplateRoleInputs,
	type TemplateAdmission,
} from "./video-template-admission";
import { recordVideoTemplateBusinessEvent } from "./video-template-events";
import {
	videoTemplateSceneReservationKey,
	videoTemplateSceneReservationBytes,
} from "./video-template-storage";
import { videoPlaybackSelect } from "./video-v1-fulfillment";
import {
	videoOutputStoragePolicy,
	videoOutputReservationBytes,
	videoOutputReservationKey,
	videoOwnerStorageUsage,
} from "./video-v1-storage";

const ENGINE = "video-workflow-v1";
type VideoRequest = ReturnType<typeof videoV1InputSchema.parse> | SourceTemplateInternalRequest;
function parseVideoRequest(value: unknown, receipt = false): VideoRequest {
	if (isSourceTemplateRequest(value)) return readSourceTemplateInternalRequest(value);
	const request = (receipt ? videoV1ReceiptInputSchema : videoV1InputSchema).parse(value);
	if (
		"hungryCat" in request &&
		request.hungryCat !== undefined &&
		request.prompt !== HUNGRY_CAT_PROMPT
	)
		throw new Error("VIDEO_MODEL_SELECTION_UNSUPPORTED");
	return request;
}
function videoInputAssetIds(request: VideoRequest) {
	return isSourceTemplateRequest(request)
		? request.sourceTemplate.request.inputs.map((input) => input.assetId)
		: request.mode === "image-to-video"
			? [request.inputAssetId!]
			: [];
}
export interface VideoPrice {
	credits: bigint;
	pricingVersion: string;
	providerCostMicros: bigint;
	moderationCostMicros: bigint;
	pricingBasis: string;
	paidFundingPolicy?: PaidCreditFundingPolicy;
	pricingDetails?: Prisma.InputJsonObject;
}
export type VideoAdmissionLimits = {
	/** @deprecated Older caller compatibility only; available credits govern admission. */
	ownerConcurrency?: number;
	/** @deprecated Legacy admission fields are accepted but ignored. Capacity is checked before sending. */
	globalConcurrency?: number;
	/** @deprecated Legacy admission fields are accepted but ignored. Capacity is checked before sending. */
	providerConcurrency?: number;
	maximumStorageBytes: bigint;
	maximumInputBytes: number;
};

export function fingerprintVideoRequest(ownerId: string, request: VideoRequest): string {
	const parsed = parseVideoRequest(request, true);
	// Schema parsing determines key order; no client checksum or signed URL is accepted.
	return createHash("sha256")
		.update(
			isSourceTemplateRequest(parsed)
				? canonicalVideoTemplateJson({ ownerId, request: parsed })
				: JSON.stringify({ ownerId, request: parsed }),
		)
		.digest("hex");
}

function snapshotRequest(value: Prisma.JsonValue): VideoRequest {
	if (isSourceTemplateRequest(value)) return readSourceTemplateInternalRequest(value);
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("INVALID_VIDEO_QUOTE");
	const { mode, prompt, duration, sound } = value;
	if (typeof value.productKey === "string")
		return videoV1ReceiptInputSchema.parse({
			productKey: value.productKey,
			mode,
			prompt,
			duration,
			sound,
			resolution: value.resolution,
			aspectRatio: value.aspectRatio,
			...(mode === "image-to-video" ? { inputAssetId: value.inputAssetId } : {}),
			...(value.veoTier === undefined ? {} : { veoTier: value.veoTier }),
			...(value.frontRow === undefined ? {} : { frontRow: value.frontRow }),
			...(value.hungryCat === undefined ? {} : { hungryCat: value.hungryCat }),
		});
	return videoV1ReceiptInputSchema.parse(
		mode === "image-to-video"
			? { mode, prompt, duration, sound, inputAssetId: value.inputAssetId }
			: { mode, prompt, duration, sound, aspectRatio: value.aspectRatio },
	);
}

function requestProduct(request: VideoRequest) {
	return "productKey" in request ? request.productKey : VIDEO_V1_PRODUCT_KEY;
}

function requiredVisualSafetyProfile(
	profile: VideoVisualSafetyProfile,
	request: VideoRequest,
): VideoVisualSafetyProfile {
	// Legacy fallback is only for already accepted jobs. New quotes/admissions
	// must supply an explicit server-owned profile, never the mutable runtime default.
	if (!profile) throw new Error("VIDEO_SAFETY_PROFILE_REQUIRED");
	return readVideoVisualSafetyProfile({ ...request, visualSafetyProfile: profile });
}
function requiredTextSafetyProfile(profile: VideoTextSafetyProfile): VideoTextSafetyProfile {
	if (!profile) throw new Error("VIDEO_TEXT_SAFETY_PROFILE_REQUIRED");
	return readVideoTextSafetyProfile({ textSafetyProfile: profile });
}
function requiredAudioSafetyPolicy(policy: VideoAudioSafetyPolicy): VideoAudioSafetyPolicy {
	if (!policy) throw new Error("VIDEO_AUDIO_SAFETY_POLICY_REQUIRED");
	const parsed = readVideoAudioSafetyPolicy({ audioSafetyPolicy: policy });
	if (parsed.mode !== "not_requested") throw new Error("VIDEO_AUDIO_SAFETY_POLICY_CHANGED");
	return parsed;
}
function requestContract(request: VideoRequest) {
	if (isSourceTemplateRequest(request)) return SOURCE_TEMPLATE_CONTRACT_VERSION;
	if (!("productKey" in request)) return VIDEO_V1_MODEL_CONTRACT_VERSION;
	if (request.hungryCat !== undefined) return HUNGRY_CAT_CONTRACT;
	if (request.productKey === SEEDANCE_26_VIDEO_KEY) return SEEDANCE_26_MODEL_CONTRACT_VERSION;
	if (isHappyWanVideo(request.productKey))
		return request.frontRow === undefined
			? HAPPYWAN_MODEL_CONTRACT_VERSION
			: FRONT_ROW_CONTRACT_VERSION;
	return request.productKey === MAGI_VIDEO_KEY
		? MAGI_MODEL_CONTRACT_VERSION
		: VIDEO_MODEL_CATALOG_VERSION;
}
function videoPricingSnapshot(price: VideoPrice) {
	return {
		schemaVersion: 1,
		credits: price.credits.toString(),
		providerCostMicros: price.providerCostMicros.toString(),
		moderationCostMicros: price.moderationCostMicros.toString(),
		pricingBasis: price.pricingBasis,
		pricingVersion: price.pricingVersion,
		...(price.paidFundingPolicy
			? {
					paidFundingPolicy: {
						minimumUsdMicrosPerCredit: price.paidFundingPolicy.minimumUsdMicrosPerCredit.toString(),
					},
				}
			: {}),
		...(price.pricingDetails ? { pricingDetails: price.pricingDetails } : {}),
		settlementPolicy: {
			unitCredits: price.credits.toString(),
			requestedOutputCount: 1,
			maxCharge: price.credits.toString(),
		},
	};
}

async function findSealedInput(
	ownerId: string,
	request: VideoRequest,
	maximumInputBytes: number,
	tx: MediaDatabaseClient,
	now: Date,
) {
	if (request.mode === "text-to-video") return null;
	const asset = await tx.mediaAsset.findFirst({
		where: {
			id: request.inputAssetId,
			ownerType: "USER",
			ownerId,
			deletedAt: null,
			status: { in: ["VERIFYING", "READY"] },
			finalizedAt: { not: null },
			OR: [{ deleteAfter: null }, { deleteAfter: { gt: now } }],
		},
	});
	return assertSealedInput(asset, maximumInputBytes, now, request);
}

function assertSealedInput(
	asset: Prisma.MediaAssetGetPayload<{}> | null,
	maximumInputBytes: number,
	now: Date,
	request: VideoRequest,
) {
	const productKey = requestProduct(request);
	if (
		!asset ||
		(asset.deleteAfter !== null && asset.deleteAfter <= now) ||
		!asset.checksum ||
		!/^[a-f0-9]{64}$/i.test(asset.checksum) ||
		!["image/jpeg", "image/png"].includes(asset.mimeType) ||
		asset.byteSize <= 0n ||
		asset.byteSize > BigInt(maximumInputBytes) ||
		!asset.width ||
		!asset.height ||
		asset.width < 1 ||
		asset.height < 1 ||
		(productKey === SEEDANCE_26_VIDEO_KEY && !validSeedance26Frame(asset.width, asset.height)) ||
		(isHappyWanVideo(productKey) && !validHappyWanFrame(asset.width, asset.height)) ||
		("hungryCat" in request &&
			request.hungryCat !== undefined &&
			!validHungryCatPhoto(asset.width, asset.height)) ||
		(productKey === MAGI_VIDEO_KEY &&
			(Math.min(asset.width, asset.height) < 16 ||
				Math.max(asset.width, asset.height) > 10_000 ||
				asset.width * asset.height > 16_000_000 ||
				Math.max(asset.width, asset.height) > 100 * Math.min(asset.width, asset.height))) ||
		(asset.verificationEngine !== ENGINE && asset.status !== "READY")
	)
		throw new Error("VIDEO_INPUT_NOT_AVAILABLE");
	return asset;
}

type VideoQuoteRecordInput = {
	ownerId: string;
	actorIsAdmin?: boolean;
	request: VideoRequest;
	price: VideoPrice;
	visualSafetyProfile: VideoVisualSafetyProfile;
	textSafetyProfile: VideoTextSafetyProfile;
	audioSafetyPolicy: VideoAudioSafetyPolicy;
	maximumInputBytes: number;
	template?: TemplateAdmission;
};

export async function createVideoQuoteRecord(
	input: VideoQuoteRecordInput,
	client: MediaTransactionClient,
) {
	return runSerializable(
		client,
		async (tx) => (await createVideoQuoteInTransaction(input, tx)).publicQuote,
	);
}

async function createVideoQuoteInTransaction(
	input: VideoQuoteRecordInput,
	tx: MediaDatabaseClient,
	submission?: { id: string; fingerprint: string; admitting: boolean },
) {
	const request = parseVideoRequest(input.request);
	const visualSafetyProfile = requiredVisualSafetyProfile(input.visualSafetyProfile, request);
	const textSafetyProfile = requiredTextSafetyProfile(input.textSafetyProfile);
	const audioSafetyPolicy = requiredAudioSafetyPolicy(input.audioSafetyPolicy);
	const resolutionPolicy =
		"productKey" in request ? createVideoResolutionPolicy(request) : undefined;
	if (
		input.price.credits <= 0n ||
		input.price.providerCostMicros <= 0n ||
		input.price.moderationCostMicros < 0n ||
		!input.price.pricingVersion ||
		!input.price.pricingBasis
	)
		throw new Error("VIDEO_PRICE_NOT_CONFIGURED");
	const now = await admissionTime(tx, input);
	// The atomic submission revalidates once under the credit-account lock.
	if (!submission?.admitting)
		await assertVideoRetailEligibility(input.ownerId, input.price.pricingDetails, tx, now);
	if (request.mode === "image-to-video")
		await lockMediaAssetGenerationBindings(
			input.template
				? [input.template.request.inputs.leftAssetId, input.template.request.inputs.rightAssetId]
				: videoInputAssetIds(request),
			tx,
		);
	const asset = await findSealedInput(input.ownerId, request, input.maximumInputBytes, tx, now);
	const templateData = isSourceTemplateRequest(request)
		? await sourceTemplateAdmissionData(input.ownerId, request, input.maximumInputBytes, tx, now)
		: input.template
			? await templateAdmissionData(input.ownerId, input.template, input.maximumInputBytes, tx, now)
			: {};
	const requestFingerprint =
		input.template || isSourceTemplateRequest(request)
			? createHash("sha256")
					.update(
						canonicalVideoTemplateJson({
							ownerId: input.ownerId,
							request,
							...templateData,
							visualSafetyProfile,
							textSafetyProfile,
							audioSafetyPolicy,
						}),
					)
					.digest("hex")
			: fingerprintVideoRequest(input.ownerId, request);
	const quote = {
		ownerType: "USER" as const,
		ownerId: input.ownerId,
		submittedByUserId: input.ownerId,
		productKey: requestProduct(request),
		catalogVersion: requestContract(request),
		pricingVersion: input.price.pricingVersion,
		credits: input.price.credits,
		costMicros: input.price.providerCostMicros + input.price.moderationCostMicros,
		expiresAt: new Date(now.getTime() + 10 * 60_000),
		inputSnapshot: {
			...request,
			...(submission ? { submissionFingerprint: submission.fingerprint } : {}),
			...templateData,
			visualSafetyProfile,
			textSafetyProfile,
			audioSafetyPolicy,
			outputStoragePolicy: videoOutputStoragePolicy,
			...(resolutionPolicy ? { resolutionPolicy } : {}),
			schemaVersion: 1,
			modelContractVersion: requestContract(request),
			requestFingerprint,
			inputIdentity: asset
				? {
						assetId: asset.id,
						checksum: asset.checksum,
						objectKey: asset.objectKey,
						storageEtag: asset.storageEtag,
						storageVersionId: asset.storageVersionId,
						verificationGeneration: asset.verificationGeneration,
					}
				: null,
		},
		pricingSnapshot: videoPricingSnapshot(input.price),
	};
	const record = await tx.generationQuote.create({
		data: {
			...quote,
			...(submission ? { id: submission.id } : {}),
			inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quote),
			moderationDecision: "PENDING_VIDEO_WORKFLOW",
			moderationProvider: ENGINE,
			moderationRuleVersion: requestContract(request),
			moderationReasonCode: "PENDING_VIDEO_WORKFLOW",
		},
	});
	return { record, asset, publicQuote: publicVideoQuote(record) };
}

export type VideoQuoteResult = {
	quoteId: string;
	credits: string;
	pricing?: NonNullable<ReturnType<typeof readVideoRetailDisplay>>;
	expiresAt: string;
	requestFingerprint: string;
};

function publicVideoQuote(record: Prisma.GenerationQuoteGetPayload<{}>): VideoQuoteResult {
	const pricing = readVideoRetailDisplay(
		(record.pricingSnapshot as Prisma.JsonObject).pricingDetails,
	);
	return {
		quoteId: record.id,
		credits: record.credits.toString(),
		...(pricing ? { pricing } : {}),
		expiresAt: record.expiresAt.toISOString(),
		requestFingerprint: (record.inputSnapshot as Prisma.JsonObject).requestFingerprint as string,
	};
}

export async function findExistingVideoAdmission(
	input: {
		ownerId: string;
		idempotencyKey: string;
		request: VideoRequest;
		template?: TemplateAdmission;
	},
	tx: MediaDatabaseClient,
) {
	const job = await tx.generationJob.findUnique({
		where: {
			ownerType_ownerId_idempotencyKey: {
				ownerType: "USER",
				ownerId: input.ownerId,
				idempotencyKey: input.idempotencyKey,
			},
		},
		include: { videoExecution: true, reservation: true },
	});
	if (!job) return null;
	assertTemplateAdmissionSnapshot(job.inputSnapshot, input.template, false);
	if (
		job.executionEngine !== ENGINE ||
		!job.videoExecution ||
		!job.reservation ||
		(!input.template &&
			fingerprintVideoRequest(input.ownerId, snapshotRequest(job.inputSnapshot)) !==
				fingerprintVideoRequest(input.ownerId, input.request))
	)
		throw new Error("IDEMPOTENCY_CONFLICT");
	return job;
}

export function videoSubmissionIdentity(input: VideoSubmissionInput & { ownerId: string }) {
	const parsed = videoSubmissionInputSchema.parse({
		idempotencyKey: input.idempotencyKey,
		request: input.request,
		expectedCredits: input.expectedCredits,
		expectedPricing: input.expectedPricing,
	});
	const hash = (value: unknown) =>
		createHash("sha256").update(canonicalVideoTemplateJson(value)).digest("hex");
	return {
		quoteId: `video_submit_${hash([input.ownerId, parsed.idempotencyKey])}`,
		fingerprint: hash({ ownerId: input.ownerId, ...parsed }),
	};
}

/** Accepted submissions replay before current admission, price or quote-expiry checks. */
export async function findExistingVideoSubmission(
	input: VideoSubmissionInput & { ownerId: string },
	tx: MediaDatabaseClient,
) {
	const identity = videoSubmissionIdentity(input);
	const job = await findExistingVideoAdmission(input, tx);
	if (
		job &&
		(job.quoteId !== identity.quoteId ||
			(job.inputSnapshot as Prisma.JsonObject).submissionFingerprint !== identity.fingerprint)
	)
		throw new Error("IDEMPOTENCY_CONFLICT");
	return job;
}

/** Ordinary video only: one commit for quote, job, bindings, credits and execution intent. */
export async function submitVideoJobRecord(
	input: Omit<VideoJobRecordInput, "quoteId" | "template"> & VideoSubmissionInput,
	client: MediaTransactionClient,
) {
	const identity = videoSubmissionIdentity(input);
	const result = await runReadCommitted(client, async (tx) => {
		await tx.$executeRaw`
			SELECT pg_advisory_xact_lock(hashtextextended(${`USER:${input.ownerId}:generation-concurrency`}, 0))`;
		const replay = await findExistingVideoSubmission(input, tx);
		if (replay) return { kind: "created" as const, jobId: replay.id, replayed: true };
		const existing = await tx.generationQuote.findFirst({
			where: {
				id: identity.quoteId,
				ownerType: "USER",
				ownerId: input.ownerId,
				submittedByUserId: input.ownerId,
			},
		});
		if (existing) {
			if (
				(existing.inputSnapshot as Prisma.JsonObject).submissionFingerprint !==
					identity.fingerprint ||
				existing.inputFingerprint !== fingerprintGenerationQuoteSecurityPayload(existing)
			)
				throw new Error("IDEMPOTENCY_CONFLICT");
			if (existing.expiresAt <= (await admissionTime(tx, input))) throw new Error("QUOTE_EXPIRED");
			// This key already received a changed price. Only an explicit quote
			// confirmation may authorize it; a retry can never turn into a charge.
			return { kind: "quote_only" as const, quote: publicVideoQuote(existing) };
		}
		const matches =
			input.price.credits.toString() === input.expectedCredits &&
			canonicalVideoTemplateJson(readVideoRetailDisplay(input.price.pricingDetails) ?? null) ===
				canonicalVideoTemplateJson(input.expectedPricing);
		// Preserve owner -> storage -> input -> credit-account lock order. The
		// prepared quote and immutable input remain protected through admission.
		if (matches) await lockOwnerStorageUsage({ ownerType: "USER", ownerId: input.ownerId }, tx);
		const prepared = await createVideoQuoteInTransaction(
			{
				...input,
				maximumInputBytes: input.limits.maximumInputBytes,
			},
			tx,
			{ id: identity.quoteId, fingerprint: identity.fingerprint, admitting: matches },
		);
		if (!matches) return { kind: "quote_only" as const, quote: prepared.publicQuote };
		const accepted = await createVideoJobInTransaction(
			{ ...input, quoteId: identity.quoteId },
			tx,
			prepared,
		);
		return { kind: "created" as const, ...accepted };
	});
	if (result.kind === "created") await recordVideoReservationCommitted(result, client);
	return result;
}

type VideoJobRecordInput = {
	ownerId: string;
	actorIsAdmin?: boolean;
	quoteId: string;
	idempotencyKey: string;
	request: VideoRequest;
	price: VideoPrice;
	visualSafetyProfile: VideoVisualSafetyProfile;
	textSafetyProfile: VideoTextSafetyProfile;
	audioSafetyPolicy: VideoAudioSafetyPolicy;
	limits: VideoAdmissionLimits;
	requestReceivedAt?: Date;
	paidFundingPolicy?: PaidCreditFundingPolicy;
	template?: TemplateAdmission;
};

export async function createVideoJobRecord(
	input: VideoJobRecordInput,
	client: MediaTransactionClient,
) {
	const accepted = await runReadCommitted(client, (tx) => createVideoJobInTransaction(input, tx));
	await recordVideoReservationCommitted(accepted, client);
	return accepted;
}

async function createVideoJobInTransaction(
	input: VideoJobRecordInput,
	tx: MediaDatabaseClient,
	prepared?: Awaited<ReturnType<typeof createVideoQuoteInTransaction>>,
) {
	const request = parseVideoRequest(input.request, true);
	if (!input.idempotencyKey.trim() || input.idempotencyKey.length > 128)
		throw new Error("INVALID_IDEMPOTENCY_KEY");
	// Every mutable admission predicate is protected by the ordered advisory/
	// row locks below. READ COMMITTED observes the prior lock holder's commit;
	// a SERIALIZABLE snapshot taken before waiting needlessly aborts busy bursts.
	const admissionTransactionStartedAt = new Date().toISOString();
	// Quote security fields are database-immutable. Read them before joining the
	// owner admission lock, but defer all errors until an accepted replay is checked.
	const quote =
		prepared?.record ??
		(await tx.generationQuote.findFirst({
			where: {
				id: input.quoteId,
				ownerType: "USER",
				ownerId: input.ownerId,
				submittedByUserId: input.ownerId,
			},
		}));
	if (!prepared) {
		await tx.$executeRaw`
			SELECT pg_advisory_xact_lock(hashtextextended(${`USER:${input.ownerId}:generation-concurrency`}, 0))`;
		const replay = await findExistingVideoAdmission({ ...input, request }, tx);
		if (replay) return { jobId: replay.id, replayed: true };
	}
	// Accepted receipts retain their exact historical framing. Only new
	// admissions must satisfy today's narrower model capabilities.
	parseVideoRequest(request);
	if (
		!quote ||
		quote.productKey !== requestProduct(request) ||
		quote.moderationDecision !== "PENDING_VIDEO_WORKFLOW" ||
		quote.moderationProvider !== ENGINE ||
		quote.catalogVersion !== requestContract(request) ||
		quote.inputFingerprint !== fingerprintGenerationQuoteSecurityPayload(quote)
	)
		throw new Error("INVALID_VIDEO_QUOTE");
	// This must be a separate statement AFTER the advisory lock returns: a
	// statement that waits for a lock can otherwise retain its pre-wait snapshot.
	const [capacity] = await tx.$queryRaw<
		Array<{
			now: Date;
			quoteUsed: boolean;
			blocked: boolean;
		}>
	>`
			SELECT clock_timestamp() AS "now",
				EXISTS(SELECT 1 FROM "generation_job" WHERE "quoteId" = ${quote.id}) AS "quoteUsed",
				EXISTS(
					SELECT 1 FROM "runtime_config_override"
					WHERE "active" = true AND "value" = 'false'::jsonb
						AND "configKey" = ANY(${admissionKeys(input)}::text[])
				) AS "blocked"`;
	if (!capacity) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
	const { now } = capacity;
	if (capacity.quoteUsed) throw new Error("VIDEO_QUOTE_ALREADY_USED");
	if (quote.expiresAt <= now) throw new Error("QUOTE_EXPIRED");
	if (
		quote.pricingVersion !== input.price.pricingVersion ||
		quote.credits !== input.price.credits ||
		quote.costMicros !== input.price.providerCostMicros + input.price.moderationCostMicros ||
		quote.inputFingerprint !==
			fingerprintGenerationQuoteSecurityPayload({
				...quote,
				pricingSnapshot: videoPricingSnapshot(input.price),
			})
	)
		throw new Error("PRICE_CHANGED");
	const funding = input.price.pricingDetails?.funding;
	const sharedFunding = readVideoSharedFundingSnapshot(funding);
	if (
		(funding !== undefined &&
			((!sharedFunding && !readVideoInternalFundingSnapshot(funding, input.ownerId, now)) ||
				input.price.pricingDetails?.paidRevenueQualified !== false ||
				input.price.paidFundingPolicy !== undefined ||
				input.paidFundingPolicy !== undefined)) ||
		(input.price.paidFundingPolicy !== undefined &&
			input.price.paidFundingPolicy.minimumUsdMicrosPerCredit !==
				input.paidFundingPolicy?.minimumUsdMicrosPerCredit)
	)
		throw new Error("VIDEO_FUNDING_POLICY_CHANGED");
	if (
		fingerprintVideoRequest(input.ownerId, snapshotRequest(quote.inputSnapshot)) !==
		fingerprintVideoRequest(input.ownerId, request)
	)
		throw new Error("VIDEO_QUOTE_INPUT_MISMATCH");
	const snap = quote.inputSnapshot as Prisma.JsonObject;
	assertTemplateAdmissionSnapshot(snap, input.template, true);
	if (!snap.visualSafetyProfile) throw new Error("VIDEO_SAFETY_PROFILE_CHANGED");
	const visualSafetyProfile = requiredVisualSafetyProfile(input.visualSafetyProfile, request);
	if (!snap.textSafetyProfile) throw new Error("VIDEO_TEXT_SAFETY_PROFILE_CHANGED");
	const textSafetyProfile = requiredTextSafetyProfile(input.textSafetyProfile);
	if (!snap.audioSafetyPolicy) throw new Error("VIDEO_AUDIO_SAFETY_POLICY_CHANGED");
	const audioSafetyPolicy = requiredAudioSafetyPolicy(input.audioSafetyPolicy);
	// Validate the frozen profile before comparing canonical security payloads.
	// Re-quote on drift; never upgrade an existing quote to a new safety policy.
	readVideoVisualSafetyProfile(snap);
	readVideoTextSafetyProfile(snap);
	readVideoAudioSafetyPolicy(snap);
	videoOutputConstraints(snap);
	if (
		quote.inputFingerprint !==
		fingerprintGenerationQuoteSecurityPayload({
			...quote,
			inputSnapshot: { ...snap, visualSafetyProfile, textSafetyProfile, audioSafetyPolicy },
		})
	)
		throw new Error("VIDEO_SAFETY_PROFILE_CHANGED");
	if (capacity.blocked) throw new Error("VIDEO_DISABLED");
	if (!prepared) await lockOwnerStorageUsage({ ownerType: "USER", ownerId: input.ownerId }, tx);
	const outputBytes = videoOutputReservationBytes(quote.inputSnapshot);
	const sceneBytes = input.template ? videoTemplateSceneReservationBytes(quote.inputSnapshot) : 0n;
	const usedBytes = await videoOwnerStorageUsage(tx, {
		ownerType: "USER",
		ownerId: input.ownerId,
	});
	if (request.mode === "image-to-video" && !prepared)
		await lockMediaAssetGenerationBindings(
			input.template
				? [input.template.request.inputs.leftAssetId, input.template.request.inputs.rightAssetId]
				: videoInputAssetIds(request),
			tx,
		);
	const asset = prepared
		? request.mode === "image-to-video"
			? assertSealedInput(prepared.asset, input.limits.maximumInputBytes, now, request)
			: null
		: await findSealedInput(input.ownerId, request, input.limits.maximumInputBytes, tx, now);
	const roleInputs = isSourceTemplateRequest(request)
		? await findSourceTemplateRoleInputs(
				input.ownerId,
				request,
				input.limits.maximumInputBytes,
				tx,
				now,
			)
		: input.template
			? await findTemplateRoleInputs(
					input.ownerId,
					input.template.request,
					input.limits.maximumInputBytes,
					tx,
					now,
				)
			: [];
	if (isSourceTemplateRequest(request)) {
		const currentData = await sourceTemplateAdmissionData(
			input.ownerId,
			request,
			input.limits.maximumInputBytes,
			tx,
			now,
		);
		if (
			canonicalVideoTemplateJson(currentData.roleInputIdentities) !==
			canonicalVideoTemplateJson(snap.roleInputIdentities)
		)
			throw new Error("ASSET_CONTENT_CHANGED");
	}
	if (input.template) {
		const currentData = await templateAdmissionData(
			input.ownerId,
			input.template,
			input.limits.maximumInputBytes,
			tx,
			now,
		);
		if (
			canonicalVideoTemplateJson(currentData.roleInputIdentities) !==
			canonicalVideoTemplateJson(snap.roleInputIdentities)
		)
			throw new Error("ASSET_CONTENT_CHANGED");
	}
	const identity = snap.inputIdentity as Prisma.JsonObject | null;
	if (
		asset &&
		(!identity ||
			identity.assetId !== asset.id ||
			identity.checksum !== asset.checksum ||
			identity.objectKey !== asset.objectKey ||
			identity.storageEtag !== asset.storageEtag ||
			identity.storageVersionId !== asset.storageVersionId ||
			identity.verificationGeneration !== asset.verificationGeneration)
	)
		throw new Error("ASSET_CONTENT_CHANGED");
	const account = await tx.creditAccount.findUnique({
		where: { ownerType_ownerId: { ownerType: "USER", ownerId: input.ownerId } },
	});
	if (!account) throw new Error("INSUFFICIENT_CREDITS");
	// Refunds and reservations share this account lock. Read qualification in a
	// separate statement after waiting; never lock billing rows in reverse order.
	await tx.$queryRaw`SELECT "id" FROM "credit_account" WHERE "id" = ${account.id} FOR UPDATE`;
	const admissionNow = await admissionTime(tx, input);
	if (quote.expiresAt <= admissionNow) throw new Error("QUOTE_EXPIRED");
	if (isSourceTemplateRequest(request))
		await sourceTemplateAdmissionData(
			input.ownerId,
			request,
			input.limits.maximumInputBytes,
			tx,
			admissionNow,
		);
	await assertVideoRetailEligibility(input.ownerId, input.price.pricingDetails, tx, admissionNow);
	const maximumStorageBytes = await effectiveMediaStorageLimit(
		{ ownerType: "USER", ownerId: input.ownerId },
		input.limits.maximumStorageBytes,
		tx,
		admissionNow,
	);
	if (maximumStorageBytes !== null && usedBytes + outputBytes + sceneBytes > maximumStorageBytes)
		throw new Error("STORAGE_QUOTA_EXCEEDED");
	const job = await tx.generationJob.create({
		data: {
			ownerType: "USER",
			ownerId: input.ownerId,
			submittedByUserId: input.ownerId,
			quoteId: quote.id,
			idempotencyKey: input.idempotencyKey,
			productKey: quote.productKey,
			catalogVersion: quote.catalogVersion,
			pricingVersion: quote.pricingVersion,
			creditsReserved: quote.credits,
			executionEngine: ENGINE,
			inputSnapshot: quote.inputSnapshot as Prisma.InputJsonValue,
			pricingSnapshot: freezeAggregateStoragePolicy(quote.pricingSnapshot, maximumStorageBytes),
		},
	});
	const creditReservationStartedAt = new Date().toISOString();
	await tx.storageUsageReservation.create({
		data: {
			ownerType: "USER",
			ownerId: input.ownerId,
			referenceKey: videoOutputReservationKey(job.id),
			bytes: outputBytes,
			// Non-temporary capacity counts until explicit release/commit, even
			// when this diagnostic timestamp passes during provider recovery.
			expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
		},
	});
	if (input.template) {
		if (sceneBytes > 0n)
			await tx.storageUsageReservation.create({
				data: {
					ownerType: "USER",
					ownerId: input.ownerId,
					referenceKey: videoTemplateSceneReservationKey(job.id),
					bytes: sceneBytes,
					expiresAt: new Date(now.getTime() + 86400000),
				},
			});
		await tx.videoTemplateExecution.create({
			data: {
				jobId: job.id,
				templateSnapshot: snap.videoEffectTemplate as Prisma.InputJsonValue,
				orderedRoleIdentities: snap.roleInputIdentities as Prisma.InputJsonValue,
			},
		});
	}
	await reserveCreditsInTransaction(
		{
			accountId: account.id,
			jobId: job.id,
			amount: quote.credits,
			referenceKey: `job:${job.id}:reserve`,
			paceFreeGeneration: true,
			paidFundingPolicy: input.paidFundingPolicy,
		},
		tx,
	);
	const creditReservationCompletedAt = new Date().toISOString();
	for (const [position, boundAsset] of [
		...new Map(
			(roleInputs.length ? roleInputs : asset ? [asset] : []).map((value) => [value.id, value]),
		).values(),
	].entries())
		await tx.generationJobAsset.create({
			data: {
				jobId: job.id,
				assetId: boundAsset.id,
				assetChecksum: boundAsset.checksum!,
				role: "INPUT",
				position,
			},
		});
	await tx.videoExecution.create({
		data: {
			jobId: job.id,
			workflowInstanceId: `video-v1-${job.id}`,
			modelContractVersion: requestContract(request),
			stage: "QUEUED",
			startState: "PENDING",
			stageData: {
				timings: {
					admissionTransactionStartedAt,
					creditReservationStartedAt,
					creditReservationCompletedAt,
					...(input.requestReceivedAt
						? { requestReceivedAt: input.requestReceivedAt.toISOString() }
						: {}),
					jobReservationWrittenAt: new Date().toISOString(),
				},
			},
		},
	});
	await recordVideoTemplateBusinessEvent(tx, {
		jobId: job.id,
		event: "accepted",
		templateSnapshot: input.template?.template,
	});
	return { jobId: job.id, replayed: false };
}

async function recordVideoReservationCommitted(
	accepted: { jobId: string; replayed: boolean },
	client: MediaDatabaseClient,
) {
	if (!accepted.replayed) {
		// Observe the durable reservation after the transaction's COMMIT has
		// returned. A crash before this diagnostic write leaves it absent; a
		// replay must never manufacture the original reservation commit time.
		const reservedAt = new Date().toISOString();
		await client.$executeRaw`
			UPDATE "video_execution" SET "stageData" = jsonb_set(
				"stageData", '{timings}', COALESCE("stageData"->'timings', '{}'::jsonb)
					|| jsonb_build_object('jobReservedAt', ${reservedAt}::text), true
			)
			WHERE "jobId" = ${accepted.jobId}
				AND "stageData" #>> '{timings,jobReservedAt}' IS NULL`;
	}
}

export async function getVideoJobRecord(ownerId: string, jobId: string, tx: MediaDatabaseClient) {
	const job = await tx.generationJob.findFirst({
		where: { id: jobId, ownerType: "USER", ownerId, executionEngine: ENGINE },
		select: {
			...videoPlaybackSelect,
			productKey: true,
			dispatchEligibleAt: true,
			creditsReserved: true,
			pricingSnapshot: true,
			failureCode: true,
			updatedAt: true,
		},
	});
	if (!job?.videoExecution || !job.reservation) throw new Error("NOT_FOUND");
	return job;
}

export async function listVideoJobRecords(
	ownerId: string,
	input: {
		cursor?: string;
		limit?: number;
		sourceTemplateKey?: string;
		sourceTemplatesOnly?: boolean;
	},
	tx: MediaDatabaseClient,
) {
	const limit = Math.min(20, Math.max(1, input.limit ?? 20));
	const sourceFilter = input.sourceTemplateKey
		? { productKey: `source-template:${input.sourceTemplateKey}` }
		: input.sourceTemplatesOnly
			? { productKey: { startsWith: "source-template:" } }
			: {};
	if (input.cursor) {
		const cursor = await tx.generationJob.findFirst({
			where: {
				id: input.cursor,
				ownerType: "USER",
				ownerId,
				executionEngine: ENGINE,
				...sourceFilter,
			},
			select: {
				id: true,
				videoExecution: { select: { jobId: true } },
				reservation: { select: { id: true } },
			},
		});
		if (!cursor?.videoExecution || !cursor.reservation) throw new Error("NOT_FOUND");
	}
	const rows = await tx.generationJob.findMany({
		where: { ownerType: "USER", ownerId, executionEngine: ENGINE, ...sourceFilter },
		select: {
			...videoPlaybackSelect,
			creditsReserved: true,
			dispatchEligibleAt: true,
			pricingSnapshot: true,
			failureCode: true,
			updatedAt: true,
		},
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
		take: limit + 1,
	});
	return {
		rows: rows.slice(0, limit),
		nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
	};
}

type AdmissionTarget = Pick<VideoQuoteRecordInput, "request" | "template" | "actorIsAdmin">;

function admissionKeys({ request, template, actorIsAdmin }: AdmissionTarget) {
	const models = [requestProduct(request)];
	const effect = template?.template;
	if (effect && effect.schemaVersion !== 2)
		models.push(effect.scene.productKey, "image-nano-banana-2-lite");
	return videoGenerationKeys(models, !effect && !isSourceTemplateRequest(request) && !actorIsAdmin);
}

// Check the current switches with the clock read, including after waiting on the credit lock.
async function admissionTime(tx: MediaDatabaseClient, input: AdmissionTarget): Promise<Date> {
	const [row] = await tx.$queryRaw<Array<{ now: Date; blocked: boolean }>>`
		SELECT clock_timestamp() AS "now", EXISTS (
			SELECT 1 FROM runtime_config_override WHERE active AND value = 'false'::jsonb
			AND "configKey" = ANY(${admissionKeys(input)}::text[])
		) AS blocked`;
	if (!row) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
	if (row.blocked) throw new Error("VIDEO_DISABLED");
	return row.now;
}
