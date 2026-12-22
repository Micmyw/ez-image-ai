/**
 * Prisma Zod Generator - Single File (inlined)
 * Auto-generated. Do not edit.
 */

import * as z from 'zod';
// File: TransactionIsolationLevel.schema.ts

export const TransactionIsolationLevelSchema = z.enum(['ReadUncommitted', 'ReadCommitted', 'RepeatableRead', 'Serializable'])

export type TransactionIsolationLevel = z.infer<typeof TransactionIsolationLevelSchema>;

// File: UserScalarFieldEnum.schema.ts

export const UserScalarFieldEnumSchema = z.enum(['id', 'name', 'email', 'emailVerified', 'image', 'createdAt', 'updatedAt', 'role', 'banned', 'banReason', 'banExpires', 'onboardingComplete', 'paymentsCustomerId', 'locale', 'twoFactorEnabled', 'lastActiveOrganizationId', 'isAnonymous', 'registrationAttribution', 'pvuvAnalyticsUntil'])

export type UserScalarFieldEnum = z.infer<typeof UserScalarFieldEnumSchema>;

// File: InviteRewardLinkScalarFieldEnum.schema.ts

export const InviteRewardLinkScalarFieldEnumSchema = z.enum(['ownerId', 'code', 'firstBrowserHash', 'previousBrowserHash', 'latestBrowserHash', 'createdAt'])

export type InviteRewardLinkScalarFieldEnum = z.infer<typeof InviteRewardLinkScalarFieldEnumSchema>;

// File: InviteRewardRegistrationScalarFieldEnum.schema.ts

export const InviteRewardRegistrationScalarFieldEnumSchema = z.enum(['inviteeId', 'inviterId', 'browserHash', 'rewardSlot', 'createdAt'])

export type InviteRewardRegistrationScalarFieldEnum = z.infer<typeof InviteRewardRegistrationScalarFieldEnumSchema>;

// File: GrowthEventScalarFieldEnum.schema.ts

export const GrowthEventScalarFieldEnumSchema = z.enum(['id', 'sessionHash', 'userId', 'internal', 'name', 'path', 'source', 'medium', 'campaign', 'device', 'productKind', 'errorCategory', 'diagnostics', 'createdAt'])

export type GrowthEventScalarFieldEnum = z.infer<typeof GrowthEventScalarFieldEnumSchema>;

// File: TrafficAggregateScalarFieldEnum.schema.ts

export const TrafficAggregateScalarFieldEnumSchema = z.enum(['hour', 'path', 'source', 'device', 'views'])

export type TrafficAggregateScalarFieldEnum = z.infer<typeof TrafficAggregateScalarFieldEnumSchema>;

// File: SessionScalarFieldEnum.schema.ts

export const SessionScalarFieldEnumSchema = z.enum(['id', 'expiresAt', 'ipAddress', 'userAgent', 'userId', 'impersonatedBy', 'activeOrganizationId', 'token', 'createdAt', 'updatedAt'])

export type SessionScalarFieldEnum = z.infer<typeof SessionScalarFieldEnumSchema>;

// File: AccountScalarFieldEnum.schema.ts

export const AccountScalarFieldEnumSchema = z.enum(['id', 'accountId', 'providerId', 'userId', 'accessToken', 'refreshToken', 'idToken', 'expiresAt', 'password', 'accessTokenExpiresAt', 'refreshTokenExpiresAt', 'scope', 'createdAt', 'updatedAt'])

export type AccountScalarFieldEnum = z.infer<typeof AccountScalarFieldEnumSchema>;

// File: VerificationScalarFieldEnum.schema.ts

export const VerificationScalarFieldEnumSchema = z.enum(['id', 'identifier', 'value', 'expiresAt', 'createdAt', 'updatedAt'])

export type VerificationScalarFieldEnum = z.infer<typeof VerificationScalarFieldEnumSchema>;

// File: PasskeyScalarFieldEnum.schema.ts

export const PasskeyScalarFieldEnumSchema = z.enum(['id', 'name', 'publicKey', 'userId', 'credentialID', 'counter', 'deviceType', 'backedUp', 'transports', 'aaguid', 'createdAt'])

export type PasskeyScalarFieldEnum = z.infer<typeof PasskeyScalarFieldEnumSchema>;

// File: TwoFactorScalarFieldEnum.schema.ts

export const TwoFactorScalarFieldEnumSchema = z.enum(['id', 'secret', 'backupCodes', 'verified', 'userId', 'failedVerificationCount', 'lockedUntil'])

export type TwoFactorScalarFieldEnum = z.infer<typeof TwoFactorScalarFieldEnumSchema>;

// File: OrganizationScalarFieldEnum.schema.ts

export const OrganizationScalarFieldEnumSchema = z.enum(['id', 'name', 'slug', 'logo', 'createdAt', 'metadata', 'paymentsCustomerId'])

export type OrganizationScalarFieldEnum = z.infer<typeof OrganizationScalarFieldEnumSchema>;

// File: MemberScalarFieldEnum.schema.ts

export const MemberScalarFieldEnumSchema = z.enum(['id', 'organizationId', 'userId', 'role', 'createdAt'])

export type MemberScalarFieldEnum = z.infer<typeof MemberScalarFieldEnumSchema>;

// File: InvitationScalarFieldEnum.schema.ts

export const InvitationScalarFieldEnumSchema = z.enum(['id', 'organizationId', 'email', 'role', 'status', 'expiresAt', 'inviterId', 'createdAt'])

export type InvitationScalarFieldEnum = z.infer<typeof InvitationScalarFieldEnumSchema>;

// File: PurchaseScalarFieldEnum.schema.ts

export const PurchaseScalarFieldEnumSchema = z.enum(['id', 'organizationId', 'userId', 'type', 'productKind', 'provider', 'customerId', 'subscriptionId', 'priceId', 'status', 'attribution', 'createdAt', 'updatedAt'])

export type PurchaseScalarFieldEnum = z.infer<typeof PurchaseScalarFieldEnumSchema>;

// File: ModerationIncidentScalarFieldEnum.schema.ts

export const ModerationIncidentScalarFieldEnumSchema = z.enum(['id', 'activeKey', 'provider', 'stage', 'status', 'lastErrorCode', 'failureCount', 'firstFailureAt', 'lastFailureAt', 'recoveredAt', 'acknowledgedAt', 'acknowledgedBy', 'alertedAt'])

export type ModerationIncidentScalarFieldEnum = z.infer<typeof ModerationIncidentScalarFieldEnumSchema>;

// File: ModerationIncidentTargetScalarFieldEnum.schema.ts

export const ModerationIncidentTargetScalarFieldEnumSchema = z.enum(['incidentId', 'targetType', 'targetId'])

export type ModerationIncidentTargetScalarFieldEnum = z.infer<typeof ModerationIncidentTargetScalarFieldEnumSchema>;

// File: ModerationReviewScalarFieldEnum.schema.ts

export const ModerationReviewScalarFieldEnumSchema = z.enum(['id', 'targetType', 'targetId', 'incidentId', 'provider', 'stage', 'status', 'bypassed', 'failureCount', 'attemptEpoch', 'observedFailures', 'lastErrorCode', 'firstFailureAt', 'lastFailureAt', 'updatedAt', 'resolvedAt', 'resolvedBy', 'resolutionReason', 'version'])

export type ModerationReviewScalarFieldEnum = z.infer<typeof ModerationReviewScalarFieldEnumSchema>;

// File: GenerationQuoteScalarFieldEnum.schema.ts

export const GenerationQuoteScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'submittedByUserId', 'productKey', 'catalogVersion', 'pricingVersion', 'credits', 'costMicros', 'inputSnapshot', 'pricingSnapshot', 'moderationDecision', 'moderationProvider', 'moderationRuleVersion', 'moderationReasonCode', 'inputFingerprint', 'createdAt', 'expiresAt'])

export type GenerationQuoteScalarFieldEnum = z.infer<typeof GenerationQuoteScalarFieldEnumSchema>;

// File: VideoExecutionScalarFieldEnum.schema.ts

export const VideoExecutionScalarFieldEnumSchema = z.enum(['jobId', 'workflowInstanceId', 'workflowSchemaVersion', 'startState', 'stage', 'modelContractVersion', 'stateVersion', 'startAttemptCount', 'nextStartAt', 'lastProgressAt', 'needsReviewReason', 'providerDeadlineAt', 'providerPollRound', 'inputReviewDeadlineAt', 'outputReviewDeadlineAt', 'inputReviewRound', 'outputReviewRound', 'stageData', 'queuedAt', 'inputReviewStartedAt', 'inputReviewCompletedAt', 'providerSubmitStartedAt', 'providerAcceptedAt', 'providerCompletedAt', 'storageStartedAt', 'storageCompletedAt', 'outputReviewStartedAt', 'outputReviewCompletedAt', 'finalizationStartedAt', 'readyAt', 'createdAt', 'updatedAt'])

export type VideoExecutionScalarFieldEnum = z.infer<typeof VideoExecutionScalarFieldEnumSchema>;

// File: GenerationJobScalarFieldEnum.schema.ts

export const GenerationJobScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'submittedByUserId', 'quoteId', 'idempotencyKey', 'productKey', 'catalogVersion', 'pricingVersion', 'creditsReserved', 'fundingSource', 'archivedCreditsCharged', 'archivedCreditsReleased', 'inputSnapshot', 'pricingSnapshot', 'executionEngine', 'status', 'serviceClass', 'dispatchEligibleAt', 'guestTrialId', 'version', 'failureCode', 'failureMessage', 'finalizationStage', 'finalizationRetryCount', 'finalizationErrorCode', 'nextFinalizeAt', 'createdAt', 'updatedAt', 'terminalAt', 'editSessionId', 'parentJobId'])

export type GenerationJobScalarFieldEnum = z.infer<typeof GenerationJobScalarFieldEnumSchema>;

// File: ImageEditSessionScalarFieldEnum.schema.ts

export const ImageEditSessionScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'rootAssetId', 'title', 'createdAt', 'updatedAt'])

export type ImageEditSessionScalarFieldEnum = z.infer<typeof ImageEditSessionScalarFieldEnumSchema>;

// File: GenerationAttemptScalarFieldEnum.schema.ts

export const GenerationAttemptScalarFieldEnumSchema = z.enum(['id', 'jobId', 'attemptNumber', 'provider', 'providerModelId', 'providerTaskId', 'providerStatusUrl', 'providerResultUrl', 'callbackTokenHash', 'submissionToken', 'status', 'providerCostMicros', 'progress', 'lastProviderEventAt', 'lastProviderOccurredAt', 'lastProviderReceivedAt', 'lastProviderSequence', 'uncertainSubmission', 'reconciliationCount', 'nextReconcileAt', 'reconcileLeaseToken', 'reconcileLeasedUntil', 'requestSnapshot', 'responseSnapshot', 'errorSnapshot', 'createdAt', 'updatedAt', 'submittedAt', 'completedAt'])

export type GenerationAttemptScalarFieldEnum = z.infer<typeof GenerationAttemptScalarFieldEnumSchema>;

// File: GenerationAttemptTransferEnvelopeScalarFieldEnum.schema.ts

export const GenerationAttemptTransferEnvelopeScalarFieldEnumSchema = z.enum(['attemptId', 'payload', 'createdAt', 'updatedAt'])

export type GenerationAttemptTransferEnvelopeScalarFieldEnum = z.infer<typeof GenerationAttemptTransferEnvelopeScalarFieldEnumSchema>;

// File: MediaAssetScalarFieldEnum.schema.ts

export const MediaAssetScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'kind', 'status', 'retentionClass', 'deleteAfter', 'watermarkVersion', 'watermarkedAt', 'cleanStagingDeletedAt', 'objectKey', 'mimeType', 'byteSize', 'width', 'height', 'durationMillis', 'checksum', 'storageEtag', 'storageVersionId', 'finalizedAt', 'outputTransferToken', 'outputTransferLeaseExpiresAt', 'outputStagingObjectKey', 'outputPromotionMultipartUploadId', 'sourceUrl', 'verificationEngine', 'videoCleanupCompletedAt', 'verificationGeneration', 'verificationAttemptCount', 'verificationProvider', 'verificationRuleVersion', 'verificationPolicyVersion', 'verificationProviderTaskId', 'verificationLeaseToken', 'verificationLeasedUntil', 'verificationNextAttemptAt', 'verificationDeadlineAt', 'verificationExhaustedAt', 'verificationValidUntil', 'verificationSubmissionToken', 'verificationSubmissionUncertain', 'verificationSubmittedAt', 'verificationCallbackReceivedAt', 'verificationLastErrorCode', 'createdAt', 'updatedAt', 'deletedAt'])

export type MediaAssetScalarFieldEnum = z.infer<typeof MediaAssetScalarFieldEnumSchema>;

// File: MediaOutputOriginScalarFieldEnum.schema.ts

export const MediaOutputOriginScalarFieldEnumSchema = z.enum(['assetId', 'url', 'archiveState', 'archiveChecksum', 'archiveBytes', 'archivedAt', 'leaseToken', 'leasedUntil', 'attempts', 'lastErrorCode', 'createdAt'])

