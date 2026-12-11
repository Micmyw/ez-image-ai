import { describe, expect, it } from "vitest";

import {
	activePlanChoosePlanDestination,
	buildCheckoutReturnUrl,
	checkoutReturnDestination,
	clearScopedEditorUpgradeDraftsForOwner,
	createChoosePlanPath,
	readEditorUpgradeDraft,
	sanitizeEditorReturnPath,
	shouldRedirectFromChoosePlan,
	writeEditorUpgradeDraft,
} from "./editor-upgrade";

function memoryStorage() {
	const values = new Map<string, string>();
	return {
		getItem: (key: string) => values.get(key) ?? null,
		removeItem: (key: string) => values.delete(key),
		setItem: (key: string, value: string) => values.set(key, value),
		values,
	};
}

const draft = {
	draft: {
		productKey: "image-gpt-image-2" as const,
		input: {
			kind: "image-to-image" as const,
			prompt: "Keep the subject and replace the background",
			sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
			skuKey: "gpt-image-2-4k" as const,
			aspectRatio: "16:9" as const,
		},
	},
	parentJobId: "job-parent-1",
	sourceReady: true,
};

describe("editor upgrade navigation", () => {
	it("clears only the current owner's scoped tool upgrade drafts on logout", () => {
		const store = memoryStorage();
		const paths = [
			"/gta-6-wallpaper",
			"/gta-loading-screen-generator",
			"/photo-to-figurine",
		] as const;
		writeEditorUpgradeDraft(store, draft, 1000);
		for (const ownerId of ["owner-a", "owner-b"]) {
			for (const returnPath of paths) {
				writeEditorUpgradeDraft(store, draft, 1000, { ownerId, returnPath });
			}
		}
		clearScopedEditorUpgradeDraftsForOwner(store, "owner-a");
		for (const returnPath of paths) {
			expect(readEditorUpgradeDraft(store, 2000, { ownerId: "owner-a", returnPath })).toBeNull();
			expect(readEditorUpgradeDraft(store, 2000, { ownerId: "owner-b", returnPath })).toEqual(
				draft,
			);
		}
		expect(readEditorUpgradeDraft(store, 2000)).toEqual(draft);
	});
	it("isolates GTA purchase drafts by owner and task without consuming existing editor drafts", () => {
		const store = memoryStorage();
		const wallpaperScope = { ownerId: "owner-a", returnPath: "/gta-6-wallpaper" as const };
		const loadingScope = {
			ownerId: "owner-a",
			returnPath: "/gta-loading-screen-generator" as const,
		};
		expect(writeEditorUpgradeDraft(store, draft, 1000)).toBe(true);
		expect(writeEditorUpgradeDraft(store, draft, 1001, wallpaperScope)).toBe(true);
		expect(writeEditorUpgradeDraft(store, draft, 1002, loadingScope)).toBe(true);
		expect(
			readEditorUpgradeDraft(store, 2000, { ...wallpaperScope, ownerId: "owner-b" }),
		).toBeNull();
		expect(readEditorUpgradeDraft(store, 2000, wallpaperScope)).toEqual(draft);
		expect(readEditorUpgradeDraft(store, 2000, loadingScope)).toEqual(draft);
		expect(readEditorUpgradeDraft(store, 2000)).toEqual(draft);
	});
	it("preserves the exact GIF format and timing across sign-in or upgrade", () => {
		const store = memoryStorage();
		const gifDraft = {
			draft: {
				productKey: "image-gpt-image-2-6-flare" as const,
				input: {
					kind: "text-to-image" as const,
					prompt: "Loop a waving leaf",
					skuKey: "gpt-image-2-6-flare-1k" as const,
					aspectRatio: "1:1" as const,
					outputFormat: "gif" as const,
					frameCount: 16,
					frameDurationMs: 120,
				},
			},
			parentJobId: null,
			sourceReady: false,
		};
		expect(writeEditorUpgradeDraft(store, gifDraft, 1000)).toBe(true);
		expect(readEditorUpgradeDraft(store, 2000)).toEqual(gifDraft);
	});
	it("retains the temporary upload receipt across upgrade navigation", () => {
		const store = memoryStorage();
		const receipt = {
			assetId: crypto.randomUUID(),
			token: "signed-receipt",
			expiresAt: "2026-09-23T12:00:00Z",
		};
		const temporaryDraft = {
			...draft,
			parentJobId: null,
			temporaryReference: receipt,
			draft: { ...draft.draft, input: { ...draft.draft.input, sourceAssetId: receipt.assetId } },
		};
		expect(writeEditorUpgradeDraft(store, temporaryDraft, 1000)).toBe(true);
		expect(readEditorUpgradeDraft(store, 2000)).toEqual(temporaryDraft);
	});
	it.each([
		["/create", "/create"],
		["/create?upgrade=complete", "/create?upgrade=complete"],
		["/gta-6-wallpaper?upgrade=complete", "/gta-6-wallpaper?upgrade=complete"],
		[
			"/gta-loading-screen-generator?upgrade=complete",
			"/gta-loading-screen-generator?upgrade=complete",
		],
		["/history", "/history"],
		["/history/job_01J5ABCDEF", "/history/job_01J5ABCDEF"],
		[
			"/blog/1980s-ai-photo?preset=studio-portrait&upgrade=complete",
			"/blog/1980s-ai-photo?preset=studio-portrait&upgrade=complete",
		],
		[
			"/effects/1980s-ai-photo?preset=studio-portrait&upgrade=complete",
			"/blog/1980s-ai-photo?preset=studio-portrait&upgrade=complete",
		],
	])("accepts the local editor/session path %s", (input, expected) => {
		expect(sanitizeEditorReturnPath(input)).toBe(expected);
	});

	it.each([
		"https://attacker.example/create",
		"//attacker.example/create",
		"/settings/billing",
		"/create?redirect=https://attacker.example",
		"/history/../../settings",
		"/create\\@attacker.example",
		"/gta-6-wallpaper?sourceAssetId=private",
		"/gta-loading-screen-generator?upgrade=complete&prompt=private",
		"/effects/1980s-ai-photo?preset=studio-portrait&sourceAssetId=private",
		"/blog/1980s-ai-photo?preset=studio-portrait&sourceAssetId=private",
		"/blog/1980s-ai-photo?preset=studio-portrait&preset=neon-street",
		"/blog/1980s-ai-photo?preset=studio-portrait#private",
		"/blog/unregistered-photo-idea?preset=studio-portrait",
		"/blog/prompt-writing-guide?preset=studio-portrait",
	])("rejects a non-editor return path: %s", (input) => {
		expect(sanitizeEditorReturnPath(input)).toBe("/create");
	});
	it.each(["/blog/1980s-ai-photo", "/effects/1980s-ai-photo"])(
		"preserves the canonical article preset throughout checkout from %s",
		(pathname) => {
			const returnTo = `${pathname}?preset=studio-portrait&upgrade=complete`;
			const canonical = "/blog/1980s-ai-photo?preset=studio-portrait&upgrade=complete";
			const choosePlanUrl = new URL(createChoosePlanPath(returnTo), "https://app.example.com");
			const checkoutReturnUrl = new URL(
				buildCheckoutReturnUrl({ origin: "https://app.example.com", planId: "creator", returnTo }),
			);
			expect(choosePlanUrl.searchParams.get("returnTo")).toBe(canonical);
			expect(checkoutReturnUrl.searchParams.get("returnTo")).toBe(canonical);
			expect(checkoutReturnDestination("ACTIVE", returnTo)).toBe(canonical);
			expect(activePlanChoosePlanDestination("creator", returnTo)).toBe(canonical);
		},
	);

	it("keeps the editor draft out of checkout URLs", () => {
		const choosePlanPath = createChoosePlanPath("/create?upgrade=complete");
		const checkoutReturnUrl = buildCheckoutReturnUrl({
			origin: "https://app.example.com",
			planId: "creator",
			returnTo: "/create?upgrade=complete",
		});

		expect(choosePlanPath).toBe("/pricing?returnTo=%2Fcreate%3Fupgrade%3Dcomplete");
		expect(checkoutReturnUrl).toBe(
			"https://app.example.com/checkout-return?expectedPlanId=creator&returnTo=%2Fcreate%3Fupgrade%3Dcomplete",
		);
		for (const value of [choosePlanPath, checkoutReturnUrl]) {
			expect(value).not.toContain(draft.draft.input.prompt);
			expect(value).not.toContain(draft.draft.input.sourceAssetId);
			expect(value).not.toContain(draft.parentJobId);
		}
	});

	it("builds an Ultimate checkout return without exposing editor state", () => {
		const checkoutReturnUrl = buildCheckoutReturnUrl({
			origin: "https://app.example.com",
			planId: "ultimate",
			returnTo: "/create?upgrade=complete",
		});

		expect(checkoutReturnUrl).toBe(
			"https://app.example.com/checkout-return?expectedPlanId=ultimate&returnTo=%2Fcreate%3Fupgrade%3Dcomplete",
		);
		expect(checkoutReturnUrl).not.toContain(draft.draft.input.prompt);
	});

	it.each(["ACTIVE", "PAST_DUE"])("returns to the editor after webhook status %s", (status) => {
		expect(checkoutReturnDestination(status, "/create?upgrade=complete")).toBe(
			"/create?upgrade=complete",
		);
	});

	it("keeps polling for every non-entitled server state", () => {
		for (const status of [undefined, "PENDING", "CANCELED", "EXPIRED"]) {
			expect(checkoutReturnDestination(status, "/create?upgrade=complete")).toBeNull();
		}
	});

	it("allows a Free account to enter choose-plan but redirects an existing paid plan", () => {
		expect(shouldRedirectFromChoosePlan(undefined)).toBe(false);
		expect(shouldRedirectFromChoosePlan("free")).toBe(false);
		expect(shouldRedirectFromChoosePlan("creator")).toBe(true);
		expect(shouldRedirectFromChoosePlan("ultimate")).toBe(true);
		expect(shouldRedirectFromChoosePlan("studio")).toBe(true);
	});

	it("returns an already-active paid account to its saved editor after a polling timeout", () => {
		expect(activePlanChoosePlanDestination("creator", "/create?upgrade=complete")).toBe(
			"/create?upgrade=complete",
		);
		expect(activePlanChoosePlanDestination("ultimate", "/history")).toBe("/history");
		expect(activePlanChoosePlanDestination("studio", undefined)).toBe("/");
		expect(activePlanChoosePlanDestination("free", "/create?upgrade=complete")).toBeNull();
		expect(activePlanChoosePlanDestination("creator", "https://attacker.example/create")).toBe(
			"/create",
		);
	});
});

