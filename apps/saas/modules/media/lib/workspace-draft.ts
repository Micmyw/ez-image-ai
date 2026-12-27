import { IMAGE_SKU_KEYS_BY_PRODUCT } from "@repo/config/client";
import { supportsReferencePair } from "@repo/config/reference-image-editor";
import { z } from "zod";

import { sanitizeEffectEditorReturnPath } from "../../effects/lib/editor-selection";
import { FIGURINE_PATH } from "../../figurine/lib/presets";
import {
	PUBLIC_PHOTO_STYLES,
	publicPhotoStylePath,
	type PublicPhotoStyle,
} from "../../landing/lib/quick-start-ideas";
import { ANIMAL_PATH } from "../../portrait-trends/lib/paths";
import { generationFormValuesSchema, type GenerationFormValues } from "./form-schema";
import {
	temporaryReferenceReceiptSchema,
	type TemporaryReferenceReceipt,
} from "./temporary-reference-upload";
import {
	REFERENCE_EDITOR_PATH,
	SCOPED_IMAGE_TOOL_PATHS,
	scopedImageToolPath,
	sanitizeToolReturnPath,
} from "./tool-return-path";

export interface WorkspaceDraft {
	/** Suppress automatic work on an unchanged submission. Never authorizes a job. */
	submitted?: true;
	/** Only an untouched, picker-supplied instruction should disappear with its photo. */
	automaticPhotoPrompt?: true;
	/** Browser-local capsule ID only; never a media authorization token. */
	authDraftId?: string;
	/** Restoring a partial upload must not revive a discarded file in the other slot. */
	authDraftSlot?: "primary" | "secondary";
	temporaryReference?: TemporaryReferenceReceipt;
	secondaryReference?: TemporaryReferenceReceipt;
	fundingSource?: "CREDITS" | "IMAGE_PASS";
	values: GenerationFormValues;
	parentJobId: string | null;
}
export interface WorkspaceStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): unknown;
	removeItem(key: string): unknown;
}
export const WORKSPACE_DRAFT_KEY = "ezpic.workspace-draft.v1";
const WORKSPACE_DRAFT_RETURN_KEY = "ezpic.workspace-draft-return.v1";

const isolatedPaths = [
	...SCOPED_IMAGE_TOOL_PATHS,
	...(Object.keys(PUBLIC_PHOTO_STYLES) as PublicPhotoStyle[]).map((style) =>
		publicPhotoStylePath(style, true),
	),
];

function workspaceStorageKey(ownerId: string, pathname: string): string {
	const isolatedPath = scopedImageToolPath(pathname) ?? pathname;
	return isolatedPaths.includes(isolatedPath)
		? `${WORKSPACE_DRAFT_KEY}:${ownerId}:${isolatedPath}`
		: WORKSPACE_DRAFT_KEY;
}

