import {
	isPermittedModerationEvidence,
	MODERATION_BYPASS_REASON,
	temporaryReferenceSchema,
} from "@repo/config";
import { EZPIC_PRODUCT_KEYS, LEGACY_EZPIC_PRODUCT_KEYS } from "@repo/config";
import {
	referencePairInputError,
	supportsReferencePair,
} from "@repo/config/reference-image-editor";
import { maximumMediaStorageBytes } from "@repo/config/server";

import { Prisma as SQL } from "#prisma-runtime-client";

import { quoteEditContext } from "../../../shared/image-edit-context";
import { getRequestSqlDatabase, type SqlExecutor, type SnapshotReader } from "../../client";
import type { Prisma, AssetModerationResult } from "../../generated/client";
import { lockMediaAssetGenerationBindings } from "./asset-binding-locks";
import { getInitialGenerationEventIds } from "./continuations";
import { reserveNewImageJobCredits } from "./credits";
import { findEligibleImageEditParentForOwner } from "./edit-sessions";
import { loadCurrentGenerationAdmission } from "./generation-admission";
import { readCurrentGenerationPolicy } from "./generation-preflight";
import { generationFundingSource, reserveImagePassForJobInTransaction } from "./image-passes";
import {
	assertQuoteModerationPermitted,
	recordNewQuoteTextModerationOutcome,
} from "./moderation-operations";
import {
	createModeratedGenerationQuoteRecord,
	getGenerationQuote,
	fingerprintGenerationQuoteSecurityPayload,
} from "./quotes";
import { approvedReferencePairSql } from "./reference-pair";
import { canTransition, type GenerationJobStatusValue } from "./state-machine";
import { freezeAggregateStoragePolicy } from "./storage-quota";
import { isStorageFreshReadEnabled, lockOwnerStorageUsage } from "./storage-usage-locks";
import {
	adoptTemporaryReference,
	loadAdmissionAssets,
	loadApprovedPairAssets,
	type AdmissionAsset,
} from "./temporary-references";
import type {
	CreateGenerationJobInput,
	CreateGenerationJobResult,
	MediaTransactionClient,
} from "./types";
import { isDatabaseUniqueConflict, runMediaMutation, type MediaMutation } from "./types";

class SerializableAdmissionRequired extends Error {}

// Canonical text-to-image fields contain no stored-media references. Unknown
// or future fields conservatively retain the asset writers' SSI protocol.
const ASSET_FREE_TEXT_INPUT_KEYS = new Set([
	"kind",
	"prompt",
	"skuKey",
	"aspectRatio",
	"outputFormat",
	"background",
	"width",
	"height",
	"submissionFingerprint",
]);

const INITIAL_TEMPORARY_IMAGE_INPUT_KEYS = new Set([
	"kind",
	"prompt",
	"sourceAssetId",
	"skuKey",
	"aspectRatio",
	"outputFormat",
	"background",
	"strength",
	"submissionFingerprint",
	"editContext",
	"temporaryReference",
]);

function isAssetFreeTextInput(value: Prisma.JsonValue | Prisma.InputJsonValue): boolean {
	return (
		isJsonObject(value) &&
		value.kind === "text-to-image" &&
		Object.keys(value).every((key) => ASSET_FREE_TEXT_INPUT_KEYS.has(key)) &&
		(value.submissionFingerprint === undefined ||
			(typeof value.submissionFingerprint === "string" &&
				/^[a-f0-9]{64}$/.test(value.submissionFingerprint)))
	);
}

// Stored-media RC admission is limited to a canonical temporary ROOT input.
// An existing input also needs the first-review fence and state checks below.
function isInitialTemporaryImageInput(
	input: CreateGenerationJobInput,
	value: Prisma.JsonValue | Prisma.InputJsonValue,
): boolean {
	if (
		input.edit?.kind !== "ROOT" ||
		input.inputAssetIds.length !== 1 ||
		!isJsonObject(value) ||
		value.kind !== "image-to-image" ||
		typeof value.prompt !== "string" ||
		!Object.keys(value).every((key) => INITIAL_TEMPORARY_IMAGE_INPUT_KEYS.has(key)) ||
		typeof value.submissionFingerprint !== "string" ||
		!/^[a-f0-9]{64}$/.test(value.submissionFingerprint) ||
		!isJsonObject(value.editContext) ||
		Object.keys(value.editContext).length !== 2 ||
		value.editContext.kind !== "ROOT" ||
		value.editContext.rootAssetId !== input.edit.rootAssetId ||
		value.sourceAssetId !== input.edit.rootAssetId ||
		value.sourceAssetId !== input.inputAssetIds[0] ||
		["skuKey", "aspectRatio", "outputFormat", "background"].some(
			(key) => value[key] !== undefined && typeof value[key] !== "string",
		) ||
		(value.strength !== undefined &&
			(typeof value.strength !== "number" ||
				!Number.isFinite(value.strength) ||
				value.strength < 0 ||
				value.strength > 1))
	)
		return false;
	const parsed = temporaryReferenceSchema.safeParse(value.temporaryReference);
	return (
		parsed.success &&
		parsed.data.ownerId === input.ownerId &&
		parsed.data.assetId === value.sourceAssetId
	);
}

// Decisions need the immutable identity and verdict, never full provider responses.
type InputReview = Omit<AssetModerationResult, "rawEnvelope" | "categories" | "id" | "createdAt">;
async function inputReviews(assets: AdmissionAsset[], tx: SnapshotReader) {
	if (!assets.length) return [];
	return tx.$queryRaw<InputReview[]>`
		SELECT r."assetId",r."verificationGeneration",r."attemptNumber",r."assetChecksum",r."evidenceKind"::text,
			r.provider,r."providerTaskId",r."ruleVersion",r."policyVersion",r.status::text,r."reasonCode",r."validUntil"
		FROM unnest(${assets.map((a) => a.id)}::text[],${assets.map((a) => a.verificationGeneration)}::int[]) AS requested(id,generation)
		JOIN asset_moderation_result r ON r."assetId"=requested.id AND r."verificationGeneration"=requested.generation
		ORDER BY r."assetId",r."attemptNumber" DESC,r."createdAt" DESC`;
}

