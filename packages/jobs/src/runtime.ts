import { createHash } from "node:crypto";

import {
	createConfiguredImageSafetyAdapter,
	isImageContentRejection,
	type MediaSafetyAdapter,
} from "@repo/ai";
import {
	FalProviderAdapter,
	GeminiProviderAdapter,
	KieProviderAdapter,
	KIE_LAYER_MODEL,
	OpenRouterProviderAdapter,
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
	MediaProviderRegistry,
	createReplicateWebhookVerifier,
	ReplicateProviderAdapter,
	type CatalogRoute,
	type MediaModelInput,
	type MediaProviderAdapter,
	type MediaProviderRegistry as ProviderRegistry,
	type ModerationDecision,
	type NormalizedResult,
	type ProviderExecutionInput,
	type ProviderKey,
	type ProviderOutput,
	type ProviderTaskSnapshot,
	type ProviderSubmission,
	type ResolvedMediaAsset,
	type RetrieveOnlyMediaProviderAdapter,
	chooseCatalogRoute,
	configuredProviderKeysFromEnvironment,
	getCatalogEntry,
	isCatalogInputSupported,
	isStaticDispatchRoute,
	locallyExecutableProviderKeysFromEnvironment,
	parseRouteGraphSnapshot,
	recoveryProviderKeysFromEnvironment,
} from "@repo/ai";
import {
	isPreservedGenerationFailureCode,
	isTechnicalGenerationFailureCode,
	KIE_ZERO_COST_REJECTION_CODE,
	KIE_CHARGED_POLICY_REJECTION_CODE,
	KIE_POLICY_REJECTION_BILLING_POLICY,
	MOTION_LAYERS,
	type KieZeroCostRejectionEvidence,
	kieZeroCostRejectionEvidenceSchema,
	isTemporaryReferenceObjectKey,
	isRetryableModerationError,
	isPermittedModerationEvidence,
	moderationServiceErrorCode,
	parseImageSelection,
	getImageProductSelectionContract,
} from "@repo/config";
import { imageModerationProviderForEnvironment } from "@repo/config";
import type { ProductModelKey } from "@repo/config";
import { isGuestTrialModel } from "@repo/config/guest-trial";
import { imageResultPriorReview, type ImageResultReceipt } from "@repo/config/image-result";
import {
	KIE_CREDIT_COST_MICROS,
	kieImageCallbackCompletionSchema,
} from "@repo/config/kie-image-callback";
import {
	parseProviderDiagnostic,
	type ProviderDiagnosticIdentity,
} from "@repo/config/provider-diagnostics";
import {
	createRetrievedProviderTerminalEvidence,
	readProviderTerminalEvidence,
	type ProviderAttemptIdentity,
} from "@repo/config/provider-terminal-evidence";
import {
	referencePairInputError,
	supportsReferencePair,
} from "@repo/config/reference-image-editor";
import {
	getGuestMediaConfig,
	isEzPicProductEnvironmentEnabled,
	maximumMediaStorageBytes,
} from "@repo/config/server";
import {
	recordModerationOutcome,
	recordLockedAssetModerationOutcome,
	lockAssetAndPromptReviews,
	hasCurrentApprovedMediaAssetEvidence,
	hasCurrentImageInputEvidence,
	isHistoricalImageModerationProvider,
	imageModerationRetryAt,
	lockGenerationReconciliation,
	readTerminalMediaVerificationObservation,
	getObservedAssetGenerationContinuation,
	stopJobForRejectedInput,
	KIE_IMAGE_COMPLETION_NOTICE_PROVIDER,
	claimGenerationPolls,
	recordGenerationPoll,
	runMediaMutation,
	leaseVerificationAttempt,
	enqueueImageContinuation,
	recordVerificationInspection,
	appendVerificationEvidence,
	appendVerificationFailure,
	commitVerificationAttempt,
	type VerificationEvidence,
	ModelTransactionRequired,
	type MediaMutation,
	getGenerationPollingState,
	type GenerationPollRow,
	claimImagePhaseOwnerInTransaction,
	getImagePhaseOwner,
	getProviderEventDeliveryWait,
	isImagePhaseOwnerCurrent,
	sameImagePhaseOwner,
	lockGenerationSubmission,
	readDispatchJob,
	discoverImageSettlement,
	readImageSettlement,
	readSettlementBindings,
	writeImageSettlement,
	readDispatchInputs,
	lockDispatchTrial,
	consumeDispatchTrial,
	initialImagePhaseOwner,
	type DispatchTrial,
	type DispatchJob,
	getSubmittedGenerationContinuation,
	queueSuccessfulGeneration,
	prepareGenerationSubmissionInTransaction,
	isGenerationSubmissionPreparationCurrentInTransaction,
	recordAcceptedGeneration,
} from "@repo/database";
import {
	claimOutputModerationGraceInTransaction,
	canRecordKieImageFailure,
	canSettleKieZeroCostRejection,
	claimGenerationOutputTransferTransaction,
	claimOutboxBatch,
	claimMediaStorageCleanupTransaction,
	completeGenerationOutputTransferTransaction,
	completePersistedImageFinalizationInTransaction,
	readStreamingImageFinalization,
	inspectGenerationOutput,
	bindFinalizationResults,
	scheduleFinalizationRetry,
	type StreamingImageFinalizationProjection,
	completeOutboxEvent,
	deferOutboxEvent,
	expireGuestJobBeforeProvider,
	expireGuestMediaTransaction,
	failGenerationOutputTransferTransaction,
	GenerationOutputStorageError,
	getGenerationFundingReservation,
	finalizeImagePassReservationInTransaction,
	recordGenerationOutputPromotionMultipartTransaction,
	releaseOutboxEvent,
	reserveGenerationOutputStorageTransaction,
	isDatabaseSerializationConflict,
	isDatabaseLockNotAvailable,
	isStorageFreshReadEnabled,
	runSerializable,
	runReadCommitted,
	SERIALIZABLE_RETRY_LIMIT,
	settleCreditsInTransaction,
} from "@repo/database";
import type {
	MediaVerificationAdmission,
	Prisma,
	ImagePhaseOwner,
	ImagePhaseContext,
} from "@repo/database";
import {
	createProviderOriginal,
	commitProviderOriginalIdentity,
	readProviderOriginalReview,
} from "@repo/database";
import { db, getSnapshotReader } from "@repo/database/client";
import type { PrismaClient } from "@repo/database/generated-client";
import {
	claimAccountInputCopy,
	registerAccountInputCopyMultipart,
	clearAccountInputCopyMultipart,
	commitAccountInputCopy,
	failAccountInputCopy,
	recoverAccountInputCopies,
	claimAccountInputCopyOrphan,
	recordAccountInputCopyOrphanPass,
	reconcileAccountInputCopyTargetInTransaction,
} from "@repo/database/media-account-input-copy";
import {
	recordMediaJobNotification,
	type MediaJobNotification,
} from "@repo/database/media-job-notifications";
import { recoverImageVerificationPersistence } from "@repo/database/media-verification-persistence-recovery";
import {
	readMediaVerificationQueryProjection,
	MEDIA_VERIFICATION_CLAIM_SELECT,
	type MediaVerificationClaimAsset,
	readMediaVerificationVerdictProjection,
	readVerificationJobs,
} from "@repo/database/media-verification-projections";
import {
	abortMultipartUpload,
	assertMediaKind,
	isMediaContentType,
	config as storageConfig,
	createAssetObjectKey,
	createStagingObjectKey,
	createSignedReadUrl,
	decodeInlineBase64MediaOutput,
	deleteObject,
	detectMediaType,
	headObject,
	inspectPrivateMediaObject,
	inspectPrivateImageDimensions,
	openInspectedRemoteMedia,
	listMultipartUploads,
	MediaValidationError,
	promoteStagedObject,
	putPrivateMediaObject,
	readMediaHeader,
	RemoteMediaPolicyError,
	streamRemoteObjectToStorage,
	tryWriteImmutableGenerationImage,
	canStreamImmutableGenerationImage,
	GUEST_WATERMARK_VERSION,
	watermarkStagedGuestImage,
} from "@repo/storage";
import type { MediaObjectMetadata, OpenedRemoteMedia } from "@repo/storage";
import { getImageProcessor } from "@repo/storage/image-processing/context";
import {
	preparePrivateImageModeration,
	prepareProviderImageModeration,
} from "@repo/storage/lib/image-moderation-input";
import {
	isProviderOriginalKey,
	PROVIDER_ORIGINAL_PREFIX,
} from "@repo/storage/lib/provider-original-access";
import { deferOrWait } from "@repo/utils/request-lifecycle";

import {
	DispatchAdmissionBlockedError,
	GenerationTransferRequiresHeavyError,
	OutputTransferClaimConflictError,
	ProviderEventPhaseHeldError,
	type AccountInputCopyDependencies,
	type AccountInputCopyOrphanDependencies,
	type AccountInputCopyRecoveryDependencies,
	type DispatchStore,
	type DispatchDeferred,
	type DispatchOwnershipLost,
	type ReconciliationLease,
	type FinalizationDependencies,
	type FinalizationClaim,
	type FinalizationFailure,
	type FinalizationStore,
	type GuestMediaExpiryDependencies,
	type GenerationPollingStore,
	type OutboxStore,
	type ProviderCancellationStore,
	type ProviderEventStore,
	type SettlementStore,
	SettlementTransactionConflictError,
	type OutboxCommitResult,
	type UncertainSubmissionEvidence,
} from "./contracts";
import { createDispatchPreSendProofs, type DispatchPreparation } from "./dispatch-pre-send-proof";
import { generationPollingDelaySeconds } from "./generation-polling-policy";
import type { StorageCleanupDependencies } from "./handlers/cleanup-storage-object";
import {
	canReuseApprovedImageEvidence,
	IMAGE_APPROVAL_NO_TIME_EXPIRY,
} from "./media-approval-lifetime";
import type { dispatchJob } from "./orchestration/client";
import { executionFailureEvidence } from "./orchestration/execution-recovery";
import { imageModerationCallbackUrl } from "./orchestration/image-moderation-callback-auth";
import { kieCompletionCallbackUrl } from "./orchestration/kie-callback-auth";
import { unmanagedLegacyTask } from "./orchestration/legacy-task-ownership";
import { withVerificationTiming, type VerificationStage } from "./orchestration/task-timing";
import {
	createOutputTransferEnvelope,
	providerOutputsFromTransferEnvelope,
	responseSnapshotForResult,
	providerCostForResult,
} from "./output-transfer-envelope";
import type { OutputTransferEnvelope } from "./output-transfer-envelope";
import {
	callbackFailureDiagnostic,
	retrievedFailureDiagnostic,
	submissionFailureDiagnostic,
	withProviderDiagnostic,
} from "./provider-diagnostics";
import { providerCdnAllowlist } from "./provider-output-policy";
import { dispatchRouteFor, providerQueueKey } from "./queues";
import { inputReviewSignal, mediaJobEventsAvailable } from "./realtime/context";
import { readImageResult } from "./realtime/image-result";
import { imageResultIdentity, wakeImageArchive } from "./realtime/import-image-result";
import { publishCommittedMediaJobNotifications } from "./realtime/publish";
import { submitImageResult, pollImageResult } from "./realtime/review-image-result";

export interface ProviderRegistryOptions {
	includeRecoveryProviders?: boolean;
}

function submissionProviderKeysFromEnvironment(
	environment: Record<string, string | undefined>,
): ReadonlySet<ProviderKey> {
	return new Set<ProviderKey>(
		[...configuredProviderKeysFromEnvironment(environment)].filter(
			(provider) => provider !== "openrouter",
		),
	);
}

function recoveryProviderKeysWithExplicitOpenRouter(
	environment: Record<string, string | undefined>,
): ReadonlySet<ProviderKey> {
	return new Set<ProviderKey>(
		[...recoveryProviderKeysFromEnvironment(environment)].filter(
			(provider) => provider !== "openrouter" || environment.MEDIA_RECOVERY_PROVIDERS !== undefined,
		),
	);
}

export function createProviderRegistry(
	environment = process.env,
	options: ProviderRegistryOptions = {},
): ProviderRegistry {
	const configuredProviders = submissionProviderKeysFromEnvironment(environment);
	const requestedProviders = options.includeRecoveryProviders
		? new Set([...configuredProviders, ...recoveryProviderKeysWithExplicitOpenRouter(environment)])
		: configuredProviders;
	const registeredProviders = locallyExecutableProviderKeysFromEnvironment(
		environment,
		requestedProviders,
	);
	if (environment.NODE_ENV === "production") {
		const missingCredentials = [...requestedProviders]
			.filter((provider) => !registeredProviders.has(provider))
			.sort();
		if (missingCredentials.length > 0) {
			throw new Error(`PROVIDER_WORKER_CREDENTIAL_MISSING:${missingCredentials.join(",")}`);
		}
	}
	return createLocallyExecutableProviderRegistry(environment, registeredProviders);
}

export function createReconciliationProviderRegistry(environment = process.env): ProviderRegistry {
	const requestedProviders = new Set([
		...submissionProviderKeysFromEnvironment(environment),
		...recoveryProviderKeysWithExplicitOpenRouter(environment),
	]);
	const registeredProviders = locallyExecutableProviderKeysFromEnvironment(
		environment,
		requestedProviders,
	);
	return createLocallyExecutableProviderRegistry(environment, registeredProviders);
}

function createLocallyExecutableProviderRegistry(
	environment: Record<string, string | undefined>,
	registeredProviders: ReadonlySet<ProviderKey>,
): ProviderRegistry {
	const registry = new MediaProviderRegistry();
	if (registeredProviders.has("replicate") && environment.REPLICATE_API_TOKEN) {
		registry.register(
			new ReplicateProviderAdapter({
				apiToken: environment.REPLICATE_API_TOKEN,
				webhookSecret: environment.REPLICATE_WEBHOOK_SECRET,
			}),
		);
	}
	if (registeredProviders.has("fal") && environment.FAL_API_KEY)
		registry.register(new FalProviderAdapter({ apiKey: environment.FAL_API_KEY }));
	if (registeredProviders.has("kie") && environment.KIE_API_KEY)
		registry.register(new KieProviderAdapter({ apiKey: environment.KIE_API_KEY }));
	if (registeredProviders.has("gemini") && environment.GEMINI_API_KEY) {
		registry.register(new GeminiProviderAdapter({ apiKey: environment.GEMINI_API_KEY }));
	}
	if (registeredProviders.has("openrouter") && environment.OPENROUTER_API_KEY) {
		registry.register(new OpenRouterProviderAdapter({ apiKey: environment.OPENROUTER_API_KEY }));
	}
	return registry;
}

export function createProviderWebhookVerifierRegistry(
	environment = process.env,
): ReadonlyMap<ProviderKey, Pick<MediaProviderAdapter, "verifyWebhook">> {
	const providers = new Set([
		...configuredProviderKeysFromEnvironment(environment),
		...recoveryProviderKeysWithExplicitOpenRouter(environment),
	]);
	const verifiers = new Map<ProviderKey, Pick<MediaProviderAdapter, "verifyWebhook">>();
	if (providers.has("replicate") && environment.REPLICATE_WEBHOOK_SECRET) {
		verifiers.set(
			"replicate",
			createReplicateWebhookVerifier({
				webhookSecret: environment.REPLICATE_WEBHOOK_SECRET,
			}),
		);
	}
	return verifiers;
}

export function getRegisteredProvider(
	registry: ProviderRegistry,
	provider: ProviderKey,
): MediaProviderAdapter {
	const adapter = registry.get(provider);
	if (!adapter.submit) throw new Error(`Provider ${provider} is retrieve-only`);
	return adapter as MediaProviderAdapter;
}

export function getAnyRegisteredProvider(
	registry: ProviderRegistry,
	provider: ProviderKey,
): MediaProviderAdapter | RetrieveOnlyMediaProviderAdapter {
	return registry.get(provider);
}

export interface DispatchRuntimeOptions {
	workflowId?: string;
	phaseOwner?: ImagePhaseOwner;
	beforeSynchronousCommit?: () => Promise<void>;
	afterInputAuthorization?: () => Promise<void>;
	createSignedReadUrl?: typeof createSignedReadUrl;
	inspectPrivateImageDimensions?: typeof inspectPrivateImageDimensions;
	database?: PrismaClient;
	enabledProviders?: ReadonlySet<ProviderKey>;
	environment?: Record<string, string | undefined>;
}

const dispatchAdmissionBlocked = Symbol("dispatch-admission-blocked");

export async function resolveDatabaseDispatchRoute(
	jobId: string,
	options: DispatchRuntimeOptions = {},
) {
	const database = options.database ?? db;
	const job = await readDispatchJob(jobId, database, null);
	if (!job) return null;
	const environment = options.environment ?? process.env;
	if (environment.MEDIA_GENERATION_ENABLED !== "true") {
		throw new Error("MEDIA_GENERATION_DISABLED");
	}
	const selection = selectDispatchRoute(
		job,
		options.enabledProviders ?? configuredProviderKeysFromEnvironment(environment),
	);
	if (selection.kind === "UNAVAILABLE") {
		await database.$transaction((tx) => markQuotedRouteUnavailable(tx, { jobId, ...selection }));
		return null;
	}
	const { route, entry } = selection;
	return {
		...dispatchRouteFor(entry.mediaKind, route.provider, route.providerModelId),
		provider: route.provider,
		providerModelId: route.providerModelId,
	};
}

function selectDispatchRoute(job: DispatchJob, enabledProviders: ReadonlySet<ProviderKey>) {
	const resolution = quotedExecutableRoutes(job, enabledProviders);
	if (resolution.kind === "UNAVAILABLE") return resolution;
	const { existing } = job;
	const route = existing
		? resolution.routes.find(
				(candidate) =>
					candidate.provider === existing.provider &&
					candidate.providerModelId === existing.providerModelId,
			)
		: resolution.routes.length === 1
			? resolution.routes[0]
			: chooseCatalogRoute(resolution.routes, deterministicFraction(job.id));
	if (route) return { kind: "RESOLVED" as const, entry: resolution.entry, route };
	return {
		kind: "UNAVAILABLE" as const,
		code: "QUOTED_ROUTE_UNAVAILABLE" as const,
		diagnosticRoute: existing
			? {
					provider: existing.provider as ProviderKey,
					providerModelId: existing.providerModelId,
					providerCostMicros: 0,
					weight: 1,
				}
			: resolution.routes[0],
	};
}

export function createDatabaseGuestMediaExpiryDependencies(
	database: PrismaClient,
): GuestMediaExpiryDependencies {
	return { expire: (input) => expireGuestMediaTransaction(input, database) };
}

export const databaseGuestMediaExpiryDependencies = createDatabaseGuestMediaExpiryDependencies(db);

type DispatchBindings = NonNullable<Awaited<ReturnType<typeof readDispatchInputs>>>;
type InspectedInputs = {
	identity: string;
	dimensions: ReadonlyMap<number, { width: number; height: number }>;
};

// Keep the ordered identities in memory only. A read of one missing size must
// never be combined with a different peer on the second claim.
function dispatchInputIdentity(bindings: DispatchBindings) {
	return JSON.stringify(
		bindings.map(({ asset }) => [
			asset.id,
			asset.objectKey,
			asset.checksum,
			asset.storageEtag,
			asset.storageVersionId,
			asset.byteSize.toString(),
			asset.mimeType,
			asset.width,
			asset.height,
			asset.verificationGeneration,
			asset.verificationAttemptCount,
			asset.verificationProviderTaskId,
		]),
	);
}

function dispatchInputError(
	{ asset, assetChecksum, now }: DispatchBindings[number],
	environment: Record<string, string | undefined>,
) {
	if (
		asset.status !== "READY" ||
		(asset.deleteAfter && asset.deleteAfter <= now) ||
		(!asset.deleteAfter && isTemporaryReferenceObjectKey(asset.objectKey))
	)
		return "Input asset is not ready";
	if (!asset.checksum || assetChecksum !== asset.checksum)
		return "Input asset checksum no longer matches job binding";
	if (
		!hasCurrentImageInputEvidence(asset, {
			provider: imageModerationProviderForEnvironment(environment),
			ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
			policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
			now,
		})
	)
		return "Input asset moderation evidence is stale";
	return null;
}

// Denials, deferrals and late evidence keep their full business transitions.
// This signal can only restart a database transaction, never a provider call.
function requireMediaModels(tx: MediaMutation): asserts tx is Prisma.TransactionClient {
	if (!("generationJob" in tx)) throw new ModelTransactionRequired();
}
function mediaModels(tx: MediaMutation): Prisma.TransactionClient {
	requireMediaModels(tx);
	return tx;
}

async function prepareDispatchInput(
	job: DispatchJob,
	tx: MediaMutation,
	options: DispatchRuntimeOptions,
	environment: Record<string, string | undefined>,
	inspected: InspectedInputs | undefined,
) {
	// selectDispatchRoute already validated the frozen input against its catalog.
	const rawInput = job.inputSnapshot as unknown as MediaModelInput;
	if (!("sourceAssetId" in rawInput)) {
		if (job.unexpectedInputs || inspected) throw new Error("IMAGE_INPUT_IDENTITY_MISMATCH");
		return { input: rawInput };
	}
	const { sourceAssetId, referenceAssetId, ...withoutIds } = rawInput as typeof rawInput & {
		referenceAssetId?: string;
	};
	const ids = referenceAssetId ? [sourceAssetId, referenceAssetId] : [sourceAssetId];
	const bindings = await readDispatchInputs(job.id, ids, tx);
	if (!bindings) throw new Error("Input asset is not ready");

	let pending = false;
	for (const { asset, now } of bindings) {
		const temporary = isTemporaryReferenceObjectKey(asset.objectKey);
		const expired = temporary && (!asset.deleteAfter || asset.deleteAfter <= now);
		const evidence = asset.moderationResults[0];
		const historicalFailure =
			evidence?.status === "BYPASSED" &&
			evidence.verificationGeneration === asset.verificationGeneration &&
			evidence.attemptNumber === asset.verificationAttemptCount &&
			evidence.assetChecksum === asset.checksum &&
			evidence.providerTaskId === asset.verificationProviderTaskId;
		if (
			historicalFailure ||
			(temporary &&
				(expired ||
					asset.deletedAt ||
					["QUARANTINED", "VERIFICATION_FAILED", "DELETED"].includes(asset.status) ||
					(asset.status === "READY" && !isPermittedModerationEvidence(evidence))))
		) {
			await resolveJobsWaitingForMediaVerification(mediaModels(tx), {
				assetId: asset.id,
				verificationGeneration: asset.verificationGeneration,
				approved: false,
				failureCode: expired ? "TEMPORARY_REFERENCE_EXPIRED" : "ASSET_VERIFICATION_FAILED",
			});
			return null;
		}
		// Still check for a terminal rejection on the other input.
		if (temporary && asset.status === "VERIFYING") pending = true;
	}
	if (pending) return null;

	const contract = getImageProductSelectionContract(job.productKey);
	const identity = dispatchInputIdentity(bindings);
	if (inspected && inspected.identity !== identity)
		throw new Error("IMAGE_INPUT_IDENTITY_MISMATCH");
	const requests: Array<{
		position: number;
		request: Parameters<typeof inspectPrivateImageDimensions>[0];
	}> = [];
	const inputs = bindings.map((binding) => {
		const { asset, position } = binding;
		const error = dispatchInputError(binding, environment);
		if (error) throw new Error(error);
		const dimensions = inspected?.dimensions.get(position) ?? {
			width: asset.width,
			height: asset.height,
		};
		if (referenceAssetId) {
			const invalid = referencePairInputError(job.productKey, {
				byteSize: asset.byteSize,
				mimeType: asset.mimeType,
				...dimensions,
			});
			if (invalid) throw new Error(invalid);
		}
		if (job.productKey === "image-seedream-5-5") {
			if (
				contract?.maximumInputBytes !== undefined &&
				asset.byteSize > BigInt(contract.maximumInputBytes)
			)
				throw new Error("INPUT_TOO_LARGE");
			if (!["image/png", "image/jpeg", "image/webp"].includes(asset.mimeType))
				throw new Error("IMAGE_INPUT_TYPE_UNSUPPORTED");
		}
		if (
			contract?.maximumInputPixels !== undefined &&
			(dimensions.width == null || dimensions.height == null)
		) {
			const contentType = asset.mimeType;
			if (
				contentType !== "image/png" &&
				contentType !== "image/jpeg" &&
				contentType !== "image/webp"
			)
				throw new Error("IMAGE_INPUT_TYPE_UNSUPPORTED");
			requests.push({
				position,
				request: {
					bucket: "media",
					key: asset.objectKey,
					contentType,
					contentLength: Number(asset.byteSize),
					...(asset.storageEtag ? { ifMatch: asset.storageEtag } : {}),
					expectedSha256: binding.assetChecksum,
					maximumBytes: contract.maximumInputBytes!,
				},
			});
		}
		return { asset, dimensions };
	});
	if (requests.length) return { inspectInputs: { identity, requests } };

	// Sign neither until both owner-bound references have passed every check.
	const signed = await Promise.all(
		inputs.map(
			async ({ asset, dimensions }): Promise<ResolvedMediaAsset> => ({
				assetId: asset.id,
				transferUrl: await (options.createSignedReadUrl ?? createSignedReadUrl)({
					bucket: "media",
					key: asset.objectKey,
					expiresIn: 600,
				}),
				...(referenceAssetId
					? { mimeType: asset.mimeType, byteSize: Number(asset.byteSize), ...dimensions }
					: {
							...(job.productKey === "image-nano-banana-3" ? { mimeType: asset.mimeType } : {}),
							...(contract?.maximumInputPixels !== undefined ? dimensions : {}),
						}),
			}),
		),
	);
	const [sourceAsset, referenceAsset] = signed;
	if (
		!sourceAsset?.transferUrl ||
		(referenceAssetId &&
			(!referenceAsset?.transferUrl || referenceAsset.transferUrl === sourceAsset.transferUrl))
	)
		throw new Error("Input asset is not ready");
	const input: ProviderExecutionInput = {
		...withoutIds,
		sourceAsset,
		...(referenceAsset ? { referenceAsset } : {}),
	};
	await options.afterInputAuthorization?.();
	return { input, pairIdentity: referenceAssetId ? identity : undefined };
}

