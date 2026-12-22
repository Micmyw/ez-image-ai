import {
	EZPIC_PRODUCT_KEYS,
	IMAGE_ASPECT_RATIOS,
	IMAGE_BACKGROUNDS,
	IMAGE_OUTPUT_FORMATS,
	isPaidPlanId,
	parseImageSelection,
	IMAGE_SKU_KEYS,
} from "@repo/config/client";
import {
	imageGifFrameCountSchema,
	imageGifFrameDurationMsSchema,
} from "@repo/config/product-schemas";
import { supportsReferencePair } from "@repo/config/reference-image-editor";
import { z } from "zod";

import { sanitizeEffectEditorReturnPath } from "../../effects/lib/editor-selection";
import type { EditorDraftInput } from "../../media/lib/editor-recovery";
import {
	temporaryReferenceReceiptSchema,
	type TemporaryReferenceReceipt,
} from "../../media/lib/temporary-reference-upload";
import {
	REFERENCE_EDITOR_PATH,
	scopedImageToolPath,
	SCOPED_IMAGE_TOOL_PATHS,
	sanitizeToolReturnPath,
	type PublicImageToolPath,
} from "../../media/lib/tool-return-path";
import { sanitizeVideoEffectReturnPath } from "../../video-effects/lib/paths";
import type { PlanId } from "../types";
import { upgradeHref, type UpgradeSelection } from "./upgrade-selection";

export const EDITOR_UPGRADE_STORAGE_KEY = "ezpic.editor-upgrade.v1";

const EDITOR_UPGRADE_TTL_MS = 60 * 60_000;
const MAXIMUM_STORED_DRAFT_BYTES = 24_000;

const storedEditorUpgradeDraftSchema = z
	.object({
		version: z.literal(1),
		savedAt: z.number().int().nonnegative(),
		// A null owner marks the guest text handoff. Unmarked legacy drafts have no proven owner.
		ownerId: z.string().min(1).max(128).nullable(),
		returnPath: z.literal(REFERENCE_EDITOR_PATH).optional(),
		draft: z
			.object({
				productKey: z.enum(EZPIC_PRODUCT_KEYS),
				input: z
					.object({
						kind: z.enum(["image-to-image", "text-to-image"]),
						prompt: z.string().max(10_000),
						sourceAssetId: z.string().max(128).optional(),
						referenceAssetId: z.string().max(128).optional(),
						skuKey: z.enum(IMAGE_SKU_KEYS),
						aspectRatio: z.enum(IMAGE_ASPECT_RATIOS).default("auto"),
						outputFormat: z.enum(IMAGE_OUTPUT_FORMATS).optional(),
						background: z.enum(IMAGE_BACKGROUNDS).optional(),
						frameCount: imageGifFrameCountSchema.optional(),
						frameDurationMs: imageGifFrameDurationMsSchema.optional(),
					})
					.strict(),
			})
			.strict(),
		parentJobId: z.string().min(1).max(128).nullable(),
		sourceReady: z.boolean(),
		temporaryReference: temporaryReferenceReceiptSchema.optional(),
		secondaryReference: temporaryReferenceReceiptSchema.optional(),
	})
	.strict()
	.refine((value) =>
		value.draft.input.kind === "text-to-image"
			? value.draft.input.sourceAssetId === undefined && value.parentJobId === null
			: value.draft.input.sourceAssetId !== undefined &&
				(!value.sourceReady || Boolean(value.draft.input.sourceAssetId)),
	)
	.refine(({ returnPath, ownerId, draft, temporaryReference, secondaryReference }) => {
		const { sourceAssetId, referenceAssetId } = draft.input;
		if (returnPath !== REFERENCE_EDITOR_PATH)
			return referenceAssetId === undefined && !secondaryReference;
		// A partially filled draft may have either photo. Receipts never switch slots.
		return Boolean(
			ownerId &&
			supportsReferencePair(draft.productKey) &&
			(!referenceAssetId || sourceAssetId !== referenceAssetId) &&
			(!temporaryReference || temporaryReference.assetId === sourceAssetId) &&
			(!secondaryReference || secondaryReference.assetId === referenceAssetId),
		);
	});