describe("editor upgrade draft storage", () => {
	it("retains a model and prompt when comparing plans before choosing a source image", () => {
		const storage = memoryStorage();
		const incompleteDraft = {
			...draft,
			sourceReady: false,
			draft: {
				...draft.draft,
				input: { ...draft.draft.input, sourceAssetId: "" },
			},
		};
		expect(writeEditorUpgradeDraft(storage, incompleteDraft, 1_800_000_000_000)).toBe(true);
		expect(readEditorUpgradeDraft(storage, 1_800_000_030_000)).toEqual(incompleteDraft);
		expect(writeEditorUpgradeDraft(storage, { ...incompleteDraft, sourceReady: true })).toBe(false);
	});

	it("round-trips the exact legal product SKU and aspect ratio, then consumes it once", () => {
		const storage = memoryStorage();
		expect(writeEditorUpgradeDraft(storage, draft, 1_800_000_000_000)).toBe(true);
		expect(readEditorUpgradeDraft(storage, 1_800_000_030_000)).toEqual(draft);
		expect(readEditorUpgradeDraft(storage, 1_800_000_030_001)).toBeNull();
	});

	it("round-trips the GPT Image 2 1K launch SKU with its independent aspect ratios", () => {
		const storage = memoryStorage();
		const oneKilopixelDraft = {
			...draft,
			draft: {
				...draft.draft,
				input: {
					...draft.draft.input,
					skuKey: "gpt-image-2-1k" as const,
					aspectRatio: "9:21" as const,
					background: "transparent" as const,
				},
			},
		};

		expect(writeEditorUpgradeDraft(storage, oneKilopixelDraft, 1_800_000_000_000)).toBe(true);
		expect(readEditorUpgradeDraft(storage, 1_800_000_030_000)).toEqual(oneKilopixelDraft);
	});

	it("round-trips a newly configured product without a copied browser SKU matrix", () => {
		const storage = memoryStorage();
		const expandedCatalogDraft = {
			...draft,
			draft: {
				...draft.draft,
				productKey: "image-seedream-5-lite" as const,
				input: {
					...draft.draft.input,
					skuKey: "seedream-5-lite-ultra-4k" as const,
					aspectRatio: "16:9" as const,
					outputFormat: "jpeg" as const,
				},
			},
		};

		expect(writeEditorUpgradeDraft(storage, expandedCatalogDraft, 1_800_000_000_000)).toBe(true);
		expect(readEditorUpgradeDraft(storage, 1_800_000_030_000)).toEqual(expandedCatalogDraft);
	});

	it("rejects a cross-product SKU or an unknown public aspect ratio", () => {
		const crossProduct = memoryStorage();
		expect(
			writeEditorUpgradeDraft(
				crossProduct,
				{
					...draft,
					draft: {
						...draft.draft,
						input: { ...draft.draft.input, skuKey: "nano-banana-2-lite-1k" },
					},
				},
				1_800_000_000_000,
			),
		).toBe(false);

		const invalidRatio = memoryStorage();
		expect(
			writeEditorUpgradeDraft(
				invalidRatio,
				{
					...draft,
					draft: {
						...draft.draft,
						input: { ...draft.draft.input, aspectRatio: "5:7" as "1:1" },
					},
				},
				1_800_000_000_000,
			),
		).toBe(false);
		expect(crossProduct.values.size).toBe(0);
		expect(invalidRatio.values.size).toBe(0);
	});

	it.each([
		["image-fast", "16:9", "image-nano-banana-2-lite", "nano-banana-2-lite-1k", "16:9"],
		["image-quality", "auto", "image-gpt-image-2", "gpt-image-2-2k", "1:1"],
	] as const)(
		"normalizes a legacy %s upgrade draft onto a legal Kie-era SKU",
		(legacyProductKey, legacyAspectRatio, productKey, skuKey, aspectRatio) => {
			const storage = memoryStorage();
			storage.setItem(
				"ezpic.editor-upgrade.v1",
				JSON.stringify({
					version: 1,
					savedAt: 1_800_000_000_000,
					draft: {
						productKey: legacyProductKey,
						input: {
							kind: "image-to-image",
							prompt: draft.draft.input.prompt,
							sourceAssetId: draft.draft.input.sourceAssetId,
							aspectRatio: legacyAspectRatio,
						},
					},
					parentJobId: draft.parentJobId,
					sourceReady: true,
				}),
			);

			expect(readEditorUpgradeDraft(storage, 1_800_000_030_000)).toEqual({
				draft: {
					productKey,
					input: {
						kind: "image-to-image",
						prompt: draft.draft.input.prompt,
						sourceAssetId: draft.draft.input.sourceAssetId,
						skuKey,
						aspectRatio,
					},
				},
				parentJobId: draft.parentJobId,
				sourceReady: true,
			});
		},
	);

	it("fails closed for expired or malformed browser state", () => {
		const expired = memoryStorage();
		writeEditorUpgradeDraft(expired, draft, 1_800_000_000_000);
		expect(readEditorUpgradeDraft(expired, 1_800_004_000_001)).toBeNull();

		const malformed = memoryStorage();
		malformed.setItem("ezpic.editor-upgrade.v1", JSON.stringify({ prompt: "untrusted" }));
		expect(readEditorUpgradeDraft(malformed, 1_800_000_000_000)).toBeNull();
		expect(malformed.values.size).toBe(0);
	});
});