export function createDatabaseDispatchStore(
	database: PrismaClient,
	options: DispatchRuntimeOptions = {},
): DispatchStore {
	const environment = options.environment ?? process.env;
	const enabledProviders =
		options.enabledProviders ?? locallyExecutableProviderKeysFromEnvironment(environment);
	const preSendProofs = createDispatchPreSendProofs();
	return {
		async claimDispatch(payload) {
			if (environment.MEDIA_GENERATION_ENABLED !== "true") {
				throw new DispatchAdmissionBlockedError();
			}
			let preparation: DispatchPreparation | undefined;
			let inspectedInputs: InspectedInputs | undefined;
			const claimOnce = () =>
				runMediaMutation(database, async (tx) => {
					// Serialize the same job only. Frozen routes are read after this lock;
					// unrelated owners do not share a retired provider-capacity lock.
					await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`generation-dispatch:${payload.jobId}`}, 0))`;
					const job = await readDispatchJob(payload.jobId, tx, payload.version);
					if (!job) return null;
					// Only an approved prompt can begin a new provider submission.
					if (job.quote.moderationDecision !== "ALLOW") return null;
					const isGuest = job.serviceClass === "GUEST_SLOW";
					if (
						isGuest !== Boolean(job.guestTrialId) ||
						(isGuest && job.status !== "DISPATCH_QUEUED")
					)
						return null;
					if (job.disabled || !isEzPicProductEnvironmentEnabled(job.productKey, environment)) {
						if (isGuest) {
							const trial = await lockDispatchTrial(job, tx);
							if (!trial) return null;
							await expireGuestJobBeforeProvider(
								{ jobId: job.id, now: trial.checkedAt, createReplacement: false },
								mediaModels(tx),
							);
							return null;
						}
						const requeued = await requeueDispatchBlockedByKillSwitch(mediaModels(tx), job);
						if (!requeued) return null;
						return dispatchAdmissionBlocked;
					}
					const { existing } = job;
					if (existing) {
						await tx.$queryRaw`SELECT "id" FROM "generation_attempt" WHERE "id" = ${existing.id} FOR UPDATE`;
						const owner = await getImagePhaseOwner(
							{ kind: "generation", attemptId: existing.id },
							tx,
						);
						if (
							(owner && owner.workflowId !== options.workflowId) ||
							(options.phaseOwner && (!owner || !sameImagePhaseOwner(owner, options.phaseOwner)))
						)
							return { phaseOwnershipLost: true as const, ...(owner ? { phaseOwner: owner } : {}) };
					}
					if (isGuest && existing) return null;
					if (
						existing &&
						(existing.status !== "CREATED" ||
							existing.uncertainSubmission ||
							existing.submittedAt != null ||
							existing.providerTaskId != null)
					)
						return null;
					if (job.dispatchEligibleAt) {
						const waitMs = job.dispatchEligibleAt.getTime() - job.now.getTime();
						if (waitMs > 0)
							return deferProviderDispatch(mediaModels(tx), job, job.dispatchEligibleAt, waitMs);
					}
					const trial = isGuest ? await lockDispatchTrial(job, tx) : null;
					if (isGuest && !trial) return null;
					const guestConfig =
						trial && getGuestMediaConfig(environment, trial.override, trial.checkedAt);
					if (trial && guestConfig && !guestDispatchChecksPass(job, trial, guestConfig)) {
						await expireGuestJobBeforeProvider(
							{ jobId: job.id, now: trial.checkedAt, createReplacement: false },
							mediaModels(tx),
						);
						return null;
					}
					const resolution = selectDispatchRoute(job, enabledProviders);
					if (resolution.kind === "UNAVAILABLE") {
						await markQuotedRouteUnavailable(mediaModels(tx), { jobId: job.id, ...resolution });
						return null;
					}
					const { route } = resolution;
					const hasPinnedRoute =
						payload.provider !== undefined || payload.providerModelId !== undefined;
					if (
						hasPinnedRoute &&
						(payload.provider !== route.provider ||
							payload.providerModelId !== route.providerModelId)
					) {
						await markQuotedRouteUnavailable(mediaModels(tx), {
							jobId: job.id,
							code: "DISPATCH_ROUTE_MISMATCH",
							diagnosticRoute: route,
						});
						return null;
					}
					const ready = await prepareDispatchInput(job, tx, options, environment, inspectedInputs);
					if (!ready) return null;
					if (ready.inspectInputs) return { inspectInputs: ready.inspectInputs };
					const { input } = ready;
					const now = new Date();
					const attempt = existing ?? { id: crypto.randomUUID(), attemptNumber: 1 };
					let phaseOwner: ImagePhaseOwner | undefined;
					if (options.workflowId && !existing) {
						if (options.phaseOwner) throw new ImagePhaseOwnershipLostError();
						phaseOwner = initialImagePhaseOwner(options.workflowId);
					} else if (options.workflowId) {
						const ownership = await claimImagePhaseOwnerInTransaction(
							{
								phase: { kind: "generation", attemptId: attempt.id },
								workflowId: options.workflowId,
								expectedOwner: options.phaseOwner,
								businessLeasedUntil: job.reconcileLeasedUntil,
							},
							tx,
						);
						if (!ownership.owned) throw new ImagePhaseOwnershipLostError(ownership.phaseOwner);
						phaseOwner = ownership.phaseOwner;
					}
					const attemptInput = {
						attemptId: attempt.id,
						attemptNumber: attempt.attemptNumber,
						jobId: job.id,
						provider: route.provider,
						providerModelId: route.providerModelId,
						inputSnapshot: job.inputSnapshot,
					};
					const kieImage =
						route.provider === "kie" &&
						route.providerModelId !== KIE_LAYER_MODEL &&
						resolution.entry.mediaKind === "image";
					const directReview =
						kieImage &&
						environment.MEDIA_PROVIDER_ORIGINAL_DELIVERY_ENABLED === "true" &&
						!!environment.KIE_WEBHOOK_SECRET;
					const selection = directReview
						? parseImageSelection(job.productKey, job.inputSnapshot)
						: undefined;
					preparation = await prepareGenerationSubmissionInTransaction(
						{
							...attemptInput,
							job,
							initialOwner: existing ? undefined : phaseOwner,
							requestSnapshot: {
								attemptNumber: attempt.attemptNumber,
								catalogRoute: route.provider,
								provider: route.provider,
								providerModelId: route.providerModelId,
								requestFingerprint: createHash("sha256")
									.update(canonicalJson({ version: 1, ...attemptInput }))
									.digest("hex"),
								submissionPhase: "pre_send",
								...(directReview ? { directOutputReview: true } : {}),
							},
							now,
						},
						tx,
					);
					if (ready.pairIdentity) preparation.pairIdentity = ready.pairIdentity;
					if (trial && guestConfig)
						await consumeDispatchTrial(trial, job.id, guestConfig.riskBudgetMicros, tx);
					return {
						...(phaseOwner ? { phaseOwner } : {}),
						attemptId: attempt.id,
						attemptNumber: attempt.attemptNumber,
						serviceClass: job.serviceClass,
						provider: route.provider,
						providerModelId: route.providerModelId,
						mediaKind: resolution.entry.mediaKind,
						queueKey: providerQueueKey(route.provider, route.providerModelId),
						input,
						webhookUrl:
							route.provider === "replicate" && process.env.NEXT_PUBLIC_SAAS_URL
								? `${process.env.NEXT_PUBLIC_SAAS_URL}/api/webhooks/ai/replicate`
								: kieImage
									? kieCompletionCallbackUrl(
											attempt.id,
											environment,
											directReview
												? {
														version: 1,
														jobId: job.id,
														ownerId: job.ownerId,
														attemptId: attempt.id,
														providerModelId: route.providerModelId,
														format: selection?.outputFormat ?? "png",
														frameCount: selection?.frameCount,
														expiresAt: Math.min(
															Date.now() + 86_400_000,
															trial?.expiresAt.getTime() ?? Infinity,
														),
														guest: isGuest,
													}
												: undefined,
										)
									: undefined,
					};
				}).catch((error: unknown) => {
					if (error instanceof ImagePhaseOwnershipLostError) return error.result;
					throw error;
				});
			let claim = await claimOnce();
			if (claim && typeof claim === "object" && "inspectInputs" in claim && claim.inspectInputs) {
				// No attempt/fence is written until storage inspection completes outside
				// the transaction. Re-read authorization and immutable identity afterwards.
				const inspect = options.inspectPrivateImageDimensions ?? inspectPrivateImageDimensions;
				// A private size read buffers the entire object. Keep one at a time.
				const dimensions = new Map<number, { width: number; height: number }>();
				for (const { position, request } of claim.inspectInputs.requests)
					dimensions.set(position, await inspect(request));
				inspectedInputs = { identity: claim.inspectInputs.identity, dimensions };
				claim = await claimOnce();
			}
			if (claim && typeof claim === "object" && "inspectInputs" in claim && claim.inspectInputs)
				throw new Error("IMAGE_INPUT_DIMENSIONS_MISSING");
			if (claim === dispatchAdmissionBlocked) throw new DispatchAdmissionBlockedError();
			if (claim && "attemptId" in claim) {
				if (!preparation) throw new Error("GENERATION_SUBMISSION_PREPARATION_MISSING");
				// A lost/unknown COMMIT never reaches this registration boundary.
				return preSendProofs.register(claim, preparation);
			}
			return claim;
		},
		async consumeSubmissionPermit(claim) {
			const prepared = preSendProofs.consume(claim);
			if (!prepared) return false;
			const { input } = claim;
			const pair =
				input.kind === "image-to-image" && input.referenceAsset
					? [input.sourceAsset.assetId, input.referenceAsset.assetId]
					: undefined;
			if (Boolean(pair) !== Boolean(prepared.pairIdentity)) return false;
			return runMediaMutation(database, (tx) =>
				isGenerationSubmissionPreparationCurrentInTransaction(
					prepared,
					claim.phaseOwner,
					tx,
					pair
						? async () => {
								const bindings = await readDispatchInputs(prepared.jobId, pair, tx);
								return (
									!!bindings &&
									prepared.pairIdentity === dispatchInputIdentity(bindings) &&
									!bindings.some((binding) => dispatchInputError(binding, environment))
								);
							}
						: undefined,
				),
			);
		},
		async recordSubmission(attemptId, submission, result, phaseOwner) {
			if (submission.outcome !== "accepted" || (result && submission.status !== "SUCCEEDED"))
				throw new Error("INVALID_PROVIDER_ACCEPTANCE");
			const providerTaskId = boundedString(submission.providerTaskId, 512);
			if (!providerTaskId) throw new Error("ACCEPTED_PROVIDER_TASK_MISSING");
			// A success ACK without a snapshot needs an immediate read of the same task.
			const queryNow = submission.status === "SUCCEEDED" && !result;
			const submissionToken = boundedString(submission.reconciliation.submissionToken, 256);
			return runMediaMutation(database, async (tx) => {
				const { attempt, lost } = await lockGenerationSubmission(
					attemptId,
					providerTaskId,
					phaseOwner,
					tx,
				);
				if (!canRecordSubmission(attempt, providerTaskId, !!lost, !!result))
					return lost ?? getSubmittedGenerationContinuation(attempt.jobId, tx);

				const envelope =
					result &&
					createOutputTransferEnvelope(mediaKindForJob(attempt.productKey), result.outputs);
				if (lost) {
					await preserveLateAcceptedGeneration(
						mediaModels(tx),
						attempt,
						submission,
						result && envelope ? { envelope, result } : undefined,
					);
					return lost;
				}
				const now = new Date();
				const accepted = {
					providerTaskId,
					...safeReconciliationEndpoints(
						attempt.provider,
						providerTaskId,
						submission.reconciliation,
					),
					...(submissionToken ? { submissionToken } : {}),
					...(result ? { providerCostMicros: providerCostForResult(result, attempt) } : {}),
					submittedAt: now,
				};
				if (result && !envelope) {
					await transitionTerminalSuccessWithoutMedia(mediaModels(tx), {
						attemptId,
						jobId: attempt.jobId,
						errorSnapshot: attempt.errorSnapshot,
						responseSnapshot: responseSnapshotForResult(result, attempt),
						attemptData: accepted,
					});
					return { eventIds: [] };
				}
				const advanced = await recordAcceptedGeneration(
					{
						...accepted,
						attemptId: attempt.id,
						jobId: attempt.jobId,
						status: envelope
							? "SUCCEEDED"
							: submission.status === "RUNNING"
								? "RUNNING"
								: "SUBMITTED",
						response: result
							? responseSnapshotForResult(result, attempt)
							: submission.snapshot && {
									providerTaskId: submission.snapshot.providerTaskId,
									status: submission.snapshot.status,
								},
						nextReconcileAt: envelope
							? null
							: attempt.callbackPending || queryNow
								? now
								: new Date(now.getTime() + 10_000),
					},
					tx,
				);
				if (envelope) {
					const { eventId } = await queueSuccessfulGeneration(
						{ jobId: attempt.jobId, attemptId, transfer: envelope, source: "submission" },
						tx,
					);
					await options.beforeSynchronousCommit?.();
					return { eventIds: [eventId] };
				}
				if (!advanced) return getSubmittedGenerationContinuation(attempt.jobId, tx);
				return { eventIds: [], pollAttemptId: attempt.id, ...(phaseOwner ? { phaseOwner } : {}) };
			});
		},
		async recordUncertainSubmission(attemptId, evidence, phaseOwner) {
			const providerTaskId = boundedString(evidence.providerTaskId, 512);
			return runReadCommitted(database, async (tx) => {
				const { attempt, lost } = await lockGenerationSubmission(
					attemptId,
					providerTaskId,
					phaseOwner,
					tx,
				);
				if (!canRecordSubmission(attempt, providerTaskId, !!lost, false)) return lost;
				const recovery = safeUncertainRecoveryEvidence(attempt, evidence);
				if (lost) {
					// A late identity can still be recovered by the new owner.
					if (!attempt.providerTaskId && providerTaskId)
						await tx.generationAttempt.update({
							where: { id: attemptId },
							data: { ...recovery, nextReconcileAt: new Date() },
							select: { id: true },
						});
					return lost;
				}
				await tx.generationAttempt.update({
					where: { AND: { job: { executionEngine: "legacy" } }, id: attemptId },
					data: {
						...recovery,
						status: "SUBMISSION_UNCERTAIN",
						uncertainSubmission: true,
						submittedAt: new Date(),
						nextReconcileAt: attempt.callbackPending ? new Date() : new Date(Date.now() + 30_000),
					},
					select: { id: true },
				});
				const changed = await tx.generationJob.updateMany({
					where: { executionEngine: "legacy", id: attempt.jobId, status: "SUBMITTING" },
					data: { status: "PROVIDER_PENDING", version: { increment: 1 } },
				});
				if (changed.count !== 1) throw new Error("Uncertain submission job state changed");
			});
		},
		async recordProviderAdapterUnavailable(attemptId, phaseOwner) {
			return database.$transaction(async (tx) => {
				await tx.$queryRaw`SELECT "id" FROM "generation_attempt" WHERE "id" = ${attemptId} FOR UPDATE`;
				if (!(await generationPhaseIsCurrent(attemptId, phaseOwner, tx)))
					return lostGenerationPhase(attemptId, tx);
				const attempt = await tx.generationAttempt.findUnique({
					where: { AND: { job: { executionEngine: "legacy" } }, id: attemptId },
					include: { job: { select: { status: true } } },
				});
				if (!attempt) throw new Error("Generation attempt not found");
				await moveAttemptToManualReconciliation(tx, {
					attempt,
					jobStatus: attempt.job.status,
					code: "PROVIDER_ADAPTER_UNAVAILABLE",
					attemptStatuses: ["CREATED", "SUBMISSION_UNCERTAIN"],
					jobStatuses: ["SUBMITTING"],
					action: "MEDIA_PROVIDER_ADAPTER_UNAVAILABLE",
					uncertainSubmission: false,
				});
			});
		},
		async recordRejectedSubmission(attemptId, failure, phaseOwner) {
			return database.$transaction(async (tx) => {
				await tx.$queryRaw`SELECT "id" FROM "generation_attempt" WHERE "id" = ${attemptId} FOR UPDATE`;
				if (!(await generationPhaseIsCurrent(attemptId, phaseOwner, tx)))
					return lostGenerationPhase(attemptId, tx);
				const attempt = await tx.generationAttempt.findUniqueOrThrow({
					where: { AND: { job: { executionEngine: "legacy" } }, id: attemptId },
					include: {
						job: { include: { attempts: true, quote: { select: { costMicros: true } } } },
					},
				});
				await tx.generationAttempt.update({
					where: { AND: { job: { executionEngine: "legacy" } }, id: attempt.id },
					data: {
						status: "FAILED",
						errorSnapshot: withProviderDiagnostic(
							{
								code: failure.code,
								retryable: failure.retryable,
							},
							submissionFailureDiagnostic(attempt, failure),
							attempt,
						) as Prisma.InputJsonValue,
						uncertainSubmission: false,
						nextReconcileAt: null,
						completedAt: new Date(),
					},
				});
				let retryRoute: CatalogRoute | undefined;
				if (failure.retryable && attempt.job.serviceClass !== "GUEST_SLOW") {
					const resolution = quotedExecutableRoutes(attempt.job, enabledProviders);
					if (resolution.kind === "RESOLVED") {
						retryRoute = resolution.routes.find(
							(route) =>
								!attempt.job.attempts.some(
									(previous) =>
										previous.provider === route.provider &&
										previous.providerModelId === route.providerModelId,
								),
						);
					}
				}
				if (retryRoute) {
					const nextAttemptNumber =
						Math.max(...attempt.job.attempts.map((item) => item.attemptNumber)) + 1;
					await tx.generationAttempt.create({
						data: {
							jobId: attempt.jobId,
							attemptNumber: nextAttemptNumber,
							provider: retryRoute.provider,
							providerModelId: retryRoute.providerModelId,
							requestSnapshot: { catalogRoute: retryRoute.provider } as Prisma.InputJsonValue,
						},
					});
					const changed = await tx.generationJob.updateMany({
						where: {
							executionEngine: "legacy",
							id: attempt.jobId,
							status: "SUBMITTING",
							version: attempt.job.version,
						},
						data: { status: "DISPATCH_QUEUED", version: { increment: 1 } },
					});
					if (changed.count !== 1) throw new Error("Rejected submission job state changed");
					await tx.outboxEvent.upsert({
						where: { dedupeKey: `generation-dispatch:${attempt.jobId}:${nextAttemptNumber}` },
						create: {
							eventType: "GENERATION_DISPATCH",
							aggregateType: "GENERATION_JOB",
							aggregateId: attempt.jobId,
							dedupeKey: `generation-dispatch:${attempt.jobId}:${nextAttemptNumber}`,
							payload: { jobId: attempt.jobId, version: attempt.job.version + 1 },
						},
						update: {},
					});
					return;
				}
				const changed = await tx.generationJob.updateMany({
					where: {
						executionEngine: "legacy",
						id: attempt.jobId,
						status: "SUBMITTING",
						version: attempt.job.version,
					},
					data: {
						status: "FINALIZING",
						failureCode: "PROVIDER_UNAVAILABLE",
						version: { increment: 1 },
					},
				});
				if (changed.count !== 1) throw new Error("Rejected submission job state changed");
				await tx.outboxEvent.upsert({
					where: { dedupeKey: `generation-settle:${attempt.jobId}` },
					create: {
						eventType: "GENERATION_SETTLE",
						aggregateType: "GENERATION_JOB",
						aggregateId: attempt.jobId,
						dedupeKey: `generation-settle:${attempt.jobId}`,
						payload: { jobId: attempt.jobId, version: attempt.job.version + 1 },
					},
					update: {},
				});
			});
		},
	};
}
export const databaseDispatchStore: DispatchStore = createDatabaseDispatchStore(db);

class ImagePhaseOwnershipLostError extends Error {
	readonly result: DispatchOwnershipLost;
	constructor(phaseOwner?: ImagePhaseOwner) {
		super("IMAGE_PHASE_OWNERSHIP_LOST");
		this.result = { phaseOwnershipLost: true, ...(phaseOwner ? { phaseOwner } : {}) };
	}
}

async function generationPhaseIsCurrent(
	attemptId: string,
	owner: ImagePhaseOwner | undefined,
	tx: Prisma.TransactionClient,
): Promise<boolean> {
	const phase = { kind: "generation" as const, attemptId };
	return owner
		? isImagePhaseOwnerCurrent(phase, owner, tx)
		: !(await getImagePhaseOwner(phase, tx));
}

async function lostGenerationPhase(
	attemptId: string,
	tx: Prisma.TransactionClient,
): Promise<DispatchOwnershipLost> {
	const phaseOwner = await getImagePhaseOwner({ kind: "generation", attemptId }, tx);
	return { phaseOwnershipLost: true, ...(phaseOwner ? { phaseOwner } : {}) };
}

/** Never reset a newer poll or replace terminal evidence. A displaced sender may
 * still be the only holder of an unbound task ID or a synchronous result. */
function canRecordSubmission(
	attempt: Awaited<ReturnType<typeof lockGenerationSubmission>>["attempt"],
	providerTaskId: string | undefined,
	lost: boolean,
	completed: boolean,
) {
	const prior = objectRecord(attempt.responseSnapshot);
	if (prior?.phaseCompletion) {
		if (providerTaskId && objectRecord(prior.phaseCompletion)?.providerTaskId !== providerTaskId)
			throw new Error("PROVIDER_SUBMISSION_TASK_MISMATCH");
		return false;
	}
	if (readProviderTerminalEvidence(prior?.providerTerminalEvidence, attempt)) return false;
	if (lost && ["SUBMITTED", "RUNNING"].includes(attempt.status))
		return completed || (!attempt.providerTaskId && !!providerTaskId);
	return attempt.status === "CREATED" || attempt.status === "SUBMISSION_UNCERTAIN";
}

/** Acceptance remains durable even when its executor's epoch expired during I/O. */
async function preserveLateAcceptedGeneration(
	tx: Prisma.TransactionClient,
	attempt: ProviderAttemptIdentity & { id: string; responseSnapshot: unknown },
	submission: Extract<ProviderSubmission, { outcome: "accepted" }>,
	completion?: { envelope: OutputTransferEnvelope; result: NormalizedResult },
): Promise<void> {
	const providerTaskId = boundedString(submission.providerTaskId, 512);
	if (!providerTaskId) throw new Error("ACCEPTED_PROVIDER_TASK_MISSING");
	if (completion) {
		await tx.generationAttemptTransferEnvelope.upsert({
			where: { attemptId: attempt.id },
			create: { attemptId: attempt.id, payload: completion.envelope },
			update: {},
			select: { attemptId: true },
		});
	}
	const submissionToken = boundedString(submission.reconciliation.submissionToken, 256);
	await tx.generationAttempt.update({
		where: { id: attempt.id },
		select: { id: true },
		data: {
			providerTaskId,
			...safeReconciliationEndpoints(attempt.provider, providerTaskId, submission.reconciliation),
			...(submissionToken ? { submissionToken } : {}),
			// Do not change the attempt/job state or uncertainty here. The current
			// owner consumes a preserved synchronous completion under its own lease.
			nextReconcileAt: new Date(),
			...(completion
				? {
						responseSnapshot: {
							...responseSnapshotForResult(completion.result, attempt),
							phaseCompletion: {
								providerTaskId,
								progress: completion.result.progress,
								providerCostMicros: completion.result.providerCostMicros,
								providerCharged: completion.result.providerCharged,
							},
						} as Prisma.InputJsonValue,
					}
				: {}),
		},
	});
}

async function deferProviderDispatch(
	tx: Prisma.TransactionClient,
	job: { id: string; version: number },
	retryAt: Date,
	retryAfterMs: number,
): Promise<DispatchDeferred | null> {
	// Fence cancellation or a changed schedule without rewriting the original release time.
	const current = await tx.$queryRaw<Array<{ id: string }>>`
		SELECT "id" FROM "generation_job" WHERE "id" = ${job.id} AND "version" = ${job.version}
			AND "executionEngine" = 'legacy' AND "status" IN ('RESERVED','DISPATCH_QUEUED')
			AND "dispatchEligibleAt" = ${retryAt.toISOString()}::timestamptz FOR UPDATE`;
	if (!current.length) return null;
	const dedupeKey = `generation-dispatch-provider-capacity:${job.id}:${job.version}:${retryAt.getTime()}`;
	const event = await tx.outboxEvent.upsert({
		where: { dedupeKey },
		create: {
			eventType: "GENERATION_DISPATCH",
			aggregateType: "GENERATION_JOB",
			aggregateId: job.id,
			dedupeKey,
			payload: { jobId: job.id, version: job.version },
			availableAt: retryAt,
		},
		update: {},
		select: { id: true },
	});
	return {
		deferred: true,
		retryAfterMs,
		continuation: { eventIds: [event.id], notBefore: retryAt.getTime() },
	};
}

export const databaseOutboxStore: OutboxStore = {
	claimBatch: (input) => claimOutboxBatch(input, db),
	async complete(id, workerId, leaseToken) {
		await completeOutboxEvent(id, workerId, leaseToken, db);
	},
	async defer(input) {
		const result = await deferOutboxEvent(input, db);
		if (!result.applied) throw new Error("OUTBOX_DEFER_LEASE_LOST");
	},
	async release(input) {
		await releaseOutboxEvent({ ...input, error: input.errorCode, maxAttempts: 12 }, db);
	},
};

export function createDatabaseStorageCleanupDependencies(
	database: PrismaClient,
	storage: Pick<
		StorageCleanupDependencies,
		"deleteObject" | "abortMultipartUpload" | "listMultipartUploads"
	> = {
		deleteObject: (objectKey) => deleteObject({ bucket: "media", key: objectKey }),
		abortMultipartUpload: (objectKey, uploadId) =>
			abortMultipartUpload({ bucket: "media", key: objectKey, uploadId }),
		listMultipartUploads: (objectKey) => listMultipartUploads({ bucket: "media", key: objectKey }),
	},
): StorageCleanupDependencies {
	return {
		...storage,
		claimDeletion: (input) => claimMediaStorageCleanupTransaction(input, database),
		async isComplete(operationKey) {
			return Boolean(
				await database.auditLog.findFirst({
					where: { targetType: "MEDIA_STORAGE_OPERATION", targetId: operationKey },
					select: { id: true },
				}),
			);
		},
		async complete(input) {
			await database.$transaction(async (tx) => {
				if (
					input.storageReservationReferenceKey &&
					input.storageReservationReferenceKey !== `generation-output:${input.assetId}` &&
					input.storageReservationReferenceKey !== `media-draft:${input.assetId}` &&
					input.storageReservationReferenceKey !== `temporary-reference:${input.assetId}`
				) {
					throw new Error("Generated output storage reservation reference is invalid");
				}
				await tx.auditLog.create({
					data: {
						action: input.action,
						targetType: "MEDIA_STORAGE_OPERATION",
						targetId: input.operationKey,
						metadata: {
							assetId: input.assetId,
							objectKey: input.objectKey,
							...(input.deletedObjectKeys ? { deletedObjectKeys: input.deletedObjectKeys } : {}),
							...(input.multipartUploadId ? { multipartUploadId: input.multipartUploadId } : {}),
							...(input.uploadSessionId ? { uploadSessionId: input.uploadSessionId } : {}),
							...(input.reservationStatus ? { reservationStatus: input.reservationStatus } : {}),
							...(input.storageReservationReferenceKey
								? { storageReservationReferenceKey: input.storageReservationReferenceKey }
								: {}),
						},
					},
				});
				if (input.uploadSessionId && input.reservationStatus) {
					await tx.storageUsageReservation.updateMany({
						where: {
							referenceKey: `media-upload:${input.uploadSessionId}`,
							status: { in: ["ACTIVE", "COMMITTED"] },
						},
						data: { status: input.reservationStatus, releasedAt: new Date() },
					});
				}
				if (input.storageReservationReferenceKey) {
					await tx.storageUsageReservation.updateMany({
						where: {
							referenceKey: input.storageReservationReferenceKey,
							status: { in: ["ACTIVE", "COMMITTED"] },
						},
						data: { status: "RELEASED", releasedAt: new Date() },
					});
				}
			});
		},
	};
}

export const databaseStorageCleanupDependencies = createDatabaseStorageCleanupDependencies(db);

export function createDatabaseAccountInputCopyDependencies(
	database: PrismaClient,
): AccountInputCopyDependencies {
	const reviewPolicy = () => ({
		provider: imageModerationProviderForEnvironment(process.env),
		ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
		policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
	});
	return {
		claim: (input) => claimAccountInputCopy({ ...input, reviewPolicy: reviewPolicy() }, database),
		registerMultipart: (input) => registerAccountInputCopyMultipart(input, database),
		clearMultipart: (input) => clearAccountInputCopyMultipart(input, database),
		commit: (input) => commitAccountInputCopy({ ...input, reviewPolicy: reviewPolicy() }, database),
		fail: (input) => failAccountInputCopy(input, database),
		copy: promoteStagedObject,
	};
}

export function createDatabaseAccountInputCopyOrphanDependencies(
	database: PrismaClient,
): AccountInputCopyOrphanDependencies {
	return {
		claim: (input) => claimAccountInputCopyOrphan(input, database),
		listMultipartUploads,
		abortMultipartUpload,
		deleteObject,
		recordPass: (input) => recordAccountInputCopyOrphanPass(input, database),
	};
}

export function createDatabaseAccountInputCopyRecoveryDependencies(
	database: PrismaClient,
	dispatch: AccountInputCopyRecoveryDependencies["dispatch"],
): AccountInputCopyRecoveryDependencies {
	return { recover: (input) => recoverAccountInputCopies(input, database), dispatch };
}

interface VerifyUploadRuntimeOptions {
	prepareProviderImageModeration?: typeof prepareProviderImageModeration;
	prepareImageModeration?: typeof preparePrivateImageModeration;
	environment?: NodeJS.ProcessEnv;
	headObject?: (location: { bucket: "media"; key: string }) => Promise<MediaObjectMetadata>;
	readMediaHeader?: (location: { bucket: "media"; key: string }) => Promise<Uint8Array>;
	inspectPrivateMediaObject?: (input: {
		bucket: "media";
		key: string;
		contentType:
			| "image/jpeg"
			| "image/png"
			| "image/webp"
			| "video/mp4"
			| "video/webm"
			| "video/quicktime";
		contentLength: number;
	}) => Promise<{ bytes: number; sha256: string; etag: string | null; versionId: string | null }>;
	createSignedReadUrl?: (location: {
		bucket: "media";
		key: string;
		expiresIn: number;
	}) => Promise<string>;
	safety?: MediaSafetyAdapter;
	moderationProvider?: string;
	afterVideoSubmission?: (submission: {
		moderationTaskId: string;
		idempotency: { key: string; providerSupported: boolean; replayed: boolean };
	}) => Promise<void>;
	onVerificationError?: (error: unknown) => void;
	/** A request-owned output review may query its bound task without a Workflow handoff. */
	continuousOutputReview?: { wait(milliseconds: number): Promise<void>; maximumQueries?: number };
}

export const MEDIA_VERIFICATION_RETRY_POLICY = {
	maxTransientFailures: 4,
	leaseMs: 2 * 60 * 1_000,
	deadlineMs: 24 * 60 * 60 * 1_000,
	imageDeadlineMs: 2 * 60 * 1_000,
	evidenceTtlMs: 24 * 60 * 60 * 1_000,
	imageProcessingPollMs: 5_000,
	continuousImageProcessingPollMs: 1_000,
	continuousImageProcessingWindowMs: 15_000,
	processingPollMs: 15_000,
} as const;

interface MediaVerificationClaim {
	phaseOwner?: ImagePhaseOwner;
	assetId: string;
	nextAllowedQueryAt: Date | null;
	objectKey: string;
	mimeType: string;
	byteSize: bigint;
	kind: "INPUT" | "OUTPUT";
	retentionClass: MediaVerificationClaimAsset["retentionClass"];
	sealedImage: boolean;
	checksum: string | null;
	storageEtag: string | null;
	storageVersionId: string | null;
	finalizedAt: Date | null;
	generation: number;
	attemptNumber: number;
	provider: string;
	ruleVersion: string;
	policyVersion: string;
	providerTaskId: string | null;
	deadlineAt: Date;
	submissionToken: string | null;
	submissionUncertain: boolean;
	callbackReceivedAt?: Date | null;
	processingDeadlineExpired: boolean;
	startedAt: Date;
	leaseToken: string;
}

export function createDatabaseVerifyUploadDependencies(
	database: PrismaClient,
	options: VerifyUploadRuntimeOptions = {},
) {
	return {
		async verify(
			this: void,
			assetId: string,
			verificationOptions: {
				queryOnly?: boolean;
				admission?: MediaVerificationAdmission;
				workflowId?: string;
				phaseOwner?: ImagePhaseOwner;
				/** Only the current finalizer may hand off its policy-checked download. */
				directSource?: { url: string; source: OpenedRemoteMedia };
			} = {},
		): Promise<OutboxCommitResult> {
			// Factories are imported during closed-generation builds. Resolve live
			// moderation configuration only when work starts, before any DB claim.
			const environment = options.environment ?? process.env;
			const moderationProvider =
				options.moderationProvider ?? imageModerationProviderForEnvironment(environment);
			if (!options.safety && moderationProvider === "seeapi" && !environment.SEEAPI_API_KEY?.trim())
				throw new Error("IMAGE_MODERATION_CONFIGURATION_ERROR");
			const safety = options.safety ?? createSafetyAdapter(environment);
			return withVerificationTiming<OutboxCommitResult>(
				assetId,
				async (recordStage, taskStartedAt) => {
					if (verificationOptions.queryOnly) {
						const observed = await readTerminalMediaVerificationObservation(
							{
								assetId,
								provider: moderationProvider,
								ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
								policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
							},
							database,
							verificationOptions.admission,
						);
						const continuation = observed
							? await getObservedAssetGenerationContinuation(observed, database)
							: undefined;
						if (observed && continuation) {
							const owner = await getImagePhaseOwner(
								{ kind: "verification", assetId, generation: observed.generation },
								database,
							);
							if (
								(owner && owner.workflowId !== verificationOptions.workflowId) ||
								(verificationOptions.phaseOwner &&
									(!owner || !sameImagePhaseOwner(owner, verificationOptions.phaseOwner)))
							) {
								return {
									outboxCommitted: false,
									...(owner ? { phaseOwner: owner } : {}),
									phaseOwnershipLost: true,
								};
							}
							recordStage("terminal_observed", {
								generation: observed.generation,
								status: observed.status,
							});
							return {
								outboxCommitted: false,
								verificationObservation: {
									assetId: observed.assetId,
									generation: observed.generation,
									status: observed.status,
									eventIds: continuation.eventIds,
								},
							};
						}
					}
					const claimed = await claimMediaVerification(database, {
						assetId,
						provider: moderationProvider,
						ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
						policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
						queryOnly: verificationOptions.queryOnly === true,
						imageRetrievalSupported: typeof safety.retrieveImage === "function",
						workflowId: verificationOptions.workflowId,
						phaseOwner: verificationOptions.phaseOwner,
					});
					const { claim } = claimed;
					let outboxCommitted = claimed.outboxCommitted;
					recordStage(
						claim ? "claimed" : "not_claimed",
						claim
							? {
									attemptNumber: claim.attemptNumber,
									generation: claim.generation,
									finalizedToTaskStartMs: claim.finalizedAt
										? Math.max(0, taskStartedAt - claim.finalizedAt.getTime())
										: null,
								}
							: { outboxCommitted: claimed.outboxCommitted },
					);
					if (!claim)
						return {
							outboxCommitted,
							...(claimed.phaseOwner ? { phaseOwner: claimed.phaseOwner } : {}),
							...(claimed.phaseOwnershipLost ? { phaseOwnershipLost: true } : {}),
						};
					const withPhase = async (result: OutboxCommitResult): Promise<OutboxCommitResult> => {
						if (
							!result.outboxCommitted &&
							!result.queryOnly &&
							!result.verificationCommit &&
							!result.verificationObservation &&
							!result.phaseOwnershipLost &&
							!(await verificationPhaseIsCurrent(claim, database))
						)
							result = { ...result, phaseOwnershipLost: true };
						return { ...result, ...(claim.phaseOwner ? { phaseOwner: claim.phaseOwner } : {}) };
					};

					let checksum = claim.checksum;
					let storageEtag = claim.storageEtag;
					let storageVersionId = claim.storageVersionId;
					let finalizedAt = claim.finalizedAt;
					let moderationStarted = false;
					let detectorRequestInFlight = false;
					let acceptedImageTaskId = claim.providerTaskId;
					let earlyReview: ImageResultReceipt | null = null;
					try {
						const providerOriginal = isProviderOriginalKey(claim.objectKey);
						let preparedOriginal:
							| Awaited<ReturnType<typeof prepareProviderImageModeration>>
							| undefined;
						if (
							providerOriginal &&
							((claim.generation === 1 && claim.provider === "seeapi") ||
								(!claim.providerTaskId && !claim.submissionUncertain))
						) {
							const origin = await readProviderOriginalReview(claim.assetId, database);
							const selection = parseImageSelection(origin.productKey, origin.inputSnapshot);
							// Callback and retrieval share one attempt and deterministic review.
							if (claim.generation === 1 && claim.provider === "seeapi" && origin.direct) {
								if (
									!origin.attemptId ||
									!origin.providerTaskId ||
									!origin.providerModelId ||
									Boolean(origin.guestExpiresAt) !== (claim.retentionClass === "GUEST_TRIAL")
								)
									throw new Error("IMAGE_RESULT_IDENTITY_CONFLICT");
								earlyReview = await readImageResult(origin.jobId, "recovery");
								if (!earlyReview) {
									const submitted = await submitImageResult(
										{
											version: 1,
											jobId: origin.jobId,
											ownerId: origin.ownerId,
											attemptId: origin.attemptId,
											providerModelId: origin.providerModelId,
											format: selection?.outputFormat ?? "png",
											frameCount: selection?.frameCount,
											expiresAt: Math.min(
												Date.now() + 86_400_000,
												origin.guestExpiresAt?.getTime() ?? Infinity,
											),
											guest: Boolean(origin.guestExpiresAt),
										},
										{
											version: 1,
											source: "kie-authenticated-retrieval",
											authentication: "kie-api-key",
											providerTaskId: origin.providerTaskId,
											providerModelId: origin.providerModelId,
											outputUrl: origin.url,
											receivedAt: new Date().toISOString(),
										},
										{ environment, safety },
									);
									earlyReview = submitted.receipt;
								}
								if (
									earlyReview.assetId !== claim.assetId ||
									earlyReview.completion.outputUrl !== origin.url ||
									earlyReview.context.attemptId !== origin.attemptId ||
									earlyReview.context.ownerId !== origin.ownerId ||
									earlyReview.context.jobId !== origin.jobId ||
									earlyReview.context.guest !== Boolean(origin.guestExpiresAt) ||
									earlyReview.completion.providerTaskId !== origin.providerTaskId ||
									earlyReview.completion.providerModelId !== origin.providerModelId
								)
									throw new Error("IMAGE_RESULT_IDENTITY_CONFLICT");
								earlyReview = await pollImageResult(earlyReview, {
									environment,
									safety,
								});
							}
							if (
								(!claim.providerTaskId && !claim.submissionUncertain) ||
								(earlyReview && !checksum)
							) {
								// This immutable asset classification was read under the existing claim lock.
								const guestOriginal = claim.retentionClass === "GUEST_TRIAL";
								let expectedGifFrameCount: number | undefined;
								if (claim.mimeType === "image/gif") {
									if (!selection || selection.outputFormat !== "gif" || !selection.frameCount)
										throw new MediaValidationError(
											"OUTPUT_MEDIA_TYPE_MISMATCH",
											"Generated GIF selection is invalid",
										);
									expectedGifFrameCount = selection.frameCount;
								}
								const direct = verificationOptions.directSource;
								const candidate = {
									url: origin.url,
									mimeType: claim.mimeType,
									allowedHosts: providerCdnAllowlist(environment),
									...(guestOriginal ? { watermark: true } : {}),
									...(direct?.url === origin.url ? { source: direct.source } : {}),
								};
								preparedOriginal = earlyReview
									? { assetUrl: origin.url, ...(await imageResultIdentity(earlyReview, candidate)) }
									: await (
											options.prepareProviderImageModeration ?? prepareProviderImageModeration
										)({
											...candidate,
											checksum,
											...(expectedGifFrameCount !== undefined ? { expectedGifFrameCount } : {}),
											...(checksum &&
											origin.archiveState === "ARCHIVED" &&
											origin.archiveChecksum === checksum &&
											origin.archiveBytes === claim.byteSize
												? { archiveKey: claim.objectKey }
												: {}),
										});
								checksum = preparedOriginal.checksum;
								finalizedAt ??= new Date();
								const identityCommitted = await commitProviderOriginalIdentity(
									{
										assetId: claim.assetId,
										leaseToken: claim.leaseToken,
										generation: claim.generation,
										checksum,
										bytes: preparedOriginal.bytes,
										guest: guestOriginal,
									},
									database,
								);
								if (!identityCommitted) return withPhase({ outboxCommitted: false });
							}
							if (earlyReview) {
								// Acceptance is already durable in the delivery hub. Adopt it in one
								// guarded write, including recovery after an interrupted legacy bind.
								if (!(await adoptImageResultSubmission(database, claim, earlyReview)))
									return withPhase({ outboxCommitted: false, phaseOwnershipLost: true });
								claim.providerTaskId = earlyReview.submission.moderationTaskId;
								claim.submissionToken = earlyReview.submission.idempotency.key;
								claim.submissionUncertain = false;
								acceptedImageTaskId = claim.providerTaskId;
							}
						}
						if (!providerOriginal && (!checksum || !finalizedAt)) {
							const inspected = await (
								options.inspectPrivateMediaObject ?? inspectPrivateMediaObject
							)({
								bucket: "media",
								key: claim.objectKey,
								contentType: claim.mimeType as
									| "image/jpeg"
									| "image/png"
									| "image/webp"
									| "video/mp4"
									| "video/webm"
									| "video/quicktime",
								contentLength: Number(claim.byteSize),
							});
							if (checksum && inspected.sha256 !== checksum) {
								return withPhase(
									await completeMediaVerification(database, claim, recordStage, {
										decision: "REJECT",
										reasonCode: "UPLOAD_CHECKSUM_MISMATCH",
										ruleVersion: claim.ruleVersion,
										checksum,
										storageEtag,
										storageVersionId,
										finalizedAt,
									}),
								);
							}
							checksum = inspected.sha256;
							storageEtag = inspected.etag;
							storageVersionId = inspected.versionId;
							finalizedAt = new Date();
						}

						const location = { bucket: "media" as const, key: claim.objectKey };
						const verifiedImmutableObject =
							providerOriginal ||
							((claim.kind === "OUTPUT" ||
								(claim.kind === "INPUT" &&
									(claim.sealedImage || isTemporaryReferenceObjectKey(claim.objectKey)))) &&
								Boolean(claim.checksum && claim.finalizedAt));
						if (!verifiedImmutableObject) {
							const [metadata, header] = await Promise.all([
								(options.headObject ?? headObject)(location),
								(options.readMediaHeader ?? readMediaHeader)(location),
							]);
							const detectedType = detectMediaType(header);
							recordStage("storage_inspected");
							if (
								metadata.contentLength !== Number(claim.byteSize) ||
								metadata.contentType !== claim.mimeType ||
								detectedType !== claim.mimeType
							) {
								return withPhase(
									await completeMediaVerification(database, claim, recordStage, {
										decision: "REJECT",
										reasonCode: "UPLOAD_METADATA_MISMATCH",
										ruleVersion: claim.ruleVersion,
										checksum,
										storageEtag,
										storageVersionId,
										finalizedAt,
									}),
								);
							}
						}

						// SeeAPI's existing-task GET ignores the adapter interface's assetUrl.
						// Fresh 2.0 submissions prepare a bounded image before recording uncertainty.
						const retrieveExistingSeeapiTask =
							claim.provider === "seeapi" &&
							claim.mimeType.startsWith("image/") &&
							claim.providerTaskId !== null &&
							(verificationOptions.queryOnly === true ||
								typeof safety.submitImage === "function") &&
							typeof safety.retrieveImage === "function";
						let assetUrl = "";
						if (
							!retrieveExistingSeeapiTask &&
							!(
								claim.mimeType.startsWith("image/") &&
								claim.submissionUncertain &&
								!claim.providerTaskId
							)
						) {
							assetUrl =
								preparedOriginal?.assetUrl ??
								(safety.imageInputProfile === "seeapi-nsfw-filter-2" &&
								!claim.providerTaskId &&
								claim.mimeType.startsWith("image/")
									? await (options.prepareImageModeration ?? preparePrivateImageModeration)({
											objectKey: claim.objectKey,
											checksum: checksum!,
											storageEtag,
										})
									: await (options.createSignedReadUrl ?? createSignedReadUrl)({
											...location,
											expiresIn: 300,
										}));
						}
						if (!verifiedImmutableObject) {
							const persisted = await recordVerificationInspection(database, claim, {
								checksum,
								storageEtag,
								storageVersionId,
								finalizedAt,
							});
							if (!persisted) return withPhase({ outboxCommitted });
						}
						recordStage("prepared");
						moderationStarted = true;
						if (claim.processingDeadlineExpired) {
							outboxCommitted = await failMediaVerification(
								database,
								claim,
								"MODERATION_TIMEOUT",
								"ERROR",
								checksum,
							);
							return withPhase({ outboxCommitted });
						}
						// Poll/recover an uncertain detector submission without sending another paid inference.
						if (
							claim.mimeType.startsWith("image/") &&
							claim.submissionUncertain &&
							!claim.providerTaskId
						) {
							outboxCommitted = await failMediaVerification(
								database,
								claim,
								"MODERATION_SUBMISSION_UNCERTAIN",
								"ERROR",
								checksum,
							);
							return withPhase({ outboxCommitted });
						}
						let decision: ModerationDecision;
						const asyncImage =
							claim.mimeType.startsWith("image/") &&
							(verificationOptions.queryOnly === true ||
								typeof safety.submitImage === "function") &&
							typeof safety.retrieveImage === "function";
						if (claim.mimeType.startsWith("image/") && !asyncImage && !earlyReview) {
							if (!(await verificationPhaseMayCallProvider(claim, database)))
								return withPhase({ outboxCommitted: false, phaseOwnershipLost: true });
							detectorRequestInFlight = true;
							decision = await safety.moderateImage({ assetUrl, ruleVersion: claim.ruleVersion });
							detectorRequestInFlight = false;
							recordStage("moderation_result", { decision: decision.decision });
						} else {
							let providerTaskId = claim.providerTaskId;
							let completedDecision: ModerationDecision | undefined = earlyReview
								? (earlyReview.decision ?? {
										decision: "REVIEW",
										reasonCode: "IMAGE_PROCESSING",
										ruleVersion: claim.ruleVersion,
										retryAfterMs: Math.max(1_000, earlyReview.nextQueryAt - Date.now()),
									})
								: undefined;
							let submittedPending = false;
							let submissionRetryAfterMs: number | undefined;
							if (!providerTaskId) {
								if (verificationOptions.queryOnly)
									throw new Error("MODERATION_QUERY_ONLY_IDENTITY_MISSING");
								const submissionToken = await beginMediaVerificationSubmission(database, claim);
								if (!submissionToken)
									return withPhase({ outboxCommitted, phaseOwnershipLost: true });
								recordStage("submission_recorded");
								const callbackUrl =
									asyncImage && claim.provider === "seeapi"
										? imageModerationCallbackUrl(
												{ assetId: claim.assetId, generation: claim.generation, submissionToken },
												environment,
											)
										: undefined;
								detectorRequestInFlight = true;
								const submitted = await (
									asyncImage ? safety.submitImage!.bind(safety) : safety.submitVideo.bind(safety)
								)({
									assetUrl,
									ruleVersion: claim.ruleVersion,
									idempotencyKey: submissionToken,
									...(asyncImage && claim.provider === "seeapi" ? { callbackUrl } : {}),
								});
								detectorRequestInFlight = false;
								recordStage("moderation_submitted");
								await options.afterVideoSubmission?.(submitted);
								if (submitted.idempotency.key !== submissionToken) {
									outboxCommitted = await failUncertainMediaVerification(
										database,
										claim,
										"VIDEO_SUBMISSION_IDEMPOTENCY_MISMATCH",
										checksum,
										submitted.moderationTaskId,
									);
									return withPhase({ outboxCommitted });
								}
								providerTaskId = submitted.moderationTaskId;
								submissionRetryAfterMs = submitted.retryAfterMs;
								if (asyncImage) acceptedImageTaskId = providerTaskId;
								const binding = await bindMediaVerificationProviderTask(
									database,
									claim,
									providerTaskId,
									submissionToken,
								);
								if (binding === "LOST") {
									outboxCommitted = await failUncertainMediaVerification(
										database,
										claim,
										"VIDEO_SUBMISSION_RESULT_NOT_BOUND",
										checksum,
										providerTaskId,
									);
									return withPhase({ outboxCommitted });
								}
								if (binding === "BOUND_LEASE_EXPIRED") {
									return withPhase({ outboxCommitted, phaseOwnershipLost: true });
								}
								// An authenticated POST can already contain the complete verdict. Only
								// consume it after binding that exact task under the existing lease.
								if (asyncImage && submitted.completedDecision) {
									const verdict = submitted.completedDecision;
									completedDecision =
										verdict.ruleVersion === claim.ruleVersion &&
										(claim.provider !== "seeapi" ||
											(verdict.evidence?.seeapi?.taskId === providerTaskId &&
												verdict.evidence.requestId === providerTaskId))
											? verdict
											: {
													decision: "ERROR",
													reasonCode: "MODERATION_INVALID_RESPONSE",
													ruleVersion: claim.ruleVersion,
												};
								} else if (
									asyncImage &&
									claim.provider === "seeapi" &&
									callbackUrl &&
									submitted.ruleVersion === claim.ruleVersion &&
									(submitted.nonterminalState === "queued" ||
										submitted.nonterminalState === "processing")
								) {
									// The authenticated POST already proves PENDING. Persist it and
									// release this lease so an early callback can wake the same task.
									// Without callbacks/this explicit opt-in, retain immediate retrieval.
									submittedPending = true;
								}
							}
							if (completedDecision) {
								decision = completedDecision;
							} else if (submittedPending) {
								decision = {
									decision: "REVIEW",
									reasonCode: "IMAGE_PROCESSING",
									ruleVersion: claim.ruleVersion,
									...(submissionRetryAfterMs !== undefined
										? { retryAfterMs: submissionRetryAfterMs }
										: {}),
								};
							} else {
								const retrieval = {
									moderationTaskId: providerTaskId,
									ruleVersion: claim.ruleVersion,
								};
								if (!(await verificationPhaseMayCallProvider(claim, database)))
									return withPhase({ outboxCommitted: false, phaseOwnershipLost: true });
								recordStage("retrieval_prepared", {
									nextAllowedQueryAt: claim.nextAllowedQueryAt?.getTime() ?? null,
									queryStartedAt: Date.now(),
									allowedQueryToStartMs: claim.nextAllowedQueryAt
										? Math.max(0, Date.now() - claim.nextAllowedQueryAt.getTime())
										: null,
								});
								detectorRequestInFlight = true;
								decision = asyncImage
									? await safety.retrieveImage!({ ...retrieval, assetUrl })
									: await safety.retrieveVideo(retrieval);
								detectorRequestInFlight = false;
							}
							recordStage("moderation_result", {
								decision: decision.decision,
								source: completedDecision || submittedPending ? "submission" : "retrieval",
							});
							if (
								decision.decision === "REVIEW" &&
								["VIDEO_PROCESSING", "IMAGE_PROCESSING"].includes(decision.reasonCode)
							) {
								// The task binding is already durable. Keep this short normal review in
								// its existing lease; only long-running work needs PENDING/reclaim.
								const continuous = options.continuousOutputReview;
								if (
									continuous &&
									!earlyReview &&
									providerOriginal &&
									claim.kind === "OUTPUT" &&
									claim.provider === "seeapi"
								) {
									const queries = Math.min(15, Math.max(1, continuous.maximumQueries ?? 15));
									const shortPollDeadline =
										Date.now() + MEDIA_VERIFICATION_RETRY_POLICY.continuousImageProcessingWindowMs;
									for (
										let query = 0;
										query < queries &&
										decision.decision === "REVIEW" &&
										decision.reasonCode === "IMAGE_PROCESSING";
										query++
									) {
										const waitMs = Math.max(
											MEDIA_VERIFICATION_RETRY_POLICY.continuousImageProcessingPollMs,
											decision.retryAfterMs ?? 0,
										);
										if (
											Date.now() + waitMs > shortPollDeadline ||
											Date.now() + waitMs + 10_000 >=
												Math.min(
													claim.deadlineAt.getTime(),
													claim.startedAt.getTime() + MEDIA_VERIFICATION_RETRY_POLICY.leaseMs,
												)
										)
											break;
										await continuous.wait(waitMs);
										if (Date.now() > shortPollDeadline) break;
										if (!(await verificationPhaseMayCallProvider(claim, database)))
											return withPhase({ outboxCommitted: false, phaseOwnershipLost: true });
										detectorRequestInFlight = true;
										decision = await safety.retrieveImage!({
											moderationTaskId: providerTaskId,
											ruleVersion: claim.ruleVersion,
											assetUrl,
										});
										detectorRequestInFlight = false;
										recordStage("continuous_moderation_result", {
											decision: decision.decision,
											query: query + 1,
										});
									}
								}
							}
							if (
								decision.decision === "REVIEW" &&
								["VIDEO_PROCESSING", "IMAGE_PROCESSING"].includes(decision.reasonCode)
							) {
								const pending = await recordMediaVerificationWaitOrFailure(
									database,
									claim,
									decision.reasonCode,
									"PENDING",
									checksum,
									decision,
								);
								recordStage("pending_committed");
								return withPhase(pending);
							}
						}
						if (decision.decision === "ERROR") {
							const failure = await recordMediaVerificationWaitOrFailure(
								database,
								claim,
								decision.reasonCode,
								"ERROR",
								checksum,
								decision,
							);
							return withPhase(failure);
						}
						// Direct results are already published by submitImageResult or pollImageResult.
						const completed = await completeMediaVerification(database, claim, recordStage, {
							...decision,
							...(earlyReview ? { imageResult: earlyReview } : {}),
							detectorCompleted: true,
							checksum,
							storageEtag,
							storageVersionId,
							finalizedAt,
						});
						recordStage("verdict_transaction_completed", { decision: decision.decision });
						return withPhase(completed);
					} catch (error) {
						options.onVerificationError?.(error);
						if (isDeterministicLegacyInspectionFailure(error)) {
							const inspected = await completeMediaVerification(database, claim, recordStage, {
								decision: "REJECT",
								reasonCode: "UPLOAD_INSPECTION_FAILED",
								ruleVersion: claim.ruleVersion,
								checksum,
								storageEtag,
								storageVersionId,
								finalizedAt,
							});
							return withPhase(inspected);
						}
						if (detectorRequestInFlight && claim.mimeType.startsWith("image/")) {
							const message = moderationServiceErrorCode(error);
							const state = await database.mediaAsset.findUnique({
								where: { verificationEngine: "legacy", id: claim.assetId },
								select: { verificationSubmissionUncertain: true, verificationProviderTaskId: true },
							});
							outboxCommitted = await failMediaVerification(
								database,
								claim,
								["MODERATION_CONFIGURATION_ERROR", "MODERATION_INVALID_INPUT"].includes(message)
									? message
									: state?.verificationSubmissionUncertain && !state.verificationProviderTaskId
										? "MODERATION_SUBMISSION_UNCERTAIN"
										: isRetryableModerationError(message)
											? message
											: "MODERATION_UNAVAILABLE",
								"ERROR",
								checksum,
							);
							return withPhase({ outboxCommitted });
						}
						// Persistence failures are not detector outages and cannot consume the permission budget.
						if (moderationStarted && claim.mimeType.startsWith("image/")) {
							const { errorCode } = executionFailureEvidence(error);
							if (
								claim.provider === "seeapi" &&
								acceptedImageTaskId &&
								[
									"P1001",
									"P1002",
									"P1017",
									"P2028",
									"P2034",
									"40001",
									"40P01",
									"55P03",
									"57014",
									"ECONNRESET",
									"ETIMEDOUT",
								].includes(errorCode)
							) {
								const recovered = await recoverImageVerificationPersistence(
									{
										...claim,
										providerTaskId: acceptedImageTaskId,
									},
									database,
								);
								recordStage("persistence_recovery", { errorCode, recovered });
								if (recovered) return withPhase({ outboxCommitted: true, queryOnly: true });
							}
							throw error;
						}
						outboxCommitted = await failMediaVerificationFromError(
							database,
							claim,
							verificationErrorCode(error),
							checksum,
						);
					} finally {
						recordStage("attempt_finished");
					}
					return withPhase({ outboxCommitted });
				},
			);
		},
	};
}

async function resolveJobsWaitingForMediaVerification(
	tx: MediaMutation,
	input: {
		assetId: string;
		verificationGeneration: number;
		approved: boolean;
		failureCode?: string;
		outputReady?: {
			ownerType: "USER" | "ORGANIZATION";
			ownerId: string;
			notifications: MediaJobNotification[];
		};
		deferOutputFinalization?: boolean;
		continuationEvents?: Array<{ id: string; availableAt: Date }>;
	},
): Promise<boolean> {
	let outboxCommitted = false;
	const enqueue = async (intent: Parameters<typeof enqueueImageContinuation>[1]) => {
		if (await enqueueImageContinuation(tx, intent, input.continuationEvents))
			outboxCommitted = true;
	};
	const jobs = await readVerificationJobs(input.assetId, input.outputReady, tx);
	for (const job of jobs) {
		if (job.role === "OUTPUT" && input.outputReady) {
			input.outputReady.notifications.push(
				await recordMediaJobNotification(tx, {
					jobId: job.id,
					revision: `asset:${input.assetId}:g${input.verificationGeneration}:ready`,
				}),
			);
			outboxCommitted = true;
		}
		if (
			job.unusedEventId &&
			job.unusedEventAvailableAt &&
			(job.role === "OUTPUT" || input.approved)
		) {
			input.continuationEvents?.push({
				id: job.unusedEventId,
				availableAt: job.unusedEventAvailableAt,
			});
			outboxCommitted = true;
			continue;
		}
		if (job.role === "OUTPUT") {
			if (job.status !== "FINALIZING") continue;
			if (
				job.settlementId &&
				job.settlementAvailableAt &&
				(job.settlementStatus === "PENDING" || job.settlementStatus === "LEASED")
			)
				input.continuationEvents?.push({
					id: job.settlementId,
					availableAt: job.settlementAvailableAt,
				});
			if (!job.settlementId) {
				if (
					input.approved &&
					!input.deferOutputFinalization &&
					getCatalogEntry(job.productKey as ProductModelKey)?.mediaKind === "image" &&
					(await completePersistedImageFinalizationInTransaction(
						{
							job: job,
							verification: {
								provider: imageModerationProviderForEnvironment(process.env),
								ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
								policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
								now: new Date(),
							},
							settlementEvents: input.continuationEvents,
						},
						tx,
					))
				) {
					outboxCommitted = true;
					continue;
				}
				// Async moderation can finish before the finalization retry is due.
				// Incomplete or historical outputs still need the full heavy scan.
				const dedupeKey = `generation-finalize-after-output-verification:${job.id}:${input.assetId}:g${input.verificationGeneration}`;
				await enqueue({
					eventType: "GENERATION_FINALIZE_RETRY",
					dedupeKey,
					jobId: job.id,
					version: job.version,
				});
				continue;
			}
			await enqueue({
				eventType: "GENERATION_SETTLE",
				dedupeKey: `generation-settle-after-output-verification:${job.id}:${input.assetId}:g${input.verificationGeneration}`,
				jobId: job.id,
				version: job.version,
			});
			continue;
		}
		if (input.approved) {
			await enqueue({
				eventType: "GENERATION_DISPATCH",
				dedupeKey: `generation-dispatch-after-verification:${job.id}:${input.assetId}:g${input.verificationGeneration}`,
				jobId: job.id,
				version: job.version,
			});
			continue;
		}
		if (!(await stopJobForRejectedInput(tx, job, job.unusedEventId, input.failureCode))) continue;
		await enqueue({
			eventType: "GENERATION_SETTLE",
			dedupeKey: `generation-settle-after-input-verification:${job.id}:${input.assetId}:g${input.verificationGeneration}`,
			jobId: job.id,
			version: job.version + 1,
		});
	}
	return outboxCommitted;
}

async function renewVerificationPolicy(
	tx: Prisma.TransactionClient,
	asset: MediaVerificationClaimAsset,
	now: Date,
) {
	const generation = Math.max(asset.verificationGeneration + 1, 1);
	const renewed = await tx.mediaAsset.update({
		select: MEDIA_VERIFICATION_CLAIM_SELECT,
		where: { verificationEngine: "legacy", id: asset.id },
		data: {
			status: "VERIFYING",
			verificationGeneration: generation,
			verificationAttemptCount: 0,
			verificationProvider: null,
			verificationRuleVersion: null,
			verificationPolicyVersion: null,
			verificationProviderTaskId: null,
			verificationLeaseToken: null,
			verificationLeasedUntil: null,
			verificationNextAttemptAt: null,
			verificationDeadlineAt: new Date(
				now.getTime() +
					(asset.mimeType.startsWith("image/")
						? MEDIA_VERIFICATION_RETRY_POLICY.imageDeadlineMs
						: MEDIA_VERIFICATION_RETRY_POLICY.deadlineMs),
			),
			verificationExhaustedAt: null,
			verificationValidUntil: null,
			verificationSubmissionToken: null,
			verificationCallbackReceivedAt: null,
			verificationSubmissionUncertain: false,
			verificationSubmittedAt: null,
			verificationLastErrorCode: null,
		},
	});
	if (asset.status === "READY") {
		await tx.auditLog.create({
			data: {
				action: "MEDIA_ASSET_STALE_REVERIFICATION_STARTED",
				targetType: "MEDIA_ASSET",
				targetId: asset.id,
				before: { status: asset.status, generation: asset.verificationGeneration },
				after: { status: "VERIFYING", generation },
				metadata: { source: "verification-recovery" },
			},
		});
	}
	return renewed;
}

async function claimMediaVerification(
	database: PrismaClient,
	input: {
		assetId: string;
		provider: string;
		ruleVersion: string;
		policyVersion: string;
		queryOnly?: boolean;
		imageRetrievalSupported?: boolean;
		workflowId?: string;
		phaseOwner?: ImagePhaseOwner;
	},
): Promise<{
	claim: MediaVerificationClaim | null;
	outboxCommitted: boolean;
	phaseOwner?: ImagePhaseOwner;
	phaseOwnershipLost?: true;
}> {
	let outboxCommitted = false;
	let phaseOwner: ImagePhaseOwner | undefined;
	let phaseOwnershipLost: true | undefined;
	const claim = await runMediaMutation<MediaVerificationClaim | null>(
		database,
		async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${input.assetId}`}, 0))`;
			// The same locked snapshot covers first submission and later queries.
			// Ownership is decided separately with the locked lease and fresh DB time;
			// identity changes below invalidate these generation-specific facts.
			const queryProjection = await readMediaVerificationQueryProjection(input.assetId, tx);
			if (!queryProjection) return null;
			let asset = queryProjection.asset;
			let priorFailures: number | undefined = queryProjection.failureCount;
			phaseOwner = queryProjection.phaseOwner;
			if (
				(phaseOwner && phaseOwner.workflowId !== input.workflowId) ||
				(input.phaseOwner &&
					(!phaseOwner ||
						!sameImagePhaseOwner(phaseOwner, input.phaseOwner) ||
						(asset.verificationProvider && asset.verificationProvider !== input.provider) ||
						(asset.verificationRuleVersion &&
							asset.verificationRuleVersion !== input.ruleVersion) ||
						(asset.verificationPolicyVersion &&
							asset.verificationPolicyVersion !== input.policyVersion)))
			) {
				phaseOwnershipLost = true;
				return null;
			}
			// A result-only execution may never reset an old identity or claim a new
			// paid submission after its callback became stale. Recheck inside the lease lock.
			if (
				input.queryOnly &&
				(asset.status !== "VERIFYING" ||
					!asset.mimeType.startsWith("image/") ||
					!asset.verificationProviderTaskId ||
					asset.verificationSubmissionUncertain ||
					asset.verificationGeneration < 1 ||
					asset.verificationProvider !== input.provider ||
					asset.verificationRuleVersion !== input.ruleVersion ||
					asset.verificationPolicyVersion !== input.policyVersion ||
					!input.imageRetrievalSupported)
			)
				return null;
			if (asset.deletedAt !== null || asset.status === "DELETED") return null;
			if (asset.kind === "INPUT" && queryProjection.hasAccountInputCopy) {
				requireMediaModels(tx);
				const copy = await reconcileAccountInputCopyTargetInTransaction({ assetId: asset.id }, tx);
				if (copy.terminal) {
					outboxCommitted = true;
					return null;
				}
			}
			// Retired provider attempts never become a fresh paid SeeAPI submission.
			// Preserve completed evidence as written; unfinished attempts stay held for review.
			if (asset.verificationProvider?.split("+").includes("sightengine")) {
				if (asset.status === "VERIFYING") {
					requireMediaModels(tx);
					await tx.mediaAsset.updateMany({
						where: { verificationEngine: "legacy", id: asset.id, status: "VERIFYING" },
						data: {
							verificationLastErrorCode: "MODERATION_PROVIDER_RETIRED",
							verificationLeaseToken: null,
							verificationLeasedUntil: null,
							verificationNextAttemptAt: null,
						},
					});
				}
				return null;
			}
			// Transfer recovery owns incomplete outputs. Moderation must not consume its
			// retry budget or terminalize a placeholder while storage still owns it.
			if (
				asset.kind === "OUTPUT" &&
				!isProviderOriginalKey(asset.objectKey) &&
				(asset.outputTransferToken || !asset.finalizedAt || !asset.checksum || asset.byteSize <= 0n)
			) {
				return null;
			}
			const now = new Date();
			if (
				isTemporaryReferenceObjectKey(asset.objectKey) &&
				(!asset.deleteAfter || asset.deleteAfter <= now)
			) {
				requireMediaModels(tx);
				// Preserve historical approvals/rejections when a late wake-up sees expiry.
				await tx.mediaAsset.updateMany({
					where: { verificationEngine: "legacy", id: asset.id, status: "VERIFYING" },
					data: {
						status: "VERIFICATION_FAILED",
						verificationLastErrorCode: "TEMPORARY_REFERENCE_EXPIRED",
						verificationNextAttemptAt: null,
						verificationLeaseToken: null,
						verificationLeasedUntil: null,
					},
				});
				outboxCommitted = await resolveJobsWaitingForMediaVerification(tx, {
					assetId: asset.id,
					verificationGeneration: asset.verificationGeneration,
					approved: false,
					failureCode: "TEMPORARY_REFERENCE_EXPIRED",
				});
				return null;
			}
			if (
				asset.status === "READY" &&
				asset.deletedAt === null &&
				(asset.verificationPolicyVersion !== input.policyVersion ||
					asset.verificationValidUntil?.toISOString() !== IMAGE_APPROVAL_NO_TIME_EXPIRY)
			) {
				requireMediaModels(tx);
				const evidence = await tx.assetModerationResult.findFirst({
					where: { assetId: asset.id },
					orderBy: [
						{ verificationGeneration: "desc" },
						{ attemptNumber: "desc" },
						{ createdAt: "desc" },
						{ id: "desc" },
					],
				});
				if (evidence && canReuseApprovedImageEvidence(asset, evidence, input)) {
					const generation = asset.verificationGeneration + 1;
					const validUntil = new Date(IMAGE_APPROVAL_NO_TIME_EXPIRY);
					await appendVerificationEvidence(tx, {
						assetId: asset.id,
						assetChecksum: asset.checksum,
						verificationGeneration: generation,
						attemptNumber: 1,
						evidenceKind: asset.kind,
						provider: input.provider,
						providerTaskId: asset.verificationProviderTaskId,
						ruleVersion: input.ruleVersion,
						policyVersion: input.policyVersion,
						status: "APPROVED",
						reasonCode: "CONTENT_AND_RULE_UNCHANGED",
						validUntil,
						rawEnvelope: {
							decision: "ALLOW",
							reusedEvidenceId: evidence.id,
							sourceRuleVersion: evidence.ruleVersion,
							sourcePolicyVersion: evidence.policyVersion,
						},
					});
					await tx.mediaAsset.update({
						where: { verificationEngine: "legacy", id: asset.id },
						data: {
							verificationGeneration: generation,
							verificationAttemptCount: 1,
							verificationPolicyVersion: input.policyVersion,
							verificationValidUntil: validUntil,
							verificationNextAttemptAt: null,
							verificationDeadlineAt: null,
						},
					});
					await tx.auditLog.create({
						data: {
							action: "MEDIA_ASSET_APPROVAL_REUSED",
							targetType: "MEDIA_ASSET",
							targetId: asset.id,
							before: {
								generation: asset.verificationGeneration,
								policyVersion: asset.verificationPolicyVersion,
							},
							after: { generation, policyVersion: input.policyVersion },
							metadata: { sourceEvidenceId: evidence.id, reason: "CONTENT_AND_RULE_UNCHANGED" },
						},
					});
					outboxCommitted = await resolveJobsWaitingForMediaVerification(tx, {
						assetId: asset.id,
						verificationGeneration: generation,
						approved: true,
					});
					return null;
				}
			}
			const isStaleReady =
				asset.status === "READY" &&
				asset.deletedAt === null &&
				(!asset.verificationValidUntil ||
					asset.verificationValidUntil <= now ||
					asset.verificationProvider !== input.provider ||
					asset.verificationRuleVersion !== input.ruleVersion ||
					asset.verificationPolicyVersion !== input.policyVersion);
			if (isStaleReady) {
				asset = await renewVerificationPolicy(mediaModels(tx), asset, now);
				priorFailures = undefined;
			}
			if (asset.status !== "VERIFYING" || asset.deletedAt !== null) return null;
			if (asset.verificationLeasedUntil && asset.verificationLeasedUntil > now) return null;

			if (
				!asset.mimeType.startsWith("image/") &&
				asset.verificationSubmissionUncertain &&
				!asset.verificationProviderTaskId
			) {
				requireMediaModels(tx);
				const attemptNumber = Math.max(asset.verificationAttemptCount, 1);
				await appendVerificationEvidence(tx, {
					assetId: asset.id,
					assetChecksum: asset.checksum,
					verificationGeneration: Math.max(asset.verificationGeneration, 1),
					attemptNumber,
					evidenceKind: asset.kind,
					provider: asset.verificationProvider ?? input.provider,
					providerTaskId: null,
					ruleVersion: asset.verificationRuleVersion ?? input.ruleVersion,
					policyVersion: asset.verificationPolicyVersion ?? input.policyVersion,
					status: "ERROR",
					reasonCode: "VIDEO_SUBMISSION_UNCERTAIN_REQUIRES_REVIEW",
					rawEnvelope: { decision: "ERROR", submissionUncertain: true },
				});
				await tx.mediaAsset.update({
					where: { verificationEngine: "legacy", id: asset.id },
					data: {
						status: "VERIFICATION_FAILED",
						verificationAttemptCount: attemptNumber,
						verificationLeaseToken: null,
						verificationLeasedUntil: null,
						verificationNextAttemptAt: null,
						verificationExhaustedAt: now,
						verificationLastErrorCode: "VIDEO_SUBMISSION_UNCERTAIN_REQUIRES_REVIEW",
					},
				});
				outboxCommitted = await resolveJobsWaitingForMediaVerification(tx, {
					assetId: asset.id,
					verificationGeneration: Math.max(asset.verificationGeneration, 1),
					approved: false,
					failureCode: "ASSET_VERIFICATION_SUBMISSION_UNCERTAIN",
				});
				return null;
			}

			if (asset.verificationLeaseToken) {
				requireMediaModels(tx);
				const attemptNumber = Math.max(asset.verificationAttemptCount, 1);
				await appendVerificationEvidence(tx, {
					assetId: asset.id,
					assetChecksum: asset.checksum,
					verificationGeneration: Math.max(asset.verificationGeneration, 1),
					attemptNumber,
					evidenceKind: asset.kind,
					provider: asset.verificationProvider ?? input.provider,
					providerTaskId: asset.verificationProviderTaskId,
					ruleVersion: asset.verificationRuleVersion ?? input.ruleVersion,
					policyVersion: asset.verificationPolicyVersion ?? input.policyVersion,
					status: "ERROR",
					reasonCode: "VERIFICATION_LEASE_EXPIRED",
					rawEnvelope: { decision: "ERROR", leaseExpired: true },
				});
				asset = await tx.mediaAsset.update({
					select: MEDIA_VERIFICATION_CLAIM_SELECT,
					where: { verificationEngine: "legacy", id: asset.id },
					data: {
						verificationAttemptCount: attemptNumber,
						verificationLeaseToken: null,
						verificationLeasedUntil: null,
						verificationLastErrorCode: "VERIFICATION_LEASE_EXPIRED",
					},
				});
				// The transaction appended ERROR evidence; its earlier count is obsolete.
				priorFailures = undefined;
			}
			if (asset.verificationNextAttemptAt && asset.verificationNextAttemptAt > now) return null;

			if (
				(asset.verificationProvider && asset.verificationProvider !== input.provider) ||
				(asset.verificationRuleVersion && asset.verificationRuleVersion !== input.ruleVersion) ||
				(asset.verificationPolicyVersion && asset.verificationPolicyVersion !== input.policyVersion)
			) {
				asset = await renewVerificationPolicy(mediaModels(tx), asset, now);
				priorFailures = undefined;
			}

			const deadlineAt =
				asset.verificationDeadlineAt ??
				new Date(
					now.getTime() +
						(asset.mimeType.startsWith("image/")
							? MEDIA_VERIFICATION_RETRY_POLICY.imageDeadlineMs
							: MEDIA_VERIFICATION_RETRY_POLICY.deadlineMs),
				);
			const processingDeadlineExpired =
				asset.mimeType.startsWith("image/") &&
				asset.verificationLastErrorCode === "IMAGE_PROCESSING" &&
				asset.verificationAttemptCount >= 3 &&
				deadlineAt <= now;
			const boundedImageRecovery =
				asset.mimeType.startsWith("image/") &&
				(asset.verificationLastErrorCode === "IMAGE_PROCESSING" ||
					isRetryableModerationError(asset.verificationLastErrorCode ?? "") ||
					// A verdict transaction can roll back after retrieval. The expired
					// lease is not a detector rejection: recover only its existing task.
					// The failure budget below and temporary-reference deadline still apply.
					(asset.verificationLastErrorCode === "VERIFICATION_LEASE_EXPIRED" &&
						Boolean(asset.verificationProviderTaskId) &&
						!asset.verificationSubmissionUncertain &&
						input.imageRetrievalSupported === true));
			if (
				deadlineAt <= now &&
				(!boundedImageRecovery || isTemporaryReferenceObjectKey(asset.objectKey))
			) {
				requireMediaModels(tx);
				const attemptNumber = asset.verificationAttemptCount + 1;
				await appendVerificationEvidence(tx, {
					assetId: asset.id,
					assetChecksum: asset.checksum,
					verificationGeneration: Math.max(asset.verificationGeneration, 1),
					attemptNumber,
					evidenceKind: asset.kind,
					provider: asset.verificationProvider ?? input.provider,
					providerTaskId: asset.verificationProviderTaskId,
					ruleVersion: asset.verificationRuleVersion ?? input.ruleVersion,
					policyVersion: asset.verificationPolicyVersion ?? input.policyVersion,
					status: "ERROR",
					reasonCode: "VERIFICATION_DEADLINE_EXCEEDED",
					rawEnvelope: { decision: "ERROR", deadlineExceeded: true },
				});
				await tx.mediaAsset.update({
					where: { verificationEngine: "legacy", id: asset.id },
					data: {
						status: "VERIFICATION_FAILED",
						verificationAttemptCount: attemptNumber,
						verificationLeaseToken: null,
						verificationLeasedUntil: null,
						verificationNextAttemptAt: null,
						verificationDeadlineAt: deadlineAt,
						verificationExhaustedAt: now,
						verificationLastErrorCode: "VERIFICATION_DEADLINE_EXCEEDED",
					},
				});
				outboxCommitted = await resolveJobsWaitingForMediaVerification(tx, {
					assetId: asset.id,
					verificationGeneration: Math.max(asset.verificationGeneration, 1),
					approved: false,
					failureCode: "ASSET_VERIFICATION_DEADLINE_EXCEEDED",
				});
				if (asset.kind === "INPUT")
					outboxCommitted =
						(await reconcileAccountInputCopyTargetInTransaction({ assetId: asset.id }, tx))
							.terminal || outboxCommitted;
				return null;
			}

			if (priorFailures === undefined) {
				requireMediaModels(tx);
				priorFailures = await tx.assetModerationResult.count({
					where: {
						assetId: asset.id,
						verificationGeneration: Math.max(asset.verificationGeneration, 1),
						status: "ERROR",
					},
				});
			}
			const failureCount = priorFailures;
			if (failureCount >= MEDIA_VERIFICATION_RETRY_POLICY.maxTransientFailures) {
				requireMediaModels(tx);
				await tx.mediaAsset.update({
					where: { verificationEngine: "legacy", id: asset.id },
					data: {
						status: "VERIFICATION_FAILED",
						verificationLeaseToken: null,
						verificationLeasedUntil: null,
						verificationNextAttemptAt: null,
						verificationDeadlineAt: deadlineAt,
						verificationExhaustedAt: now,
						verificationLastErrorCode:
							asset.verificationLastErrorCode ?? "VERIFICATION_FAILURE_BUDGET_EXHAUSTED",
					},
				});
				outboxCommitted = await resolveJobsWaitingForMediaVerification(tx, {
					assetId: asset.id,
					verificationGeneration: Math.max(asset.verificationGeneration, 1),
					approved: false,
					failureCode: "ASSET_VERIFICATION_FAILED",
				});
				if (asset.kind === "INPUT")
					outboxCommitted =
						(await reconcileAccountInputCopyTargetInTransaction({ assetId: asset.id }, tx))
							.terminal || outboxCommitted;
				return null;
			}
			const generation = Math.max(asset.verificationGeneration, 1);
			const attemptNumber = asset.verificationAttemptCount + 1;
			const nextAllowedQueryAt = asset.verificationNextAttemptAt;
			if (input.workflowId) {
				const ownership = await claimImagePhaseOwnerInTransaction(
					{
						phase: { kind: "verification", assetId: asset.id, generation },
						workflowId: input.workflowId,
						expectedOwner: input.phaseOwner,
						businessLeasedUntil: asset.verificationLeasedUntil,
					},
					tx,
				);
				phaseOwner = ownership.phaseOwner;
				if (!ownership.owned) {
					phaseOwnershipLost = true;
					return null;
				}
			}
			const leaseToken = crypto.randomUUID();
			const claimed = await leaseVerificationAttempt(tx, asset, {
				provider: input.provider,
				ruleVersion: input.ruleVersion,
				policyVersion: input.policyVersion,
				leaseToken,
				leasedUntil: new Date(now.getTime() + MEDIA_VERIFICATION_RETRY_POLICY.leaseMs),
				deadlineAt,
			});
			return {
				processingDeadlineExpired,
				...(phaseOwner ? { phaseOwner } : {}),
				nextAllowedQueryAt,
				startedAt: now,
				assetId: claimed.id,
				objectKey: claimed.objectKey,
				mimeType: claimed.mimeType,
				byteSize: claimed.byteSize,
				kind: claimed.kind,
				retentionClass: claimed.retentionClass,
				sealedImage: claimed.sealedImage,
				checksum: claimed.checksum,
				storageEtag: claimed.storageEtag,
				storageVersionId: claimed.storageVersionId,
				finalizedAt: claimed.finalizedAt,
				generation,
				attemptNumber,
				provider: input.provider,
				ruleVersion: input.ruleVersion,
				policyVersion: input.policyVersion,
				providerTaskId: claimed.verificationProviderTaskId,
				deadlineAt,
				submissionToken: claimed.verificationSubmissionToken,
				submissionUncertain: claimed.verificationSubmissionUncertain,
				callbackReceivedAt: claimed.verificationCallbackReceivedAt,
				leaseToken,
			};
		},
		"default",
	);
	return {
		claim,
		outboxCommitted,
		...(phaseOwner ? { phaseOwner } : {}),
		...(phaseOwnershipLost ? { phaseOwnershipLost } : {}),
	};
}

async function verificationPhaseIsCurrent(
	claim: MediaVerificationClaim,
	tx: MediaMutation,
): Promise<boolean> {
	const phase = {
		kind: "verification" as const,
		assetId: claim.assetId,
		generation: claim.generation,
	};
	return claim.phaseOwner
		? isImagePhaseOwnerCurrent(phase, claim.phaseOwner, tx)
		: !(await getImagePhaseOwner(phase, tx));
}

async function verificationPhaseMayCallProvider(
	claim: MediaVerificationClaim,
	tx: MediaMutation,
): Promise<boolean> {
	const [result] = await getSnapshotReader(tx).$queryRaw<Array<{ current: boolean }>>`
	 SELECT EXISTS (SELECT 1 FROM "media_asset" asset
	 LEFT JOIN "media_workflow_phase_owner" owner ON owner."phaseKind" = 'verification'
	  AND owner."subjectId" = asset."id" AND owner."generation" = asset."verificationGeneration" AND owner."leasedUntil" > clock_timestamp()
	 WHERE asset."id" = ${claim.assetId} AND asset."verificationEngine" = 'legacy'
	  AND asset."status" = 'VERIFYING' AND asset."verificationGeneration" = ${claim.generation}
	  AND asset."verificationLeaseToken" = ${claim.leaseToken} AND asset."verificationLeasedUntil" > clock_timestamp()
	  AND ((${claim.phaseOwner?.phaseKey ?? null}::text IS NULL AND owner."phaseKey" IS NULL)
	   OR (owner."phaseKey" = ${claim.phaseOwner?.phaseKey ?? null} AND owner."workflowId" = ${claim.phaseOwner?.workflowId ?? null}
	    AND owner."epoch" = ${claim.phaseOwner?.epoch ?? null}::int))) AS "current"`;
	return result?.current === true;
}

async function adoptImageResultSubmission(
	database: PrismaClient,
	claim: MediaVerificationClaim,
	receipt: ImageResultReceipt,
): Promise<boolean> {
	const prior = imageResultPriorReview(receipt);
	return runMediaMutation(
		database,
		async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${claim.assetId}`}, 0))`;
			const changed = await tx.$executeRaw`
			UPDATE "media_asset" AS asset SET
			 "verificationProviderTaskId"=${receipt.submission.moderationTaskId},
			 "verificationSubmissionToken"=${receipt.submission.idempotency.key},
			 "verificationSubmissionUncertain"=FALSE,
			 "verificationSubmittedAt"=COALESCE("verificationSubmittedAt",clock_timestamp()),
			 "updatedAt"=clock_timestamp()
			WHERE asset."id"=${claim.assetId} AND asset."verificationEngine"='legacy'
			 AND asset."status"='VERIFYING' AND asset."deletedAt" IS NULL AND asset."verificationGeneration"=1
			 AND asset."verificationLeaseToken"=${claim.leaseToken} AND asset."verificationLeasedUntil">clock_timestamp()
			 AND (asset."verificationProviderTaskId" IS NULL OR asset."verificationProviderTaskId"=${receipt.submission.moderationTaskId}
			  OR asset."verificationProviderTaskId"=${prior?.moderationTaskId ?? null})
			 AND (asset."verificationSubmissionToken" IS NULL OR asset."verificationSubmissionToken"=${receipt.submission.idempotency.key}
			  OR asset."verificationSubmissionToken"=${prior?.idempotencyKey ?? null})
			 AND EXISTS (SELECT 1 FROM (SELECT 1) anchor
			  LEFT JOIN "media_workflow_phase_owner" owner ON owner."phaseKind"='verification'
			   AND owner."subjectId"=asset."id" AND owner."generation"=1 AND owner."leasedUntil">clock_timestamp()
			  WHERE ((${claim.phaseOwner?.phaseKey ?? null}::text IS NULL AND owner."phaseKey" IS NULL)
			   OR (owner."phaseKey"=${claim.phaseOwner?.phaseKey ?? null} AND owner."workflowId"=${claim.phaseOwner?.workflowId ?? null}
			    AND owner."epoch"=${claim.phaseOwner?.epoch ?? null}::int)))`;
			return changed === 1;
		},
		"default",
	);
}

async function beginMediaVerificationSubmission(
	database: PrismaClient,
	claim: MediaVerificationClaim,
): Promise<string | null> {
	return runMediaMutation(
		database,
		async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${claim.assetId}`}, 0))`;
			// Keep the lock in its own statement so this update sees changes committed
			// while waiting for it. No provider request starts before this commit.
			const now = new Date();
			const [asset] = await tx.$queryRaw<Array<{ verificationSubmissionToken: string }>>`
			UPDATE "media_asset" AS asset
			SET "verificationSubmissionToken" = COALESCE("verificationSubmissionToken", ${crypto.randomUUID()}),
				"verificationCallbackReceivedAt" = CASE
					WHEN "verificationSubmissionToken" IS NULL THEN NULL
					ELSE "verificationCallbackReceivedAt"
				END,
				"verificationSubmissionUncertain" = TRUE,
				"verificationSubmittedAt" = ${now},
				"updatedAt" = ${now}
			WHERE "verificationEngine" = 'legacy'
				AND "id" = ${claim.assetId}
				AND "status" = 'VERIFYING'
				AND "verificationGeneration" = ${claim.generation}
				AND "verificationLeaseToken" = ${claim.leaseToken}
				AND "verificationLeasedUntil" > ${now}
				AND "verificationProviderTaskId" IS NULL
				AND "verificationSubmissionUncertain" = FALSE
				AND EXISTS (SELECT 1 FROM (SELECT 1) anchor
					LEFT JOIN "media_workflow_phase_owner" owner ON owner."phaseKind" = 'verification'
					 AND owner."subjectId" = asset."id" AND owner."generation" = asset."verificationGeneration"
					 AND owner."leasedUntil" > clock_timestamp()
					WHERE ((${claim.phaseOwner?.phaseKey ?? null}::text IS NULL AND owner."phaseKey" IS NULL)
					 OR (owner."phaseKey" = ${claim.phaseOwner?.phaseKey ?? null}
					  AND owner."workflowId" = ${claim.phaseOwner?.workflowId ?? null}
					  AND owner."epoch" = ${claim.phaseOwner?.epoch ?? null}::int)))
			RETURNING "verificationSubmissionToken"
		`;
			return asset?.verificationSubmissionToken ?? null;
		},
		"default",
	);
}

async function bindMediaVerificationProviderTask(
	database: PrismaClient,
	claim: MediaVerificationClaim,
	providerTaskId: string,
	submissionToken: string,
): Promise<"BOUND_ACTIVE" | "BOUND_LEASE_EXPIRED" | "LOST"> {
	return runMediaMutation(
		database,
		async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${claim.assetId}`}, 0))`;
			// A successful submission must remain recoverable even when its lease
			// expired during the external request; only retrieval requires a live lease.
			const [asset] = await tx.$queryRaw<
				Array<{ verificationLeasedUntil: Date | null; ownerCurrent: boolean }>
			>`
			UPDATE "media_asset" AS asset
			SET "verificationProviderTaskId" = ${providerTaskId},
				"verificationSubmissionUncertain" = FALSE,
				"updatedAt" = ${new Date()}
			WHERE "verificationEngine" = 'legacy'
				AND "id" = ${claim.assetId}
				AND "status" = 'VERIFYING'
				AND "verificationGeneration" = ${claim.generation}
				AND "verificationLeaseToken" = ${claim.leaseToken}
				AND "verificationSubmissionToken" = ${submissionToken}
				AND "verificationSubmissionUncertain" = TRUE
				AND ("verificationProviderTaskId" IS NULL OR "verificationProviderTaskId" = ${providerTaskId})
			RETURNING "verificationLeasedUntil",
				EXISTS (SELECT 1 FROM (SELECT 1) anchor
					LEFT JOIN "media_workflow_phase_owner" owner ON owner."phaseKind" = 'verification'
					 AND owner."subjectId" = asset."id" AND owner."generation" = asset."verificationGeneration"
					 AND owner."leasedUntil" > clock_timestamp()
					WHERE ((${claim.phaseOwner?.phaseKey ?? null}::text IS NULL AND owner."phaseKey" IS NULL)
					 OR (owner."phaseKey" = ${claim.phaseOwner?.phaseKey ?? null}
					  AND owner."workflowId" = ${claim.phaseOwner?.workflowId ?? null}
					  AND owner."epoch" = ${claim.phaseOwner?.epoch ?? null}::int))) AS "ownerCurrent"
		`;
			if (!asset) return "LOST";
			if (!asset.ownerCurrent) return "BOUND_LEASE_EXPIRED";
			return asset.verificationLeasedUntil && asset.verificationLeasedUntil > new Date()
				? "BOUND_ACTIVE"
				: "BOUND_LEASE_EXPIRED";
		},
		"default",
	);
}

async function completeMediaVerification(
	database: PrismaClient,
	claim: MediaVerificationClaim,
	recordStage: VerificationStage,
	input: ModerationDecision & {
		detectorCompleted?: boolean;
		imageResult?: ImageResultReceipt;
		checksum: string | null;
		storageEtag: string | null;
		storageVersionId: string | null;
		finalizedAt: Date | null;
	},
): Promise<OutboxCommitResult> {
	if (!input.checksum || !/^[a-f0-9]{64}$/i.test(input.checksum)) {
		return {
			outboxCommitted: await failMediaVerification(
				database,
				claim,
				"CHECKSUM_UNAVAILABLE",
				"ERROR",
				null,
			),
		};
	}
	if (input.ruleVersion !== claim.ruleVersion) {
		return {
			outboxCommitted: await failMediaVerification(
				database,
				claim,
				"VERIFICATION_RULE_VERSION_MISMATCH",
				"ERROR",
				input.checksum,
			),
		};
	}
	const approvedChecksum = input.checksum;
	const notifications: MediaJobNotification[] = [];
	let committedStatus: "READY" | "QUARANTINED" | null = null;
	let transactionStage = "transaction_start";
	const transactionStartedAt = Date.now();
	const commitVerdict = async (tx: MediaMutation): Promise<OutboxCommitResult> => {
		transactionStage = "verification_lock";
		const promptRejected = await lockAssetAndPromptReviews(claim.assetId, tx);
		transactionStage = "phase_owner";
		if (claim.kind === "OUTPUT") {
			transactionStage = "output_job_lock";
			// Transfer claim/record take the job row before its output asset/binding.
			// Match that order before committing the verdict or repairing positions.
			await tx.$queryRaw`
				SELECT job."id" FROM "generation_job" job
				WHERE job."executionEngine" = 'legacy' AND job."id" IN (
					SELECT binding."jobId" FROM "generation_job_asset" binding
					WHERE binding."assetId" = ${claim.assetId} AND binding."role" = 'OUTPUT'
				)
				ORDER BY job."id" FOR NO KEY UPDATE OF job
			`;
		}
		transactionStage = "verdict_evidence";
		const now = new Date();
		const projection = await readMediaVerificationVerdictProjection(
			{
				purpose: "VERDICT",
				assetId: claim.assetId,
				generation: claim.generation,
				leaseToken: claim.leaseToken,
				now,
				phaseOwner: claim.phaseOwner,
			},
			tx,
		);
		if (projection?.phaseOwnerCurrent === false)
			return { outboxCommitted: false, phaseOwnershipLost: true };
		if (!projection?.asset) return { outboxCommitted: false };
		const { asset, previousReview: previous, failureCount: failures } = projection;
		// Copy targets and their immutable pointer are created in one transaction;
		// existing ordinary assets never acquire a copy pointer later. Reuse only
		// this locked transaction's negative fact; positive/legacy paths still reconcile.
		const needsCopyReconciliation = asset.kind === "INPUT" && projection.hasAccountInputCopy;
		if (
			needsCopyReconciliation &&
			(await reconcileAccountInputCopyTargetInTransaction({ assetId: asset.id }, mediaModels(tx)))
				.terminal
		)
			return { outboxCommitted: true };
		const verdict = promptRejected
			? { ...input, decision: "REJECT" as const, reasonCode: "ADMIN_CONTENT_REJECTED" }
			: input;
		const status =
			verdict.decision === "ALLOW"
				? "APPROVED"
				: verdict.decision === "REJECT"
					? "REJECTED"
					: "REVIEW";
		transactionStage = "moderation_outcome";
		if (asset.mimeType.startsWith("image/") && verdict.detectorCompleted) {
			await recordLockedAssetModerationOutcome(
				{
					targetType: "ASSET",
					targetId: asset.id,
					provider: claim.provider,
					stage: "IMAGE",
					epoch: String(claim.generation),
					failures,
					lastErrorCode:
						verdict.decision === "REVIEW"
							? "CONTENT_REVIEW_REQUIRED"
							: (previous?.lastErrorCode ?? ""),
					startedAt: claim.startedAt,
					lastFailureAt: previous?.lastFailureAt ?? now,
					status:
						verdict.decision === "ALLOW"
							? "APPROVED"
							: verdict.decision === "REVIEW"
								? "BLOCKED"
								: "REJECTED",
					serviceResponded: true,
					detectorCompleted: true,
				},
				previous,
				tx,
			);
		} else if (asset.mimeType.startsWith("image/")) {
			await mediaModels(tx).moderationReview.updateMany({
				where: { targetType: "ASSET", targetId: asset.id, status: "RECHECKING", resolvedBy: null },
				data: { status: "BLOCKED", lastErrorCode: verdict.reasonCode, version: { increment: 1 } },
			});
		}
		const verificationValidUntil =
			verdict.decision === "ALLOW"
				? asset.mimeType.startsWith("image/")
					? new Date(IMAGE_APPROVAL_NO_TIME_EXPIRY)
					: new Date(now.getTime() + MEDIA_VERIFICATION_RETRY_POLICY.evidenceTtlMs)
				: null;
		transactionStage = "evidence_write";
		const verdictWrite = await commitVerificationAttempt(
			tx,
			{
				assetId: asset.id,
				assetChecksum: approvedChecksum,
				verificationGeneration: claim.generation,
				attemptNumber: claim.attemptNumber,
				evidenceKind: asset.kind,
				provider: claim.provider,
				providerTaskId: asset.verificationProviderTaskId,
				ruleVersion: claim.ruleVersion,
				policyVersion: claim.policyVersion,
				status,
				reasonCode: verdict.reasonCode,
				rawEnvelope: {
					decision: verdict.decision,
					...(verdict.evidence ? { evidence: verdict.evidence } : {}),
					...(verdict.imageResult
						? {
								reviewInput: verdict.imageResult.reviewInput,
								reviewedUrl: verdict.imageResult.completion.outputUrl,
								...(verdict.imageResult.priorReview
									? { priorReview: verdict.imageResult.priorReview }
									: {}),
							}
						: {}),
				},
				scores: verdict.evidence?.scores,
				validUntil: verificationValidUntil,
			},
			claim.leaseToken,
			{
				kind: "verdict",
				storageEtag: verdict.storageEtag,
				storageVersionId: verdict.storageVersionId,
				finalizedAt: verdict.finalizedAt ?? new Date(),
			},
		);
		transactionStage = "continuation";
		const copyTerminal =
			needsCopyReconciliation &&
			(await reconcileAccountInputCopyTargetInTransaction({ assetId: asset.id }, mediaModels(tx)))
				.terminal;
		const continuationEvents: Array<{ id: string; availableAt: Date }> = [];
		// A new guest draft requires committed approval. Only the verdict write's
		// absence check is safe here. Signed-in drafts may bind while still pending.
		const jobsCommitted =
			(needsCopyReconciliation || verdictWrite.unboundGuestInput !== true) &&
			(await resolveJobsWaitingForMediaVerification(tx, {
				assetId: asset.id,
				verificationGeneration: claim.generation,
				continuationEvents,
				approved: verdict.decision === "ALLOW",
				// READY must not wait for output-cardinality reconciliation and settlement
				// preparation. The same transaction records their exact durable continuation.
				deferOutputFinalization: asset.kind === "OUTPUT" && isProviderOriginalKey(claim.objectKey),
				...(process.env.MEDIA_JOB_EVENTS_ENABLED === "true" &&
				asset.kind === "OUTPUT" &&
				asset.mimeType.startsWith("image/") &&
				verdict.decision === "ALLOW"
					? { outputReady: { ownerType: asset.ownerType, ownerId: asset.ownerId, notifications } }
					: {}),
				failureCode:
					verdict.decision === "REJECT"
						? "INPUT_REVERIFICATION_REJECTED"
						: "INPUT_REVERIFICATION_REVIEW_REQUIRED",
			}));
		committedStatus = verdict.decision === "ALLOW" ? "READY" : "QUARANTINED";
		const eventIds = [
			...new Set(
				continuationEvents
					.sort(
						(left, right) =>
							left.availableAt.getTime() - right.availableAt.getTime() ||
							left.id.localeCompare(right.id),
					)
					.map(({ id }) => id),
			),
		].slice(0, 100);
		transactionStage = "commit";
		return {
			outboxCommitted: copyTerminal || jobsCommitted,
			...(!copyTerminal
				? {
						verificationCommit: {
							assetId: asset.id,
							generation: claim.generation,
							status: committedStatus,
							eventIds,
						},
					}
				: {}),
		};
	};
	// Match the bounded business-transaction budget instead of Prisma's implicit
	// 5-second default. Keep the existing isolation, locks and atomic continuation;
	// an unknown outcome never authorizes replaying this transaction or a provider call.
	const completed = await (
		(input.decision === "ALLOW" || input.decision === "REJECT") && input.detectorCompleted
			? runMediaMutation(database, commitVerdict)
			: runReadCommitted(database, commitVerdict)
	).catch((error: unknown) => {
		console.warn("media.upload.verification", {
			assetId: claim.assetId,
			generation: claim.generation,
			stage: "verdict_transaction_failed",
			transactionStage,
			elapsedMs: Date.now() - transactionStartedAt,
			timeoutMs: 20_000,
			errorCode: verificationErrorCode(error),
		});
		throw error;
	});
	if (committedStatus)
		recordStage("verdict_committed", { generation: claim.generation, status: committedStatus });
	if (completed.verificationCommit) await wakeInputReview(claim);
	await publishCommittedMediaJobNotifications(notifications, database);
	return completed;
}

// Ephemeral wake only after a terminal verdict has committed. No work to ACK
// and no new Outbox event if a listener has already gone away.
function wakeInputReview(claim: MediaVerificationClaim) {
	if (
		claim.kind === "INPUT" &&
		(claim.retentionClass === "GUEST_TRIAL" ||
			(claim.retentionClass === "ACCOUNT" && isTemporaryReferenceObjectKey(claim.objectKey))) &&
		mediaJobEventsAvailable()
	)
		return deferOrWait(inputReviewSignal(claim.assetId, "POST"));
}

async function failMediaVerification(
	database: PrismaClient,
	claim: MediaVerificationClaim,
	reasonCode: string,
	status: "PENDING" | "ERROR",
	checksum: string | null,
): Promise<boolean> {
	return (await recordMediaVerificationWaitOrFailure(database, claim, reasonCode, status, checksum))
		.outboxCommitted;
}

async function recordMediaVerificationWaitOrFailure(
	database: PrismaClient,
	claim: MediaVerificationClaim,
	reasonCode: string,
	status: "PENDING" | "ERROR",
	checksum: string | null,
	decision?: ModerationDecision,
): Promise<OutboxCommitResult> {
	let transactionStage = "prompt_review";
	let failed = false;
	const startedAt = Date.now();
	const image = claim.mimeType.startsWith("image/");
	const commitState = async (tx: MediaMutation): Promise<OutboxCommitResult> => {
		transactionStage = "verification_lock";
		if (image && status === "PENDING")
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${claim.assetId}`}, 0))`;
		else await lockAssetAndPromptReviews(claim.assetId, tx);
		transactionStage = "phase_owner";
		const now = new Date();
		const projection = await readMediaVerificationVerdictProjection(
			{
				purpose: status,
				assetId: claim.assetId,
				generation: claim.generation,
				leaseToken: claim.leaseToken,
				now,
				phaseOwner: claim.phaseOwner,
			},
			tx,
		);
		if (projection?.phaseOwnerCurrent === false)
			return { outboxCommitted: false, phaseOwnershipLost: true };
		if (!projection?.asset) return { outboxCommitted: false };
		const { asset } = projection;
		if (
			asset.kind === "INPUT" &&
			projection.hasAccountInputCopy &&
			(await reconcileAccountInputCopyTargetInTransaction({ assetId: asset.id }, mediaModels(tx)))
				.terminal
		)
			return { outboxCommitted: true };
		const failure = decision?.evidence?.seeapiFailure;
		const terminal =
			status === "ERROR" &&
			claim.provider === "seeapi" &&
			decision?.ruleVersion === claim.ruleVersion &&
			failure?.taskId === asset.verificationProviderTaskId &&
			Boolean(asset.verificationProviderTaskId) &&
			decision?.evidence?.requestId === asset.verificationProviderTaskId &&
			["failed", "canceled", "refunded", "expired"].includes(failure?.status ?? "");
		transactionStage = "evidence";
		const proof: VerificationEvidence = {
			assetId: asset.id,
			assetChecksum: checksum,
			verificationGeneration: claim.generation,
			attemptNumber: claim.attemptNumber,
			evidenceKind: asset.kind,
			provider: claim.provider,
			providerTaskId: asset.verificationProviderTaskId,
			ruleVersion: claim.ruleVersion,
			policyVersion: claim.policyVersion,
			status,
			reasonCode,
			rawEnvelope: {
				decision: status,
				...(decision?.evidence ? { evidence: decision.evidence } : {}),
			},
			validUntil: null,
		};
		const imageRecovery =
			asset.mimeType.startsWith("image/") &&
			(reasonCode === "IMAGE_PROCESSING" || isRetryableModerationError(reasonCode));
		const deadlineExceeded =
			claim.deadlineAt <= now && (isTemporaryReferenceObjectKey(asset.objectKey) || !imageRecovery);
		if (status === "PENDING" && asset.mimeType.startsWith("image/") && !deadlineExceeded) {
			// The callback sets both timestamps to the same DB instant when it
			// makes a bound query due. If that GET races provider propagation,
			// recheck once. The new due time consumes this hint even on replay.
			const callbackQuery =
				claim.kind === "INPUT" &&
				claim.provider === "seeapi" &&
				claim.providerTaskId &&
				!claim.submissionUncertain &&
				claim.callbackReceivedAt &&
				claim.nextAllowedQueryAt?.getTime() === claim.callbackReceivedAt.getTime();
			const pollMs = callbackQuery
				? MEDIA_VERIFICATION_RETRY_POLICY.continuousImageProcessingPollMs
				: MEDIA_VERIFICATION_RETRY_POLICY.imageProcessingPollMs;
			const retryAt = imageModerationRetryAt({
				retryAt: new Date(now.getTime() + Math.max(pollMs, decision?.retryAfterMs ?? 0)),
				now,
				callbackReceivedAt: asset.verificationCallbackReceivedAt,
				claimedCallbackReceivedAt: claim.callbackReceivedAt,
				providerTaskId: asset.verificationProviderTaskId,
				submissionUncertain: asset.verificationSubmissionUncertain,
				pending: true,
			});
			if (!retryAt) throw new Error("VERIFICATION_POLL_DATE_INVALID");
			transactionStage = "poll_intent";
			const event = await commitVerificationAttempt(tx, proof, claim.leaseToken, {
				kind: "poll",
				retryAt,
				mimeType: asset.mimeType,
				now,
			});
			return {
				outboxCommitted: event.inserted,
				...(asset.verificationProviderTaskId && !asset.verificationSubmissionUncertain
					? { queryOnly: true as const }
					: {}),
				...(asset.kind === "OUTPUT" && asset.verificationProviderTaskId
					? { outputReviewEventId: event.eventId! }
					: {}),
			};
		}
		requireMediaModels(tx);
		let totalFailureCount = 0,
			failureCount = 0;
		if (status === "ERROR") {
			const counts = await appendVerificationFailure(tx, proof, claim.processingDeadlineExpired);
			totalFailureCount = counts.total;
			failureCount = counts.retryable;
		} else await appendVerificationEvidence(tx, proof);
		const exhausted =
			terminal ||
			deadlineExceeded ||
			(status === "ERROR" &&
				[
					"MODERATION_CONFIGURATION_ERROR",
					"MODERATION_INVALID_INPUT",
					"MODERATION_MEDIA_INVALID",
				].includes(reasonCode)) ||
			(status === "ERROR" &&
				(imageRecovery ? failureCount : totalFailureCount) >=
					MEDIA_VERIFICATION_RETRY_POLICY.maxTransientFailures);
		if (
			status === "ERROR" &&
			asset.mimeType.startsWith("image/") &&
			(terminal ||
				isRetryableModerationError(reasonCode) ||
				[
					"MODERATION_CONFIGURATION_ERROR",
					"MODERATION_INVALID_INPUT",
					"MODERATION_MEDIA_INVALID",
				].includes(reasonCode))
		) {
			await recordModerationOutcome(
				{
					targetType: "ASSET",
					targetId: asset.id,
					provider: claim.provider,
					stage: "IMAGE",
					epoch: String(claim.generation),
					failures: imageRecovery ? failureCount : totalFailureCount,
					lastErrorCode: reasonCode,
					startedAt: now,
					lastFailureAt: now,
					status: exhausted ? "BLOCKED" : "RETRYING",
					bypassed: false,
				},
				tx,
			);
		}
		const delay =
			status === "PENDING"
				? MEDIA_VERIFICATION_RETRY_POLICY.processingPollMs
				: Math.min(60_000, 1_000 * 2 ** Math.max(failureCount - 1, 0));
		const retryAt = exhausted
			? null
			: new Date(now.getTime() + Math.max(delay, decision?.retryAfterMs ?? 0));
		transactionStage = "asset_update";
		await tx.mediaAsset.update({
			where: { verificationEngine: "legacy", id: asset.id },
			select: { id: true },
			data: {
				status: exhausted ? "VERIFICATION_FAILED" : "VERIFYING",
				...([
					"MODERATION_CONFIGURATION_ERROR",
					"MODERATION_INVALID_INPUT",
					"MODERATION_MEDIA_INVALID",
				].includes(reasonCode)
					? {
							verificationSubmissionUncertain: false,
							verificationSubmissionToken: null,
							verificationCallbackReceivedAt: null,
						}
					: {}),
				verificationLeaseToken: null,
				verificationLeasedUntil: null,
				verificationNextAttemptAt: retryAt,
				verificationExhaustedAt: exhausted ? now : null,
				verificationLastErrorCode: reasonCode,
			},
		});
		let outboxCommitted = false;
		if (exhausted) {
			failed = true;
			if (asset.kind === "INPUT")
				outboxCommitted = (
					await reconcileAccountInputCopyTargetInTransaction({ assetId: asset.id }, tx)
				).terminal;
			const jobsCommitted = await resolveJobsWaitingForMediaVerification(tx, {
				assetId: asset.id,
				verificationGeneration: claim.generation,
				approved: false,
				failureCode:
					claim.deadlineAt <= now
						? "INPUT_REVERIFICATION_DEADLINE_EXCEEDED"
						: "INPUT_REVERIFICATION_FAILED",
			});
			outboxCommitted ||= jobsCommitted;
		}
		if (retryAt) {
			transactionStage = "poll_intent";
			await tx.outboxEvent.createMany({
				skipDuplicates: true,
				data: {
					eventType: "MEDIA_ASSET_VERIFY",
					aggregateType: "MEDIA_ASSET",
					aggregateId: asset.id,
					dedupeKey: `media-asset-verify:${asset.id}:g${claim.generation}:a${claim.attemptNumber + 1}`,
					payload: {
						assetId: asset.id,
						...(["image/gif", "image/svg+xml"].includes(asset.mimeType)
							? { requiresGeneratedImageProcessing: true }
							: {}),
					},
					availableAt: retryAt,
				},
			});
		}
		return { outboxCommitted };
	};
	const completed = await (
		image && status === "PENDING"
			? runMediaMutation(database, commitState)
			: database.$transaction(commitState, image ? { maxWait: 5_000, timeout: 20_000 } : undefined)
	).catch((error: unknown) => {
		console.warn("media.upload.verification", {
			assetId: claim.assetId,
			generation: claim.generation,
			stage: "verification_state_transaction_failed",
			transactionStage,
			status,
			elapsedMs: Date.now() - startedAt,
			timeoutMs: image ? 20_000 : 5_000,
			...executionFailureEvidence(error),
		});
		throw error;
	});
	if (failed) await wakeInputReview(claim);
	return completed;
}

async function failMediaVerificationFromError(
	database: PrismaClient,
	claim: MediaVerificationClaim,
	reasonCode: string,
	checksum: string | null,
): Promise<boolean> {
	const current = await database.mediaAsset.findUnique({
		where: { verificationEngine: "legacy", id: claim.assetId },
		select: {
			verificationGeneration: true,
			verificationProviderTaskId: true,
			verificationSubmissionUncertain: true,
		},
	});
	if (
		current?.verificationGeneration === claim.generation &&
		current.verificationSubmissionUncertain &&
		!current.verificationProviderTaskId
	) {
		return failUncertainMediaVerification(
			database,
			claim,
			"VIDEO_SUBMISSION_UNCERTAIN_REQUIRES_REVIEW",
			checksum,
			null,
		);
	}
	return failMediaVerification(database, claim, reasonCode, "ERROR", checksum);
}

async function failUncertainMediaVerification(
	database: PrismaClient,
	claim: MediaVerificationClaim,
	reasonCode: string,
	checksum: string | null,
	providerTaskId: string | null,
): Promise<boolean> {
	return database.$transaction(async (tx) => {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${claim.assetId}`}, 0))`;
		if (!(await verificationPhaseIsCurrent(claim, tx))) return false;
		const asset = await tx.mediaAsset.findFirst({
			where: {
				verificationEngine: "legacy",
				id: claim.assetId,
				status: "VERIFYING",
				verificationGeneration: claim.generation,
				verificationSubmissionUncertain: true,
			},
		});
		if (!asset) return false;
		await appendVerificationEvidence(tx, {
			assetId: asset.id,
			assetChecksum: checksum,
			verificationGeneration: claim.generation,
			attemptNumber: claim.attemptNumber,
			evidenceKind: asset.kind,
			provider: claim.provider,
			providerTaskId,
			ruleVersion: claim.ruleVersion,
			policyVersion: claim.policyVersion,
			status: "ERROR",
			reasonCode,
			rawEnvelope: { decision: "ERROR", submissionUncertain: true },
		});
		const now = new Date();
		await tx.mediaAsset.update({
			where: { verificationEngine: "legacy", id: asset.id },
			data: {
				status: "VERIFICATION_FAILED",
				verificationLeaseToken: null,
				verificationLeasedUntil: null,
				verificationNextAttemptAt: null,
				verificationExhaustedAt: now,
				verificationLastErrorCode: reasonCode,
			},
		});
		return resolveJobsWaitingForMediaVerification(tx, {
			assetId: asset.id,
			verificationGeneration: claim.generation,
			approved: false,
			failureCode: "ASSET_VERIFICATION_SUBMISSION_UNCERTAIN",
		});
	});
}

function verificationErrorCode(error: unknown): string {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string" && /^[A-Z0-9_]{3,80}$/.test(code)) return code;
	}
	return "VERIFICATION_TRANSIENT";
}

function isDeterministicLegacyInspectionFailure(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const details = error as {
		name?: unknown;
		message?: unknown;
		$metadata?: { httpStatusCode?: unknown };
	};
	if (details.name === "NoSuchKey" || details.$metadata?.httpStatusCode === 404) return true;
	const message = typeof details.message === "string" ? details.message : "";
	return /^(Stored object|Final object checksum mismatch)/.test(message);
}

export const databaseVerifyUploadDependencies = createDatabaseVerifyUploadDependencies(db);

// The lock set is discovered first. Load only the fields that can influence
// settlement, never input prompts, provider outputs or raw moderation envelopes.
type SettlementJob = NonNullable<Awaited<ReturnType<typeof readImageSettlement>>>;

async function lockSettlementReviews(tx: MediaMutation, bindings: { assetId: string }[]) {
	const ids = [...new Set(bindings.map(({ assetId }) => assetId))].sort();
	if (ids.length)
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(name, 0))
		FROM unnest(${ids.map((id) => "media-verification:" + id)}::text[]) WITH ORDINALITY AS keys(name, position)
		ORDER BY position`;
	return ids;
}