export type MediaOutputOriginScalarFieldEnum = z.infer<typeof MediaOutputOriginScalarFieldEnumSchema>;

// File: MediaUploadSessionScalarFieldEnum.schema.ts

export const MediaUploadSessionScalarFieldEnumSchema = z.enum(['id', 'assetId', 'tokenHash', 'multipartUploadId', 'stagingObjectKey', 'stagedTerminalizationToken', 'promotionMultipartUploadId', 'promotionToken', 'finalizationToken', 'finalizationLeaseExpiresAt', 'legacyFinalizationToken', 'finalizationParts', 'status', 'expectedBytes', 'createdAt', 'expiresAt', 'completedAt', 'guestCapabilityVersion', 'guestOriginHash', 'guestExpectedSha256', 'guestCompletionConsumedAt'])

export type MediaUploadSessionScalarFieldEnum = z.infer<typeof MediaUploadSessionScalarFieldEnumSchema>;

// File: GenerationJobAssetScalarFieldEnum.schema.ts

export const GenerationJobAssetScalarFieldEnumSchema = z.enum(['id', 'jobId', 'assetId', 'assetChecksum', 'role', 'position', 'createdAt'])

export type GenerationJobAssetScalarFieldEnum = z.infer<typeof GenerationJobAssetScalarFieldEnumSchema>;

// File: AssetModerationResultScalarFieldEnum.schema.ts

export const AssetModerationResultScalarFieldEnumSchema = z.enum(['id', 'assetId', 'assetChecksum', 'verificationGeneration', 'attemptNumber', 'evidenceKind', 'provider', 'providerTaskId', 'ruleVersion', 'policyVersion', 'status', 'reasonCode', 'categories', 'rawEnvelope', 'validUntil', 'createdAt'])

export type AssetModerationResultScalarFieldEnum = z.infer<typeof AssetModerationResultScalarFieldEnumSchema>;

// File: GenerationRetryRequestScalarFieldEnum.schema.ts

export const GenerationRetryRequestScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'submittedByUserId', 'sourceJobId', 'resultJobId', 'quoteId', 'idempotencyKey', 'status', 'operationFingerprint', 'operationSnapshot', 'leaseToken', 'leasedUntil', 'errorCode', 'createdAt', 'updatedAt', 'completedAt'])

export type GenerationRetryRequestScalarFieldEnum = z.infer<typeof GenerationRetryRequestScalarFieldEnumSchema>;

// File: MediaOwnerStorageFenceScalarFieldEnum.schema.ts

export const MediaOwnerStorageFenceScalarFieldEnumSchema = z.enum(['ownerType', 'ownerId', 'revision'])

export type MediaOwnerStorageFenceScalarFieldEnum = z.infer<typeof MediaOwnerStorageFenceScalarFieldEnumSchema>;

// File: StorageUsageReservationScalarFieldEnum.schema.ts

export const StorageUsageReservationScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'bytes', 'status', 'referenceKey', 'createdAt', 'expiresAt', 'releasedAt'])

export type StorageUsageReservationScalarFieldEnum = z.infer<typeof StorageUsageReservationScalarFieldEnumSchema>;

// File: CreditAccountScalarFieldEnum.schema.ts

export const CreditAccountScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'spendableCredits', 'reservedCredits', 'creditDebt', 'freeGenerationCount', 'outputModerationGraceJobId', 'version', 'createdAt', 'updatedAt'])

export type CreditAccountScalarFieldEnum = z.infer<typeof CreditAccountScalarFieldEnumSchema>;

// File: CreditLotScalarFieldEnum.schema.ts

export const CreditLotScalarFieldEnumSchema = z.enum(['id', 'accountId', 'grantReferenceKey', 'grantedAmount', 'remainingAmount', 'expiredUnrefundedAmount', 'reservedAmount', 'expiresAt', 'createdAt'])

export type CreditLotScalarFieldEnum = z.infer<typeof CreditLotScalarFieldEnumSchema>;

// File: CreditReservationScalarFieldEnum.schema.ts

export const CreditReservationScalarFieldEnumSchema = z.enum(['id', 'accountId', 'jobId', 'amount', 'settledAmount', 'releasedAmount', 'status', 'createdAt', 'updatedAt'])

export type CreditReservationScalarFieldEnum = z.infer<typeof CreditReservationScalarFieldEnumSchema>;

// File: CreditReservationAllocationScalarFieldEnum.schema.ts

export const CreditReservationAllocationScalarFieldEnumSchema = z.enum(['id', 'reservationId', 'lotId', 'amount', 'settledAmount', 'releasedAmount', 'revokedAmount', 'revokedSettledAmount', 'revokedReleasedAmount', 'createdAt'])

export type CreditReservationAllocationScalarFieldEnum = z.infer<typeof CreditReservationAllocationScalarFieldEnumSchema>;

// File: CreditLedgerEntryScalarFieldEnum.schema.ts

export const CreditLedgerEntryScalarFieldEnumSchema = z.enum(['id', 'accountId', 'lotId', 'reservationId', 'type', 'amount', 'referenceKey', 'metadata', 'createdAt'])

export type CreditLedgerEntryScalarFieldEnum = z.infer<typeof CreditLedgerEntryScalarFieldEnumSchema>;

// File: ProviderWebhookEventScalarFieldEnum.schema.ts

export const ProviderWebhookEventScalarFieldEnumSchema = z.enum(['id', 'provider', 'providerEventId', 'providerTaskId', 'verifiedAt', 'receivedAt', 'providerOccurredAt', 'providerSequence', 'envelope', 'status', 'processedAt', 'failureReason', 'processingToken', 'processingLeasedUntil'])

export type ProviderWebhookEventScalarFieldEnum = z.infer<typeof ProviderWebhookEventScalarFieldEnumSchema>;

// File: MediaWorkflowPhaseOwnerScalarFieldEnum.schema.ts

export const MediaWorkflowPhaseOwnerScalarFieldEnumSchema = z.enum(['phaseKey', 'phaseKind', 'subjectId', 'generation', 'workflowId', 'epoch', 'leasedUntil', 'createdAt', 'updatedAt'])

export type MediaWorkflowPhaseOwnerScalarFieldEnum = z.infer<typeof MediaWorkflowPhaseOwnerScalarFieldEnumSchema>;

// File: OutboxEventScalarFieldEnum.schema.ts

export const OutboxEventScalarFieldEnumSchema = z.enum(['id', 'eventType', 'aggregateType', 'aggregateId', 'dedupeKey', 'payload', 'status', 'attempts', 'availableAt', 'leaseOwner', 'leaseToken', 'leasedUntil', 'processedAt', 'lastError', 'createdAt'])

export type OutboxEventScalarFieldEnum = z.infer<typeof OutboxEventScalarFieldEnumSchema>;

// File: GuestTrialEntitlementScalarFieldEnum.schema.ts

export const GuestTrialEntitlementScalarFieldEnumSchema = z.enum(['subjectKey', 'trialId', 'reservedJobId', 'createdAt'])

export type GuestTrialEntitlementScalarFieldEnum = z.infer<typeof GuestTrialEntitlementScalarFieldEnumSchema>;

// File: PortraitPackTrialScalarFieldEnum.schema.ts

export const PortraitPackTrialScalarFieldEnumSchema = z.enum(['subjectKey', 'slot', 'requestId', 'cardKeys', 'createdAt'])

export type PortraitPackTrialScalarFieldEnum = z.infer<typeof PortraitPackTrialScalarFieldEnumSchema>;

// File: GuestSessionBootstrapScalarFieldEnum.schema.ts

export const GuestSessionBootstrapScalarFieldEnumSchema = z.enum(['id', 'ownerId', 'promotionPeriod', 'claimHash', 'idempotencyKey', 'claimedDraftId', 'sourceAssetId', 'principalLeaseToken', 'principalLeaseExpiresAt', 'version', 'createdAt', 'expiresAt', 'completedAt'])

export type GuestSessionBootstrapScalarFieldEnum = z.infer<typeof GuestSessionBootstrapScalarFieldEnumSchema>;

// File: GuestMediaTrialScalarFieldEnum.schema.ts

export const GuestMediaTrialScalarFieldEnumSchema = z.enum(['id', 'ownerId', 'promotionPeriod', 'eligibility', 'sponsorCredits', 'sourceDraftId', 'sourceBootstrapId', 'sourceAssetId', 'sourceSessionHash', 'deviceHash', 'ipHash', 'subnetHash', 'capabilityVersion', 'idempotencyFingerprint', 'abuseEvidenceExpiresAt', 'abuseEvidenceDeletedAt', 'replacementCount', 'frozenQuotedRiskMicros', 'riskState', 'projectedDispatchAt', 'estimateExpiresAt', 'currentJobId', 'consumedJobId', 'cleanupOutboxEventId', 'createdAt', 'updatedAt', 'linkedAt', 'providerBoundaryAt', 'terminalAt', 'consumedAt', 'expiresAt'])

export type GuestMediaTrialScalarFieldEnum = z.infer<typeof GuestMediaTrialScalarFieldEnumSchema>;

// File: GuestLinkIntentScalarFieldEnum.schema.ts

export const GuestLinkIntentScalarFieldEnumSchema = z.enum(['id', 'trialId', 'claimedDraftId', 'anonymousOwnerId', 'promotionPeriod', 'sourceSessionHash', 'deviceHash', 'returnPath', 'state', 'tokenHash', 'idempotencyKey', 'registeredUserId', 'createdAt', 'expiresAt', 'linkedAt'])

export type GuestLinkIntentScalarFieldEnum = z.infer<typeof GuestLinkIntentScalarFieldEnumSchema>;

// File: GuestResultAccessGrantScalarFieldEnum.schema.ts

export const GuestResultAccessGrantScalarFieldEnumSchema = z.enum(['id', 'trialId', 'guestJobId', 'registeredUserId', 'grantTokenHash', 'createdAt', 'expiresAt', 'consumedAt'])

export type GuestResultAccessGrantScalarFieldEnum = z.infer<typeof GuestResultAccessGrantScalarFieldEnumSchema>;

// File: GuestAbuseBucketScalarFieldEnum.schema.ts

export const GuestAbuseBucketScalarFieldEnumSchema = z.enum(['id', 'scope', 'subjectHash', 'windowStart', 'windowEnd', 'requestCount', 'rejectionCount', 'blockedUntil', 'expiresAt', 'version', 'updatedAt'])

export type GuestAbuseBucketScalarFieldEnum = z.infer<typeof GuestAbuseBucketScalarFieldEnumSchema>;

// File: GuestRiskBudgetBucketScalarFieldEnum.schema.ts

export const GuestRiskBudgetBucketScalarFieldEnumSchema = z.enum(['id', 'promotionPeriod', 'subjectHash', 'reservedMicros', 'consumedMicros', 'hardLimitMicros', 'expiresAt', 'version', 'updatedAt'])

export type GuestRiskBudgetBucketScalarFieldEnum = z.infer<typeof GuestRiskBudgetBucketScalarFieldEnumSchema>;

// File: BillingPlanScalarFieldEnum.schema.ts

export const BillingPlanScalarFieldEnumSchema = z.enum(['id', 'provider', 'providerPriceId', 'productKind', 'name', 'creditsPerPeriod', 'priceMicros', 'currency', 'active', 'version', 'metadata', 'createdAt', 'updatedAt'])

export type BillingPlanScalarFieldEnum = z.infer<typeof BillingPlanScalarFieldEnumSchema>;

// File: SubscriptionScalarFieldEnum.schema.ts

export const SubscriptionScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'provider', 'providerSubscriptionId', 'planId', 'purchaseId', 'status', 'currentPeriodStart', 'currentPeriodEnd', 'cancelAtPeriodEnd', 'cancellationRequestedAt', 'renewalDisabledAt', 'cancellationError', 'scheduledPlanId', 'lastProviderEventAt', 'lastProviderEventId', 'lastReconciliationSweepId', 'lastReconciliationAppliedSweepId', 'lastReconciledAt', 'graceEndsAt', 'refundTerminationRequestedAt', 'refundTerminationPaymentId', 'refundTerminationEnvironment', 'refundTerminatedAt', 'refundTerminationError', 'initialPaymentEvidence', 'createdAt', 'updatedAt'])

export type SubscriptionScalarFieldEnum = z.infer<typeof SubscriptionScalarFieldEnumSchema>;

// File: PaymentCustomerScalarFieldEnum.schema.ts

export const PaymentCustomerScalarFieldEnumSchema = z.enum(['id', 'provider', 'ownerType', 'ownerId', 'providerCustomerId', 'createdAt', 'updatedAt'])

export type PaymentCustomerScalarFieldEnum = z.infer<typeof PaymentCustomerScalarFieldEnumSchema>;

// File: PaymentCheckoutIntentScalarFieldEnum.schema.ts

export const PaymentCheckoutIntentScalarFieldEnumSchema = z.enum(['id', 'provider', 'ownerType', 'ownerId', 'submittedByUserId', 'productKind', 'billingPlanId', 'planKey', 'interval', 'idempotencyKey', 'providerSessionId', 'providerOrderId', 'providerCheckoutUrl', 'checkoutRecovery', 'attribution', 'activeScopeKey', 'creditPackCatalogVersion', 'creditPackPricingVersion', 'creditPackSubscriberEligibilityVersion', 'creditPackBaseCredits', 'creditPackBonusCredits', 'creditPackTotalCredits', 'creditPackExpiryMonths', 'creditPackSubscriberBonusEligible', 'creditPackSubscriberSubscriptionId', 'creditPackSubscriberPlanKey', 'creditPackEligibilityEvaluatedAt', 'status', 'expiresAt', 'createdAt', 'updatedAt', 'imagePassOfferSnapshot'])

