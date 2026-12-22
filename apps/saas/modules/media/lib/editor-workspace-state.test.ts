import type { AuthDraft } from "@auth/lib/auth-draft-storage";
import { describe, expect, it } from "vitest";

import {
	beginNewEditorWorkspaceState,
	pendingReferencePair,
	restoreReferencePair,
} from "./editor-workspace-state";

describe("editor workspace state", () => {
	it("clears a recovered draft when the user starts a new edit", () => {
		expect(
			beginNewEditorWorkspaceState({
				parentJobId: "job-parent",
				initialDraft: {
					productKey: "image-gpt-image-2",
					input: {
						kind: "image-to-image",
						prompt: "Keep the subject",
						sourceAssetId: "asset-1",
						skuKey: "gpt-image-2-4k",
						aspectRatio: "16:9",
					},
				},
				formKey: 2,
				recoveryVisible: true,
			}),
		).toEqual({
			parentJobId: null,
			initialDraft: null,
			formKey: 3,
			recoveryVisible: false,
		});
	});
});

describe("reference pair restoration", () => {
	const capsule: AuthDraft = {
		id: "10000000-0000-4000-8000-000000000001",
		file: new File(["main"], "main.jpg"),
		referenceFile: new File(["reference"], "reference.jpg"),
		values: {
			productKey: "image-minimax-h3",
			skuKey: "minimax-h3-1k",
			prompt: "Keep my framing",
			sourceAssetId: "",
			aspectRatio: "1:1",
		},
		parentJobId: null,
		originPath: "/reference-image-editor",
		returnPath: "/reference-image-editor?resume=workspace",
	};
	const previous = {
		values: {
			...capsule.values,
			sourceAssetId: "previous-source",
			referenceAssetId: "previous-reference",
		},
		parentJobId: "previous-job",
	};
	it("restores both local files on login and never substitutes older photos on failure", () => {
		const restored = restoreReferencePair(true, previous, capsule);
		expect(restored.saved).toBe(capsule);
		expect(restored.initialReferenceFile).toBe(capsule.file);
		expect(restored.initialSecondaryFile).toBe(capsule.referenceFile);
		expect(restoreReferencePair(true, previous, null).saved).toBeNull();
		expect(restoreReferencePair(false, previous, null).saved).toBe(previous);
	});
	it.each(["primary", "secondary"] as const)(
		"only resumes the remaining %s upload after discarding the other",
		(slot) => {
			const primary = slot === "primary" ? capsule.file! : undefined;
			const secondary = slot === "secondary" ? capsule.referenceFile! : undefined;
			const pointer = pendingReferencePair(capsule.id, primary, secondary);
			expect(pointer).toEqual({ authDraftId: capsule.id, authDraftSlot: slot });
			const restored = restoreReferencePair(
				false,
				{ values: capsule.values, parentJobId: null, ...pointer },
				capsule,
			);
			expect(restored.initialReferenceFile).toBe(primary);
			expect(restored.initialSecondaryFile).toBe(secondary);
			expect(pendingReferencePair(capsule.id, undefined, undefined)).toEqual({});
		},
	);
	it("does not upload a file again once that slot already has an asset", () => {
		const pointer = pendingReferencePair(capsule.id, capsule.file!, capsule.referenceFile!);
		expect(pointer).toEqual({ authDraftId: capsule.id });
		const restored = restoreReferencePair(
			false,
			{ values: { ...capsule.values, sourceAssetId: "approved" }, parentJobId: null, ...pointer },
			capsule,
		);
		expect(restored.initialReferenceFile).toBeUndefined();
		expect(restored.initialSecondaryFile).toBe(capsule.referenceFile);
	});
});