async function evaluateSettlementOutputs(
	db: MediaMutation,
	job: SettlementJob,
	now: Date,
	moderationProvider: string,
): Promise<{
	readyOutputCount: number;
	contentRejectedOutputCount: number;
	waitingForVerification: boolean;
}> {
	let readyOutputCount = 0;
	let contentRejectedOutputCount = 0;
	let waitingForVerification = false;
	const bindings = job.assets;
	for (const binding of bindings) {
		const asset = binding.asset;
		if (asset.status === "UPLOADING" || asset.status === "VERIFYING") {
			waitingForVerification = true;
			continue;
		}
		// A historical hold cannot be silently released or charged during cutover.
		if (
			asset.status === "QUARANTINED" &&
			asset.verificationLastErrorCode === "LEGACY_EVIDENCE_UNTRUSTED"
		) {
			waitingForVerification = true;
			continue;
		}
		const evidence = asset.moderationResults[0];
		const historicalContentRejection =
			moderationProvider === "seeapi" &&
			(asset.verificationEngine ?? "legacy") === "legacy" &&
			asset.status === "QUARANTINED" &&
			asset.mimeType.startsWith("image/") &&
			isHistoricalImageModerationProvider(asset.verificationProvider) &&
			isImageContentRejection(evidence);
		const matchingEvidence =
			asset.deletedAt === null &&
			asset.kind === "OUTPUT" &&
			Boolean(asset.checksum) &&
			binding.assetChecksum === asset.checksum &&
			(asset.verificationProvider === moderationProvider || historicalContentRejection) &&
			asset.verificationRuleVersion === MEDIA_VERIFICATION_RULE_VERSION &&
			asset.verificationPolicyVersion === MEDIA_VERIFICATION_POLICY_VERSION &&
			evidence?.assetChecksum === asset.checksum &&
			evidence.verificationGeneration === asset.verificationGeneration &&
			evidence.attemptNumber === asset.verificationAttemptCount &&
			evidence.evidenceKind === asset.kind &&
			evidence.provider === asset.verificationProvider &&
			evidence.providerTaskId === asset.verificationProviderTaskId &&
			evidence.ruleVersion === asset.verificationRuleVersion &&
			evidence.policyVersion === asset.verificationPolicyVersion;
		if (asset.status === "QUARANTINED" && matchingEvidence && isImageContentRejection(evidence)) {
			contentRejectedOutputCount += 1;
		}
		if (asset.status !== "READY") continue;
		const authorized =
			binding.assetChecksum === asset.checksum &&
			hasCurrentApprovedMediaAssetEvidence(asset, {
				provider: moderationProvider,
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				now,
			});
		if (authorized) readyOutputCount += 1;
		else waitingForVerification = true;
	}
	// The background and cutouts form one ordered scene. Never bill a technical
	// partial transfer as if the provider had successfully returned fewer layers.
	if (objectRecord(job.pricingSnapshot)?.skuKey === MOTION_LAYERS.skuKey) {
		const positions = new Set(bindings.map(({ position }) => position));
		const sizes = new Set(
			bindings
				.filter(({ asset }) => asset.width && asset.height)
				.map(({ asset }) => `${asset.width}x${asset.height}`),
		);
		if (
			job.finalizationErrorCode ||
			readyOutputCount !== bindings.length ||
			readyOutputCount < MOTION_LAYERS.minCount ||
			readyOutputCount > MOTION_LAYERS.count ||
			sizes.size > 1 ||
			positions.size !== readyOutputCount ||
			bindings.some(
				({ asset, position }) =>
					asset.mimeType !== "image/png" || position < 0 || position >= readyOutputCount,
			) ||
			// Positions 0–2 can be a complete set or the first three files of four.
			// Check the authenticated result recorded before transfer, under the settlement locks.
			!(await mediaModels(db).generationAttempt.findFirst({
				where: {
					jobId: job.id,
					provider: "kie",
					providerModelId: KIE_LAYER_MODEL,
					status: "SUCCEEDED",
					uncertainSubmission: false,
					providerTaskId: { not: null },
					responseSnapshot: { path: ["outputCount"], equals: readyOutputCount },
				},
				select: { id: true },
			}))
		)
			readyOutputCount = 0;
	}
	return { readyOutputCount, contentRejectedOutputCount, waitingForVerification };
}

