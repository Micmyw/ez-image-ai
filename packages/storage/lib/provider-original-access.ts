import { createHmac, timingSafeEqual } from "node:crypto";

export const PROVIDER_ORIGINAL_PREFIX = "provider-original-v1/";
export function isProviderOriginalKey(key: string) {
	return /^provider-original-v1\/users\/[\w-]+\/assets\/[\w-]+\/original\.(jpg|png|webp|gif|svg)$/.test(
		key,
	);
}

function signature(
	key: string,
	expires: number,
	disposition: string,
	secret: string,
	scope: string,
) {
	if (secret.length < 32) throw new Error("ORIGINAL_ACCESS_CONFIGURATION_INVALID");
	return createHmac("sha256", secret)
		.update(JSON.stringify(["provider-original-v1", key, expires, disposition, scope]))
		.digest("hex");
}

export function createProviderOriginalReadUrl(
	input: {
		key: string;
		expiresIn?: number;
		responseContentDisposition?: string;
		scope?: "admin";
		guestGrantId?: string;
	},
	environment = process.env,
) {
	if (!isProviderOriginalKey(input.key)) throw new Error("ORIGINAL_ACCESS_KEY_INVALID");
	const expires = Date.now() + Math.min(300, Math.max(1, input.expiresIn ?? 300)) * 1_000;
	const disposition = input.responseContentDisposition ?? "inline";
	// A registered reader's capability is bound to the exact guest grant.
	const scope =
		input.guestGrantId == null ? (input.scope ?? "approved") : `grant:${input.guestGrantId}`;
	if (input.guestGrantId != null && (input.scope || !/^[\w-]{1,128}$/.test(input.guestGrantId)))
		throw new Error("ORIGINAL_ACCESS_GRANT_INVALID");
	const url = new URL("/api/media/original", environment.NEXT_PUBLIC_SAAS_URL);
	url.search = new URLSearchParams({
		key: input.key,
		expires: String(expires),
		disposition,
		scope,
		signature: signature(
			input.key,
			expires,
			disposition,
			environment.WORKFLOWS_DISPATCH_SECRET ?? "",
			scope,
		),
	}).toString();
	return url.toString();
}

export function verifyProviderOriginalReadUrl(url: URL, environment = process.env) {
	const key = url.searchParams.get("key") ?? "";
	const expires = Number(url.searchParams.get("expires"));
	const disposition = url.searchParams.get("disposition") ?? "";
	const supplied = url.searchParams.get("signature") ?? "";
	const scope = url.searchParams.get("scope") ?? "";
	const guestGrantId = /^grant:([\w-]{1,128})$/.exec(scope)?.[1];
	if (
		!isProviderOriginalKey(key) ||
		!Number.isSafeInteger(expires) ||
		expires <= Date.now() ||
		expires > Date.now() + 300_000 ||
		(scope !== "approved" && scope !== "admin" && !guestGrantId) ||
		!/^(inline|attachment; filename="[\w.-]+")$/.test(disposition) ||
		!/^[a-f0-9]{64}$/.test(supplied)
	)
		return null;
	const expected = signature(
		key,
		expires,
		disposition,
		environment.WORKFLOWS_DISPATCH_SECRET ?? "",
		scope,
	);
	return timingSafeEqual(Buffer.from(supplied, "hex"), Buffer.from(expected, "hex"))
		? { key, expires, disposition, scope, guestGrantId }
		: null;
}