export interface EditorUpgradeDraft {
	temporaryReference?: TemporaryReferenceReceipt;
	secondaryReference?: TemporaryReferenceReceipt;
	draft: EditorDraftInput;
	parentJobId: string | null;
	sourceReady: boolean;
}

export type EditorUpgradeScope = { ownerId: string; returnPath?: PublicImageToolPath };

function upgradeStorageKey(scope?: EditorUpgradeScope): string {
	return scope?.returnPath && scopedImageToolPath(scope.returnPath)
		? `${EDITOR_UPGRADE_STORAGE_KEY}:${scope.ownerId}:${scope.returnPath}`
		: EDITOR_UPGRADE_STORAGE_KEY;
}

interface BrowserStorage {
	getItem(key: string): string | null;
	removeItem(key: string): unknown;
	setItem(key: string, value: string): unknown;
}

function parseStoredDraft(serialized: string) {
	if (serialized.length > MAXIMUM_STORED_DRAFT_BYTES) return null;
	try {
		return storedEditorUpgradeDraftSchema.safeParse(JSON.parse(serialized)).data ?? null;
	} catch {
		return null;
	}
}

export function clearScopedEditorUpgradeDraftsForOwner(
	storage: Pick<BrowserStorage, "getItem" | "removeItem">,
	ownerId: string,
): void {
	for (const returnPath of SCOPED_IMAGE_TOOL_PATHS) {
		storage.removeItem(upgradeStorageKey({ ownerId, returnPath }));
	}
	const serialized = storage.getItem(EDITOR_UPGRADE_STORAGE_KEY);
	if (serialized === null) return;
	const saved = parseStoredDraft(serialized);
	if (!saved || saved.ownerId === ownerId) storage.removeItem(EDITOR_UPGRADE_STORAGE_KEY);
}

export function sanitizeEditorReturnPath(value: string | null | undefined): string {
	const toolPath = sanitizeToolReturnPath(value);
	if (toolPath) return toolPath;
	const effectPath = sanitizeEffectEditorReturnPath(value);
	if (effectPath) return effectPath;
	const videoEffectPath = sanitizeVideoEffectReturnPath(value);
	if (videoEffectPath) return videoEffectPath;
	if (!value?.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/create";
	let url: URL;
	try {
		url = new URL(value, "https://editor-return.invalid");
	} catch {
		return "/create";
	}
	if (url.origin !== "https://editor-return.invalid") return "/create";
	if (url.pathname === "/create") {
		if (!url.search) return "/create";
		return url.searchParams.size === 1 && url.searchParams.get("upgrade") === "complete"
			? "/create?upgrade=complete"
			: "/create";
	}
	if (url.search || url.hash) return "/create";
	if (url.pathname === "/history") return "/history";
	return /^\/history\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname) ? url.pathname : "/create";
}

export function createChoosePlanPath(
	returnTo: string,
	selection?: UpgradeSelection,
	locale?: string,
): string {
	const query = new URLSearchParams({ returnTo: sanitizeEditorReturnPath(returnTo) });
	return selection ? `${upgradeHref(selection, locale)}&${query}` : `/pricing?${query}`;
}

export function checkoutReturnDestination(
	status: string | undefined,
	returnTo: string,
): string | null {
	return status === "ACTIVE" || status === "PAST_DUE" ? sanitizeEditorReturnPath(returnTo) : null;
}

export function shouldRedirectFromChoosePlan(activePlanId: string | undefined): boolean {
	return isPaidPlanId(activePlanId);
}

export function activePlanChoosePlanDestination(
	activePlanId: string | undefined,
	returnTo: string | null | undefined,
): string | null {
	if (!shouldRedirectFromChoosePlan(activePlanId)) return null;
	return returnTo === undefined ? "/" : sanitizeEditorReturnPath(returnTo);
}