interface SettlementPolicy {
	unitCredits: bigint;
	requestedOutputCount: number;
	maxCharge: bigint;
}

function settlementPolicyFromSnapshot(
	pricingSnapshot: unknown,
	reservedCredits: bigint,
): SettlementPolicy {
	if (!pricingSnapshot || typeof pricingSnapshot !== "object" || Array.isArray(pricingSnapshot)) {
		throw new Error("INVALID_SETTLEMENT_POLICY");
	}
	const candidate = (pricingSnapshot as Record<string, unknown>).settlementPolicy;
	if (candidate === undefined) return legacySettlementPolicy(reservedCredits);
	if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
		throw new Error("INVALID_SETTLEMENT_POLICY");
	}
	const policy = candidate as Record<string, unknown>;
	const unitCredits = parsePositiveCreditAmount(policy.unitCredits);
	const maxCharge = parsePositiveCreditAmount(policy.maxCharge);
	const requestedOutputCount = policy.requestedOutputCount;
	if (
		unitCredits === null ||
		maxCharge === null ||
		typeof requestedOutputCount !== "number" ||
		!Number.isSafeInteger(requestedOutputCount) ||
		requestedOutputCount < 1 ||
		requestedOutputCount > 100 ||
		maxCharge !== reservedCredits ||
		unitCredits > maxCharge ||
		unitCredits * BigInt(requestedOutputCount) < maxCharge
	) {
		throw new Error("INVALID_SETTLEMENT_POLICY");
	}
	return { unitCredits, requestedOutputCount, maxCharge };
}

