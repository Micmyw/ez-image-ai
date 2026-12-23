import type { AuthDraft } from "@auth/lib/auth-draft-storage";

import type { EditorDraftInput } from "./editor-recovery";
import type { TemporaryReferenceReceipt } from "./temporary-reference-upload";
import type { WorkspaceDraft } from "./workspace-draft";

export interface EditorWorkspaceState {
	initialReferenceFile?: File;
	initialSecondaryFile?: File;
	temporaryReference?: TemporaryReferenceReceipt;
	secondaryReference?: TemporaryReferenceReceipt;
	fundingSource?: "CREDITS" | "IMAGE_PASS";
	parentJobId: string | null;
	initialDraft:
		| (EditorDraftInput & Pick<WorkspaceDraft, "submitted" | "automaticPhotoPrompt">)
		| null;
	formKey: number;
	recoveryVisible: boolean;
}

export function beginNewEditorWorkspaceState(state: EditorWorkspaceState): EditorWorkspaceState {
	return {
		parentJobId: null,
		initialDraft: null,
		formKey: state.formKey + 1,
		recoveryVisible: false,
	};
}

export function restoreReferencePair(
	explicit: boolean,
	workspace: WorkspaceDraft | null,
	capsule: AuthDraft | null,
) {
	// A missing explicit login draft must never pick up a previous pair of photos.
	const saved = explicit ? capsule : workspace;
	const slot = explicit ? undefined : workspace?.authDraftSlot;
	return {
		saved,
		initialReferenceFile:
			saved && !saved.values.sourceAssetId && slot !== "secondary"
				? (capsule?.file ?? undefined)
				: undefined,
		initialSecondaryFile:
			saved && !saved.values.referenceAssetId && slot !== "primary"
				? (capsule?.referenceFile ?? undefined)
				: undefined,
	};
}

export function pendingReferencePair(
	authDraftId: string | undefined,
	primary: File | undefined,
	secondary: File | undefined,
): Pick<WorkspaceDraft, "authDraftId" | "authDraftSlot"> {
	if (!authDraftId || (!primary && !secondary)) return {};
	if (primary && secondary) return { authDraftId };
	return { authDraftId, authDraftSlot: primary ? "primary" : "secondary" };
}