export function clearScopedWorkspaceDraftsForOwner(
	storage: Pick<WorkspaceStorage, "getItem" | "removeItem">,
	ownerId: string,
): void {
	const keys = isolatedPaths.map((path) => workspaceStorageKey(ownerId, path));
	for (const key of keys) storage.removeItem(key);
	if (keys.includes(storage.getItem(WORKSPACE_DRAFT_RETURN_KEY) ?? "")) {
		storage.removeItem(WORKSPACE_DRAFT_RETURN_KEY);
	}
}
const storedDraftSchema = z
	.object({
		version: z.literal(1),
		savedAt: z.number().int().nonnegative(),
		ownerId: z.string().min(1).max(128),
		pathname: z
			.string()
			.startsWith("/")
			.max(256)
			.refine((path) => !path.startsWith("/effects/")),
		values: generationFormValuesSchema
			.extend({
				prompt: z.string().max(10_000),
				sourceAssetId: z.string().max(128),
			})
			.strict()
			.refine((value) =>
				(IMAGE_SKU_KEYS_BY_PRODUCT[value.productKey] as readonly string[]).includes(value.skuKey),
			),
		parentJobId: z.string().min(1).max(128).nullable(),
		submitted: z.literal(true).optional(),
		automaticPhotoPrompt: z.literal(true).optional(),
		temporaryReference: temporaryReferenceReceiptSchema.optional(),
		secondaryReference: temporaryReferenceReceiptSchema.optional(),
		fundingSource: z.enum(["CREDITS", "IMAGE_PASS"]).optional(),
		authDraftId: z.uuid().optional(),
		authDraftSlot: z.enum(["primary", "secondary"]).optional(),
	})
	.strict()
	.refine((draft) =>
		draft.pathname === REFERENCE_EDITOR_PATH
			? supportsReferencePair(draft.values.productKey) &&
				(!draft.authDraftSlot || Boolean(draft.authDraftId)) &&
				(!draft.temporaryReference ||
					draft.temporaryReference.assetId === draft.values.sourceAssetId) &&
				(!draft.secondaryReference ||
					draft.secondaryReference.assetId === draft.values.referenceAssetId) &&
				(!draft.values.referenceAssetId ||
					draft.values.referenceAssetId !== draft.values.sourceAssetId)
			: !draft.authDraftSlot &&
				!draft.secondaryReference &&
				draft.values.referenceAssetId === undefined,
	);

export function saveWorkspaceDraft(
	storage: WorkspaceStorage,
	ownerId: string,
	draft: WorkspaceDraft,
	now = Date.now(),
	pathname = "/create",
): boolean {
	try {
		const parsed = storedDraftSchema.safeParse({
			version: 1,
			savedAt: now,
			ownerId,
			pathname,
			values: draft.values,
			parentJobId: draft.parentJobId,
			submitted: draft.submitted,
			automaticPhotoPrompt: draft.automaticPhotoPrompt,
			temporaryReference: draft.temporaryReference,
			secondaryReference: draft.secondaryReference,
			fundingSource: draft.fundingSource,
			authDraftId: draft.authDraftId,
			authDraftSlot: draft.authDraftSlot,
		});
		if (!parsed.success) return false;
		const key = workspaceStorageKey(ownerId, pathname);
		storage.setItem(key, JSON.stringify(parsed.data));
		storage.setItem(WORKSPACE_DRAFT_RETURN_KEY, key);
		return true;
	} catch {
		return false;
	}
}

function readWorkspaceDraft(serialized: string | null, ownerId: string, now: number) {
	if (!serialized || serialized.length > 65_000) return null;
	const parsed = storedDraftSchema.safeParse(JSON.parse(serialized));
	if (
		!parsed.success ||
		parsed.data.ownerId !== ownerId ||
		now - parsed.data.savedAt > 3_600_000 ||
		parsed.data.savedAt > now + 300_000
	)
		return null;
	return parsed.data;
}

export function loadWorkspaceDraft(
	storage: WorkspaceStorage,
	ownerId: string,
	now = Date.now(),
	pathname = "/create",
): WorkspaceDraft | null {
	try {
		const key = workspaceStorageKey(ownerId, pathname);
		const serialized = storage.getItem(key);
		if (!serialized) return null;
		const data = readWorkspaceDraft(serialized, ownerId, now);
		if (!data) {
			storage.removeItem(key);
			return null;
		}
		if (
			data.pathname !== pathname &&
			!(
				(scopedImageToolPath(pathname) === FIGURINE_PATH ||
					scopedImageToolPath(pathname) === ANIMAL_PATH) &&
				scopedImageToolPath(data.pathname) === scopedImageToolPath(pathname) &&
				safeWorkspaceReturnPath(pathname) &&
				safeWorkspaceReturnPath(data.pathname)
			)
		)
			return null;
		if (pathname === REFERENCE_EDITOR_PATH) {
			if (data.temporaryReference && Date.parse(data.temporaryReference.expiresAt) <= now) {
				data.values.sourceAssetId = "";
				data.parentJobId = null;
				delete data.temporaryReference;
				delete data.submitted;
			}
			if (data.secondaryReference && Date.parse(data.secondaryReference.expiresAt) <= now) {
				data.values.referenceAssetId = "";
				delete data.secondaryReference;
				delete data.submitted;
			}
		}
		return {
			values: data.values,
			parentJobId: data.parentJobId,
			...(data.submitted && { submitted: true as const }),
			...(data.automaticPhotoPrompt && { automaticPhotoPrompt: true as const }),
			...(data.authDraftId ? { authDraftId: data.authDraftId } : {}),
			...(data.authDraftSlot ? { authDraftSlot: data.authDraftSlot } : {}),
			...(data.fundingSource ? { fundingSource: data.fundingSource } : {}),
			...(data.temporaryReference ? { temporaryReference: data.temporaryReference } : {}),
			...(data.secondaryReference ? { secondaryReference: data.secondaryReference } : {}),
		};
	} catch {
		return null;
	}
}