function legacySettlementPolicy(reservedCredits: bigint): SettlementPolicy {
	return { unitCredits: reservedCredits, requestedOutputCount: 1, maxCharge: reservedCredits };
}

function parsePositiveCreditAmount(value: unknown): bigint | null {
	if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
	try {
		return BigInt(value);
	} catch {
		return null;
	}
}

function confirmedTechnicalFailureCode(snapshot: ProviderTaskSnapshot, result: NormalizedResult) {
	return snapshot.status === "FAILED" &&
		result.outputs.length === 0 &&
		isTechnicalGenerationFailureCode(result.confirmedTechnicalFailure)
		? result.confirmedTechnicalFailure
		: null;
}

function settlementFailureCode(failureCode: string | null): string {
	// Keep classified causes (provider, timeout, input, transfer) for diagnosis and
	// the customer-facing category; anything else stays NO_USABLE_OUTPUT.
	return isTechnicalGenerationFailureCode(failureCode) ||
		isPreservedGenerationFailureCode(failureCode) ||
		failureCode === "SUBMISSION_REJECTED_CONFIRMED" ||
		failureCode === KIE_ZERO_COST_REJECTION_CODE ||
		failureCode === KIE_CHARGED_POLICY_REJECTION_CODE ||
		failureCode === GUEST_OUTPUT_CARDINALITY_INVALID_CODE
		? failureCode
		: "NO_USABLE_OUTPUT";
}

function calculateSettlementCharge(input: {
	status: string;
	failureCode: string | null;
	readyOutputCount: number;
	reservedCredits: bigint;
	pricingSnapshot: unknown;
}): bigint {
	const policy = settlementPolicyFromSnapshot(input.pricingSnapshot, input.reservedCredits);
	if (input.status === "CANCELED" || input.failureCode === "SUBMISSION_REJECTED_CONFIRMED")
		return 0n;
	if (
		input.failureCode === KIE_ZERO_COST_REJECTION_CODE ||
		input.failureCode === KIE_CHARGED_POLICY_REJECTION_CODE
	) {
		const billingPolicy = (input.pricingSnapshot as Record<string, unknown>)
			.kiePolicyRejectionBillingPolicy;
		// Accepted historical quotes retain the settlement contract frozen at admission.
		if (billingPolicy === undefined) return 0n;
		if (billingPolicy !== KIE_POLICY_REJECTION_BILLING_POLICY)
			throw new Error("KIE_REJECTION_BILLING_POLICY_UNSUPPORTED");
		return policy.maxCharge;
	}
	if (input.readyOutputCount === 0) {
		return 0n;
	}
	const approvedUnits = Math.min(input.readyOutputCount, policy.requestedOutputCount);
	const unitCharge = policy.unitCredits * BigInt(approvedUnits);
	return unitCharge < policy.maxCharge ? unitCharge : policy.maxCharge;
}

function assertImagePassSettlementCardinality(
	reservation: { fundingSource: string; status: string },
	outputCount: number,
	readyOutputCount: number,
): void {
	if (reservation.fundingSource !== "IMAGE_PASS") return;
	if (readyOutputCount > 0 && (outputCount !== 1 || readyOutputCount !== 1)) {
		throw new Error("IMAGE_PASS_OUTPUT_CARDINALITY_INVALID");
	}
	if (reservation.status === "RELEASED" && readyOutputCount > 0) {
		throw new Error("IMAGE_PASS_OUTCOME_CONFLICT");
	}
}

function assertGenerationFundingBinding(
	job: { fundingSource: string; creditsReserved: bigint },
	reservation: { fundingSource: string },
): void {
	if (
		job.fundingSource !== reservation.fundingSource ||
		(reservation.fundingSource === "IMAGE_PASS" && job.creditsReserved !== 0n)
	) {
		throw new Error("GENERATION_FUNDING_CONFLICT");
	}
}

function fundingReservationAuditMetadata(
	reservation: { id: string; amount: bigint; fundingSource: string },
	frozen = false,
) {
	return reservation.fundingSource === "IMAGE_PASS"
		? {
				reservationId: reservation.id,
				fundingSource: "IMAGE_PASS",
				imagePassUnitsReserved: reservation.amount.toString(),
				...(frozen ? { imagePassFrozen: true } : {}),
			}
		: {
				reservationId: reservation.id,
				reservedCredits: reservation.amount.toString(),
				...(frozen ? { creditsFrozen: true } : {}),
			};
}

async function fenceSettlementOutputVersions(tx: MediaMutation, assetIds: string[]) {
	if (assetIds.length === 0) return;
	// SSI runs this last so a row changed after its snapshot raises 40001. The
	// fresh-read path instead reads every decision field after taking these locks.
	// NOWAIT avoids an account -> asset wait against guest cleanup's inverse order.
	const rows = await tx.$queryRaw<Array<{ id: string }>>`
		SELECT "id" FROM "media_asset" WHERE "id" = ANY(${assetIds}::text[])
		ORDER BY "id" FOR UPDATE NOWAIT
	`;
	const actualIds = new Set(rows.map(({ id }) => id));
	if (rows.length !== assetIds.length || assetIds.some((id) => !actualIds.has(id)))
		throw new Error("SETTLEMENT_OUTPUT_FENCE_LOST");
}

class SettlementReadConflictError extends Error {
	readonly code = "SETTLEMENT_FRESH_READ_CONFLICT" as const;

	constructor(readonly reason: "OUTPUT_BINDINGS_CHANGED" | "FUNDING_CHANGED" | "JOB_CHANGED") {
		super(`Settlement read set changed: ${reason}`);
		this.name = "SettlementReadConflictError";
	}
}

function isSettlementFreshReadEnabled(): boolean {
	return process.env.MEDIA_SETTLEMENT_FRESH_READ_ENABLED === "true";
}

function sameSettlementBindings(
	left: Array<{ assetId: string; assetChecksum: string }>,
	right: Array<{ assetId: string; assetChecksum: string }>,
): boolean {
	if (left.length !== right.length) return false;
	const expected = new Map(left.map((binding) => [binding.assetId, binding.assetChecksum]));
	return (
		expected.size === left.length &&
		new Set(right.map(({ assetId }) => assetId)).size === right.length &&
		right.every((binding) => expected.get(binding.assetId) === binding.assetChecksum)
	);
}

async function settleLockedGenerationCredits(
	tx: MediaMutation,
	job: SettlementJob,
	outputState: Awaited<ReturnType<typeof evaluateSettlementOutputs>>,
): Promise<string | undefined> {
	if (!job.reservation) throw new Error("GENERATION_FUNDING_CONFLICT");
	if (
		job.assets.length &&
		(job.failureCode === "KIE_IMAGE_FAILED_NO_OUTPUT" ||
			job.failureCode === KIE_ZERO_COST_REJECTION_CODE ||
			job.failureCode === KIE_CHARGED_POLICY_REJECTION_CODE)
	)
		throw new Error("KIE_FAILURE_OUTPUT_CONFLICT");
	let chargeCredits = calculateSettlementCharge({
		status: job.status,
		failureCode: job.failureCode,
		readyOutputCount: outputState.readyOutputCount,
		reservedCredits: job.creditsReserved,
		pricingSnapshot: job.pricingSnapshot,
	});
	let moderationFailureCode: string | undefined;
	// Sponsored anonymous trials have no customer credit quote to charge.
	if (
		(job.guestTrialId || job.serviceClass === "GUEST_SLOW") &&
		job.failureCode === KIE_ZERO_COST_REJECTION_CODE
	)
		chargeCredits = 0n;
	if (
		chargeCredits > 0n &&
		(job.failureCode === KIE_ZERO_COST_REJECTION_CODE ||
			job.failureCode === KIE_CHARGED_POLICY_REJECTION_CODE)
	) {
		// Recheck the original authenticated/attested evidence under settlement locks.
		// A failure code alone never authorizes charging for an unavailable output.
		requireMediaModels(tx);
		const attempts = await tx.generationAttempt.findMany({
			where: { jobId: job.id },
			select: { id: true, responseSnapshot: true },
			take: 2,
		});
		const snapshot = attempts[0]?.responseSnapshot;
		const evidence = kieZeroCostRejectionEvidenceSchema.safeParse(
			snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
				? snapshot.confirmedZeroCostRejection
				: undefined,
		);
		if (
			attempts.length !== 1 ||
			!evidence.success ||
			!(await canSettleKieZeroCostRejection(attempts[0]!.id, evidence.data, tx))
		)
			throw new Error("KIE_REJECTION_BILLING_EVIDENCE_CONFLICT");
		moderationFailureCode = KIE_CHARGED_POLICY_REJECTION_CODE;
	}
	if (
		job.status === "FINALIZING" &&
		!job.guestTrialId &&
		job.serviceClass !== "GUEST_SLOW" &&
		job.failureCode !== "SUBMISSION_REJECTED_CONFIRMED" &&
		outputState.readyOutputCount === 0 &&
		outputState.contentRejectedOutputCount > 0 &&
		job.pricingSnapshot &&
		typeof job.pricingSnapshot === "object" &&
		!Array.isArray(job.pricingSnapshot) &&
		// Read frozen policy identities independently of the current quote producer.
		// This consumer must ship before producers start writing the charge policy.
		(job.pricingSnapshot.outputModerationBillingPolicy === "charge-quoted-credits-v1" ||
			job.pricingSnapshot.outputModerationBillingPolicy === "first-block-free-v1")
	) {
		const waived =
			job.pricingSnapshot.outputModerationBillingPolicy === "first-block-free-v1" &&
			(await claimOutputModerationGraceInTransaction(
				{ accountId: job.reservation.accountId, jobId: job.id },
				tx,
			));
		chargeCredits = waived
			? 0n
			: settlementPolicyFromSnapshot(job.pricingSnapshot, job.creditsReserved).maxCharge;
		moderationFailureCode = waived
			? "OUTPUT_CONTENT_BLOCKED_WAIVED"
			: "OUTPUT_CONTENT_BLOCKED_CHARGED";
	}
	await settleCreditsInTransaction(
		{ reservationId: job.reservation.id, amount: chargeCredits, referenceKey: `settle:${job.id}` },
		tx,
	);
	return moderationFailureCode;
}

async function closeGeneration(
	tx: MediaMutation,
	job: SettlementJob,
	readyOutputCount: number,
	failure: string | undefined,
	terminalAt: Date,
	advanceVersion: boolean,
) {
	if (job.status !== "FINALIZING") return;
	const success = readyOutputCount > 0;
	const updated = await writeImageSettlement(
		{
			id: job.id,
			version: job.version,
			fundingSource: job.fundingSource,
			status: success ? "SUCCEEDED" : "FAILED",
			failureCode: success ? null : (failure ?? settlementFailureCode(job.failureCode)),
			terminalAt,
			advanceVersion,
		},
		tx,
	);
	if (updated !== 1) throw new SettlementReadConflictError("JOB_CHANGED");
}

async function settleGenerationCreditsWithFreshReads(
	database: PrismaClient,
	jobId: string,
): Promise<{ outcome: "SKIPPED" | "SETTLED" } | null> {
	for (let attempt = 1; attempt <= SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
		try {
			return await runMediaMutation(database, async (tx) => {
				// Only discover identities here. No pre-lock result authorizes a charge.
				const discovered = await discoverImageSettlement(jobId, tx);
				if (!discovered) return { outcome: "SKIPPED" };
				if (discovered.fundingSource !== "CREDITS") return null;
				if (discovered.reservationId === null) return { outcome: "SKIPPED" };
				const assetIds = await lockSettlementReviews(tx, discovered.assets);
				const accounts = await tx.$queryRaw<
					Array<{ id: string; ownerType: string; ownerId: string }>
				>`
					SELECT "id", "ownerType", "ownerId" FROM "credit_account"
					WHERE "id" = ${discovered.accountId} FOR UPDATE
				`;
				const account = accounts[0];
				if (!account) throw new Error("GENERATION_FUNDING_CONFLICT");
				// Account precedes job for old SSI settlements; NOWAIT breaks guest
				// cleanup's job/asset -> account inversion without changing its locks.
				const jobs = await tx.$queryRaw<Array<{ id: string }>>`
					SELECT "id" FROM "generation_job" WHERE "id" = ${jobId}
					AND "executionEngine" = 'legacy' AND "fundingSource" = 'CREDITS'
					AND "status" IN ('FINALIZING', 'CANCELED') FOR UPDATE NOWAIT
				`;
				if (jobs.length === 0) return { outcome: "SKIPPED" };
				// All output-binding writers must first perform the compatible job
				// write fence. Enable only after those receivers deploy and old writers drain.
				const lockedBindings = await readSettlementBindings(jobId, tx);
				if (!sameSettlementBindings(discovered.assets, lockedBindings))
					throw new SettlementReadConflictError("OUTPUT_BINDINGS_CHANGED");
				await fenceSettlementOutputVersions(tx, assetIds);
				const job = await readImageSettlement(jobId, tx);
				if (!job || job.fundingSource !== "CREDITS")
					throw new SettlementReadConflictError("JOB_CHANGED");
				if (!sameSettlementBindings(lockedBindings, job.assets))
					throw new SettlementReadConflictError("OUTPUT_BINDINGS_CHANGED");
				const reservation = job.reservation;
				if (
					!reservation ||
					reservation.id !== discovered.reservationId ||
					reservation.accountId !== account.id ||
					reservation.amount !== discovered.amount
				)
					throw new SettlementReadConflictError("FUNDING_CHANGED");
				if (
					account.ownerType !== job.ownerType ||
					account.ownerId !== job.ownerId ||
					reservation.amount !== job.creditsReserved
				)
					throw new Error("GENERATION_FUNDING_CONFLICT");
				assertGenerationFundingBinding(job, { fundingSource: "CREDITS" });
				const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
				if (!(clock?.now instanceof Date) || !Number.isFinite(clock.now.getTime()))
					throw new Error("SETTLEMENT_DATABASE_CLOCK_MISSING");
				const outputState = await evaluateSettlementOutputs(
					tx,
					job,
					clock.now,
					imageModerationProviderForEnvironment(process.env),
				);
				if (outputState.waitingForVerification) return { outcome: "SKIPPED" };
				// Already-finalized reservations still repair FINALIZING under these
				// same locks. No old claim-side write may bypass fresh evidence.
				const active = reservation.status === "ACTIVE";
				const moderationFailureCode = active
					? await settleLockedGenerationCredits(tx, job, outputState)
					: undefined;
				await closeGeneration(
					tx,
					job,
					outputState.readyOutputCount,
					moderationFailureCode,
					clock.now,
					true,
				);
				return { outcome: active ? "SETTLED" : "SKIPPED" };
			});
		} catch (error) {
			if (
				!(error instanceof SettlementReadConflictError) &&
				!isDatabaseSerializationConflict(error) &&
				!isDatabaseLockNotAvailable(error)
			)
				throw error;
			if (attempt === SERIALIZABLE_RETRY_LIMIT) throw new SettlementTransactionConflictError(error);
		}
	}
	throw new Error("Settlement transaction retry limit exceeded");
}

// Serializable is also the protocol for every Image Pass. A completed
// reservation may only repair the job status under the same evidence locks.
async function settleSerializable(database: PrismaClient, jobId: string) {
	return runMediaMutation(
		database,
		async (tx) => {
			const discovered = await discoverImageSettlement(jobId, tx);
			if (!discovered) return { outcome: "SKIPPED" } as const;
			const assetIds = await lockSettlementReviews(tx, discovered.assets);
			const job = await readImageSettlement(jobId, tx);
			if (!job) return { outcome: "SKIPPED" } as const;
			const reservation = await getGenerationFundingReservation(jobId, tx, job.reservation);
			if (!reservation) return { outcome: "SKIPPED" } as const;
			assertGenerationFundingBinding(job, reservation);
			const output = await evaluateSettlementOutputs(
				tx,
				job,
				new Date(),
				imageModerationProviderForEnvironment(process.env),
			);
			if (output.waitingForVerification) return { outcome: "SKIPPED" } as const;
			assertImagePassSettlementCardinality(reservation, job.assets.length, output.readyOutputCount);
			const active = reservation.status === "ACTIVE";
			let failure: string | undefined;
			if (active) {
				if (reservation.fundingSource === "IMAGE_PASS") {
					await finalizeImagePassReservationInTransaction(
						{
							jobId,
							ownerId: job.ownerId,
							hasUsableOutput: output.readyOutputCount === 1,
						},
						tx,
					);
				} else {
					failure = await settleLockedGenerationCredits(tx, job, output);
				}
			}
			await closeGeneration(tx, job, output.readyOutputCount, failure, new Date(), active);
			await fenceSettlementOutputVersions(tx, assetIds);
			return { outcome: active ? "SETTLED" : "SKIPPED" } as const;
		},
		"Serializable",
		{ retryLockNotAvailable: true, serializationJitterMs: 256 },
	).catch((error: unknown) => {
		if (
			error instanceof SettlementReadConflictError ||
			isDatabaseSerializationConflict(error) ||
			isDatabaseLockNotAvailable(error)
		)
			throw new SettlementTransactionConflictError(error);
		throw error;
	});
}

export function createDatabaseSettlementStore(database: PrismaClient): SettlementStore {
	return {
		async settleForJob(jobId) {
			if (isSettlementFreshReadEnabled()) {
				const result = await settleGenerationCreditsWithFreshReads(database, jobId);
				if (result) return result;
			}
			return settleSerializable(database, jobId);
		},
	};
}

export const databaseSettlementStore: SettlementStore = createDatabaseSettlementStore(db);

const OUTPUT_TRANSFER_MAX_FINALIZATION_ATTEMPTS = 5;
const OUTPUT_TRANSFER_CLEANUP_GRACE_MS = 60_000;
const OUTPUT_TRANSFER_EXHAUSTED_CODE = "STORAGE_TRANSFER_EXHAUSTED";
const OUTPUT_TRANSFER_FENCE_LOST_CODE = "OUTPUT_TRANSFER_FENCE_LOST";
const OUTPUT_TRANSFER_IN_PROGRESS_CODE = "OUTPUT_TRANSFER_IN_PROGRESS";
const GUEST_OUTPUT_CARDINALITY_INVALID_CODE = "GUEST_OUTPUT_CARDINALITY_INVALID";
const IMAGE_PASS_OUTPUT_CARDINALITY_INVALID_CODE = "IMAGE_PASS_OUTPUT_CARDINALITY_INVALID";

export function createDatabaseProviderCancellationStore(
	database: PrismaClient,
): ProviderCancellationStore {
	return {
		async claimProviderCancellation(payload) {
			const now = new Date();
			return database.$transaction(async (tx) => {
				const intent = await tx.outboxEvent.findUnique({
					where: { dedupeKey: `generation-cancel:${payload.jobId}` },
					select: { id: true },
				});
				if (!intent) return null;
				const attempt = await tx.generationAttempt.findFirst({
					where: {
						AND: { job: { executionEngine: "legacy" } },
						jobId: payload.jobId,
						status: { in: ["SUBMITTED", "RUNNING"] },
						providerTaskId: { not: null },
						job: { status: { in: ["PROVIDER_PENDING", "PROVIDER_RUNNING"] } },
					},
					orderBy: { attemptNumber: "desc" },
					select: { id: true, provider: true, providerTaskId: true, reconcileLeasedUntil: true },
				});
				if (!attempt?.providerTaskId) return null;
				if (attempt.reconcileLeasedUntil && attempt.reconcileLeasedUntil > now) {
					return { kind: "BLOCKED", reason: "ATTEMPT_LEASED", retryable: true };
				}
				const leaseToken = crypto.randomUUID();
				const claimed = await tx.generationAttempt.updateMany({
					where: {
						AND: { job: { executionEngine: "legacy" } },
						id: attempt.id,
						providerTaskId: attempt.providerTaskId,
						status: { in: ["SUBMITTED", "RUNNING"] },
						OR: [{ reconcileLeasedUntil: null }, { reconcileLeasedUntil: { lte: now } }],
					},
					data: {
						reconcileLeaseToken: leaseToken,
						reconcileLeasedUntil: new Date(now.getTime() + 60_000),
					},
				});
				if (claimed.count !== 1) {
					return { kind: "BLOCKED", reason: "ATTEMPT_LEASED", retryable: true };
				}
				return {
					jobId: payload.jobId,
					attemptId: attempt.id,
					provider: attempt.provider as ProviderKey,
					providerTaskId: attempt.providerTaskId,
					leaseToken,
					idempotencyKey: `generation-cancel:${payload.jobId}:${attempt.id}`,
				};
			});
		},
		async confirmProviderCancellation(claim) {
			return database.$transaction(async (tx) => {
				const canceledAttempt = await tx.generationAttempt.updateMany({
					where: {
						AND: { job: { executionEngine: "legacy" } },
						id: claim.attemptId,
						providerTaskId: claim.providerTaskId,
						reconcileLeaseToken: claim.leaseToken,
						status: { in: ["SUBMITTED", "RUNNING"] },
					},
					data: {
						status: "CANCELED",
						uncertainSubmission: false,
						reconcileLeaseToken: null,
						reconcileLeasedUntil: null,
						nextReconcileAt: null,
						completedAt: new Date(),
						responseSnapshot: {
							cancellation: "PROVIDER_CANCELED_CONFIRMED_NO_CHARGE",
						} as Prisma.InputJsonValue,
					},
				});
				if (canceledAttempt.count !== 1) return false;
				const canceledJob = await tx.generationJob.updateMany({
					where: {
						executionEngine: "legacy",
						id: claim.jobId,
						status: { in: ["PROVIDER_PENDING", "PROVIDER_RUNNING"] },
					},
					data: {
						status: "CANCELED",
						failureCode: "PROVIDER_CANCELED_CONFIRMED_NO_CHARGE",
						terminalAt: new Date(),
						version: { increment: 1 },
					},
				});
				if (canceledJob.count !== 1) return false;
				await tx.outboxEvent.upsert({
					where: { dedupeKey: `generation-settle:${claim.jobId}` },
					create: {
						eventType: "GENERATION_SETTLE",
						aggregateType: "GENERATION_JOB",
						aggregateId: claim.jobId,
						dedupeKey: `generation-settle:${claim.jobId}`,
						payload: { jobId: claim.jobId },
					},
					update: {},
				});
				return true;
			});
		},
		async markProviderCancellationManualRecovery(claim, code) {
			return database.$transaction(async (tx) => {
				const attempt = await tx.generationAttempt.findUnique({
					where: { AND: { job: { executionEngine: "legacy" } }, id: claim.attemptId },
					include: { job: { select: { status: true } } },
				});
				if (!attempt) return false;
				return moveAttemptToManualReconciliation(tx, {
					attempt,
					jobStatus: attempt.job.status,
					code,
					attemptStatuses: ["SUBMITTED", "RUNNING"],
					jobStatuses: ["PROVIDER_PENDING", "PROVIDER_RUNNING"],
					action: "MEDIA_PROVIDER_CANCELLATION_NEEDS_RECONCILIATION",
					uncertainSubmission: true,
					reconcileLeaseToken: claim.leaseToken,
				});
			});
		},
		async releaseProviderCancellation(claim) {
			await database.generationAttempt.updateMany({
				where: {
					AND: { job: { executionEngine: "legacy" } },
					id: claim.attemptId,
					providerTaskId: claim.providerTaskId,
					reconcileLeaseToken: claim.leaseToken,
					status: { in: ["SUBMITTED", "RUNNING"] },
				},
				data: { reconcileLeaseToken: null, reconcileLeasedUntil: null },
			});
		},
	};
}

export const databaseProviderCancellationStore: ProviderCancellationStore =
	createDatabaseProviderCancellationStore(db);

/** Build a claim from a request-owned, URL-only database projection. Neither
 * the projection nor its provider URL can be supplied by a Workflow payload. */
function projectedImageClaim(
	projected: StreamingImageFinalizationProjection | null,
	jobId: string,
	direct: boolean,
): FinalizationClaim | null {
	if (!projected?.attemptId) return null;
	const guest = projected.serviceClass === "GUEST_SLOW";
	if (
		projected.jobId !== jobId ||
		projected.ownerType !== "USER" ||
		getCatalogEntry(projected.productKey as ProductModelKey)?.mediaKind !== "image" ||
		(guest
			? !direct ||
				!projected.guestTrialId ||
				!projected.guestExpiresAt ||
				getImageProcessor().key !== "cloudflare-images"
			: projected.guestTrialId !== null) ||
		!Array.isArray(projected.outputs) ||
		projected.outputs.length > 4 ||
		((direct || projected.fundingSource === "IMAGE_PASS") && projected.outputs.length !== 1) ||
		projected.outputs.some((output) => output?.kind !== "remote-url")
	)
		throw new GenerationTransferRequiresHeavyError();
	const outputs = providerOutputsFromTransferEnvelope("image", {
		version: 1,
		outputs: projected.outputs,
	});
	if (!outputs.length || outputs.length !== projected.outputs.length)
		throw new GenerationTransferRequiresHeavyError();
	return {
		jobId,
		ownerId: projected.ownerId,
		mediaKind: "image",
		...(guest && projected.guestExpiresAt
			? { guest: { deleteAfter: projected.guestExpiresAt } }
			: {}),
		candidates: outputs.map((output, index) => ({
			key: `${projected.attemptId}:${index}`,
			output,
		})),
	};
}

