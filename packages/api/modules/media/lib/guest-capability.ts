import { createHash, createHmac } from "node:crypto";

import {
	applyImageProductSwitches,
	configuredImageProductKeys,
	DEFAULT_PRODUCT_CONFIG,
	EZPIC_PRODUCT_KEYS,
	IMAGE_CATALOG_SWITCH_KEYS,
	IMAGE_SKU_CREDIT_COSTS,
	isEzPicProductKey,
	type EzPicProductKey,
} from "@repo/config";
import {
	getGuestLinkBinding,
	getGuestMediaConfig,
	type GuestMediaConfig,
} from "@repo/config/guest-media";
import { GUEST_TRIAL_MODELS } from "@repo/config/guest-trial";
import { getSnapshotReader, type SnapshotReader } from "@repo/database/client";
import {
	hasActiveGuestLinkIntent,
	readGuestRuntimeSwitches,
	type GuestRuntimeLookup,
	type GuestUploadMatch,
} from "@repo/database/media-guest-runtime";

export interface GuestCapabilitySnapshot {
	version: string;
	enabled: boolean;
	reason: string | null;
	disabledProducts: readonly EzPicProductKey[];
}

export interface LoadedGuestCapability {
	replay?: GuestUploadMatch;
	expiredSlot?: boolean;
	trialUsed?: boolean;
	uploadRetryAt?: number;
	snapshot: GuestCapabilitySnapshot;
	config: GuestMediaConfig;
}

export async function loadGuestCapability(
	environment: Record<string, unknown> = process.env,
	lookup?: GuestRuntimeLookup,
	reader: SnapshotReader = getSnapshotReader(),
): Promise<LoadedGuestCapability> {
	const switches = await readGuestRuntimeSwitches(reader, IMAGE_CATALOG_SWITCH_KEYS, lookup).catch(
		() => null,
	);
	return resolveGuestCapability(environment, switches);
}

export function resolveGuestCapability(
	environment: Record<string, unknown>,
	switches: Awaited<ReturnType<typeof readGuestRuntimeSwitches>> | null,
): LoadedGuestCapability {
	const runtimeOverride = switches?.override ?? null;
	const config = getGuestMediaConfig(environment, runtimeOverride);
	const runtimeVersion = runtimeOverride?.version ?? 0;
	let available: readonly EzPicProductKey[] = [];
	if (switches) {
		try {
			available = applyImageProductSwitches(
				configuredImageProductKeys(environment),
				switches.disabledKeys,
			);
		} catch {
			// Invalid provider configuration cannot authorize an upload.
		}
	}
	if (
		GUEST_TRIAL_MODELS.some(
			({ productKey, skuKey }) =>
				available.includes(productKey) &&
				BigInt(IMAGE_SKU_CREDIT_COSTS[skuKey]) !== config.sponsorCredits,
		)
	)
		available = [];
	const disabledProducts = Object.freeze(
		EZPIC_PRODUCT_KEYS.filter((key) => !available.includes(key)),
	);
	let uploadRetryAt: number | undefined;
	for (const window of switches?.uploadWindows ?? []) {
		const limit =
			window.unit === "hour"
				? config.limits.maximumGlobalRequestsPerHour
				: config.limits.maximumGlobalRequestsPerMinute;
		if (window.used >= limit) uploadRetryAt = Math.max(uploadRetryAt ?? 0, window.until);
	}
	return {
		config,
		trialUsed: switches?.trialUsed,
		uploadRetryAt,
		replay: switches?.replay,
		expiredSlot: switches?.expiredSlot,
		snapshot: Object.freeze({
			version: createGuestCapabilityVersion(runtimeVersion, config, disabledProducts),
			enabled: config.enabled && available.length > 0,
			reason: config.enabled && !available.length ? "GUEST_PRODUCTS_UNAVAILABLE" : config.reason,
			disabledProducts,
		}),
	};
}

// Re-read switches on every request. Retain only the last policy identity,
// never a guest, upload, session, secret or eligibility decision.
let lastVersion: { policy: string; value: string } | undefined;