/** The purchase pages peek at the existing account-scoped draft without consuming it. */
export function workspaceDraftReturnPath(
	storage: Pick<WorkspaceStorage, "getItem"> | null,
	ownerId: string | null | undefined,
	now = Date.now(),
): string {
	if (!storage || !ownerId) return "/create";
	try {
		const recentKey = storage.getItem(WORKSPACE_DRAFT_RETURN_KEY);
		const key = isolatedPaths.some((path) => recentKey === workspaceStorageKey(ownerId, path))
			? recentKey!
			: WORKSPACE_DRAFT_KEY;
		const data = readWorkspaceDraft(storage.getItem(key), ownerId, now);
		if (!data) return "/create";
		const path = safeWorkspaceReturnPath(data.pathname);
		if (!path) return "/create";
		const url = new URL(path, "https://workspace-return.invalid");
		url.searchParams.set("resume", "workspace");
		return url.pathname + url.search;
	} catch {
		return "/create";
	}
}

function safeWorkspaceReturnPath(value: string): string | null {
	const effect = sanitizeEffectEditorReturnPath(value);
	if (effect) {
		const url = new URL(effect, "https://workspace-return.invalid");
		return [...url.searchParams.keys()].every((key) => key === "preset") ? effect : null;
	}
	if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
	const url = new URL(value, "https://workspace-return.invalid");
	if (url.origin !== "https://workspace-return.invalid" || url.hash) return null;
	if (url.pathname === REFERENCE_EDITOR_PATH) return url.search ? null : REFERENCE_EDITOR_PATH;
	if (url.pathname === FIGURINE_PATH || url.pathname === ANIMAL_PATH)
		return [...url.searchParams.keys()].every((key) => key === "lang" || key === "look")
			? sanitizeToolReturnPath(value)
			: null;
	if (url.searchParams.has("lang") && [...url.searchParams.keys()].every((key) => key === "lang"))
		return sanitizeToolReturnPath(value);
	if (
		![
			"/",
			"/create",
			"/image-to-image",
			"/photo-to-coloring-page",
			"/christmas-wallpaper",
			"/gta-6-wallpaper",
			"/gta-loading-screen-generator",
			"/gpt-image-2-6",
			"/gpt-image-2-6-flare",
			"/gpt-image-2-6-sunburst",
			"/minimax-h3-image",
			"/seedream-5-5",
			"/nano-banana-3",
			"/ai-svg-generator",
			"/ai-gif-generator",
		].includes(url.pathname) &&
		!/^\/models\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(url.pathname)
	)
		return null;
	if ([...url.searchParams.keys()].some((key) => key !== "example")) return null;
	const examples = url.searchParams.getAll("example");
	if (
		examples.length > 1 ||
		(examples.length === 1 && !/^[A-Za-z0-9_-]{1,128}$/.test(examples[0]!))
	)
		return null;
	return url.pathname + url.search;
}