export function buildCheckoutReturnUrl(input: {
	origin: string;
	planId: PlanId;
	returnTo: string;
	organizationId?: string;
}): string {
	const url = new URL("/checkout-return", input.origin);
	url.searchParams.set("expectedPlanId", input.planId);
	url.searchParams.set("returnTo", sanitizeEditorReturnPath(input.returnTo));
	if (input.organizationId) url.searchParams.set("organizationId", input.organizationId);
	return url.toString();
}

export function writeEditorUpgradeDraft(
	storage: BrowserStorage,
	draft: EditorUpgradeDraft,
	now = Date.now(),
	scope?: EditorUpgradeScope,
): boolean {
	return stageEditorUpgradeDraft(storage, draft, now, scope) !== null;
}

/** Return a dismissal callback bound to this exact snapshot, never a newer checkout. */
export function stageEditorUpgradeDraft(
	storage: BrowserStorage,
	draft: EditorUpgradeDraft,
	now: number,
	scope?: EditorUpgradeScope,
): (() => void) | null {
	const parsed = storedEditorUpgradeDraftSchema.safeParse({
		version: 1,
		savedAt: now,
		...draft,
		ownerId: scope?.ownerId ?? null,
		returnPath: scope?.returnPath === REFERENCE_EDITOR_PATH ? scope.returnPath : undefined,
	});
	if (!parsed.success) return null;
	const normalizedDraft = normalizeStoredEditorDraft(parsed.data.draft);
	if (!normalizedDraft) return null;
	const serialized = JSON.stringify({ ...parsed.data, draft: normalizedDraft });
	if (serialized.length > MAXIMUM_STORED_DRAFT_BYTES) return null;
	const key = upgradeStorageKey(scope);
	try {
		storage.setItem(key, serialized);
	} catch {
		return null;
	}
	return () => {
		try {
			if (storage.getItem(key) === serialized) storage.removeItem(key);
		} catch {
			// The mounted editor remains usable if the browser revokes storage access.
		}
	};
}

export function readEditorUpgradeDraft(
	storage: BrowserStorage,
	now = Date.now(),
	scope?: EditorUpgradeScope,
): EditorUpgradeDraft | null {
	try {
		const key = upgradeStorageKey(scope);
		const serialized = storage.getItem(key);
		if (serialized === null) return null;
		const saved = parseStoredDraft(serialized);
		if (saved && saved.ownerId !== (scope?.ownerId ?? null)) return null;
		storage.removeItem(key);
		if (!saved || now - saved.savedAt > EDITOR_UPGRADE_TTL_MS) return null;
		if (saved.savedAt > now + 5 * 60_000) return null;
		if (
			(scope?.returnPath === REFERENCE_EDITOR_PATH) !==
			(saved.returnPath === REFERENCE_EDITOR_PATH)
		)
			return null;
		const draft = normalizeStoredEditorDraft(saved.draft);
		if (!draft) return null;
		if (saved.returnPath === REFERENCE_EDITOR_PATH) {
			// A slow checkout can outlive either upload without invalidating the other slot.
			if (saved.temporaryReference && Date.parse(saved.temporaryReference.expiresAt) <= now) {
				delete saved.temporaryReference;
				draft.input.sourceAssetId = "";
				saved.sourceReady = false;
				saved.parentJobId = null;
			}
			if (saved.secondaryReference && Date.parse(saved.secondaryReference.expiresAt) <= now) {
				delete saved.secondaryReference;
				delete draft.input.referenceAssetId;
			}
		}
		return {
			draft,
			parentJobId: saved.parentJobId,
			sourceReady: saved.sourceReady,
			...(saved.temporaryReference ? { temporaryReference: saved.temporaryReference } : {}),
			...(saved.secondaryReference ? { secondaryReference: saved.secondaryReference } : {}),
		};
	} catch {
		return null;
	}
}

function normalizeStoredEditorDraft(
	draft: z.output<typeof storedEditorUpgradeDraftSchema>["draft"],
): EditorDraftInput | null {
	const { productKey, input } = draft;
	const selection = parseImageSelection(productKey, input);
	return selection ? { productKey, input: { ...input, ...selection } } : null;
}