export function createDatabaseFinalizationStore(
	database: PrismaClient,
	options: {
		streamingTransfersOnly?: boolean;
		directOriginal?: StreamingImageFinalizationProjection;
	} = {},
): FinalizationStore {
	return {
		async claimFinalization(payload) {
			if (options.directOriginal)
				return projectedImageClaim(options.directOriginal, payload.jobId, true);
			if (options.streamingTransfersOnly)
				return projectedImageClaim(
					await readStreamingImageFinalization({ jobId: payload.jobId }, database),
					payload.jobId,
					false,
				);
			return database.$transaction(async (tx) => {
				const job = await tx.generationJob.findFirst({
					where: { executionEngine: "legacy", id: payload.jobId, status: "FINALIZING" },
					select: {
						id: true,
						ownerId: true,
						productKey: true,
						serviceClass: true,
						fundingSource: true,
						failureCode: true,
						version: true,
						guestTrial: { select: { expiresAt: true } },
						attempts: {
							where: { status: "SUCCEEDED" },
							orderBy: { attemptNumber: "desc" },
							take: 1,
							select: {
								id: true,
								provider: true,
								providerTaskId: true,
								responseSnapshot: true,
								errorSnapshot: true,
								transferEnvelope: { select: { payload: true } },
							},
						},
					},
				});
				const attempt = job?.attempts[0];
				if (!job || !attempt) return null;
				const mediaKind = mediaKindForJob(job.productKey);
				const singleOutput =
					job.serviceClass === "GUEST_SLOW" || job.fundingSource === "IMAGE_PASS";
				const cardinalityFailureCode =
					job.fundingSource === "IMAGE_PASS"
						? IMAGE_PASS_OUTPUT_CARDINALITY_INVALID_CODE
						: GUEST_OUTPUT_CARDINALITY_INVALID_CODE;
				if (job.fundingSource === "IMAGE_PASS" && mediaKind !== "image") {
					throw new Error("IMAGE_PASS_FINALIZATION_CONTEXT_INVALID");
				}
				if (job.serviceClass === "GUEST_SLOW" && (!job.guestTrial || mediaKind !== "image")) {
					throw new Error("GUEST_FINALIZATION_CONTEXT_INVALID");
				}
				// Diagnostics never authorize a transfer. Missing evidence holds the
				// existing reservation for review, including single-output entitlements.
				const outputs = providerOutputsFromTransferEnvelope(
					mediaKind,
					attempt.transferEnvelope?.payload,
				);
				if (attempt.transferEnvelope && singleOutput && outputs.length !== 1) {
					await transitionSingleOutputCardinalityFailure(tx, {
						attemptId: attempt.id,
						jobId: job.id,
						jobVersion: job.version,
						previousFailureCode: job.failureCode,
						code: cardinalityFailureCode,
						outputCount: outputs.length,
					});
					return null;
				}
				if (!outputs.length) {
					await transitionTerminalSuccessWithoutMedia(tx, {
						attemptId: attempt.id,
						jobId: job.id,
						errorSnapshot: attempt.errorSnapshot,
						responseSnapshot: safeResponseSnapshot(attempt.responseSnapshot, attempt),
						reasonCode: "TRANSFER_ENVELOPE_INVALID",
					});
					return null;
				}
				return {
					jobId: job.id,
					ownerId: job.ownerId,
					mediaKind,
					...(job.serviceClass === "GUEST_SLOW" && job.guestTrial
						? { guest: { deleteAfter: job.guestTrial.expiresAt } }
						: {}),
					candidates: outputs.map((output, index) => ({
						key: `${attempt.id}:${index}`,
						output,
					})),
				};
			});
		},
		inspectCandidate(jobId, candidateKey) {
			return inspectGenerationOutput(jobId, candidateKey, GUEST_WATERMARK_VERSION, database);
		},
		async recordFinalizationWait(claim, results) {
			await runMediaMutation(
				database,
				(tx) => bindFinalizationResults(tx, claim, results, { kind: "WAIT" }),
				"Serializable",
			);
		},
		async recordFinalization(claim, results, failure) {
			await runMediaMutation(
				database,
				(tx) =>
					bindFinalizationResults(tx, claim, results, {
						kind: "SETTLE",
						failure,
						directAttemptId: options.directOriginal?.attemptId ?? undefined,
					}),
				"Serializable",
			);
		},
		async recordFinalizationRetry(claim, failure, results = []) {
			return runSerializable(database, async (tx) => {
				const job = await bindFinalizationResults(tx, claim, results, { kind: "RETRY" });
				if (job?.status !== "FINALIZING")
					return { outcome: "TERMINAL" as const, retryCount: job?.finalizationRetryCount ?? 0 };
				if (
					failure.stage === "TRANSFER" &&
					job.finalizationStage === "TRANSFER" &&
					job.finalizationRetryCount >= OUTPUT_TRANSFER_MAX_FINALIZATION_ATTEMPTS &&
					(await isAlreadyTerminalizedOutputTransfer(tx, claim, failure))
				) {
					const retry = await tx.outboxEvent.findUnique({
						where: {
							dedupeKey: `generation-finalize-after-transfer-exhaustion:${job.id}:${failure.assetId}:${failure.transferToken}`,
						},
						select: { id: true, availableAt: true, status: true },
					});
					return {
						outcome: "RETRY_SCHEDULED" as const,
						retryCount: job.finalizationRetryCount,
						...(retry &&
						(retry.status === "PENDING" || retry.status === "LEASED") &&
						retry.availableAt.getTime() === job.nextFinalizeAt?.getTime()
							? { retryEvent: { id: retry.id, availableAt: retry.availableAt.getTime() } }
							: {}),
					};
				}
				if (
					failure.stage === "TRANSFER" &&
					(failure.code === OUTPUT_TRANSFER_IN_PROGRESS_CODE ||
						failure.code === OUTPUT_TRANSFER_FENCE_LOST_CODE)
				) {
					const transferRetryCount =
						job.finalizationStage === "TRANSFER" ? job.finalizationRetryCount : 0;
					const wait = await getOutputTransferWait(
						tx,
						claim,
						job.version,
						transferRetryCount,
						failure,
					);
					return scheduleFinalizationRetry(tx, job, {
						stage: failure.stage,
						code: failure.code,
						count: transferRetryCount,
						dedupeKey: `generation-finalize-transfer-wait:${job.id}:${wait.key}`,
						availableAt: wait.availableAt,
					});
				}
				const retryCount =
					job.finalizationStage === failure.stage ? job.finalizationRetryCount + 1 : 1;
				if (
					failure.stage === "TRANSFER" &&
					retryCount >= OUTPUT_TRANSFER_MAX_FINALIZATION_ATTEMPTS &&
					(await terminalizeExhaustedOutputTransfer(tx, claim, failure))
				) {
					return scheduleFinalizationRetry(tx, job, {
						stage: failure.stage,
						code: OUTPUT_TRANSFER_EXHAUSTED_CODE,
						count: retryCount,
						dedupeKey: `generation-finalize-after-transfer-exhaustion:${job.id}:${failure.assetId}:${failure.transferToken}`,
						availableAt: new Date(),
					});
				}
				return scheduleFinalizationRetry(tx, job, {
					stage: failure.stage,
					code: failure.code,
					count: retryCount,
					dedupeKey: `generation-finalize-retry:${job.id}:${failure.stage.toLowerCase()}:${retryCount}`,
					availableAt: new Date(Date.now() + Math.min(60, 2 ** retryCount) * 60_000),
				});
			});
		},
	};
}

async function queueGenerationSettlement(
	tx: Prisma.TransactionClient,
	jobId: string,
	version: number,
): Promise<void> {
	await tx.outboxEvent.createMany({
		skipDuplicates: true,
		data: {
			eventType: "GENERATION_SETTLE",
			aggregateType: "GENERATION_JOB",
			aggregateId: jobId,
			dedupeKey: `generation-settle:${jobId}`,
			payload: { jobId, version },
		},
	});
}

async function transitionSingleOutputCardinalityFailure(
	tx: Prisma.TransactionClient,
	input: {
		attemptId: string;
		jobId: string;
		jobVersion: number;
		previousFailureCode: string | null;
		outputCount: number;
		code:
			| typeof GUEST_OUTPUT_CARDINALITY_INVALID_CODE
			| typeof IMAGE_PASS_OUTPUT_CARDINALITY_INVALID_CODE;
	},
): Promise<void> {
	await tx.generationAttempt.updateMany({
		where: {
			AND: { job: { executionEngine: "legacy" } },
			id: input.attemptId,
			status: "SUCCEEDED",
		},
		data: {
			errorSnapshot: {
				code: input.code,
				outputCount: input.outputCount,
			},
		},
	});
	const changed = await tx.generationJob.updateMany({
		where: {
			executionEngine: "legacy",
			id: input.jobId,
			status: "FINALIZING",
			failureCode: input.previousFailureCode,
		},
		data: {
			failureCode: input.code,
			version: { increment: 1 },
		},
	});
	const settlementVersion = input.jobVersion + (changed.count === 1 ? 1 : 0);
	await queueGenerationSettlement(tx, input.jobId, settlementVersion);
	if (changed.count !== 1) return;
	await tx.auditLog.create({
		data: {
			action:
				input.code === IMAGE_PASS_OUTPUT_CARDINALITY_INVALID_CODE
					? "MEDIA_IMAGE_PASS_OUTPUT_CARDINALITY_REJECTED"
					: "MEDIA_GUEST_OUTPUT_CARDINALITY_REJECTED",
			targetType: "GENERATION_ATTEMPT",
			targetId: input.attemptId,
			metadata: {
				jobId: input.jobId,
				code: input.code,
				outputCount: input.outputCount,
			},
		},
	});
}

async function isAlreadyTerminalizedOutputTransfer(
	tx: Prisma.TransactionClient,
	claim: FinalizationClaim,
	failure: FinalizationFailure,
): Promise<boolean> {
	if (!failure.assetId || !failure.transferToken || !failure.candidateKey) return false;
	if (!claim.candidates.some((candidate) => candidate.key === failure.candidateKey)) return false;
	const [asset, cleanup] = await Promise.all([
		tx.mediaAsset.findFirst({
			where: {
				verificationEngine: "legacy",
				id: failure.assetId,
				ownerType: "USER",
				ownerId: claim.ownerId,
				kind: "OUTPUT",
				status: "VERIFICATION_FAILED",
				verificationLastErrorCode: OUTPUT_TRANSFER_EXHAUSTED_CODE,
				sourceUrl: `provider-output:${failure.candidateKey}`,
				jobBindings: { some: { jobId: claim.jobId, role: "OUTPUT" } },
			},
			select: { id: true },
		}),
		tx.outboxEvent.findUnique({
			where: {
				dedupeKey: `generation-output-terminal-cleanup:${failure.assetId}:${failure.transferToken}`,
			},
			select: { id: true },
		}),
	]);
	return Boolean(asset && cleanup);
}

async function getOutputTransferWait(
	tx: Prisma.TransactionClient,
	claim: FinalizationClaim,
	jobVersion: number,
	retryCount: number,
	failure: FinalizationFailure,
): Promise<{ availableAt: Date; key: string }> {
	const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`
		SELECT clock_timestamp() AS "now"
	`;
	if (!clock) throw new Error("Database did not return its current time");
	const sourceUrls = claim.candidates.map((candidate) => `provider-output:${candidate.key}`);
	const bindings = await tx.generationJobAsset.findMany({
		where: {
			AND: { job: { executionEngine: "legacy" } },
			jobId: claim.jobId,
			role: "OUTPUT",
			asset: {
				ownerType: "USER",
				ownerId: claim.ownerId,
				status: "VERIFYING",
				sourceUrl: { in: sourceUrls },
				outputTransferToken: { not: null },
				outputTransferLeaseExpiresAt: { gt: clock.now },
			},
		},
		select: {
			asset: {
				select: {
					id: true,
					outputTransferToken: true,
					outputTransferLeaseExpiresAt: true,
				},
			},
		},
	});
	const active = bindings
		.map(({ asset }) => asset)
		.filter(
			(
				asset,
			): asset is typeof asset & {
				outputTransferToken: string;
				outputTransferLeaseExpiresAt: Date;
			} => Boolean(asset.outputTransferToken && asset.outputTransferLeaseExpiresAt),
		)
		.sort((left, right) => left.id.localeCompare(right.id));
	if (active.length === 0) {
		const recoveryIdentity = createHash("sha256")
			.update(
				JSON.stringify({
					jobVersion,
					retryCount,
					candidateKey: failure.candidateKey ?? null,
					assetId: failure.assetId ?? null,
					transferToken: failure.transferToken ?? null,
				}),
			)
			.digest("base64url")
			.slice(0, 24);
		return {
			availableAt: new Date(clock.now.getTime() + 60_000),
			key: `recovery:${recoveryIdentity}`,
		};
	}
	const earliestLease = active.reduce(
		(earliest, asset) =>
			asset.outputTransferLeaseExpiresAt < earliest ? asset.outputTransferLeaseExpiresAt : earliest,
		active[0]!.outputTransferLeaseExpiresAt,
	);
	const key = createHash("sha256")
		.update(
			active
				.map(
					(asset) =>
						`${asset.id}:${asset.outputTransferToken}:${asset.outputTransferLeaseExpiresAt.toISOString()}`,
				)
				.join("|"),
		)
		.digest("base64url")
		.slice(0, 24);
	return { availableAt: new Date(earliestLease.getTime() + 1_000), key };
}

async function terminalizeExhaustedOutputTransfer(
	tx: Prisma.TransactionClient,
	claim: FinalizationClaim,
	failure: FinalizationFailure,
): Promise<boolean> {
	if (!failure.assetId || !failure.transferToken || !failure.candidateKey) return false;
	if (!claim.candidates.some((candidate) => candidate.key === failure.candidateKey)) return false;
	await tx.$executeRaw`
		SELECT pg_advisory_xact_lock(
			hashtextextended(${`media-asset-generation-binding:${failure.assetId}`}, 0)
		)`;
	const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`
		SELECT clock_timestamp() AS "now"
	`;
	if (!clock) throw new Error("Database did not return its current time");
	const transfer = await tx.mediaAsset.findFirst({
		where: {
			verificationEngine: "legacy",
			id: failure.assetId,
			ownerType: "USER",
			ownerId: claim.ownerId,
			kind: "OUTPUT",
			status: "VERIFYING",
			sourceUrl: `provider-output:${failure.candidateKey}`,
			outputTransferToken: failure.transferToken,
			outputTransferLeaseExpiresAt: { gt: clock.now },
			jobBindings: { some: { jobId: claim.jobId, role: "OUTPUT" } },
		},
		select: {
			id: true,
			objectKey: true,
			outputTransferLeaseExpiresAt: true,
			outputStagingObjectKey: true,
			outputPromotionMultipartUploadId: true,
		},
	});
	if (!transfer) return false;
	if (!transfer.outputTransferLeaseExpiresAt || !transfer.outputStagingObjectKey) {
		throw new Error("GENERATION_OUTPUT_TRANSFER_STATE_INCOMPLETE");
	}
	const terminalized = await tx.mediaAsset.updateMany({
		where: {
			verificationEngine: "legacy",
			id: transfer.id,
			status: "VERIFYING",
			outputTransferToken: failure.transferToken,
			outputTransferLeaseExpiresAt: { gt: clock.now },
		},
		data: {
			status: "VERIFICATION_FAILED",
			verificationLastErrorCode: OUTPUT_TRANSFER_EXHAUSTED_CODE,
			verificationExhaustedAt: clock.now,
			verificationNextAttemptAt: null,
			outputTransferToken: null,
			outputTransferLeaseExpiresAt: null,
			outputStagingObjectKey: null,
			outputPromotionMultipartUploadId: null,
		},
	});
	if (terminalized.count !== 1) return false;
	await tx.outboxEvent.upsert({
		where: {
			dedupeKey: `generation-output-terminal-cleanup:${transfer.id}:${failure.transferToken}`,
		},
		create: {
			eventType: "MEDIA_UPLOAD_CLEANUP",
			aggregateType: "MEDIA_ASSET",
			aggregateId: transfer.id,
			dedupeKey: `generation-output-terminal-cleanup:${transfer.id}:${failure.transferToken}`,
			payload: {
				assetId: transfer.id,
				objectKey: transfer.outputStagingObjectKey,
				promotionObjectKey: transfer.objectKey,
				storageReservationReferenceKey: `generation-output:${transfer.id}`,
				...(transfer.outputPromotionMultipartUploadId
					? { promotionMultipartUploadId: transfer.outputPromotionMultipartUploadId }
					: {}),
			},
			availableAt: new Date(
				transfer.outputTransferLeaseExpiresAt.getTime() + OUTPUT_TRANSFER_CLEANUP_GRACE_MS,
			),
		},
		update: {},
	});
	return true;
}

export const databaseFinalizationStore: FinalizationStore = createDatabaseFinalizationStore(db);

async function retryOutputTransferTransaction<T>(
	scope: { jobId: string; assetId: string; operation: "claim" | "reserve" | "complete" },
	transaction: () => Promise<T>,
): Promise<T> {
	// Use the database helper's isolation switch. The legacy Serializable
	// branch already retries internally; only the fresh-read branch needs this
	// outer retry budget. Never multiply the two layers' attempt counts.
	const maxAttempts = isStorageFreshReadEnabled() ? 3 : 1;
	for (let attempt = 1; ; attempt++) {
		try {
			return await transaction();
		} catch (error) {
			// Callers supply one database-only transaction, never a storage operation.
			// A confirmed rollback may retry under the same transfer identity; a
			// connection loss is not proof that a claim or completion did not commit.
			const rolledBack =
				error !== null && typeof error === "object" && isDatabaseSerializationConflict(error);
			console.warn("media.output.database_failure", {
				...scope,
				attempt,
				classification: rolledBack ? "rollback_conflict" : "unknown",
				willRetry: rolledBack && attempt < maxAttempts,
			});
			if (!rolledBack) throw error;
			if (attempt === maxAttempts) {
				if (scope.operation === "claim") throw new OutputTransferClaimConflictError(error);
				throw error;
			}
		}
	}
}

export function createFinalizationDependencies(
	environment = process.env,
	options: {
		store?: FinalizationStore;
		safety?: MediaSafetyAdapter;
		database?: PrismaClient;
		verification?: {
			verify(assetId: string, phaseContext?: ImagePhaseContext): Promise<OutboxCommitResult>;
		};
		/** Stateless URL transfer executor: never loads inline bodies or uses buffered fallback. */
		streamingTransfersOnly?: boolean;
		/** Control-only direct delivery: a typed decline occurs before any storage write. */
		directOriginal?: StreamingImageFinalizationProjection;
		directOriginalReview?: boolean;
		phaseContext?: ImagePhaseContext;
		dispatchArchive?: typeof dispatchJob;
		storage?: Partial<{
			openInspectedRemoteMedia: typeof openInspectedRemoteMedia;
			putPrivateMediaObject: typeof putPrivateMediaObject;
			streamRemoteObjectToStorage: typeof streamRemoteObjectToStorage;
			tryWriteImmutableGenerationImage: typeof tryWriteImmutableGenerationImage;
			promoteStagedObject: typeof promoteStagedObject;
			watermarkStagedGuestImage: typeof watermarkStagedGuestImage;
		}>;
	} = {},
): FinalizationDependencies {
	const database = options.database ?? db;
	const store =
		options.store ??
		createDatabaseFinalizationStore(database, {
			streamingTransfersOnly: options.streamingTransfersOnly,
			directOriginal: options.directOriginal,
		});
	const directReview = options.directOriginal || options.directOriginalReview;
	// The normal image transfer only commits its verification event. Avoid
	// constructing moderation adapters unless this caller actually owns review.
	let verification = options.verification;
	const getVerification = () =>
		(verification ??= createDatabaseVerifyUploadDependencies(database, {
			environment,
			safety: options.safety,
			...(directReview
				? {
						continuousOutputReview: {
							wait: (milliseconds: number) =>
								new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
						},
					}
				: {}),
		}));
	const storage = {
		openInspectedRemoteMedia,
		putPrivateMediaObject,
		streamRemoteObjectToStorage,
		tryWriteImmutableGenerationImage,
		promoteStagedObject,
		watermarkStagedGuestImage,
		...options.storage,
	};
	return {
		store,
		async persistCandidate(claim, candidate, context) {
			const streamingTransfersOnly = options.streamingTransfersOnly === true;
			if (
				options.directOriginal &&
				(environment.MEDIA_PROVIDER_ORIGINAL_DELIVERY_ENABLED !== "true" ||
					claim.mediaKind !== "image" ||
					candidate.output.kind !== "remote-url" ||
					(claim.guest && getImageProcessor().key !== "cloudflare-images"))
			)
				throw new GenerationTransferRequiresHeavyError();
			if (
				streamingTransfersOnly &&
				(claim.mediaKind !== "image" || claim.guest || candidate.output.kind !== "remote-url")
			) {
				throw new GenerationTransferRequiresHeavyError();
			}
			const managed = context ?? (await store.inspectCandidate(claim.jobId, candidate.key));
			if ("approved" in managed) return managed;
			// Legacy raster finalization keeps its bounded identity read and tolerant
			// JPEG/PNG behavior. Only the new products have an exact output contract.
			let expectedFormat: "png" | "jpeg" | "svg" | "gif" | undefined;
			let expectedGifFrameCount: number | undefined;
			if (managed.productKey === MOTION_LAYERS.productKey && claim.candidates.length > 1) {
				expectedFormat = "png";
			} else if (
				managed.productKey === "image-gpt-image-2-6-flare" ||
				managed.productKey === "image-gpt-image-2-6-sunburst"
			) {
				const selection = parseImageSelection(managed.productKey, managed.inputSnapshot);
				if (!selection)
					throw new MediaValidationError(
						"OUTPUT_MEDIA_TYPE_MISMATCH",
						"Generated output selection is invalid",
					);
				expectedFormat = selection.outputFormat ?? "png";
				expectedGifFrameCount = selection.frameCount;
			}
			const deferOutputReview = claim.mediaKind === "image";
			if (claim.guest && claim.guest.deleteAfter <= new Date()) {
				throw {
					code: "GUEST_RETENTION_EXPIRED",
					stage: "TRANSFER",
					retryable: false,
				};
			}
			const { assetId, placeholder } = managed;
			const sourceUrl = `provider-output:${candidate.key}`;
			if (placeholder?.exhausted) {
				throw {
					code: OUTPUT_TRANSFER_EXHAUSTED_CODE,
					stage: "TRANSFER",
					retryable: false,
				};
			}
			const storedMimeType = placeholder?.mimeType;
			if (
				streamingTransfersOnly &&
				storedMimeType !== undefined &&
				!canStreamImmutableGenerationImage({ contentType: storedMimeType, contentLength: 1 })
			) {
				throw new GenerationTransferRequiresHeavyError();
			}
			if (streamingTransfersOnly && placeholder?.transferInProgress) {
				throw new GenerationTransferRequiresHeavyError();
			}
			if (storedMimeType !== undefined && !isMediaContentType(storedMimeType)) {
				throw new MediaValidationError(
					"OUTPUT_MEDIA_TYPE_UNSUPPORTED",
					"Stored output media type is not supported",
				);
			}
			let inlineBody: Buffer | null = null;
			let openedSource: Awaited<ReturnType<typeof openInspectedRemoteMedia>> | undefined;
			try {
				if (streamingTransfersOnly && !placeholder?.finalized) {
					try {
						openedSource = await storage.openInspectedRemoteMedia(
							(candidate.output as Extract<ProviderOutput, { kind: "remote-url" }>).url,
							{
								allowedHosts: providerCdnAllowlist(environment),
								maxRedirects: storageConfig.media.remoteMaxRedirects,
								connectTimeoutMs: storageConfig.media.remoteConnectTimeoutMs,
								firstByteTimeoutMs: storageConfig.media.remoteFirstByteTimeoutMs,
								totalTimeoutMs: storageConfig.media.remoteTotalTimeoutMs,
								expectedKind: "image",
							},
						);
					} catch (error) {
						if (error instanceof MediaValidationError)
							throw new GenerationTransferRequiresHeavyError();
						throw error;
					}
					if (
						!canStreamImmutableGenerationImage({
							contentType: openedSource.contentType,
							contentLength: openedSource.headers["content-length"],
						}) ||
						(storedMimeType !== undefined && storedMimeType !== openedSource.contentType)
					) {
						throw new GenerationTransferRequiresHeavyError();
					}
				}
				const mimeType =
					candidate.output.kind === "inline-base64"
						? (() => {
								const decoded = decodeInlineBase64MediaOutput(candidate.output);
								assertMediaKind(decoded.contentType, claim.mediaKind);
								inlineBody = decoded.body;
								return decoded.contentType;
							})()
						: (storedMimeType ??
							openedSource?.contentType ??
							(openedSource = await storage.openInspectedRemoteMedia(candidate.output.url, {
								allowedHosts: providerCdnAllowlist(environment),
								maxRedirects: storageConfig.media.remoteMaxRedirects,
								connectTimeoutMs: storageConfig.media.remoteConnectTimeoutMs,
								firstByteTimeoutMs: storageConfig.media.remoteFirstByteTimeoutMs,
								totalTimeoutMs: storageConfig.media.remoteTotalTimeoutMs,
								expectedKind: claim.mediaKind,
							})).contentType);
				assertMediaKind(mimeType, claim.mediaKind);
				if (
					(expectedFormat !== undefined &&
						mimeType !==
							(expectedFormat === "svg" ? "image/svg+xml" : `image/${expectedFormat}`)) ||
					(expectedFormat === undefined &&
						(mimeType === "image/svg+xml" || mimeType === "image/gif"))
				)
					throw new MediaValidationError(
						"OUTPUT_MEDIA_TYPE_MISMATCH",
						"Generated output does not match the requested format",
					);
				const objectKey = createAssetObjectKey(claim.ownerId, assetId, mimeType);
				if (
					(environment.MEDIA_PROVIDER_ORIGINAL_DELIVERY_ENABLED === "true" ||
						isProviderOriginalKey(placeholder?.objectKey ?? "")) &&
					claim.mediaKind === "image" &&
					candidate.output.kind === "remote-url" &&
					// Guest derivatives must use the same Images implementation as the website gateway.
					(!claim.guest ||
						getImageProcessor().key === "cloudflare-images" ||
						isProviderOriginalKey(placeholder?.objectKey ?? "")) &&
					["image/png", "image/jpeg", "image/webp", "image/svg+xml", "image/gif"].includes(
						mimeType,
					) &&
					(!claim.guest || ["image/png", "image/jpeg", "image/webp"].includes(mimeType)) &&
					(isProviderOriginalKey(placeholder?.objectKey ?? "") ||
						(Number(openedSource?.headers["content-length"]) > 0 &&
							Number(openedSource?.headers["content-length"]) <=
								(mimeType === "image/svg+xml" || mimeType === "image/gif"
									? 25 * 1024 * 1024
									: 20_000_000))) &&
					(!placeholder || isProviderOriginalKey(placeholder.objectKey))
				) {
					const original = await createProviderOriginal(
						{
							jobId: claim.jobId,
							ownerId: claim.ownerId,
							assetId,
							objectKey: PROVIDER_ORIGINAL_PREFIX + objectKey,
							mimeType,
							candidateKey: candidate.key,
							url: candidate.output.url,
							...(claim.guest ? { guest: claim.guest } : {}),
						},
						database,
					);
					// Archive has a separate durable Workflow: a slow PUT never holds up the review continuation.
					await wakeImageArchive(original.archiveEventId, options.dispatchArchive);
					if (directReview) {
						const progress = await getVerification().verify(assetId, {
							...options.phaseContext,
							...(openedSource
								? { directSource: { url: candidate.output.url, source: openedSource } }
								: {}),
						});
						return {
							assetId,
							approved: progress.verificationCommit?.status === "READY",
							moderationPending: !progress.verificationCommit,
							outputReviewEventId: original.reviewEventId,
						};
					}
					return {
						assetId,
						approved: original.status === "READY",
						moderationPending: original.status === "VERIFYING",
						outputReviewEventId: original.reviewEventId,
					};
				}
				if (options.directOriginal) throw new GenerationTransferRequiresHeavyError();
				// The streaming preflight has already checked the real response length.
				// Reserve those bytes with the transfer claim, before opening a private write.
				const storageReservation =
					streamingTransfersOnly && openedSource && !claim.guest
						? {
								bytes: BigInt(openedSource.headers["content-length"]!),
								maximumStorageBytes: maximumMediaStorageBytes(environment),
							}
						: undefined;
				const transfer = await retryOutputTransferTransaction(
					{ jobId: claim.jobId, assetId, operation: "claim" },
					() =>
						claimGenerationOutputTransferTransaction(
							{
								jobId: claim.jobId,
								ownerId: claim.ownerId,
								assetId,
								objectKey,
								mimeType,
								sourceUrl,
								deferOutputReview,
								streamingTransfersOnly,
								...(storageReservation ? { storageReservation } : {}),
								...(claim.guest ? { guest: { deleteAfter: claim.guest.deleteAfter } } : {}),
								createStagingObjectKey: (transferToken) =>
									createStagingObjectKey(claim.ownerId, assetId, transferToken, mimeType),
							},
							database,
						),
				);
				if (transfer.outcome === "REQUIRES_HEAVY") throw new GenerationTransferRequiresHeavyError();
				if (transfer.outcome === "IN_PROGRESS") {
					throw {
						code: OUTPUT_TRANSFER_IN_PROGRESS_CODE,
						stage: "TRANSFER",
						retryable: true,
					};
				}

				let completedAsset = transfer.asset;
				let outputReviewEventId =
					transfer.outcome === "COMPLETED" ? transfer.outputReviewEventId : undefined;
				if (transfer.outcome === "CLAIMED") {
					try {
						// Only this freshly claimed immutable write can consume the receipt.
						// Recovery, changed lengths and later reserve calls recheck the lease.
						let reservedStorageBytes =
							transfer.freshAsset === true ? transfer.reservedStorageBytes : undefined;
						const reserve = async (bytes: number) => {
							const committedBytes = reservedStorageBytes;
							reservedStorageBytes = undefined;
							if (
								storageReservation &&
								Number.isSafeInteger(bytes) &&
								bytes > 0 &&
								committedBytes === BigInt(bytes) &&
								committedBytes === storageReservation.bytes
							)
								return;
							const reserved = await retryOutputTransferTransaction(
								{ jobId: claim.jobId, assetId, operation: "reserve" },
								() =>
									reserveGenerationOutputStorageTransaction(
										{
											assetId,
											ownerId: claim.ownerId,
											transferToken: transfer.transferToken,
											bytes: BigInt(bytes),
											maximumStorageBytes: maximumMediaStorageBytes(environment),
										},
										database,
									),
							);
							if (reserved.outcome === "STALE")
								throw { code: "OUTPUT_TRANSFER_FENCE_LOST", stage: "TRANSFER", retryable: true };
						};
						const direct =
							!claim.guest && !transfer.promotionMultipartUploadId
								? await storage.tryWriteImmutableGenerationImage({
										bucket: "media",
										key: objectKey,
										contentType: mimeType,
										streamingOnly: streamingTransfersOnly,
										freshClaim: transfer.freshAsset === true,
										...(openedSource ? { openedSource } : {}),
										...(inlineBody
											? { body: inlineBody }
											: {
													sourceUrl: (
														candidate.output as Extract<ProviderOutput, { kind: "remote-url" }>
													).url,
													allowedHosts: providerCdnAllowlist(environment),
												}),
										reserve,
									})
								: null;
						if (streamingTransfersOnly && !direct) {
							// Preflight used the storage writer's own eligibility predicate;
							// null here violates its contract. Retain the fenced retry and
							// never enter a buffer/multipart path in this executor.
							throw {
								code: "STREAMING_OUTPUT_WRITE_UNAVAILABLE",
								stage: "TRANSFER",
								retryable: true,
							};
						}
						let promoted;
						if (direct) {
							promoted = direct;
						} else {
							const staged = inlineBody
								? await storage.putPrivateMediaObject({
										bucket: "media",
										key: transfer.stagingObjectKey,
										contentType: mimeType,
										body: inlineBody,
									})
								: await storage.streamRemoteObjectToStorage({
										bucket: "media",
										key: transfer.stagingObjectKey,
										sourceUrl: (candidate.output as Extract<ProviderOutput, { kind: "remote-url" }>)
											.url,
										allowedHosts: providerCdnAllowlist(environment),
										expectedContentType: mimeType,
										expectedMediaKind: claim.mediaKind,
										...(openedSource ? { openedSource } : {}),
									});
							await reserve(staged.bytes);
							promoted = claim.guest
								? await storage.watermarkStagedGuestImage({
										staging: { bucket: "media", key: transfer.stagingObjectKey },
										final: { bucket: "media", key: objectKey },
										contentType: mimeType as "image/jpeg" | "image/png" | "image/webp",
										deleteAfter: claim.guest.deleteAfter,
									})
								: await storage.promoteStagedObject({
										staging: { bucket: "media", key: transfer.stagingObjectKey },
										final: { bucket: "media", key: objectKey },
										contentType: mimeType,
										contentLength: staged.bytes,
										...(mimeType === "image/gif" ? { expectedGifFrameCount } : {}),
										acceptExistingFinalIdentity: true,
										preferSinglePut: true,
										promotion: {
											uploadId: transfer.promotionMultipartUploadId ?? undefined,
											onMultipartUploadCreated: async ({ uploadId }) => {
												await recordGenerationOutputPromotionMultipartTransaction(
													{
														assetId,
														ownerId: claim.ownerId,
														transferToken: transfer.transferToken,
														multipartUploadId: uploadId,
													},
													database,
												);
											},
										},
									});
							// Completion shrinks an active reservation to the exact final size. A larger
							// watermarked image needs additional capacity before it can be published.
							if (claim.guest && promoted.bytes > staged.bytes) await reserve(promoted.bytes);
						}
						const completed = await retryOutputTransferTransaction(
							{ jobId: claim.jobId, assetId, operation: "complete" },
							() =>
								completeGenerationOutputTransferTransaction(
									{
										assetId,
										ownerId: claim.ownerId,
										transferToken: transfer.transferToken,
										bytes: BigInt(promoted.bytes),
										checksum: promoted.sha256,
										storageEtag: promoted.etag ?? null,
										storageVersionId: promoted.versionId ?? null,
										deferOutputReview,
										directWrite: !!direct,
										...(claim.guest
											? {
													guestWatermark: {
														version: GUEST_WATERMARK_VERSION,
														deleteAfter: claim.guest.deleteAfter,
													},
												}
											: {}),
									},
									database,
								),
						);
						if (completed.outcome === "STALE") {
							throw {
								code: "OUTPUT_TRANSFER_FENCE_LOST",
								stage: "TRANSFER",
								retryable: true,
							};
						}
						completedAsset = completed.asset;
						outputReviewEventId = completed.outputReviewEventId;
					} catch (error) {
						const structured = error as {
							code?: unknown;
							stage?: unknown;
							retryable?: unknown;
						};
						if (
							error instanceof MediaValidationError ||
							error instanceof RemoteMediaPolicyError ||
							error instanceof GenerationOutputStorageError ||
							(typeof structured.code === "string" &&
								structured.stage === "TRANSFER" &&
								structured.retryable === false)
						) {
							let failed;
							try {
								failed = await failGenerationOutputTransferTransaction(
									{
										assetId,
										ownerId: claim.ownerId,
										transferToken: transfer.transferToken,
										errorCode:
											error instanceof MediaValidationError ||
											error instanceof RemoteMediaPolicyError ||
											error instanceof GenerationOutputStorageError
												? error.code
												: (structured.code as string),
									},
									database,
								);
							} catch {
								throw {
									code: "OUTPUT_TRANSFER_FAILURE_PERSIST_RETRYABLE",
									stage: "TRANSFER",
									retryable: true,
								};
							}
							if (failed.outcome === "FAILED") throw error;
							throw {
								code: "OUTPUT_TRANSFER_FENCE_LOST",
								stage: "TRANSFER",
								retryable: true,
							};
						}
						if (
							typeof structured.code === "string" &&
							structured.stage === "TRANSFER" &&
							structured.retryable === true
						) {
							throw {
								code: structured.code,
								stage: "TRANSFER",
								retryable: true,
								assetId,
								transferToken: transfer.transferToken,
							};
						}
						throw {
							code: "STORAGE_TRANSFER_RETRYABLE",
							stage: "TRANSFER",
							retryable: true,
							assetId,
							transferToken: transfer.transferToken,
						};
					}
				}

				// The same policy-checked stream supplied both the media signature and
				// the transfer. Release it before moderation, including on recovered writes.
				openedSource?.stream.destroy();
				openedSource = undefined;
				inlineBody = null;
				if (completedAsset.status === "READY") return { assetId, approved: true };
				if (["QUARANTINED", "VERIFICATION_FAILED", "DELETED"].includes(completedAsset.status)) {
					return { assetId, approved: false };
				}
				if (deferOutputReview) {
					if (!outputReviewEventId)
						throw { code: "OUTPUT_REVIEW_INTENT_MISSING", stage: "MODERATION", retryable: true };
					console.info("media.output.transfer", {
						jobId: claim.jobId,
						assetId,
						stage: "resources_released_review_deferred",
						at: Date.now(),
						outputReviewEventId,
					});
					return { assetId, approved: false, moderationPending: true, outputReviewEventId };
				}
				await getVerification().verify(assetId);
				const asset = await database.mediaAsset.findUniqueOrThrow({
					where: { verificationEngine: "legacy", id: assetId },
					select: { status: true },
				});
				if (asset.status === "VERIFYING")
					throw { code: "MODERATION_RETRYABLE", stage: "MODERATION", retryable: true };
				return { assetId, approved: asset.status === "READY" };
			} finally {
				openedSource?.stream.destroy();
			}
		},
	};
}