function isInitialPendingReview(
	asset: AdmissionAsset,
	evidence: InputReview[],
	input: CreateGenerationJobInput,
	now: Date,
): boolean {
	if (
		asset.status !== "VERIFYING" ||
		asset.verificationGeneration !== 1 ||
		!asset.finalizedAt ||
		!asset.verificationProvider ||
		(input.expectedAssetModerationProvider !== undefined &&
			asset.verificationProvider !== input.expectedAssetModerationProvider) ||
		!input.expectedAssetModerationRuleVersion ||
		!input.expectedAssetModerationPolicyVersion ||
		asset.verificationRuleVersion !== input.expectedAssetModerationRuleVersion ||
		asset.verificationPolicyVersion !== input.expectedAssetModerationPolicyVersion ||
		asset.verificationValidUntil !== null ||
		asset.verificationExhaustedAt !== null ||
		!asset.verificationDeadlineAt ||
		asset.verificationDeadlineAt <= now ||
		evidence.some(
			(item) =>
				item.status !== "PENDING" ||
				item.reasonCode !== "IMAGE_PROCESSING" ||
				item.assetId !== asset.id ||
				item.verificationGeneration !== asset.verificationGeneration ||
				item.assetChecksum !== asset.checksum ||
				item.evidenceKind !== "INPUT" ||
				item.provider !== asset.verificationProvider ||
				item.providerTaskId !== asset.verificationProviderTaskId ||
				item.ruleVersion !== asset.verificationRuleVersion ||
				item.policyVersion !== asset.verificationPolicyVersion ||
				item.validUntil !== null ||
				item.attemptNumber < 1 ||
				item.attemptNumber > asset.verificationAttemptCount,
		)
	)
		return false;
	const noLease = asset.verificationLeaseToken === null && asset.verificationLeasedUntil === null;
	const activeLease = Boolean(
		asset.verificationLeaseToken &&
		asset.verificationLeasedUntil &&
		asset.verificationLeasedUntil > now,
	);
	const submitted = Boolean(asset.verificationSubmissionToken && asset.verificationSubmittedAt);
	if (!evidence.length) {
		const unsent =
			asset.verificationProviderTaskId === null &&
			asset.verificationSubmissionToken === null &&
			asset.verificationSubmittedAt === null &&
			!asset.verificationSubmissionUncertain;
		if (asset.verificationLastErrorCode !== null || asset.verificationNextAttemptAt !== null)
			return false;
		if (asset.verificationAttemptCount === 0) return noLease && unsent;
		if (asset.verificationAttemptCount !== 1 || !activeLease) return false;
		// These are persisted first-attempt states, not proof that HTTP is still
		// running. A crashed submission stays uncertain and joins the same recovery.
		return (
			unsent ||
			(submitted &&
				(asset.verificationProviderTaskId === null
					? asset.verificationSubmissionUncertain
					: !asset.verificationSubmissionUncertain))
		);
	}
	if (!asset.verificationProviderTaskId || !submitted || asset.verificationSubmissionUncertain)
		return false;
	const latestAttempt = Math.max(...evidence.map((item) => item.attemptNumber));
	return noLease
		? latestAttempt === asset.verificationAttemptCount &&
				asset.verificationLastErrorCode === "IMAGE_PROCESSING" &&
				asset.verificationNextAttemptAt !== null
		: activeLease &&
				latestAttempt + 1 === asset.verificationAttemptCount &&
				asset.verificationLastErrorCode === null &&
				asset.verificationNextAttemptAt === null;
}

function assertPreparedSubmissionMatches(
	input: CreateGenerationJobInput,
	quote: {
		ownerType: string;
		ownerId: string;
		submittedByUserId: string;
		inputSnapshot: Prisma.JsonValue | Prisma.InputJsonValue;
	},
): void {
	const prepared = input.preparedQuote;
	if (!prepared) return;
	const expected = isJsonObject(prepared.inputSnapshot)
		? prepared.inputSnapshot.submissionFingerprint
		: undefined;
	if (
		quote.ownerType !== input.ownerType ||
		quote.ownerId !== input.ownerId ||
		quote.submittedByUserId !== input.submittedByUserId ||
		typeof expected !== "string" ||
		!/^[a-f0-9]{64}$/.test(expected) ||
		!isJsonObject(quote.inputSnapshot) ||
		quote.inputSnapshot.submissionFingerprint !== expected
	)
		throw new Error("IDEMPOTENCY_CONFLICT");
}

async function getDatabaseNow(client: SnapshotReader, ownerLock?: string): Promise<Date> {
	const [clock] = ownerLock
		? await client.$queryRaw<Array<{ now: Date }>>`
			SELECT clock_timestamp() AS "now" FROM pg_advisory_xact_lock(hashtextextended(${ownerLock}, 0))`
		: await client.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
	if (!clock) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
	return clock.now;
}

