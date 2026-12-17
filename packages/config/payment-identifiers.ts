export const WAFFO_PRODUCT_ID_PATTERN = /^PROD_[0-9A-Za-z]{22}$/;

interface WaffoPriceReference {
	productId: string;
	versionId?: string;
}

// Version-qualified keys identify local immutable BillingPlan snapshots. They are
// never sent to Waffo as product IDs, and never select a mutable "latest" version.
export function parseWaffoPriceReference(value: string): WaffoPriceReference | null {
	if (WAFFO_PRODUCT_ID_PATTERN.test(value)) return { productId: value };
	const parts = value.split(":");
	if (
		parts.length !== 3 ||
		parts[0] !== "waffo" ||
		!WAFFO_PRODUCT_ID_PATTERN.test(parts[1]!) ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(parts[2]!) ||
		/^(latest|current|prod|test)$/i.test(parts[2]!)
	)
		return null;
	return { productId: parts[1]!, versionId: parts[2]! };
}