export type PaymentCheckoutIntentScalarFieldEnum = z.infer<typeof PaymentCheckoutIntentScalarFieldEnumSchema>;

// File: PaymentCheckoutIntentIdempotencyAliasScalarFieldEnum.schema.ts

export const PaymentCheckoutIntentIdempotencyAliasScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'idempotencyKey', 'checkoutIntentId', 'createdAt'])

export type PaymentCheckoutIntentIdempotencyAliasScalarFieldEnum = z.infer<typeof PaymentCheckoutIntentIdempotencyAliasScalarFieldEnumSchema>;

// File: ImagePassGrantScalarFieldEnum.schema.ts

export const ImagePassGrantScalarFieldEnumSchema = z.enum(['id', 'checkoutIntentId', 'purchaseId', 'ownerId', 'provider', 'providerOrderId', 'providerPaymentId', 'paidAmountMicros', 'currency', 'offerSnapshot', 'status', 'paidAt', 'createdAt'])

export type ImagePassGrantScalarFieldEnum = z.infer<typeof ImagePassGrantScalarFieldEnumSchema>;

// File: ImagePassUnitScalarFieldEnum.schema.ts

export const ImagePassUnitScalarFieldEnumSchema = z.enum(['id', 'grantId', 'ordinal', 'status'])

export type ImagePassUnitScalarFieldEnum = z.infer<typeof ImagePassUnitScalarFieldEnumSchema>;

// File: ImagePassReservationScalarFieldEnum.schema.ts

export const ImagePassReservationScalarFieldEnumSchema = z.enum(['id', 'unitId', 'jobId', 'ownerId', 'status', 'createdAt', 'finalizedAt'])

export type ImagePassReservationScalarFieldEnum = z.infer<typeof ImagePassReservationScalarFieldEnumSchema>;

// File: ImagePassLedgerEntryScalarFieldEnum.schema.ts

export const ImagePassLedgerEntryScalarFieldEnumSchema = z.enum(['id', 'grantId', 'unitId', 'jobId', 'operation', 'referenceKey', 'metadata', 'createdAt'])

export type ImagePassLedgerEntryScalarFieldEnum = z.infer<typeof ImagePassLedgerEntryScalarFieldEnumSchema>;

// File: ImagePassAdjustmentScalarFieldEnum.schema.ts

export const ImagePassAdjustmentScalarFieldEnumSchema = z.enum(['id', 'grantId', 'provider', 'providerAdjustmentId', 'kind', 'amountMicros', 'currency', 'occurredAt', 'createdAt'])

export type ImagePassAdjustmentScalarFieldEnum = z.infer<typeof ImagePassAdjustmentScalarFieldEnumSchema>;

// File: CreditPackFulfillmentScalarFieldEnum.schema.ts

export const CreditPackFulfillmentScalarFieldEnumSchema = z.enum(['id', 'purchaseId', 'checkoutIntentId', 'billingPlanId', 'ownerType', 'ownerId', 'provider', 'providerOrderId', 'providerPaymentId', 'paidAmountMicros', 'currency', 'baseCredits', 'bonusCredits', 'grantedCredits', 'refundedAmountMicros', 'refundedCredits', 'grantReferenceKey', 'paidAt', 'expiresAt', 'status', 'fulfilledAt', 'updatedAt'])

export type CreditPackFulfillmentScalarFieldEnum = z.infer<typeof CreditPackFulfillmentScalarFieldEnumSchema>;

// File: CreditPackAdjustmentScalarFieldEnum.schema.ts

export const CreditPackAdjustmentScalarFieldEnumSchema = z.enum(['id', 'fulfillmentId', 'provider', 'providerAdjustmentId', 'kind', 'amountMicros', 'currency', 'status', 'providerCreatedAt', 'lastProviderChangeAt', 'lastProviderChangeId', 'finalizedCredits', 'creditsFinalizedAt', 'refundReferenceKey', 'createdAt', 'updatedAt'])

export type CreditPackAdjustmentScalarFieldEnum = z.infer<typeof CreditPackAdjustmentScalarFieldEnumSchema>;

// File: BillingPeriodScalarFieldEnum.schema.ts

export const BillingPeriodScalarFieldEnumSchema = z.enum(['id', 'subscriptionId', 'startsAt', 'endsAt', 'status', 'creditAmount', 'grantReferenceKey', 'providerInvoiceId', 'providerInvoicePaymentId', 'providerChargeId', 'providerPaymentIntentId', 'paidAmount', 'refundedAmount', 'refundedCredits', 'createdAt', 'updatedAt'])

export type BillingPeriodScalarFieldEnum = z.infer<typeof BillingPeriodScalarFieldEnumSchema>;

// File: SubscriptionPaymentAdjustmentScalarFieldEnum.schema.ts

export const SubscriptionPaymentAdjustmentScalarFieldEnumSchema = z.enum(['id', 'subscriptionId', 'provider', 'providerPaymentId', 'providerAdjustmentId', 'kind', 'amountMicros', 'currency', 'providerCreatedAt', 'paymentEventId', 'finalizedCredits', 'creditsFinalizedAt', 'createdAt'])

export type SubscriptionPaymentAdjustmentScalarFieldEnum = z.infer<typeof SubscriptionPaymentAdjustmentScalarFieldEnumSchema>;

// File: PaymentReconciliationCheckpointScalarFieldEnum.schema.ts

export const PaymentReconciliationCheckpointScalarFieldEnumSchema = z.enum(['id', 'provider', 'windowStart', 'windowEnd', 'cursor', 'leaseToken', 'leasedUntil', 'lastCompletedAt', 'lastError', 'updatedAt'])

export type PaymentReconciliationCheckpointScalarFieldEnum = z.infer<typeof PaymentReconciliationCheckpointScalarFieldEnumSchema>;

// File: PaymentEventScalarFieldEnum.schema.ts

export const PaymentEventScalarFieldEnumSchema = z.enum(['id', 'provider', 'providerEnvironment', 'providerEventId', 'normalizedTransactionId', 'providerSubscriptionId', 'verifiedAt', 'receivedAt', 'envelope', 'status', 'processedAt', 'failureReason', 'attemptCount', 'lastTriggerAttempt', 'lastAttemptAt', 'lastTriggerRunId', 'lastErrorClass', 'processingToken', 'processingLeasedUntil'])

export type PaymentEventScalarFieldEnum = z.infer<typeof PaymentEventScalarFieldEnumSchema>;

// File: StripeRefundScalarFieldEnum.schema.ts

export const StripeRefundScalarFieldEnumSchema = z.enum(['id', 'provider', 'providerRefundId', 'providerChargeId', 'providerPaymentIntentId', 'amount', 'currency', 'status', 'providerCreatedAt', 'lastProviderChangeAt', 'lastProviderChangeId', 'finalizedCredits', 'creditsFinalizedAt', 'createdAt', 'updatedAt'])

export type StripeRefundScalarFieldEnum = z.infer<typeof StripeRefundScalarFieldEnumSchema>;

// File: StripeRefundRepairAuthorityScalarFieldEnum.schema.ts

export const StripeRefundRepairAuthorityScalarFieldEnumSchema = z.enum(['id', 'approvalKey', 'refundId', 'issueId', 'action', 'lifecycleStatus', 'lifecycleLastProviderChangeId', 'lifecycleLastProviderChangeAt', 'approvedCredits', 'ledgerFingerprint', 'approvedByUserId', 'reason', 'createdAt'])

export type StripeRefundRepairAuthorityScalarFieldEnum = z.infer<typeof StripeRefundRepairAuthorityScalarFieldEnumSchema>;

// File: StripeRefundRepairReceiptScalarFieldEnum.schema.ts

export const StripeRefundRepairReceiptScalarFieldEnumSchema = z.enum(['id', 'authorityId', 'operationKey', 'appliedByUserId', 'reason', 'compensatedCredits', 'appliedAt'])

export type StripeRefundRepairReceiptScalarFieldEnum = z.infer<typeof StripeRefundRepairReceiptScalarFieldEnumSchema>;

// File: StripeRefundReceiptScalarFieldEnum.schema.ts

export const StripeRefundReceiptScalarFieldEnumSchema = z.enum(['id', 'refundId', 'paymentEventId', 'createdAt'])

export type StripeRefundReceiptScalarFieldEnum = z.infer<typeof StripeRefundReceiptScalarFieldEnumSchema>;

// File: StripeReconciliationCheckpointScalarFieldEnum.schema.ts

export const StripeReconciliationCheckpointScalarFieldEnumSchema = z.enum(['id', 'provider', 'status', 'sweepId', 'sweepCutoff', 'stage', 'cursor', 'leaseToken', 'leasedUntil', 'pagesProcessed', 'continuationSequence', 'failureCount', 'lastAttemptAt', 'lastCompletedAt', 'lastErrorCode', 'createdAt', 'updatedAt'])

export type StripeReconciliationCheckpointScalarFieldEnum = z.infer<typeof StripeReconciliationCheckpointScalarFieldEnumSchema>;

// File: StripeReconciliationIssueScalarFieldEnum.schema.ts

export const StripeReconciliationIssueScalarFieldEnumSchema = z.enum(['id', 'issueKey', 'provider', 'sweepId', 'stage', 'code', 'entityType', 'providerObjectId', 'status', 'details', 'occurrences', 'firstSeenAt', 'lastSeenAt', 'resolvedAt'])

export type StripeReconciliationIssueScalarFieldEnum = z.infer<typeof StripeReconciliationIssueScalarFieldEnumSchema>;

// File: RuntimeConfigOverrideScalarFieldEnum.schema.ts

export const RuntimeConfigOverrideScalarFieldEnumSchema = z.enum(['id', 'configKey', 'version', 'value', 'active', 'reason', 'createdByUserId', 'createdAt', 'revertedAt', 'revertedByUserId'])

export type RuntimeConfigOverrideScalarFieldEnum = z.infer<typeof RuntimeConfigOverrideScalarFieldEnumSchema>;

// File: AuditLogScalarFieldEnum.schema.ts

export const AuditLogScalarFieldEnumSchema = z.enum(['id', 'actorUserId', 'action', 'targetType', 'targetId', 'before', 'after', 'metadata', 'createdAt'])

export type AuditLogScalarFieldEnum = z.infer<typeof AuditLogScalarFieldEnumSchema>;

// File: RateLimitBucketScalarFieldEnum.schema.ts

export const RateLimitBucketScalarFieldEnumSchema = z.enum(['id', 'action', 'subjectHash', 'windowStart', 'windowEnd', 'count', 'updatedAt'])

export type RateLimitBucketScalarFieldEnum = z.infer<typeof RateLimitBucketScalarFieldEnumSchema>;

// File: GenerationDraftScalarFieldEnum.schema.ts

export const GenerationDraftScalarFieldEnumSchema = z.enum(['id', 'ownerType', 'ownerId', 'submittedByUserId', 'claimTokenHash', 'assetId', 'productKey', 'inputSnapshot', 'status', 'createdAt', 'updatedAt', 'expiresAt'])

export type GenerationDraftScalarFieldEnum = z.infer<typeof GenerationDraftScalarFieldEnumSchema>;

// File: NotificationScalarFieldEnum.schema.ts

export const NotificationScalarFieldEnumSchema = z.enum(['id', 'userId', 'type', 'data', 'link', 'read', 'createdAt', 'updatedAt'])

export type NotificationScalarFieldEnum = z.infer<typeof NotificationScalarFieldEnumSchema>;

// File: UserNotificationPreferenceScalarFieldEnum.schema.ts

export const UserNotificationPreferenceScalarFieldEnumSchema = z.enum(['id', 'userId', 'type', 'target', 'createdAt'])

export type UserNotificationPreferenceScalarFieldEnum = z.infer<typeof UserNotificationPreferenceScalarFieldEnumSchema>;

// File: VideoTemplateExecutionScalarFieldEnum.schema.ts

export const VideoTemplateExecutionScalarFieldEnumSchema = z.enum(['jobId', 'templateSnapshot', 'orderedRoleIdentities', 'sceneState', 'sceneSubmissionUncertain', 'sceneCallbackTokenHash', 'sceneProviderTaskId', 'sceneProviderEvidence', 'sceneAssetId', 'inputReview', 'sceneReview', 'resolvedInputIdentity', 'stageData', 'submittedAt', 'acceptedAt', 'completedAt', 'resolvedAt', 'createdAt', 'updatedAt'])

export type VideoTemplateExecutionScalarFieldEnum = z.infer<typeof VideoTemplateExecutionScalarFieldEnumSchema>;

// File: AdminServiceAccountScalarFieldEnum.schema.ts

export const AdminServiceAccountScalarFieldEnumSchema = z.enum(['id', 'name', 'scope', 'scopeKey', 'permissions', 'disabledAt', 'createdByUserId', 'createdAt', 'updatedAt'])

