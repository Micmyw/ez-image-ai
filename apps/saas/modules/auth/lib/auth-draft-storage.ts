import { IMAGE_SKU_KEYS_BY_PRODUCT } from "@repo/config/client";
import { supportsReferencePair } from "@repo/config/reference-image-editor";
import { z } from "zod";

import { AUTH_DRAFT_POINTER_KEY } from "./auth-draft-pointer";
export { AUTH_DRAFT_POINTER_KEY } from "./auth-draft-pointer";

import { FIGURINE_PATH, isFigurinePreset } from "../../figurine/lib/presets";
import { isEditorProductKey } from "../../media/lib/editor-recovery";
import { generationFormValuesSchema, type GenerationFormValues } from "../../media/lib/form-schema";
import {
	temporaryReferenceReceiptSchema,
	type TemporaryReferenceReceipt,
} from "../../media/lib/temporary-reference-upload";
import { REFERENCE_EDITOR_PATH } from "../../media/lib/tool-return-path";
import { ANIMAL_PATH, isAnimalChoice } from "../../portrait-trends/lib/paths";
import { PUBLIC_PAGE_LANGUAGES } from "../../public-content/lib/indexing";

export const AUTH_DRAFT_TTL_MS = 60 * 60_000;
export const AUTH_DRAFT_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const AUTH_DRAFT_MAX_ENTRIES = 3;
const DATABASE_NAME = "ezpic-auth-drafts";
const STORE_NAME = "drafts";
const TEXT_DRAFT_KEY = "ezpic.auth-draft.text.v1";
const LOCAL_ORIGIN = "https://auth-draft.invalid";
const idSchema = z.uuid();
const metadataSchema = z
	.object({
		version: z.literal(1),
		id: idSchema,
		savedAt: z.number().int().nonnegative(),
		returnPath: z.string().max(2048),
		originPath: z.string().max(2048),
		sourceOwnerId: z.string().min(1).max(128).nullable(),
		boundOwnerId: z.string().min(1).max(128).nullable(),
		automaticPhotoPrompt: z.literal(true).optional(),
		values: generationFormValuesSchema
			.extend({
				// Incomplete work is a draft too; Generate still validates its normal input.
				prompt: z.string().max(10_000),
				sourceAssetId: z.string().max(128),
			})
			.strict()
			.refine((value) =>
				(IMAGE_SKU_KEYS_BY_PRODUCT[value.productKey] as readonly string[]).includes(value.skuKey),
			),
		parentJobId: z.string().min(1).max(128).nullable(),
		fundingSource: z.enum(["CREDITS", "IMAGE_PASS"]).optional(),
		temporaryReference: temporaryReferenceReceiptSchema.optional(),
		secondaryReference: temporaryReferenceReceiptSchema.optional(),
	})
	.strict();

type AuthDraftMetadata = z.infer<typeof metadataSchema>;
interface AuthDraftFiles {
	file: File | null;
	referenceFile?: File | null;
}
export type StoredAuthDraft = AuthDraftMetadata & AuthDraftFiles;
export interface AuthDraft extends AuthDraftFiles {
	automaticPhotoPrompt?: true;
	id: string;
	values: GenerationFormValues;
	returnPath: string;
	originPath: string;
	parentJobId: string | null;
	fundingSource?: "CREDITS" | "IMAGE_PASS";
	temporaryReference?: TemporaryReferenceReceipt;
	secondaryReference?: TemporaryReferenceReceipt;
}
export interface AuthDraftInput extends AuthDraftFiles {
	automaticPhotoPrompt?: true;
	values: GenerationFormValues;
	returnPath: string;
	originPath?: string;
	sourceOwnerId?: string | null;
	parentJobId?: string | null;
	fundingSource?: "CREDITS" | "IMAGE_PASS";
	temporaryReference?: TemporaryReferenceReceipt;
	secondaryReference?: TemporaryReferenceReceipt;
}
interface DraftLookup {
	id?: string | null;
	ownerId?: string | null;
	returnPath?: string;
}
interface PointerStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): unknown;
	removeItem(key: string): unknown;
}
export interface AuthDraftRepository {
	/** Atomically prune expired/old records and write within the three-file bound. */
	put(record: StoredAuthDraft, now: number): Promise<void>;
	get(id: string): Promise<unknown>;
	/** A first authenticated restoration binds the draft; another account cannot claim it. */
	bindOwner(id: string, ownerId: string): Promise<boolean>;
	deleteOwner(ownerId: string): Promise<void>;
}

