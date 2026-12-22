import { generationErrorCategory } from "@repo/utils/lib/generation-diagnostics";
import { describe, expect, it } from "vitest";

import { getEditorErrorKey, getModerationErrorReason } from "./editor-error";

describe("getEditorErrorKey", () => {
	it.each([
		["CONTENT_NOT_ALLOWED", "content_rejected"],
		["ASSET_CONTENT_NOT_ALLOWED", "content_rejected"],
		["CONTENT_REVIEW_REQUIRED", "review_required"],
		["SAFETY_CHECK_UNAVAILABLE", "safety_unavailable"],
		["INSUFFICIENT_CREDITS", "insufficient_credits"],
		["UNKNOWN_SAFETY_ERROR", "unknown"],
	])("keeps %s separate in the generation report", (code, expected) => {
		expect(generationErrorCategory(getEditorErrorKey({ data: { code } }))).toBe(expected);
	});
	it.each([
		["INSUFFICIENT_CREDITS", "insufficientCredits"],
		["IMAGE_PASS_INSUFFICIENT", "insufficientImagePasses"],
		["IMAGE_PASS_SELECTION_INVALID", "imagePassUnavailable"],
		["IMAGE_PASS_OUTPUT_COUNT_INVALID", "imagePassUnavailable"],
		["IMAGE_PASS_UNAVAILABLE", "imagePassUnavailable"],
		["GENERATION_FUNDING_CONFLICT", "fundingChanged"],
		["ENTITLEMENT_REQUIRED", "qualityUnavailable"],
		["ASSET_NOT_READY", "assetNotReady"],
		["IMAGE_INPUT_TYPE_UNSUPPORTED", "referenceFormat"],
		["MODEL_DISABLED", "modelUnavailable"],
		["PROVIDER_UNAVAILABLE", "serviceUnavailable"],
		["QUOTE_EXPIRED", "quoteExpired"],
		["PRICE_CHANGED", "priceChanged"],
		["CONTENT_REVIEW_REQUIRED", "contentReviewRequired"],
		["TEXT_LANGUAGE_UNSUPPORTED", "textLanguageUnsupported"],
		["CONTENT_NOT_ALLOWED", "contentNotAllowed"],
		["CONCURRENT_JOB_LIMIT_REACHED", "concurrentLimit"],
		["PROVIDER_CONCURRENT_JOB_LIMIT_REACHED", "providerBusy"],
		["RATE_LIMITED", "rateLimited"],
		["BUDGET_EXCEEDED", "budgetExceeded"],
		["INPUT_TOO_LARGE", "inputTooLarge"],
		["MEDIA_REQUEST_CONFLICT", "safeError"],
	] as const)("maps %s to safe editor copy", (code, key) => {
		expect(getEditorErrorKey(new Error(code))).toBe(key);
	});
	it.each([
		["IMAGE_INPUT_TYPE_UNSUPPORTED", "referenceFormat"],
		["MODEL_DISABLED", "modelUnavailable"],
		["PROVIDER_UNAVAILABLE", "serviceUnavailable"],
		["CONCURRENT_JOB_LIMIT_REACHED", "concurrentLimit"],
		["PROVIDER_CONCURRENT_JOB_LIMIT_REACHED", "providerBusy"],
		["RATE_LIMITED", "rateLimited"],
		["BUDGET_EXCEEDED", "budgetExceeded"],
	] as const)(
		"reads the structured public code %s without relying on the transport message",
		(code, key) => {
			expect(
				getEditorErrorKey({ code: "BAD_REQUEST", message: "Request rejected", data: { code } }),
			).toBe(key);
		},
	);

	it("keeps a structured transaction conflict out of balance and asset guidance", () => {
		const error = Object.assign(new Error("INSUFFICIENT_CREDITS ASSET_NOT_READY"), {
			code: "CONFLICT",
			data: { code: "MEDIA_REQUEST_CONFLICT" },
		});
		expect(getEditorErrorKey(error)).toBe("safeError");
	});

	it.each([
		"UNKNOWN_CONCURRENT_JOB_LIMIT_REACHED",
		"PROVIDER_CONCURRENT_JOB_LIMIT_REACHED_UNKNOWN",
		"diagnostic QUOTE_EXPIRED",
		"UNKNOWN_INSUFFICIENT_CREDITS",
		"CONTENT_NOT_ALLOWED_UNKNOWN",
		"constructor",
		"__proto__",
	])("does not attribute unknown capacity %s to the account", (code) =>
		expect(getEditorErrorKey(new Error(code))).toBe("safeError"),
	);
	it("does not use an unrelated message when a structured result is present", () => {
		const error = Object.assign(new Error("CONTENT_NOT_ALLOWED"), {
			data: { code: "UNKNOWN", moderationReason: "sexualContent" },
		});
		expect(getEditorErrorKey(error)).toBe("safeError");
		expect(getModerationErrorReason(error)).toBeNull();
	});

	it("never renders an unknown provider error", () => {
		expect(getEditorErrorKey(new Error("provider-secret raw response"))).toBe("safeError");
	});
	it.each([
		["CONTENT_NOT_ALLOWED", "sexualContent", "sexualContent"],
		["ASSET_CONTENT_NOT_ALLOWED", "restrictedContent", "restrictedContent"],
		["SAFETY_CHECK_UNAVAILABLE", "sexualContent", null],
		["NOT_FOUND", "sexualContent", null],
		["CONTENT_NOT_ALLOWED", "raw-private-label", null],
	])("only reads an allowlisted reason from %s", (code, reason, expected) => {
		expect(
			getModerationErrorReason(
				Object.assign(new Error(code), { data: { moderationReason: reason } }),
			),
		).toBe(expected);
	});
});
