import {
	EZPIC_PRODUCT_KEYS,
	type ImageAspectRatio,
	type ImageBackground,
	type ImageOutputFormat,
	type ImageSkuKey,
} from "@repo/config/client";
import {
	GUEST_MEDIA_MIME_TYPES,
	GUEST_TRIAL_ALLOWANCE_HEADER,
	GUEST_UPLOAD_RETRY_HEADER,
} from "@repo/config/guest-trial";
import type { GuestDraftHandoff } from "@repo/config/guest-trial";

import type { PublicImageSpecControl } from "../../media/lib/image-sku-selection";

export const LANDING_IMAGE_CONTENT_TYPES = GUEST_MEDIA_MIME_TYPES;

export type LandingImageContentType = (typeof LANDING_IMAGE_CONTENT_TYPES)[number];

export type GuestProductKey = (typeof EZPIC_PRODUCT_KEYS)[number];
export type GuestProductAccessHint = "guest-trial" | "paid-account";

export interface GuestCapabilitySkuMatrix {
	defaultSkuKey: ImageSkuKey;
	dimensions: ReadonlyArray<{
		key: "resolution" | "quality";
		label: string;
		options: ReadonlyArray<{ key: string; label: string }>;
	}>;
	cells: ReadonlyArray<{
		skuKey: ImageSkuKey;
		label: string;
		parameterValues: Partial<Record<"resolution" | "quality", string>>;
		credits: number;
		aspectRatios: readonly ImageAspectRatio[];
		controls: readonly PublicImageSpecControl[];
	}>;
}

export interface GuestCapabilityProduct {
	key: GuestProductKey;
	label: string;
	description: string;
	credits: `${number}`;
	accessHint: GuestProductAccessHint;
	aspectRatios: readonly ImageAspectRatio[];
	skuMatrix: GuestCapabilitySkuMatrix;
}

export interface GuestCapabilityPresentation {
	uploadRetryAt?: number;
	version: string;
	enabled: boolean;
	reason: string | null;
	disabledProducts: readonly GuestProductKey[];
}

export interface GuestUploadReceipt {
	assetId: string;
	expiresAt: string;
}

/** Kept in the mounted composer only; never persisted to browser storage. */
export interface GuestDraftUploadCheckpoint {
	preparedFile: File;
	sha256: string;
	requestId: string;
	capabilityVersion: string;
	intentProductKey: GuestProductKey;
	/** Only an explicit refusal before the write permits a direct retry. */
	retryUploadAt?: number;
	receipt?: GuestUploadReceipt;
	/** Frozen only when Generate begins; an unknown completion cannot change this request. */
	requestFingerprint?: string;
}

interface GuestUploadContext {
	capabilityVersion: string;
	productKey: GuestProductKey;
	onCheckpoint?: (checkpoint: GuestDraftUploadCheckpoint) => void;
}

export interface GuestUploadPreparationInput extends GuestUploadContext {
	file: File;
	maximumBytes?: number;
	turnstileToken: string;
	onUploadStart?: () => void;
	checkpoint?: GuestDraftUploadCheckpoint | null;
	journey?: { actionRef?: string; draftRef?: string };
}

export interface GuestDraftSubmission extends GuestUploadContext {
	checkpoint: GuestDraftUploadCheckpoint;
	accountOnly?: boolean;
	returnTo?: string;
	skuKey: ImageSkuKey;
	prompt: string;
	aspectRatio: ImageAspectRatio;
	outputFormat?: ImageOutputFormat;
	background?: ImageBackground;
	frameCount?: number;
	frameDurationMs?: number;
}

export const loadGuestUploadClient = () => import("./guest-upload-client");

export async function prepareGuestDraftUpload(
	input: GuestUploadPreparationInput,
	options?: Parameters<typeof import("./guest-upload-client").prepareGuestDraftUpload>[1],
): Promise<GuestDraftUploadCheckpoint> {
	const client = await loadGuestUploadClient();
	return client.prepareGuestDraftUpload(input, options);
}

export async function getGuestCapability(
	fetcher: typeof fetch = fetch,
	checkTrial = false,
): Promise<GuestCapabilityPresentation> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (checkTrial) headers[GUEST_TRIAL_ALLOWANCE_HEADER] = "1";
	const response = await fetcher("/api/media/guest-capability", {
		method: "GET",
		credentials: "same-origin",
		headers,
		signal: AbortSignal.timeout(12000),
	});
	if (!response.ok) throw new Error("GUEST_CAPABILITY_UNAVAILABLE");
	const value = await response.json();
	const keys = value?.disabledProducts;
	if (
		!value ||
		Object.keys(value).length !== 4 ||
		typeof value.version !== "string" ||
		!value.version ||
		value.version.length > 128 ||
		typeof value.enabled !== "boolean" ||
		!(value.reason === null || typeof value.reason === "string") ||
		!Array.isArray(keys) ||
		keys.length > EZPIC_PRODUCT_KEYS.length ||
		keys.some((key) => !EZPIC_PRODUCT_KEYS.includes(key)) ||
		new Set(keys).size !== keys.length ||
		(value.enabled && keys.length === EZPIC_PRODUCT_KEYS.length)
	)
		throw new Error("GUEST_CAPABILITY_INVALID");
	if (checkTrial && value.enabled && value.reason === "TRIAL_AVAILABLE") {
		const uploadRetryAt = guestUploadRetryAt(response.headers.get(GUEST_UPLOAD_RETRY_HEADER));
		if (uploadRetryAt) return { ...value, uploadRetryAt };
	}
	return value;
}

export function guestUploadRetryAt(delay: string | null) {
	if (!delay || !/^[1-9]\d{0,3}$/.test(delay) || Number(delay) > 3600) return undefined;
	return Date.now() + Number(delay) * 1000;
}

export async function submitPreparedGuestDraft(
	input: GuestDraftSubmission,
	options?: Parameters<typeof import("./guest-upload-client").submitPreparedGuestDraft>[1],
): Promise<{ handoff: GuestDraftHandoff; sourceAssetId: string }> {
	const client = await loadGuestUploadClient();
	return client.submitPreparedGuestDraft(input, options);
}

export function submitGuestDraftHandoff(handoff: "ACCOUNT_READY" | "LOGIN_REQUIRED"): void {
	window.location.assign(
		handoff === "ACCOUNT_READY" ? "/draft/continue" : "/login?redirectTo=%2Fdraft%2Fcontinue",
	);
}

export function validateLandingImageFile(
	file: { size: number; type: string },
	maximumBytes: number,
): void {
	if (file.size <= 0) throw new Error("SOURCE_IMAGE_EMPTY");
	if (!LANDING_IMAGE_CONTENT_TYPES.includes(file.type as LandingImageContentType)) {
		throw new Error("SOURCE_IMAGE_TYPE_UNSUPPORTED");
	}
	if (file.size > maximumBytes) throw new Error("SOURCE_IMAGE_TOO_LARGE");
}
