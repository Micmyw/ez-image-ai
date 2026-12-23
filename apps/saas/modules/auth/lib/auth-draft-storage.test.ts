import { File } from "node:buffer";

import { describe, expect, it, vi } from "vitest";

import {
	AUTH_DRAFT_MAX_ENTRIES,
	AUTH_DRAFT_MAX_FILE_BYTES,
	AUTH_DRAFT_POINTER_KEY,
	AUTH_DRAFT_TTL_MS,
	authDraftIdFromReturnPath,
	authDraftsToRetain,
	createAuthDraftStorage,
	safeAuthDraftReturnPath,
	type AuthDraftInput,
	type StoredAuthDraft,
} from "./auth-draft-storage";

const id = "10000000-0000-4000-8000-000000000001";
const now = 1_800_000_000_000;
const input: AuthDraftInput = {
	file: new File([new Uint8Array([1, 2, 3, 255])], "original.png", {
		type: "image/png",
		lastModified: 42,
	}) as globalThis.File,
	values: {
		productKey: "image-nano-banana-2-lite",
		skuKey: "nano-banana-2-lite-1k",
		prompt: "Keep this exact prompt",
		sourceAssetId: "",
		aspectRatio: "16:9",
		outputFormat: "png",
	},
	returnPath: "/create?model=image-nano-banana-2-lite",
	originPath: "/",
};
const referencePath = "/reference-image-editor";
const pair = {
	...input,
	returnPath: referencePath + "?model=image-nano-banana-2-lite&resume=text",
	originPath: referencePath,
	referenceFile: new File([new Uint8Array([4, 5, 6])], "palette.png", {
		type: "image/png",
	}) as globalThis.File,
};
function fixture() {
	const records = new Map<string, StoredAuthDraft>();
	const pointer = new Map<string, string>();
	let time = now;
	let counter = 0;
	const repository = {
		put: vi.fn(async (record: StoredAuthDraft, savedAt: number) => {
			const retained = authDraftsToRetain([...records.values()], record, savedAt);
			records.clear();
			for (const retainedRecord of retained) records.set(retainedRecord.id, retainedRecord);
			records.set(record.id, record);
		}),
		get: vi.fn(async (key: string) => records.get(key)),
		bindOwner: vi.fn(async (key: string, ownerId: string) => {
			const record = records.get(key);
			if (!record || (record.boundOwnerId && record.boundOwnerId !== ownerId)) return false;
			records.set(key, { ...record, boundOwnerId: ownerId });
			return true;
		}),
		deleteOwner: vi.fn(async (ownerId: string) => {
			for (const [key, record] of records)
				if (record.sourceOwnerId === ownerId || record.boundOwnerId === ownerId)
					records.delete(key);
		}),
	};
	const dependencies = {
		repository,
		pointerStorage: {
			getItem: (key: string) => pointer.get(key) ?? null,
			setItem: (key: string, value: string) => pointer.set(key, value),
			removeItem: (key: string) => pointer.delete(key),
		},
		now: () => time,
		createId: () => `10000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`,
	};
	return {
		records,
		pointer,
		repository,
		store: createAuthDraftStorage(dependencies),
		newTab: () => createAuthDraftStorage({ ...dependencies, pointerStorage: null }),
		advance: (ms: number) => {
			time += ms;
		},
	};
}