async function findExistingJob(
	input: CreateGenerationJobInput,
	client: SnapshotReader,
): Promise<CreateGenerationJobResult | null> {
	type Existing = CreateGenerationJobResult["job"] &
		Parameters<typeof existingJobMatchesEdit>[1] & {
			quoteId: string;
			sourceAssetId: string | null;
			referenceAssetId: string | null;
			submittedByUserId: string;
			reservationId: string | null;
			amount: bigint;
			reservationStatus: CreateGenerationJobResult["reservation"]["status"];
		};
	const [existing] = await client.$queryRaw<Existing[]>`
		SELECT j.id,j.status::text,j.version,j."createdAt",j."creditsReserved",j."quoteId",j."submittedByUserId",
			j."editSessionId",j."parentJobId",j."inputSnapshot"->>'sourceAssetId' AS "sourceAssetId",
			j."inputSnapshot"->>'referenceAssetId' AS "referenceAssetId",
			CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('ownerType',s."ownerType",'ownerId',s."ownerId",'rootAssetId',s."rootAssetId") END AS "editSession",
			COALESCE(c.id,p.id) AS "reservationId",COALESCE(c.amount,1::bigint) AS amount,
			COALESCE(c.status::text,p.status) AS "reservationStatus"
		FROM generation_job j
		LEFT JOIN image_edit_session s ON s.id=j."editSessionId"
		LEFT JOIN credit_reservation c ON c."jobId"=j.id AND j."fundingSource"='CREDITS'
		LEFT JOIN image_pass_reservation p ON p."jobId"=j.id AND p."ownerId"=j."ownerId"
			AND j."fundingSource"='IMAGE_PASS' AND j."creditsReserved"=0
		WHERE j."ownerType"=${input.ownerType}::"OwnerType" AND j."ownerId"=${input.ownerId}
			AND j."idempotencyKey"=${input.idempotencyKey} AND j."executionEngine"='legacy'`;
	if (!existing?.reservationId) return null;
	if (
		existing.quoteId !== input.quoteId ||
		existing.submittedByUserId !== input.submittedByUserId ||
		((existing.referenceAssetId || input.inputAssetIds.length > 1) &&
			(input.inputAssetIds.length !== 2 ||
				input.inputAssetIds[0] !== existing.sourceAssetId ||
				input.inputAssetIds[1] !== existing.referenceAssetId)) ||
		!existingJobMatchesEdit(input, existing)
	) {
		throw new Error("IDEMPOTENCY_CONFLICT");
	}
	let committedQuote: CreateGenerationJobResult["committedQuote"];
	if (input.preparedQuote) {
		const quote = await getGenerationQuote(existing.quoteId, client);
		if (!quote) throw new Error("Quote not found for owner");
		assertPreparedSubmissionMatches(input, quote);
		committedQuote = committedQuoteSummary(quote);
	}
	return {
		...(committedQuote ? { committedQuote } : {}),
		continuationEventIds:
			existing.status === "RESERVED" || existing.status === "DISPATCH_QUEUED"
				? await getInitialGenerationEventIds(existing.id, client)
				: [],
		job: {
			id: existing.id,
			createdAt: existing.createdAt,
			status: existing.status,
			version: existing.version,
			creditsReserved: existing.creditsReserved,
		},
		reservation: {
			id: existing.reservationId,
			amount: existing.amount,
			status: existing.reservationStatus,
		},
		replayed: true,
	};
}

function approvedPairForQuote(
	input: CreateGenerationJobInput,
	quote: { productKey: string; inputSnapshot: Prisma.JsonValue },
	now: Date,
) {
	const snapshot = isJsonObject(quote.inputSnapshot) ? quote.inputSnapshot : null;
	if (snapshot?.referenceAssetId === undefined) {
		if (snapshot?.referenceTemporary !== undefined || input.inputAssetIds.length > 1)
			throw new Error("NOT_FOUND");
		return null;
	}
	if (
		!input.edit ||
		input.submittedByUserId !== input.ownerId ||
		!supportsReferencePair(quote.productKey) ||
		snapshot.kind !== "image-to-image" ||
		typeof snapshot.sourceAssetId !== "string" ||
		typeof snapshot.referenceAssetId !== "string" ||
		input.inputAssetIds.length !== 2 ||
		input.inputAssetIds[0] !== snapshot.sourceAssetId ||
		input.inputAssetIds[1] !== snapshot.referenceAssetId ||
		(input.edit.kind === "CHILD" && snapshot.temporaryReference !== undefined)
	)
		throw new Error("NOT_FOUND");
	return approvedReferencePairSql({
		ownerId: input.ownerId,
		now,
		sourceAssetId: snapshot.sourceAssetId,
		referenceAssetId: snapshot.referenceAssetId,
		temporaryReference: snapshot.temporaryReference,
		referenceTemporary: snapshot.referenceTemporary,
		verification: {
			provider: input.expectedAssetModerationProvider,
			ruleVersion: input.expectedAssetModerationRuleVersion,
			policyVersion: input.expectedAssetModerationPolicyVersion,
		},
	});
}

