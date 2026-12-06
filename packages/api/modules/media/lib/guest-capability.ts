import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { DEFAULT_PRODUCT_CONFIG, EZPIC_PRODUCT_KEYS, type ImageAspectRatio } from "@repo/config";
import {
	DEFAULT_IMAGE_MODEL,
	isGuestTrialModel,
	GUEST_TRIAL_MODELS,
	PREVIOUS_GUEST_TRIAL_MODELS,
} from "@repo/config/guest-trial";
import { getGuestMediaConfig, type GuestMediaConfig } from "@repo/config/server";
import { resolveGuestRuntimeConfigOverride } from "@repo/database";
import { db } from "@repo/database/client";

import {
	getCurrentPublicCatalogProjection,
	type ExecutableEzPicProduct,
} from "./executable-route-graph";

export interface GuestCapabilityProduct {
	key: (typeof EZPIC_PRODUCT_KEYS)[number];
	label: string;
	description: string;
	credits: `${number}`;
	accessHint: "guest-trial" | "paid-account";
	aspectRatios: readonly ImageAspectRatio[];
	skuMatrix: ExecutableEzPicProduct["skuMatrix"];
}

export interface GuestCapabilitySnapshot {
	version: string;
	enabled: boolean;
	reason: string | null;
	upload: { mimeTypes: readonly string[]; maximumBytes: number };
	products: readonly GuestCapabilityProduct[];
	queueEstimate:
		| { kind: "range"; minimumSeconds: number; maximumSeconds: number }
		| { kind: "capacity" };
}

export interface LoadedGuestCapability {
	snapshot: GuestCapabilitySnapshot;
	config: GuestMediaConfig;
	catalogRevision?: string;
	/** Server-only compatibility for token-bound upload completion, not trial admission. */
	previousUploadVersion?: string;
}

export async function loadGuestCapability(
	environment: Record<string, unknown> = process.env,
): Promise<LoadedGuestCapability> {
	let runtimeOverride: Awaited<ReturnType<typeof resolveGuestRuntimeConfigOverride>> = null;
	try {
		runtimeOverride = await resolveGuestRuntimeConfigOverride(db);
	} catch {
		// A public capability must never fail open when its persistent source is unavailable.
	}
	const config = getGuestMediaConfig(environment, runtimeOverride);
	const runtimeVersion = runtimeOverride?.version ?? 0;
	let products: readonly GuestCapabilityProduct[] = [];
	let catalogRevision: string | undefined;
	try {
		const projection = await getCurrentPublicCatalogProjection(
			db,
			environment as Record<string, string | undefined>,
		);
		products = Object.freeze(
			projection.ezPicProducts.map((product) => toGuestCapabilityProduct(product, config)),
		);
		catalogRevision = projection.catalog.revision;
	} catch {
		// Catalog/runtime availability is part of the fail-closed public capability.
	}
	const hasExecutableProducts = products.length > 0;
	const enabled = config.enabled && hasExecutableProducts;
	const reason =
		config.enabled && !hasExecutableProducts ? "GUEST_PRODUCTS_UNAVAILABLE" : config.reason;
	return {
		config,
		catalogRevision,
		get previousUploadVersion() {
			return enabled
				? createGuestCapabilityVersion(
						runtimeVersion,
						config,
						previousUploadProducts(products),
						PREVIOUS_GUEST_TRIAL_MODELS,
					)
				: undefined;
		},
		snapshot: Object.freeze({
			version: createGuestCapabilityVersion(runtimeVersion, config, products),
			enabled,
			reason,
			upload: Object.freeze({
				mimeTypes: Object.freeze([...config.mimeTypes]),
				maximumBytes: config.maximumBytes,
			}),
			products,
			// Queue timing belongs to the later admission worker. Until it supplies a
			// bounded estimate, the public contract deliberately reports capacity only.
			queueEstimate: Object.freeze({ kind: "capacity" as const }),
		}),
	};
}

// Reconstruct the immediately preceding public projection without changing any
// security field. Older policy, model or upload-boundary changes still fail closed.
function previousUploadProducts(
	products: readonly GuestCapabilityProduct[],
): readonly GuestCapabilityProduct[] {
	return products.map((product) =>
		product.key === DEFAULT_IMAGE_MODEL.productKey
			? {
					...product,
					credits: "7",
					accessHint: "paid-account",
					skuMatrix: {
						...product.skuMatrix,
						cells: product.skuMatrix.cells.map((cell) =>
							cell.skuKey === DEFAULT_IMAGE_MODEL.skuKey ? { ...cell, credits: 7 } : cell,
						),
					},
				}
			: product,
	);
}

