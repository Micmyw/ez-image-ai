"use client";

import type { ImageSkuKey } from "@repo/config/client";
import dynamic from "next/dynamic";
import { usePathname, useSearchParams } from "next/navigation";

import type {
	EditorDraftInput,
	EditorProductKey,
	EditorRestoreNotice,
	EditorRestoreState,
} from "../lib/editor-recovery";
import type { TemporaryReferenceReceipt } from "../lib/temporary-reference-upload";

// Keep this split inside a client boundary so importing the server-side
// RegisteredEditor does not add the signed-in editor to a visitor's bundle.
const ImageEditorWorkspace = dynamic(() =>
	import("./editor/ImageEditorWorkspace").then((module) => module.ImageEditorWorkspace),
);

export const AccountInputPreparation = dynamic(() =>
	import("./editor/AccountInputPreparation").then((module) => module.AccountInputPreparation),
);

export function CreatorWorkspace(props: {
	claimedDraft?: boolean;
	initialDraft?: EditorDraftInput | null;
	temporaryReference?: TemporaryReferenceReceipt;
	secondaryReference?: TemporaryReferenceReceipt;
	allowedProductKeys: EditorProductKey[];
	allowedImageSkuKeys?: ImageSkuKey[];
	restoreState: EditorRestoreState;
	restoreNotice: EditorRestoreNotice;
	parentJobId?: string | null;
	requireReference?: boolean;
}) {
	const pathname = usePathname();
	const example = useSearchParams().get("example");
	return <ImageEditorWorkspace key={`${pathname}:${example ?? ""}`} {...props} />;
}