export type AdminServiceAccountScalarFieldEnum = z.infer<typeof AdminServiceAccountScalarFieldEnumSchema>;

// File: AdminApiKeyScalarFieldEnum.schema.ts

export const AdminApiKeyScalarFieldEnumSchema = z.enum(['id', 'serviceAccountId', 'name', 'keyHash', 'keyPrefix', 'expiresAt', 'revokedAt', 'lastUsedAt', 'createdByUserId', 'createdAt'])

export type AdminApiKeyScalarFieldEnum = z.infer<typeof AdminApiKeyScalarFieldEnumSchema>;

// File: AdminExecutionScalarFieldEnum.schema.ts

export const AdminExecutionScalarFieldEnumSchema = z.enum(['id', 'actorId', 'actorType', 'credentialId', 'scope', 'scopeKey', 'operation', 'inputHash', 'targetId', 'status', 'response', 'errorCode', 'createdAt', 'completedAt'])

export type AdminExecutionScalarFieldEnum = z.infer<typeof AdminExecutionScalarFieldEnumSchema>;

// File: AdminBotConfigScalarFieldEnum.schema.ts

export const AdminBotConfigScalarFieldEnumSchema = z.enum(['id', 'payload', 'encryptedSecrets', 'version', 'updatedBy', 'createdAt', 'updatedAt'])

export type AdminBotConfigScalarFieldEnum = z.infer<typeof AdminBotConfigScalarFieldEnumSchema>;

// File: AdminBotReceiptScalarFieldEnum.schema.ts

export const AdminBotReceiptScalarFieldEnumSchema = z.enum(['id', 'eventKey', 'event', 'status', 'results', 'createdAt', 'completedAt'])

export type AdminBotReceiptScalarFieldEnum = z.infer<typeof AdminBotReceiptScalarFieldEnumSchema>;

// File: SupportTicketScalarFieldEnum.schema.ts

export const SupportTicketScalarFieldEnumSchema = z.enum(['id', 'createdByUserId', 'organizationId', 'subject', 'status', 'requestKey', 'createdAt', 'updatedAt', 'feedbackKey', 'feedbackEmail'])

export type SupportTicketScalarFieldEnum = z.infer<typeof SupportTicketScalarFieldEnumSchema>;

// File: SupportTicketMessageScalarFieldEnum.schema.ts

export const SupportTicketMessageScalarFieldEnumSchema = z.enum(['id', 'ticketId', 'authorType', 'authorId', 'body', 'requestKey', 'createdAt'])

export type SupportTicketMessageScalarFieldEnum = z.infer<typeof SupportTicketMessageScalarFieldEnumSchema>;

// File: AdminRefundRequestScalarFieldEnum.schema.ts

export const AdminRefundRequestScalarFieldEnumSchema = z.enum(['id', 'paymentKey', 'orderNo', 'ownerType', 'ownerId', 'provider', 'providerEnvironment', 'productKind', 'providerPaymentId', 'providerOrderId', 'subscriptionId', 'amountMicros', 'currency', 'status', 'providerRequestId', 'providerRefundId', 'reason', 'cancelSubscription', 'requestedBy', 'processingToken', 'processingLeasedUntil', 'providerAcceptedAt', 'completedAt', 'lastError', 'result', 'createdAt', 'updatedAt'])

export type AdminRefundRequestScalarFieldEnum = z.infer<typeof AdminRefundRequestScalarFieldEnumSchema>;

// File: SortOrder.schema.ts

export const SortOrderSchema = z.enum(['asc', 'desc'])

export type SortOrder = z.infer<typeof SortOrderSchema>;

// File: NullableJsonNullValueInput.schema.ts

export const NullableJsonNullValueInputSchema = z.enum(['DbNull', 'JsonNull'])

export type NullableJsonNullValueInput = z.infer<typeof NullableJsonNullValueInputSchema>;

// File: JsonNullValueInput.schema.ts

export const JsonNullValueInputSchema = z.enum(['JsonNull'])

export type JsonNullValueInput = z.infer<typeof JsonNullValueInputSchema>;

// File: QueryMode.schema.ts

export const QueryModeSchema = z.enum(['default', 'insensitive'])

export type QueryMode = z.infer<typeof QueryModeSchema>;

// File: JsonNullValueFilter.schema.ts

export const JsonNullValueFilterSchema = z.enum(['DbNull', 'JsonNull', 'AnyNull'])

export type JsonNullValueFilter = z.infer<typeof JsonNullValueFilterSchema>;

// File: NullsOrder.schema.ts

export const NullsOrderSchema = z.enum(['first', 'last'])

export type NullsOrder = z.infer<typeof NullsOrderSchema>;

// File: PurchaseType.schema.ts

export const PurchaseTypeSchema = z.enum(['SUBSCRIPTION', 'ONE_TIME'])

export type PurchaseType = z.infer<typeof PurchaseTypeSchema>;

// File: PaymentProductKind.schema.ts

export const PaymentProductKindSchema = z.enum(['PLAN', 'CREDIT_PACK', 'IMAGE_PASS'])

export type PaymentProductKind = z.infer<typeof PaymentProductKindSchema>;

// File: OwnerType.schema.ts

export const OwnerTypeSchema = z.enum(['USER', 'ORGANIZATION'])

export type OwnerType = z.infer<typeof OwnerTypeSchema>;

// File: VideoExecutionStartState.schema.ts

export const VideoExecutionStartStateSchema = z.enum(['PENDING', 'STARTED', 'FAILED'])

export type VideoExecutionStartState = z.infer<typeof VideoExecutionStartStateSchema>;

// File: VideoExecutionStage.schema.ts

export const VideoExecutionStageSchema = z.enum(['QUEUED', 'INPUT_REVIEW', 'SUBMITTING', 'SUBMISSION_UNCERTAIN', 'GENERATING', 'STORING', 'OUTPUT_REVIEW', 'FINALIZING', 'READY', 'REJECTED', 'FAILED', 'NEEDS_REVIEW'])

export type VideoExecutionStage = z.infer<typeof VideoExecutionStageSchema>;

// File: GenerationJobStatus.schema.ts

export const GenerationJobStatusSchema = z.enum(['RESERVED', 'DISPATCH_QUEUED', 'SUBMITTING', 'PROVIDER_PENDING', 'PROVIDER_RUNNING', 'NEEDS_RECONCILIATION', 'FINALIZING', 'SUCCEEDED', 'FAILED', 'CANCELED'])

export type GenerationJobStatus = z.infer<typeof GenerationJobStatusSchema>;

// File: GenerationServiceClass.schema.ts

export const GenerationServiceClassSchema = z.enum(['STANDARD', 'GUEST_SLOW'])

export type GenerationServiceClass = z.infer<typeof GenerationServiceClassSchema>;

// File: GenerationAttemptStatus.schema.ts

export const GenerationAttemptStatusSchema = z.enum(['CREATED', 'SUBMISSION_UNCERTAIN', 'SUBMITTED', 'RUNNING', 'NEEDS_RECONCILIATION', 'SUCCEEDED', 'FAILED', 'CANCELED'])

export type GenerationAttemptStatus = z.infer<typeof GenerationAttemptStatusSchema>;

// File: MediaAssetKind.schema.ts

export const MediaAssetKindSchema = z.enum(['INPUT', 'OUTPUT'])

export type MediaAssetKind = z.infer<typeof MediaAssetKindSchema>;

// File: MediaAssetStatus.schema.ts

export const MediaAssetStatusSchema = z.enum(['UPLOADING', 'VERIFYING', 'VERIFICATION_FAILED', 'READY', 'QUARANTINED', 'DELETED'])

export type MediaAssetStatus = z.infer<typeof MediaAssetStatusSchema>;

// File: MediaRetentionClass.schema.ts

export const MediaRetentionClassSchema = z.enum(['ACCOUNT', 'GUEST_TRIAL'])

export type MediaRetentionClass = z.infer<typeof MediaRetentionClassSchema>;

// File: UploadSessionStatus.schema.ts

export const UploadSessionStatusSchema = z.enum(['PENDING', 'FINALIZING', 'COMPLETED', 'EXPIRED', 'ABORTED'])

export type UploadSessionStatus = z.infer<typeof UploadSessionStatusSchema>;

// File: GenerationJobAssetRole.schema.ts

export const GenerationJobAssetRoleSchema = z.enum(['INPUT', 'OUTPUT'])

export type GenerationJobAssetRole = z.infer<typeof GenerationJobAssetRoleSchema>;

// File: ModerationStatus.schema.ts

export const ModerationStatusSchema = z.enum(['PENDING', 'APPROVED', 'BYPASSED', 'REJECTED', 'REVIEW', 'ERROR'])

export type ModerationStatus = z.infer<typeof ModerationStatusSchema>;

// File: GenerationRetryRequestStatus.schema.ts

export const GenerationRetryRequestStatusSchema = z.enum(['PROCESSING', 'SUCCEEDED', 'FAILED'])

export type GenerationRetryRequestStatus = z.infer<typeof GenerationRetryRequestStatusSchema>;

// File: StorageReservationStatus.schema.ts

export const StorageReservationStatusSchema = z.enum(['ACTIVE', 'COMMITTED', 'RELEASED', 'EXPIRED'])

export type StorageReservationStatus = z.infer<typeof StorageReservationStatusSchema>;

// File: CreditReservationStatus.schema.ts

export const CreditReservationStatusSchema = z.enum(['ACTIVE', 'SETTLED', 'RELEASED'])

export type CreditReservationStatus = z.infer<typeof CreditReservationStatusSchema>;

// File: CreditLedgerEntryType.schema.ts

export const CreditLedgerEntryTypeSchema = z.enum(['GRANT', 'RESERVE', 'SETTLE', 'RELEASE', 'EXPIRE', 'REFUND', 'DEBT_REPAYMENT', 'DEBT_INCURRED', 'ADMIN_DEDUCT'])

export type CreditLedgerEntryType = z.infer<typeof CreditLedgerEntryTypeSchema>;

// File: EventProcessingStatus.schema.ts

export const EventProcessingStatusSchema = z.enum(['RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED', 'IGNORED', 'DEAD_LETTER'])

export type EventProcessingStatus = z.infer<typeof EventProcessingStatusSchema>;

// File: OutboxEventStatus.schema.ts

export const OutboxEventStatusSchema = z.enum(['PENDING', 'LEASED', 'PROCESSED', 'DEAD_LETTER'])

export type OutboxEventStatus = z.infer<typeof OutboxEventStatusSchema>;

// File: GuestTrialEligibility.schema.ts

export const GuestTrialEligibilitySchema = z.enum(['AVAILABLE', 'IN_FLIGHT', 'CONSUMED', 'EXPIRED'])

export type GuestTrialEligibility = z.infer<typeof GuestTrialEligibilitySchema>;

// File: GuestRiskState.schema.ts

export const GuestRiskStateSchema = z.enum(['HELD', 'COMMITTED', 'RELEASED'])

export type GuestRiskState = z.infer<typeof GuestRiskStateSchema>;

// File: GuestLinkState.schema.ts

export const GuestLinkStateSchema = z.enum(['NONE', 'LINKING', 'LINKED'])

export type GuestLinkState = z.infer<typeof GuestLinkStateSchema>;

// File: SubscriptionStatus.schema.ts

export const SubscriptionStatusSchema = z.enum(['PENDING', 'ACTIVE', 'PAST_DUE', 'CANCELED', 'EXPIRED'])

export type SubscriptionStatus = z.infer<typeof SubscriptionStatusSchema>;

// File: PaymentCheckoutIntentStatus.schema.ts

export const PaymentCheckoutIntentStatusSchema = z.enum(['CREATED', 'PROVIDER_CREATING', 'PROVIDER_PENDING', 'COMPLETED', 'EXPIRED', 'CANCELED', 'REVIEW'])

export type PaymentCheckoutIntentStatus = z.infer<typeof PaymentCheckoutIntentStatusSchema>;

// File: CreditPackFulfillmentStatus.schema.ts

export const CreditPackFulfillmentStatusSchema = z.enum(['FULFILLED', 'PARTIALLY_REFUNDED', 'REFUNDED'])

export type CreditPackFulfillmentStatus = z.infer<typeof CreditPackFulfillmentStatusSchema>;

// File: CreditPackAdjustmentStatus.schema.ts

export const CreditPackAdjustmentStatusSchema = z.enum(['PENDING', 'REQUIRES_ACTION', 'SUCCEEDED', 'FAILED', 'CANCELED'])

export type CreditPackAdjustmentStatus = z.infer<typeof CreditPackAdjustmentStatusSchema>;

// File: BillingPeriodStatus.schema.ts

export const BillingPeriodStatusSchema = z.enum(['PENDING', 'ACTIVE', 'CLOSED', 'VOID', 'REFUNDED'])

export type BillingPeriodStatus = z.infer<typeof BillingPeriodStatusSchema>;

// File: StripeRefundStatus.schema.ts

export const StripeRefundStatusSchema = z.enum(['PENDING', 'REQUIRES_ACTION', 'SUCCEEDED', 'FAILED', 'CANCELED'])

export type StripeRefundStatus = z.infer<typeof StripeRefundStatusSchema>;