/** Only a browser-local lookup ID is put in navigation. It never authorizes a server read. */
export function authDraftId(value: string | null | undefined): string | null {
	return idSchema.safeParse(value).success ? value! : null;
}

export function safeAuthDraftReturnPath(value: string): string | null {
	if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
	try {
		const url = new URL(value, LOCAL_ORIGIN);
		if (url.origin !== LOCAL_ORIGIN || url.pathname.startsWith("//")) return null;
		if (
			url.pathname === FIGURINE_PATH ||
			url.pathname === REFERENCE_EDITOR_PATH ||
			url.pathname === ANIMAL_PATH
		) {
			const query = new URLSearchParams();
			const one = (key: string) =>
				url.searchParams.getAll(key).length === 1 ? url.searchParams.get(key) : null;
			const lang = one("lang");
			const look = one("look");
			const model = one("model");
			if (url.pathname === ANIMAL_PATH && isAnimalChoice(look)) query.set("look", look);
			if (url.pathname === FIGURINE_PATH) {
				if (lang && PUBLIC_PAGE_LANGUAGES[FIGURINE_PATH]?.includes(lang)) query.set("lang", lang);
				if (isFigurinePreset(look)) query.set("look", look);
			}
			if (
				isEditorProductKey(model) &&
				(url.pathname !== REFERENCE_EDITOR_PATH || supportsReferencePair(model))
			)
				query.set("model", model);
			const resume = one("resume");
			if (!url.searchParams.has("upgrade") && (resume === "text" || resume === "workspace"))
				query.set("resume", resume);
			if (!url.searchParams.has("resume") && one("upgrade") === "complete")
				query.set("upgrade", "complete");
			return query.size ? `${url.pathname}?${query}` : url.pathname;
		}
		if (
			!/^\/(?:$|create$|image-to-image$|photo-to-coloring-page$|christmas-wallpaper$|gta-6-wallpaper$|gta-loading-screen-generator$|gpt-image-2-6(?:-flare|-sunburst)?$|minimax-h3-image$|seedream-5-5$|nano-banana-3$|ai-svg-generator$|ai-gif-generator$|models\/[a-z0-9-]+$|blog\/[a-z0-9-]+$|effects\/[a-z0-9-]+$)/.test(
				url.pathname,
			)
		)
			return null;
		// No receipt, claim, session or signed URL may be copied into the destination.
		const allowed = new Set(["model", "mode", "preset", "example", "lang"]);
		for (const key of [...url.searchParams.keys()]) {
			if (!allowed.has(key)) url.searchParams.delete(key);
		}
		url.hash = "";
		return url.pathname + url.search;
	} catch {
		return null;
	}
}

export function applyAuthDraftToDestination(destination: URL, id: string): void {
	if (!authDraftId(id)) return;
	destination.searchParams.set("authDraft", id);
}

export function authDraftIdFromReturnPath(value: string | null | undefined): string | null {
	if (!value || !safeAuthDraftReturnPath(value)) return null;
	const ids = new URL(value, LOCAL_ORIGIN).searchParams.getAll("authDraft");
	return ids.length === 1 ? authDraftId(ids[0]) : null;
}

function draftScope(safePath: string) {
	// Onboarding may reorder the query and login may change the interface language.
	// Sort only at comparison time. Repeated values keep their order and saved URLs stay intact.
	const url = new URL(safePath, LOCAL_ORIGIN);
	url.searchParams.delete("lang");
	url.searchParams.sort();
	return url.pathname + url.search;
}