export function createDatabaseProviderEventStore(
	database: PrismaClient,
	options: {
		afterAttemptLock?: (claim: { eventId: string; attemptId: string }) => Promise<void>;
	} = {},
): ProviderEventStore {
	return {
		async claimProviderEvent(eventId) {
			return database.$transaction(async (tx) => {
				const event = await tx.providerWebhookEvent.findFirst({
					where: {
						id: eventId,
						provider: {
							notIn: [
								"kie-video-v1",
								"sightengine-video-v1",
								"seeapi-video-v1",
								KIE_IMAGE_COMPLETION_NOTICE_PROVIDER,
							],
						},
						NOT: { providerEventId: { startsWith: "video-v1:" } },
					},
				});
				if (!event?.providerTaskId) return null;
				if (event.status !== "RECEIVED" && event.status !== "PROCESSING") return null;
				const owner = await tx.generationAttempt.findFirst({
					where: { provider: event.provider, providerTaskId: event.providerTaskId },
					select: { id: true, job: { select: { executionEngine: true } } },
				});
				if (owner && owner.job.executionEngine !== "legacy") return null;
				// A held phase or processing lease is pending work. Compute its remaining
				// duration on the database clock and let Outbox persist a normal wait.
				const retryAfterMs = await getProviderEventDeliveryWait(
					{ eventId: event.id, attemptId: owner?.id, includeProcessingLease: true },
					tx,
				);
				if (retryAfterMs > 0) throw new ProviderEventPhaseHeldError(retryAfterMs);
				const processingToken = crypto.randomUUID();
				const claimed = await tx.providerWebhookEvent.updateMany({
					where: { id: event.id, status: event.status, processingToken: event.processingToken },
					data: {
						status: "PROCESSING",
						processingToken,
						processingLeasedUntil: new Date(Date.now() + 60_000),
					},
				});
				if (claimed.count !== 1) throw new ProviderEventPhaseHeldError();
				const attempt = await tx.generationAttempt.findFirst({
					where: {
						AND: { job: { executionEngine: "legacy" } },
						provider: event.provider,
						providerTaskId: event.providerTaskId,
					},
					include: { job: true },
				});
				if (!attempt || ["SUCCEEDED", "FAILED", "CANCELED"].includes(attempt.status)) {
					await tx.providerWebhookEvent.update({
						where: { id: event.id, processingToken },
						data: {
							status: "PROCESSED",
							processedAt: new Date(),
							processingToken: null,
							processingLeasedUntil: null,
						},
					});
					return null;
				}
				return {
					eventId: event.id,
					attemptId: attempt.id,
					provider: event.provider as ProviderKey,
					receivedAt: event.receivedAt,
					providerOccurredAt: event.providerOccurredAt ?? undefined,
					providerSequence: event.providerSequence ?? undefined,
					processingToken,
					snapshot: {
						providerTaskId: event.providerTaskId,
						status: webhookStatus(event.envelope),
						raw: event.envelope,
					},
				};
			});
		},
		async recordProviderProgress(claim, result) {
			await database.$transaction(async (tx) => {
				const [attempt] = await tx.$queryRaw<
					Array<{
						id: string;
						jobId: string;
						status: string;
						progress: number | null;
						lastProviderEventAt: Date | null;
						lastProviderOccurredAt: Date | null;
						lastProviderReceivedAt: Date | null;
						lastProviderSequence: bigint | null;
						errorSnapshot: unknown;
						provider: string;
						providerTaskId: string | null;
						providerCostMicros: bigint | null;
						responseSnapshot: unknown;
					}>
				>`SELECT "id", "jobId", "status", "progress", "lastProviderEventAt", "provider", "providerTaskId", "providerCostMicros", "responseSnapshot",
						          "lastProviderOccurredAt", "lastProviderReceivedAt", "lastProviderSequence", "errorSnapshot"
					   FROM "generation_attempt" WHERE "id" = ${claim.attemptId} FOR UPDATE`;
				if (!attempt) throw new Error("Provider event attempt not found");
				const retryAfterMs = await getProviderEventDeliveryWait(
					{ eventId: claim.eventId, attemptId: attempt.id, includeProcessingLease: false },
					tx,
				);
				if (retryAfterMs > 0) throw new ProviderEventPhaseHeldError(retryAfterMs);
				await options.afterAttemptLock?.({ eventId: claim.eventId, attemptId: attempt.id });
				const job = await tx.generationJob.findUniqueOrThrow({
					where: { executionEngine: "legacy", id: attempt.jobId },
					select: { productKey: true, status: true },
				});
				const incoming = claim.snapshot.status;
				const diagnostic =
					claim.provider === attempt.provider
						? callbackFailureDiagnostic(attempt, claim.snapshot, result, claim.receivedAt)
						: null;
				const diagnosticSnapshot = withProviderDiagnostic(
					attempt.errorSnapshot,
					diagnostic,
					attempt,
				) as Prisma.InputJsonValue;
				const technicalFailure = confirmedTechnicalFailureCode(claim.snapshot, result);
				const canonicalTime = claim.providerOccurredAt ?? claim.receivedAt;
				const envelope =
					incoming === "SUCCEEDED"
						? createOutputTransferEnvelope(mediaKindForJob(job.productKey), result.outputs)
						: null;
				if (attempt.status === "NEEDS_RECONCILIATION" || job.status === "NEEDS_RECONCILIATION") {
					if (diagnostic)
						await tx.generationAttempt.update({
							where: { id: attempt.id },
							data: { errorSnapshot: diagnosticSnapshot },
						});
					if (
						envelope &&
						attempt.status === "NEEDS_RECONCILIATION" &&
						job.status === "NEEDS_RECONCILIATION"
					) {
						await recoverManualProviderSuccess(tx, {
							attempt,
							job,
							result,
							envelope,
							providerEvent: {
								canonicalTime,
								occurredAt: claim.providerOccurredAt,
								receivedAt: claim.receivedAt,
								sequence: claim.providerSequence,
							},
						});
						await completeProviderWebhookEvent(tx, claim, "MANUAL_RECOVERY_SUCCEEDED");
						return;
					}
					await completeProviderWebhookEvent(tx, claim, "MANUAL_RECOVERY_RETAINED");
					return;
				}
				const incomingTerminal = ["SUCCEEDED", "FAILED", "CANCELED"].includes(incoming);
				const staleSequence =
					!incomingTerminal &&
					attempt.lastProviderSequence !== null &&
					(claim.providerSequence === undefined ||
						claim.providerSequence <= attempt.lastProviderSequence);
				const staleOccurredAt =
					!incomingTerminal &&
					attempt.lastProviderSequence === null &&
					claim.providerSequence === undefined &&
					attempt.lastProviderOccurredAt !== null &&
					(claim.providerOccurredAt === undefined ||
						claim.providerOccurredAt <= attempt.lastProviderOccurredAt);
				const staleReceivedAt =
					!incomingTerminal &&
					attempt.lastProviderSequence === null &&
					claim.providerSequence === undefined &&
					attempt.lastProviderOccurredAt === null &&
					claim.providerOccurredAt === undefined &&
					attempt.lastProviderReceivedAt !== null &&
					claim.receivedAt <= attempt.lastProviderReceivedAt;
				if (
					["SUCCEEDED", "FAILED", "CANCELED"].includes(attempt.status) ||
					staleSequence ||
					staleOccurredAt ||
					staleReceivedAt
				) {
					await completeProviderWebhookEvent(tx, claim, "STALE_EVENT_IGNORED");
					return;
				}
				if (claim.provider === "kie" && (incoming === "FAILED" || incoming === "CANCELED")) {
					// A callback only wakes authenticated retrieval; it cannot prove zero consumption.
					await tx.generationAttempt.update({
						where: { id: attempt.id },
						data: {
							nextReconcileAt: new Date(),
							...(diagnostic ? { errorSnapshot: diagnosticSnapshot } : {}),
						},
					});
					await completeProviderWebhookEvent(tx, claim, "KIE_TERMINAL_REQUIRES_RETRIEVAL");
					return;
				}
				if (incoming === "SUCCEEDED" && !envelope) {
					await transitionTerminalSuccessWithoutMedia(tx, {
						attemptId: attempt.id,
						jobId: attempt.jobId,
						errorSnapshot: attempt.errorSnapshot,
						responseSnapshot: responseSnapshotForResult(result, attempt),
						attemptData: {
							progress:
								result.progress === null
									? attempt.progress
									: Math.max(attempt.progress ?? 0, Math.min(100, Math.round(result.progress))),
							providerCostMicros: providerCostForResult(result, attempt),
							lastProviderEventAt: canonicalTime,
							lastProviderOccurredAt: claim.providerOccurredAt,
							lastProviderReceivedAt: claim.receivedAt,
							lastProviderSequence: claim.providerSequence,
						},
					});
					await completeProviderWebhookEvent(tx, claim);
					return;
				}
				await tx.generationAttempt.update({
					where: { AND: { job: { executionEngine: "legacy" } }, id: attempt.id },
					data: {
						status:
							incoming === "SUCCEEDED"
								? "SUCCEEDED"
								: incoming === "FAILED"
									? "FAILED"
									: incoming === "CANCELED"
										? "CANCELED"
										: incoming === "RUNNING"
											? "RUNNING"
											: (attempt.status as
													| "CREATED"
													| "SUBMISSION_UNCERTAIN"
													| "SUBMITTED"
													| "RUNNING"
													| "SUCCEEDED"
													| "FAILED"
													| "CANCELED"),
						progress:
							result.progress === null
								? attempt.progress
								: Math.max(attempt.progress ?? 0, Math.min(100, Math.round(result.progress))),
						providerCostMicros: providerCostForResult(result, attempt),
						responseSnapshot: responseSnapshotForResult(result, attempt) as Prisma.InputJsonValue,
						uncertainSubmission: incomingTerminal ? false : undefined,
						errorSnapshot: technicalFailure
							? {
									...allowlistedUncertaintyEvidence(diagnosticSnapshot),
									code: technicalFailure,
									retryable: true,
								}
							: diagnostic
								? diagnosticSnapshot
								: undefined,
						reconcileLeaseToken: incomingTerminal ? null : undefined,
						reconcileLeasedUntil: incomingTerminal ? null : undefined,
						nextReconcileAt: incomingTerminal ? null : undefined,
						lastProviderEventAt: incoming === "UNKNOWN" ? undefined : canonicalTime,
						lastProviderOccurredAt: incoming === "UNKNOWN" ? undefined : claim.providerOccurredAt,
						lastProviderReceivedAt: incoming === "UNKNOWN" ? undefined : claim.receivedAt,
						lastProviderSequence: claim.providerSequence,
						completedAt: incomingTerminal ? new Date() : undefined,
					},
					select: { id: true },
				});
				if (envelope) {
					await queueSuccessfulGeneration(
						{ jobId: attempt.jobId, attemptId: attempt.id, transfer: envelope, source: "provider" },
						tx,
					);
				} else if (incoming === "FAILED" || incoming === "CANCELED") {
					await tx.generationJob.updateMany({
						where: {
							executionEngine: "legacy",
							id: attempt.jobId,
							status: { in: ["SUBMITTING", "PROVIDER_PENDING", "PROVIDER_RUNNING"] },
						},
						data: {
							status: "FINALIZING",
							failureCode: technicalFailure ?? undefined,
							version: { increment: 1 },
						},
					});
					await tx.outboxEvent.upsert({
						where: { dedupeKey: `generation-settle:${attempt.jobId}` },
						create: {
							eventType: "GENERATION_SETTLE",
							aggregateType: "GENERATION_JOB",
							aggregateId: attempt.jobId,
							dedupeKey: `generation-settle:${attempt.jobId}`,
							payload: { jobId: attempt.jobId },
						},
						update: {},
					});
				} else if (incoming === "RUNNING") {
					await tx.generationJob.updateMany({
						where: { executionEngine: "legacy", id: attempt.jobId, status: "PROVIDER_PENDING" },
						data: { status: "PROVIDER_RUNNING", version: { increment: 1 } },
					});
				}
				await completeProviderWebhookEvent(tx, claim);
			});
		},
		async markProviderRecoveryUnavailable(claim) {
			if (await unmanagedLegacyTask(database, { attemptId: claim.attemptId })) return;
			await database.$transaction(async (tx) => {
				await tx.$queryRaw`SELECT "id" FROM "generation_attempt" WHERE "id" = ${claim.attemptId} FOR UPDATE`;
				const retryAfterMs = await getProviderEventDeliveryWait(
					{ eventId: claim.eventId, attemptId: claim.attemptId, includeProcessingLease: false },
					tx,
				);
				if (retryAfterMs > 0) throw new ProviderEventPhaseHeldError(retryAfterMs);
				const attempt = await tx.generationAttempt.findUnique({
					where: { AND: { job: { executionEngine: "legacy" } }, id: claim.attemptId },
					select: { id: true, jobId: true, status: true, errorSnapshot: true },
				});
				if (!attempt) {
					await completeProviderWebhookEvent(tx, claim, "PROVIDER_RECOVERY_UNAVAILABLE");
					return;
				}
				const job = await tx.generationJob.findUniqueOrThrow({
					where: { executionEngine: "legacy", id: attempt.jobId },
					select: { status: true },
				});
				if (attempt.status === "NEEDS_RECONCILIATION" || job.status === "NEEDS_RECONCILIATION") {
					await completeProviderWebhookEvent(tx, claim, "MANUAL_RECOVERY_RETAINED");
					return;
				}
				await moveAttemptToManualReconciliation(tx, {
					attempt,
					jobStatus: job.status,
					code: "PROVIDER_RECOVERY_UNAVAILABLE",
					attemptStatuses: ["SUBMISSION_UNCERTAIN", "SUBMITTED", "RUNNING"],
					jobStatuses: ["SUBMITTING", "PROVIDER_PENDING", "PROVIDER_RUNNING"],
					action: "MEDIA_PROVIDER_RECOVERY_UNAVAILABLE",
					uncertainSubmission: true,
				});
				await completeProviderWebhookEvent(tx, claim, "PROVIDER_RECOVERY_UNAVAILABLE");
			});
		},
		async recordProviderEventFailure(claim, code) {
			if (await unmanagedLegacyTask(database, { attemptId: claim.attemptId })) return;
			await database.$transaction(async (tx) => {
				const attempt = await tx.generationAttempt.findUnique({
					where: { AND: { job: { executionEngine: "legacy" } }, id: claim.attemptId },
					include: { job: { select: { status: true } } },
				});
				if (
					attempt?.status === "NEEDS_RECONCILIATION" ||
					attempt?.job.status === "NEEDS_RECONCILIATION"
				) {
					await completeProviderWebhookEvent(tx, claim, "MANUAL_RECOVERY_RETAINED");
					return;
				}
				await tx.providerWebhookEvent.updateMany({
					where: { id: claim.eventId, processingToken: claim.processingToken },
					data: {
						status: "FAILED",
						failureReason: code,
						processingToken: null,
						processingLeasedUntil: null,
					},
				});
			});
		},
	};
}
export const databaseProviderEventStore: ProviderEventStore = createDatabaseProviderEventStore(db);

export interface ReconciliationRuntimeOptions extends ImagePhaseContext {
	afterAttemptRead?: () => Promise<void>;
	afterAttemptUpdate?: () => Promise<void>;
}

/** The caller holds the attempt lock. A recheck of an old hold is explicit, never a callback. */
export async function stageRetrievedKieFailure(
	tx: Prisma.TransactionClient,
	attempt: Pick<
		NonNullable<Awaited<ReturnType<typeof lockGenerationReconciliation>>>["attempt"],
		| "id"
		| "jobId"
		| "provider"
		| "providerTaskId"
		| "providerModelId"
		| "status"
		| "providerCostMicros"
		| "responseSnapshot"
		| "errorSnapshot"
	>,
	snapshot: ProviderTaskSnapshot,
	result: NormalizedResult,
	source: "poll" | "held-recheck",
) {
	const terminal = createRetrievedProviderTerminalEvidence(attempt, snapshot);
	const failure = result.confirmedKieFailure;
	const rejection = result.confirmedZeroCostRejection;
	const held = source === "held-recheck";
	if (
		!failure ||
		terminal?.status !== "FAILED" ||
		failure.observedAt !== terminal.verifiedAt ||
		failure.taskId !== attempt.providerTaskId ||
		result.outputs.length ||
		(failure.model && failure.model !== attempt.providerModelId) ||
		(held
			? attempt.status !== "NEEDS_RECONCILIATION"
			: !["SUBMISSION_UNCERTAIN", "SUBMITTED", "RUNNING"].includes(attempt.status)) ||
		(rejection &&
			(!kieZeroCostRejectionEvidenceSchema.safeParse(rejection).success ||
				rejection.source !== "record-info" ||
				rejection.observedAt !== failure.observedAt ||
				rejection.taskId !== failure.taskId ||
				rejection.model !== failure.model ||
				failure.consumedCredits !== 0 ||
				result.providerCostMicros !== 0 ||
				result.providerCharged))
	)
		return null;
	const previous = objectRecord(attempt.responseSnapshot);
	if (
		held &&
		(!failure.model ||
			previous?.outputCount !== 0 ||
			Date.now() - Date.parse(failure.observedAt) > 15 * 60_000 ||
			readProviderTerminalEvidence(previous?.providerTerminalEvidence, attempt)?.status !==
				"FAILED")
	)
		return null;
	await tx.$queryRaw`SELECT "id" FROM "generation_job" WHERE "id" = ${attempt.jobId} FOR UPDATE`;
	if (!(await canRecordKieImageFailure(attempt.id, failure, tx))) return null;
	const failureCode = rejection
		? KIE_ZERO_COST_REJECTION_CODE
		: (confirmedTechnicalFailureCode(snapshot, result) ?? "KIE_IMAGE_FAILED_NO_OUTPUT");
	const diagnostic = retrievedFailureDiagnostic(attempt, snapshot, result);
	const changed = await tx.generationAttempt.updateMany({
		where: {
			id: attempt.id,
			jobId: attempt.jobId,
			provider: "kie",
			providerTaskId: failure.taskId,
			status: attempt.status,
			...(held
				? {
						uncertainSubmission: true,
						reconcileLeaseToken: null,
						reconcileLeasedUntil: null,
						nextReconcileAt: null,
					}
				: {}),
		},
		data: {
			status: "FAILED",
			uncertainSubmission: false,
			completedAt: new Date(),
			providerCostMicros: providerCostForResult(result, attempt),
			responseSnapshot: {
				...responseSnapshotForResult(result, attempt),
				providerTerminalEvidence: terminal,
			} as Prisma.InputJsonValue,
			errorSnapshot: {
				...allowlistedUncertaintyEvidence(
					withProviderDiagnostic(attempt.errorSnapshot, diagnostic, attempt),
				),
				code: failureCode,
				retryable: Boolean(result.confirmedTechnicalFailure),
			},
			reconcileLeaseToken: null,
			reconcileLeasedUntil: null,
			nextReconcileAt: null,
		},
	});
	if (changed.count !== 1) throw new Error("KIE_FAILURE_ATTEMPT_STATE_CONFLICT");
	const advanced = await tx.generationJob.updateMany({
		where: {
			id: attempt.jobId,
			executionEngine: "legacy",
			terminalAt: null,
			...(held
				? { status: "NEEDS_RECONCILIATION", failureCode: "RECONCILIATION_TERMINAL_UNVERIFIED" }
				: { status: { in: ["SUBMITTING", "PROVIDER_PENDING", "PROVIDER_RUNNING"] } }),
		},
		data: { status: "FINALIZING", failureCode, version: { increment: 1 } },
	});
	if (advanced.count !== 1) throw new Error("KIE_FAILURE_JOB_STATE_CONFLICT");
	await tx.outboxEvent.create({
		data: {
			eventType: "GENERATION_SETTLE",
			aggregateType: "GENERATION_JOB",
			aggregateId: attempt.jobId,
			dedupeKey: `generation-settle:${attempt.jobId}`,
			payload: { jobId: attempt.jobId },
		},
	});
	const previousCost = attempt.providerCostMicros;
	const costConflict =
		(previousCost !== null &&
			previousCost > 0n &&
			(result.providerCostMicros === null || previousCost !== BigInt(result.providerCostMicros))) ||
		(previous?.providerCharged === true && !result.providerCharged);
	await tx.auditLog.create({
		data: {
			action: costConflict
				? "MEDIA_KIE_SUPPLIER_COST_REVIEW"
				: rejection
					? "MEDIA_KIE_ZERO_COST_REJECTION_CONFIRMED"
					: "MEDIA_KIE_FAILURE_CONFIRMED",
			targetType: "GENERATION_ATTEMPT",
			targetId: attempt.id,
			metadata: {
				jobId: attempt.jobId,
				source: "AUTHENTICATED_RETRIEVAL",
				heldRecheck: held,
				evidence: rejection ?? failure,
				failureCode,
				previousProviderCostMicros: previousCost?.toString() ?? null,
				previousProviderCharged: previous?.providerCharged === true,
				terminalProviderCostMicros: result.providerCostMicros,
			},
		},
	});
	return { outboxCommitted: true };
}

function completedPoll(row: GenerationPollRow): ReconciliationLease["completion"] {
	const { providerTaskId, providerModelId, productKey } = row;
	if (!providerTaskId) return;
	const snapshot = { providerTaskId, status: "SUCCEEDED" as const, raw: {} };
	const saved = objectRecord(row.savedCompletion);
	if (saved?.providerTaskId === providerTaskId) {
		const outputs = providerOutputsFromTransferEnvelope(
			mediaKindForJob(productKey),
			row.transferEnvelope,
		);
		if (outputs.length)
			return {
				snapshot,
				result: {
					outputs,
					progress: typeof saved.progress === "number" ? saved.progress : null,
					providerCostMicros:
						typeof saved.providerCostMicros === "number" ? saved.providerCostMicros : null,
					providerCharged: saved.providerCharged === true,
					failure: null,
					retryable: false,
				},
			};
	}
	// Consuming a wake does not discard its authenticated completion. Do not
	// build a validation error on each normal poll while the inbox is empty.
	if (
		!row.callback ||
		row.provider !== "kie" ||
		providerModelId === KIE_LAYER_MODEL ||
		!productKey.startsWith("image-")
	)
		return;
	const callback = kieImageCallbackCompletionSchema.safeParse(row.callback);
	if (
		!callback.success ||
		callback.data.providerTaskId !== providerTaskId ||
		callback.data.providerModelId !== providerModelId
	)
		return;
	const { outputUrl, creditsConsumed } = callback.data;
	return {
		snapshot,
		result: {
			outputs: [{ kind: "remote-url", url: outputUrl, trust: "untrusted-transfer-candidate" }],
			progress: 100,
			providerCostMicros:
				creditsConsumed !== undefined ? creditsConsumed * KIE_CREDIT_COST_MICROS : null,
			providerCharged: true,
			failure: null,
			retryable: false,
		},
	};
}