export async function createGenerationJobTransaction(
	input: CreateGenerationJobInput,
	client: MediaTransactionClient,
): Promise<CreateGenerationJobResult> {
	if (input.ownerType !== "USER") {
		throw new Error("First-release writes support USER owners only");
	}
	if (!input.idempotencyKey.trim()) throw new Error("Idempotency key is required");
	if (input.preparedQuote) {
		if (input.preparedQuote.quoteId !== input.quoteId) throw new Error("IDEMPOTENCY_CONFLICT");
		assertPreparedSubmissionMatches(input, input.preparedQuote);
	}
	if (
		input.expectedInputAssets &&
		(input.expectedInputAssets.length !== input.inputAssetIds.length ||
			input.expectedInputAssets.some(
				(expected, position) =>
					expected.assetId !== input.inputAssetIds[position] ||
					!/^[a-f0-9]{64}$/i.test(expected.assetChecksum),
			))
	) {
		throw new Error("ASSET_CONTENT_CHANGED");
	}

	// The storage fence must reach every writer before enabling fresh temporary
	// admissions. Only a fenced normal first review, pending or approved, is reused;
	// other existing assets and edit continuations retain their SSI protocol.
	const initialTemporaryAdmission = Boolean(
		isStorageFreshReadEnabled() &&
		input.validateCurrentEligibility &&
		input.ownerType === "USER" &&
		input.submittedByUserId === input.ownerId &&
		input.edit?.kind === "ROOT" &&
		(input.preparedQuote
			? isImageEditProduct(input.preparedQuote.productKey) &&
				generationFundingSource(input.preparedQuote.pricingSnapshot) === "CREDITS" &&
				isInitialTemporaryImageInput(input, input.preparedQuote.inputSnapshot)
			: input.storedTemporaryRoot),
	);
	let serializable =
		!initialTemporaryAdmission &&
		(input.inputAssetIds.length > 0 ||
			Boolean(input.edit) ||
			Boolean(
				input.preparedQuote &&
				(generationFundingSource(input.preparedQuote.pricingSnapshot) === "IMAGE_PASS" ||
					!isAssetFreeTextInput(input.preparedQuote.inputSnapshot)),
			));
	const runAdmission = async <T>(operation: (tx: MediaMutation) => Promise<T>) => {
		try {
			return await runMediaMutation(
				client,
				operation,
				serializable ? "Serializable" : "ReadCommitted",
			);
		} catch (error) {
			if (serializable || !(error instanceof SerializableAdmissionRequired)) throw error;
			serializable = true;
			return runMediaMutation(client, operation, "Serializable");
		}
	};
	try {
		return await runAdmission(async (tx) => {
			const operationNow = await getDatabaseNow(
				tx,
				input.validateCurrentEligibility
					? `${input.ownerType}:${input.ownerId}:generation-concurrency`
					: undefined,
			);
			const quote = input.preparedQuote
				? await createModeratedGenerationQuoteRecord(input.preparedQuote, tx)
				: await getGenerationQuote(input.quoteId, tx);
			if (
				!quote ||
				quote.ownerType !== input.ownerType ||
				quote.ownerId !== input.ownerId ||
				quote.submittedByUserId !== input.submittedByUserId
			) {
				throw new Error("Quote not found for owner");
			}
			if (quote.expiresAt <= operationNow) throw new Error("QUOTE_EXPIRED");
			if (quote.credits <= 0n) throw new Error("Quote credits are invalid");
			const fundingSource = generationFundingSource(quote.pricingSnapshot);
			// Keep pass eligibility and its independent financial reservation under SSI,
			// even when no asset binding or configured global budget requires it.
			// Prepared quotes choose isolation before writing; persisted quotes restart before writes.
			if (!serializable && fundingSource === "IMAGE_PASS")
				throw new SerializableAdmissionRequired();
			if (
				quote.moderationDecision !== "ALLOW" ||
				quote.moderationRuleVersion !== input.expectedModerationRuleVersion ||
				(input.expectedModerationProvider !== undefined &&
					quote.moderationProvider !== input.expectedModerationProvider) ||
				quote.inputFingerprint !== fingerprintGenerationQuoteSecurityPayload(quote)
			) {
				throw new Error("TEXT_MODERATION_EVIDENCE_INVALID");
			}
			if (
				!serializable &&
				!(initialTemporaryAdmission
					? isImageEditProduct(quote.productKey) &&
						isInitialTemporaryImageInput(input, quote.inputSnapshot)
					: isAssetFreeTextInput(quote.inputSnapshot))
			) {
				// The authoritative quote guards isolation, including omitted asset IDs.
				// Roll back any provisional quote/audit writes before restarting.
				throw new SerializableAdmissionRequired();
			}
			await assertQuoteModerationPermitted(quote, tx);
			const policyRequest = {
				ownerType: input.ownerType,
				ownerId: input.ownerId,
				now: operationNow,
				checkDailyCost: input.maximumDailyCostMicros !== undefined,
			};
			const claimed = await lockOwnerStorageUsage(input, tx, {
				idempotencyKey: input.idempotencyKey,
				checkDailyCost: policyRequest.checkDailyCost,
			});
			if (claimed !== 1) {
				const replay = claimed === 0 && (await findExistingJob(input, tx));
				if (!replay) throw new Error("GENERATION_ADMISSION_CONFLICT");
				return replay;
			}
			const pair = approvedPairForQuote(input, quote, operationNow);
			const admission =
				input.validateCurrentEligibility || pair || fundingSource === "IMAGE_PASS"
					? await loadCurrentGenerationAdmission(
							{
								...policyRequest,
								fundingSource,
								requiresPaidImageAccess:
									isJsonObject(quote.pricingSnapshot) &&
									quote.pricingSnapshot.requiresPaidImageAccess === true,
								skuKey: isJsonObject(quote.pricingSnapshot)
									? quote.pricingSnapshot.skuKey
									: undefined,
								imagePassBenefitPolicy: isJsonObject(quote.pricingSnapshot)
									? quote.pricingSnapshot.imagePassBenefitPolicy
									: undefined,
								outputFormat: isJsonObject(quote.inputSnapshot)
									? quote.inputSnapshot.outputFormat
									: undefined,
								productKey: quote.productKey,
								costMicros: quote.costMicros,
							},
							tx,
						)
					: undefined;
			const freeMaximumStorageBytes = input.maximumStorageBytes ?? maximumMediaStorageBytes();
			if (freeMaximumStorageBytes <= 0n) throw new Error("MEDIA_STORAGE_QUOTA_INVALID");
			const policy = admission ?? (await readCurrentGenerationPolicy(policyRequest, tx));
			const maximumStorageBytes = policy.paidPlan ? null : freeMaximumStorageBytes;
			if (maximumStorageBytes !== null && policy.storageUsageBytes >= maximumStorageBytes)
				throw new Error("STORAGE_QUOTA_EXCEEDED");
			if (
				input.maximumDailyCostMicros !== undefined &&
				policy.dailyCostMicros + quote.costMicros > input.maximumDailyCostMicros
			)
				throw new Error("BUDGET_EXCEEDED");
			const fenceInitialReview = !serializable && initialTemporaryAdmission;
			await lockMediaAssetGenerationBindings(input.inputAssetIds, tx, fenceInitialReview);
			const temporaryValue =
				!pair && isJsonObject(quote.inputSnapshot)
					? quote.inputSnapshot.temporaryReference
					: undefined;
			const adoptedTemporaryReference =
				temporaryValue === undefined
					? null
					: await adoptTemporaryReference(
							{
								value: temporaryValue,
								fenceInitialReview,
								ownerId: input.ownerId,
								assetIds: input.inputAssetIds,
								now: operationNow,
								verification: {
									provider: input.expectedAssetModerationProvider,
									ruleVersion: input.expectedAssetModerationRuleVersion,
									policyVersion: input.expectedAssetModerationPolicyVersion,
								},
							},
							tx,
						);
			const temporaryReference = adoptedTemporaryReference?.reference ?? null;
			const fencedInput = adoptedTemporaryReference?.fencedInput;
			if (
				fenceInitialReview &&
				!adoptedTemporaryReference?.createdVerificationEventId &&
				!fencedInput
			)
				throw new SerializableAdmissionRequired();
			const edit = input.edit;
			if (!edit && quoteEditContext(quote.inputSnapshot)) throw new Error("NOT_FOUND");
			const adopted = fencedInput ?? adoptedTemporaryReference?.asset;
			const inputAssets = pair
				? await loadApprovedPairAssets(pair, tx)
				: adopted
					? [adopted]
					: await loadAdmissionAssets(input.inputAssetIds, input.ownerId, tx);
			// A missing or inaccessible image gives the same result in either slot.
			if (pair && inputAssets.length !== 2) throw new Error("ASSET_NOT_READY");
			const editBinding = edit
				? await resolveImageEditBinding({ ...input, edit }, quote, tx, inputAssets)
				: null;
			if (
				inputAssets.length !== new Set(input.inputAssetIds).size ||
				inputAssets.some(
					(asset) =>
						asset.deletedAt !== null ||
						(asset.status !== "READY" && !(temporaryReference && asset.status === "VERIFYING")) ||
						!asset.checksum ||
						!/^[a-f0-9]{64}$/i.test(asset.checksum),
				)
			) {
				throw new Error("ASSET_NOT_READY");
			}
			if (
				admission &&
				inputAssets.some(
					(asset) =>
						asset.byteSize === null || asset.byteSize > BigInt(admission.maximumInputBytes),
				)
			)
				throw new Error("INPUT_TOO_LARGE");
			if (
				admission &&
				inputAssets.some(
					(asset) => !["image/jpeg", "image/png", "image/webp"].includes(asset.mimeType),
				)
			)
				throw new Error("ASSET_NOT_READY");
			if (pair) {
				for (const asset of inputAssets) {
					const issue = referencePairInputError(quote.productKey, asset);
					if (issue) throw new Error(issue);
				}
			}
			const moderationEvidence = await inputReviews(inputAssets, tx);
			if (
				inputAssets.some(
					(asset) => asset.deleteAfter && asset.deleteAfter.getTime() <= operationNow.getTime(),
				)
			)
				throw new Error("TEMPORARY_REFERENCE_EXPIRED");
			const latestEvidenceByAssetId = new Map<string, (typeof moderationEvidence)[number]>();
			for (const evidence of moderationEvidence) {
				if (!latestEvidenceByAssetId.has(evidence.assetId)) {
					latestEvidenceByAssetId.set(evidence.assetId, evidence);
				}
			}
			if (
				inputAssets.some((asset) => {
					if (asset.id === temporaryReference?.assetId && asset.status === "VERIFYING")
						return false;
					const evidence = latestEvidenceByAssetId.get(asset.id);
					return (
						asset.verificationValidUntil === null ||
						asset.verificationValidUntil <= operationNow ||
						!evidence ||
						!isPermittedModerationEvidence(evidence) ||
						evidence.attemptNumber !== asset.verificationAttemptCount ||
						evidence.assetChecksum !== asset.checksum ||
						evidence.evidenceKind !== asset.kind ||
						evidence.provider !== asset.verificationProvider ||
						evidence.providerTaskId !== asset.verificationProviderTaskId ||
						evidence.ruleVersion !== asset.verificationRuleVersion ||
						evidence.policyVersion !== asset.verificationPolicyVersion ||
						evidence.validUntil === null ||
						evidence.validUntil.getTime() !== asset.verificationValidUntil.getTime() ||
						evidence.validUntil <= operationNow
					);
				})
			) {
				throw new Error("ASSET_MODERATION_EVIDENCE_STALE");
			}
			if (
				fencedInput?.status === "READY" &&
				(inputAssets.some(
					(asset) => latestEvidenceByAssetId.get(asset.id)?.reasonCode !== "NO_POLICY_MATCH",
				) ||
					moderationEvidence.some(
						(evidence) =>
							!["PENDING", "APPROVED"].includes(evidence.status) ||
							evidence.reasonCode.startsWith("ADMIN_") ||
							evidence.reasonCode === MODERATION_BYPASS_REASON,
					))
			)
				throw new SerializableAdmissionRequired();
			if (
				fencedInput?.status === "VERIFYING" &&
				!isInitialPendingReview(inputAssets[0]!, moderationEvidence, input, operationNow)
			)
				throw new SerializableAdmissionRequired();
			const currentChecksumById = new Map(
				inputAssets.map((asset) => [asset.id, asset.checksum as string]),
			);
			if (
				input.expectedInputAssets?.some(
					(expected) => currentChecksumById.get(expected.assetId) !== expected.assetChecksum,
				)
			) {
				throw new Error("ASSET_CONTENT_CHANGED");
			}
			if (
				inputAssets.some(
					(asset) =>
						!(asset.id === temporaryReference?.assetId && asset.status === "VERIFYING") &&
						((input.expectedAssetModerationProvider !== undefined &&
							asset.verificationProvider !== input.expectedAssetModerationProvider) ||
							asset.verificationRuleVersion !== input.expectedAssetModerationRuleVersion ||
							asset.verificationPolicyVersion !== input.expectedAssetModerationPolicyVersion),
				)
			) {
				throw new Error("ASSET_MODERATION_EVIDENCE_STALE");
			}
			const inputChecksumById = input.expectedInputAssets
				? new Map(
						input.expectedInputAssets.map(({ assetId, assetChecksum }) => [assetId, assetChecksum]),
					)
				: currentChecksumById;

			if (fundingSource === "IMAGE_PASS") {
				const [account] = await tx.$queryRaw<{ creditDebt: bigint }[]>`
					SELECT "creditDebt" FROM credit_account WHERE "ownerType"='USER' AND "ownerId"=${input.ownerId}`;
				if ((account?.creditDebt ?? 0n) > 0n) throw new Error("CREDIT_DEBT_OUTSTANDING");
			}
			// Only the committed job can supply the identity for the bindings and reservation.
			const root = input.edit?.kind === "ROOT" ? input.edit.rootAssetId : null;
			const rootInsert =
				root === null
					? SQL.empty
					: SQL.sql`
				root AS (
					INSERT INTO image_edit_session (id,"ownerType","ownerId","rootAssetId","updatedAt")
					VALUES (gen_random_uuid()::text,'USER',${input.ownerId},${root},clock_timestamp())
					RETURNING id
				),`;
			const bindings = !inputAssets.length
				? SQL.empty
				: SQL.sql`, bindings AS (
				INSERT INTO generation_job_asset (id,"jobId","assetId","assetChecksum",role,position)
				SELECT gen_random_uuid()::text,job.id,b.id,b.checksum,'INPUT',b.ordinal-1
				FROM job CROSS JOIN unnest(${input.inputAssetIds}::text[],
					${input.inputAssetIds.map((id) => inputChecksumById.get(id)!)}::text[]) WITH ORDINALITY b(id,checksum,ordinal)
				RETURNING 1
			)`;
			const [job] = await tx.$queryRaw<CreateGenerationJobResult["job"][]>`
				WITH ${rootInsert} job AS (
					INSERT INTO generation_job (id,"ownerType","ownerId","submittedByUserId","quoteId","idempotencyKey",
						"productKey","catalogVersion","pricingVersion","creditsReserved","fundingSource",
						"inputSnapshot","pricingSnapshot","editSessionId","parentJobId","updatedAt")
					VALUES (gen_random_uuid()::text,'USER',${input.ownerId},${input.submittedByUserId},${quote.id},${input.idempotencyKey},
						${quote.productKey},${quote.catalogVersion},${quote.pricingVersion},${fundingSource === "IMAGE_PASS" ? 0n : quote.credits},${fundingSource},
						${JSON.stringify(generationJobInputSnapshot(quote.inputSnapshot))}::jsonb,
						${JSON.stringify(freezeAggregateStoragePolicy(quote.pricingSnapshot, maximumStorageBytes))}::jsonb,
						${root === null ? (editBinding?.editSessionId ?? null) : SQL.sql`(SELECT id FROM root)`},
						${editBinding?.parentJobId ?? null},clock_timestamp())
					RETURNING id,status::text,version,"createdAt","creditsReserved","editSessionId"
				) ${bindings}
				SELECT id,status,version,"createdAt","creditsReserved" FROM job
				WHERE true ${root === null ? SQL.empty : SQL.sql`AND "editSessionId" IS NOT NULL`}
					${!inputAssets.length ? SQL.empty : SQL.sql`AND (SELECT count(*) FROM bindings)=${input.inputAssetIds.length}`}`;
			if (!job) throw new Error("GENERATION_ADMISSION_CONFLICT");
			const reservation =
				fundingSource === "IMAGE_PASS"
					? await reserveImagePassForJobInTransaction({ ownerId: input.ownerId, jobId: job.id }, tx)
					: await reserveNewImageJobCredits(job.id, tx, Boolean(policy.paidPlan));
			if (editBinding?.editSessionId) {
				const touched = await tx.$executeRaw`
					UPDATE image_edit_session SET "updatedAt"=clock_timestamp()
					WHERE id=${editBinding.editSessionId} AND "ownerType"='USER' AND "ownerId"=${input.ownerId}`;
				if (touched !== 1) throw new Error("NOT_FOUND");
			}
			if (input.preparedQuote) {
				// Fresh failure-free ALLOW shares the incident fence. Retried outcomes still
				// acquire its exclusive form last, after the rest of admission is complete.
				await recordNewQuoteTextModerationOutcome(
					{ quoteId: quote.id, moderation: input.preparedQuote.moderation },
					tx,
				);
			}
			// Free-credit pacing is decided by the locked allocation above. Schedule the
			// original receipt at that database deadline, avoiding a premature dispatch.
			const [dispatchEvent] = await tx.$queryRaw<
				Array<{ id: string; availableAt: Date; now: Date }>
			>`
				INSERT INTO outbox_event (id,"eventType","aggregateType","aggregateId","dedupeKey",payload,"availableAt")
				SELECT ${crypto.randomUUID()},'GENERATION_DISPATCH','GENERATION_JOB',id,
					'generation-dispatch:' || id || ':0',jsonb_build_object('jobId',id,'version',version),
					COALESCE("dispatchEligibleAt",clock_timestamp())
				FROM generation_job WHERE id=${job.id} AND "executionEngine"='legacy' AND version=0
				RETURNING id, "availableAt", clock_timestamp() AS now`;
			if (!dispatchEvent) throw new Error("GENERATION_DISPATCH_MISSING");
			// Read the database clock in the dispatch write after the last financial,
			// binding and incident lock, under both transaction isolation levels.
			const { now } = dispatchEvent;
			if (!now) throw new Error("DATABASE_CLOCK_UNAVAILABLE");
			if (quote.expiresAt <= now) throw new Error("QUOTE_EXPIRED");
			if (fenceInitialReview && !temporaryReference) throw new Error("TEMPORARY_REFERENCE_INVALID");
			if (
				(temporaryReference && Date.parse(temporaryReference.expiresAt) <= now.getTime()) ||
				inputAssets.some((asset) => asset.deleteAfter && asset.deleteAfter <= now)
			)
				throw new Error("TEMPORARY_REFERENCE_EXPIRED");
			if (
				inputAssets.some(
					(asset) =>
						asset.status === "READY" &&
						(!asset.verificationValidUntil || asset.verificationValidUntil <= now),
				) ||
				(fencedInput?.status === "VERIFYING" &&
					!isInitialPendingReview(fencedInput, moderationEvidence, input, now))
			)
				throw new Error("ASSET_MODERATION_EVIDENCE_STALE");
			// The fresh transaction already owns these exact durable receipts. Re-reading
			// bindings and scanning Outbox here adds cross-owner SSI predicate conflicts.
			// Previously adopted VERIFYING assets still use their current pending events.
			const awaitingReview = inputAssets.some((asset) => asset.status === "VERIFYING");
			const continuationEventIds = !awaitingReview
				? [dispatchEvent.id]
				: adoptedTemporaryReference?.createdVerificationEventId
					? [adoptedTemporaryReference.createdVerificationEventId]
					: await getInitialGenerationEventIds(job.id, tx);
			return {
				...("creditUpdate" in reservation && { creditUpdate: reservation.creditUpdate }),
				...(input.preparedQuote ? { committedQuote: committedQuoteSummary(quote) } : {}),
				continuationEventIds,
				// Timestamp(3) can round an immediate event up by a millisecond.
				...(!awaitingReview && dispatchEvent.availableAt.getTime() > now.getTime() + 1
					? { notBefore: dispatchEvent.availableAt.getTime() }
					: {}),
				...(temporaryReference &&
				inputAssets.some(
					(asset) => asset.id === temporaryReference.assetId && asset.status === "VERIFYING",
				)
					? { verificationAssetId: temporaryReference.assetId }
					: {}),
				job: {
					id: job.id,
					createdAt: job.createdAt,
					status: job.status,
					version: job.version,
					creditsReserved: job.creditsReserved,
				},
				reservation: {
					id: reservation.id,
					amount: reservation.amount,
					status: reservation.status,
				},
				replayed: false,
			};
		});
	} catch (error) {
		if (isDatabaseUniqueConflict(error)) {
			const database = getRequestSqlDatabase(client);
			const replay = await findExistingJob(input, database);
			if (replay) return replay;
			if (input.preparedQuote) {
				// Preparation may have committed this exact quote while Generate was in flight.
				const quote = await getGenerationQuote(input.quoteId, database);
				if (quote) {
					assertPreparedSubmissionMatches(input, quote);
					// An accepted job may replay its frozen price. An unconsumed old quote
					// still has to match the current admission contract checked by the API.
					if (
						quote.inputFingerprint !==
						fingerprintGenerationQuoteSecurityPayload({
							...input.preparedQuote,
							expiresAt: quote.expiresAt,
						})
					)
						throw new Error("PRICE_CHANGED");
					const result = await createGenerationJobTransaction(
						{
							...input,
							preparedQuote: undefined,
							storedTemporaryRoot: initialTemporaryAdmission ? true : undefined,
						},
						client,
					);
					return { ...result, committedQuote: committedQuoteSummary(quote) };
				}
			}
		}
		throw error;
	}
}

