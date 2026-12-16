export type ImageEditContext =
	| { kind: "ROOT"; rootAssetId: string }
	| { kind: "ROOT_RETRY"; editSessionId: string; rootAssetId: string }
	| { kind: "CHILD"; parentJobId: string; editSessionId: string; sourceAssetId: string };

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function id(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/** Project only the identifiers that bind this edit to the original quote. */
export function parseImageEditContext(value: unknown): ImageEditContext | null {
	if (!record(value)) return null;
	const { kind, rootAssetId, editSessionId, parentJobId, sourceAssetId } = value;
	if (kind === "ROOT" && id(rootAssetId)) return { kind, rootAssetId };
	if (!id(editSessionId)) return null;
	if (kind === "ROOT_RETRY" && id(rootAssetId)) return { kind, editSessionId, rootAssetId };
	if (kind === "CHILD" && id(parentJobId) && id(sourceAssetId))
		return { kind, parentJobId, editSessionId, sourceAssetId };
	return null;
}

export function quoteEditContext(snapshot: unknown) {
	if (!record(snapshot) || snapshot.editContext === undefined) return null;
	const edit = parseImageEditContext(snapshot.editContext);
	if (
		!edit ||
		snapshot.kind !== "image-to-image" ||
		snapshot.sourceAssetId !== (edit.kind === "CHILD" ? edit.sourceAssetId : edit.rootAssetId)
	)
		throw new Error("NOT_FOUND");
	return edit;
}
