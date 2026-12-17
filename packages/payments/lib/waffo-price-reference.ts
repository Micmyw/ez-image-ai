import { parseWaffoPriceReference } from "@repo/config/client";

export { parseWaffoPriceReference };

export function resolveWaffoProductId(value: string): string {
	const reference = parseWaffoPriceReference(value);
	if (!reference) throw new Error("WAFFO_PRICE_REFERENCE_INVALID");
	return reference.productId;
}

export function isWaffoBillingPlanReference(value: string, metadata: unknown): boolean {
	const reference = parseWaffoPriceReference(value);
	if (!reference) return false;
	if (!reference.versionId) return true; // Historical native-key snapshots stay immutable.
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
	const record = metadata as Record<string, unknown>;
	return (
		record.waffoProductId === reference.productId &&
		record.waffoProductVersionId === reference.versionId &&
		Number.isSafeInteger(record.waffoProductVersionNumber) &&
		Number(record.waffoProductVersionNumber) > 0 &&
		record.waffoTaxCategory === "saas"
	);
}