function committedQuoteSummary(quote: NonNullable<CreateGenerationJobResult["committedQuote"]>) {
	return {
		id: quote.id,
		productKey: quote.productKey,
		credits: quote.credits,
		pricingSnapshot: quote.pricingSnapshot,
		expiresAt: quote.expiresAt,
	};
}

function existingJobMatchesEdit(
	input: CreateGenerationJobInput,
	existing: {
		editSessionId: string | null;
		parentJobId: string | null;
		editSession: { ownerType: string; ownerId: string; rootAssetId: string } | null;
	},
): boolean {
	if (!input.edit) return existing.editSessionId === null && existing.parentJobId === null;
	if (
		!existing.editSessionId ||
		existing.editSession?.ownerType !== input.ownerType ||
		existing.editSession.ownerId !== input.ownerId
	) {
		return false;
	}
	if (input.edit.kind === "ROOT") {
		return (
			existing.parentJobId === null && existing.editSession.rootAssetId === input.edit.rootAssetId
		);
	}
	if (input.edit.kind === "ROOT_RETRY") {
		return (
			existing.parentJobId === null &&
			existing.editSessionId === input.edit.editSessionId &&
			existing.editSession.rootAssetId === input.edit.rootAssetId
		);
	}
	return (
		existing.parentJobId === input.edit.parentJobId &&
		existing.editSessionId === input.edit.editSessionId
	);
}