function validFile(file: unknown): file is File | null {
	return (
		file === null ||
		(file instanceof Blob &&
			file.size > 0 &&
			file.size <= AUTH_DRAFT_MAX_FILE_BYTES &&
			"name" in file &&
			typeof file.name === "string")
	);
}

function hasSecondInput(record: StoredAuthDraft) {
	return Boolean(
		record.referenceFile || record.values.referenceAssetId || record.secondaryReference,
	);
}

// A single tab can carry an anonymous prompt through OAuth when IndexedDB is disabled.
// Never serialize files, account inputs, payment choices or upload receipts into this slot.
function isGuestText(record: StoredAuthDraft) {
	return Boolean(
		record.values.prompt.trim() &&
		!record.sourceOwnerId &&
		!record.file &&
		!record.values.sourceAssetId &&
		!record.temporaryReference &&
		!hasSecondInput(record) &&
		!record.parentJobId &&
		!record.fundingSource,
	);
}

function validRecord(value: unknown, now: number): StoredAuthDraft | null {
	if (!value || typeof value !== "object" || !("file" in value)) return null;
	const { file, referenceFile, ...metadata } = value as { file: unknown; referenceFile?: unknown };
	if (!validFile(file) || (referenceFile !== undefined && !validFile(referenceFile))) return null;
	const parsed = metadataSchema.safeParse(metadata);
	if (
		!parsed.success ||
		parsed.data.savedAt > now + 300_000 ||
		now - parsed.data.savedAt > AUTH_DRAFT_TTL_MS
	)
		return null;
	if (safeAuthDraftReturnPath(parsed.data.returnPath) !== parsed.data.returnPath) return null;
	if (safeAuthDraftReturnPath(parsed.data.originPath) !== parsed.data.originPath) return null;
	if (
		parsed.data.temporaryReference &&
		(!parsed.data.sourceOwnerId ||
			parsed.data.temporaryReference.assetId !== parsed.data.values.sourceAssetId)
	)
		return null;
	const record = { ...parsed.data, file, ...(referenceFile ? { referenceFile } : {}) };
	if (
		hasSecondInput(record) &&
		(!supportsReferencePair(record.values.productKey) ||
			record.returnPath.split("?", 1)[0] !== REFERENCE_EDITOR_PATH ||
			record.originPath.split("?", 1)[0] !== REFERENCE_EDITOR_PATH)
	)
		return null;
	if (
		record.secondaryReference &&
		(!record.sourceOwnerId || record.secondaryReference.assetId !== record.values.referenceAssetId)
	)
		return null;
	return record;
}

/** This also provides a pure regression surface for expiry, size and eviction limits. */
export function authDraftsToRetain(
	records: unknown[],
	incoming: StoredAuthDraft,
	now: number,
): StoredAuthDraft[] {
	// A pair is one atomic record, but consumes two slots of the existing three-file budget.
	const slots = (draft: StoredAuthDraft) => (draft.file && draft.referenceFile ? 2 : 1);
	let remaining = AUTH_DRAFT_MAX_ENTRIES - slots(incoming);
	return records
		.map((record) => validRecord(record, now))
		.filter((record): record is StoredAuthDraft => Boolean(record && record.id !== incoming.id))
		.sort((a, b) => b.savedAt - a.savedAt)
		.filter((record) => {
			const needed = slots(record);
			if (needed > remaining) return false;
			remaining -= needed;
			return true;
		});
}