describe("local authentication draft capsules", () => {
	it("keeps a suggested prompt tied to the original photo across sign-in", async () => {
		const { store } = fixture();
		const saved = await store.save({ ...input, automaticPhotoPrompt: true });
		const restored = await store.restore({ id, ownerId: "owner", returnPath: saved!.returnPath });
		expect(restored?.automaticPhotoPrompt).toBe(true);
		expect(restored?.file).toBe(input.file);
		expect(restored?.values).not.toHaveProperty("automaticPhotoPrompt");
	});
	it("keeps both files in the same private editor draft across authentication and refresh", async () => {
		const f = fixture();
		const saved = await f.store.save(pair);
		expect(saved?.returnPath).toBe(pair.returnPath + "&authDraft=" + id);
		expect([...f.pointer]).toEqual([[AUTH_DRAFT_POINTER_KEY, id]]);
		expect(await f.store.read({ id })).toBeNull();
		expect(await f.store.restore({ id, ownerId: "owner", returnPath: "/create" })).toBeNull();
		const recovered = await f
			.newTab()
			.restore({ id, ownerId: "owner", returnPath: saved!.returnPath });
		expect(recovered?.file).toBe(input.file);
		expect(recovered?.referenceFile?.name).toBe("palette.png");
		expect(new Uint8Array(await recovered!.referenceFile!.arrayBuffer())).toEqual(
			new Uint8Array([4, 5, 6]),
		);
		expect(await f.store.restore({ id, ownerId: "owner", returnPath: referencePath })).toEqual(
			recovered,
		);
		expect(await f.store.restore({ id, ownerId: "another", returnPath: referencePath })).toBeNull();
		await f.store.clearOwner("owner");
		expect(f.records.size).toBe(0);
	});
	it("deduplicates the same pair but saves a replaced second file within the three-file budget", async () => {
		const f = fixture();
		const single = await f.store.save(input);
		const repeated = await Promise.all([f.store.save(pair), f.store.save({ ...pair })]);
		expect(repeated[0]).toEqual(repeated[1]);
		expect(f.repository.put).toHaveBeenCalledTimes(2);
		const replacement = new File(["new bytes"], pair.referenceFile.name, {
			type: "image/png",
		}) as globalThis.File;
		const saved = await f.store.save({ ...pair, referenceFile: replacement });
		expect(f.repository.put).toHaveBeenCalledTimes(3);
		expect([...f.records.keys()]).toEqual([single!.id, saved!.id]);
		expect((await f.store.read({ returnPath: referencePath }))?.referenceFile).toBe(replacement);
	});
	it("rejects an invalid second file or a pair crossing the reference editor boundary", async () => {
		const f = fixture();
		for (const size of [0, AUTH_DRAFT_MAX_FILE_BYTES + 1]) {
			const file = new File([new Uint8Array(size)], "bad.png") as globalThis.File;
			expect(await f.store.save({ ...pair, referenceFile: file })).toBeNull();
		}
		expect(await f.store.save({ ...pair, returnPath: "/create" })).toBeNull();
		expect(await f.store.save({ ...pair, originPath: "/image-to-image" })).toBeNull();
		expect(safeAuthDraftReturnPath(referencePath + "?model=image-nano-banana-pro")).toBe(
			referencePath,
		);
		expect(
			await f.store.save({
				...pair,
				values: {
					...pair.values,
					productKey: "image-nano-banana-pro",
					skuKey: "nano-banana-pro-4k",
				},
			}),
		).toBeNull();
		expect(
			await f.store.save({ ...input, values: { ...input.values, referenceAssetId: "private" } }),
		).toBeNull();
		expect(f.repository.put).not.toHaveBeenCalled();
	});
	it("restores only live owner-matched receipts and keeps each expired slot's local fallback", async () => {
		const f = fixture();
		const primary = {
			assetId: "20000000-0000-4000-8000-000000000002",
			token: "primary-token",
			expiresAt: new Date(now + 60_000).toISOString(),
		};
		const secondary = {
			assetId: "30000000-0000-4000-8000-000000000003",
			token: "secondary-token",
			expiresAt: new Date(now + 30_000).toISOString(),
		};
		const draft = {
			...pair,
			sourceOwnerId: "owner",
			values: {
				...input.values,
				sourceAssetId: primary.assetId,
				referenceAssetId: secondary.assetId,
			},
			temporaryReference: primary,
			secondaryReference: secondary,
		};
		const saved = await f.store.save(draft);
		const target = { id: saved!.id, ownerId: "owner", returnPath: referencePath };
		expect(await f.store.restore(target)).toMatchObject({
			temporaryReference: primary,
			secondaryReference: secondary,
			values: draft.values,
		});
		expect(await f.store.restore({ ...target, ownerId: "other" })).toBeNull();
		f.advance(30_000);
		const partial = await f.store.restore(target);
		expect(partial?.temporaryReference).toEqual(primary);
		expect(partial?.values.sourceAssetId).toBe(primary.assetId);
		expect(partial).not.toHaveProperty("secondaryReference");
		expect(partial?.values).not.toHaveProperty("referenceAssetId");
		expect(partial?.referenceFile).toBe(pair.referenceFile);
		f.advance(30_000);
		const expired = await f.store.restore(target);
		expect(expired?.values.sourceAssetId).toBe("");
		expect(expired?.file).toBe(input.file);
		expect(await f.store.save({ ...draft, secondaryReference: primary })).toBeNull();
		expect(
			await f.store.save({ ...draft, sourceOwnerId: null, temporaryReference: undefined }),
		).toBeNull();
	});
	it("restores the primary file only on the English reference editor after sign-in", async () => {
		const f = fixture();
		const path = "/reference-image-editor";
		const target = path + "?model=image-nano-banana-2-lite&resume=text";
		const saved = await f.store.save({
			...input,
			returnPath: target + "&prompt=private&asset=private",
			originPath: path + "?lang=de&look=camera",
		});
		expect(saved?.returnPath).toBe(target + "&authDraft=" + id);
		expect(
			await f.store.restore({ id, ownerId: "owner", returnPath: "/image-to-image" }),
		).toBeNull();
		expect(
			await f.store.restore({ id, ownerId: "owner", returnPath: saved!.returnPath }),
		).toMatchObject({ file: input.file, returnPath: target, originPath: path });
		expect(await f.store.restore({ id, ownerId: "other", returnPath: path })).toBeNull();
	});
	it("resumes a lone main photo after a model-specific login URL is cleaned", async () => {
		const f = fixture();
		const originPath = referencePath + "?model=image-nano-banana-2-lite";
		await f.store.save({ ...input, originPath, returnPath: originPath + "&resume=workspace" });
		expect(await f.store.restore({ id, ownerId: "owner" })).toBeNull();
		expect(
			await f.store.restore({ id, ownerId: "owner", returnPath: referencePath }),
		).toMatchObject({ file: input.file });
		expect(await f.store.restore({ id, ownerId: "owner", returnPath: "/create" })).toBeNull();
	});
	it("restores the private file on the selected figurine look and strips unrelated query text", async () => {
		const f = fixture();
		const path = "/photo-to-figurine?lang=de&look=postcard&resume=text";
		const saved = await f.store.save({
			...input,
			returnPath: path,
			originPath: "/photo-to-figurine?look=postcard&lang=de&prompt=private",
		});
		expect(saved?.returnPath).toBe(path + "&authDraft=" + id);
		expect(
			await f.store.restore({ id, ownerId: "owner", returnPath: saved!.returnPath }),
		).toMatchObject({
			file: input.file,
			returnPath: path,
			originPath: "/photo-to-figurine?lang=de&look=postcard",
		});
		expect(await f.store.restore({ id, ownerId: "other", returnPath: path })).toBeNull();
		expect(
			await f.store.restore({
				id,
				ownerId: "owner",
				returnPath: "/photo-to-figurine?lang=fr&look=camera",
			}),
		).toMatchObject({ file: input.file });
		expect(
			safeAuthDraftReturnPath(
				"/photo-to-figurine?look=camera&look=postcard&lang=invalid&prompt=private",
			),
		).toBe("/photo-to-figurine");
	});
	it("preserves original bytes and all public parameters while session storage holds only a pointer", async () => {
		const f = fixture();
		const saved = await f.store.save(input);
		expect(saved).toEqual({ id, returnPath: `${input.returnPath}&authDraft=${id}` });
		expect([...f.pointer]).toEqual([[AUTH_DRAFT_POINTER_KEY, id]]);
		const restored = await f.store.read({ returnPath: "/" });
		expect(restored?.values).toEqual(input.values);
		expect(restored?.file?.name).toBe("original.png");
		expect(restored?.file?.lastModified).toBe(42);
		expect(new Uint8Array(await restored!.file!.arrayBuffer())).toEqual(
			new Uint8Array([1, 2, 3, 255]),
		);
		expect(await f.store.read({ returnPath: "/models/seedream-5-5" })).toBeNull();
	});
	it("reads after cancelled OAuth and in a same-browser magic-link tab without consuming the capsule", async () => {
		const f = fixture();
		await f.store.save(input);
		expect(await f.store.read({ id, returnPath: "/" })).not.toBeNull();
		expect(await f.store.read({ id, returnPath: "/" })).not.toBeNull();
		expect(
			await f.newTab().restore({ id, ownerId: "registered", returnPath: input.returnPath }),
		).toMatchObject({ file: input.file, values: input.values });
		expect(f.records.size).toBe(1);
	});
	it("ignores query key order and locale while preserving route, repeated values and owner scope", async () => {
		const f = fixture();
		const legacyPath = "/create?mode=image&model=image-nano-banana-2-lite&lang=fr";
		await f.store.save({ ...input, returnPath: legacyPath });
		expect(f.records.get(id)?.returnPath).toBe(legacyPath);
		expect(
			await f.store.restore({
				id,
				ownerId: "member",
				returnPath:
					"/create?lang=fr&authDraft=" +
					id +
					"&model=image-nano-banana-2-lite&mode=image&utm_source=test",
			}),
		).toMatchObject({ file: input.file, values: input.values });
		expect(
			await f.store.restore({
				id,
				ownerId: "member",
				returnPath: "/create?lang=de&model=image-nano-banana-2-lite&mode=image",
			}),
		).toMatchObject({ file: input.file, values: input.values });
		for (const returnPath of [
			"/create?lang=fr&model=image-nano-banana-2-lite&mode=video",
			"/create?lang=fr&model=image-nano-banana-2-lite&mode=image&mode=image",
			"/image-to-image?lang=fr&model=image-nano-banana-2-lite&mode=image",
			"//outside.invalid/create?lang=fr&model=image-nano-banana-2-lite&mode=image",
		])
			expect(await f.store.restore({ id, ownerId: "member", returnPath })).toBeNull();
		expect(await f.store.restore({ id, ownerId: "other", returnPath: legacyPath })).toBeNull();
		expect(await f.store.restore({ id, ownerId: "member", returnPath: "/" })).not.toBeNull();
		const duplicatePath =
			"/create?model=image-nano-banana-2-lite&mode=image&model=image-gpt-image-2";
		const next = await f.store.save({ ...input, returnPath: duplicatePath });
		expect(
			await f.store.read({
				id: next!.id,
				returnPath: "/create?mode=image&model=image-nano-banana-2-lite&model=image-gpt-image-2",
			}),
		).not.toBeNull();
		expect(
			await f.store.read({
				id: next!.id,
				returnPath: "/create?mode=image&model=image-gpt-image-2&model=image-nano-banana-2-lite",
			}),
		).toBeNull();
	});

	it("deduplicates repeated and concurrent save clicks for the same File and exact settings", async () => {
		const f = fixture();
		const [a, b] = await Promise.all([f.store.save(input), f.store.save({ ...input })]);
		expect(a).toEqual(b);
		expect(f.repository.put).toHaveBeenCalledOnce();
		await f.store.save({ ...input, values: { ...input.values, prompt: "A changed prompt" } });
		expect(f.repository.put).toHaveBeenCalledTimes(2);
	});
	it("never restores another owner's server receipt, asset ID or parent job", async () => {
		const f = fixture();
		const reference = {
			assetId: "20000000-0000-4000-8000-000000000002",
			token: "private-receipt",
			expiresAt: new Date(now + 60_000).toISOString(),
		};
		await f.store.save({
			...input,
			sourceOwnerId: "owner-a",
			temporaryReference: reference,
			values: { ...input.values, sourceAssetId: reference.assetId },
			parentJobId: "parent-a",
		});
		expect(await f.store.read({ id, ownerId: "owner-a" })).toMatchObject({
			temporaryReference: reference,
			parentJobId: "parent-a",
		});
		const other = await f.store.read({ id, ownerId: "owner-b" });
		expect(other).toBeNull();
		expect(await f.store.restore({ id, ownerId: "owner-a" })).not.toBeNull();
		expect(await f.store.restore({ id, ownerId: "owner-b" })).toBeNull();
		expect(await f.store.read({ id })).toBeNull();
		await f.store.clearOwner("owner-a");
		expect(f.records.size).toBe(0);
		expect(f.pointer.size).toBe(0);
	});
	it("retains an expired temporary reference's local file without presenting expired authorization", async () => {
		const f = fixture();
		const reference = {
			assetId: "20000000-0000-4000-8000-000000000002",
			token: "expired",
			expiresAt: new Date(now - 1).toISOString(),
		};
		await f.store.save({
			...input,
			sourceOwnerId: "owner-a",
			temporaryReference: reference,
			values: { ...input.values, sourceAssetId: reference.assetId },
		});
		const saved = await f.store.restore({ id, ownerId: "owner-a" });
		expect(saved?.file).toBe(input.file);
		expect(saved?.values.sourceAssetId).toBe("");
		expect(saved).not.toHaveProperty("temporaryReference");
	});
	it("expires after one hour, bounds disk entries and rejects oversized originals before writing", async () => {
		const f = fixture();
		await f.store.save(input);
		f.advance(AUTH_DRAFT_TTL_MS + 1);
		expect(await f.store.read({ id })).toBeNull();
		for (let index = 0; index < 5; index++) {
			f.advance(1);
			await f.store.save({ ...input, values: { ...input.values, prompt: String(index) } });
		}
		expect(f.records.size).toBe(AUTH_DRAFT_MAX_ENTRIES);
		const oversized = new File([new Uint8Array(AUTH_DRAFT_MAX_FILE_BYTES + 1)], "large.png", {
			type: "image/png",
		});
		expect(await f.store.save({ ...input, file: oversized as globalThis.File })).toBeNull();
		expect(f.records.size).toBe(AUTH_DRAFT_MAX_ENTRIES);
	});
	it("saves an image before any prompt is entered and retries after browser storage fails", async () => {
		const f = fixture();
		f.repository.put.mockRejectedValueOnce(new Error("quota"));
		expect(await f.store.save(input)).toBeNull();
		expect(
			await f.store.save({ ...input, values: { ...input.values, prompt: "" } }),
		).not.toBeNull();
	});
	it("uses a private tab fallback only for a guest prompt when IndexedDB is blocked", async () => {
		const f = fixture();
		f.repository.put.mockRejectedValue(new Error("blocked"));
		f.repository.get.mockRejectedValue(new Error("blocked"));
		f.repository.deleteOwner.mockRejectedValue(new Error("blocked"));
		const text = { ...input, file: null };
		const saved = await f.store.save(text);
		expect(saved).toEqual({ id, returnPath: input.returnPath + "&authDraft=" + id });
		expect(saved?.returnPath).not.toContain("prompt");
		expect(await f.store.read({ returnPath: "/" })).toMatchObject({ values: input.values });
		expect(await f.store.read({ id: "", returnPath: "/" })).toBeNull();
		expect(await f.store.read({ id, returnPath: "/create?model=image-minimax-h3" })).toBeNull();
		expect(await f.newTab().read({ id, returnPath: input.returnPath })).toBeNull();
		const target = { id, returnPath: saved!.returnPath, ownerId: "owner" };
		const restored = await f.store.restore(target);
		expect(restored).toMatchObject({ values: input.values, file: null });
		expect(await f.store.restore(target)).toEqual(restored);
		expect(await f.store.restore({ ...target, ownerId: "other" })).toBeNull();
		expect(await f.store.read({ id })).toBeNull();
		expect(f.pointer.has(AUTH_DRAFT_POINTER_KEY)).toBe(false);
		expect(f.repository.bindOwner).not.toHaveBeenCalled();
		await f.store.clearOwner("owner");
		expect(f.pointer.size).toBe(0);
	});
	it("never carries media, payment choices, or owner data in the prompt fallback", async () => {
		const f = fixture();
		f.repository.put.mockRejectedValue(new Error("quota"));
		const text = { ...input, file: null };
		for (const draft of [
			input,
			pair,
			{ ...text, sourceOwnerId: "signed-in" },
			{ ...text, values: { ...text.values, sourceAssetId: "private" } },
			{ ...text, parentJobId: "parent" },
			{ ...text, fundingSource: "IMAGE_PASS" as const },
		])
			expect(await f.store.save(draft)).toBeNull();
		expect(f.pointer.size).toBe(0);
		expect(await f.newTab().save(text)).toBeNull();
	});
	it("expires the fallback and never reuses an old ID after another click or a new edit", async () => {
		const f = fixture();
		f.repository.put.mockRejectedValue(new Error("blocked"));
		const text = { ...input, file: null };
		const first = await f.store.save(text);
		const second = await f.store.save(text);
		expect(first?.id).not.toEqual(second?.id);
		expect(await f.store.read({ id: first!.id })).toBeNull();
		expect(await f.store.read({ id: second!.id })).not.toBeNull();
		f.advance(AUTH_DRAFT_TTL_MS + 1);
		expect(await f.store.read({ id: second!.id })).toBeNull();
	});
	it("restores the exact text in IndexedDB even without session storage", async () => {
		const f = fixture();
		const saved = await f.newTab().save({ ...input, file: null });
		expect(
			await f.newTab().restore({ id: saved!.id, ownerId: "owner", returnPath: input.returnPath }),
		).toMatchObject({ values: input.values, file: null });
		expect(f.pointer.size).toBe(0);
	});
	it("accepts a reordered localized callback but keeps model, example and editor isolated", async () => {
		const f = fixture();
		const path = "/create?lang=de&example=portrait&model=image-nano-banana-2-lite";
		await f.store.save({ ...input, returnPath: path, file: null });
		const callback = input.returnPath + "&lang=fr&example=portrait&authDraft=" + id;
		expect(authDraftIdFromReturnPath(callback + "&authDraft=" + id)).toBeNull();
		expect(await f.store.restore({ id, ownerId: "owner", returnPath: callback })).toMatchObject({
			values: input.values,
		});
		for (const changed of [
			callback.replace("portrait", "other"),
			callback.replace("/create", "/image-to-image"),
			callback.replace("image-nano-banana-2-lite", "image-minimax-h3"),
		])
			expect(await f.store.restore({ id, ownerId: "owner", returnPath: changed })).toBeNull();
	});
	it("retains safe model/preset destinations and removes arbitrary private URL state", () => {
		for (const path of ["/gta-6-wallpaper", "/gta-loading-screen-generator"]) {
			expect(
				safeAuthDraftReturnPath(
					`${path}?model=image-minimax-h3&name=private&sourceAssetId=secret#scene=marina`,
				),
			).toBe(`${path}?model=image-minimax-h3`);
		}
		expect(
			safeAuthDraftReturnPath(
				"/blog/sheru-bhai-ai-photo?preset=hero&resume=text&token=secret&authDraft=123",
			),
		).toBe("/blog/sheru-bhai-ai-photo?preset=hero");
		for (const path of [
			"//attacker.test/path",
			"/\\attacker.test/path",
			"https://attacker.test",
			"/api/media/assets",
			"/login",
		])
			expect(safeAuthDraftReturnPath(path)).toBeNull();
	});
});