async function resolveImageEditBinding(
	input: CreateGenerationJobInput & { edit: NonNullable<CreateGenerationJobInput["edit"]> },
	quote: { productKey: string; inputSnapshot: Prisma.JsonValue },
	tx: SqlExecutor,
	inputAssets: Array<{ id: string; status: string; deletedAt: Date | null; mimeType: string }>,
): Promise<{ editSessionId: string | null; parentJobId: string | null }> {
	const frozenEditContext = quoteEditContext(quote.inputSnapshot);
	const expectedSourceAssetId =
		input.edit.kind === "CHILD" ? input.edit.sourceAssetId : input.edit.rootAssetId;
	if (
		!isImageEditProduct(quote.productKey) ||
		input.inputAssetIds.length !==
			(isJsonObject(quote.inputSnapshot) && quote.inputSnapshot.referenceAssetId !== undefined
				? 2
				: 1) ||
		input.inputAssetIds[0] !== expectedSourceAssetId
	) {
		throw new Error("NOT_FOUND");
	}

	if (input.edit.kind === "ROOT" || input.edit.kind === "ROOT_RETRY") {
		if (
			frozenEditContext?.kind !== input.edit.kind ||
			frozenEditContext.rootAssetId !== input.edit.rootAssetId
		)
			throw new Error("NOT_FOUND");
		if (input.edit.kind === "ROOT_RETRY") {
			if (
				frozenEditContext.kind !== "ROOT_RETRY" ||
				frozenEditContext.editSessionId !== input.edit.editSessionId
			)
				throw new Error("NOT_FOUND");
			const [session] = await tx.$queryRaw<{ id: string }[]>`
				SELECT id FROM image_edit_session WHERE id=${input.edit.editSessionId}
				AND "ownerType"=${input.ownerType}::"OwnerType" AND "ownerId"=${input.ownerId}
				AND "rootAssetId"=${input.edit.rootAssetId}`;
			if (!session) throw new Error("NOT_FOUND");
		}
		const rootAsset = inputAssets.find((asset) => asset.id === expectedSourceAssetId);
		if (!rootAsset) throw new Error("NOT_FOUND");
		if (
			(rootAsset.status !== "READY" &&
				!(
					rootAsset.status === "VERIFYING" &&
					isJsonObject(quote.inputSnapshot) &&
					quote.inputSnapshot.temporaryReference
				)) ||
			rootAsset.deletedAt !== null ||
			!["image/jpeg", "image/png", "image/webp"].includes(rootAsset.mimeType)
		) {
			throw new Error("ASSET_NOT_READY");
		}
		return {
			editSessionId: input.edit.kind === "ROOT_RETRY" ? input.edit.editSessionId : null,
			parentJobId: null,
		};
	}
	if (
		frozenEditContext?.kind !== "CHILD" ||
		frozenEditContext.parentJobId !== input.edit.parentJobId ||
		frozenEditContext.editSessionId !== input.edit.editSessionId ||
		frozenEditContext.sourceAssetId !== input.edit.sourceAssetId
	) {
		throw new Error("NOT_FOUND");
	}

	const parent = await findEligibleImageEditParentForOwner(
		{
			ownerType: input.ownerType,
			ownerId: input.ownerId,
			parentJobId: input.edit.parentJobId,
			sourceAssetId: input.edit.sourceAssetId,
		},
		tx,
	);
	if (!parent || parent.editSessionId !== input.edit.editSessionId) throw new Error("NOT_FOUND");
	return { editSessionId: parent.editSessionId, parentJobId: parent.parentJobId };
}