export function createAuthDraftStorage(dependencies: {
	repository: AuthDraftRepository;
	pointerStorage?: PointerStorage | null;
	now?: () => number;
	createId?: () => string;
}) {
	const now = dependencies.now ?? Date.now;
	let lastSave: {
		file: File | null;
		referenceFile?: File | null;
		key: string;
		operation: Promise<{ id: string; returnPath: string } | null>;
	} | null = null;
	function pointer(): string | null {
		try {
			return authDraftId(dependencies.pointerStorage?.getItem(AUTH_DRAFT_POINTER_KEY));
		} catch {
			return null;
		}
	}
	function sessionText() {
		try {
			const serialized = dependencies.pointerStorage?.getItem(TEXT_DRAFT_KEY);
			if (!serialized) return null;
			const record = validRecord(JSON.parse(serialized), now());
			if (record && isGuestText(record)) return record;
			dependencies.pointerStorage?.removeItem(TEXT_DRAFT_KEY);
		} catch {
			// The full draft may still be in IndexedDB.
		}
		return null;
	}
	async function read(input: DraftLookup = {}, bind = false): Promise<AuthDraft | null> {
		try {
			const id = input.id == null ? pointer() : authDraftId(input.id);
			if (!id) return null;
			const fallback = sessionText();
			const fromSession = fallback?.id === id;
			const record = fromSession
				? fallback
				: validRecord(await dependencies.repository.get(id), now());
			if (
				!record ||
				record.id !== id ||
				(record.boundOwnerId && record.boundOwnerId !== input.ownerId)
			)
				return null;
			if (
				record.originPath.split("?", 1)[0] === REFERENCE_EDITOR_PATH &&
				record.returnPath.split("?", 1)[0] === REFERENCE_EDITOR_PATH
			) {
				// A refresh can omit model and resume flags even while only one slot is filled.
				if (
					safeAuthDraftReturnPath(input.returnPath ?? "")?.split("?", 1)[0] !==
					REFERENCE_EDITOR_PATH
				)
					return null;
			} else if (input.returnPath) {
				const requested = safeAuthDraftReturnPath(input.returnPath);
				const requestedTool = requested?.split("?")[0];
				const sameTool =
					(requestedTool === FIGURINE_PATH || requestedTool === ANIMAL_PATH) &&
					record.originPath.split("?")[0] === requestedTool;
				if (
					!requested ||
					(!sameTool &&
						![record.returnPath, record.originPath].some(
							(path) => draftScope(path) === draftScope(requested),
						))
				)
					return null;
			}
			if (bind) {
				if (!input.ownerId) return null;
				if (fromSession) {
					// No async gap between reading and binding the tab-local record.
					if (!dependencies.pointerStorage) return null;
					dependencies.pointerStorage.setItem(
						TEXT_DRAFT_KEY,
						JSON.stringify({ ...record, boundOwnerId: input.ownerId }),
					);
					const bound = sessionText();
					if (bound?.id !== id || bound.boundOwnerId !== input.ownerId) return null;
				} else if (!(await dependencies.repository.bindOwner(id, input.ownerId))) return null;
				try {
					if (pointer() === id) dependencies.pointerStorage?.removeItem(AUTH_DRAFT_POINTER_KEY);
				} catch {
					// An inaccessible pointer cannot invalidate a successful owner-bound restore.
				}
			}
			const sameOwner = Boolean(input.ownerId && input.ownerId === record.sourceOwnerId);
			const reference =
				sameOwner &&
				record.temporaryReference &&
				Date.parse(record.temporaryReference.expiresAt) > now()
					? record.temporaryReference
					: undefined;
			const sourceAssetId =
				sameOwner && (!record.temporaryReference || reference) ? record.values.sourceAssetId : "";
			const secondary =
				sameOwner &&
				record.secondaryReference &&
				Date.parse(record.secondaryReference.expiresAt) > now()
					? record.secondaryReference
					: undefined;
			const { referenceAssetId, ...values } = record.values;
			return {
				id: record.id,
				file: record.file,
				...(record.automaticPhotoPrompt && record.file
					? { automaticPhotoPrompt: true as const }
					: {}),
				...(record.referenceFile ? { referenceFile: record.referenceFile } : {}),
				values: {
					...values,
					sourceAssetId,
					...(sameOwner && referenceAssetId && (!record.secondaryReference || secondary)
						? { referenceAssetId }
						: {}),
				},
				returnPath: record.returnPath,
				originPath: record.originPath,
				parentJobId: sameOwner ? record.parentJobId : null,
				...(reference ? { temporaryReference: reference } : {}),
				...(secondary ? { secondaryReference: secondary } : {}),
				...(record.fundingSource ? { fundingSource: record.fundingSource } : {}),
			};
		} catch {
			return null;
		}
	}
	return {
		save(input: AuthDraftInput): Promise<{ id: string; returnPath: string } | null> {
			const key = JSON.stringify({ ...input, file: undefined, referenceFile: undefined });
			if (
				lastSave &&
				lastSave.file === input.file &&
				lastSave.referenceFile === input.referenceFile &&
				lastSave.key === key
			)
				return lastSave.operation;
			const operation = (async () => {
				try {
					const id = (dependencies.createId ?? (() => crypto.randomUUID()))();
					const returnPath = safeAuthDraftReturnPath(input.returnPath);
					const originPath = safeAuthDraftReturnPath(input.originPath ?? input.returnPath);
					if (!returnPath || !originPath) return null;
					const record = validRecord(
						{
							...input,
							version: 1,
							id,
							returnPath,
							originPath,
							savedAt: now(),
							sourceOwnerId: input.sourceOwnerId ?? null,
							boundOwnerId: input.sourceOwnerId ?? null,
							parentJobId: input.parentJobId ?? null,
						},
						now(),
					);
					if (!record) return null;
					try {
						await dependencies.repository.put(record, now());
					} catch {
						if (!dependencies.pointerStorage || !isGuestText(record)) return null;
						dependencies.pointerStorage.setItem(TEXT_DRAFT_KEY, JSON.stringify(record));
						if (sessionText()?.id !== id) return null;
					}
					// The URL ID still supports this browser if sessionStorage is blocked or a link opens a new tab.
					try {
						dependencies.pointerStorage?.setItem(AUTH_DRAFT_POINTER_KEY, id);
					} catch {
						/* IndexedDB succeeded. */
					}
					const destination = new URL(returnPath, LOCAL_ORIGIN);
					applyAuthDraftToDestination(destination, id);
					return { id, returnPath: destination.pathname + destination.search };
				} catch {
					return null;
				}
			})();
			lastSave = {
				file: input.file,
				referenceFile: input.referenceFile,
				key,
				operation,
			};
			// Share concurrent clicks only. An earlier success can already be evicted or claimed.
			void operation.then(() => {
				if (lastSave?.operation === operation) lastSave = null;
			});
			return operation;
		},
		read,
		restore: (input: DraftLookup & { ownerId: string }) => read(input, true),
		async clearOwner(ownerId: string): Promise<void> {
			lastSave = null;
			try {
				await dependencies.repository.deleteOwner(ownerId);
			} catch {
				// Tab storage must still be cleaned up if IndexedDB is unavailable.
			}
			try {
				if (sessionText()?.boundOwnerId === ownerId)
					dependencies.pointerStorage?.removeItem(TEXT_DRAFT_KEY);
				dependencies.pointerStorage?.removeItem(AUTH_DRAFT_POINTER_KEY);
			} catch {
				/* No capability may survive owner mismatch, even if local cleanup is unavailable. */
			}
		},
	};
}

