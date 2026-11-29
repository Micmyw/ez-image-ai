import { Prisma } from "#prisma-runtime-client";

import { recordTextModerationOutcome } from "./moderation-operations";
import type {
	CreateModeratedGenerationQuoteInput,
	MediaDatabaseClient,
	MediaTransactionClient,
} from "./types";

export interface BlockedPromptContext {
	userId: string;
	/** Server-observed at submission; never infer historical audience from today's account. */
	audience?: "GUEST" | "ACCOUNT";
	/** Comes only from the server-verified guest cookie, never a client field. */
	browserSubjectHash?: string;
	prompt: string;
	productKey: string;
	sourceAssetId: string | null;
}

/** A text-only refusal can outlive a draft edit, up to the ordinary quote lifetime. */
export async function findRecentImagePromptRejection(
	input: { userId: string; prompt: string; provider: string; ruleVersion: string },
	client: MediaDatabaseClient,
) {
	const now = new Date();
	const row = await client.auditLog.findFirst({
		where: {
			actorUserId: input.userId,
			action: "MEDIA_TEXT_MODERATION_BLOCKED",
			targetType: "GENERATION_QUOTE_REQUEST",
			createdAt: { gt: new Date(now.getTime() - 10 * 60_000), lte: now },
			metadata: { path: ["prompt"], equals: input.prompt },
			OR: [
				{ metadata: { path: ["audience"], equals: "ACCOUNT" } },
				{ metadata: { path: ["audience"], equals: Prisma.AnyNull } },
			],
			AND: [
				{ after: { path: ["decision"], equals: "REJECT" } },
				{ after: { path: ["provider"], equals: input.provider } },
				{ after: { path: ["ruleVersion"], equals: input.ruleVersion } },
			],
		},
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		select: { after: true },
	});
	return row?.after ?? null;
}

export async function recordBlockedPromptAttempt(
	moderation: CreateModeratedGenerationQuoteInput["moderation"],
	context: BlockedPromptContext,
	client: MediaTransactionClient,
) {
	await client.$transaction(async (tx) => {
		await recordTextModerationOutcome(
			{ targetType: "TEXT_ATTEMPT", targetId: moderation.inputFingerprint, moderation },
			tx,
		);
		await tx.auditLog.create({
			data: {
				actorUserId: context.userId,
				action: "MEDIA_TEXT_MODERATION_BLOCKED",
				targetType: "GENERATION_QUOTE_REQUEST",
				targetId: moderation.inputFingerprint,
				after: { ...moderation },
				metadata: {
					schemaVersion: 1,
					...(context.audience ? { audience: context.audience } : {}),
					...(context.audience === "GUEST" &&
					context.browserSubjectHash &&
					/^[a-f0-9]{64}$/.test(context.browserSubjectHash)
						? { guestBrowserIdentityVersion: 1, browserSubjectHash: context.browserSubjectHash }
						: {}),
					prompt: context.prompt,
					productKey: context.productKey,
					sourceAssetId: context.sourceAssetId,
				},
			},
		});
	});
}