function generationJobInputSnapshot(inputSnapshot: Prisma.JsonValue): Prisma.InputJsonValue {
	if (!isJsonObject(inputSnapshot)) return inputSnapshot as Prisma.InputJsonValue;
	const {
		editContext: _editContext,
		temporaryReference: _temporaryReference,
		referenceTemporary: _referenceTemporary,
		submissionFingerprint: _submissionFingerprint,
		...generationInput
	} = inputSnapshot;
	return generationInput as Prisma.InputJsonObject;
}

function isJsonObject(value: unknown): value is Prisma.JsonObject {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isImageEditProduct(productKey: string): boolean {
	return [...EZPIC_PRODUCT_KEYS, ...LEGACY_EZPIC_PRODUCT_KEYS].some(
		(candidate) => candidate === productKey,
	);
}

export interface TransitionGenerationJobInput {
	jobId: string;
	expectedStatuses: GenerationJobStatusValue[];
	expectedVersion: number;
	nextStatus: GenerationJobStatusValue;
	failureCode?: string;
	failureMessage?: string;
}

export async function transitionGenerationJob(
	input: TransitionGenerationJobInput,
	client: MediaTransactionClient,
) {
	if (
		!input.expectedStatuses.some((status) => canTransition(status, input.nextStatus)) ||
		input.expectedStatuses.some((status) => !canTransition(status, input.nextStatus))
	) {
		throw new Error("Requested generation job transition is not allowed");
	}
	const terminal = ["SUCCEEDED", "FAILED", "CANCELED"].includes(input.nextStatus);
	const result = await client.generationJob.updateMany({
		where: {
			id: input.jobId,
			executionEngine: "legacy",
			status: { in: input.expectedStatuses },
			version: input.expectedVersion,
		},
		data: {
			status: input.nextStatus,
			version: { increment: 1 },
			failureCode: input.failureCode,
			failureMessage: input.failureMessage,
			terminalAt: terminal ? new Date() : undefined,
		},
	});
	return {
		applied: result.count === 1,
		job: await client.generationJob.findUnique({ where: { id: input.jobId } }),
	};
}

export async function listGenerationJobs(
	input: {
		ownerType: "USER" | "ORGANIZATION";
		ownerId: string;
		take?: number;
		cursor?: { createdAt: Date; id: string };
	},
	client: MediaTransactionClient,
) {
	const take = Math.min(Math.max(input.take ?? 20, 1), 100);
	return client.generationJob.findMany({
		where: {
			executionEngine: "legacy",
			ownerType: input.ownerType,
			ownerId: input.ownerId,
			...(input.cursor
				? {
						OR: [
							{ createdAt: { lt: input.cursor.createdAt } },
							{ createdAt: input.cursor.createdAt, id: { lt: input.cursor.id } },
						],
					}
				: {}),
		},
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		take,
	});
}