// File: StripeRefundRepairAction.schema.ts

export const StripeRefundRepairActionSchema = z.enum(['CONFIRM_SUCCEEDED', 'COMPENSATE_FAILED_OR_CANCELED'])

export type StripeRefundRepairAction = z.infer<typeof StripeRefundRepairActionSchema>;

// File: StripeReconciliationStatus.schema.ts

export const StripeReconciliationStatusSchema = z.enum(['IDLE', 'RUNNING'])

export type StripeReconciliationStatus = z.infer<typeof StripeReconciliationStatusSchema>;

// File: StripeReconciliationStage.schema.ts

export const StripeReconciliationStageSchema = z.enum(['SUBSCRIPTIONS', 'INVOICES', 'REFUNDS'])

export type StripeReconciliationStage = z.infer<typeof StripeReconciliationStageSchema>;

// File: StripeReconciliationIssueStatus.schema.ts

export const StripeReconciliationIssueStatusSchema = z.enum(['OPEN', 'RESOLVED'])

export type StripeReconciliationIssueStatus = z.infer<typeof StripeReconciliationIssueStatusSchema>;

// File: GenerationDraftStatus.schema.ts

export const GenerationDraftStatusSchema = z.enum(['ACTIVE', 'SUBMITTED', 'EXPIRED'])

export type GenerationDraftStatus = z.infer<typeof GenerationDraftStatusSchema>;

// File: NotificationType.schema.ts

export const NotificationTypeSchema = z.enum(['MODERATION_ALERT', 'WELCOME', 'APP_UPDATE'])

export type NotificationType = z.infer<typeof NotificationTypeSchema>;

// File: NotificationTarget.schema.ts

export const NotificationTargetSchema = z.enum(['IN_APP', 'EMAIL'])

export type NotificationTarget = z.infer<typeof NotificationTargetSchema>;

// File: User.schema.ts

export const UserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  image: z.string().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
  role: z.string().nullish(),
  banned: z.boolean().nullish(),
  banReason: z.string().nullish(),
  banExpires: z.date().nullish(),
  onboardingComplete: z.boolean(),
  paymentsCustomerId: z.string().nullish(),
  locale: z.string().nullish(),
  twoFactorEnabled: z.boolean().nullish(),
  lastActiveOrganizationId: z.string().nullish(),
  isAnonymous: z.boolean(),
  registrationAttribution: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  pvuvAnalyticsUntil: z.date().nullish(),
});

export type UserType = z.infer<typeof UserSchema>;


// File: InviteRewardLink.schema.ts

export const InviteRewardLinkSchema = z.object({
  ownerId: z.string(),
  code: z.string(),
  firstBrowserHash: z.string(),
  previousBrowserHash: z.string().nullish(),
  latestBrowserHash: z.string().nullish(),
  createdAt: z.date(),
});

export type InviteRewardLinkType = z.infer<typeof InviteRewardLinkSchema>;


// File: InviteRewardRegistration.schema.ts

export const InviteRewardRegistrationSchema = z.object({
  inviteeId: z.string(),
  inviterId: z.string(),
  browserHash: z.string(),
  rewardSlot: z.number().int().nullish(),
  createdAt: z.date(),
});

export type InviteRewardRegistrationType = z.infer<typeof InviteRewardRegistrationSchema>;


// File: GrowthEvent.schema.ts

export const GrowthEventSchema = z.object({
  id: z.string(),
  sessionHash: z.string(),
  userId: z.string().nullish(),
  internal: z.boolean(),
  name: z.string(),
  path: z.string().nullish(),
  source: z.string().nullish(),
  medium: z.string().nullish(),
  campaign: z.string().nullish(),
  device: z.string(),
  productKind: z.string().nullish(),
  errorCategory: z.string().nullish(),
  diagnostics: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  createdAt: z.date(),
});

export type GrowthEventType = z.infer<typeof GrowthEventSchema>;


// File: TrafficAggregate.schema.ts

export const TrafficAggregateSchema = z.object({
  hour: z.date(),
  path: z.string(),
  source: z.string(),
  device: z.string(),
  views: z.number().int(),
});

export type TrafficAggregateType = z.infer<typeof TrafficAggregateSchema>;


// File: Session.schema.ts

export const SessionSchema = z.object({
  id: z.string(),
  expiresAt: z.date(),
  ipAddress: z.string().nullish(),
  userAgent: z.string().nullish(),
  userId: z.string(),
  impersonatedBy: z.string().nullish(),
  activeOrganizationId: z.string().nullish(),
  token: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type SessionType = z.infer<typeof SessionSchema>;


// File: Account.schema.ts

export const AccountSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  providerId: z.string(),
  userId: z.string(),
  accessToken: z.string().nullish(),
  refreshToken: z.string().nullish(),
  idToken: z.string().nullish(),
  expiresAt: z.date().nullish(),
  password: z.string().nullish(),
  accessTokenExpiresAt: z.date().nullish(),
  refreshTokenExpiresAt: z.date().nullish(),
  scope: z.string().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type AccountType = z.infer<typeof AccountSchema>;


// File: Verification.schema.ts

export const VerificationSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  value: z.string(),
  expiresAt: z.date(),
  createdAt: z.date().nullish(),
  updatedAt: z.date().nullish(),
});

export type VerificationType = z.infer<typeof VerificationSchema>;


// File: Passkey.schema.ts

export const PasskeySchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  publicKey: z.string(),
  userId: z.string(),
  credentialID: z.string(),
  counter: z.number().int(),
  deviceType: z.string(),
  backedUp: z.boolean(),
  transports: z.string().nullish(),
  aaguid: z.string().nullish(),
  createdAt: z.date().nullish(),
});

export type PasskeyType = z.infer<typeof PasskeySchema>;


// File: TwoFactor.schema.ts

export const TwoFactorSchema = z.object({
  id: z.string(),
  secret: z.string(),
  backupCodes: z.string(),
  verified: z.boolean(),
  userId: z.string(),
  failedVerificationCount: z.number().int().nullish(),
  lockedUntil: z.date().nullish(),
});

export type TwoFactorType = z.infer<typeof TwoFactorSchema>;


// File: Organization.schema.ts

export const OrganizationSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string().nullish(),
  logo: z.string().nullish(),
  createdAt: z.date(),
  metadata: z.string().nullish(),
  paymentsCustomerId: z.string().nullish(),
});

export type OrganizationType = z.infer<typeof OrganizationSchema>;


// File: Member.schema.ts

export const MemberSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  userId: z.string(),
  role: z.string(),
  createdAt: z.date(),
});

export type MemberType = z.infer<typeof MemberSchema>;


// File: Invitation.schema.ts

export const InvitationSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  email: z.string(),
  role: z.string().nullish(),
  status: z.string(),
  expiresAt: z.date(),
  inviterId: z.string(),
  createdAt: z.date(),
});

export type InvitationType = z.infer<typeof InvitationSchema>;


// File: Purchase.schema.ts

export const PurchaseSchema = z.object({
  id: z.string(),
  organizationId: z.string().nullish(),
  userId: z.string().nullish(),
  type: PurchaseTypeSchema,
  productKind: PaymentProductKindSchema.default("PLAN"),
  provider: z.string().default("stripe"),
  customerId: z.string(),
  subscriptionId: z.string().nullish(),
  priceId: z.string(),
  status: z.string().nullish(),
  attribution: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type PurchaseModel = z.infer<typeof PurchaseSchema>;

// File: ModerationIncident.schema.ts

export const ModerationIncidentSchema = z.object({
  id: z.string(),
  activeKey: z.string().nullish(),
  provider: z.string(),
  stage: z.string(),
  status: z.string().default("OPEN"),
  lastErrorCode: z.string(),
  failureCount: z.number().int(),
  firstFailureAt: z.date(),
  lastFailureAt: z.date(),
  recoveredAt: z.date().nullish(),
  acknowledgedAt: z.date().nullish(),
  acknowledgedBy: z.string().nullish(),
  alertedAt: z.date().nullish(),
});

export type ModerationIncidentType = z.infer<typeof ModerationIncidentSchema>;


// File: ModerationIncidentTarget.schema.ts

export const ModerationIncidentTargetSchema = z.object({
  incidentId: z.string(),
  targetType: z.string(),
  targetId: z.string(),
});

export type ModerationIncidentTargetType = z.infer<typeof ModerationIncidentTargetSchema>;


// File: ModerationReview.schema.ts

export const ModerationReviewSchema = z.object({
  id: z.string(),
  targetType: z.string(),
  targetId: z.string(),
  incidentId: z.string().nullish(),
  provider: z.string(),
  stage: z.string(),
  status: z.string().default("RETRYING"),
  bypassed: z.boolean(),
  failureCount: z.number().int(),
  attemptEpoch: z.string(),
  observedFailures: z.number().int(),
  lastErrorCode: z.string(),
  firstFailureAt: z.date(),
  lastFailureAt: z.date(),
  updatedAt: z.date(),
  resolvedAt: z.date().nullish(),
  resolvedBy: z.string().nullish(),
  resolutionReason: z.string().nullish(),
  version: z.number().int(),
});

export type ModerationReviewType = z.infer<typeof ModerationReviewSchema>;


// File: GenerationQuote.schema.ts

export const GenerationQuoteSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  submittedByUserId: z.string(),
  productKey: z.string(),
  catalogVersion: z.string(),
  pricingVersion: z.string(),
  credits: z.bigint(),
  costMicros: z.bigint(),
  inputSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  pricingSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  moderationDecision: z.string().default("LEGACY_UNREVIEWED"),
  moderationProvider: z.string().default("legacy"),
  moderationRuleVersion: z.string().default("legacy"),
  moderationReasonCode: z.string().default("LEGACY_UNREVIEWED"),
  inputFingerprint: z.string(),
  createdAt: z.date(),
  expiresAt: z.date(),
});

export type GenerationQuoteType = z.infer<typeof GenerationQuoteSchema>;


// File: VideoExecution.schema.ts

export const VideoExecutionSchema = z.object({
  jobId: z.string(),
  workflowInstanceId: z.string(),
  workflowSchemaVersion: z.number().int().default(1),
  startState: VideoExecutionStartStateSchema.default("PENDING"),
  stage: VideoExecutionStageSchema.default("QUEUED"),
  modelContractVersion: z.string(),
  stateVersion: z.number().int(),
  startAttemptCount: z.number().int(),
  nextStartAt: z.date().nullish(),
  lastProgressAt: z.date(),
  needsReviewReason: z.string().nullish(),
  providerDeadlineAt: z.date().nullish(),
  providerPollRound: z.number().int(),
  inputReviewDeadlineAt: z.date().nullish(),
  outputReviewDeadlineAt: z.date().nullish(),
  inputReviewRound: z.number().int(),
  outputReviewRound: z.number().int(),
  stageData: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").default({}),
  queuedAt: z.date(),
  inputReviewStartedAt: z.date().nullish(),
  inputReviewCompletedAt: z.date().nullish(),
  providerSubmitStartedAt: z.date().nullish(),
  providerAcceptedAt: z.date().nullish(),
  providerCompletedAt: z.date().nullish(),
  storageStartedAt: z.date().nullish(),
  storageCompletedAt: z.date().nullish(),
  outputReviewStartedAt: z.date().nullish(),
  outputReviewCompletedAt: z.date().nullish(),
  finalizationStartedAt: z.date().nullish(),
  readyAt: z.date().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type VideoExecutionType = z.infer<typeof VideoExecutionSchema>;


// File: GenerationJob.schema.ts

export const GenerationJobSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  submittedByUserId: z.string(),
  quoteId: z.string(),
  idempotencyKey: z.string(),
  productKey: z.string(),
  catalogVersion: z.string(),
  pricingVersion: z.string(),
  creditsReserved: z.bigint(),
  fundingSource: z.string().default("CREDITS"),
  archivedCreditsCharged: z.bigint().nullish(),
  archivedCreditsReleased: z.bigint().nullish(),
  inputSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  pricingSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  executionEngine: z.string().default("legacy"),
  status: GenerationJobStatusSchema.default("RESERVED"),
  serviceClass: GenerationServiceClassSchema.default("STANDARD"),
  dispatchEligibleAt: z.date().nullish(),
  guestTrialId: z.string().nullish(),
  version: z.number().int(),
  failureCode: z.string().nullish(),
  failureMessage: z.string().nullish(),
  finalizationStage: z.string().nullish(),
  finalizationRetryCount: z.number().int(),
  finalizationErrorCode: z.string().nullish(),
  nextFinalizeAt: z.date().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
  terminalAt: z.date().nullish(),
  editSessionId: z.string().nullish(),
  parentJobId: z.string().nullish(),
});

export type GenerationJobType = z.infer<typeof GenerationJobSchema>;


// File: ImageEditSession.schema.ts

export const ImageEditSessionSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  rootAssetId: z.string(),
  title: z.string().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type ImageEditSessionType = z.infer<typeof ImageEditSessionSchema>;


// File: GenerationAttempt.schema.ts

