import { abortUploadSession } from "./procedures/abort-upload-session";
import { listMediaAuditLog } from "./procedures/admin-audit-log";
import { adminImageContentDetail, adminImageContentList } from "./procedures/admin-content";
import {
	adminContentCleanupPreview,
	adminContentCleanupExecute,
	adminContentCleanupRecent,
} from "./procedures/admin-content-cleanup";
import { adminContentCustomers, adminCustomerContent } from "./procedures/admin-customer-content";
import {
	adminGrowthOperations,
	adminMediaDiagnostics,
	adminMediaHealth,
	adminMediaTotals,
	adminGuestDiagnostics,
	listUncertainGenerationAttempts,
} from "./procedures/admin-diagnostics";
import { adminGuestCapacity, setGuestPrincipalCapacity } from "./procedures/admin-guest-capacity";
import {
	replayMediaEvent,
	requeueMediaVerification,
	resolveUncertainSubmission,
	retryMediaJobStage,
	rollbackMediaRuntimeOverride,
	setMediaRuntimeOverride,
} from "./procedures/admin-operations";
import {
	adminPromptContentDetail,
	adminPromptContentList,
} from "./procedures/admin-prompt-content";
import { beginGuestLinkIntent } from "./procedures/begin-guest-link-intent";
import { cancelGeneration } from "./procedures/cancel-generation";
import { checkDuplicatePrompt } from "./procedures/check-duplicate-prompt";
import { claimGenerationDraft } from "./procedures/claim-generation-draft";
import { claimGuestDraft } from "./procedures/claim-guest-draft";
import { completeGuestLinkIntent } from "./procedures/complete-guest-link-intent";
import { completeGuestDraftUpload } from "./procedures/complete-guest-upload";
import { completeUploadSession } from "./procedures/complete-upload-session";
import { createGeneration } from "./procedures/create-generation";
import { createGenerationDraft } from "./procedures/create-generation-draft";
import { createGuestDraftUploadIntent } from "./procedures/create-guest-upload-intent";
import { createMultipartPartUrl } from "./procedures/create-multipart-part-url";
import { createQuote } from "./procedures/create-quote";
import { createUploadSession } from "./procedures/create-upload-session";
import { claimDailyCheckIn, getDailyCheckIn } from "./procedures/daily-check-in";
import { deleteAsset } from "./procedures/delete-asset";
import { getAccountInputCopyStatus } from "./procedures/get-account-input-copy-status";
import { getAssetAccessUrl } from "./procedures/get-asset-access-url";
import { getCreditAccount } from "./procedures/get-credit-account";
import { getEditSession } from "./procedures/get-edit-session";
import { getGenerationDuration } from "./procedures/get-generation-duration";
import { getGuestAssetAccessUrl } from "./procedures/get-guest-asset-access-url";
import { getGuestCapability } from "./procedures/get-guest-capability";
import { getGuestEligibility } from "./procedures/get-guest-eligibility";
import { getGrantedGuestJob, getGuestJob } from "./procedures/get-guest-job";
import { getImagePassBalance } from "./procedures/get-image-pass-balance";
import { getJob } from "./procedures/get-job";
import { getPublicCatalog } from "./procedures/get-public-catalog";
import { getTemporaryReferenceStatus } from "./procedures/get-temporary-reference-status";
import { listAssets } from "./procedures/list-assets";
import { listEditSessions } from "./procedures/list-edit-sessions";
import { listJobs } from "./procedures/list-jobs";
import { prepareGuestDraftUpload } from "./procedures/prepare-guest-upload";
import { renameEditSession } from "./procedures/rename-edit-session";
import { resolveKieZeroCostRejection } from "./procedures/resolve-kie-zero-cost-rejection";
import { retryGeneration } from "./procedures/retry-generation";
import { saveReferencePrompt } from "./procedures/save-reference-prompt";
import { submitGeneration } from "./procedures/submit-generation";
import { submitGuestGeneration } from "./procedures/submit-guest-generation";

export { guestMediaProcedure } from "./guest-procedure";

export const mediaRouter = {
	adminContentCustomers,
	adminCustomerContent,
	adminImageContentList,
	adminImageContentDetail,
	adminPromptContentList,
	adminPromptContentDetail,
	adminContentCleanupPreview,
	adminContentCleanupExecute,
	adminContentCleanupRecent,
	adminModerationOperations,
	adminModerationDetail,
	adminModerationProviderResult,
	adminModerationReviewAction,
	adminModerationAcknowledge,
	getPublicCatalog,
	getTemporaryReferenceStatus,
	saveReferencePrompt,
	createQuote,
	createGeneration,
	submitGeneration,
	createGenerationDraft,
	getGuestCapability,
	getGuestEligibility,
	createGuestDraftUploadIntent,
	completeGuestDraftUpload,
	prepareGuestDraftUpload,
	claimGuestDraft,
	submitGuestGeneration,
	getGuestJob,
	getGrantedGuestJob,
	getGuestAssetAccessUrl,
	beginGuestLinkIntent,
	completeGuestLinkIntent,
	claimGenerationDraft,
	getAccountInputCopyStatus,
	cancelGeneration,
	checkDuplicatePrompt,
	retryGeneration,
	getJob,
	getGenerationDuration,
	getImagePassBalance,
	getEditSession,
	listJobs,
	listEditSessions,
	renameEditSession,
	listAssets,
	getCreditAccount,
	getDailyCheckIn,
	claimDailyCheckIn,
	adminMediaDiagnostics,
	adminMediaHealth,
	adminMediaTotals,
	adminGuestDiagnostics,
	adminGrowthOperations,
	adminGuestCapacity,
	setGuestPrincipalCapacity,
	listUncertainGenerationAttempts,
	listMediaAuditLog,
	replayMediaEvent,
	requeueMediaVerification,
	resolveUncertainSubmission,
	resolveKieZeroCostRejection,
	retryMediaJobStage,
	setMediaRuntimeOverride,
	rollbackMediaRuntimeOverride,
	createUploadSession,
	createMultipartPartUrl,
	completeUploadSession,
	abortUploadSession,
	getAssetAccessUrl,
	deleteAsset,
};
import {
	adminModerationOperations,
	adminModerationDetail,
	adminModerationProviderResult,
	adminModerationReviewAction,
	adminModerationAcknowledge,
} from "./procedures/admin-moderation";
