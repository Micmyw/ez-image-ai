import type { MediaVerificationAdmission, ImagePhaseContext } from "@repo/database";

import type { OutboxCommitResult } from "../contracts";

export interface VerifyUploadDependencies {
	verify(
		this: void,
		assetId: string,
		options?: {
			queryOnly?: boolean;
			admission?: MediaVerificationAdmission;
			workflowId?: string;
			phaseOwner?: ImagePhaseContext["phaseOwner"];
		},
	): Promise<OutboxCommitResult>;
}

export function verifyUpload(
	payload: { assetId: string; queryOnly?: boolean },
	dependencies: VerifyUploadDependencies,
	admission?: MediaVerificationAdmission,
	phaseContext: ImagePhaseContext = {},
): Promise<OutboxCommitResult> {
	return dependencies.verify(payload.assetId, {
		...(payload.queryOnly ? { queryOnly: true } : {}),
		...(payload.queryOnly && admission ? { admission } : {}),
		...(phaseContext.workflowId ? { workflowId: phaseContext.workflowId } : {}),
		...(phaseContext.phaseOwner ? { phaseOwner: phaseContext.phaseOwner } : {}),
	});
}
