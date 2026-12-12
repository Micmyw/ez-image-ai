export type GenerationEligibilityReason =
	| "MODEL_DISABLED"
	| "NOT_FOUND"
	| "PRICE_CHANGED"
	| "ENTITLEMENT_REQUIRED"
	| "IMAGE_PASS_INSUFFICIENT"
	| "ASSET_NOT_READY"
	| "IMAGE_INPUT_TYPE_UNSUPPORTED"
	| "INPUT_TOO_LARGE"
	| "CREDIT_DEBT_OUTSTANDING"
	| "INSUFFICIENT_CREDITS"
	| "STORAGE_QUOTA_EXCEEDED"
	| "BUDGET_EXCEEDED";

const declaredRejections = new WeakMap<object, GenerationEligibilityReason>();

/** Preserve the public Error contract and distinguish explicit gates from loader failures. */
export function generationEligibilityRejection(reason: GenerationEligibilityReason): Error {
	const error = new Error(reason);
	declaredRejections.set(error, reason);
	return error;
}

export function generationEligibilityReason(
	error: unknown,
): GenerationEligibilityReason | "unknown" {
	return typeof error === "object" && error !== null
		? (declaredRejections.get(error) ?? "unknown")
		: "unknown";
}