function createGuestCapabilityVersion(
	runtimeVersion: number,
	config: GuestMediaConfig,
	products: readonly GuestCapabilityProduct[],
	trialModels: readonly (typeof GUEST_TRIAL_MODELS)[number][] = GUEST_TRIAL_MODELS,
): string {
	const canonicalSecurityVector = [
		"guest-capability-v3-lifetime",
		trialModels,
		runtimeVersion,
		config.enabled,
		config.reason ?? "",
		config.promotionPeriod ?? "",
		// These v3 hash slots originally held the first eligible trial model.
		// A presentation default change must not invalidate an upload already in progress.
		GUEST_TRIAL_MODELS[0].productKey,
		GUEST_TRIAL_MODELS[0].skuKey,
		config.sponsorCredits.toString(),
		DEFAULT_PRODUCT_CONFIG.catalogVersion,
		DEFAULT_PRODUCT_CONFIG.pricingVersion,
		products,
		config.maximumBytes,
		[...config.mimeTypes].sort(),
		config.retentionMs,
		config.abuseEvidenceTtlMs,
		config.bootstrapTtlMs,
		config.linkIntentTtlMs,
		config.resultGrantTtlMs,
		config.limits.maximumAcceptedTrialsPerSessionPerDay,
		config.limits.maximumAcceptedTrialsPerDevicePerDay,
		config.limits.maximumGlobalRequestsPerMinute,
		config.limits.maximumGlobalRequestsPerHour,
		config.limits.maximumOutstandingBootstraps,
		// Preserve the deployed v3 hash: total occupancy is checked at sign-in, not in uploads.
		100,
		config.limits.maximumRequestsPerMinute,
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
	] as const;
	const identity = createHash("sha256")
		.update(JSON.stringify(canonicalSecurityVector), "utf8")
		.digest("hex");
	return `guest-v${runtimeVersion}-${identity}`;
}

function toGuestCapabilityProduct(
	input: ExecutableEzPicProduct,
	config: GuestMediaConfig,
): GuestCapabilityProduct {
	const defaultCell = input.skuMatrix.cells.find(
		(cell) => cell.skuKey === input.skuMatrix.defaultSkuKey,
	);
	if (!defaultCell || defaultCell.credits !== input.credits) {
		throw new Error("GUEST_PRODUCT_CONFIGURATION_INVALID");
	}
	const guestProduct = isGuestTrialModel(input.key, input.skuMatrix.defaultSkuKey);
	if (
		guestProduct &&
		(!isGuestTrialModel(input.key, input.skuMatrix.defaultSkuKey) ||
			BigInt(defaultCell.credits) !== config.sponsorCredits)
	) {
		throw new Error("GUEST_PRODUCT_CONFIGURATION_INVALID");
	}
	return Object.freeze({
		...input,
		credits: input.credits.toString() as GuestCapabilityProduct["credits"],
		accessHint: guestProduct ? ("guest-trial" as const) : ("paid-account" as const),
		aspectRatios: Object.freeze([...input.aspectRatios]),
	});
}

export function assertGuestProductAvailable(
	snapshot: Pick<GuestCapabilitySnapshot, "products">,
	productKey: string,
): GuestCapabilityProduct {
	const product = snapshot.products.find((candidate) => candidate.key === productKey);
	if (!product) throw new Error("GUEST_PRODUCT_UNAVAILABLE");
	return product;
}

function safePrivateIdentity(domain: string, value: string | null): string {
	return value ? createHash("sha256").update(`${domain}\0${value}`, "utf8").digest("hex") : "";
}

export async function loadGuestCapabilitySnapshot(
	environment: Record<string, unknown> = process.env,
): Promise<GuestCapabilitySnapshot> {
	return (await loadGuestCapability(environment)).snapshot;
}

export function assertGuestCapabilityVersion(
	selected: string,
	current: string,
	previousUploadVersion?: string,
): void {
	if (
		guestCapabilityVersionsMatch(selected, current) ||
		(previousUploadVersion !== undefined &&
			guestCapabilityVersionsMatch(selected, previousUploadVersion))
	)
		return;
	throw new Error("GUEST_CAPABILITY_CHANGED");
}

function guestCapabilityVersionsMatch(selected: string, current: string): boolean {
	const selectedBytes = Buffer.from(selected);
	const currentBytes = Buffer.from(current);
	return (
		selectedBytes.length === currentBytes.length && timingSafeEqual(selectedBytes, currentBytes)
	);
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

export function guestPrincipalEmail(secret: string, claimHash: string): string {
	const localPart = hashGuestBinding(secret, "anonymous-principal", claimHash).slice(0, 48);
	return `guest-${localPart}@anonymous.invalid`;
}