export const GenerationAttemptSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  attemptNumber: z.number().int(),
  provider: z.string(),
  providerModelId: z.string(),
  providerTaskId: z.string().nullish(),
  providerStatusUrl: z.string().nullish(),
  providerResultUrl: z.string().nullish(),
  callbackTokenHash: z.string().nullish(),
  submissionToken: z.string().nullish(),
  status: GenerationAttemptStatusSchema.default("CREATED"),
  providerCostMicros: z.bigint().nullish(),
  progress: z.number().int().nullish(),
  lastProviderEventAt: z.date().nullish(),
  lastProviderOccurredAt: z.date().nullish(),
  lastProviderReceivedAt: z.date().nullish(),
  lastProviderSequence: z.bigint().nullish(),
  uncertainSubmission: z.boolean(),
  reconciliationCount: z.number().int(),
  nextReconcileAt: z.date().nullish(),
  reconcileLeaseToken: z.string().nullish(),
  reconcileLeasedUntil: z.date().nullish(),
  requestSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  responseSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  errorSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
  submittedAt: z.date().nullish(),
  completedAt: z.date().nullish(),
});

export type GenerationAttemptType = z.infer<typeof GenerationAttemptSchema>;


// File: GenerationAttemptTransferEnvelope.schema.ts

export const GenerationAttemptTransferEnvelopeSchema = z.object({
  attemptId: z.string(),
  payload: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type GenerationAttemptTransferEnvelopeType = z.infer<typeof GenerationAttemptTransferEnvelopeSchema>;


// File: MediaAsset.schema.ts

export const MediaAssetSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  kind: MediaAssetKindSchema,
  status: MediaAssetStatusSchema.default("UPLOADING"),
  retentionClass: MediaRetentionClassSchema.default("ACCOUNT"),
  deleteAfter: z.date().nullish(),
  watermarkVersion: z.string().nullish(),
  watermarkedAt: z.date().nullish(),
  cleanStagingDeletedAt: z.date().nullish(),
  objectKey: z.string(),
  mimeType: z.string(),
  byteSize: z.bigint(),
  width: z.number().int().nullish(),
  height: z.number().int().nullish(),
  durationMillis: z.bigint().nullish(),
  checksum: z.string().nullish(),
  storageEtag: z.string().nullish(),
  storageVersionId: z.string().nullish(),
  finalizedAt: z.date().nullish(),
  outputTransferToken: z.string().nullish(),
  outputTransferLeaseExpiresAt: z.date().nullish(),
  outputStagingObjectKey: z.string().nullish(),
  outputPromotionMultipartUploadId: z.string().nullish(),
  sourceUrl: z.string().nullish(),
  verificationEngine: z.string().default("legacy"),
  videoCleanupCompletedAt: z.date().nullish(),
  verificationGeneration: z.number().int(),
  verificationAttemptCount: z.number().int(),
  verificationProvider: z.string().nullish(),
  verificationRuleVersion: z.string().nullish(),
  verificationPolicyVersion: z.string().nullish(),
  verificationProviderTaskId: z.string().nullish(),
  verificationLeaseToken: z.string().nullish(),
  verificationLeasedUntil: z.date().nullish(),
  verificationNextAttemptAt: z.date().nullish(),
  verificationDeadlineAt: z.date().nullish(),
  verificationExhaustedAt: z.date().nullish(),
  verificationValidUntil: z.date().nullish(),
  verificationSubmissionToken: z.string().nullish(),
  verificationSubmissionUncertain: z.boolean(),
  verificationSubmittedAt: z.date().nullish(),
  verificationCallbackReceivedAt: z.date().nullish(),
  verificationLastErrorCode: z.string().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
  deletedAt: z.date().nullish(),
});

export type MediaAssetType = z.infer<typeof MediaAssetSchema>;


// File: MediaOutputOrigin.schema.ts

export const MediaOutputOriginSchema = z.object({
  assetId: z.string(),
  url: z.string(),
  archiveState: z.string().default("PENDING"),
  archiveChecksum: z.string().nullish(),
  archiveBytes: z.bigint().nullish(),
  archivedAt: z.date().nullish(),
  leaseToken: z.string().nullish(),
  leasedUntil: z.date().nullish(),
  attempts: z.number().int(),
  lastErrorCode: z.string().nullish(),
  createdAt: z.date(),
});

export type MediaOutputOriginType = z.infer<typeof MediaOutputOriginSchema>;


// File: MediaUploadSession.schema.ts

export const MediaUploadSessionSchema = z.object({
  id: z.string(),
  assetId: z.string(),
  tokenHash: z.string(),
  multipartUploadId: z.string().nullish(),
  stagingObjectKey: z.string().nullish(),
  stagedTerminalizationToken: z.string().nullish(),
  promotionMultipartUploadId: z.string().nullish(),
  promotionToken: z.string().nullish(),
  finalizationToken: z.string().nullish(),
  finalizationLeaseExpiresAt: z.date().nullish(),
  legacyFinalizationToken: z.string().nullish(),
  finalizationParts: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  status: UploadSessionStatusSchema.default("PENDING"),
  expectedBytes: z.bigint(),
  createdAt: z.date(),
  expiresAt: z.date(),
  completedAt: z.date().nullish(),
  guestCapabilityVersion: z.string().nullish(),
  guestOriginHash: z.string().nullish(),
  guestExpectedSha256: z.string().nullish(),
  guestCompletionConsumedAt: z.date().nullish(),
});

export type MediaUploadSessionType = z.infer<typeof MediaUploadSessionSchema>;


// File: GenerationJobAsset.schema.ts

export const GenerationJobAssetSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  assetId: z.string(),
  assetChecksum: z.string(),
  role: GenerationJobAssetRoleSchema,
  position: z.number().int(),
  createdAt: z.date(),
});

export type GenerationJobAssetType = z.infer<typeof GenerationJobAssetSchema>;


// File: AssetModerationResult.schema.ts

export const AssetModerationResultSchema = z.object({
  id: z.string(),
  assetId: z.string(),
  assetChecksum: z.string().nullish(),
  verificationGeneration: z.number().int(),
  attemptNumber: z.number().int(),
  evidenceKind: MediaAssetKindSchema,
  provider: z.string(),
  providerTaskId: z.string().nullish(),
  ruleVersion: z.string(),
  policyVersion: z.string(),
  status: ModerationStatusSchema,
  reasonCode: z.string(),
  categories: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  rawEnvelope: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  validUntil: z.date().nullish(),
  createdAt: z.date(),
});

export type AssetModerationResultType = z.infer<typeof AssetModerationResultSchema>;


// File: GenerationRetryRequest.schema.ts

export const GenerationRetryRequestSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  submittedByUserId: z.string(),
  sourceJobId: z.string(),
  resultJobId: z.string().nullish(),
  quoteId: z.string().nullish(),
  idempotencyKey: z.string(),
  status: GenerationRetryRequestStatusSchema.default("PROCESSING"),
  operationFingerprint: z.string(),
  operationSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  leaseToken: z.string().nullish(),
  leasedUntil: z.date().nullish(),
  errorCode: z.string().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
  completedAt: z.date().nullish(),
});

export type GenerationRetryRequestType = z.infer<typeof GenerationRetryRequestSchema>;


// File: MediaOwnerStorageFence.schema.ts

export const MediaOwnerStorageFenceSchema = z.object({
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  revision: z.bigint().default(BigInt(0)),
});

export type MediaOwnerStorageFenceType = z.infer<typeof MediaOwnerStorageFenceSchema>;


// File: StorageUsageReservation.schema.ts

export const StorageUsageReservationSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  bytes: z.bigint(),
  status: StorageReservationStatusSchema.default("ACTIVE"),
  referenceKey: z.string(),
  createdAt: z.date(),
  expiresAt: z.date(),
  releasedAt: z.date().nullish(),
});

export type StorageUsageReservationType = z.infer<typeof StorageUsageReservationSchema>;


// File: CreditAccount.schema.ts

export const CreditAccountSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  spendableCredits: z.bigint().default(BigInt(0)),
  reservedCredits: z.bigint().default(BigInt(0)),
  creditDebt: z.bigint().default(BigInt(0)),
  freeGenerationCount: z.number().int(),
  outputModerationGraceJobId: z.string().nullish(),
  version: z.number().int(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type CreditAccountType = z.infer<typeof CreditAccountSchema>;


// File: CreditLot.schema.ts

export const CreditLotSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  grantReferenceKey: z.string(),
  grantedAmount: z.bigint(),
  remainingAmount: z.bigint(),
  expiredUnrefundedAmount: z.bigint().default(BigInt(0)),
  reservedAmount: z.bigint().default(BigInt(0)),
  expiresAt: z.date().nullish(),
  createdAt: z.date(),
});

export type CreditLotType = z.infer<typeof CreditLotSchema>;


// File: CreditReservation.schema.ts

export const CreditReservationSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  jobId: z.string(),
  amount: z.bigint(),
  settledAmount: z.bigint().default(BigInt(0)),
  releasedAmount: z.bigint().default(BigInt(0)),
  status: CreditReservationStatusSchema.default("ACTIVE"),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type CreditReservationType = z.infer<typeof CreditReservationSchema>;


// File: CreditReservationAllocation.schema.ts

export const CreditReservationAllocationSchema = z.object({
  id: z.string(),
  reservationId: z.string(),
  lotId: z.string(),
  amount: z.bigint(),
  settledAmount: z.bigint().default(BigInt(0)),
  releasedAmount: z.bigint().default(BigInt(0)),
  revokedAmount: z.bigint().default(BigInt(0)),
  revokedSettledAmount: z.bigint().default(BigInt(0)),
  revokedReleasedAmount: z.bigint().default(BigInt(0)),
  createdAt: z.date(),
});

export type CreditReservationAllocationType = z.infer<typeof CreditReservationAllocationSchema>;


// File: CreditLedgerEntry.schema.ts

export const CreditLedgerEntrySchema = z.object({
  id: z.string(),
  accountId: z.string(),
  lotId: z.string().nullish(),
  reservationId: z.string().nullish(),
  type: CreditLedgerEntryTypeSchema,
  amount: z.bigint(),
  referenceKey: z.string(),
  metadata: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  createdAt: z.date(),
});

export type CreditLedgerEntryModel = z.infer<typeof CreditLedgerEntrySchema>;

// File: ProviderWebhookEvent.schema.ts

export const ProviderWebhookEventSchema = z.object({
  id: z.string(),
  provider: z.string(),
  providerEventId: z.string(),
  providerTaskId: z.string().nullish(),
  verifiedAt: z.date(),
  receivedAt: z.date(),
  providerOccurredAt: z.date().nullish(),
  providerSequence: z.bigint().nullish(),
  envelope: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  status: EventProcessingStatusSchema.default("RECEIVED"),
  processedAt: z.date().nullish(),
  failureReason: z.string().nullish(),
  processingToken: z.string().nullish(),
  processingLeasedUntil: z.date().nullish(),
});

export type ProviderWebhookEventType = z.infer<typeof ProviderWebhookEventSchema>;


// File: MediaWorkflowPhaseOwner.schema.ts

