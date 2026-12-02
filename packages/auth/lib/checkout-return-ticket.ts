import { symmetricDecodeJWT, symmetricEncodeJWT } from "better-auth/crypto";

export type CheckoutReturnPath = "/checkout-return" | "/credit-pack-checkout-return";

function checkoutSecret() {
	const secret = process.env.BETTER_AUTH_SECRET;
	if (!secret) throw new Error("BETTER_AUTH_SECRET is required for checkout sign-in");
	return secret;
}

// Authentication links can leave the browser. Keep the provider order reference
// private and bind the encrypted continuation to the route that issued it.
export function sealCheckoutReturn(path: CheckoutReturnPath, query: URLSearchParams) {
	return symmetricEncodeJWT(
		{ query: query.toString() },
		checkoutSecret(),
		`ezpic:checkout-sign-in:v1:${path}`,
		24 * 60 * 60,
	);
}

export async function openCheckoutReturn(path: CheckoutReturnPath, ticket: string) {
	const result = await symmetricDecodeJWT<{ query: string }>(
		ticket,
		checkoutSecret(),
		`ezpic:checkout-sign-in:v1:${path}`,
	);
	return typeof result?.query === "string" ? new URLSearchParams(result.query) : null;
}
