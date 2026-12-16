import { trackGenerationJourney } from "@shared/lib/generation-journey";

import { getModerationErrorReason, getPromptSafetyOutcome } from "./editor-error";
import type { EditorProductKey } from "./editor-recovery";

/** Call only on a failed Generate action, never during automatic draft preparation. */
export function observeGenerationNsfwRejection(
	actionRef: string | undefined,
	publicModel: EditorProductKey,
	error: unknown,
) {
	if (!actionRef || !(error instanceof Error)) return;
	const blocked =
		(error.message === "CONTENT_NOT_ALLOWED" &&
			getPromptSafetyOutcome(error) === "blocked" &&
			getModerationErrorReason(error) === "sexualContent") ||
		(error.message === "GUEST_UPLOAD_CONTENT_REJECTED" &&
			"moderationReason" in error &&
			error.moderationReason === "sexualContent");
	if (!blocked) return;
	void trackGenerationJourney({
		stage: "generation_failed_observed",
		reason: "nsfw_rejected",
		actionRef,
		publicModel,
	});
}