export const MediaWorkflowPhaseOwnerSchema = z.object({
  phaseKey: z.string(),
  phaseKind: z.string(),
  subjectId: z.string(),
  generation: z.number().int(),
  workflowId: z.string(),
  epoch: z.number().int().default(1),
  leasedUntil: z.date(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type MediaWorkflowPhaseOwnerType = z.infer<typeof MediaWorkflowPhaseOwnerSchema>;


// File: OutboxEvent.schema.ts

export const OutboxEventSchema = z.object({
  id: z.string(),
  eventType: z.string(),
  aggregateType: z.string(),
  aggregateId: z.string(),
  dedupeKey: z.string(),
  payload: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  status: OutboxEventStatusSchema.default("PENDING"),
  attempts: z.number().int(),
  availableAt: z.date(),
  leaseOwner: z.string().nullish(),
  leaseToken: z.string().nullish(),
  leasedUntil: z.date().nullish(),
  processedAt: z.date().nullish(),
  lastError: z.string().nullish(),
  createdAt: z.date(),
});

export type OutboxEventType = z.infer<typeof OutboxEventSchema>;


// File: GuestTrialEntitlement.schema.ts

export const GuestTrialEntitlementSchema = z.object({
  subjectKey: z.string(),
  trialId: z.string(),
  reservedJobId: z.string().nullish(),
  createdAt: z.date(),
});

export type GuestTrialEntitlementType = z.infer<typeof GuestTrialEntitlementSchema>;


// File: PortraitPackTrial.schema.ts

export const PortraitPackTrialSchema = z.object({
  subjectKey: z.string(),
  slot: z.number().int(),
  requestId: z.string(),
  cardKeys: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  createdAt: z.date(),
});

export type PortraitPackTrialType = z.infer<typeof PortraitPackTrialSchema>;


// File: GuestSessionBootstrap.schema.ts

export const GuestSessionBootstrapSchema = z.object({
  id: z.string(),
  ownerId: z.string().nullish(),
  promotionPeriod: z.string(),
  claimHash: z.string(),
  idempotencyKey: z.string(),
  claimedDraftId: z.string().nullish(),
  sourceAssetId: z.string().nullish(),
  principalLeaseToken: z.string().nullish(),
  principalLeaseExpiresAt: z.date().nullish(),
  version: z.number().int(),
  createdAt: z.date(),
  expiresAt: z.date(),
  completedAt: z.date().nullish(),
});

export type GuestSessionBootstrapType = z.infer<typeof GuestSessionBootstrapSchema>;


// File: GuestMediaTrial.schema.ts

export const GuestMediaTrialSchema = z.object({
  id: z.string(),
  ownerId: z.string().nullish(),
  promotionPeriod: z.string(),
  eligibility: GuestTrialEligibilitySchema.default("AVAILABLE"),
  sponsorCredits: z.bigint().default(BigInt("5")),
  sourceDraftId: z.string().nullish(),
  sourceBootstrapId: z.string().nullish(),
  sourceAssetId: z.string().nullish(),
  sourceSessionHash: z.string().nullish(),
  deviceHash: z.string().nullish(),
  ipHash: z.string().nullish(),
  subnetHash: z.string().nullish(),
  capabilityVersion: z.string(),
  idempotencyFingerprint: z.string().nullish(),
  abuseEvidenceExpiresAt: z.date(),
  abuseEvidenceDeletedAt: z.date().nullish(),
  replacementCount: z.number().int(),
  frozenQuotedRiskMicros: z.bigint(),
  riskState: GuestRiskStateSchema.default("HELD"),
  projectedDispatchAt: z.date(),
  estimateExpiresAt: z.date(),
  currentJobId: z.string().nullish(),
  consumedJobId: z.string().nullish(),
  cleanupOutboxEventId: z.string().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
  linkedAt: z.date().nullish(),
  providerBoundaryAt: z.date().nullish(),
  terminalAt: z.date().nullish(),
  consumedAt: z.date().nullish(),
  expiresAt: z.date(),
});

export type GuestMediaTrialType = z.infer<typeof GuestMediaTrialSchema>;


// File: GuestLinkIntent.schema.ts

export const GuestLinkIntentSchema = z.object({
  id: z.string(),
  trialId: z.string().nullish(),
  claimedDraftId: z.string().nullish(),
  anonymousOwnerId: z.string(),
  promotionPeriod: z.string(),
  sourceSessionHash: z.string(),
  deviceHash: z.string(),
  returnPath: z.string(),
  state: GuestLinkStateSchema.default("NONE"),
  tokenHash: z.string(),
  idempotencyKey: z.string(),
  registeredUserId: z.string().nullish(),
  createdAt: z.date(),
  expiresAt: z.date(),
  linkedAt: z.date().nullish(),
});

export type GuestLinkIntentType = z.infer<typeof GuestLinkIntentSchema>;


// File: GuestResultAccessGrant.schema.ts

export const GuestResultAccessGrantSchema = z.object({
  id: z.string(),
  trialId: z.string(),
  guestJobId: z.string(),
  registeredUserId: z.string(),
  grantTokenHash: z.string(),
  createdAt: z.date(),
  expiresAt: z.date(),
  consumedAt: z.date().nullish(),
});

export type GuestResultAccessGrantType = z.infer<typeof GuestResultAccessGrantSchema>;


// File: GuestAbuseBucket.schema.ts

export const GuestAbuseBucketSchema = z.object({
  id: z.string(),
  scope: z.string(),
  subjectHash: z.string(),
  windowStart: z.date(),
  windowEnd: z.date(),
  requestCount: z.bigint().default(BigInt("0")),
  rejectionCount: z.bigint().default(BigInt("0")),
  blockedUntil: z.date().nullish(),
  expiresAt: z.date(),
  version: z.number().int(),
  updatedAt: z.date(),
});

export type GuestAbuseBucketType = z.infer<typeof GuestAbuseBucketSchema>;


// File: GuestRiskBudgetBucket.schema.ts

export const GuestRiskBudgetBucketSchema = z.object({
  id: z.string(),
  promotionPeriod: z.string(),
  subjectHash: z.string(),
  reservedMicros: z.bigint().default(BigInt("0")),
  consumedMicros: z.bigint().default(BigInt("0")),
  hardLimitMicros: z.bigint().nullish(),
  expiresAt: z.date(),
  version: z.number().int(),
  updatedAt: z.date(),
});

export type GuestRiskBudgetBucketType = z.infer<typeof GuestRiskBudgetBucketSchema>;


// File: BillingPlan.schema.ts

export const BillingPlanSchema = z.object({
  id: z.string(),
  provider: z.string(),
  providerPriceId: z.string(),
  productKind: PaymentProductKindSchema.default("PLAN"),
  name: z.string(),
  creditsPerPeriod: z.bigint(),
  priceMicros: z.bigint(),
  currency: z.string(),
  active: z.boolean().default(true),
  version: z.number().int().default(1),
  metadata: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type BillingPlanType = z.infer<typeof BillingPlanSchema>;


// File: Subscription.schema.ts

export const SubscriptionSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  provider: z.string(),
  providerSubscriptionId: z.string(),
  planId: z.string(),
  purchaseId: z.string().nullish(),
  status: SubscriptionStatusSchema,
  currentPeriodStart: z.date().nullish(),
  currentPeriodEnd: z.date().nullish(),
  cancelAtPeriodEnd: z.boolean(),
  cancellationRequestedAt: z.date().nullish(),
  renewalDisabledAt: z.date().nullish(),
  cancellationError: z.string().nullish(),
  scheduledPlanId: z.string().nullish(),
  lastProviderEventAt: z.date().nullish(),
  lastProviderEventId: z.string().nullish(),
  lastReconciliationSweepId: z.string().nullish(),
  lastReconciliationAppliedSweepId: z.string().nullish(),
  lastReconciledAt: z.date().nullish(),
  graceEndsAt: z.date().nullish(),
  refundTerminationRequestedAt: z.date().nullish(),
  refundTerminationPaymentId: z.string().nullish(),
  refundTerminationEnvironment: z.string().nullish(),
  refundTerminatedAt: z.date().nullish(),
  refundTerminationError: z.string().nullish(),
  initialPaymentEvidence: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type SubscriptionType = z.infer<typeof SubscriptionSchema>;


// File: PaymentCustomer.schema.ts

export const PaymentCustomerSchema = z.object({
  id: z.string(),
  provider: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  providerCustomerId: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type PaymentCustomerType = z.infer<typeof PaymentCustomerSchema>;


// File: PaymentCheckoutIntent.schema.ts

export const PaymentCheckoutIntentSchema = z.object({
  id: z.string(),
  provider: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  submittedByUserId: z.string(),
  productKind: PaymentProductKindSchema.default("PLAN"),
  billingPlanId: z.string(),
  planKey: z.string(),
  interval: z.string(),
  idempotencyKey: z.string(),
  providerSessionId: z.string().nullish(),
  providerOrderId: z.string().nullish(),
  providerCheckoutUrl: z.string().nullish(),
  checkoutRecovery: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  attribution: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  activeScopeKey: z.string().nullish(),
  creditPackCatalogVersion: z.string().nullish(),
  creditPackPricingVersion: z.string().nullish(),
  creditPackSubscriberEligibilityVersion: z.string().nullish(),
  creditPackBaseCredits: z.bigint().nullish(),
  creditPackBonusCredits: z.bigint().nullish(),
  creditPackTotalCredits: z.bigint().nullish(),
  creditPackExpiryMonths: z.number().int().nullish(),
  creditPackSubscriberBonusEligible: z.boolean().nullish(),
  creditPackSubscriberSubscriptionId: z.string().nullish(),
  creditPackSubscriberPlanKey: z.string().nullish(),
  creditPackEligibilityEvaluatedAt: z.date().nullish(),
  status: PaymentCheckoutIntentStatusSchema.default("CREATED"),
  expiresAt: z.date().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
  imagePassOfferSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
});

export type PaymentCheckoutIntentType = z.infer<typeof PaymentCheckoutIntentSchema>;


// File: PaymentCheckoutIntentIdempotencyAlias.schema.ts

export const PaymentCheckoutIntentIdempotencyAliasSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  idempotencyKey: z.string(),
  checkoutIntentId: z.string(),
  createdAt: z.date(),
});

export type PaymentCheckoutIntentIdempotencyAliasType = z.infer<typeof PaymentCheckoutIntentIdempotencyAliasSchema>;


// File: ImagePassGrant.schema.ts

export const ImagePassGrantSchema = z.object({
  id: z.string(),
  checkoutIntentId: z.string(),
  purchaseId: z.string().nullish(),
  ownerId: z.string(),
  provider: z.string(),
  providerOrderId: z.string(),
  providerPaymentId: z.string(),
  paidAmountMicros: z.bigint(),
  currency: z.string(),
  offerSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  status: z.string().default("ACTIVE"),
  paidAt: z.date(),
  createdAt: z.date(),
});

export type ImagePassGrantType = z.infer<typeof ImagePassGrantSchema>;


// File: ImagePassUnit.schema.ts

export const ImagePassUnitSchema = z.object({
  id: z.string(),
  grantId: z.string(),
  ordinal: z.number().int(),
  status: z.string().default("AVAILABLE"),
});

export type ImagePassUnitType = z.infer<typeof ImagePassUnitSchema>;


// File: ImagePassReservation.schema.ts

export const ImagePassReservationSchema = z.object({
  id: z.string(),
  unitId: z.string(),
  jobId: z.string(),
  ownerId: z.string(),
  status: z.string().default("ACTIVE"),
  createdAt: z.date(),
  finalizedAt: z.date().nullish(),
});

export type ImagePassReservationType = z.infer<typeof ImagePassReservationSchema>;


// File: ImagePassLedgerEntry.schema.ts

export const ImagePassLedgerEntrySchema = z.object({
  id: z.string(),
  grantId: z.string(),
  unitId: z.string().nullish(),
  jobId: z.string().nullish(),
  operation: z.string(),
  referenceKey: z.string(),
  metadata: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  createdAt: z.date(),
});

export type ImagePassLedgerEntryType = z.infer<typeof ImagePassLedgerEntrySchema>;


// File: ImagePassAdjustment.schema.ts

export const ImagePassAdjustmentSchema = z.object({
  id: z.string(),
  grantId: z.string(),
  provider: z.string(),
  providerAdjustmentId: z.string(),
  kind: z.string(),
  amountMicros: z.bigint(),
  currency: z.string(),
  occurredAt: z.date(),
  createdAt: z.date(),
});

export type ImagePassAdjustmentType = z.infer<typeof ImagePassAdjustmentSchema>;


// File: CreditPackFulfillment.schema.ts

export const CreditPackFulfillmentSchema = z.object({
  id: z.string(),
  purchaseId: z.string().nullish(),
  checkoutIntentId: z.string(),
  billingPlanId: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  provider: z.string(),
  providerOrderId: z.string(),
  providerPaymentId: z.string(),
  paidAmountMicros: z.bigint(),
  currency: z.string(),
  baseCredits: z.bigint(),
  bonusCredits: z.bigint(),
  grantedCredits: z.bigint(),
  refundedAmountMicros: z.bigint().default(BigInt("0")),
  refundedCredits: z.bigint().default(BigInt("0")),
  grantReferenceKey: z.string(),
  paidAt: z.date(),
  expiresAt: z.date(),
  status: CreditPackFulfillmentStatusSchema.default("FULFILLED"),
  fulfilledAt: z.date(),
  updatedAt: z.date(),
});

export type CreditPackFulfillmentType = z.infer<typeof CreditPackFulfillmentSchema>;


// File: CreditPackAdjustment.schema.ts

export const CreditPackAdjustmentSchema = z.object({
  id: z.string(),
  fulfillmentId: z.string(),
  provider: z.string(),
  providerAdjustmentId: z.string(),
  kind: z.string().default("REFUND"),
  amountMicros: z.bigint(),
  currency: z.string(),
  status: CreditPackAdjustmentStatusSchema,
  providerCreatedAt: z.date(),
  lastProviderChangeAt: z.date(),
  lastProviderChangeId: z.string(),
  finalizedCredits: z.bigint().default(BigInt("0")),
  creditsFinalizedAt: z.date().nullish(),
  refundReferenceKey: z.string().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type CreditPackAdjustmentType = z.infer<typeof CreditPackAdjustmentSchema>;


// File: BillingPeriod.schema.ts

export const BillingPeriodSchema = z.object({
  id: z.string(),
  subscriptionId: z.string(),
  startsAt: z.date(),
  endsAt: z.date(),
  status: BillingPeriodStatusSchema.default("PENDING"),
  creditAmount: z.bigint(),
  grantReferenceKey: z.string().nullish(),
  providerInvoiceId: z.string().nullish(),
  providerInvoicePaymentId: z.string().nullish(),
  providerChargeId: z.string().nullish(),
  providerPaymentIntentId: z.string().nullish(),
  paidAmount: z.bigint().default(BigInt(0)),
  refundedAmount: z.bigint().default(BigInt(0)),
  refundedCredits: z.bigint().default(BigInt(0)),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type BillingPeriodType = z.infer<typeof BillingPeriodSchema>;


// File: SubscriptionPaymentAdjustment.schema.ts

export const SubscriptionPaymentAdjustmentSchema = z.object({
  id: z.string(),
  subscriptionId: z.string(),
  provider: z.string(),
  providerPaymentId: z.string(),
  providerAdjustmentId: z.string(),
  kind: z.string().default("REFUND"),
  amountMicros: z.bigint(),
  currency: z.string(),
  providerCreatedAt: z.date(),
  paymentEventId: z.string().nullish(),
  finalizedCredits: z.bigint().default(BigInt("0")),
  creditsFinalizedAt: z.date().nullish(),
  createdAt: z.date(),
});

export type SubscriptionPaymentAdjustmentType = z.infer<typeof SubscriptionPaymentAdjustmentSchema>;


// File: PaymentReconciliationCheckpoint.schema.ts

export const PaymentReconciliationCheckpointSchema = z.object({
  id: z.string(),
  provider: z.string(),
  windowStart: z.date(),
  windowEnd: z.date().nullish(),
  cursor: z.string().nullish(),
  leaseToken: z.string().nullish(),
  leasedUntil: z.date().nullish(),
  lastCompletedAt: z.date().nullish(),
  lastError: z.string().nullish(),
  updatedAt: z.date(),
});

export type PaymentReconciliationCheckpointType = z.infer<typeof PaymentReconciliationCheckpointSchema>;


// File: PaymentEvent.schema.ts

export const PaymentEventSchema = z.object({
  id: z.string(),
  provider: z.string(),
  providerEnvironment: z.string().nullish(),
  providerEventId: z.string(),
  normalizedTransactionId: z.string().nullish(),
  providerSubscriptionId: z.string().nullish(),
  verifiedAt: z.date(),
  receivedAt: z.date(),
  envelope: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  status: EventProcessingStatusSchema.default("RECEIVED"),
  processedAt: z.date().nullish(),
  failureReason: z.string().nullish(),
  attemptCount: z.number().int(),
  lastTriggerAttempt: z.number().int().nullish(),
  lastAttemptAt: z.date().nullish(),
  lastTriggerRunId: z.string().nullish(),
  lastErrorClass: z.string().nullish(),
  processingToken: z.string().nullish(),
  processingLeasedUntil: z.date().nullish(),
});

export type PaymentEventType = z.infer<typeof PaymentEventSchema>;


// File: StripeRefund.schema.ts

export const StripeRefundSchema = z.object({
  id: z.string(),
  provider: z.string(),
  providerRefundId: z.string(),
  providerChargeId: z.string(),
  providerPaymentIntentId: z.string().nullish(),
  amount: z.bigint(),
  currency: z.string(),
  status: StripeRefundStatusSchema,
  providerCreatedAt: z.date(),
  lastProviderChangeAt: z.date(),
  lastProviderChangeId: z.string(),
  finalizedCredits: z.bigint().default(BigInt("0")),
  creditsFinalizedAt: z.date().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type StripeRefundType = z.infer<typeof StripeRefundSchema>;


// File: StripeRefundRepairAuthority.schema.ts

export const StripeRefundRepairAuthoritySchema = z.object({
  id: z.string(),
  approvalKey: z.string(),
  refundId: z.string(),
  issueId: z.string(),
  action: StripeRefundRepairActionSchema,
  lifecycleStatus: StripeRefundStatusSchema,
  lifecycleLastProviderChangeId: z.string(),
  lifecycleLastProviderChangeAt: z.date(),
  approvedCredits: z.bigint(),
  ledgerFingerprint: z.string(),
  approvedByUserId: z.string(),
  reason: z.string(),
  createdAt: z.date(),
});

export type StripeRefundRepairAuthorityType = z.infer<typeof StripeRefundRepairAuthoritySchema>;


// File: StripeRefundRepairReceipt.schema.ts

export const StripeRefundRepairReceiptSchema = z.object({
  id: z.string(),
  authorityId: z.string(),
  operationKey: z.string(),
  appliedByUserId: z.string(),
  reason: z.string(),
  compensatedCredits: z.bigint().default(BigInt("0")),
  appliedAt: z.date(),
});

export type StripeRefundRepairReceiptType = z.infer<typeof StripeRefundRepairReceiptSchema>;


// File: StripeRefundReceipt.schema.ts

export const StripeRefundReceiptSchema = z.object({
  id: z.string(),
  refundId: z.string(),
  paymentEventId: z.string(),
  createdAt: z.date(),
});

export type StripeRefundReceiptType = z.infer<typeof StripeRefundReceiptSchema>;


// File: StripeReconciliationCheckpoint.schema.ts

export const StripeReconciliationCheckpointSchema = z.object({
  id: z.string(),
  provider: z.string(),
  status: StripeReconciliationStatusSchema.default("IDLE"),
  sweepId: z.string().nullish(),
  sweepCutoff: z.date().nullish(),
  stage: StripeReconciliationStageSchema.default("SUBSCRIPTIONS"),
  cursor: z.string().nullish(),
  leaseToken: z.string().nullish(),
  leasedUntil: z.date().nullish(),
  pagesProcessed: z.number().int(),
  continuationSequence: z.number().int(),
  failureCount: z.number().int(),
  lastAttemptAt: z.date().nullish(),
  lastCompletedAt: z.date().nullish(),
  lastErrorCode: z.string().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type StripeReconciliationCheckpointType = z.infer<typeof StripeReconciliationCheckpointSchema>;


// File: StripeReconciliationIssue.schema.ts

export const StripeReconciliationIssueSchema = z.object({
  id: z.string(),
  issueKey: z.string(),
  provider: z.string(),
  sweepId: z.string(),
  stage: StripeReconciliationStageSchema,
  code: z.string(),
  entityType: z.string(),
  providerObjectId: z.string(),
  status: StripeReconciliationIssueStatusSchema.default("OPEN"),
  details: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  occurrences: z.number().int().default(1),
  firstSeenAt: z.date(),
  lastSeenAt: z.date(),
  resolvedAt: z.date().nullish(),
});

export type StripeReconciliationIssueType = z.infer<typeof StripeReconciliationIssueSchema>;


// File: RuntimeConfigOverride.schema.ts

export const RuntimeConfigOverrideSchema = z.object({
  id: z.string(),
  configKey: z.string(),
  version: z.number().int(),
  value: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  active: z.boolean().default(true),
  reason: z.string(),
  createdByUserId: z.string(),
  createdAt: z.date(),
  revertedAt: z.date().nullish(),
  revertedByUserId: z.string().nullish(),
});

export type RuntimeConfigOverrideType = z.infer<typeof RuntimeConfigOverrideSchema>;


// File: AuditLog.schema.ts

export const AuditLogSchema = z.object({
  id: z.string(),
  actorUserId: z.string().nullish(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string(),
  before: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  after: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  metadata: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  createdAt: z.date(),
});

export type AuditLogType = z.infer<typeof AuditLogSchema>;


// File: RateLimitBucket.schema.ts

export const RateLimitBucketSchema = z.object({
  id: z.string(),
  action: z.string(),
  subjectHash: z.string(),
  windowStart: z.date(),
  windowEnd: z.date(),
  count: z.bigint().default(BigInt(0)),
  updatedAt: z.date(),
});

export type RateLimitBucketType = z.infer<typeof RateLimitBucketSchema>;


// File: GenerationDraft.schema.ts

export const GenerationDraftSchema = z.object({
  id: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  submittedByUserId: z.string(),
  claimTokenHash: z.string(),
  assetId: z.string().nullish(),
  productKey: z.string().nullish(),
  inputSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  status: GenerationDraftStatusSchema.default("ACTIVE"),
  createdAt: z.date(),
  updatedAt: z.date(),
  expiresAt: z.date(),
});

export type GenerationDraftType = z.infer<typeof GenerationDraftSchema>;


// File: Notification.schema.ts

export const NotificationSchema = z.object({
  id: z.string(),
  userId: z.string(),
  type: NotificationTypeSchema,
  data: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").default({}),
  link: z.string().nullish(),
  read: z.boolean(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type NotificationModel = z.infer<typeof NotificationSchema>;

// File: UserNotificationPreference.schema.ts

export const UserNotificationPreferenceSchema = z.object({
  id: z.string(),
  userId: z.string(),
  type: NotificationTypeSchema,
  target: NotificationTargetSchema,
  createdAt: z.date(),
});

export type UserNotificationPreferenceType = z.infer<typeof UserNotificationPreferenceSchema>;


// File: VideoTemplateExecution.schema.ts

export const VideoTemplateExecutionSchema = z.object({
  jobId: z.string(),
  templateSnapshot: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  orderedRoleIdentities: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  sceneState: z.string().default("PENDING"),
  sceneSubmissionUncertain: z.boolean(),
  sceneCallbackTokenHash: z.string().nullish(),
  sceneProviderTaskId: z.string().nullish(),
  sceneProviderEvidence: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  sceneAssetId: z.string().nullish(),
  inputReview: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").default({}),
  sceneReview: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").default({}),
  resolvedInputIdentity: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  stageData: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").default({}),
  submittedAt: z.date().nullish(),
  acceptedAt: z.date().nullish(),
  completedAt: z.date().nullish(),
  resolvedAt: z.date().nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type VideoTemplateExecutionType = z.infer<typeof VideoTemplateExecutionSchema>;


// File: AdminServiceAccount.schema.ts

export const AdminServiceAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
  scope: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  scopeKey: z.string(),
  permissions: z.array(z.string()),
  disabledAt: z.date().nullish(),
  createdByUserId: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type AdminServiceAccountType = z.infer<typeof AdminServiceAccountSchema>;


// File: AdminApiKey.schema.ts

export const AdminApiKeySchema = z.object({
  id: z.string(),
  serviceAccountId: z.string(),
  name: z.string(),
  keyHash: z.string(),
  keyPrefix: z.string(),
  expiresAt: z.date(),
  revokedAt: z.date().nullish(),
  lastUsedAt: z.date().nullish(),
  createdByUserId: z.string(),
  createdAt: z.date(),
});

export type AdminApiKeyType = z.infer<typeof AdminApiKeySchema>;


// File: AdminExecution.schema.ts

export const AdminExecutionSchema = z.object({
  id: z.string(),
  actorId: z.string(),
  actorType: z.string(),
  credentialId: z.string().nullish(),
  scope: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  scopeKey: z.string(),
  operation: z.string(),
  inputHash: z.string(),
  targetId: z.string().nullish(),
  status: z.string(),
  response: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  errorCode: z.string().nullish(),
  createdAt: z.date(),
  completedAt: z.date().nullish(),
});

export type AdminExecutionType = z.infer<typeof AdminExecutionSchema>;


// File: AdminBotConfig.schema.ts

export const AdminBotConfigSchema = z.object({
  id: z.string(),
  payload: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10"),
  encryptedSecrets: z.string().nullish(),
  version: z.number().int().default(1),
  updatedBy: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type AdminBotConfigType = z.infer<typeof AdminBotConfigSchema>;


// File: AdminBotReceipt.schema.ts

export const AdminBotReceiptSchema = z.object({
  id: z.string(),
  eventKey: z.string(),
  event: z.string(),
  status: z.string(),
  results: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  createdAt: z.date(),
  completedAt: z.date().nullish(),
});

export type AdminBotReceiptType = z.infer<typeof AdminBotReceiptSchema>;


// File: SupportTicket.schema.ts

export const SupportTicketSchema = z.object({
  id: z.string(),
  createdByUserId: z.string().nullish(),
  organizationId: z.string().nullish(),
  subject: z.string(),
  status: z.string().default("OPEN"),
  requestKey: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
  feedbackKey: z.string().nullish(),
  feedbackEmail: z.string().nullish(),
});

export type SupportTicketType = z.infer<typeof SupportTicketSchema>;


// File: SupportTicketMessage.schema.ts

export const SupportTicketMessageSchema = z.object({
  id: z.string(),
  ticketId: z.string(),
  authorType: z.string(),
  authorId: z.string(),
  body: z.string(),
  requestKey: z.string(),
  createdAt: z.date(),
});

export type SupportTicketMessageType = z.infer<typeof SupportTicketMessageSchema>;


// File: AdminRefundRequest.schema.ts

export const AdminRefundRequestSchema = z.object({
  id: z.string(),
  paymentKey: z.string(),
  orderNo: z.string(),
  ownerType: OwnerTypeSchema,
  ownerId: z.string(),
  provider: z.string(),
  providerEnvironment: z.string(),
  productKind: PaymentProductKindSchema,
  providerPaymentId: z.string(),
  providerOrderId: z.string().nullish(),
  subscriptionId: z.string().nullish(),
  amountMicros: z.bigint(),
  currency: z.string(),
  status: z.string().default("PENDING"),
  providerRequestId: z.string(),
  providerRefundId: z.string().nullish(),
  reason: z.string().nullish(),
  cancelSubscription: z.boolean(),
  requestedBy: z.string(),
  processingToken: z.string().nullish(),
  processingLeasedUntil: z.date().nullish(),
  providerAcceptedAt: z.date().nullish(),
  completedAt: z.date().nullish(),
  lastError: z.string().nullish(),
  result: z.unknown().refine((val) => { const getDepth = (obj: unknown, depth: number = 0): number => { if (depth > 10) return depth; if (obj === null || typeof obj !== 'object') return depth; const values = Object.values(obj as Record<string, unknown>); if (values.length === 0) return depth; return Math.max(...values.map(v => getDepth(v, depth + 1))); }; return getDepth(val) <= 10; }, "JSON nesting depth exceeds maximum of 10").nullish(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type AdminRefundRequestType = z.infer<typeof AdminRefundRequestSchema>;

