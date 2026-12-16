import { configuredImageProductKeys } from "@repo/config";
import { db } from "@repo/database/client";
import { claimGenerationDraftTransaction } from "@repo/database/media-editor";

import { dispatchCommittedTask } from "../../../lib/dispatch-committed-task";
import { protectedProcedure } from "../../../orpc/procedures";
import { publicAccountInputCopyStatus } from "../lib/account-input-copy-status";
import { withDraftClaimRecovery } from "../lib/draft-claim-recovery";

export const claimGenerationDraft = protectedProcedure.handler(async ({ context }) =>
	withDraftClaimRecovery(context, async (claimTokenHash, markStage) => {
		markStage("catalog");
		const allowedProductKeys = configuredImageProductKeys();
		if (allowedProductKeys.length === 0) throw new Error("DRAFT_SERVICE_UNAVAILABLE");
		markStage("ownership");
		const draft = await claimGenerationDraftTransaction(
			{
				claimTokenHash,
				userId: context.user.id,
				allowedProductKeys,
			},
			db,
		);
		markStage("preparation");
		if (draft.preparation?.status === "COPYING")
			await dispatchCommittedTask(
				"media-copy-account-input",
				{ promotionId: draft.preparation.promotionId },
				`account-input-copy:${draft.preparation.promotionId}`,
				context.defer,
			);
		return {
			id: draft.id,
			productKey: draft.productKey,
			input: draft.input,
			...(draft.preparation
				? { preparation: publicAccountInputCopyStatus(draft.preparation) }
				: {}),
		};
	}),
);
