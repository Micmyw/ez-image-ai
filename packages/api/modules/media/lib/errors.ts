import { ORPCError } from "@orpc/server";
import { isDatabaseSerializationConflict } from "@repo/database/transaction-errors";

import { TextModerationError } from "./public-moderation-reason";

export const MEDIA_ERROR_CODES = [
	"IMAGE_PASS_INSUFFICIENT",
	"IMAGE_PASS_SELECTION_INVALID",
	"IMAGE_PASS_OUTPUT_COUNT_INVALID",
	"IMAGE_PASS_UNAVAILABLE",
	"GENERATION_FUNDING_CONFLICT",
	"INSUFFICIENT_CREDITS",
	"CREDIT_DEBT_OUTSTANDING",
	"ASSET_NOT_READY",
	"IMAGE_INPUT_TYPE_UNSUPPORTED",
	"MODEL_DISABLED",
	"RATE_LIMITED",
	"PROVIDER_UNAVAILABLE",
	"MEDIA_REQUEST_CONFLICT",
	"QUOTE_EXPIRED",
	"PRICE_CHANGED",
	"BUDGET_EXCEEDED",
	"STORAGE_QUOTA_EXCEEDED",
	"ENTITLEMENT_REQUIRED",
	"INPUT_TOO_LARGE",
	"CONCURRENT_JOB_LIMIT_REACHED",
	"PROVIDER_CONCURRENT_JOB_LIMIT_REACHED",
	"CONTENT_NOT_ALLOWED",
	"CONTENT_REVIEW_REQUIRED",
	"TEXT_LANGUAGE_UNSUPPORTED",
	"SAFETY_CHECK_UNAVAILABLE",
	"GENERATION_RETRY_IN_PROGRESS",
	"GENERATION_RETRY_FAILED",
	"IDEMPOTENCY_CONFLICT",
	"NOT_FOUND",
	"TEMPORARY_REFERENCE_INVALID",
	"TEMPORARY_REFERENCE_EXPIRED",
	"ACTIVE_UPLOAD_SESSION_LIMIT_EXCEEDED",
] as const;

export type MediaErrorCode = (typeof MEDIA_ERROR_CODES)[number];

export class MediaPublicError extends Error {
	constructor(public readonly publicCode: MediaErrorCode) {
		super(publicCode);
		this.name = "MediaPublicError";
	}
}

export function toMediaOrpcError(error: unknown): ORPCError<string, unknown> {
	const code = stableMediaErrorCode(error);
	const status =
		code === "NOT_FOUND"
			? "NOT_FOUND"
			: code === "GENERATION_RETRY_IN_PROGRESS" ||
				  code === "IDEMPOTENCY_CONFLICT" ||
				  code === "MEDIA_REQUEST_CONFLICT"
				? "CONFLICT"
				: "BAD_REQUEST";
	return new ORPCError(status, {
		message: code,
		data: {
			code,
			...(code === "CONTENT_NOT_ALLOWED" &&
			error instanceof TextModerationError &&
			error.moderationReason
				? { moderationReason: error.moderationReason }
				: {}),
		},
	});
}

// Only complete domain errors can change the editor's retry or funding decision.
// Database diagnostics can mention quotes, assets and credits after an uncertain commit.
const publicErrors = new Map<string, MediaErrorCode>([
	...MEDIA_ERROR_CODES.map((code) => [code, code] as const),
	["TEXT_MODERATION_REJECT", "CONTENT_NOT_ALLOWED"],
	["TEXT_MODERATION_REVIEW", "CONTENT_REVIEW_REQUIRED"],
	["TEXT_MODERATION_ERROR", "SAFETY_CHECK_UNAVAILABLE"],
	["TEXT_MODERATION_CONFIGURATION_ERROR", "SAFETY_CHECK_UNAVAILABLE"],
	["ASSET_CONTENT_NOT_ALLOWED", "CONTENT_NOT_ALLOWED"],
	["ASSET_CONTENT_CHANGED", "ASSET_NOT_READY"],
	["ASSET_MODERATION_EVIDENCE_STALE", "ASSET_NOT_READY"],
	["REFERENCE_PAIR_UNSUPPORTED", "MODEL_DISABLED"],
	["IMAGE_INPUT_DIMENSIONS_INVALID", "INPUT_TOO_LARGE"],
	["INSUFFICIENT_PAID_CREDITS", "INSUFFICIENT_CREDITS"],
	["GUEST_PRICE_CHANGED", "PRICE_CHANGED"],
	["JOB_NOT_FOUND", "NOT_FOUND"],
]);

export function stableMediaErrorCode(error: unknown): MediaErrorCode {
	if (error instanceof TextModerationError || error instanceof MediaPublicError)
		return error.publicCode;
	if (isDatabaseSerializationConflict(error)) return "MEDIA_REQUEST_CONFLICT";
	if (!(error instanceof Error)) return "PROVIDER_UNAVAILABLE";
	if ("code" in error && error.code === "IDEMPOTENCY_CONFLICT") return error.code;
	return publicErrors.get(error.message) ?? "PROVIDER_UNAVAILABLE";
}