async function openDatabase(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DATABASE_NAME, 1);
		let settled = false;
		const fail = (error: unknown) => {
			settled = true;
			clearTimeout(timeout);
			reject(error);
		};
		const timeout = setTimeout(() => fail(new Error("AUTH_DRAFT_STORAGE_UNAVAILABLE")), 5_000);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: "id" });
		request.onsuccess = () => {
			clearTimeout(timeout);
			if (settled) request.result.close();
			else {
				settled = true;
				resolve(request.result);
			}
		};
		request.onerror = () => fail(request.error);
		request.onblocked = () => fail(new Error("AUTH_DRAFT_STORAGE_BLOCKED"));
	});
}

const browserRepository: AuthDraftRepository = {
	async put(record, now) {
		const database = await openDatabase();
		try {
			await new Promise<void>((resolve, reject) => {
				const transaction = database.transaction(STORE_NAME, "readwrite");
				const store = transaction.objectStore(STORE_NAME);
				const request = store.getAll();
				request.onsuccess = () => {
					const retained = new Set(
						authDraftsToRetain(request.result, record, now).map((entry) => entry.id),
					);
					for (const entry of request.result) if (!retained.has(entry.id)) store.delete(entry.id);
					store.put(record);
				};
				transaction.oncomplete = () => resolve();
				transaction.onerror = () => reject(transaction.error);
				transaction.onabort = () => reject(transaction.error);
			});
		} finally {
			database.close();
		}
	},
	async get(id) {
		const database = await openDatabase();
		try {
			return await new Promise<unknown>((resolve, reject) => {
				const store = database.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME);
				const request = store.get(id);
				request.onsuccess = () => {
					if (request.result && !validRecord(request.result, Date.now())) {
						store.delete(id);
						resolve(null);
					} else resolve(request.result);
				};
				request.onerror = () => reject(request.error);
			});
		} finally {
			database.close();
		}
	},
	async bindOwner(id, ownerId) {
		const database = await openDatabase();
		try {
			return await new Promise<boolean>((resolve, reject) => {
				const transaction = database.transaction(STORE_NAME, "readwrite");
				const store = transaction.objectStore(STORE_NAME);
				let bound = false;
				const request = store.get(id);
				request.onsuccess = () => {
					const record = validRecord(request.result, Date.now());
					if (!record || (record.boundOwnerId && record.boundOwnerId !== ownerId)) return;
					store.put({ ...record, boundOwnerId: ownerId });
					bound = true;
				};
				transaction.oncomplete = () => resolve(bound);
				transaction.onerror = () => reject(transaction.error);
				transaction.onabort = () => reject(transaction.error);
			});
		} finally {
			database.close();
		}
	},
	async deleteOwner(ownerId) {
		const database = await openDatabase();
		try {
			await new Promise<void>((resolve, reject) => {
				const transaction = database.transaction(STORE_NAME, "readwrite");
				const request = transaction.objectStore(STORE_NAME).openCursor();
				request.onsuccess = () => {
					const cursor = request.result;
					if (!cursor) return;
					const record = cursor.value as StoredAuthDraft;
					if (record.boundOwnerId === ownerId || record.sourceOwnerId === ownerId) cursor.delete();
					cursor.continue();
				};
				transaction.oncomplete = () => resolve();
				transaction.onerror = () => reject(transaction.error);
				transaction.onabort = () => reject(transaction.error);
			});
		} finally {
			database.close();
		}
	},
};

let browserStorageInstance: ReturnType<typeof createAuthDraftStorage> | null = null;
function browserStorage() {
	if (browserStorageInstance) return browserStorageInstance;
	browserStorageInstance = createAuthDraftStorage({
		repository: browserRepository,
		// Read access again on each attempt in case the browser has just granted storage.
		pointerStorage: {
			getItem: (key) => window.sessionStorage.getItem(key),
			setItem: (key, value) => window.sessionStorage.setItem(key, value),
			removeItem: (key) => window.sessionStorage.removeItem(key),
		},
	});
	return browserStorageInstance;
}

export const saveAuthDraft = (input: AuthDraftInput) => browserStorage().save(input);
export const readAuthDraft = (input: DraftLookup = {}) => browserStorage().read(input);
export const restoreAuthDraft = (input: DraftLookup & { ownerId: string }) =>
	browserStorage().restore(input);
export const clearAuthDraftsForOwner = (ownerId: string) => browserStorage().clearOwner(ownerId);