export function createDatabaseReconciliationStore(
	database: PrismaClient,
	options: ReconciliationRuntimeOptions = {},
): GenerationPollingStore {
	return {
		getPollingState(attemptId) {
			return getGenerationPollingState(attemptId, options, database);
		},
		async claimStale(input) {
			const { rows, phaseOwner } = await claimGenerationPolls(input, options, database);
			return rows.map((row): ReconciliationLease => {
				const completion = completedPoll(row);
				return {
					jobId: row.jobId,
					version: row.version,
					attemptId: row.attemptId,
					provider: row.provider,
					leaseToken: row.leaseToken,
					repairCount: row.repairCount,
					staleAgeMinutes: row.staleAgeMinutes,
					submissionAgeMs: row.submissionAgeMs,
					...(row.providerTaskId ? { providerTaskId: row.providerTaskId } : {}),
					...(row.statusUrl ? { statusUrl: row.statusUrl } : {}),
					...(row.resultUrl ? { resultUrl: row.resultUrl } : {}),
					...(row.providerModelId === KIE_LAYER_MODEL
						? { providerModelId: row.providerModelId }
						: {}),
					...(phaseOwner ? { phaseOwner } : {}),
					...(completion ? { completion } : {}),
				};
			});
		},
		async recordReconciled(lease, snapshot, result) {
			const terminalFailure = snapshot.status === "FAILED" || snapshot.status === "CANCELED";
			const commit = async (tx: MediaMutation): Promise<OutboxCommitResult> => {
				if (options.afterAttemptRead && "generationAttempt" in tx) {
					await tx.generationAttempt.findUnique({ where: { id: lease.attemptId } });
					await options.afterAttemptRead();
				}
				const state = await lockGenerationReconciliation(lease, tx);
				if (!state) return { outboxCommitted: false };
				if (state.lost) return { outboxCommitted: false, ...state.lost };
				const { attempt } = state;
				if (
					snapshot.providerTaskId !== attempt.providerTaskId ||
					lease.jobId !== attempt.jobId ||
					lease.provider !== attempt.provider
				)
					throw new Error("RECONCILIATION_TASK_MISMATCH");
				// Supplier occupancy can end while billing/output reconciliation
				// still needs frozen credits. Only authenticated retrieval writes this.
				const providerTerminalEvidence = createRetrievedProviderTerminalEvidence(attempt, snapshot);
				const kieImageFailure =
					terminalFailure &&
					attempt.provider === "kie" &&
					attempt.productKey.startsWith("image-") &&
					(attempt.fundingSource === "CREDITS" || Boolean(result.confirmedZeroCostRejection));
				const manual =
					attempt.status === "NEEDS_RECONCILIATION" || attempt.jobStatus === "NEEDS_RECONCILIATION";
				if (kieImageFailure && !manual && "generationAttempt" in tx) {
					const staged = await stageRetrievedKieFailure(tx, attempt, snapshot, result, "poll");
					if (staged) return staged;
				}
				const diagnostic = retrievedFailureDiagnostic(attempt, snapshot, result);
				const rejection = result.confirmedZeroCostRejection;
				if (diagnostic) {
					attempt.errorSnapshot = withProviderDiagnostic(
						attempt.errorSnapshot,
						diagnostic,
						attempt,
					) as Prisma.JsonValue;
				}
				if (providerTerminalEvidence) {
					const previous = objectRecord(attempt.responseSnapshot);
					const conflictingTerminal =
						previous?.providerTerminalEvidence !== undefined &&
						readProviderTerminalEvidence(previous.providerTerminalEvidence, attempt)?.status !==
							providerTerminalEvidence.status;
					// A submission ACK can precede the first result and have no output count.
					// Fill only a missing count from the same authenticated rejection.
					const observedEmpty =
						providerTerminalEvidence.status === "FAILED" &&
						rejection?.source === "record-info" &&
						rejection.taskId === attempt.providerTaskId &&
						(!rejection.model || rejection.model === attempt.providerModelId) &&
						rejection.observedAt === providerTerminalEvidence.verifiedAt &&
						rejection.outputCount === 0 &&
						result.outputs.length === 0;
					attempt.responseSnapshot = {
						...previous,
						...((!previous && attempt.responseSnapshot !== null) || conflictingTerminal
							? { zeroCostRejectionConflict: true, kieOutputConflict: true }
							: {}),
						...(observedEmpty &&
						previous?.outputCount === undefined &&
						previous?.outputs === undefined &&
						(previous || attempt.responseSnapshot === null)
							? { outputCount: 0 }
							: {}),
						providerTerminalEvidence: conflictingTerminal
							? previous.providerTerminalEvidence
							: providerTerminalEvidence,
					} as Prisma.JsonValue;
				}
				const envelope =
					!manual && snapshot.status === "SUCCEEDED"
						? createOutputTransferEnvelope(mediaKindForJob(attempt.productKey), result.outputs)
						: null;
				// Only the existing lease may advance the attempt. Pending polls keep
				// prior charges and a callback arriving during retrieval keeps its due time.
				if (!manual && !terminalFailure && (snapshot.status !== "SUCCEEDED" || envelope)) {
					const now = new Date();
					const changed = await recordGenerationPoll(
						{
							attemptId: attempt.id,
							jobId: attempt.jobId,
							providerTaskId: snapshot.providerTaskId,
							leaseToken: lease.leaseToken,
							status: envelope ? "SUCCEEDED" : snapshot.status === "RUNNING" ? "RUNNING" : null,
							progress: result.progress,
							response: responseSnapshotForResult(result, attempt),
							providerCostMicros: providerCostForResult(result, attempt),
							next: envelope
								? null
								: attempt.callbackPending
									? now
									: new Date(
											now.getTime() +
												generationPollingDelaySeconds(attempt.submittedAt, now) * 1000,
										),
						},
						tx,
					);
					if (!changed) return { outboxCommitted: false };
					await options.afterAttemptUpdate?.();
					if (!envelope) return { outboxCommitted: false };
					const event = await queueSuccessfulGeneration(
						{ jobId: attempt.jobId, attemptId: attempt.id, transfer: envelope, source: "provider" },
						tx,
					);
					return { outboxCommitted: event.inserted };
				}
				// A manual hold or missing output requires the full evidence protocol.
				if (!("generationAttempt" in tx)) throw new ModelTransactionRequired();
				if (diagnostic || providerTerminalEvidence) {
					await tx.generationAttempt.update({
						where: { id: attempt.id },
						data: {
							...(providerTerminalEvidence
								? { responseSnapshot: attempt.responseSnapshot as Prisma.InputJsonValue }
								: {}),
							...(diagnostic
								? { errorSnapshot: attempt.errorSnapshot as Prisma.InputJsonValue }
								: {}),
						},
					});
				}
				if (manual) {
					await tx.generationAttempt.updateMany({
						where: {
							AND: { job: { executionEngine: "legacy" } },
							id: attempt.id,
							reconcileLeaseToken: lease.leaseToken,
						},
						data: { reconcileLeaseToken: null, reconcileLeasedUntil: null, nextReconcileAt: null },
					});
					return { outboxCommitted: false };
				}
				if (kieImageFailure && rejection) {
					await moveAttemptToManualReconciliation(tx, {
						attempt,
						jobStatus: attempt.jobStatus,
						code: "RECONCILIATION_TERMINAL_UNVERIFIED",
						attemptStatuses: ["SUBMISSION_UNCERTAIN", "SUBMITTED", "RUNNING"],
						jobStatuses: ["SUBMITTING", "PROVIDER_PENDING", "PROVIDER_RUNNING"],
						action: "MEDIA_KIE_ZERO_COST_REJECTION_CONFLICT",
						kieRejection: {
							evidence: rejection,
							previousProviderCostMicros: attempt.providerCostMicros?.toString() ?? null,
						},
						uncertainSubmission: true,
						reconcileLeaseToken: lease.leaseToken,
					});
					return { outboxCommitted: false };
				}
				// Image Pass reservations depend on usable delivery, not supplier cost.
				const passReservation =
					terminalFailure &&
					result.outputs.length === 0 &&
					attempt.fundingSource === "IMAGE_PASS" &&
					providerTerminalEvidence &&
					lease.providerTaskId === attempt.providerTaskId
						? await getGenerationFundingReservation(attempt.jobId, tx)
						: null;
				const imagePassFailure =
					passReservation?.fundingSource === "IMAGE_PASS" && passReservation.status === "ACTIVE"
						? "IMAGE_PASS_PROVIDER_FAILED_CONFIRMED"
						: undefined;
				const knownFailure = kieImageFailure
					? null
					: (confirmedTechnicalFailureCode(snapshot, result) ?? imagePassFailure);
				if (snapshot.status === "SUCCEEDED") {
					await transitionTerminalSuccessWithoutMedia(tx, {
						attemptId: attempt.id,
						jobId: attempt.jobId,
						errorSnapshot: attempt.errorSnapshot,
						responseSnapshot: responseSnapshotForResult(result, attempt),
						reconcileLeaseToken: lease.leaseToken,
						attemptData: {
							progress: result.progress,
							providerCostMicros: providerCostForResult(result, attempt),
						},
					});
					return { outboxCommitted: false };
				}
				const changed = await tx.generationAttempt.updateMany({
					where: {
						AND: { job: { executionEngine: "legacy" } },
						id: attempt.id,
						reconcileLeaseToken: lease.leaseToken,
					},
					data: {
						status: knownFailure ? "FAILED" : "NEEDS_RECONCILIATION",
						progress: result.progress,
						responseSnapshot: responseSnapshotForResult(result, attempt) as Prisma.InputJsonValue,
						providerCostMicros: providerCostForResult(result, attempt),
						uncertainSubmission: !knownFailure,
						errorSnapshot: knownFailure
							? {
									...allowlistedUncertaintyEvidence(attempt.errorSnapshot),
									code: knownFailure,
									retryable: imagePassFailure === undefined,
								}
							: manualReconciliationErrorSnapshot(
									attempt.errorSnapshot,
									"RECONCILIATION_TERMINAL_UNVERIFIED",
								),
						reconcileLeaseToken: null,
						reconcileLeasedUntil: null,
						completedAt: knownFailure ? new Date() : undefined,
						nextReconcileAt: null,
					},
				});
				if (changed.count !== 1) return { outboxCommitted: false };
				await options.afterAttemptUpdate?.();
				let outboxCommitted = false;
				if (knownFailure) {
					const jobChanged = await tx.generationJob.updateMany({
						where: {
							executionEngine: "legacy",
							id: attempt.jobId,
							status: { in: ["SUBMITTING", "PROVIDER_PENDING", "PROVIDER_RUNNING"] },
						},
						data: {
							status: "FINALIZING",
							failureCode: knownFailure,
							version: { increment: 1 },
						},
					});
					if (jobChanged.count !== 1) throw new Error("TECHNICAL_FAILURE_JOB_STATE_CONFLICT");
					const inserted = await tx.outboxEvent.createMany({
						skipDuplicates: true,
						data: {
							eventType: "GENERATION_SETTLE",
							aggregateType: "GENERATION_JOB",
							aggregateId: attempt.jobId,
							dedupeKey: `generation-settle:${attempt.jobId}`,
							payload: { jobId: attempt.jobId },
						},
					});
					outboxCommitted = inserted.count > 0;
				} else {
					const reservation = await getGenerationFundingReservation(lease.jobId, tx);
					if (!reservation || reservation.status !== "ACTIVE") {
						throw new Error("UNCERTAIN_RESERVATION_NOT_ACTIVE");
					}
					const jobChanged = await tx.generationJob.updateMany({
						where: {
							executionEngine: "legacy",
							id: lease.jobId,
							status: { in: ["SUBMITTING", "PROVIDER_PENDING", "PROVIDER_RUNNING"] },
						},
						data: {
							status: "NEEDS_RECONCILIATION",
							failureCode: "RECONCILIATION_TERMINAL_UNVERIFIED",
							version: { increment: 1 },
						},
					});
					if (jobChanged.count !== 1) {
						throw new Error("UNVERIFIED_RECONCILIATION_JOB_STATE_CONFLICT");
					}
					await tx.auditLog.create({
						data: {
							action: "MEDIA_RECONCILIATION_TERMINAL_UNVERIFIED",
							targetType: "GENERATION_ATTEMPT",
							targetId: attempt.id,
							metadata: {
								jobId: lease.jobId,
								providerStatus: snapshot.status,
								...fundingReservationAuditMetadata(reservation, true),
								pageAdmin: true,
							},
						},
					});
				}
				return { outboxCommitted };
			};
			return terminalFailure || options.afterAttemptRead || options.afterAttemptUpdate
				? database.$transaction(commit)
				: runMediaMutation(database, commit, "default");
		},
		async releaseReconciliationLease(lease, code, retryAt) {
			await database.$transaction(async (tx) => {
				const state = await lockGenerationReconciliation(lease, tx);
				if (!state || state.lost) return;
				const { attempt } = state;
				const changed = await tx.generationAttempt.updateMany({
					where: {
						AND: { job: { executionEngine: "legacy" } },
						id: lease.attemptId,
						reconcileLeaseToken: lease.leaseToken,
					},
					data: {
						errorSnapshot: reconciliationErrorSnapshot(attempt.errorSnapshot, code),
						reconcileLeaseToken: null,
						reconcileLeasedUntil: null,
						nextReconcileAt: attempt.callbackPending ? new Date() : retryAt,
					},
				});
				if (changed.count === 1 && lease.repairCount >= 5) {
					await tx.auditLog.create({
						data: {
							action: "MEDIA_RECONCILIATION_REPEATED",
							targetType: "GENERATION_ATTEMPT",
							targetId: lease.attemptId,
							metadata: { repairCount: lease.repairCount, code, pageAdmin: true },
						},
					});
				}
			});
		},
		async markUncertainForManualReconciliation(
			lease,
			code = "SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
		) {
			await database.$transaction(async (tx) => {
				// The no-task-ID deadline is checked again after acquiring the row lock.
				// A concurrent accepted identity or application clock skew must not escalate it.
				const locked = await tx.$queryRaw<Array<{ id: string }>>`
					SELECT "id" FROM "generation_attempt"
					WHERE "id" = ${lease.attemptId} AND "reconcileLeaseToken" = ${lease.leaseToken}
					AND (${Boolean(lease.providerTaskId)} OR ("providerTaskId" IS NULL
					 AND "submittedAt" <= clock_timestamp() - INTERVAL '30 minutes')) FOR UPDATE`;
				if (locked.length !== 1) return;
				if (!(await generationPhaseIsCurrent(lease.attemptId, lease.phaseOwner, tx))) return;
				const attempt = await tx.generationAttempt.findFirst({
					where: {
						AND: { job: { executionEngine: "legacy" } },
						id: lease.attemptId,
						reconcileLeaseToken: lease.leaseToken,
						status: { in: ["SUBMISSION_UNCERTAIN", "SUBMITTED", "RUNNING"] },
					},
					select: { errorSnapshot: true },
				});
				if (!attempt) return;
				const reservation = await getGenerationFundingReservation(lease.jobId, tx);
				const changed = await tx.generationAttempt.updateMany({
					where: {
						AND: { job: { executionEngine: "legacy" } },
						id: lease.attemptId,
						reconcileLeaseToken: lease.leaseToken,
						status: { in: ["SUBMISSION_UNCERTAIN", "SUBMITTED", "RUNNING"] },
					},
					data: {
						status: "NEEDS_RECONCILIATION",
						errorSnapshot: manualReconciliationErrorSnapshot(attempt.errorSnapshot, code),
						reconcileLeaseToken: null,
						reconcileLeasedUntil: null,
						nextReconcileAt: null,
					},
				});
				if (changed.count !== 1) return;
				const jobChanged = await tx.generationJob.updateMany({
					where: {
						executionEngine: "legacy",
						id: lease.jobId,
						status: { in: ["SUBMITTING", "PROVIDER_PENDING", "PROVIDER_RUNNING"] },
					},
					data: {
						status: "NEEDS_RECONCILIATION",
						failureCode: safeRecoveryCode(code),
						version: { increment: 1 },
					},
				});
				if (jobChanged.count !== 1) throw new Error("UNCERTAIN_JOB_STATE_CONFLICT");
				if (!reservation || reservation.status !== "ACTIVE") {
					throw new Error("UNCERTAIN_RESERVATION_NOT_ACTIVE");
				}
				await tx.auditLog.create({
					data: {
						action:
							safeRecoveryCode(code) === "PROVIDER_RECOVERY_UNAVAILABLE"
								? "MEDIA_PROVIDER_RECOVERY_UNAVAILABLE"
								: "MEDIA_SUBMISSION_NEEDS_RECONCILIATION",
						targetType: "GENERATION_ATTEMPT",
						targetId: lease.attemptId,
						metadata: {
							jobId: lease.jobId,
							repairCount: lease.repairCount,
							code: safeRecoveryCode(code),
							...fundingReservationAuditMetadata(reservation, true),
							pageAdmin: true,
						},
					},
				});
			});
		},
	};
}
export const databaseReconciliationStore: GenerationPollingStore =
	createDatabaseReconciliationStore(db);

function deterministicFraction(value: string): number {
	let hash = 0;
	for (const character of value) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
	return hash / 0x1_0000_0000;
}

type QuotedRouteUnavailableCode = "QUOTED_INPUT_UNSUPPORTED" | "QUOTED_ROUTE_UNAVAILABLE";

function quotedExecutableRoutes(
	job: {
		productKey: string;
		catalogVersion: string;
		pricingVersion: string;
		inputSnapshot: unknown;
		pricingSnapshot: unknown;
		quote?: { costMicros: bigint };
	},
	enabledProviders: ReadonlySet<ProviderKey>,
):
	| { kind: "RESOLVED"; entry: ReturnType<typeof getCatalogEntry>; routes: CatalogRoute[] }
	| { kind: "UNAVAILABLE"; code: QuotedRouteUnavailableCode; diagnosticRoute?: CatalogRoute } {
	const entry = getCatalogEntry(job.productKey as ProductModelKey);
	if (!entry) return { kind: "UNAVAILABLE", code: "QUOTED_ROUTE_UNAVAILABLE" };
	const pair = objectRecord(job.inputSnapshot)?.referenceAssetId !== undefined;
	if (
		!isCatalogInputSupported(entry, job.inputSnapshot) ||
		(pair && !supportsReferencePair(job.productKey))
	) {
		return {
			kind: "UNAVAILABLE",
			code: "QUOTED_INPUT_UNSUPPORTED",
			diagnosticRoute: entry.routes[0],
		};
	}
	// Never infer a paid route from today's catalog. A missing or invalid frozen
	// quote requires reconciliation, with the existing reservation intact.
	const graph = parseRouteGraphSnapshot({
		productKey: job.productKey,
		catalogVersion: job.catalogVersion,
		pricingVersion: job.pricingVersion,
		routeGraph: objectRecord(job.pricingSnapshot)?.routeGraph,
	});
	const diagnosticRoute = graph?.allowedRoutes[0] ?? entry.routes[0];
	if (
		graph &&
		job.quote?.costMicros !== undefined &&
		BigInt(graph.maximumRouteCostMicros) <= job.quote.costMicros
	) {
		// A frozen model may outlive a catalog listing. The static dispatch
		// manifest and live provider set still limit every new attempt.
		const routes = graph.allowedRoutes.filter(
			(route) =>
				route.provider !== "openrouter" &&
				(!pair || (route.provider === "kie" && route.providerModelId !== KIE_LAYER_MODEL)) &&
				enabledProviders.has(route.provider) &&
				isStaticDispatchRoute(entry.mediaKind, route.provider, route.providerModelId),
		);
		if (routes.length) return { kind: "RESOLVED", entry, routes };
	}
	return { kind: "UNAVAILABLE", code: "QUOTED_ROUTE_UNAVAILABLE", diagnosticRoute };
}

async function markQuotedRouteUnavailable(
	database: Prisma.TransactionClient | PrismaClient,
	input: {
		jobId: string;
		code: QuotedRouteUnavailableCode | "DISPATCH_ROUTE_MISMATCH";
		diagnosticRoute?: CatalogRoute;
	},
): Promise<void> {
	const job = await database.generationJob.findUnique({
		where: { executionEngine: "legacy", id: input.jobId },
		include: {
			attempts: { orderBy: { attemptNumber: "desc" }, take: 1 },
			reservation: { select: { id: true, amount: true, status: true } },
		},
	});
	if (!job || !["RESERVED", "DISPATCH_QUEUED"].includes(job.status)) return;
	const reservation = await getGenerationFundingReservation(
		job.id,
		database,
		job.reservation ?? null,
	);
	if (!reservation || reservation.status !== "ACTIVE") {
		throw new Error("UNCERTAIN_RESERVATION_NOT_ACTIVE");
	}
	const jobChanged = await database.generationJob.updateMany({
		where: {
			executionEngine: "legacy",
			id: job.id,
			status: { in: ["RESERVED", "DISPATCH_QUEUED"] },
		},
		data: {
			status: "NEEDS_RECONCILIATION",
			failureCode: input.code,
			version: { increment: 1 },
		},
	});
	if (jobChanged.count !== 1) return;
	const attempt = job.attempts[0];
	if (attempt?.status === "CREATED") {
		await database.generationAttempt.updateMany({
			where: { AND: { job: { executionEngine: "legacy" } }, id: attempt.id, status: "CREATED" },
			data: {
				status: "NEEDS_RECONCILIATION",
				uncertainSubmission: false,
				errorSnapshot: manualReconciliationErrorSnapshot(attempt.errorSnapshot, input.code),
				nextReconcileAt: null,
			},
		});
	} else if (!attempt && input.diagnosticRoute) {
		await database.generationAttempt.create({
			data: {
				jobId: job.id,
				attemptNumber: 1,
				provider: input.diagnosticRoute.provider,
				providerModelId: input.diagnosticRoute.providerModelId,
				status: "NEEDS_RECONCILIATION",
				uncertainSubmission: false,
				requestSnapshot: {
					catalogRoute: input.diagnosticRoute.provider,
					routeUnavailable: true,
				} as Prisma.InputJsonValue,
				errorSnapshot: manualReconciliationErrorSnapshot({}, input.code),
			},
		});
	}
	await database.auditLog.create({
		data: {
			action: "MEDIA_DISPATCH_ROUTE_UNAVAILABLE",
			targetType: "GENERATION_JOB",
			targetId: job.id,
			metadata: {
				code: input.code,
				...fundingReservationAuditMetadata(reservation, true),
				pageAdmin: true,
			},
		},
	});
}

async function requeueDispatchBlockedByKillSwitch(
	tx: Prisma.TransactionClient,
	job: { id: string; version: number; status: string },
): Promise<boolean> {
	const changed = await tx.generationJob.updateMany({
		where: {
			executionEngine: "legacy",
			id: job.id,
			version: job.version,
			status: { in: ["RESERVED", "DISPATCH_QUEUED"] },
		},
		data: { version: { increment: 1 } },
	});
	if (changed.count !== 1) return false;
	const version = job.version + 1;
	await tx.outboxEvent.upsert({
		where: { dedupeKey: `generation-dispatch-kill-switch:${job.id}:${version}` },
		create: {
			eventType: "GENERATION_DISPATCH",
			aggregateType: "GENERATION_JOB",
			aggregateId: job.id,
			dedupeKey: `generation-dispatch-kill-switch:${job.id}:${version}`,
			payload: { jobId: job.id, version },
		},
		update: {},
	});
	return true;
}

function guestDispatchChecksPass(
	job: DispatchJob,
	trial: DispatchTrial,
	config: ReturnType<typeof getGuestMediaConfig>,
): boolean {
	const { checkedAt, riskExpiresAt, reservedMicros, consumedMicros, hardLimitMicros } = trial;
	return (
		config.enabled &&
		config.promotionPeriod === trial.promotionPeriod &&
		job.serviceClass === "GUEST_SLOW" &&
		job.status === "DISPATCH_QUEUED" &&
		objectRecord(job.inputSnapshot)?.referenceAssetId === undefined &&
		isGuestTrialModel(job.productKey, objectRecord(job.inputSnapshot)?.skuKey) &&
		job.guestTrialId === trial.id &&
		job.ownerId === trial.ownerId &&
		job.creditsReserved > 0n &&
		job.creditsReserved === trial.sponsorCredits &&
		job.quote.costMicros === trial.frozenQuotedRiskMicros &&
		trial.currentJobId === job.id &&
		trial.consumedJobId === null &&
		trial.eligibility === "IN_FLIGHT" &&
		trial.riskState === "HELD" &&
		trial.providerBoundaryAt === null &&
		trial.expiresAt > checkedAt &&
		(!job.dispatchEligibleAt || job.dispatchEligibleAt <= checkedAt) &&
		riskExpiresAt !== null &&
		riskExpiresAt > checkedAt &&
		reservedMicros !== null &&
		reservedMicros >= trial.frozenQuotedRiskMicros &&
		consumedMicros !== null &&
		(hardLimitMicros === null || reservedMicros + consumedMicros <= hardLimitMicros) &&
		(config.riskBudgetMicros === null || reservedMicros + consumedMicros <= config.riskBudgetMicros)
	);
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function safeResponseSnapshot(
	value: unknown,
	identity: ProviderAttemptIdentity,
): Prisma.InputJsonValue {
	const record = objectRecord(value);
	const providerTerminalEvidence = readProviderTerminalEvidence(
		record?.providerTerminalEvidence,
		identity,
	);
	const outputCount = Array.isArray(record?.outputs)
		? record.outputs.length
		: typeof record?.outputCount === "number" &&
			  Number.isSafeInteger(record.outputCount) &&
			  record.outputCount >= 0
			? record.outputCount
			: 0;
	return {
		providerCharged: record?.providerCharged === true,
		outputCount,
		...(providerTerminalEvidence ? { providerTerminalEvidence } : {}),
	};
}

function mediaKindForJob(productKey: string): "image" | "video" {
	const entry = getCatalogEntry(productKey as ProductModelKey);
	if (!entry) throw new Error("Catalog product is unavailable for output transfer");
	return entry.mediaKind;
}

type AttemptState =
	| "CREATED"
	| "SUBMISSION_UNCERTAIN"
	| "SUBMITTED"
	| "RUNNING"
	| "NEEDS_RECONCILIATION"
	| "SUCCEEDED"
	| "FAILED"
	| "CANCELED";
type JobState =
	| "RESERVED"
	| "DISPATCH_QUEUED"
	| "SUBMITTING"
	| "PROVIDER_PENDING"
	| "PROVIDER_RUNNING"
	| "NEEDS_RECONCILIATION"
	| "FINALIZING"
	| "SUCCEEDED"
	| "FAILED"
	| "CANCELED";

async function completeProviderWebhookEvent(
	tx: Prisma.TransactionClient,
	claim: { eventId: string; processingToken: string },
	failureReason?: string,
): Promise<void> {
	await tx.providerWebhookEvent.updateMany({
		where: { id: claim.eventId, processingToken: claim.processingToken },
		data: {
			status: "PROCESSED",
			...(failureReason ? { failureReason } : {}),
			processedAt: new Date(),
			processingToken: null,
			processingLeasedUntil: null,
		},
	});
}

async function moveAttemptToManualReconciliation(
	tx: Prisma.TransactionClient,
	input: {
		attempt: { id: string; jobId: string; status: string; errorSnapshot: unknown };
		jobStatus: string;
		code: string;
		attemptStatuses: readonly AttemptState[];
		jobStatuses: readonly JobState[];
		action: string;
		uncertainSubmission: boolean;
		reconcileLeaseToken?: string;
		kieRejection?: {
			evidence: KieZeroCostRejectionEvidence;
			previousProviderCostMicros: string | null;
		};
	},
): Promise<boolean> {
	if (!input.attemptStatuses.includes(input.attempt.status as AttemptState)) return false;
	if (!input.jobStatuses.includes(input.jobStatus as JobState)) return false;
	const reservation = await getGenerationFundingReservation(input.attempt.jobId, tx);
	if (!reservation || reservation.status !== "ACTIVE") {
		throw new Error("UNCERTAIN_RESERVATION_NOT_ACTIVE");
	}
	const jobChanged = await tx.generationJob.updateMany({
		where: {
			executionEngine: "legacy",
			id: input.attempt.jobId,
			status: { in: [...input.jobStatuses] },
		},
		data: {
			status: "NEEDS_RECONCILIATION",
			failureCode: safeRecoveryCode(input.code),
			version: { increment: 1 },
		},
	});
	if (jobChanged.count !== 1) return false;
	const attemptChanged = await tx.generationAttempt.updateMany({
		where: {
			AND: { job: { executionEngine: "legacy" } },
			id: input.attempt.id,
			status: { in: [...input.attemptStatuses] },
			...(input.reconcileLeaseToken ? { reconcileLeaseToken: input.reconcileLeaseToken } : {}),
		},
		data: {
			status: "NEEDS_RECONCILIATION",
			uncertainSubmission: input.uncertainSubmission,
			errorSnapshot: manualReconciliationErrorSnapshot(input.attempt.errorSnapshot, input.code),
			reconcileLeaseToken: null,
			reconcileLeasedUntil: null,
			nextReconcileAt: null,
		},
	});
	if (attemptChanged.count !== 1) {
		throw new Error("MANUAL_RECONCILIATION_ATTEMPT_STATE_CONFLICT");
	}
	await tx.auditLog.create({
		data: {
			action: input.action,
			targetType: "GENERATION_ATTEMPT",
			targetId: input.attempt.id,
			metadata: {
				jobId: input.attempt.jobId,
				code: safeRecoveryCode(input.code),
				...fundingReservationAuditMetadata(reservation, true),
				...(input.kieRejection ? { kieRejection: input.kieRejection } : {}),
				pageAdmin: true,
			},
		},
	});
	return true;
}

async function recoverManualProviderSuccess(
	tx: Prisma.TransactionClient,
	input: {
		attempt: {
			id: string;
			jobId: string;
			status: string;
			progress: number | null;
			provider: string;
			providerTaskId: string | null;
			providerCostMicros: bigint | null;
			responseSnapshot: unknown;
		};
		job: { status: string };
		result: {
			progress: number | null;
			providerCostMicros: number | null;
			providerCharged: boolean;
			outputs: ProviderOutput[];
		};
		envelope: OutputTransferEnvelope;
		providerEvent?: {
			canonicalTime: Date;
			occurredAt?: Date;
			receivedAt: Date;
			sequence?: bigint;
		};
	},
): Promise<void> {
	if (
		input.attempt.status !== "NEEDS_RECONCILIATION" ||
		input.job.status !== "NEEDS_RECONCILIATION"
	) {
		throw new Error("MANUAL_RECOVERY_STATE_CONFLICT");
	}
	const reservation = await getGenerationFundingReservation(input.attempt.jobId, tx);
	if (!reservation || reservation.status !== "ACTIVE") {
		throw new Error("UNCERTAIN_RESERVATION_NOT_ACTIVE");
	}
	const attemptChanged = await tx.generationAttempt.updateMany({
		where: {
			AND: { job: { executionEngine: "legacy" } },
			id: input.attempt.id,
			status: "NEEDS_RECONCILIATION",
		},
		data: {
			status: "SUCCEEDED",
			progress:
				input.result.progress === null
					? input.attempt.progress
					: Math.max(input.attempt.progress ?? 0, Math.min(100, Math.round(input.result.progress))),
			providerCostMicros: providerCostForResult(input.result, input.attempt),
			responseSnapshot: responseSnapshotForResult(
				input.result,
				input.attempt,
			) as Prisma.InputJsonValue,
			uncertainSubmission: false,
			errorSnapshot: {},
			...(input.providerEvent
				? {
						lastProviderEventAt: input.providerEvent.canonicalTime,
						lastProviderOccurredAt: input.providerEvent.occurredAt,
						lastProviderReceivedAt: input.providerEvent.receivedAt,
						lastProviderSequence: input.providerEvent.sequence,
					}
				: {}),
			reconcileLeaseToken: null,
			reconcileLeasedUntil: null,
			nextReconcileAt: null,
			completedAt: new Date(),
		},
	});
	if (attemptChanged.count !== 1) throw new Error("MANUAL_RECOVERY_ATTEMPT_STATE_CONFLICT");
	await queueSuccessfulGeneration(
		{
			jobId: input.attempt.jobId,
			attemptId: input.attempt.id,
			transfer: input.envelope,
			source: "manual",
		},
		tx,
	);
	await tx.auditLog.create({
		data: {
			action: "MEDIA_PROVIDER_SUCCESS_RECOVERED",
			targetType: "GENERATION_ATTEMPT",
			targetId: input.attempt.id,
			metadata: {
				jobId: input.attempt.jobId,
				...fundingReservationAuditMetadata(reservation),
				outputCount: input.envelope.outputs.length,
				pageAdmin: true,
			},
		},
	});
}

async function transitionTerminalSuccessWithoutMedia(
	tx: Prisma.TransactionClient,
	input: {
		attemptId: string;
		jobId: string;
		errorSnapshot: unknown;
		responseSnapshot: Prisma.InputJsonValue;
		reconcileLeaseToken?: string;
		attemptData?: Prisma.GenerationAttemptUpdateManyMutationInput;
		reasonCode?: string;
	},
): Promise<void> {
	const reasonCode = safeRecoveryCode(input.reasonCode ?? "TERMINAL_SUCCESS_WITHOUT_MEDIA");
	const reservation = await getGenerationFundingReservation(input.jobId, tx);
	if (!reservation || reservation.status !== "ACTIVE") {
		throw new Error("UNCERTAIN_RESERVATION_NOT_ACTIVE");
	}
	const attemptChanged = await tx.generationAttempt.updateMany({
		where: {
			AND: { job: { executionEngine: "legacy" } },
			id: input.attemptId,
			status: { in: ["SUBMISSION_UNCERTAIN", "SUBMITTED", "RUNNING", "SUCCEEDED"] },
			...(input.reconcileLeaseToken ? { reconcileLeaseToken: input.reconcileLeaseToken } : {}),
		},
		data: {
			...(input.attemptData ?? {}),
			status: "NEEDS_RECONCILIATION",
			uncertainSubmission: true,
			errorSnapshot: manualReconciliationErrorSnapshot(input.errorSnapshot, reasonCode),
			responseSnapshot: input.responseSnapshot,
			reconcileLeaseToken: null,
			reconcileLeasedUntil: null,
			nextReconcileAt: null,
			completedAt: new Date(),
		},
	});
	if (attemptChanged.count !== 1) return;
	const jobChanged = await tx.generationJob.updateMany({
		where: {
			executionEngine: "legacy",
			id: input.jobId,
			status: { in: ["SUBMITTING", "PROVIDER_PENDING", "PROVIDER_RUNNING", "FINALIZING"] },
		},
		data: {
			status: "NEEDS_RECONCILIATION",
			failureCode: reasonCode,
			version: { increment: 1 },
		},
	});
	if (jobChanged.count !== 1) throw new Error("UNCERTAIN_JOB_STATE_CONFLICT");
	await tx.auditLog.create({
		data: {
			action: "MEDIA_TERMINAL_SUCCESS_WITHOUT_MEDIA",
			targetType: "GENERATION_ATTEMPT",
			targetId: input.attemptId,
			metadata: {
				jobId: input.jobId,
				...fundingReservationAuditMetadata(reservation, true),
				code: reasonCode,
				pageAdmin: true,
			},
		},
	});
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value === "string" || typeof value === "boolean") {
		return JSON.stringify(value);
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error("Provider request fingerprint is not JSON-safe");
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.filter((key) => record[key] !== undefined)
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
			.join(",")}}`;
	}
	throw new Error("Provider request fingerprint is not JSON-safe");
}

function safeUncertainRecoveryEvidence(
	attempt: ProviderDiagnosticIdentity,
	evidence: UncertainSubmissionEvidence,
): Prisma.GenerationAttemptUpdateInput {
	const providerTaskId = boundedString(evidence.providerTaskId, 512);
	const reconciliationEndpoints = safeReconciliationEndpoints(
		attempt.provider,
		providerTaskId,
		evidence,
	);
	const submissionToken = boundedString(evidence.submissionToken, 256);
	const identity = { ...attempt, providerTaskId: providerTaskId ?? attempt.providerTaskId };
	return {
		...(providerTaskId ? { providerTaskId } : {}),
		...reconciliationEndpoints,
		...(submissionToken ? { submissionToken } : {}),
		errorSnapshot: withProviderDiagnostic(
			{
				classification: evidence.classification,
				phase: evidence.phase,
				...(evidence.statusCode !== undefined ? { statusCode: evidence.statusCode } : {}),
				...(evidence.providerStatus ? { providerStatus: evidence.providerStatus } : {}),
				...(evidence.providerIdempotencySupported !== undefined
					? { providerIdempotencySupported: evidence.providerIdempotencySupported }
					: {}),
			},
			evidence.failure ? submissionFailureDiagnostic(identity, evidence.failure) : null,
			identity,
		) as Prisma.InputJsonValue,
	};
}

function reconciliationErrorSnapshot(existing: unknown, code: string): Prisma.InputJsonValue {
	return {
		...allowlistedUncertaintyEvidence(existing),
		lastReconciliationCode: safeRecoveryCode(code),
	};
}

function manualReconciliationErrorSnapshot(existing: unknown, code: string): Prisma.InputJsonValue {
	return {
		...allowlistedUncertaintyEvidence(existing),
		code: safeRecoveryCode(code),
		retryable: false,
		manualResolution: true,
	};
}

function allowlistedUncertaintyEvidence(existing: unknown): Prisma.InputJsonObject {
	const record = objectRecord(existing);
	if (!record) return {};
	const evidence: Record<string, Prisma.InputJsonValue> = {};
	const diagnostic = parseProviderDiagnostic(record.providerDiagnostic);
	if (diagnostic) evidence.providerDiagnostic = { ...diagnostic };
	if (
		record.classification === "ambiguous_http" ||
		record.classification === "malformed_2xx" ||
		record.classification === "transport"
	) {
		evidence.classification = record.classification;
	}
	if (record.phase === "pre_send" || record.phase === "post_send") evidence.phase = record.phase;
	if (
		typeof record.statusCode === "number" &&
		Number.isInteger(record.statusCode) &&
		record.statusCode >= 100 &&
		record.statusCode <= 599
	) {
		evidence.statusCode = record.statusCode;
	}
	if (
		record.providerStatus === "UNKNOWN" ||
		record.providerStatus === "QUEUED" ||
		record.providerStatus === "RUNNING" ||
		record.providerStatus === "SUCCEEDED" ||
		record.providerStatus === "FAILED" ||
		record.providerStatus === "CANCELED"
	) {
		evidence.providerStatus = record.providerStatus;
	}
	if (typeof record.providerIdempotencySupported === "boolean") {
		evidence.providerIdempotencySupported = record.providerIdempotencySupported;
	}
	return evidence;
}

function safeRecoveryCode(value: string): string {
	return /^[A-Z][A-Z0-9_]{0,127}$/u.test(value) ? value : "RECONCILIATION_RETRY";
}

function boundedString(value: string | undefined, maximumLength: number): string | undefined {
	return value && value.length <= maximumLength ? value : undefined;
}

function safeReconciliationEndpoints(
	provider: string,
	providerTaskId: string | undefined,
	endpoints: { statusUrl?: string; resultUrl?: string },
): { providerStatusUrl: string | null; providerResultUrl: string | null } {
	return {
		providerStatusUrl:
			safeProviderEndpoint(provider, "status", endpoints.statusUrl, providerTaskId) ?? null,
		providerResultUrl:
			safeProviderEndpoint(provider, "result", endpoints.resultUrl, providerTaskId) ?? null,
	};
}

function safeProviderEndpoint(
	provider: string,
	kind: "status" | "result",
	value: string | undefined,
	providerTaskId: string | undefined,
): string | undefined {
	const bounded = boundedString(value, 1_024);
	if (!bounded || bounded !== bounded.trim()) return undefined;
	if (provider === "kie") {
		if (kind !== "status" || !providerTaskId) return undefined;
		const expected = `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(providerTaskId)}`;
		return bounded === expected ? expected : undefined;
	}
	// Fal returns provider endpoints for both polling and result retrieval. Other adapters
	// reconstruct their official API URL from the task ID and must not persist a remote URL.
	if (provider !== "fal") return undefined;
	if (rawUrlAuthority(bounded)?.toLowerCase() !== "queue.fal.run") {
		return undefined;
	}
	let endpoint: URL;
	try {
		endpoint = new URL(bounded);
	} catch {
		return undefined;
	}
	if (
		endpoint.protocol !== "https:" ||
		endpoint.username ||
		endpoint.password ||
		endpoint.port ||
		endpoint.search ||
		endpoint.hash
	) {
		return undefined;
	}
	if (endpoint.hostname !== "queue.fal.run") return undefined;
	return endpoint.toString();
}

function rawUrlAuthority(value: string): string | undefined {
	const schemeSeparator = value.indexOf("://");
	if (schemeSeparator === -1) return undefined;
	const authorityStart = schemeSeparator + 3;
	const authorityEnd = value.slice(authorityStart).search(/[/?#]/u);
	return authorityEnd === -1
		? value.slice(authorityStart)
		: value.slice(authorityStart, authorityStart + authorityEnd);
}

function createSafetyAdapter(environment: NodeJS.ProcessEnv) {
	return createConfiguredImageSafetyAdapter(environment);
}

function webhookStatus(envelope: Prisma.JsonValue) {
	const rawStatus =
		typeof envelope === "object" && envelope !== null && !Array.isArray(envelope)
			? envelope.status
			: undefined;
	const status = typeof rawStatus === "string" ? rawStatus.toLowerCase() : "unknown";
	if (["succeeded", "successful", "completed"].includes(status)) return "SUCCEEDED" as const;
	if (["failed", "error"].includes(status)) return "FAILED" as const;
	if (["canceled", "cancelled"].includes(status)) return "CANCELED" as const;
	if (["running", "processing", "starting"].includes(status)) return "RUNNING" as const;
	if (["queued", "pending"].includes(status)) return "QUEUED" as const;
	return "UNKNOWN" as const;
}
