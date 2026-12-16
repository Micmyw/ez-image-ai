import { isPublicModerationReason, type PublicModerationReason } from "@repo/config/client";

const admissionRejections = {
	INSUFFICIENT_CREDITS: "insufficientCredits",
	IMAGE_PASS_INSUFFICIENT: "insufficientImagePasses",
	IMAGE_PASS_SELECTION_INVALID: "imagePassUnavailable",
	IMAGE_PASS_OUTPUT_COUNT_INVALID: "imagePassUnavailable",
	IMAGE_PASS_UNAVAILABLE: "imagePassUnavailable",
	GENERATION_FUNDING_CONFLICT: "fundingChanged",
	ENTITLEMENT_REQUIRED: "qualityUnavailable",
	MODEL_DISABLED: "modelUnavailable",
	ASSET_NOT_READY: "assetNotReady",
	IMAGE_INPUT_TYPE_UNSUPPORTED: "referenceFormat",
	TEMPORARY_REFERENCE_INVALID: "referenceExpired",
	TEMPORARY_REFERENCE_EXPIRED: "referenceExpired",
	QUOTE_EXPIRED: "quoteExpired",
	PRICE_CHANGED: "priceChanged",
	CONTENT_NOT_ALLOWED: "contentNotAllowed",
	SAFETY_CHECK_UNAVAILABLE: "safetyUnavailable",
	CONTENT_REVIEW_REQUIRED: "contentReviewRequired",
	TEXT_LANGUAGE_UNSUPPORTED: "textLanguageUnsupported",
	CONCURRENT_JOB_LIMIT_REACHED: "concurrentLimit",
	PROVIDER_CONCURRENT_JOB_LIMIT_REACHED: "providerBusy",
	RATE_LIMITED: "rateLimited",
	BUDGET_EXCEEDED: "budgetExceeded",
	INPUT_TOO_LARGE: "inputTooLarge",
	CREDIT_DEBT_OUTSTANDING: "safeError",
	STORAGE_QUOTA_EXCEEDED: "safeError",
	GENERATION_RETRY_FAILED: "safeError",
} as const;

const editorErrors = {
	...admissionRejections,
	ASSET_CONTENT_NOT_ALLOWED: "contentNotAllowed",
	TOO_MANY_REQUESTS: "rateLimited",
	PROVIDER_UNAVAILABLE: "serviceUnavailable",
	MEDIA_REQUEST_CONFLICT: "safeError",
} as const;

export type EditorErrorKey = (typeof editorErrors)[keyof typeof editorErrors];

function editorError(code: unknown) {
	return typeof code === "string" && Object.hasOwn(editorErrors, code)
		? editorErrors[code as keyof typeof editorErrors]
		: undefined;
}

export function getEditorErrorKey(error: unknown): EditorErrorKey {
	if (!error || typeof error !== "object") return "safeError";
	const { code, data, message } = error as {
		code?: unknown;
		data?: { code?: unknown };
		message?: unknown;
	};
	if (data?.code !== undefined) return editorError(data.code) ?? "safeError";
	return editorError(code) ?? editorError(message) ?? "safeError";
}

/** Only a structured server rejection can release a submission or retry key. */
export function rejectedMediaCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || !("code" in error) || error.code !== "BAD_REQUEST") return;
	const data = "data" in error ? error.data : null;
	if (
		data &&
		typeof data === "object" &&
		"code" in data &&
		typeof data.code === "string" &&
		Object.hasOwn(admissionRejections, data.code)
	)
		return data.code;
}

export function getPromptSafetyOutcome(
	error: unknown,
): "blocked" | "review" | "unsupportedLanguage" | "unavailable" | null {
	switch (getEditorErrorKey(error)) {
		case "contentNotAllowed":
			return "blocked";
		case "contentReviewRequired":
			return "review";
		case "textLanguageUnsupported":
			return "unsupportedLanguage";
		case "safetyUnavailable":
			return "unavailable";
		default:
			return null;
	}
}

export function getModerationErrorReason(error: unknown): PublicModerationReason | null {
	if (!(error instanceof Error) || getEditorErrorKey(error) !== "contentNotAllowed") return null;
	const data = "data" in error ? error.data : undefined;
	if (!data || typeof data !== "object" || !("moderationReason" in data)) return null;
	return isPublicModerationReason(data.moderationReason) ? data.moderationReason : null;
}