function createGuestCapabilityVersion(
	runtimeVersion: number,
	config: GuestMediaConfig,
	disabledProducts: readonly EzPicProductKey[],
): string {
	const policy = JSON.stringify([
		"guest-capability-v6",
		disabledProducts,
		GUEST_TRIAL_MODELS,
		runtimeVersion,
		config.enabled,
		config.reason ?? "",
		config.promotionPeriod ?? "",
		config.sponsorCredits.toString(),
		DEFAULT_PRODUCT_CONFIG.catalogVersion,
		DEFAULT_PRODUCT_CONFIG.pricingVersion,
		config.maximumBytes,
		[...config.mimeTypes].sort(),
		config.retentionMs,
		config.abuseEvidenceTtlMs,
		config.bootstrapTtlMs,
		config.linkIntentTtlMs,
		config.resultGrantTtlMs,
		config.limits.maximumGlobalRequestsPerMinute,
		config.limits.maximumGlobalRequestsPerHour,
		config.limits.maximumOutstandingBootstraps,
		config.limits.maximumTemporaryPrincipals,
		config.riskBudgetMicros?.toString() ?? "unlimited",
		config.productionEvidence.costEvidenceId ?? "",
		config.productionEvidence.hardBudgetMicros?.toString() ?? "",
		config.turnstile.required,
		config.turnstile.siteKey ?? "",
		safePrivateIdentity("turnstile", config.turnstile.secretKey),
		config.trustedProxyPolicy.provider,
		config.trustedProxyPolicy.required,
		config.abuseHmac.keyVersion ?? "",
		config.abuseHmac.keyIdentity ?? "",
	]);
	if (lastVersion?.policy === policy) return lastVersion.value;
	const value = `guest-v${runtimeVersion}-${createHash("sha256").update(policy).digest("hex")}`;
	lastVersion = { policy, value };
	return value;
}

export function assertGuestProductAvailable(
	snapshot: Pick<GuestCapabilitySnapshot, "disabledProducts">,
	productKey: string,
): EzPicProductKey {
	if (!isEzPicProductKey(productKey) || snapshot.disabledProducts.includes(productKey))
		throw new Error("GUEST_PRODUCT_UNAVAILABLE");
	return productKey;
}

function safePrivateIdentity(domain: string, value: string | null): string {
	return value ? createHash("sha256").update(`${domain}\0${value}`, "utf8").digest("hex") : "";
}

export function assertGuestCapabilityVersion(selected: string, current: string): void {
	// Both values are public configuration versions, never credentials.
	if (selected !== current) throw new Error("GUEST_CAPABILITY_CHANGED");
}

export function hashGuestSecret(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashGuestBinding(secret: string, purpose: string, value: string): string {
	if (!secret) throw new Error("GUEST_CONFIGURATION_ERROR");
	return createHmac("sha256", secret).update(`${purpose}:${value}`, "utf8").digest("hex");
}

export function hashGuestAbuseBinding(
	secret: string,
	keyVersion: string,
	purpose: string,
	value: string,
): string {
	if (!secret || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(keyVersion)) {
		throw new Error("GUEST_CONFIGURATION_ERROR");
	}
	return createHmac("sha256", secret)
		.update(`${keyVersion}:${purpose}:${value}`, "utf8")
		.digest("hex");
}

export function requireGuestAbuseHmac(config: {
	abuseHmac: Pick<GuestMediaConfig["abuseHmac"], "secretKey" | "keyVersion">;
}): {
	secretKey: string;
	keyVersion: string;
} {
	const { secretKey, keyVersion } = config.abuseHmac;
	if (!secretKey || !keyVersion) throw new Error("GUEST_CONFIGURATION_ERROR");
	return { secretKey, keyVersion };
}

// A prior handoff can complete after new trials close. Its token, campaign,
// anonymous principal, signed session and expiry must all still match.
export async function hasGuestLinkIntent(
	request: Request,
	guestUserId: string,
	guestSessionId: string,
) {
	const token = request.headers
		.get("cookie")
		?.match(/(?:^|;\s*)media_guest_link_intent=([^;]+)/)?.[1];
	if (!guestUserId || !guestSessionId || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
	const { promotionPeriod, secretKey, keyVersion } = getGuestLinkBinding(process.env);
	if (!promotionPeriod || !secretKey || !keyVersion) return false;
	try {
		return await hasActiveGuestLinkIntent(
			{
				tokenHash: hashGuestSecret(token),
				anonymousOwnerId: guestUserId,
				promotionPeriod,
				sourceSessionHash: hashGuestAbuseBinding(
					secretKey,
					keyVersion,
					"guest-source-session",
					guestSessionId,
				),
			},
			getSnapshotReader(),
		);
	} catch {
		return false;
	}
}

export function guestPrincipalEmail(secret: string, claimHash: string): string {
	const localPart = hashGuestBinding(secret, "anonymous-principal", claimHash).slice(0, 48);
	return `guest-${localPart}@anonymous.invalid`;
}
