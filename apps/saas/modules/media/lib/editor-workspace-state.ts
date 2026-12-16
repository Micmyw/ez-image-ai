import type { EditorDraftInput } from "./editor-recovery";
import type { TemporaryReferenceReceipt } from "./temporary-reference-upload";

export interface EditorWorkspaceState {
	initialReferenceFile?: File;
	temporaryReference?: TemporaryReferenceReceipt;
	fundingSource?: "CREDITS" | "IMAGE_PASS";
	parentJobId: string | null;
	initialDraft: (EditorDraftInput & { submitted?: true }) | null;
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
