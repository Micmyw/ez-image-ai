import { describe, expect, it } from "vitest";

import { photoStarters } from "./photo-starters";
import {
	clearScopedWorkspaceDraftsForOwner,
	loadWorkspaceDraft,
	saveWorkspaceDraft,
	WORKSPACE_DRAFT_KEY,
	workspaceDraftReturnPath,
	type WorkspaceDraft,
} from "./workspace-draft";

function storage() {
	const data = new Map<string, string>();
	return {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => data.set(key, value),
		removeItem: (key: string) => data.delete(key),
	};
}
const draft: WorkspaceDraft = {
	values: {
		productKey: "image-nano-banana-2-lite",
		skuKey: "nano-banana-2-lite-1k",
		prompt: "Keep the face, change the background",
		sourceAssetId: "asset-123",
		aspectRatio: "16:9",
	},
	parentJobId: null,
};

describe("workspace continuity across account and checkout navigation", () => {
	it.each(["/", "/create", "/image-to-image"])(
		"keeps automatic photo ownership separate from the text on %s",
		(path) => {
			const store = storage();
			const manual = { ...draft, values: { ...draft.values, prompt: photoStarters[0].prompt } };
			const automatic = { ...manual, automaticPhotoPrompt: true as const };
			expect(saveWorkspaceDraft(store, "owner", automatic, 1000, path)).toBe(true);
			expect(loadWorkspaceDraft(store, "owner", 1001, path)).toEqual(automatic);
			expect(saveWorkspaceDraft(store, "owner", manual, 1002, path)).toBe(true);
			expect(loadWorkspaceDraft(store, "owner", 1003, path)).toEqual(manual);
		},
	);
	it("persists a single pending login file only on the two-image editor", () => {
		const store = storage();
		const path = "/reference-image-editor";
		const partial = {
			...draft,
			authDraftId: "10000000-0000-4000-8000-000000000001",
			authDraftSlot: "secondary" as const,
		};
		expect(saveWorkspaceDraft(store, "owner", partial, 1000, path)).toBe(true);
		expect(loadWorkspaceDraft(store, "owner", 2000, path)).toEqual(partial);
		expect(saveWorkspaceDraft(store, "owner", partial, 1000, "/image-to-image")).toBe(false);
		expect(
			saveWorkspaceDraft(store, "owner", { ...partial, authDraftId: undefined }, 1000, path),
		).toBe(false);
	});
	it("keeps the reference editor's primary image separate from image-to-image through checkout", () => {
		const store = storage();
		const path = "/reference-image-editor";
		const saved = { ...draft, fundingSource: "IMAGE_PASS" as const };
		saveWorkspaceDraft(store, "owner", draft, 1000, "/image-to-image");
		expect(saveWorkspaceDraft(store, "owner", saved, 1001, path)).toBe(true);
		expect(workspaceDraftReturnPath(store, "owner", 2000)).toBe(path + "?resume=workspace");
		expect(loadWorkspaceDraft(store, "owner", 2000, path)).toEqual(saved);
		expect(loadWorkspaceDraft(store, "other", 2000, path)).toBeNull();
		clearScopedWorkspaceDraftsForOwner(store, "owner");
		expect(loadWorkspaceDraft(store, "owner", 2000, path)).toBeNull();
		expect(loadWorkspaceDraft(store, "owner", 2000, "/image-to-image")).toEqual(draft);
	});
	it("binds the second receipt to the right image and never restores it on a single-image route", () => {
		const store = storage();
		const path = "/reference-image-editor";
		const secondaryReference = {
			assetId: "10000000-0000-4000-8000-000000000003",
			token: "second-receipt",
			expiresAt: new Date(50000).toISOString(),
		};
		const saved = {
			...draft,
			values: { ...draft.values, referenceAssetId: secondaryReference.assetId },
			secondaryReference,
		};
		expect(saveWorkspaceDraft(store, "owner", saved, 1000, "/image-to-image")).toBe(false);
		expect(saveWorkspaceDraft(store, "owner", { ...saved, values: draft.values }, 1000, path)).toBe(
			false,
		);
		expect(saveWorkspaceDraft(store, "owner", saved, 1000, path)).toBe(true);
		expect(loadWorkspaceDraft(store, "owner", 2000, path)).toEqual(saved);
		expect(loadWorkspaceDraft(store, "other", 2000, path)).toBeNull();
		expect(loadWorkspaceDraft(store, "owner", 50000, path)).toEqual({
			...draft,
			values: { ...draft.values, referenceAssetId: "" },
		});
	});
	it("keeps a shared public style draft separate from the customer's existing work", () => {
		const store = storage();
		const path = "/create?example=shared-watercolor";
		saveWorkspaceDraft(store, "owner-a", draft, 1000);
		expect(loadWorkspaceDraft(store, "owner-a", 1001, path)).toBeNull();
		saveWorkspaceDraft(
			store,
			"owner-a",
			{ ...draft, values: { ...draft.values, prompt: "Watercolor", sourceAssetId: "" } },
			1002,
			path,
		);
		expect(loadWorkspaceDraft(store, "owner-a", 1003)?.values.prompt).toBe(draft.values.prompt);
		expect(workspaceDraftReturnPath(store, "owner-a", 1003)).toBe(path + "&resume=workspace");
	});
	it("returns from Image Pass to the owner's selected figurine, with its photo and funding", () => {
		const store = storage();
		const path = "/photo-to-figurine?lang=fr&look=guitar";
		const figure = { ...draft, fundingSource: "IMAGE_PASS" as const };
		saveWorkspaceDraft(store, "owner-a", draft, 1000, "/create");
		expect(saveWorkspaceDraft(store, "owner-a", figure, 1000, path)).toBe(true);
		expect(workspaceDraftReturnPath(store, "owner-a", 2000)).toBe(path + "&resume=workspace");
		expect(loadWorkspaceDraft(store, "owner-a", 2000, path)).toEqual(figure);
		expect(
			loadWorkspaceDraft(store, "owner-a", 2000, "/photo-to-figurine?lang=de&look=camera"),
		).toEqual(figure);
		expect(loadWorkspaceDraft(store, "owner-b", 2000, path)).toBeNull();
		clearScopedWorkspaceDraftsForOwner(store, "owner-a");
		expect(loadWorkspaceDraft(store, "owner-a", 2000, path)).toBeNull();
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/create")).toEqual(draft);
	});
	it("restores a localized Nano Banana 3 draft and its funding choice after checkout", () => {
		const store = storage();
		const path = "/nano-banana-3?lang=fr";
		const saved = {
			...draft,
			fundingSource: "IMAGE_PASS",
			values: {
				...draft.values,
				productKey: "image-nano-banana-3",
				skuKey: "nano-banana-3-8k",
				outputFormat: "png",
				background: "transparent",
			},
		} as const;
		expect(saveWorkspaceDraft(store, "owner", saved, 1000, path)).toBe(true);
		expect(workspaceDraftReturnPath(store, "owner", 2000)).toBe(path + "&resume=workspace");
		expect(loadWorkspaceDraft(store, "owner", 2000, path)).toEqual(saved);
		expect(loadWorkspaceDraft(store, "another-owner", 2000, path)).toBeNull();
	});
	it("clears only the logging-out owner's GTA drafts and matching return pointer", () => {
		const store = storage();
		saveWorkspaceDraft(store, "owner-c", draft, 1000, "/christmas-wallpaper");
		for (const owner of ["owner-a", "owner-b"]) {
			for (const path of ["/gta-6-wallpaper", "/gta-loading-screen-generator"]) {
				saveWorkspaceDraft(store, owner, draft, 1000, path);
			}
		}
		clearScopedWorkspaceDraftsForOwner(store, "owner-a");
		for (const path of ["/gta-6-wallpaper", "/gta-loading-screen-generator"]) {
			expect(loadWorkspaceDraft(store, "owner-a", 2000, path)).toBeNull();
			expect(loadWorkspaceDraft(store, "owner-b", 2000, path)).toEqual(draft);
		}
		expect(workspaceDraftReturnPath(store, "owner-b", 2000)).toBe(
			"/gta-loading-screen-generator?resume=workspace",
		);
		expect(loadWorkspaceDraft(store, "owner-c", 2000, "/christmas-wallpaper")).toEqual(draft);
		saveWorkspaceDraft(store, "owner-a", draft, 1000, "/gta-6-wallpaper");
		clearScopedWorkspaceDraftsForOwner(store, "owner-a");
		expect(store.getItem("ezpic.workspace-draft-return.v1")).toBeNull();
		expect(loadWorkspaceDraft(store, "owner-b", 2000, "/gta-6-wallpaper")).toEqual(draft);
	});
	it("keeps both GTA tasks and the existing Christmas draft isolated across checkout", () => {
		const store = storage();
		const paths = ["/christmas-wallpaper", "/gta-6-wallpaper", "/gta-loading-screen-generator"];
		for (const [index, path] of paths.entries()) {
			const scopedDraft = { ...draft, values: { ...draft.values, prompt: path } };
			expect(saveWorkspaceDraft(store, "owner-a", scopedDraft, 1000 + index, path)).toBe(true);
			expect(workspaceDraftReturnPath(store, "owner-a", 2000)).toBe(`${path}?resume=workspace`);
		}
		for (const path of paths) {
			expect(loadWorkspaceDraft(store, "owner-a", 2000, path)?.values.prompt).toBe(path);
		}
		expect(loadWorkspaceDraft(store, "owner-b", 2000, "/gta-6-wallpaper")).toBeNull();
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/gta-6-wallpaper")?.values.prompt).toBe(
			"/gta-6-wallpaper",
		);
		expect(workspaceDraftReturnPath(store, "owner-b", 2000)).toBe("/create");
	});
	it.each([
		["image-gpt-image-2-6-flare", "gpt-image-2-6-flare-1k", "/gpt-image-2-6-flare"],
		["image-gpt-image-2-6-sunburst", "gpt-image-2-6-sunburst-1k", "/gpt-image-2-6-sunburst"],
	] as const)("returns the %s draft to its separate page", (productKey, skuKey, path) => {
		const store = storage();
		const modelDraft: WorkspaceDraft = {
			...draft,
			values: { ...draft.values, productKey, skuKey },
		};
		expect(saveWorkspaceDraft(store, "owner-a", modelDraft, 1000, path)).toBe(true);
		expect(loadWorkspaceDraft(store, "owner-a", 2000, path)).toEqual(modelDraft);
		expect(workspaceDraftReturnPath(store, "owner-a", 2000)).toBe(`${path}?resume=workspace`);
	});
	it("restores a Seedream transparent image draft on its dedicated page", () => {
		const store = storage();
		const seedreamDraft: WorkspaceDraft = {
			values: {
				...draft.values,
				productKey: "image-seedream-5-5",
				skuKey: "seedream-5-5-1-5k",
				outputFormat: "png",
				background: "transparent",
			},
			parentJobId: null,
		};
		expect(saveWorkspaceDraft(store, "owner-a", seedreamDraft, 1000, "/seedream-5-5")).toBe(true);
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/seedream-5-5")).toEqual(seedreamDraft);
		expect(workspaceDraftReturnPath(store, "owner-a", 2000)).toBe("/seedream-5-5?resume=workspace");
		expect(loadWorkspaceDraft(store, "owner-b", 2000, "/seedream-5-5")).toBeNull();
	});
	it("returns an owned MiniMax draft to its dedicated workspace", () => {
		const store = storage();
		const minimaxDraft: WorkspaceDraft = {
			values: { ...draft.values, productKey: "image-minimax-h3", skuKey: "minimax-h3-1k" },
			parentJobId: null,
		};
		expect(saveWorkspaceDraft(store, "owner-a", minimaxDraft, 1000, "/minimax-h3-image")).toBe(
			true,
		);
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/minimax-h3-image")).toEqual(minimaxDraft);
		expect(workspaceDraftReturnPath(store, "owner-a", 2000)).toBe(
			"/minimax-h3-image?resume=workspace",
		);
		expect(loadWorkspaceDraft(store, "owner-b", 2000, "/minimax-h3-image")).toBeNull();
		expect(store.getItem(WORKSPACE_DRAFT_KEY)).toBeNull();
	});
	it("returns to the same GIF tool with exact controls and owner scope", () => {
		const store = storage();
		const gifDraft: WorkspaceDraft = {
			values: {
				productKey: "image-gpt-image-2-6-flare",
				skuKey: "gpt-image-2-6-flare-1k",
				prompt: "Animate a leaf",
				sourceAssetId: "",
				aspectRatio: "1:1",
				outputFormat: "gif",
				frameCount: 16,
				frameDurationMs: 120,
			},
			parentJobId: null,
		};
		expect(saveWorkspaceDraft(store, "owner-a", gifDraft, 1000, "/ai-gif-generator")).toBe(true);
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/ai-gif-generator")).toEqual(gifDraft);
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/ai-svg-generator")).toBeNull();
		expect(workspaceDraftReturnPath(store, "owner-a", 2000)).toBe(
			"/ai-gif-generator?resume=workspace",
		);
	});
	it("keeps Christmas drafts scoped to their owner and tool route", () => {
		const store = storage();
		expect(saveWorkspaceDraft(store, "owner-a", draft, 1000, "/christmas-wallpaper")).toBe(true);
		expect(workspaceDraftReturnPath(store, "owner-a", 2000)).toBe(
			"/christmas-wallpaper?resume=workspace",
		);
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/christmas-wallpaper")).toEqual(draft);
		expect(loadWorkspaceDraft(store, "owner-b", 2000, "/christmas-wallpaper")).toBeNull();
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/create")).toBeNull();
		saveWorkspaceDraft(store, "owner-a", draft, 1000, "/christmas-wallpaper?prompt=private");
		expect(workspaceDraftReturnPath(store, "owner-a", 2000)).toBe("/create");
	});
	it("restores only the original owner and preset on a published article", () => {
		const store = storage();
		const path = "/blog/1980s-ai-photo?preset=studio-portrait";
		expect(saveWorkspaceDraft(store, "owner-a", draft, 1000, path)).toBe(true);
		expect(
			loadWorkspaceDraft(store, "owner-a", 2000, "/blog/1980s-ai-photo?preset=neon-street"),
		).toBeNull();
		expect(loadWorkspaceDraft(store, "owner-a", 2000, path)).toEqual(draft);
		expect(loadWorkspaceDraft(store, "owner-b", 2000, path)).toBeNull();
		expect(store.getItem(WORKSPACE_DRAFT_KEY)).toBeNull();
	});
	it("keeps a temporary receipt with its source on reload and never shares it across accounts", () => {
		const store = storage();
		const receipt = {
			assetId: crypto.randomUUID(),
			token: "signed-receipt",
			expiresAt: "2026-09-23T12:00:00Z",
		};
		const temporaryDraft = {
			...draft,
			values: { ...draft.values, sourceAssetId: receipt.assetId },
			temporaryReference: receipt,
		};
		expect(saveWorkspaceDraft(store, "owner-a", temporaryDraft, 1000)).toBe(true);
		expect(loadWorkspaceDraft(store, "owner-a", 2000)).toEqual(temporaryDraft);
		expect(loadWorkspaceDraft(store, "owner-b", 2000)).toBeNull();
	});
	it("does not carry a prompt or source from create into a model page", () => {
		const store = storage();
		saveWorkspaceDraft(store, "owner-a", draft, 1000, "/create");
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/models/gpt-image-2")).toBeNull();
	});
	it("restores a reload on the same route but starts another model with empty input", () => {
		const store = storage();
		saveWorkspaceDraft(store, "owner-a", draft, 1000, "/models/nano-banana-2-lite");
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/models/gpt-image-2")).toBeNull();
		expect(loadWorkspaceDraft(store, "owner-a", 2000, "/models/nano-banana-2-lite")).toEqual(draft);
	});
	it("replaces the recent draft after another editor route starts", () => {
		const store = storage();
		const nextDraft = {
			...draft,
			values: { ...draft.values, prompt: "", sourceAssetId: "" },
		};
		saveWorkspaceDraft(store, "owner-a", draft, 1000, "/models/nano-banana-2-lite");
		saveWorkspaceDraft(store, "owner-a", nextDraft, 2000, "/models/gpt-image-2");
		expect(loadWorkspaceDraft(store, "owner-a", 3000, "/models/nano-banana-2-lite")).toBeNull();
		expect(loadWorkspaceDraft(store, "owner-a", 3000, "/models/gpt-image-2")).toEqual(nextDraft);
	});
	it.each([
		{},
		{ pathname: "/create", jobId: "job-123" },
		{ pathname: "/effects/1980s-ai-photo?preset=studio-portrait" },
	])("rejects an obsolete local draft (%j)", (extra) => {
		const store = storage();
		store.setItem(
			WORKSPACE_DRAFT_KEY,
			JSON.stringify({ version: 1, savedAt: 1000, ownerId: "owner-a", ...draft, ...extra }),
		);
		expect(loadWorkspaceDraft(store, "owner-a", 2000)).toBeNull();
		expect(
			loadWorkspaceDraft(store, "owner-a", 2000, "/blog/1980s-ai-photo?preset=studio-portrait"),
		).toBeNull();
		expect(workspaceDraftReturnPath(store, "owner-a", 2000)).toBe("/create");
	});
	it("saves editing input without retaining a selected result", () => {
		const store = storage();
		const draftWithSelection = { ...draft, jobId: "job-123", submitted: true as const };
		expect(saveWorkspaceDraft(store, "owner-a", draftWithSelection, 1000)).toBe(true);
		expect(JSON.parse(store.getItem(WORKSPACE_DRAFT_KEY)!)).not.toHaveProperty("jobId");
		expect(loadWorkspaceDraft(store, "owner-a", 1001)).toEqual({ ...draft, submitted: true });
		expect(saveWorkspaceDraft(store, "owner-a", draft, 1002)).toBe(true);
		expect(loadWorkspaceDraft(store, "owner-a", 1003)).not.toHaveProperty("submitted");
	});
	it("restores the prompt, source and output choice for the same account", () => {
		const store = storage();
		expect(saveWorkspaceDraft(store, "owner-a", draft, 1000)).toBe(true);
		expect(loadWorkspaceDraft(store, "owner-a", 2000)).toEqual(draft);
	});
	it("retains incomplete input without treating it as a valid generation request", () => {
		const store = storage();
		const incomplete = { ...draft, values: { ...draft.values, sourceAssetId: "", prompt: " " } };
		expect(saveWorkspaceDraft(store, "owner-a", incomplete, 1000)).toBe(true);
		expect(loadWorkspaceDraft(store, "owner-a", 2000)).toEqual(incomplete);
	});
	it("never exposes an earlier account's draft after switching accounts", () => {
		const store = storage();
		saveWorkspaceDraft(store, "owner-a", draft, 1000);
		expect(loadWorkspaceDraft(store, "owner-b", 2000)).toBeNull();
	});
	it("expires saved drafts and rejects invalid selections or extra data", () => {
		const store = storage();
		saveWorkspaceDraft(store, "owner-a", draft, 1000);
		expect(loadWorkspaceDraft(store, "owner-a", 3_601_001)).toBeNull();
		expect(
			saveWorkspaceDraft(
				store,
				"owner-a",
				{ ...draft, values: { ...draft.values, skuKey: "gpt-image-2-2k" } },
				1000,
			),
		).toBe(false);
		store.setItem(
			WORKSPACE_DRAFT_KEY,
			JSON.stringify({
				version: 1,
				savedAt: 1000,
				ownerId: "owner-a",
				pathname: "/create",
				...draft,
				sourceUrl: "https://untrusted.invalid/image",
			}),
		);
		expect(loadWorkspaceDraft(store, "owner-a", 2000)).toBeNull();
	});
	it("handles corrupt or unavailable browser storage without crashing the editor", () => {
		const store = storage();
		store.setItem(WORKSPACE_DRAFT_KEY, "invalid json");
		expect(loadWorkspaceDraft(store, "owner-a")).toBeNull();
		const blocked = {
			getItem() {
				throw new Error("blocked");
			},
			setItem() {
				throw new Error("blocked");
			},
			removeItem() {
				throw new Error("blocked");
			},
		};
		expect(saveWorkspaceDraft(blocked, "owner-a", draft)).toBe(false);
		expect(loadWorkspaceDraft(blocked, "owner-a")).toBeNull();
	});
});
